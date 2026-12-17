import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { unauthorized, unavailable } from '../lib/httpError';

const host = 'weather-analytics-j0i1.onrender.com';
const issuer = 'https://token.actions.githubusercontent.com';
const repository = 'Soham-Lodh/Weather-Analytics';
const ref = 'refs/heads/master';
const workflow = repository + '/.github/workflows/aapda-jobs.yml@' + ref;
const githubKeys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), { timeoutDuration: 8000 });

export async function verifyWorkflow(token: string, job: string, keys: JWTVerifyGetKey = githubKeys) {
  const { payload } = await jwtVerify(token, keys, {
    issuer, audience: 'https://' + host + '/api/jobs/' + job,
    algorithms: ['RS256'], requiredClaims: ['exp', 'iat', 'nbf'], maxTokenAge: '5m', clockTolerance: 5,
  });
  if (payload.repository !== repository || payload.repository_id !== '1377247792' ||
      payload.repository_owner_id !== '185178672' || payload.ref !== ref ||
      payload.workflow_ref !== workflow ||
      (payload.job_workflow_ref !== undefined && payload.job_workflow_ref !== workflow) ||
      (payload.event_name !== 'schedule' && payload.event_name !== 'workflow_dispatch')) {
    throw unauthorized('Untrusted workflow');
  }
  return payload.event_name;
}

export async function authenticateCron(req: Request, job: string) {
  const supplied = req.get('x-cron-secret') || req.body?.cronSecret;
  const bearer = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i);
  // Never authorize GitHub against forks, preview services or a caller-supplied Host.
  if (!supplied && bearer && process.env.RENDER_EXTERNAL_HOSTNAME === host) {
    try {
      return await verifyWorkflow(bearer[1], job);
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_JWKS_TIMEOUT' || error instanceof TypeError) {
        throw unavailable('GitHub signing keys unavailable');
      }
      throw unauthorized('Invalid scheduler identity');
    }
  }
  const expected = process.env.CRON_SECRET;
  if (!expected?.trim()) throw unavailable('Cron secret is not configured');
  const digest = (value: string) => createHash('sha256').update(value).digest();
  if (typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), digest(expected))) {
    throw unauthorized('Invalid cron secret');
  }
  return 'external';
}
