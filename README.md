# Aapda Drishti — Disaster Intelligence Platform

**SIH-2026 · Problem Statement** — An end-to-end disaster intelligence platform for India:
verified present intelligence (live map + official SACHET/CAP alerts), historical intelligence
(citable past-event dossiers), universal search (lexical + semantic), a grounded AI research
assistant, citizen incident reporting with automated verification, and location-aware alerting.

## Architecture

```
frontend/  React 19 + TypeScript + Vite + Tailwind 4 + Leaflet + Motion + Lucide
backend/   Node + Express + TypeScript · Supabase REST · provider abstraction
supabase/  PostgreSQL + PostGIS + pgvector migrations (run from zero, in order)
```

## System Design

```mermaid
flowchart TD

subgraph group_web["Web experience"]
  node_app["Application shell<br/>[App.tsx]"]
  node_present["Present workspace"]
  node_past["Past workspace<br/>[PastWorkspace.tsx]"]
  node_report["Incident reporting"]
  node_admin["Admin console<br/>[AdminPage.tsx]"]
end

subgraph group_api["API and identity"]
  node_client["API client<br/>[api.ts]"]
  node_auth["Authentication<br/>[AuthContext.tsx]"]
  node_routes["API routes<br/>[routes.ts]"]
end

subgraph group_evidence["Evidence processing"]
  node_canonical["Canonical events<br/>[canonicalEvents.ts]"]
  node_ingest["Ingestion job<br/>[ingestionJob.ts]"]
  node_adapters["Source adapters<br/>[sourceAdapters.ts]"]
  node_normalize["Observation normalization"]
  node_source["Source registry<br/>[sourceRegistry.ts]"]
  node_verify["Report verification"]
end

subgraph group_research["Search and research"]
  node_research["Research orchestrator"]
  node_retrieval["Search retrieval<br/>[searchRetrieval.ts]"]
  node_ai["AI gateway<br/>[aiGateway.ts]"]
end

subgraph group_operations["Jobs and alerts"]
  node_scheduler["Job scheduler<br/>[scheduler.ts]"]
  node_notifications["Notification job<br/>[notificationJob.ts]"]
  node_providers["Delivery providers<br/>[notifications.ts]"]
end

node_people(("People"))
node_supabase[("Supabase data<br/>[supabase.ts]")]
node_external["Evidence providers"]
node_recipients(("Alert recipients"))

node_people -->|"uses"| node_app
node_app -->|"shows"| node_present
node_app -->|"shows"| node_past
node_app -->|"shows"| node_report
node_app -->|"shows"| node_admin
node_present -->|"requests data"| node_client
node_past -->|"requests research"| node_client
node_report -->|"submits reports"| node_client
node_admin -->|"calls API"| node_client
node_client -->|"calls"| node_routes
node_auth -->|"uses"| node_client
node_routes -->|"lists events"| node_canonical
node_routes -->|"delegates research"| node_research
node_routes -->|"calls AI"| node_ai
node_routes -->|"reads and writes"| node_supabase
node_ingest -->|"fetches observations"| node_adapters
node_ingest -->|"normalizes"| node_normalize
node_ingest -->|"resolves sources"| node_source
node_ingest -->|"updates events"| node_canonical
node_adapters -->|"fetches evidence"| node_external
node_source -->|"resolves IDs"| node_supabase
node_canonical -->|"persists events"| node_supabase
node_verify -->|"updates verification"| node_supabase
node_research -->|"searches evidence"| node_retrieval
node_research -->|"researches externally"| node_external
node_research -->|"persists findings"| node_supabase
node_retrieval -->|"queries and embeds"| node_supabase
node_scheduler -->|"runs"| node_ingest
node_scheduler -->|"runs"| node_notifications
node_scheduler -->|"records job runs"| node_supabase
node_notifications -->|"dispatches"| node_providers
node_notifications -->|"tracks delivery"| node_supabase
node_providers -->|"delivers alerts"| node_recipients

click node_app "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/App.tsx"
click node_present "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/components/present/PresentWorkspace.tsx"
click node_past "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/components/past/PastWorkspace.tsx"
click node_report "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/components/reports/ReportIncidentPage.tsx"
click node_admin "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/components/admin/AdminPage.tsx"
click node_client "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/lib/api.ts"
click node_auth "https://github.com/soham-lodh/weather-analytics/blob/master/frontend/src/lib/AuthContext.tsx"
click node_routes "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/routes.ts"
click node_canonical "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/repositories/canonicalEvents.ts"
click node_ingest "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/jobs/ingestionJob.ts"
click node_adapters "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/ingestion/sourceAdapters.ts"
click node_normalize "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/jobs/normalizationEngine.ts"
click node_source "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/lib/sourceRegistry.ts"
click node_verify "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/jobs/citizenVerificationJob.ts"
click node_research "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/lib/researchOrchestrator.ts"
click node_retrieval "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/lib/searchRetrieval.ts"
click node_ai "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/aiGateway.ts"
click node_scheduler "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/jobs/scheduler.ts"
click node_notifications "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/jobs/notificationJob.ts"
click node_providers "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/providers/notifications.ts"
click node_supabase "https://github.com/soham-lodh/weather-analytics/blob/master/backend/server/db/supabase.ts"

classDef toneNeutral fill:#f8fafc,stroke:#334155,stroke-width:1.5px,color:#0f172a
classDef toneBlue fill:#dbeafe,stroke:#2563eb,stroke-width:1.5px,color:#172554
classDef toneAmber fill:#fef3c7,stroke:#d97706,stroke-width:1.5px,color:#78350f
classDef toneMint fill:#dcfce7,stroke:#16a34a,stroke-width:1.5px,color:#14532d
classDef toneRose fill:#ffe4e6,stroke:#e11d48,stroke-width:1.5px,color:#881337
classDef toneIndigo fill:#e0e7ff,stroke:#4f46e5,stroke-width:1.5px,color:#312e81
classDef toneTeal fill:#ccfbf1,stroke:#0f766e,stroke-width:1.5px,color:#134e4a
class node_app,node_present,node_past,node_report,node_admin toneBlue
class node_client,node_auth,node_routes,node_supabase toneAmber
class node_canonical,node_ingest,node_adapters,node_normalize,node_source,node_verify toneMint
class node_research,node_retrieval,node_ai toneRose
class node_scheduler,node_notifications,node_providers,node_people,node_external,node_recipients toneIndigo
```

