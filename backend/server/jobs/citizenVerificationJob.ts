import { supabaseRest, isSupabaseConfigured } from '../db/supabase';
import { citizenReportVerification } from '../lib/verification';
import { cache } from '../lib/cache';
import { listActiveCanonicalEvents } from '../repositories/canonicalEvents';
import type { CanonicalEventDto } from '../types/canonicalEvent';
import { coverageDistanceKm } from '../lib/proximityAlerts';
import { assessReportText } from '../lib/reportQuality';
import { moderateChatInput } from '../lib/moderation';
import {
  COMMUNITY_REPORT_THRESHOLD,
  REPORT_MAX_ACCURACY_METERS,
  REPORT_EVENT_MATCH_RADIUS_KM,
  CITIZEN_CLUSTER_RADIUS_KM,
  CITIZEN_EVENT_TTL_HOURS,
} from '../lib/platformConfig';
import { searchGoogleNews } from '../googleNews';
import { isIndiaRelevantEvidence } from '../lib/researchOrchestrator';
import { extractLocationsFromText } from '../lib/geocoding';
import { resolveSource } from '../lib/sourceRegistry';
import { contentHash } from '../lib/contentHash';
import { runPresentJob, safeJobError, type JobResult } from './jobRunner';

/**
 * Citizen-report verification pipeline (spec section 4).
 *
 * Two promotion paths place a citizen incident on the PUBLIC Present layer:
 *
 *   Path A — external evidence: trusted coverage (Google News / official
 *            feeds) describing the same event (type + specific place + time)
 *            confirms the report cluster.
 *   Path B — community corroboration: at least COMMUNITY_REPORT_THRESHOLD
 *            (20) valid, geographically clustered, non-duplicate citizen
 *            reports describe the same incident. The threshold is never
 *            reduced.
 *
 * Promoted events are PROVISIONALLY_VERIFIED (public), carry an honest
 * description that separates citizen-reported facts from external
 * confirmation, and expire from the Present map within 24 hours
 * (present_until; the active view and events_nearby RPC enforce expiry).
 */

/** Reports within CITIZEN_CLUSTER_RADIUS_KM of each other are one incident. */
const CLUSTER_RADIUS_KM = CITIZEN_CLUSTER_RADIUS_KM;
/** Parallel verification workers (bounded; each worker does only REST calls). */
const WORKER_CONCURRENCY = 8;
/** Clusters per run that may consume external-search capacity. */
const MAX_EXTERNAL_LOOKUPS_PER_RUN = 8;

export const CITIZEN_CLUSTER_MIN_REPORTS = COMMUNITY_REPORT_THRESHOLD;

interface PendingReport {
  id: string;
  user_id: string;
  status: 'PENDING' | 'VERIFYING';
  report_text: string;
  reported_category: string | null;
  /** PostgREST may return PostGIS geometry as WKB hex, WKT, or GeoJSON depending on accept header/defaults. */
  geometry: unknown;
  reported_at: string;
  accuracy_meters: number | null;
  due: boolean;
  verification_attempts: number;
  verification_failures: number;
  risk_score?: number;
  risk_factors?: string[];
}

interface Cluster {
  reports: PendingReport[];
  lat: number;
  lng: number;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function reportCoords(report: PendingReport): [number, number] | null {
  return parseGeometryCoords(report.geometry);
}

/**
 * PostgREST returns PostGIS geometry columns as WKB hex (the default), WKT, or
 * GeoJSON depending on the column/function default. Parse all three shapes.
 * Returns [lat, lng] or null when the geometry is unusable.
 */
export function parseGeometryCoords(geometry: unknown): [number, number] | null {
  if (!geometry) return null;

  // GeoJSON shape: { type: 'Point', coordinates: [lng, lat] }
  if (typeof geometry === 'object') {
    const coords = (geometry as { coordinates?: unknown }).coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      const lng = Number(coords[0]);
      const lat = Number(coords[1]);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return [lat, lng];
    }
    return null;
  }

  if (typeof geometry !== 'string') return null;
  const value = geometry.trim();

