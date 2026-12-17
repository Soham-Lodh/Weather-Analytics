import { supabaseRest } from '../db/supabase';
import { cache } from '../lib/cache';
import { contentHash } from '../lib/contentHash';
import { extractLocationsFromText } from '../lib/geocoding';
import type { SachetAlert } from '../types/disaster';
import type { CanonicalEventDto } from '../types/canonicalEvent';

export function officialEvent(alert: SachetAlert, retrieved: string): CanonicalEventDto {
  const eventKey = 'sachet-' + alert.identifier;
  const { state } = extractLocationsFromText(alert.areaDesc);
  return {
    id: eventKey, eventKey, title: alert.headline, eventType: alert.category,
    status: 'ACTIVE', severity: alert.severity, urgency: alert.urgency, certainty: alert.certainty,
    description: alert.description, instruction: alert.instruction, locationName: alert.areaDesc,
    official: alert, state: alert.state || state, district: alert.district, country: 'India', latitude: alert.centroid?.[0], longitude: alert.centroid?.[1],
    startedAt: alert.effective, presentUntil: alert.expires, lastObservedAt: retrieved,
    lastVerifiedAt: retrieved, verificationStatus: 'OFFICIAL_VERIFIED', verificationScore: 1,
    verificationMethod: 'SACHET_CAP', verificationReason: 'Public warning issued through NDMA SACHET.',
    locationConfidence: alert.approximate ? 0.4 : alert.centroid ? 1 : 0, sourceCount: 1,
    citations: [{ id: 'S1', sourceType: 'OFFICIAL', sourceName: 'NDMA SACHET', publisher: alert.sender,
      title: alert.headline, url: alert.webUrl, retrievedAt: retrieved }],
    createdAt: retrieved, updatedAt: retrieved,
  };
}

// An alert ID identifies one official bulletin, even if several districts use
// the same message. Retry all four upserts together to repair interrupted runs.
export async function persistSachetBatch(alerts: SachetAlert[], sourceId: string, retrieved: string) {
  // The parser also exposes the first polygon as a convenience alias. Do
  // not upload that boundary twice to each table. Preserve the original
  // hash below so a storage-only change never creates a new evidence row.
  const payloads = alerts.map(a => a.polygon && a.polygon === a.polygons?.[0]
    ? { ...a, polygon: undefined } : a);
  const events = payloads.map(a => officialEvent(a, retrieved));
  // Keep previous observations linked. A change to content or boundaries
  // creates a revision, while a repeat only refreshes retrieved_at.
  const revisions = alerts.map(({translation, indexVersion, ...a}) => contentHash(JSON.stringify(a)));
  const external = events.map((e, i) => e.eventKey + ':' + revisions[i]);
  const geometry = (event: CanonicalEventDto) => event.latitude == null || event.longitude == null
    ? null : `SRID=4326;POINT(${event.longitude} ${event.latitude})`;
  const merge = (rows: unknown[]) => ({
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: JSON.stringify(rows),
  });
  const observations = await supabaseRest<Array<{id: string; external_id: string}>>(
    'source_observations?on_conflict=source_id,content_hash&select=id,external_id',
    merge(events.map((e, i) => ({
      source_id: sourceId, external_id: external[i], content_hash: revisions[i],
      title: e.title, raw_content: e.description, raw_payload: payloads[i], source_url: alerts[i].webUrl,
      publisher: alerts[i].sender, published_at: alerts[i].sent, retrieved_at: retrieved,
      location_text: e.locationName, geometry: geometry(e), event_category: e.eventType,
    }))),
  );
  const canonical = await supabaseRest<Array<{id: string; event_key: string; created_at: string}>>(
    'canonical_events?on_conflict=event_key&select=id,event_key,created_at',
    merge(events.map(e => ({
      event_key: e.eventKey, title: e.title, event_type: e.eventType, status: e.status,
      severity: e.severity, urgency: e.urgency, certainty: e.certainty, description: e.description,
      instruction: e.instruction || null, location_name: e.locationName, state: e.state || null, country: 'India',
      sachet_payload: e.official, district: e.district || null,
      geometry: geometry(e), centroid: geometry(e), location_confidence: e.locationConfidence,
      started_at: e.startedAt, last_observed_at: e.lastObservedAt, last_verified_at: retrieved,
      present_until: e.presentUntil, ended_at: null, archived_at: null, verification_status: e.verificationStatus,
      verification_method: e.verificationMethod, verification_reason: e.verificationReason,
      verification_score: e.verificationScore,
    }))),
  );
  cache.invalidate('present');
  const revIds = new Map(observations.map(o => [o.external_id, o.id]));
  const ids = new Map(events.map((e, i) => [e.eventKey, revIds.get(external[i])]));
  if (canonical.length !== events.length || canonical.some(e => !ids.get(e.event_key))) {
    throw new Error('Incomplete SACHET upsert response');
  }
  await Promise.all([
    supabaseRest('event_observations?on_conflict=event_id,observation_id', merge(canonical.map(e => ({
      event_id: e.id, observation_id: ids.get(e.event_key), match_score: 1, relationship: 'CREATE_NEW',
    })))),
    supabaseRest('event_sources?on_conflict=event_id,source_id,source_observation_id', merge(canonical.map(e => ({
      event_id: e.id, source_id: sourceId, source_observation_id: ids.get(e.event_key), citation_id: 'S-' + ids.get(e.event_key)!.slice(0,8),
    })))),
  ]);
  const byKey = new Map(events.map(e => [e.eventKey, e]));
  console.info(JSON.stringify({ stage: 'sachet.persist', observations: observations.length, retrieved,
    events: canonical.map(e => {
      const event = byKey.get(e.event_key)!;
      return { id: e.id, key: e.event_key, verified: event.verificationStatus, effective: event.startedAt,
        expires: event.presentUntil, point: event.latitude != null, polygons: event.official?.polygons?.length,
        circles: event.official?.circles?.length };
    }) }));
  return canonical.filter(e => Date.parse(e.created_at) >= Date.parse(retrieved)).length;
}
