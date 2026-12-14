# Weather Analytics performance and reliability audit

Compared with [master at 13bc80a](https://github.com/Soham-Lodh/Weather-Analytics/commit/13bc80a3a5ed945d4f38f1d161649e74ef6b4f5f). The navbar reference is [bfbb478](https://github.com/Soham-Lodh/Weather-Analytics/blob/bfbb478ece4fb96410e5a8eac792f079eb1f1349/frontend/src/components/Navbar.tsx), before the Team and account-menu changes.

## What changed for a visitor

The landing page no longer downloads the full archive on an unrelated click or idle timer. It makes one database-free API wake-up request. Past starts loading on link focus, pointer entry or navigation. A prefetch and a click share one request. Present skips polling in hidden tabs and checks again on return. Alert expiry and background warning delivery remain independent of tab visibility. The map and Team code load on demand.

The automatic left margin on the account controls consumed the free space that previously separated the logo, links and controls. The desktop breakpoint had also moved from 768 to 1024 px. The fix restores the original container, gutters, label padding, link gap, horizontal distribution and 768 px breakpoint. The mobile chatbot and avatar recover their original proportions. Team retains its public link. The admin action stays inside the authenticated admin's account menu, with the existing server authorization in place.

At 1440 px the affected build left 16 px before the navigation group and 526 px after it. The restored build has 271 px on each side. The older reference had 267 px on each side because the former Admin label occupied 8 more pixels than Team. The 1024 px and 768 px layouts also center the link group between the two controls. No other visual redesign was made.

## Measurements

Two local comparisons used the same Express routes, a simulated 15 ms delay per Supabase request, no live SACHET calls and cold application caches. Each comparison discarded one warm-up and measured seven rounds per row. Times are medians for completing the whole group including JSON decoding. The first comparison took place during implementation, the second on the final build. The archive fixture contained 100 events without claims or stored snapshots. All archive responses returned 100 items. The Present fixture was empty, so it measures duplicate reads only.

| Requests together | Database calls before → after | Peak simultaneous reads before → after | First median, ms | Final median, ms |
| --- | ---: | ---: | ---: | ---: |
| 1 Past archive | 102 → 3 | 100 → 1 | 68 → 60 | 70 → 73 |
| 5 Past archive | 510 → 3 | 500 → 1 | 112 → 61 | 107 → 65 |
| 10 Present | 20 → 2 | 20 → 2 | 22 → 24 | 21 → 21 |
| 10 health checks | 20 → 1 | 10 → 1 | 36 → 21 | 35 → 20 |

The largest gain was concurrent archive load. Single-request archive latency varied across runs and Present latency was essentially flat. The new archive path makes sequential, bounded reads. Pages with more than 200 claims or snapshots need extra reads. A page with complete curated claims skips snapshot reads. The cold-read totals apply to one server process and one shared archive window.

Chromium loaded the production homepage with remote fonts and services intercepted. JavaScript and CSS loaded from the build dropped from seven files to five. Their total size fell from 729,746 to 561,140 bytes, or 204,158 to 153,286 bytes after local gzip compression (24.9% smaller). This excludes images, HTML, external fonts, API responses and transport headers. The header-click trace changed from health plus archive to readiness alone.

## Pipeline findings and implementation

Paths below are relative to the repository. The measured figures above cover specific routes. Other improvements below are based on code paths and functional tests.

| Area and files | Cause and change |
| --- | --- |
| Archive and Present — backend/server/routes.ts, repositories/canonicalEvents.ts | Claimless events triggered one document lookup each. Claims and stored evidence now use bounded ID filters and ordered pagination. Curated claims take priority, then the newest valid stored dossier, then the canonical event. Filters reuse the same ordered window. A failed base read surfaces as an error. Partial evidence sets are flagged and bypass caching. Public lists reuse serialized JSON and ETags. Present still removes expired entries before conditional responses. A set replaces repeated scans of incomplete SACHET feeds. |
| Caching and statistics — backend/server/lib/cache.ts, lib/insights.ts, routes.ts | A burst of cache misses repeated identical work. Equal reads now share a pending promise. Rejections are released and invalidation prevents late reads from repopulating stale entries. Archive storage is limited to five windows, other stores to 256 keys each. Health uses one source probe for ten seconds. Geocoding and insights share simultaneous lookups. Insight deduplication uses a set. |
| Official alerts — backend/server/jobs/ingestionJob.ts, jobs/lifecycleJob.ts | Retirement and lifecycle changes invalidate affected local caches. The official feed, cancellation handling, fallback and public verification rules remain in place. No news, model or severity gate was added to SACHET visibility. No separate Future workspace exists in the application router. Forecast handling was left intact. |
| Reports and warnings — jobs/notificationJob.ts, googleNews.ts | With no eligible events, dispatch previously read subscriptions, profiles and phone numbers. It now exits early, skips ineligible subscriptions and only reads contacts for usable channels. Saved-location and distance checks remain server-side. Citizen verification keeps its submission trigger, evidence requirements, retries and minute schedule. Equivalent RSS requests share reads across result limits and preserve each caller's error policy. |
| Research and chat — backend/server/aiGateway.ts, googleNews.ts | Sequential queries and repeated correction rounds duplicated provider work. Groups of up to three reads overlap per research request and preserve citation order. Equal evidence builds share work. An RSS outage exposed an empty decade result. The era helper can use an existing sourced catalog dossier only on matching name, date, state and type. Unsupported seeds stay empty. The public archive still comes from the database. |
| Maintenance — jobs/scheduler.ts, jobs/catalog.ts, jobs/pastDiscoveryJob.ts, jobs/historicalBackfillJob.ts | Render restarts and scheduled GitHub Actions could run the same recent work twice. Scheduled embedding and discovery check successful completion against configured intervals. Failed checks permit retry, manual admin triggers remain available and live jobs retain their cadence. Catalog identity and presence queries are shared in batches of 15. Discovery enforces its candidate budget and rotates candidates. Concurrent catalog inserts leave the existing event untouched. |
| Vectors — jobs/embeddingJob.ts, lib/embedding.ts, lib/searchRetrieval.ts | Independent full-table metadata reads could hit REST limits and cause unnecessary re-embedding. Parent reads now request matching metadata through existing foreign keys. Document eligibility is filtered before the limit. Overlapping embedding jobs share work in-process. Identical provider, model, dimensions and input share a bounded five-minute vector cache. Writes request minimal responses. |
| Browser — frontend/src/App.tsx, main.tsx, components/HeroPage.tsx, components/Navbar.tsx, lib/pastCache.ts | Removed automatic archive loading, deferred Team and Leaflet styles, restored navigation and added standard links with keyboard and modified-click behavior. The archive client retries failed prefetch and avoids retaining partial results. |
| Rendering — components/present/PresentWorkspace.tsx, components/present/IndiaLiveMap.tsx, components/admin/AdminPage.tsx | Stable coordinates and derived alert arrays avoid unnecessary redraws. The map resolves marker positions once during its main loop. Proximity polling avoids overlap. An admin chart filter now requests just insights instead of all nine dashboard endpoints. A late response cannot replace a newer filter selection. |
| Search visibility — frontend/index.html, src/lib/metadata.ts, vite.config.ts, vercel.json, backend/server/app.ts | Every page used to point to the homepage. The production build emits route-specific titles, descriptions, canonical URLs, Open Graph and Twitter tags, and JSON-LD for Home, Present, Past and Team. Client navigation updates them. Private and unknown routes receive noindex and no public canonical. Existing sitemap and robots files were checked. Vercel rewrites and the optional Express static server select the built pages. Dynamic content still renders in React. |

## Verification and rollout

- Both packages passed npm run lint (TypeScript) and production builds. Builds used temporary output directories to avoid overwriting tracked distribution files.
- Backend npm test passed 131 tests. New coverage in backend/tests/pipelineEfficiency.test.ts and archiveEraDiscovery.test.ts checks cache races, archive order, pagination, failed evidence recovery, expiry and ETags, empty notification runs, maintenance timing, catalog provenance, RSS sharing and vector writes.
- Frontend Playwright passed 16 tests in Chromium at 320, 375, 425, 768, 1024 and 1440 px. frontend/tests/present.spec.ts covers link distribution, Team, account access, report submission, map interactions, warning details, navigation metadata and archive request sharing.
- A separate JavaScript-disabled inspection checked all four generated public heads and six private or unknown paths against the local rewrite configuration. Each public URL matched the sitemap. This does not establish search rankings, indexing or live hosting behavior.

Deploy from source with the normal build commands. Serving previously checked-in distribution files directly will miss the changes. No new package, infrastructure service, environment variable or database migration is required by this update. Existing database migrations and provider configuration are still prerequisites.

## Remaining risks and next checks

1. Production data, Supabase plans, provider quotas, auth credentials, real SMS/email delivery and live deployment were unavailable for end-to-end verification. No real warnings were sent. The database joins use the repository's foreign keys. Check the deployed PostgREST schema and verify subscriber delivery with a controlled test account before relying on production timing.
2. Public caches and pending requests are per process. Existing database leases protect the live workers. The maintenance completion check does not guarantee exclusion when two separate instances start at exactly the same time. At multi-instance scale, consider extending the database lease to maintenance jobs after reviewing a migration. No distributed cache was added.
3. Event and observation embedding work still targets the latest 300 parents per pass. Older gaps may need a cursor-based backfill. Contact queries for enabled channels still page the corresponding tables and eligible users still require location checks. Profile query volume and queue age before moving these to database-side joins.
4. Claims already have an event index. Compare actual query plans for snapshot lookups and recently successful job runs before adding partial indexes on search_documents or job_runs. No production query plan or storage cost was available.
5. Collect production LCP, INP, CLS and p95 API latency after rollout. The measured byte counts and synthetic timings do not establish field performance. Full server rendering, a shared cache or extra paid infrastructure would require a separate cost and architecture decision.
