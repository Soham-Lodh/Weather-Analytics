import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { createApp } from '../server/app.ts';
import { verifyWorkflow } from '../server/jobs/cronAuth.ts';
import { recentScheduledRun } from '../server/jobs/scheduler.ts';
import { backendOrigin, dispatch, tasksFor } from '../../.github/scripts/dispatch.mjs';

const host = 'weather-analytics-j0i1.onrender.com';
const origin = 'https://' + host;
const issuer = 'https://token.actions.githubusercontent.com';
const claims = {
  repository: 'Soham-Lodh/Weather-Analytics', repository_id: '1377247792', repository_owner_id: '185178672',
  workflow_ref: 'Soham-Lodh/Weather-Analytics/.github/workflows/aapda-jobs.yml@refs/heads/master',
  ref: 'refs/heads/master', event_name: 'schedule',
};
const oidc = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://issuer.test/token?version=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-runner',
};

test('only a signed, current GitHub scheduler identity for the exact endpoint is accepted', async () => {
  const pair = await generateKeyPair('RS256');
  const getKey = async () => pair.publicKey;
  const sign = (changes: JWTPayload = {}) => new SignJWT({
    ...claims, iss: issuer, aud: origin + '/api/jobs/ingest', ...changes,
  }).setProtectedHeader({ alg: 'RS256' }).setIssuedAt().setNotBefore('0s')
    .setExpirationTime(changes.exp ?? '5m').sign(pair.privateKey);
  const token = await sign();
  assert.equal(await verifyWorkflow(token, 'ingest', getKey), 'schedule');
  assert.equal(await verifyWorkflow(await sign({ event_name: 'workflow_dispatch' }), 'ingest', getKey), 'workflow_dispatch');
  await assert.rejects(verifyWorkflow(token, 'notifications', getKey));
  const other = await generateKeyPair('RS256');
  await assert.rejects(verifyWorkflow(token, 'ingest', async () => other.publicKey));
  for (const invalid of [
    { exp: 1000 }, { iss: 'https://other.test' }, { repository_id: '1' }, { repository_owner_id: '2' },
    { ref: 'refs/heads/feature' }, { event_name: 'pull_request' }, { workflow_ref: 'unsafe' },
    { job_workflow_ref: 'untrusted' }, { repository: 'other/fork' },
  ]) await assert.rejects(verifyWorkflow(await sign(invalid), 'ingest', getKey));
});

test('Supabase header and legacy body both authenticate, the check never runs any worker', async t => {
  process.env.CRON_SECRET = 'fixture-only';
  delete process.env.RENDER_EXTERNAL_HOSTNAME;
  const server = createApp({ serveStatic: false }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const call = (headers: Record<string, string>, path = 'check', body = {}) =>
    fetch('http://127.0.0.1:' + address.port + '/api/jobs/' + path,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const authorized = { 'x-cron-secret': 'fixture-only' };
  assert.equal((await call(authorized)).status, 200);
  assert.equal((await call({}, 'check', { cronSecret: 'fixture-only' })).status, 200);
  assert.equal((await call({}, 'ingest')).status, 401);
  assert.equal((await call({ 'x-cron-secret': 'wrong' })).status, 401);
  assert.equal((await call({ authorization: 'Bearer fake', host })).status, 401);
  assert.equal((await call(authorized, 'constructor')).status, 404);
  delete process.env.CRON_SECRET;
  assert.equal((await call({})).status, 503);
});

test('all seven schedules select the expected eight jobs and malformed URLs fail before dispatch', () => {
  const groups = ['*/10 * * * *', '*/15 * * * *', '*/5 * * * *', '20 */6 * * *', '40 */6 * * *', '40 */12 * * *', '0 3 * * 0'];
  assert.deepEqual(groups.flatMap(group => tasksFor(group, '')),
    ['ingest', 'notifications', 'lifecycle', 'verify-reports', 'reconcile', 'embeddings', 'discovery', 'backfill']);
  assert.throws(() => tasksFor('*/2 * * * *', ''));
  assert.equal(backendOrigin(''), origin);
  assert.equal(backendOrigin(origin + '/api/'), origin);
  for (const url of ['http://example.org', '/api', 'https://example.org/path', 'https://u:p@example.org']) {
    assert.throws(() => backendOrigin(url));
  }
});

test('empty repository secrets use OIDC and partial ingest still attempts notifications', async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const request: typeof fetch = async (url, init = {}) => {
    assert.ok(url instanceof URL);
    const headers = new Headers(init.headers);
    assert.equal(init.redirect, 'error');
    if (url.hostname === 'issuer.test') {
      assert.equal(headers.get('authorization'), 'Bearer fixture-runner');
      calls.push(url.searchParams.get('audience')!);
      return Response.json({ value: 'fixture-jwt' });
    }
    assert.equal(headers.get('authorization'), 'Bearer fixture-jwt');
    assert.equal(headers.has('x-cron-secret'), false);
    assert.equal(init.method, 'POST');
    calls.push(url.href);
    if (url.pathname.endsWith('/ingest')) {
      return Response.json({ success: false, result: { status: 'PARTIAL', errorMessage: 'private detail' } }, { status: 503 });
    }
    return Response.json({ success: true, result: { status: 'COMPLETED' } });
  };
  await assert.rejects(dispatch({ ...oidc, API_BASE_URL: '', CRON_SECRET: '', SCHEDULE: '*/10 * * * *' },
    request, (line: string) => logs.push(line)), /Failed jobs: ingest$/);
  assert.deepEqual(calls, ['ingest', 'ingest', 'notifications', 'notifications'].map(job => origin + '/api/jobs/' + job));
  assert.match(logs.join(' '), /503 PARTIAL/);
  assert.doesNotMatch(logs.join(' '), /private detail|fixture/);
});

test('non-JSON success and redirects cannot turn a failed dispatch green', async () => {
  for (const status of [200, 302, 401, 404, 503]) {
    await assert.rejects(dispatch({ API_BASE_URL: 'https://custom.test', CRON_SECRET: 'fixture', TASK: 'check' },
      async () => new Response('unrelated page', { status }), () => {}), /Failed jobs: check/);
  }
});

test('backup checks a successful recent run and does not suppress notifications', async t => {
  process.env.SUPABASE_URL = 'https://db.test';
  process.env.SUPABASE_SECRET_KEY = 'fixture';
  const now = Date.now();
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(new URL(url));
    return Response.json([{ finished_at: new Date(now - 15000).toISOString() }]);
  });
  assert.equal(await recentScheduledRun('ingest', now), now - 15000);
  assert.equal(calls[0].searchParams.get('job_type'), 'eq.ingestion');
  assert.equal(calls[0].searchParams.get('status'), 'eq.COMPLETED');
  assert.equal(await recentScheduledRun('notifications', now), null);
  assert.equal(calls.length, 1);
});
