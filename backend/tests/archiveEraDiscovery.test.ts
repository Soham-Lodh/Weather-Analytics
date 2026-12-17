import test from 'node:test';
import assert from 'node:assert/strict';
import { cache } from '../server/lib/cache';
import { buildFilteredIndiaArchive } from '../server/aiGateway';

test('1990s archive filter returns era-discovered disasters without requiring RSS citations', async () => {
  const items = await buildFilteredIndiaArchive(3, { decadeFilter: '1990s' });

  assert.ok(items.length > 0);
  assert.ok(items.every((item) => item.decade === '1990s'));
  assert.ok(items.every((item) => item.eventDate));
});

test('RSS outage only returns matching historical dossiers with their catalog provenance', async t => {
  // The earlier discovery test may have populated both caches from live RSS.
  cache.clear('evidence');
  cache.clear('news');
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  const items = await buildFilteredIndiaArchive(1, {
    decadeFilter: '1990s', categoryFilter: 'Cyclone', stateFilter: 'Odisha',
  });
  assert.equal(items.length, 1);
  assert.ok(items[0].sources.length);
  assert.ok(items[0].retrievalMetadata.queriesExecuted.includes('historical_catalog'));
  const unsupported = await buildFilteredIndiaArchive(1, {
    decadeFilter: '1990s', categoryFilter: 'Landslide', stateFilter: 'Uttarakhand',
  });
  assert.deepEqual(unsupported, []);
});
