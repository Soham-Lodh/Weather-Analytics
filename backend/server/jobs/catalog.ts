import { HISTORICAL_DISASTERS_CATALOG } from '../data/historicalDisasters';
import { supabaseRest } from '../db/supabase';

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 80);
}

// Discovery and backfill must agree on identity. A failed lookup should stop
// the catalog pass, not launch research or insertions for every existing item.
export async function catalogEntries() {
  const entries = HISTORICAL_DISASTERS_CATALOG.map(item => {
    const year = item.eventDate ? new Date(item.eventDate).getUTCFullYear() : item.year;
    const eventKey = `${slug(item.disasterType)}-${slug(item.state || item.location || 'india')}-${year}-${slug(item.eventName)}`;
    return { item, year, eventKey };
  });
  const existing = new Set<string>();
  for (let i = 0; i < entries.length; i += 15) {
    const keys = entries.slice(i, i + 15).map(entry => entry.eventKey).join(',');
    const rows = await supabaseRest<{ event_key: string }[]>(`canonical_events?event_key=in.(${keys})&select=event_key`);
    for (const row of rows) existing.add(row.event_key);
  }
  return entries.map(entry => ({ ...entry, present: existing.has(entry.eventKey) }));
}
