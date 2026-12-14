import { geocodePlaces } from './lib/geocodeClient';
import { isMostlyLatinText, translateToEnglish } from './lib/translation';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { SachetAlert, DisasterCategory, AlertSeverity, AlertUrgency, AlertCertainty } from './types/disaster';
import { isAlertExpired } from './lib/relevanceEngine';

import { contentHash } from './lib/contentHash';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  removeNSPrefix: true,
  trimValues: true,
});

/**
 * Normalizes raw category string from CAP feed or telemetry into our DisasterCategory enum.
 */
export function normalizeCategory(raw: string, eventName: string): DisasterCategory {
  const combined = `${raw || ''} ${eventName || ''}`.toLowerCase();

  if (combined.includes('cyclon') || combined.includes('depression') || combined.includes('gale')) return 'Cyclone';
  if (combined.includes('flood') || combined.includes('inundat')) {
    if (combined.includes('urban')) return 'Urban Flood';
    return 'Flood';
  }
  if (combined.includes('earthquake') || combined.includes('seismic') || combined.includes('tremor')) return 'Earthquake';
  if (combined.includes('landslide') || combined.includes('rockfall') || combined.includes('mudslide')) return 'Landslide';
  if (combined.includes('heat') || /\bloo\b/.test(combined)) return 'Heat Wave';
  if (combined.includes('cold') || combined.includes('frost')) return 'Cold Wave';
  if (combined.includes('lightning') || combined.includes('thunderbolt')) return 'Lightning';
  if (combined.includes('thunderstorm') || combined.includes('squall')) return 'Thunderstorm';
  if (combined.includes('heavy rain') || combined.includes('rainfall') || combined.includes('downpour')) return 'Heavy Rain';
  if (combined.includes('storm')) return 'Storm';
  if (combined.includes('tsunami')) return 'Tsunami';
  if (combined.includes('avalanche')) return 'Avalanche';
  if (combined.includes('forest fire') || combined.includes('wildfire') || combined.includes('pre fire')) return 'Forest Fire';
  if (combined.includes('drought')) return 'Drought';
  if (combined.includes('air pollution') || combined.includes('smog') || combined.includes('aqi')) return 'Air Pollution';

  return 'General Alert';
}

const INDIA_BOUNDS = {
  minLat: 6.0,
  maxLat: 38.8,
  minLng: 67.5,
  maxLng: 98.8,
};

function isWithinIndiaBounds(lat: number, lng: number): boolean {
  return lat >= INDIA_BOUNDS.minLat && lat <= INDIA_BOUNDS.maxLat && lng >= INDIA_BOUNDS.minLng && lng <= INDIA_BOUNDS.maxLng;
}

/**
 * Public NDMA SACHET India CAP/RSS feed.
 *
 * This is the public feed used when no agency-specific SACHET identifier
 * is available. No API key or SACHET_CAP_IDENTIFIER is required.
 */
const PUBLIC_SACHET_FEED_URL =
  'https://sachet.ndma.gov.in/cap_public_website/rss/rss_india.xml';

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asString(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function normalizeSeverityValue(value: unknown): AlertSeverity {
  const raw = asString(value).toLowerCase();
  if (raw === 'extreme' || raw.includes('red')) return 'Extreme';
  if (raw === 'severe' || raw.includes('orange')) return 'Severe';
  if (raw === 'moderate' || raw.includes('yellow')) return 'Moderate';
  return ['minor', 'green', 'low'].includes(raw) ? 'Minor' : 'Unknown';
}

function normalizeUrgencyValue(value: unknown): AlertUrgency {
  return (['Immediate', 'Expected', 'Future', 'Past'] as const).find(u => u.toLowerCase() === asString(value).toLowerCase()) || 'Unknown';
}

function normalizeCertaintyValue(value: unknown): AlertCertainty {
  const raw = asString(value).toLowerCase();
  if (raw === 'observed') return 'Observed';
  if (raw === 'likely' || raw === 'very likely') return 'Likely';
  if (raw === 'unlikely') return 'Unlikely';
  return raw === 'possible' ? 'Possible' : 'Unknown';
}

function parseCapPolygon(value: unknown): SachetAlert['polygon'] {
  const raw = asString(value);
  if (!raw) return undefined;

  const points: Array<[number, number]> = [];
  for (const pair of raw.split(/\s+/)) {
    const [latRaw, lngRaw] = pair.split(',');
    const lat = Number(latRaw);
    const lng = Number(lngRaw);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat)>90 || Math.abs(lng)>180) return undefined;
    points.push([lat, lng]);
  }

  if (points.length < 3) return undefined;

  return {
    type: 'Polygon',
    coordinates: points,
  };
}