  // WKT: POINT(lng lat) / SRID=4326;POINT(lng lat)
  const wkt = value.match(/point\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)/i);
  if (wkt) {
    const lng = Number(wkt[1]);
    const lat = Number(wkt[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return [lat, lng];
  }

  // WKB hex. Point layout (little-endian):
  //   byte 0: endianness (01 = LE)
  //   bytes 1-4: EWKB type word — low byte is the geometry type (1 = point),
  //              bit 0x20000000 = "SRID present" flag, 0x40000000 Z, 0x80000000 M
  //   [bytes 5-8: SRID, only when the flag is set]
  //   then X (8 bytes) and Y (8 bytes) as IEEE doubles.
  // PostgREST stores our reports as EWKB WITH the SRID flag, so the type word
  // reads 0x20000001 — comparing it to plain 1 (as a previous parser draft
  // did) silently rejected every real report and left them stuck in PENDING.
  if (/^[0-9a-f]+$/i.test(value) && value.length >= 42 && value.length % 2 === 0) {
    try {
      const buffer = Buffer.from(value, 'hex');
      if (buffer.length >= 21 && buffer[0] === 0x01) {
        const typeWord = buffer.readUInt32LE(1);
        const isPoint = (typeWord & 0x0fffffff) === 1;
        const hasSrid = (typeWord & 0x20000000) !== 0;
        const hasZ = (typeWord & 0x40000000) !== 0;
        // SRID block exists ONLY when the flag is set; plain WKB omits it.
        const offset = hasSrid ? 9 : 5;
        const minBytes = offset + (hasZ ? 24 : 16);
        if (isPoint && buffer.length >= minBytes) {
          const lng = buffer.readDoubleLE(offset);
          const lat = buffer.readDoubleLE(offset + 8);
          if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            return [lat, lng];
          }
        }
      }
    } catch {
      // fall through
    }
  }

  return null;
}

/**
 * Greedy spatial clustering: reports within CLUSTER_RADIUS_KM of an existing
 * cluster join it; otherwise they open a new cluster. O(n·k) with tiny n
 * (verified reports in one run), deterministic within a single run.
 */
function clusterReports(reports: PendingReport[]): Cluster[] {
  const clusters: Cluster[] = [];
  for (const report of reports) {
    const coords = reportCoords(report);
    if (!coords) continue;
    const [lat, lng] = coords;
    let home: Cluster | null = null;
    for (const cluster of clusters) {
      if (report.reported_category === cluster.reports[0].reported_category &&
          haversineKm(lat, lng, cluster.lat, cluster.lng) <= CLUSTER_RADIUS_KM) {
        home = cluster;
        break;
      }
    }
    if (home) {
      home.reports.push(report);
      // Recompute centroid as the running mean.
      const n = home.reports.length;
      home.lat = (home.lat * (n - 1) + lat) / n;
      home.lng = (home.lng * (n - 1) + lng) / n;
    } else {
      clusters.push({ reports: [report], lat, lng });
    }
  }
  return clusters;
}

async function rejectReport(report: PendingReport, reason: string): Promise<void> {
  await patchReport(report, { status: 'REJECTED', verification_score: 0, verification_reason: reason });
}

async function manualReview(report: PendingReport, reason: string, failures = report.verification_failures): Promise<void> {
  await patchReport(report, {
    status: 'VERIFYING', verification_phase: 'MANUAL_REVIEW', verification_failures: failures, next_attempt_at: null, verification_reason: reason,
  });
}

/**
 * Quality + independence gate (spec 4.3): a report counts toward the community
 * threshold only when its text is substantive, passes moderation, and is not a
 * duplicate/replayed payload from the same user. Reports failing the gate are
 * REJECTED with an explicit reason — never silently dropped, and never
 * counted toward COMMUNITY_REPORT_THRESHOLD.
 */
async function isSubstantiveReport(report: PendingReport, seenPayloads: Map<string, string>): Promise<boolean> {
  const quality = assessReportText(report.report_text || '');
  if (!quality.accepted) {
    await rejectReport(report, `Not substantive: ${quality.reason}`);
    return false;
  }
  const moderation = moderateChatInput(report.report_text || '');
  if (!moderation.allowed) {
    await rejectReport(report, `Content blocked by moderation (${moderation.category}).`);
    return false;
  }
  // Duplicate/replay detection: identical normalized payload from the SAME
  // user (or from any user when text is identical) cannot inflate clusters.
  const normalized = (report.report_text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 400);
  const payloadKey = `${report.user_id}:${normalized}`;
  const globalKey = report.reported_category + ':' + normalized + ':' + reportCoords(report)?.map(n => n.toFixed(2)).join(',');

  if (seenPayloads.has(payloadKey) || seenPayloads.has(globalKey)) {
    await patchReport(report, { status: 'DUPLICATE', verification_reason: 'An identical report has already been submitted.' });
    return false;
  }
  seenPayloads.set(payloadKey, report.user_id);
  seenPayloads.set(globalKey, report.user_id);
  return true;
}

