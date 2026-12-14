-- Apply before deploying the new workers. Existing report status values,
-- canonical IDs, public views and historical observations remain intact.
begin;
alter table public.notifications add column if not exists attempt_count integer not null default 1;
alter table public.job_runs add column if not exists lease_until timestamptz;
create index if not exists jobs_live_leases on public.job_runs(job_type,lease_until) where status='RUNNING';

-- Serialize acquisition, not the entire job transaction. The owning process
-- heartbeats its own UUID and crashed workers stop blocking after three minutes.
create or replace function public.claim_present_job(p_job text, p_id uuid)
returns boolean language plpgsql security invoker set search_path=public as $$
begin
  if p_job not in ('ingestion','notification','lifecycle','reconciliation','citizen_verification') then
    raise exception 'Invalid job';
  end if;
  perform pg_advisory_xact_lock(hashtext('present:' || p_job));
  update job_runs set status='FAILED', finished_at=now(), error_message='Worker lease expired'
    where job_type=p_job and status='RUNNING' and lease_until <= now();
  if exists(select 1 from job_runs where job_type=p_job and status='RUNNING' and lease_until>now()) then
    return exists(select 1 from job_runs where id=p_id and status='RUNNING' and lease_until>now());
  end if;
  insert into job_runs(id,job_type,status,lease_until) values(p_id,p_job,'RUNNING',now()+interval '3 minutes');
  return true;
end $$;

alter table public.citizen_reports
  add column if not exists verification_phase text,
  add column if not exists verification_attempts integer not null default 0,
  add column if not exists verification_failures integer not null default 0,
  add column if not exists last_attempt_at timestamptz,
  add column if not exists next_attempt_at timestamptz default now();
create index if not exists citizen_due on public.citizen_reports(status,next_attempt_at,reported_at)
  where status in ('PENDING','VERIFYING');

-- Include previously checked neighbours even during backoff. Only due rows
-- may consume a news lookup. Neighbours still pass moderation and quality gates.
create or replace function public.report_verification_queue(p_radius_m float)
returns table(id uuid,user_id uuid,status public.citizen_report_status,report_text text,
  reported_category text,geometry jsonb,reported_at timestamptz,accuracy_meters numeric,
  risk_score numeric,risk_factors jsonb,verification_attempts int,verification_failures int,due boolean)
language sql stable security invoker set search_path=public as $$
  with todo as (
    (select r.* from citizen_reports r where r.status='PENDING' and r.next_attempt_at<=now()
       order by r.next_attempt_at,r.reported_at,r.id limit 100)
    union all
    (select r.* from citizen_reports r where r.status='VERIFYING' and r.next_attempt_at<=now()
       order by r.next_attempt_at,r.reported_at,r.id limit 100)
  ), neighbours as (
    select distinct n.id from todo t cross join lateral (
      select r.id from citizen_reports r
      where r.status in ('VERIFYING','PENDING') and r.next_attempt_at is not null
        and r.reported_category=t.reported_category and r.reported_at>=now()-interval '24 hours'
        and st_dwithin(r.geometry,t.geometry,least(50000,greatest(1,p_radius_m)))
      order by r.reported_at,r.id limit 80
    ) n limit 600
  )
  select r.id,r.user_id,r.status,r.report_text,r.reported_category,st_asgeojson(r.geometry)::jsonb,
    r.reported_at,r.accuracy_meters,r.risk_score,r.risk_factors,r.verification_attempts,r.verification_failures,t.id is not null
  from citizen_reports r left join todo t on t.id=r.id
  where t.id is not null or r.id in (select n.id from neighbours n)
  order by (t.id is null),r.status,r.next_attempt_at,r.reported_at,r.id
$$;

alter table public.canonical_events add column if not exists sachet_payload jsonb;
-- Do not change the shape or security of the existing public projections.
create or replace view public.present_event_details with (security_invoker=true) as
  select a.*, e.sachet_payload from public.active_canonical_events a
  join public.canonical_events e on e.id=a.id;
create or replace view public.present_candidates with (security_invoker=true) as
  select id,title,event_type,state,district,city,last_observed_at,started_at,verification_method,
    st_y(centroid::geometry) as latitude,st_x(centroid::geometry) as longitude
  from public.canonical_events where status in ('DEVELOPING','ACTIVE','UPDATING')
    and verification_method in ('SOURCE_WEIGHTED','SACHET_CAP')
    and present_until>now();

-- Only a complete live index may withdraw absent bulletins. A partial RSS
-- response or an outage may retire only explicitly cancelled/superseded IDs.
create or replace function public.retire_sachet(p_seen text[],p_cancelled text[],p_at timestamptz)
returns integer language plpgsql security invoker set search_path=public as $$
declare affected integer;
begin
  update canonical_events set status='ENDED',ended_at=p_at,present_until=least(present_until,p_at)
    where verification_method='SACHET_CAP' and status in ('ACTIVE','UPDATING','DEVELOPING','ENDING')
    and last_observed_at<=p_at and (event_key=any(p_cancelled) or
      (p_seen is not null and not (event_key=any(p_seen))));
  get diagnostics affected = row_count;
  return affected;
end $$;

revoke all on function public.claim_present_job(text,uuid), public.report_verification_queue(float),
  public.retire_sachet(text[],text[],timestamptz) from public,anon,authenticated;
grant execute on function public.claim_present_job(text,uuid), public.report_verification_queue(float),
  public.retire_sachet(text[],text[],timestamptz) to service_role;
revoke all on public.present_event_details,public.present_candidates from public,anon,authenticated;
grant select on public.present_event_details,public.present_candidates to service_role;
notify pgrst,'reload schema';
commit;
