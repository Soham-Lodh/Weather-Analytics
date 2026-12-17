import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSachetIndex, readCapFeed, getSachetAlerts, enrichSachet } from '../server/sachet.ts';
import { officialEvent, persistSachetBatch } from '../server/ingestion/sachetEvents.ts';
import { coverageDistanceKm } from '../server/lib/proximityAlerts.ts';
import { createApp } from '../server/app.ts';
import { cache } from '../server/lib/cache.ts';
import { verificationFromSignals } from '../server/lib/verification.ts';
import { findBestCorrelation } from '../server/lib/correlation.ts';

const iso = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();
const row = {
  identifier: 123, effective_start_time: iso(-10), effective_end_time: iso(240),
  warning_message: 'भारी वर्षा', area_description: 'असम', disaster_type: 'Heavy Rain',
  severity_color: 'orange', centroid: '92.2,26.1', actual_lang: 'hi',
};
const cap = (id: string, type = 'Alert', refs = '') => `<cap:alert xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
  <cap:identifier>IN-${id}_53</cap:identifier><cap:status>Actual</cap:status><cap:scope>Public</cap:scope>
  <cap:msgType>${type}</cap:msgType><cap:references>${refs}</cap:references><cap:sent>${iso(-5)}</cap:sent>
  <cap:info><cap:language>en-IN</cap:language><cap:event>Flood</cap:event><cap:expires>${iso(10)}</cap:expires>
  <cap:area><cap:areaDesc>A</cap:areaDesc><cap:polygon>20,80 20,81 21,81 21,80 20,80</cap:polygon></cap:area>
  <cap:area><cap:areaDesc>B</cap:areaDesc><cap:circle>25,86 10</cap:circle></cap:area></cap:info></cap:alert>`;

test('national feed preserves Hindi, unmappable text, true expiry and distinct same-message IDs', () => {
  const alerts = parseSachetIndex([row, row, { ...row, identifier: 124, centroid: '' },
    { ...row, identifier: 125, effective_end_time: iso(-1) }, { ...row, identifier: 126, msgType: 'Cancel' }]);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].headline, row.warning_message);
  assert.equal(alerts[0].expires, row.effective_end_time);
  assert.deepEqual(alerts[0].centroid, [26.1, 92.2]);
  assert.equal(alerts[1].areaDesc, row.area_description);
  assert.equal(alerts[1].centroid, undefined);
  assert.deepEqual(parseSachetIndex([]), []);
  assert.throws(() => parseSachetIndex([{ wrong: true }]));
});

test('multi-area CAP, update references, cancellation, legitimate empty feed and malformed XML', async () => {
  const [a] = await readCapFeed(cap('123'));
  assert.equal(a.areaDesc, 'A; B');
  const dto = officialEvent(a, iso(0));
  assert.equal(coverageDistanceKm(dto, 20.5, 80.5), 0);
  assert.equal(coverageDistanceKm(dto, 25, 86.02), 0);
  assert.equal(coverageDistanceKm({ ...dto, stale: true }, 25, 86), Infinity);
  const rss = (type: string) => '<rss><channel><item>' + cap('123') + cap('124', type, 'NDMA,IN-123_53,now') + '</item></channel></rss>';
  assert.deepEqual((await readCapFeed(rss('Update'))).map(x => x.identifier), ['124']);
  assert.deepEqual(await readCapFeed(rss('Cancel')), []);
  assert.deepEqual(await readCapFeed('<rss><channel/></rss>'), []);
  await assert.rejects(readCapFeed('<alert><broken>'));
});

test('50 distinct index records reach Express without a DB, revalidate, survive outage, then clear on live zero', async t => {
  const original = fetch;
  const clock = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => clock() + offset);
  const rows = Array.from({ length: 50 }, (_, i) => ({ ...row, identifier: 123 + i }));
  let body = JSON.stringify([...rows, row]);
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: body ? 200 : 503 }));
  process.env.SUPABASE_URL = '';
  process.env.SOURCE_SACHET_ENABLED = 'true';
  const server = createApp({ serveStatic: false }).listen(0);
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = 'http://127.0.0.1:' + addr.port + '/api/events/active';
  const response = await original(url);
  const data = await response.json() as { count: number; items: { verificationStatus: string }[] };
  assert.equal(data.count, 50);
  assert.equal(data.items[0].verificationStatus, 'OFFICIAL_VERIFIED');
  const headers = { 'If-None-Match': response.headers.get('etag')! };
  assert.equal((await original(url, { headers })).status, 304);
  body = cap('123', 'Cancel');
  await enrichSachet(parseSachetIndex([row]), []);
  assert.equal((await getSachetAlerts()).alerts.length, 49);
  offset += 60000;
  body = '';
  cache.invalidate('present');
  const degraded = await (await original(url, { headers })).json() as { count: number; items: { stale: boolean }[] };
  assert.equal(degraded.count, 49);
  assert.ok(degraded.items.every((item: { stale: boolean }) => item.stale));
  body = '[]';
  offset += 60000;
  cache.invalidate('present');
  assert.equal(((await (await original(url, { headers })).json()) as { count: number }).count, 0);
});

test('HTML-transformed RSS follows distinct official IDs only', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => { requests.push(url); return new Response(cap('123')); });
  const alerts = await readCapFeed('<html>' + '<br>'.repeat(500) + '<a href="FetchXMLFile?identifier=123">Link</a></html>');
  assert.equal(alerts[0].identifier, '123');
  assert.deepEqual(requests, ['https://sachet.ndma.gov.in/cap_public_website/FetchXMLFile?identifier=123']);
});