async function patchReport(report: PendingReport, patch: Record<string, unknown>): Promise<void> {
  const now = Date.now();
  const waiting = patch.status === 'VERIFYING';
  const rows = await supabaseRest<{id:string}[]>(`citizen_reports?id=eq.${report.id}&status=in.(PENDING,VERIFYING)&select=id`, {
    method: 'PATCH',
    body: JSON.stringify({
      verification_phase: waiting ? 'AWAITING_EVIDENCE' : null,
      verification_attempts: report.verification_attempts + 1,
      verification_failures: 0, last_attempt_at: new Date(now).toISOString(),
      next_attempt_at: waiting ? new Date(now + Math.min(15, 2 ** Math.min(4, report.verification_attempts)) * 60000).toISOString() : null,
      ...patch, updated_at: new Date(now).toISOString(),
    }),
  });
  if (!rows?.length) throw new Error('Report was already resolved or could not be updated');
}

// ---------------------------------------------------------------------------
// External evidence path (spec 4.1)
// ---------------------------------------------------------------------------

/** Hazard vocabulary per category — a matching article must name the HAZARD. */
const CATEGORY_KEYWORDS: Record<string, string[]> = {
  Flood: ['flood', 'inundat', 'waterlog'],
  'Urban Flood': ['waterlog', 'urban flood', 'inundat'],
  'Heavy Rain': ['rain', 'downpour', 'deluge', 'showers'],
  Cyclone: ['cyclone', 'storm', 'depression'],
  Thunderstorm: ['thunderstorm', 'squall', 'storm'],
  Lightning: ['lightning', 'thunderbolt'],
  Landslide: ['landslide', 'mudslide', 'debris'],
  Earthquake: ['earthquake', 'quake', 'tremor', 'seismic'],
  'Heat Wave': ['heat wave', 'heatwave', 'heatwave'],
  'Cold Wave': ['cold wave', 'coldwave', 'frost'],
  'Forest Fire': ['forest fire', 'wildfire', 'bushfire'],
  Avalanche: ['avalanche', 'snow'],
  Storm: ['storm', 'gale'],
  'Air Pollution': ['pollution', 'smog', 'air quality'],
  'General Alert': ['disaster', 'alert', 'weather'],
};

interface ExternalEvidence {
  title: string;
  url: string;
  publisher: string;
  publishedAt: string;
  summary: string;
}

/**
 * Evidence matching is deliberately strict (spec 4.1): an article counts only
 * when it names the reported HAZARD and the reported PLACE — the same disaster
 * keyword in an unrelated article never verifies anything.
 */
export function articleMatchesCluster(
  article: { title: string; summary: string },
  context: { category: string; city?: string; district?: string; state?: string },
): boolean {
  const text = `${article.title} ${article.summary}`.toLowerCase();
  const keywords = CATEGORY_KEYWORDS[context.category] || [context.category.toLowerCase()];
  const typeMatch = keywords.some((word) => text.includes(word));
  if (!typeMatch) return false;

  const specificPlaces = [context.city, context.district]
    .filter((place): place is string => Boolean(place && place.length >= 4))
    .map((place) => place.toLowerCase());
  if (specificPlaces.length > 0) {
    return specificPlaces.some((place) => text.includes(place));
  }
  // Only coarse (state-level) context known: require the state AND two
  // matching articles (enforced by the caller) to avoid false promotion.
  return context.state ? text.includes(context.state.toLowerCase()) : false;
}

export function isRecentEvidence(publishedAt: string | undefined | null): boolean {
  if (!publishedAt) return false;
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time)) return false;
  // Citizen reports describe current incidents: evidence older than 7 days
  // (or from the future) does not corroborate them.
  const ageMs = Date.now() - time;
  return ageMs >= -15 * 60_000 && ageMs <= 7 * 24 * 3_600_000;
}