function parseCapCircle(value: unknown): SachetAlert['circle'] {
  const raw = asString(value);
  if (!raw) return undefined;

  const [latRaw, lngRaw, radiusRaw] = raw.split(/[,\s]+/);
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  const radiusKm = Number(radiusRaw);

  if (!isWithinIndiaBounds(lat, lng) || !Number.isFinite(radiusKm) || radiusKm <= 0) {
    return undefined;
  }

  return {
    center: [lat, lng],
    radiusKm,
  };
}

function calculateCentroid(
  polygon?: SachetAlert['polygon'],
  circle?: SachetAlert['circle'],
): SachetAlert['centroid'] {
  if (circle) return circle.center;
  if (!polygon?.coordinates?.length) return undefined;

  const points = polygon.coordinates;
  const lat = points.reduce((sum: number, p: [number, number]) => sum + p[0], 0) / points.length;
  const lng = points.reduce((sum: number, p: [number, number]) => sum + p[1], 0) / points.length;

  return [lat, lng];
}

const SACHET_BASE = 'https://sachet.ndma.gov.in/cap_public_website/';
export const SACHET_INDEX = SACHET_BASE + 'FetchAllAlertDetails';
const bulletinUrl = (id: string) => SACHET_BASE + 'FetchXMLFile?identifier=' + encodeURIComponent(id);

// The national index uses Java Date strings. IST here is always India (+05:30).
function instant(value: unknown): string | undefined {
  const ms = Date.parse(asString(value).replace(/\bIST\b/i, 'GMT+0530'));
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
}

function capId(value: unknown): string {
  const id = asString(value);
  return /^IN-(\d+)_\d+$/.exec(id)?.[1] ?? id;
}

function fromCap(root: any, point?: [number, number]): SachetAlert[] {
  if (!/^actual$/i.test(asString(root?.status, 'Actual')) ||
      !/^public$/i.test(asString(root?.scope, 'Public')) ||
      !/^(alert|update)$/i.test(asString(root?.msgType, 'Alert'))) return [];
  const infos = asArray(root.info).filter(i => {
    const start = instant(i?.effective) || instant(root.sent);
    const end = instant(i?.expires);
    return start && end && end > start && Date.parse(end) > Date.now();
  });
  const info = infos.find(i => /^en\b/i.test(i?.language)) || infos[0];
  if (!info) return [];
  const identifier = capId(root.identifier);
  const effective = instant(info.effective) || instant(root.sent);
  const expires = instant(info.expires);
  if (!identifier || !effective || !expires || expires <= effective) return [];
  // Multiple info blocks can partition a bulletin by area or language.
  // Never extend a region past its own validity window.
  const sameWindow = infos.filter(i =>
    (instant(i.effective) || instant(root.sent)) === effective && instant(i.expires) === expires);
  const areas = [...new Map(sameWindow.flatMap(i => asArray(i.area))
    .filter(Boolean).map(area => [JSON.stringify(area), area])).values()];
  const areaDesc = areas.map(a => asString(a?.areaDesc)).filter(Boolean).join('; ') || 'Designated warning zone';
  const polygons = areas.flatMap(a => asArray(a?.polygon)).map(parseCapPolygon).filter(p => p !== undefined);
  const circles = areas.flatMap(a => asArray(a?.circle)).map(parseCapCircle).filter(c => c !== undefined);
  const [polygon] = polygons;
  const [circle] = circles;
  const params = new Map(asArray(info.parameter).filter(Boolean).map(p => [asString(p.valueName).toLowerCase(), asString(p.value)]));
  if (params.has('country') && !/^(india|in|ind)$/i.test(params.get('country')!)) return [];
  const centroid = point || calculateCentroid(polygon, circle);
  const event = asString(info.event) || 'General Alert';
  const rawCategory = asString(info.category) || 'Met';
  const sender = asString(root.sender) || 'NDMA SACHET';
  const headline = asString(info.headline) || event;
  const alert: SachetAlert = {
    id: identifier, identifier, bulletinNo: identifier, sender, sourceAgency: sender,
    sent: instant(root.sent) || effective, effective, expires, isExpired: false,
    status: 'Actual', scope: 'Public', msgType: root.msgType || 'Alert',
    source: 'NDMA SACHET', feedOrigin: 'NDMA_SACHET_LIVE',
    officialPortalUrl: 'https://sachet.ndma.gov.in', webUrl: bulletinUrl(identifier),
    category: normalizeCategory(rawCategory, event), rawCategory, event,
    severity: normalizeSeverityValue(info.severity),
    urgency: normalizeUrgencyValue(info.urgency),
    certainty: normalizeCertaintyValue(info.certainty),
    headline, description: asString(info.description) || headline,
    instruction: asString(info.instruction), areaDesc, polygon, circle, polygons, circles,
    state: params.get('state'), district: params.get('district'),
    centroid: centroid && isWithinIndiaBounds(...centroid) ? centroid : undefined,
    liveNewsQuery: `${event} ${areaDesc} India`,
  };
  return isAlertExpired(alert) ? [] : [alert];
}