Data flows:

- **Present** — `frontend → /api/events/active → canonical_events` (verified only) and
  `/api/events/nearby → events_nearby()` RPC (PostGIS `ST_DWithin`).
- **Past** — `/api/past/archive`, `/api/past/search` (DB-first, external research fallback),
  `/api/past/compare`, `/api/past/chat` (RAG).
- **Universal search** — frontend cache → backend cache → PostgreSQL lexical FTS
  (`search_documents_lexical` RPC) → pgvector semantic (`match_events` / `match_documents`)
  → external research (validated, cited) → persistence → embedding → response.
- **Ingestion** — SACHET/CAP + Google News adapters → content hash → per-source dedup →
  source registry (`source_key` → UUID) → geocoding → correlation → canonical event →
  verification (evidence-weighted) → search documents → embeddings.
- **Notifications** — location-aware spatial match (user home location × event centroid,
  radius + severity + verification gates), provider dispatch with real delivery status
  tracking (`QUEUED/SENDING/SENT/FAILED/SUPPRESSED/DEDUPLICATED`).

## Database

Migrations in `supabase/migrations/` run **from zero, in order**:

1. `202609190001_initial_aapda_drishti.sql` — extensions, enums, all 17 tables, PostGIS
   geometry + GiST indexes, `source_key` identity + seeds (`sachet-cap`, `google-news-rss`,
   `citizen`), per-source `(source_id, content_hash)` dedup, real FTS (`tsvector` GIN on
   `search_documents`), public projection views (lateral citation aggregation, computed
   lat/lng), RLS on every protected table (EXISTS-based evidence visibility — no
   `USING (true)`), `updated_at` function.