async function searchExternalEvidence(
  cluster: Cluster,
  category: string,
): Promise<ExternalEvidence[]> {
  const joinedText = cluster.reports
    .map((report) => report.report_text)
    .join(' ')
    .slice(0, 600);
  const { city, district, state } = extractLocationsFromText(joinedText);
  const place = [city, district].filter(p => p && p.toLowerCase() !== state?.toLowerCase()).join(' ');
  const query = [category, place, 'India'].filter(Boolean).join(' ');

  if (!place || category === 'General Alert' || process.env.SOURCE_GOOGLE_NEWS_ENABLED === 'false') return [];
  const articles = await searchGoogleNews(query, { isCurrentNews: true, windowHours: 48, maxResults: 12, throwOnError: true });
  const matches = articles.filter((article) =>
    isIndiaRelevantEvidence(article.title, article.summary) &&
    isRecentEvidence(article.publishedAt) &&
    Math.abs(Date.parse(article.publishedAt) - Date.parse(cluster.reports[0].reported_at)) <= 24 * 3600000 &&
    articleMatchesCluster(article, { category, city: city === state ? undefined : city, district, state }),
  );
  return [...new Map(matches.map(a => [a.publisher.trim().toLowerCase(), a])).values()].slice(0, 4).map((article) => ({
    title: article.title,
    url: article.url,
    publisher: article.publisher,
    publishedAt: article.publishedAt,
    summary: article.summary,
  }));
}

/** Links matched news articles as real citations on the promoted event. */
async function linkEvidenceObservations(eventId: string, evidence: ExternalEvidence[]): Promise<void> {
  if (evidence.length === 0) return;
  const source = await resolveSource('google-news-rss');
  const now = new Date().toISOString();
  for (const item of evidence) {
    const hash = contentHash(`${item.title}|${item.summary}|${item.url}`);
    try {
      const rows = await supabaseRest<Array<{ id: string }>>('source_observations?on_conflict=source_id,content_hash', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({
          source_id: source.id,
          external_id: `citizen-evidence-${hash.slice(0, 32)}`,
          content_hash: hash,
          title: item.title.slice(0, 500),
          raw_content: item.summary.slice(0, 8000),
          source_url: item.url?.slice(0, 2000) || null,
          publisher: item.publisher.slice(0, 200) || 'News Media',
          published_at: item.publishedAt || now,
          retrieved_at: now,
          event_category: 'Citizen Report Corroboration',
        }),
      });
      let observationId = rows?.[0]?.id || null;
      if (!observationId) {
        const existing = await supabaseRest<Array<{ id: string }>>(
          `source_observations?and=(source_id.eq.${source.id},content_hash.eq.${hash})&select=id&limit=1`,
          { method: 'GET' },
        ).catch(() => [] as Array<{ id: string }>);
        observationId = existing[0]?.id || null;
      }
      if (!observationId) throw new Error('Evidence observation was not persisted');
      await supabaseRest('event_sources?on_conflict=event_id,source_id,source_observation_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=ignore-duplicates' },
        body: JSON.stringify({ event_id: eventId, source_id: source.id, source_observation_id: observationId }),
      });
    } catch (err) {
      throw new Error('Evidence link failed: ' + safeJobError(err));
    }
  }
}

/**
 * Honest description from validated evidence only (spec 4.7): report counts,
 * time window, quoted citizen observations, and external confirmation are
 * stated; casualties, damage amounts, and official actions are NEVER invented.
 */
function buildClusterDescription(
  cluster: Cluster,
  category: string,
  placeLabel: string,
  evidence: ExternalEvidence[],
): string {
  const times = cluster.reports
    .map((report) => Date.parse(report.reported_at))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const firstReported = times.length ? new Date(times[0]).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'recently';
  const lines: string[] = [];
  lines.push(
    `${cluster.reports.length} independent citizen report${cluster.reports.length === 1 ? '' : 's'} describe ${category.toLowerCase()} conditions near ${placeLabel}, first reported ${firstReported}.`,
  );
  lines.push('Reported by citizens (not yet verified against official damage figures):');
  for (const report of cluster.reports.slice(0, 3)) {
    lines.push(`- "${report.report_text.trim().slice(0, 220)}"`);
  }
  if (evidence.length > 0) {
    lines.push('External corroboration (news coverage matching this event):');
    for (const item of evidence) {
      lines.push(`- ${item.title} (${item.publisher})`);
    }
  } else {
    lines.push(
      `Confirmed by community corroboration: ${cluster.reports.length} geographically clustered, independently validated reports. No external confirmation was available at promotion time.`,
    );
  }
  return lines.join('\n').slice(0, 5000);
}

