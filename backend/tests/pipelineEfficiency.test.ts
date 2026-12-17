import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { searchGoogleNews } from '../server/googleNews.ts';
import { createApp } from '../server/app.ts';
import { cache } from '../server/lib/cache.ts';
import { runNotificationJob } from '../server/jobs/notificationJob.ts';
import { runEmbeddingJob } from '../server/jobs/embeddingJob.ts';
import { recentMaintenanceRun } from '../server/jobs/scheduler.ts';
import { catalogEntries } from '../server/jobs/catalog.ts';
import { generateEmbedding, getEmbeddingProvider } from '../server/lib/embedding.ts';

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SECRET_KEY = 'fixture';
process.env.SOURCE_SACHET_ENABLED = 'false';
process.env.GEMINI_API_KEY = 'fixture';

async function fixture(t: TestContext, handler: (url: URL, init?: RequestInit) => Response) {
  for (const store of ['past', 'present', 'health']) cache.clear(store);
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => handler(new URL(target), init));
  const server = createApp({ serveStatic: false }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return (path: string, headers?: Record<string, string>) =>
    request(`http://127.0.0.1:${address.port}/api/${path}`, { headers });
}

test('cache shares work, retries failures and protects newer data from in-flight invalidation', async () => {
  let resolve!: (value: number) => void;
  const delayed = new Promise<number>(done => { resolve = done; });
  const load = () => cache.getOrLoad('test', 'key', 30, () => delayed);
  const first = load();
  const second = cache.getOrLoad('test', 'key', 30, async () => 99);
  cache.invalidate('test');
  assert.equal(await cache.getOrLoad('test', 'key', 30, async () => 2), 2);
  resolve(1);
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.equal(cache.get('test', 'key'), 2);
  await assert.rejects(cache.getOrLoad('test', 'retry', 30, async () => { throw Error('offline'); }));
  assert.equal(await cache.getOrLoad('test', 'retry', 30, async () => 3), 3);
  for (let i = 0; i < 257; i++) cache.set('test', String(i), i, 30);
  assert.equal(cache.get('test', '0'), undefined);
});

test('concurrent archive filters share pages, use claims first and revalidate the same snapshot', async t => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: crypto.randomUUID(), event_key: 'f-' + i, title: 'Flood incident in Odisha ' + i, status: 'ARCHIVED',
    event_type: 'Flood', state: 'Odisha', latitude: 20, longitude: 85, country: 'India', severity: 'Moderate',
    started_at: '2022-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
    verification_status: 'CROSS_SOURCE_VERIFIED', citations: [],
  }));
  const calls: URL[] = [];
  const get = await fixture(t, url => {
    calls.push(url);
    if (url.pathname.endsWith('/past_canonical_events')) return Response.json(rows);
    if (url.pathname.endsWith('/canonical_event_claims')) return Response.json([
      { event_id: rows[1].id, claim_type: 'impact', claim_value: 'Roads flooded' },
    ]);
    return Response.json([
      { event_id: rows[0].id, content: JSON.stringify({ eventName: 'Stored record', state: 'Odisha', sources: [] }) },
      { event_id: rows[2].id, content: 'invalid JSON' },
    ]);
  });
  const [first, ...others] = await Promise.all(['', '?state=Goa', '', '', ''].map(query => get('past/archive' + query)));
  const data = await first.json() as { count: number; items: { id: string; eventName: string }[] };
  assert.equal(data.count, 100);
  assert.equal(data.items[0].eventName, 'Stored record');
  assert.deepEqual(data.items.map((item: { id: string }) => item.id), rows.map(row => row.id));
  assert.equal((await others[0].json() as { count: number }).count, 0);
  const etag = first.headers.get('etag')!;
  assert.ok(etag);
  assert.equal((await get('past/archive', { 'If-None-Match': etag })).status, 304);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].searchParams.get('event_id')?.includes(rows[1].id), false);
});

test('cached Present drops expired events even on a conditional request and readiness makes no reads', async t => {
  let reads = 0;
  const get = await fixture(t, () => { reads++; return Response.json([]); });
  assert.equal((await get('ready')).status, 204);
  assert.equal(reads, 0);
  const now = Date.now();
  cache.set('present', 'active:list', { count: 1, items: [{ id: 'a', presentUntil: new Date(now + 60000).toISOString() }] }, 300);
  const first = await get('events/active');
  assert.equal((await first.json() as { count: number }).count, 1);
  t.mock.method(Date, 'now', () => now + 61000);
  const after = await get('events/active', { 'If-None-Match': first.headers.get('etag')! });
  assert.equal(after.status, 200);
  assert.equal((await after.json() as { count: number }).count, 0);
  assert.equal(reads, 0);
  await Promise.all(Array.from({ length: 10 }, () => get('health')));
  assert.equal(reads, 1);
});

