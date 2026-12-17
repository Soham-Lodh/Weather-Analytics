import { pathToFileURL } from 'node:url';

const production = 'https://weather-analytics-j0i1.onrender.com';
const schedules = new Map([
  ['*/10 * * * *', ['ingest', 'notifications']],
  ['*/15 * * * *', ['lifecycle']],
  ['*/5 * * * *', ['verify-reports']],
  ['20 */6 * * *', ['reconcile']],
  ['40 */6 * * *', ['embeddings']],
  ['40 */12 * * *', ['discovery']],
  ['0 3 * * 0', ['backfill']],
]);
const timeouts = new Map([
  ['check', 90], ['ingest', 240], ['notifications', 240], ['lifecycle', 240],
  ['verify-reports', 300], ['reconcile', 420], ['embeddings', 420], ['discovery', 540], ['backfill', 600],
]);

export function tasksFor(schedule, task) {
  if (schedule && schedules.has(schedule)) return schedules.get(schedule);
  if (!schedule && task === 'standard') return ['ingest', 'notifications', 'lifecycle', 'verify-reports'];
  if (!schedule && timeouts.has(task)) return [task];
  throw new Error('Unknown schedule or manual job');
}

export function backendOrigin(value) {
  const url = new URL(value?.trim() || production);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\/(api\/?)?$/.test(url.pathname)) throw new Error('API_BASE_URL must be an HTTPS origin');
  return url.origin;
}

async function credentials(env, endpoint, request) {
  // Only use the repository secret for explicitly configured alternative deployments.
  if (endpoint.origin !== production) {
    if (!env.CRON_SECRET?.trim()) throw new Error('Custom API_BASE_URL requires CRON_SECRET');
    return { 'x-cron-secret': env.CRON_SECRET.trim() };
  }
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error('GitHub OIDC unavailable. Check id-token permission');
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', endpoint.href);
  const response = await request(url, {
    redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  if (!response.ok) throw new Error('GitHub OIDC failed with HTTP ' + response.status);
  const { value } = await response.json();
  if (!value || typeof value !== 'string') throw new Error('Missing GitHub OIDC token');
  return { authorization: 'Bearer ' + value };
}

export async function dispatch(env, request = fetch, log = console.log) {
  const origin = backendOrigin(env.API_BASE_URL);
  const failed = [];
  for (const job of tasksFor(env.SCHEDULE, env.TASK)) {
    try {
      const url = new URL('/api/jobs/' + job, origin);
      const headers = await credentials(env, url, request);
      // Do not follow redirects with credentials or retry an ambiguous write.
      const response = await request(url, {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeouts.get(job) * 1000),
      });
      const body = await response.json().catch(() => null);
      const status = body?.result?.status;
      const known = ['COMPLETED', 'SKIPPED', 'PARTIAL', 'FAILED'].includes(status);
      const hint = response.status === 401 ? 'authentication rejected' :
        response.status === 404 ? 'job route not deployed' :
        response.status === 503 ? 'check backend configuration and job_runs' : 'unexpected response';
      log(job + ' HTTP ' + response.status + ' ' + (known ? status : hint));
      if (!response.ok || body?.success !== true || !['COMPLETED', 'SKIPPED'].includes(status)) failed.push(job);
    } catch (error) {
      // Provider responses and error objects may contain private URLs or tokens.
      log(job + (error?.name === 'TimeoutError' ? ' timed out' : ' failed during authentication or transport'));
      failed.push(job);
    }
  }
  // Notification dispatch still gets its own attempt after partial ingestion.
  if (failed.length) throw new Error('Failed jobs: ' + failed.join(', '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  dispatch(process.env).catch(error => {
    console.error(error instanceof TypeError ? 'Invalid scheduler configuration' : error.message);
    process.exitCode = 1;
  });
}