/**
 * Creates (or finds) the ONE canonical event for a verified cluster of citizen
 * reports. Idempotent per (category, day, ~0.05° cell). The verification
 * status comes from the promotion path:
 *   - external evidence present -> CITIZEN_EXTERNAL_EVIDENCE
 *   - community threshold met    -> CITIZEN_COMMUNITY_CONFIRMED
 * Both land on PROVISIONALLY_VERIFIED, the weakest PUBLIC status, so the
 * event renders on the Present map exactly like other present-layer events.
 */
async function ensureClusterEvent(
  cluster: Cluster,
  category: string,
  evidence: ExternalEvidence[],
): Promise<{ eventId: string; created: boolean } | null> {
  const now = new Date().toISOString();
  const latest = Math.max(...cluster.reports.map(r => Date.parse(r.reported_at)));
  const dateStr = new Date(latest).toISOString().split('T')[0];
  const eventType = category || cluster.reports[0].reported_category || 'General Alert';

  const joinedText = cluster.reports.map((report) => report.report_text).join(' ').slice(0, 600);
  const { city, district, state } = extractLocationsFromText(joinedText);
  const placeLabel = [city, district, state].filter(Boolean).join(', ')
    || `(${cluster.lat.toFixed(3)}, ${cluster.lng.toFixed(3)})`;

  const gridKey = `${eventType.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${dateStr}-${cluster.lat.toFixed(1)}-${cluster.lng.toFixed(1)}`;
  const eventKey = `citizen-cluster-${gridKey}`;
  const title = `Citizen-reported ${eventType} — ${placeLabel}`.slice(0, 300);
  const geometryWkt = `SRID=4326;POINT(${cluster.lng} ${cluster.lat})`;

  const meetsCommunityThreshold = new Set(cluster.reports.map(r => r.user_id)).size >= CITIZEN_CLUSTER_MIN_REPORTS;
  const promotedByExternal = evidence.length > 0;
  if (!meetsCommunityThreshold && !promotedByExternal) return null; // not promotable this run

  const method = promotedByExternal && !meetsCommunityThreshold
    ? 'CITIZEN_EXTERNAL_EVIDENCE'
    : meetsCommunityThreshold && promotedByExternal
      ? 'CITIZEN_COMMUNITY_AND_EXTERNAL'
      : 'CITIZEN_COMMUNITY_CONFIRMED';
  const score = promotedByExternal ? 0.72 : 0.62;

  const description = buildClusterDescription(cluster, eventType, placeLabel, evidence);
  const reason = promotedByExternal
    ? `${cluster.reports.length} clustered citizen report(s) corroborated by external news coverage matching event type and location.`
    : `${cluster.reports.length} independent citizen reports clustered within ${CLUSTER_RADIUS_KM} km — community-confirmed ground truth with no external source yet.`;

  // Idempotent upsert: an existing row wins, new evidence merges into it.
  const rows = await supabaseRest<Array<{ id: string }>>('canonical_events?on_conflict=event_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      event_key: eventKey,
      title,
      event_type: eventType,
      status: 'DEVELOPING',
      severity: 'Unknown', // honest: severity is not invented from reports
      urgency: 'Expected',
      certainty: 'Observed',
      description,
      location_name: `Citizen-reported location — ${placeLabel}`.slice(0, 500),
      city: city || null,
      district: district || null,
      state: state || null,
      country: 'India',
      geometry: geometryWkt,
      centroid: geometryWkt,
      started_at: cluster.reports.map((report) => report.reported_at).sort()[0] || now,
      last_observed_at: now,
      last_verified_at: now,
      // Spec 4.6: citizen events never live longer than 24h. present_until
      // both expires them from the active view/RPC and lets the lifecycle
      // job retire them to the archive afterwards.
      present_until: new Date(latest + CITIZEN_EVENT_TTL_HOURS * 3_600_000).toISOString(),
      verification_status: 'PROVISIONALLY_VERIFIED',
      verification_score: score,
      verification_method: method,
      verification_reason: reason.slice(0, 500),
      location_confidence: 0.6,
    }),
  });

  let eventId = rows?.[0]?.id || null;
  if (!eventId) {
    const existing = await supabaseRest<Array<{ id: string }>>(
      `canonical_events?event_key=eq.${encodeURIComponent(eventKey)}&select=id&limit=1`,
      { method: 'GET' },
    ).catch(() => [] as Array<{ id: string }>);
    eventId = existing[0]?.id || null;
  }
  if (!eventId) throw new Error('Could not persist corroborated incident');
  cache.invalidate('present');
  if (promotedByExternal) await linkEvidenceObservations(eventId, evidence);
  return { eventId, created: Boolean(rows?.[0]?.id) };
}