2. `202609190002_rpc_functions_and_triggers.sql` — `match_events` / `match_documents` /
   `events_nearby` / `search_documents_lexical` RPCs (public-verification filtering,
   bounded inputs, index-compatible ORDER BY) + explicit EXECUTE grants; `user_locations_geo`
   PostGIS projection RPC (authenticated only); `is_admin()` helper.
3. `202609190003_embedding_metadata.sql` — provider/model/dimensions/version columns on all
   three embedding surfaces (`event_embeddings`, `source_embeddings`, `search_documents`).
4. `202609190004_source_identity_and_integrity.sql` — HNSW cosine vector indexes.
5. `202609190005_lexical_search_hnsw_rpc_triggers.sql` — `on_auth_user_created` trigger
   (every signup gets `profiles.role='user'` + a default subscription; roles are never
   choosable from the frontend), realtime broadcast trigger (`realtime.send` on verified
   event changes → `events` topic) + `notifications` added to the `supabase_realtime`
   publication, idempotent `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER` `updated_at` triggers,
   and the `schema_validation` view for post-migration verification.
6. `202609190006_present_alert_expiry.sql` — the `events_nearby` RPC excludes
   expired-present events so proximity alerts, warning emails and citizen-report
   correlation can never fire for stale disasters.

Apply:

```bash
supabase db push        # or run each file in the SQL editor in order
```

Verify: extensions (`postgis`, `vector`), RLS enabled on all protected tables, and the four
RPCs execute: `match_events`, `match_documents`, `events_nearby`, `search_documents_lexical`.

## Setup

### 1. Supabase

1. Create a project; note the URL, publishable (anon) key, and service-role secret.
2. Apply migrations (above).
3. Enable Email auth. Confirm template URLs point at your frontend.

### 2. Environment

Copy `backend/.env.example` → `backend/.env` and `frontend/.env.example` → `frontend/.env`.
Fill every value. Required categories:

- **Supabase** — `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` (backend only);
  `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` (frontend, publishable only).
- **AI** — `GROQ_API_KEY` (LLM + STT + TTS), `GEMINI_API_KEY` (Gemini Embedding 2, 1536-d).
- **Jobs** — `CRON_SECRET` (server-to-server scheduler auth; never shipped to the frontend).
- **Notifications** — `EMAIL_PROVIDER` (e.g. `resend`) + key/from; `SMS_PROVIDER=twilio` + SID/key/from.

### 3. Admin bootstrap

Admin is **not** creatable from the UI. After signing up normally:

```sql
UPDATE public.profiles SET role = 'admin' WHERE id = '<AUTH_USER_UUID>';
```

Then sign in at `/admin/login`. Every `/api/admin/*` route independently verifies the bearer
token against Supabase Auth and re-resolves the role from `profiles` — frontend claims are
never trusted (`401` unauthenticated, `403` authenticated non-admin).

### 4. Run

```bash
cd backend  && npm install && npm run dev
```

### Production (Render)

- Build command: `npm install && npm run build` (esbuild → `dist/server.cjs`).
- Start command: `npm start` → `node dist/server.cjs` — serves the API and starts the
  in-process scheduler in the same Node process.
- Set every variable from `backend/.env.example` in the Render dashboard (including
  `CORS_ORIGINS` with the Vercel frontend URL, `FRONTEND_URL`, and `CRON_SECRET`).

## Background jobs

Render starts the scheduler in the API process. Supabase Cron can call the same workers over HTTPS. GitHub Actions runs an independent backup. A Supabase Vault value is not available to GitHub Actions.

| Worker endpoint | GitHub backup (UTC) |
| --- | --- |
| ingest then notifications | Every 10 minutes |
| verify-reports | Every 5 minutes |
| lifecycle | Every 15 minutes |
| reconcile | Minute 20 every 6 hours |
| embeddings | Minute 40 every 6 hours |
| discovery | Minute 40 every 12 hours |
| backfill | Sunday 03:00 |

On startup, ingestion and report verification run first. Notifications follow on the next 15-second tick. Reconciliation, lifecycle and maintenance start in stages. If maintenance cannot read job history, the scheduler backs off before checking again. Google News queries share a cooldown after HTTP 429, while cached results and SACHET continue to work. The worker still reports incomplete ingestion as partial.