export function parseSachetIndex(payload: unknown): SachetAlert[] {
  if (!Array.isArray(payload)) throw new Error('SACHET index was not an array');
  const alerts = new Map<string, SachetAlert>();
  let recognized = 0;
  for (const row of payload) {
    if (!row?.identifier || !instant(row.effective_end_time) || !instant(row.effective_start_time)) continue;
    recognized++;
    // Index centroids are longitude,latitude. CAP polygon pairs use the opposite order.
    const [lng, lat] = asString(row.centroid).split(',').map(Number);
    const point: [number, number] | undefined = isWithinIndiaBounds(lat, lng) ? [lat, lng] : undefined;
    const [alert] = fromCap({
      identifier: row.identifier, sender: row.alert_source, status: row.status,
      scope: row.scope, msgType: row.msgType,
      info: {
        event: row.disaster_type, headline: row.warning_message,
        area: { areaDesc: row.area_description }, instruction: row.instruction,
        effective: row.effective_start_time, expires: row.effective_end_time,
        severity: row.severity_color || row.severity, certainty: row.severity_level,
      },
    }, point);
    if (alert) alert.indexVersion = contentHash(JSON.stringify(row));
    if (alert && (!alerts.has(alert.identifier) || row.actual_lang === 'en')) alerts.set(alert.identifier, alert);
  }
  if (payload.length && !recognized) throw new Error('Unrecognized SACHET index fields');
  return [...alerts.values()];
}

async function readFeed(url: string, timeoutMs = 9000): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!response.ok) throw new Error(`SACHET HTTP ${response.status}`);
  return response.text();
}

// Some servers transform rss_india.xml into HTML. Resolve only the official
// bulletin identifiers, never arbitrary URLs or invented 24-hour RSS expiries.
export async function readCapFeed(body: string, cancelled = new Set<string>()): Promise<SachetAlert[]> {
  // The XSL output contains unclosed HTML tags. Treating it as XML can
  // exceed the parser's nesting limit before we even reach the first link.
  const html = /<html[\s>]/i.test(body);
  if (!html && XMLValidator.validate(body) !== true) throw new Error('Malformed SACHET XML');
  const parsed = html ? {} : xmlParser.parse(body);
  const roots: any[] = [...asArray(parsed.alert)];
  for (const item of asArray(parsed.rss?.channel?.item)) {
    if (typeof item.alert === 'string' && /<([\w-]+:)?alert[\s>]/.test(item.alert)) {
      if (XMLValidator.validate(item.alert) === true) roots.push(...asArray(xmlParser.parse(item.alert).alert));
    } else if (item.alert) roots.push(...asArray(item.alert));
    else if (item.info) roots.push(item);
    else if (item.expires && item.title) roots.push({
      identifier: item.identifier || item.guid?.['#text'] || item.guid || item.link,
      sent: item.sent || item.pubDate, status: item.status, scope: item.scope, msgType: item.msgType,
      info: { ...item, headline: item.title, event: item.event || item.title, area: item.area || { areaDesc: item.areaDesc } },
    });
  }
  const ids = new Set(Array.from(body.matchAll(/FetchXMLFile\?identifier=(\d{1,24})\b/g), m => m[1]));
  for (const root of roots) ids.delete(capId(root?.identifier));
  const pending = [...ids];
  let failures = 0;
  const deadline = Date.now() + 18000;
  await Promise.all(Array.from({ length: Math.min(6, pending.length) }, async () => {
    while (pending.length && Date.now() < deadline) {
      const id = pending.shift()!;
      try {
        const root = xmlParser.parse(await readFeed(bulletinUrl(id), 5000)).alert;
        if (!root || capId(root.identifier) !== id) throw new Error('Invalid CAP response');
        roots.push(root);
      } catch { failures++; }
    }
  }));
  if (!roots.length && (parsed.rss?.channel == null || ids.size || parsed.rss.channel.item)) {
    throw new Error('No readable SACHET CAP bulletins');
  }
  if (failures || pending.length) console.warn('[SACHET] unresolved CAP links:', failures + pending.length);
  const superseded = cancelled;
  for (const root of roots) {
    if (!/^(cancel|update)$/i.test(root?.msgType) || root.status !== 'Actual' || root.scope !== 'Public') continue;
    for (const ref of asString(root.references).split(/\s+/)) {
      const id = capId(ref.split(',')[1]);
      if (id && (id !== capId(root.identifier) || root.msgType === 'Cancel')) superseded.add(id);
    }
  }
  const alerts = new Map<string, SachetAlert>();
  for (const root of roots) {
    for (const alert of fromCap(root)) {
      if (!superseded.has(alert.identifier) && (!alerts.has(alert.identifier) || alerts.get(alert.identifier)!.sent < alert.sent)) {
        alerts.set(alert.identifier, alert);
      }
    }
  }
  return [...alerts.values()];
}