/**
 * Citizen verification pipeline:
 *   report -> anti-abuse quarantine -> spatial clustering of the whole batch
 *   -> per-cluster promotion decision:
 *        external evidence (type+place+time match)  -> PUBLIC map event (Path A)
 *        >= COMMUNITY_REPORT_THRESHOLD valid reports -> PUBLIC map event (Path B)
 *        linked to an existing nearby event          -> corroborates that event
 *        otherwise                                    -> classic per-report path
 *
 * Concurrency: reports are processed by a bounded worker pool instead of
 * sequentially, so a 50-report backlog finishes in seconds rather than minutes.
 */
let running: Promise<JobResult> | undefined;
let rerun = false;

export function runCitizenVerificationJob(afterSubmission = false): Promise<JobResult> {
  if (running) {
    if (afterSubmission) rerun = true;
    return running;
  }
  running = runPresentJob('citizen_verification', verifyBatch).finally(() => {
    running = undefined;
    if (rerun) {
      rerun = false;
      void runCitizenVerificationJob().catch(err => console.warn('[verification]', safeJobError(err)));
    }
  });
  return running;
}

async function verifyBatch(): Promise<JobResult> {
  const result: JobResult = {
    jobType: 'citizen_verification',
    status: 'COMPLETED',
    recordsProcessed: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
  };

  if (!isSupabaseConfigured()) {
    result.status = 'FAILED';
    result.errorMessage = 'Supabase is not configured';
    return result;
  }

  try {
    await processQueue(result);
  } catch (error) {
    result.status = 'FAILED';
    result.errorMessage = safeJobError(error);
  }
  return result;
}

async function eachReport(reports: PendingReport[], work: (r: PendingReport) => Promise<void>) {
  for (let i = 0; i < reports.length; i += WORKER_CONCURRENCY) {
    const results = await Promise.allSettled(reports.slice(i, i + WORKER_CONCURRENCY).map(work));
    for (const r of results) if (r.status === 'rejected') throw r.reason;
  }
}