### Deploy and verify

1. Build the backend from source with a current Node 22 or 24 runtime, `npm ci` and `npm run build`. Run `npm start`. The deployment needs the existing [worker migration](supabase/migrations/202612140001_present_pipeline.sql). The scheduler repair adds no migration.
2. On production, the [workflow](.github/workflows/aapda-jobs.yml) uses the Render origin `https://weather-analytics-j0i1.onrender.com` by default. It requests a separate short-lived [GitHub identity token](https://docs.github.com/en/actions/reference/security/oidc) for each job. The server validates the signature, issuer, time, endpoint audience, repository and owner IDs, workflow, event and master branch. This trust applies only on the production service identified by Render's own `RENDER_EXTERNAL_HOSTNAME`. No GitHub cron secret is required there. A service rename requires updating the trusted hostname and origin together.
3. From the default branch, run **Actions → aapda-jobs → Run workflow → check**. This authenticates against `POST /api/jobs/check` without running a worker. The other manual choices perform real operations. **standard** runs ingest, notifications, lifecycle and verification. Retrying an old failed run reuses its old workflow.
4. For Supabase Cron, retain `POST /api/jobs/<worker>` and the `x-cron-secret` header. The value in [Supabase Vault](https://supabase.com/docs/guides/functions/schedule-functions) must match Render's `CRON_SECRET`. Rotate exposed values in both places and test the check endpoint. Keep credentials out of SQL literals, workflow files, client code and logs. For a separate trusted HTTPS deployment, configure GitHub's `API_BASE_URL` and matching Actions secret `CRON_SECRET`. An origin or an origin ending in /api is accepted.
5. Inspect **Admin → Jobs** and the actual HTTP status for each run. A successful SQL invocation of `net.http_post` queues a request. Check the subsequent HTTP response as well. Avoid sharing raw job commands, headers or response bodies. These read-only queries show timing and status without printing secrets.

```sql
-- Supabase Cron, when enabled
select jobid, jobname, schedule, active from cron.job order by jobid;
select jobid, start_time, end_time, status from cron.job_run_details
order by start_time desc limit 30;

-- pg_net, when used by the schedule
select id, created, status_code, timed_out, error_msg is not null as transport_error
from net._http_response order by created desc limit 30;

-- Application worker outcomes
select job_type, started_at, finished_at, status, records_processed, records_rejected
from public.job_runs order by started_at desc limit 30;
```

Filter Render application logs for `cron.http` to find the job name, authentication method, HTTP status and duration. The `external` caller means a shared-secret request, including Supabase Cron. The `schedule` and `workflow_dispatch` callers identify GitHub. Compare timestamps with Supabase HTTP responses to confirm delivery.

HTTP 401 means authentication failed. HTTP 404 on **check** usually means the wrong origin or an old backend build. HTTP 503 can mean missing configuration or a failed or partial worker. Review job history before retrying. GitHub checks for recent successful runs and respects existing worker leases. Notification dispatch gets an independent attempt even if ingestion fails. GitHub waits for the actual backfill result. Admin and Supabase retain the existing quick backfill acknowledgment, so check the final database row for those requests.

## Search & RAG

All retrieval (Past search, AI assistant, admin research console) flows through one
orchestrator (`backend/server/lib/researchOrchestrator.ts`) that is strictly **database-first**:

```
normalize → DB lexical events → DB vector events → search_documents
→ [no verified match] external research (capability registry)
→ normalize → dedupe (source+externalId, syndicated-title collapse)
→ rank (OFFICIAL > DATASET > NEWS > CITIZEN > SOCIAL)
→ verify (evidence-weighted; social/citizen alone never verifies)
→ persist observations + canonical event + search document → embed
```

External providers declare capabilities honestly (`sachet-cap` has `supportsHistorical=false`);
Google News always runs, YouTube / Reddit / data.gov.in activate when their API keys exist,
and citizen reports are a first-class internal evidence source. Persistence state is
explicit in every response (`persistence.succeeded`) — the platform never claims data was
saved when it was not. Repeat queries resolve from the database without external calls.

Lexical stage uses real PostgreSQL full-text search (GIN over `title`+`content`,
`websearch_to_tsquery`, `ts_rank_cd`); semantic stage uses pgvector 1536-d HNSW cosine
indexes. The assistant answers strictly from retrieved evidence with citations and states
when evidence is insufficient; it never invents casualties, dates, locations, warnings,
or government actions. Claim-level provenance lives in `canonical_event_claims`.

## Trust & verification model

| Tier | Sources | Effect |
|---|---|---|
| 1 — Authoritative | SACHET/NDMA CAP | `OFFICIAL_VERIFIED` after technical validation; no corroboration required |
| 2 — Independent | Google News, data.gov.in | 2+ independent trusted sources → `CROSS_SOURCE_VERIFIED`; strong single evidence → `PROVISIONALLY_VERIFIED` |
| 3 — Corroborating | YouTube, Reddit, citizen reports | Never publicly verify alone; support discovery and scoring |

Only `OFFICIAL_VERIFIED`, `CROSS_SOURCE_VERIFIED`, and `PROVISIONALLY_VERIFIED` appear on
public surfaces (RLS-enforced at the database level, mirrored in every API/RPC/view).
Citizen reports pass an anti-abuse pipeline (honeypot, timing, burst, repeated-text,
impossible-coordinates, spam-content detectors → composite `risk_score`); high-risk reports
are quarantined (REJECTED with factors), never silently dropped.

## Media & phone verification

Report media uploads go to the private `report-media` storage bucket under
`<userId>/<file>` (type/size/count validated server-side; RLS restricts reads to the owner
and admins; the frontend renders via short-lived signed URLs). Phone numbers verify through
an SMS OTP flow (`send-otp` → hashed 6-digit code, 10-minute expiry, 5-attempt limit →
`verify-otp`); users can never self-mark a number verified, and only `verified=true`
numbers are eligible for SMS alerting.

## Realtime

Supabase Realtime (not polling): a database trigger broadcasts every verified-event
change (`realtime.send` → public `events` topic) and `notifications` rows stream through
the `supabase_realtime` publication (RLS-restricted to the row owner). The frontend
`useRealtime` hook subscribes to both: Present refreshes its map the moment a verified
nearby event appears, and personal notifications surface without refresh. Polling exists
only as a background safety net (60 s), never as the primary update path.

Notification channels are IN_APP + EMAIL + SMS. There is deliberately **no fake PUSH**:
true Web Push (VAPID/service worker) is not implemented, so `push_enabled` users receive
alerts through the IN_APP channel streamed in realtime — a PUSH row is never marked SENT
without actual delivery.

## Testing

```bash
cd backend  && npm test          # node:test suites (31 tests)
cd backend  && npm run lint      # tsc --noEmit
cd frontend && npm run lint && npm run build
```

## Known limitations / external setup required

- **Email/SMS delivery** requires provider accounts (Resend/SMTP, Twilio). Without keys,
  notifications record `FAILED` with the provider error — they are never marked sent.
  SMS OTP phone verification likewise requires a working SMS provider.
- **Gemini Embedding 2** requires a paid API key; without it the system degrades to
  lexical-only search (vector stages are skipped, not faked).
- **SACHET/CAP** requires network access to the official NDMA endpoint; outage handling
  falls back to the last cached snapshot and is reported as such. SACHET has no public
  historical archive API, so it is never used for historical research.
- **Optional research providers**: YouTube (`YOUTUBE_API_KEY`), Reddit
  (`REDDIT_CLIENT_ID`/`REDDIT_CLIENT_SECRET`), and data.gov.in (`DATA_GOV_API_KEY`)
  activate only when keys are configured; the capability registry skips them otherwise.
- **Groq TTS model terms**: the Orpheus model must be accepted once by the Groq org admin
  in the Groq console; until then TTS falls back to browser speech synthesis.
- The map uses OpenStreetMap tiles and Nominatim geocoding with a reasonable User-Agent;
  heavy production use should switch to a keyed tile/geocoding provider.
