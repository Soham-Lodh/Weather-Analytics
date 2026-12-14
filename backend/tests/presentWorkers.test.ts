import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runCitizenVerificationJob } from '../server/jobs/citizenVerificationJob.ts';
import { runNotificationJob } from '../server/jobs/notificationJob.ts';
import { recordNotification } from '../server/providers/notifications.ts';
import { parseSachetIndex } from '../server/sachet.ts';

const iso = (m = 0) => new Date(Date.now() + m * 60000).toISOString();
const bulletin = { identifier: 777, disaster_type: 'Flood', warning_message: 'Flood reported in Odisha',
  effective_start_time: iso(-120), effective_end_time: iso(120), centroid: '85.82,20.29', severity_color: 'orange' };
const official = parseSachetIndex([bulletin])[0];
const active = { id: 'event', event_key: 'sachet-777', title: bulletin.warning_message, status: 'ACTIVE',
  event_type: 'Flood', started_at: official.effective, present_until: official.expires,
  verification_status: 'OFFICIAL_VERIFIED', verification_method: 'SACHET_CAP', sachet_payload: official,
  severity: 'Severe', latitude: 20.29, longitude: 85.82, state: 'Odisha', country: 'India' };
function report(i: number) {
  return { id: 'r' + i, user_id: 'user' + i, status: 'PENDING', reported_category: 'Flood', accuracy_meters: 25,
    report_text: 'Flood water entered houses in Bhubaneswar near the river market in Odisha, lane ' + i,
    geometry: 'POINT(85.82 20.29)' as string | null, due: true, reported_at: iso(-5),
    verification_attempts: 0, verification_failures: 0 };
}

function fixture(t: TestContext, reports = [report(1)]) {
  process.env.SUPABASE_URL = 'https://db.test';
  process.env.SUPABASE_SECRET_KEY = 'fixture';
  process.env.SOURCE_SACHET_ENABLED = 'true';
  const data = {
    queueReads: 0, eventWrites: 0, eventLinks: 0, reports,
    events: [] as Array<Partial<typeof active>>, patches: new Map<string, Record<string, unknown>>(),
    notification: null as Record<string, unknown> | null, deliveries: 0,
    allowInApp: true, timeout: false, failWrite: false, failAck: false, news: '',
  };
  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target);
    const table = url.pathname.split('/').pop();
    const body = JSON.parse(String(init?.body || '{}'));
    switch (table) {
      case 'FetchAllAlertDetails': return Response.json([bulletin]);
      case 'claim_present_job': return Response.json(true);
      case 'report_verification_queue': data.queueReads++; return Response.json(reports);
      case 'present_event_details': return Response.json(data.events);
      case 'job_runs': return Response.json([]);
      case 'citizen_reports': {
        if (data.failWrite) return new Response('', { status: 400 });
        const id = url.searchParams.get('id')!.slice(3);
        data.patches.set(id, body);
        return Response.json([{ id }]);
      }
      case 'search':
        if (data.timeout) throw new DOMException('timeout', 'TimeoutError');
        return new Response('<rss><channel><title>News</title>' + data.news + '</channel></rss>');
      case 'source_definitions': return Response.json([{ id: 'news', source_type: 'NEWS', enabled: true }]);
      case 'source_observations': return Response.json([{ id: 'article' }]);
      case 'event_sources': data.eventLinks++; return Response.json([]);
      case 'canonical_events': data.eventWrites++; return Response.json([{ id: 'incident' }]);
      case 'subscriptions': return Response.json([{ user_id: 'user', push_enabled: data.allowInApp, severity_threshold: 'Severe', nearby_radius_km: 10 }]);
      case 'profiles': case 'phone_numbers': return Response.json([]);
      case 'user_locations_geo': return Response.json([{ latitude: 20.29, longitude: 85.82 }, { latitude: 20.3, longitude: 85.82 }]);
      case 'notifications':
        if (init?.method === 'POST') data.deliveries++;
        if (data.failAck && body.status === 'SENT') return new Response('', { status: 400 });
        if (init?.body) data.notification = { id: 'delivery', attempt_count: 1, ...data.notification, ...body };
        return Response.json(data.notification ? [data.notification] : []);
      default: throw Error('Unexpected request to ' + table);
    }
  });
  return data;
}

test('same hazard linked once under concurrent verification, other hazard remains unresolved', async t => {
  const other = { ...report(2), reported_category: 'Cyclone', report_text: 'Cyclone winds have knocked trees onto the main street outside our houses.' };
  const db = fixture(t, [report(1), other]);
  db.events.push(active);
  await Promise.all([runCitizenVerificationJob(), runCitizenVerificationJob()]);
  assert.equal(db.queueReads, 1);
  assert.equal(db.patches.get('r1')?.status, 'VERIFIED');
  assert.equal(db.patches.get('r1')?.linked_event_id, 'event');
  assert.equal(db.patches.get('r2')?.verification_phase, 'AWAITING_EVIDENCE');
  assert.equal(db.eventWrites, 0);
});