async function processQueue(result: JobResult): Promise<void> {
  const pendingReports = await supabaseRest<PendingReport[]>('rpc/report_verification_queue', {
    method: 'POST', body: JSON.stringify({ p_radius_m: CLUSTER_RADIUS_KM * 1000 }),
  });
  if (!pendingReports.length) return;
  result.recordsProcessed = pendingReports.length;

  // ---- Phase 0: quarantine high-risk reports + drop garbage (parallel) ----
  const cleanReports: PendingReport[] = [];
  const seenPayloads = new Map<string, string>();
  pendingReports.sort((a, b) => a.reported_at.localeCompare(b.reported_at));
  await eachReport(pendingReports, async report => {
    const riskScore = Number(report.risk_score || 0);
    if (riskScore >= 0.6) {
      const factors = report.risk_factors || [];
      await rejectReport(report, `Quarantined by anti-abuse pipeline (risk ${riskScore}): ${factors.join(', ') || 'heuristics'}`);
      result.recordsRejected++;
      return;
    }
    if (Date.now() - Date.parse(report.reported_at) >= CITIZEN_EVENT_TTL_HOURS * 3600000) {
      await manualReview(report, 'The live reporting window closed without confirmation. Awaiting manual review.');
      result.recordsUpdated++;
      return;
    }
    if (await isSubstantiveReport(report, seenPayloads)) {
      cleanReports.push(report);
    } else {
      result.recordsRejected++;
    }
  });

  // ---- Phase 1: spatial clustering of clean reports ----
  // Reports WITHOUT usable coordinates cannot be spatially verified; they get
  // an explicit terminal state instead of silently looping in PENDING forever.
  const clusterableReports: PendingReport[] = [];
  for (const report of cleanReports) {
    const coords = reportCoords(report);
    if (coords && coords[0] >= 6 && coords[0] <= 38.8 && coords[1] >= 67.5 && coords[1] <= 98.8 &&
        report.accuracy_meters != null && report.accuracy_meters >= 0 && report.accuracy_meters <= REPORT_MAX_ACCURACY_METERS) {
      clusterableReports.push(report);
    } else {
      await manualReview(report, 'Location unavailable or insufficiently precise. Awaiting manual review.');
      result.recordsUpdated++;
    }
  }
  clusterableReports.sort((a, b) => Number(b.due) - Number(a.due) || Number(a.status !== 'PENDING') - Number(b.status !== 'PENDING') || a.verification_attempts - b.verification_attempts);
  const clusters = clusterReports(clusterableReports).filter(c => c.reports.some(r => r.due));

  if (!clusters.length) return;
  // Read verified coordinates once per batch. A future forecast cannot
  // corroborate an on-the-ground observation.
  const present = await listActiveCanonicalEvents();
  if (present.databaseReachable === false) throw new Error('Active evidence store unavailable');
  const active = present.items.filter(e => !e.stale && !e.id.startsWith('sachet-') &&
    (!e.startedAt || Date.parse(e.startedAt) <= Date.now()) && (!e.presentUntil || Date.parse(e.presentUntil) > Date.now()));
  let cursor = 0;
  let freshSearches = 0;
  let retrySearches = 0;
  const reserve = Math.min(MAX_EXTERNAL_LOOKUPS_PER_RUN / 2,
    clusters.filter(c => c.reports[0].status === 'VERIFYING').length);
  const workers = await Promise.allSettled(Array.from({ length: Math.min(WORKER_CONCURRENCY, clusters.length) }, async () => {
    while (cursor < clusters.length) {
      const cluster = clusters[cursor++];
      try {
        await processCluster(cluster, result, active, () => {
          if (freshSearches + retrySearches >= MAX_EXTERNAL_LOOKUPS_PER_RUN) return false;
          if (cluster.reports[0].status === 'PENDING') {
            if (freshSearches >= MAX_EXTERNAL_LOOKUPS_PER_RUN - reserve) return false;
            freshSearches++;
          } else retrySearches++;
          return true;
        });
      } catch (err) {
        result.status = 'PARTIAL';
        result.errorMessage = safeJobError(err);
        console.warn('[citizen-verification] cluster failed:', result.errorMessage);
        await eachReport(cluster.reports.filter(r => r.due), async report => {
          const failures = report.verification_failures + 1;
          if (failures >= 5) {
            await manualReview(report, 'Automatic checks repeatedly failed. Awaiting manual review.', failures);
          } else {
            await patchReport(report, {
              status: 'VERIFYING', verification_phase: 'RETRY_SCHEDULED', verification_failures: failures,
              next_attempt_at: new Date(Date.now() + 60000 * 2 ** (failures - 1)).toISOString(),
              verification_reason: 'Verification service unavailable. Retrying automatically.',
            });
          }
        });
      }
    }
  }));
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
}