test('no active warnings means no contact, subscription or location queries', async t => {
  const tables: string[] = [];
  await fixture(t, url => {
    tables.push(url.pathname.split('/').pop()!);
    return Response.json(url.pathname.endsWith('/claim_present_job') ? true : []);
  });
  assert.equal((await runNotificationJob()).status, 'COMPLETED');
  assert.ok(tables.includes('present_event_details'));
  assert.ok(!tables.some(table => ['subscriptions', 'phone_numbers', 'profiles', 'user_locations_geo'].includes(table)));
});

test('only recent successful maintenance skips a run and catalog presence is read in bounded batches', async t => {
  const now = Date.now();
  const calls: URL[] = [];
  await fixture(t, url => {
    calls.push(url);
    if (url.pathname.endsWith('/canonical_events')) return Response.json([]);
    return Response.json([{ finished_at: new Date(now - 1000).toISOString() }]);
  });
  assert.equal(await recentMaintenanceRun('citizen_verification', now), null);
  assert.equal(calls.length, 0);
  assert.equal(await recentMaintenanceRun('embedding', now), now - 1000);
  assert.equal(calls[0].searchParams.get('status'), 'eq.COMPLETED');
  assert.equal(await recentMaintenanceRun('embedding', now + 86400000), null);
  const entries = await catalogEntries();
  assert.equal(calls.length - 2, Math.ceil(entries.length / 15));
  assert.ok(entries.every(entry => !entry.present));
});

test('embedding worker joins current metadata, shares calls and writes only missing vectors', async t => {
  const provider = getEmbeddingProvider();
  const current = { embedding_provider: provider.providerName, embedding_model: provider.modelName, embedding_dimensions: provider.dimensions };
  let embeds = 0;
  const requests: URL[] = [];
  await fixture(t, (url, init) => {
    requests.push(url);
    if (url.hostname === 'generativelanguage.googleapis.com') {
      embeds++;
      return Response.json({ embedding: { values: Array(provider.dimensions).fill(0.1) } });
    }
    if (url.pathname.endsWith('/canonical_events')) return Response.json([{ event_embeddings: current }]);
    if (url.pathname.endsWith('/source_observations')) return Response.json([{ source_embeddings: [current] }]);
    if (url.pathname.endsWith('/search_documents') && init?.method !== 'PATCH') {
      return Response.json([{ id: 'missing', title: 'Flood', content: 'Test' }]);
    }
    if (url.pathname.endsWith('/job_runs')) return Response.json([{ id: 'job' }]);
    return Response.json([]);
  });
  const [result] = await Promise.all([runEmbeddingJob(), runEmbeddingJob(), generateEmbedding('Flood. Test')]);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.recordsCreated, 0);
  assert.equal(result.recordsUpdated, 1);
  assert.equal(embeds, 1);
  assert.equal(requests.filter(url => url.pathname.endsWith('/canonical_events')).length, 1);
  assert.ok(requests.some(url => url.searchParams.get('or')?.includes('embedding.is.null')));
});

test('news readers share RSS across display limits but handle outages independently and retry', async t => {
  let reads = 0;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await fixture(t, () => {
    reads++;
    if (reads === 1) return new Response('', { status: 429, headers: { 'Retry-After': '90' } });
    return new Response('<rss><channel><title>News</title></channel></rss>');
  });
  const query = 'Odisha flood';
  const [fallback, strict] = await Promise.allSettled([
    searchGoogleNews(query, { maxResults: 1 }),
    searchGoogleNews(query, { maxResults: 12, throwOnError: true }),
  ]);
  assert.deepEqual(fallback, { status: 'fulfilled', value: [] });
  assert.equal(strict.status, 'rejected');
  now += 70000;
  await assert.rejects(searchGoogleNews('Kerala flood', { throwOnError: true }), /429/);
  assert.equal(reads, 1);
  now += 21000;
  assert.deepEqual(await searchGoogleNews(query, { throwOnError: true }), []);
  assert.equal(reads, 2);
});

test('a partial archive is retried and claims beyond the first page take precedence', async t => {
  const event = { id: crypto.randomUUID(), title: 'Flood', status: 'ARCHIVED', event_type: 'Flood',
    event_key: 'flood', state: 'Odisha', verification_status: 'CROSS_SOURCE_VERIFIED', citations: [] };
  const offsets: string[] = [];
  let failing = true;
  let snapshotReads = 0;
  const get = await fixture(t, url => {
    if (url.pathname.endsWith('/past_canonical_events')) return Response.json([event]);
    if (url.pathname.endsWith('/canonical_event_claims')) {
      if (failing) return new Response('unavailable', { status: 400 });
      const offset = url.searchParams.get('offset')!;
      offsets.push(offset);
      return Response.json(offset === '0' ? Array.from({length: 200}, () => ({ event_id: 'other' })) :
        [{ event_id: event.id, claim_type: 'impact', claim_value: 'Road closure' }]);
    }
    snapshotReads++;
    return Response.json([]);
  });
  const partial = await get('past/archive');
  assert.equal(partial.headers.get('cache-control'), 'no-store');
  assert.equal((await partial.json() as { partial: boolean }).partial, true);
  failing = false;
  assert.equal((await get('past/archive')).status, 200);
  assert.deepEqual(offsets, ['0', '200']);
  assert.equal(snapshotReads, 1);
});