type Snapshot = {
  alerts: SachetAlert[]; lastUpdated: string; sourceUrl: string; cancelled: string[];
  complete: boolean; rawCount: number;
};
let snapshot: Snapshot | undefined;
let refresh: Promise<Snapshot> | undefined;

async function fetchSnapshot(): Promise<Snapshot> {
  let alerts: SachetAlert[];
  let sourceUrl = SACHET_INDEX;
  let complete = false;
  let rawCount = 0;
  const cancelled = new Set<string>();
  try {
    const rows = JSON.parse(await readFeed(sourceUrl));
    alerts = parseSachetIndex(rows);
    rawCount = rows.length;
    complete = rows.every((r: any) => {
      const start = instant(r?.effective_start_time);
      const end = instant(r?.effective_end_time);
      return r?.identifier && start && end && end > start;
    });
    for (const r of rows) if (r?.msgType === 'Cancel') cancelled.add(capId(r.identifier));
  } catch (error) {
    console.warn('[SACHET] index unavailable, trying CAP:', (error as Error).message);
    sourceUrl = PUBLIC_SACHET_FEED_URL;
    const body = await readFeed(sourceUrl);
    alerts = await readCapFeed(body, cancelled);
    rawCount = Math.max(alerts.length, (body.match(/FetchXMLFile\?identifier=/g) || []).length);
  }
  alerts = alerts.filter(a => !cancelled.has(a.identifier));
  console.info(JSON.stringify({ source: 'sachet-cap', stage: 'parse', rawCount, valid: alerts.length, complete,
    excludedOrDuplicates: rawCount - alerts.length, cancelled: cancelled.size, withPoint: alerts.filter(a => a.centroid).length }));
  snapshot = { alerts, sourceUrl, complete, rawCount, cancelled: [...cancelled], lastUpdated: new Date().toISOString() };
  return snapshot;
}

export async function getSachetAlerts(clientEtag?: string) {
  let data = snapshot;
  let cacheStatus: 'LIVE_FETCH' | 'ETAG_CACHED' | 'FALLBACK_SNAPSHOT' = 'ETAG_CACHED';
  if (!data || Date.now() - Date.parse(data.lastUpdated) >= 45000) {
    try {
      refresh ??= fetchSnapshot().finally(() => { refresh = undefined; });
      data = await refresh;
      cacheStatus = 'LIVE_FETCH';
    } catch (err) {
      if (!data || !data.alerts.some(a => !isAlertExpired(a))) throw err;
      console.warn('[SACHET] using last successful snapshot:', (err as Error).message);
      cacheStatus = 'FALLBACK_SNAPSHOT';
    }
  }
  const cancelled = new Set(data.cancelled);
  const alerts = data.alerts.flatMap(a => {
    const entry = details.get(a.identifier);
    if (entry && entry.until > Date.now() && entry.alert.indexVersion === a.indexVersion) {
      if (entry.withdrawn) cancelled.add(a.identifier);
      else a = entry.alert;
    }
    return cancelled.has(a.identifier) || isAlertExpired(a) ? [] : [a];
  });
  const etag = '"' + contentHash(JSON.stringify([alerts, data.complete, cacheStatus === 'FALLBACK_SNAPSHOT'])) + '"';
  return { ...data, cancelled: [...cancelled], alerts, etag, isModified: clientEtag !== etag, cacheStatus };
}