async function processCluster(
  cluster: Cluster,
  result: JobResult,
  active: CanonicalEventDto[],
  claimExternalLookup: () => boolean,
): Promise<void> {
  const anchor = cluster.reports[0];
  const lat = cluster.lat;
  const lng = cluster.lng;
  const category = anchor.reported_category || 'General Alert';

  const nearby = active.filter(e => category !== 'General Alert' && e.eventType === category &&
    !(e.official && ['Future', 'Past'].includes(e.official.urgency)) &&
    cluster.reports.every(r => {
      const [y, x] = reportCoords(r)!;
      return (!e.startedAt || Date.parse(e.startedAt) <= Date.parse(r.reported_at) + 3600000) &&
        coverageDistanceKm(e, y, x) <= REPORT_EVENT_MATCH_RADIUS_KM;
    }));
  const nearbyVerifiedCount = nearby.length;
  let linkedEventId = nearby[0]?.id ?? null;
  const independent = new Map(cluster.reports.map(r => [r.user_id, r]));
  const duplicateCount = Math.max(0, independent.size - 1);
  const isStrongCluster = independent.size >= CITIZEN_CLUSTER_MIN_REPORTS;
  const uniqueCluster = { ...cluster, reports: [...independent.values()] };

  // ---- Cluster-first rule ----
  // A spatial cluster of CITIZEN_CLUSTER_MIN_REPORTS+ independent reports is
  // strong on-ground evidence in itself (spec 4.2/4.5 Path B). When no
  // official/news event already covers the area, promote exactly ONE merged
  // canonical event for the whole cluster — never one event per report.
  // This decision outranks the per-report spam heuristic, which would
  // otherwise misread a genuine 20-report cluster as a duplicate flood.
  if (isStrongCluster && !linkedEventId) {
    const ensured = await ensureClusterEvent(uniqueCluster, category, []);
    if (ensured) {
      linkedEventId = ensured.eventId;
      if (ensured.created) result.recordsCreated++;
      await eachReport(cluster.reports, (report) =>
        patchReport(report, {
          status: 'VERIFIED',
          verification_score: 0.85,
          verification_reason: `Corroborated by ${independent.size} independent citizen reports within ${CLUSTER_RADIUS_KM} km. Promoted to the Present layer by community confirmation.`,
          linked_event_id: ensured.eventId,
        }),
      );
      result.recordsUpdated += cluster.reports.length;
      return;
    }
  }

  // ---- External-evidence path (spec 4.1/4.5 Path A) ----
  // Sub-threshold clusters with no covering event may still describe a real,
  // news-worthy incident. Search trusted coverage for the same event
  // (hazard + specific place + recent window); a match promotes the cluster.
  if (!isStrongCluster && !linkedEventId) {
    cluster.reports = cluster.reports.filter(r => r.due);
    const { city, district, state } = extractLocationsFromText(cluster.reports.map(r => r.report_text).join(' ').slice(0, 600));
    const needsSearch = category !== 'General Alert' && [city, district].some(p => p && p.toLowerCase() !== state?.toLowerCase());
    if (needsSearch && !claimExternalLookup()) return;
    await eachReport(cluster.reports, async report => {
      const rows = await supabaseRest<{id:string}[]>(`citizen_reports?id=eq.${report.id}&status=in.(PENDING,VERIFYING)&select=id`, {
        method: 'PATCH', body: JSON.stringify({ status: 'VERIFYING', verification_phase: 'CHECKING',
          verification_reason: 'Checking independent local evidence.', last_attempt_at: new Date().toISOString(),
          next_attempt_at: new Date(Date.now() + 180000).toISOString() }),
      });
      if (!rows?.length) throw new Error('Report no longer queued');
    });
    {
      const evidence = await searchExternalEvidence(cluster, category);
      if (evidence.length > 0) {
        const joinedText = cluster.reports.map((report) => report.report_text).join(' ').slice(0, 600);
        const { city, district } = extractLocationsFromText(joinedText);
        const hasSpecificPlace = Boolean(city || district);
        // Coarse (state-only) clusters need TWO matching articles; a specific
        // place match in one article is sufficient.
        const promotable = hasSpecificPlace || evidence.length >= 2;
        if (promotable) {
          const ensured = await ensureClusterEvent(uniqueCluster, category, evidence);
          if (ensured) {
            linkedEventId = ensured.eventId;
            if (ensured.created) result.recordsCreated++;
            await eachReport(cluster.reports, (report) =>
              patchReport(report, {
                status: 'VERIFIED',
                verification_score: 0.8,
                verification_reason: `Corroborated by external coverage: ${evidence.map((item) => item.title).join('; ').slice(0, 260)}`,
                linked_event_id: ensured.eventId,
              }),
            );
            result.recordsUpdated += cluster.reports.length;
            return;
          }
        }
      }
    }
  }

  // ---- Per-report path (singles/pairs, or cluster linked to an existing event) ----
  for (const report of cluster.reports) {
    const decision = citizenReportVerification({
      reportText: report.report_text,
      category: report.reported_category,
      coords: [lat, lng],
      nearbyVerifiedEventCount: nearbyVerifiedCount,
      duplicateReportCount: duplicateCount,
    });

    if (decision.status === 'DUPLICATE') {
      await patchReport(report, {
        status: 'DUPLICATE',
        verification_score: decision.score,
        verification_reason: decision.reason,
        linked_event_id: linkedEventId,
      });
      result.recordsRejected++;
      continue;
    }

    // Default: persist the individual decision.
    await patchReport(report, {
      status: decision.status === 'VERIFIED' ? 'VERIFIED' : decision.status,
      verification_score: decision.score,
      verification_reason: decision.reason,
      linked_event_id: linkedEventId,
    });
    result.recordsUpdated++;
  }
}