test('upsert retries reuse evidence, revisions retain one canonical key and link separate evidence', async t => {
  process.env.SUPABASE_URL = 'https://fixture.test';
  process.env.SUPABASE_SECRET_KEY = 'test';
  const hashes = new Set(), keys = new Set(), links = new Set();
  let failOnce = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const [item] = JSON.parse(String(init.body));
    if (url.includes('/source_observations?')) {
      hashes.add(item.content_hash);
      return Response.json([{ ...item, id: item.content_hash }]);
    }
    if (url.includes('/canonical_events?')) {
      keys.add(item.event_key);
      return Response.json([{ ...item, id: 'stable', created_at: iso(-1) }]);
    }
    if (url.includes('/event_sources?')) {
      if (failOnce) { failOnce = false; return new Response('', { status: 400 }); }
      links.add(item.source_observation_id);
    }
    return Response.json([]);
  });
  const [a] = parseSachetIndex([row]);
  const save = () => persistSachetBatch([a], 'source', iso(0));
  await assert.rejects(save());
  await save();
  await save();
  assert.equal(hashes.size, 1);
  a.severity = 'Extreme';
  await save();
  assert.equal(keys.size, 1);
  assert.equal(links.size, 2);
});

test('news can correlate with official evidence, duplicated publisher cannot self-verify', () => {
  const signal = { source: { source_type: 'NEWS' as const, trust_weight: 0.55 }, publisher: 'One', publishedAt: iso(-1) };
  assert.equal(verificationFromSignals([signal, signal]).status, 'PENDING');
  assert.equal(verificationFromSignals([signal, { ...signal, publisher: 'Two' }]).status, 'CROSS_SOURCE_VERIFIED');
  const match = findBestCorrelation([{ id: 'official', title: 'Flood', event_type: 'Flood', state: 'Odisha',
    district: null, latitude: 20, longitude: 85, last_observed_at: iso(-2), started_at: iso(-10) }],
    { title: 'Flood affects Odisha', eventType: 'Flood', lat: 20, lng: 85, observedAt: iso(-3) });
  assert.equal(match?.id, 'official');
});

test('regional and English CAP information preserve distinct areas in the same validity window', async () => {
  const original = cap('900');
  const regional = original.match(/<cap:info>[\s\S]*?<\/cap:info>/)![0]
    .replace('en-IN', 'hi-IN').replace('Flood', 'बाढ़')
    .replace(/<cap:area>[\s\S]*<\/cap:area>/, '<cap:area><cap:areaDesc>C</cap:areaDesc></cap:area>');
  const [a] = await readCapFeed(original.replace('<cap:info>', regional + '<cap:info>'));
  assert.equal(a.event, 'Flood');
  assert.match(a.areaDesc, /C/);
  assert.equal(a.polygons?.length, 1);
  assert.equal(a.circles?.length, 1);
});

test('admin report API rejects guests and authenticated non-admins, ignoring client claims', async t => {
  process.env.SUPABASE_URL = 'https://db.test';
  process.env.SUPABASE_SECRET_KEY = 'fixture';
  const local = fetch;
  t.mock.method(globalThis, 'fetch', async (url: string) => Response.json(
    url.includes('/auth/v1/user') ? {id:'fixture',role:'admin'} : [{role:'user'}]));
  const app = createApp({serveStatic:false});
  app.set('env', 'test');
  const server = app.listen(0);
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = 'http://127.0.0.1:' + addr.port + '/api/admin/reports';
  assert.equal((await local(url)).status, 401);
  assert.equal((await local(url, {headers:{Authorization:'Bearer fixture'}})).status, 403);
});

test('database writes send the first polygon once and restore the map alias on read', async t => {
  const { listActiveCanonicalEvents } = await import('../server/repositories/canonicalEvents.ts');
  process.env.SUPABASE_URL = 'https://fixture.test';
  process.env.SUPABASE_SECRET_KEY = 'fixture';
  const [alert] = await readCapFeed(cap('919'));
  assert.ok(alert.polygon);
  const previous = process.env.SOURCE_SACHET_ENABLED;
  process.env.SOURCE_SACHET_ENABLED = 'false';
  t.after(() => {
    if (previous === undefined) delete process.env.SOURCE_SACHET_ENABLED;
    else process.env.SOURCE_SACHET_ENABLED = previous;
  });
  let saved: Record<string, unknown> | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/present_event_details?')) return Response.json([saved]);
    const [item] = JSON.parse(String(init.body || '[]'));
    if (url.includes('/source_observations?')) {
      assert.equal(item.raw_payload.polygon, undefined);
      assert.deepEqual(item.raw_payload.polygons, alert.polygons);
      return Response.json([{ ...item, id: 'observation' }]);
    }
    if (url.includes('/canonical_events?')) {
      assert.equal(item.sachet_payload.polygon, undefined);
      saved = { ...item, id: 'canonical', created_at: iso(-1) };
      return Response.json([saved]);
    }
    return Response.json([]);
  });
  await persistSachetBatch([alert], 'source', iso(0));
  const [event] = (await listActiveCanonicalEvents()).items;
  assert.deepEqual(event.official?.polygon, alert.polygon);
  assert.deepEqual(event.official?.polygons, alert.polygons);
});