// Enrichment is worker-only. Failure of one detail/geometry request must not
// remove the official index record or block the first render of the map.
const details = new Map<string, { until: number; alert: SachetAlert; withdrawn?: boolean }>();
export async function enrichSachet(alerts: SachetAlert[], cancelled: string[]): Promise<SachetAlert[]> {
  const records = [...alerts];
  const deadline = Date.now() + 30000;
  let cursor = 0;
  for (const [id, entry] of details) if (entry.until < Date.now()) details.delete(id);
  await Promise.all(Array.from({ length: Math.min(5, records.length) }, async () => {
    while (cursor < records.length && Date.now() < deadline) {
      const i = cursor++;
      const base = records[i];
      const id = base.identifier;
      const cached = details.get(id);
      if (cached && cached.alert.indexVersion === base.indexVersion) {
        if (cached.withdrawn) cancelled.push(id);
        else records[i] = cached.alert;
        continue;
      }
      let alert = { ...base };
      try {
        if (/^\d+$/.test(id)) {
          const root = xmlParser.parse(await readFeed(bulletinUrl(id), 5000)).alert;
          if (capId(root?.identifier) !== id) throw new Error('Unexpected CAP identity');
          if (root.msgType === 'Update' && root.status === 'Actual' && root.scope === 'Public') {
            for (const ref of asString(root.references).split(/\s+/)) {
              const previous = capId(ref.split(',')[1]);
              if (previous && previous !== id) cancelled.push(previous);
            }
          }
          if ((root.status && root.status !== 'Actual') || (root.scope && root.scope !== 'Public') || root.msgType === 'Cancel') {
            details.set(id, { alert: base, withdrawn: true, until: Date.now() + 300000 });
            cancelled.push(id);
            continue;
          }
          const [cap] = fromCap(root, base.centroid);
          if (cap) {
            alert = { ...cap, indexVersion: base.indexVersion,
              originalHeadline: base.headline !== cap.headline ? base.headline : undefined,
              instruction: cap.instruction || base.instruction,
              areaDesc: cap.areaDesc === 'Designated warning zone' ? base.areaDesc : cap.areaDesc,
            };
          }
          else if (root.info && asArray(root.info).every(info => instant(info.expires) && Date.parse(info.expires) <= Date.now())) {
            details.set(id, { alert: base, withdrawn: true, until: Date.now() + 300000 });
            cancelled.push(id);
            continue;
          }
          if (!alert.polygon && asArray(root.info).some(info =>
            asArray(info.parameter).some(p => p?.valueName === 'Polygon URL'))) {
            const doc = xmlParser.parse(await readFeed(SACHET_BASE + 'FetchPolygonXMLFile?identifier=' + id, 6000)).alert;
            if (capId(doc?.identifier) === id) {
              alert.polygons = asArray(doc.polygon).map(parseCapPolygon).filter(p => p !== undefined);
              alert.polygon = alert.polygons[0];
              alert.centroid ??= calculateCentroid(alert.polygon);
            }
          }
        }
      } catch (error) {
        console.warn(JSON.stringify({ source: 'sachet-cap', stage: 'detail', id, error: (error as Error).name }));
      }
      records[i] = alert;
      if (alert.polygon || alert.circle) details.set(id, { alert, until: Date.now() + 600000 });
    }
  }));
  for (const base of alerts) {
    if (cancelled.includes(base.identifier)) {
      details.set(base.identifier, { alert: base, withdrawn: true, until: Date.now() + 300000 });
    }
  }
  return records.filter(a => !cancelled.includes(a.identifier) && !isAlertExpired(a));
}

export async function supplementBulletin(a: SachetAlert): Promise<void> {
  if (!a.centroid && a.areaDesc !== 'Designated warning zone' && !/[,;]|districts/i.test(a.areaDesc)) {
    const places = await geocodePlaces(a.areaDesc + ', India', 2);
    const match = places?.length === 1 ? places[0] : null;
    if (match && match.country === 'India' && isWithinIndiaBounds(match.lat, match.lng)) {
      a.centroid = [match.lat, match.lng];
      a.approximate = true;
    }
  }
  if (!isMostlyLatinText(a.headline)) {
    const translated = await translateToEnglish(a.headline);
    const numbers = (s: string) => (s.match(/[\p{N}]+(?:[.,]\p{N}+)*/gu) || []).join('|');
    if (translated && numbers(translated) === numbers(a.headline)) a.translation = translated;
  }
}