test('timeout schedules retry and fifth failure escalates without publishing', async t => {
  const db = fixture(t);
  db.timeout = true;
  assert.equal((await runCitizenVerificationJob()).status, 'PARTIAL');
  assert.equal(db.patches.get('r1')?.verification_phase, 'RETRY_SCHEDULED');
  db.reports[0].verification_failures = 4;
  await runCitizenVerificationJob();
  assert.equal(db.patches.get('r1')?.verification_phase, 'MANUAL_REVIEW');
  assert.equal(db.patches.get('r1')?.next_attempt_at, null);
  assert.equal(db.eventWrites, 0);
});

test('a due VERIFYING report resumes after interruption and links timely local news evidence', async t => {
  const db = fixture(t, [{ ...report(1), status: 'VERIFYING', verification_attempts: 2 }]);
  db.news = '<item><title>Flood in Bhubaneswar leaves houses submerged in Odisha, India - Local News</title>' +
    '<description>Flood in Bhubaneswar, Odisha displaces families near the river in India</description>' +
    '<link>https://news.google.com/rss/articles/fixture</link><pubDate>' + new Date().toUTCString() + '</pubDate></item>';
  await runCitizenVerificationJob();
  assert.equal(db.patches.get('r1')?.status, 'VERIFIED');
  assert.equal(db.patches.get('r1')?.verification_attempts, 3);
  assert.equal(db.eventLinks, 1);
});

test('20 independent accounts across queue batches create one public incident', async t => {
  const db = fixture(t, Array.from({ length: 20 }, (_, i) => ({ ...report(i), due: i === 0 })));
  const result = await runCitizenVerificationJob();
  assert.equal(result.recordsUpdated, 20);
  assert.equal(db.eventWrites, 1);
  assert.ok([...db.patches.values()].every(p => p.status === 'VERIFIED'));
});

test('unusable geometry, replay and insufficient evidence cannot publish incidents', async t => {
  const one = { ...report(1), report_text: 'Water has flooded the market road and the shops are closed today.' };
  const db = fixture(t, [one, { ...one, id: 'copy' }, { ...report(2), geometry: null }]);
  await runCitizenVerificationJob();
  assert.equal(db.patches.get('copy')?.status, 'DUPLICATE');
  assert.equal(db.patches.get('r1')?.verification_phase, 'AWAITING_EVIDENCE');
  assert.equal(db.patches.get('r2')?.verification_phase, 'MANUAL_REVIEW');
  assert.equal(db.eventWrites, 0);
});

test('database write failure is visible and retry handles a backlog over 100', async t => {
  const db = fixture(t, Array.from({ length: 101 }, (_, i) => report(i)));
  db.events.push(active);
  db.failWrite = true;
  assert.equal((await runCitizenVerificationJob()).status, 'FAILED');
  db.failWrite = false;
  await runCitizenVerificationJob();
  assert.equal(db.patches.size, 101);
  assert.equal(db.patches.get('r100')?.status, 'VERIFIED');
});

test('dispatch finds eligible event beyond first 50, skips distant, expired, future and below-threshold events', async t => {
  const db = fixture(t);
  const other = { ...active, verification_method: 'SOURCE_WEIGHTED', sachet_payload: undefined };
  for (let i = 0; i < 51; i++) db.events.push({ ...other, id: 'far' + i, event_key: 'far' + i, state: 'Kerala', latitude: 10, longitude: 76 });
  db.events.push({ ...other, id: 'low', event_key: 'low', severity: 'Minor' },
    { ...other, id: 'expired', event_key: 'expired', present_until: iso(-1) },
    { ...other, id: 'future', event_key: 'future', started_at: iso(15) }, active);
  assert.equal((await runNotificationJob()).recordsCreated, 1);
  assert.equal(db.notification?.event_id, 'event');
  assert.equal(db.notification?.status, 'SENT');
  assert.equal((await runNotificationJob()).recordsCreated, 0);
  assert.equal(db.deliveries, 1);
});

test('provider failure remains FAILED, one successful retry stays SENT, ambiguous acknowledgement stays SENDING', async t => {
  const db = fixture(t);
  let calls = 0;
  const send = () => recordNotification({ userId: 'user', eventId: 'event', reason: 'fixture', channel: 'EMAIL',
    dedupeKey: 'user:event:EMAIL', send: async () => { if (++calls === 1) throw Error('provider unavailable'); } });
  assert.equal(await send(), 'failed');
  assert.equal(db.notification?.status, 'FAILED');
  assert.equal(await send(), 'created');
  assert.equal(await send(), 'deduplicated');
  assert.equal(db.notification?.status, 'SENT');
  assert.equal(calls, 2);
  db.notification = null;
  db.failAck = true;
  assert.equal(await send(), 'failed');
  assert.equal(await send(), 'deduplicated');
  assert.equal(calls, 3);
});

test('in-app opt-out does not create a delivery', async t => {
  const db = fixture(t);
  db.allowInApp = false;
  db.events.push(active);
  assert.equal((await runNotificationJob()).recordsCreated, 0);
  assert.equal(db.deliveries, 0);
});
