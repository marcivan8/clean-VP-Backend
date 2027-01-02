-- migrations/013_design_runs_not_auto.sql  (R196)
--
-- A ROKA design request groups its model calls under one run id
-- (X-Vibed-Run-Id = 'design_<uuid>'), so the whole request is ONE AI
-- operation in count_monthly_ops. count_lifetime_auto_runs counted every run
-- id, so on an older free account (3 free Auto edits, R148) each design
-- request would have used up one of them. Design runs are not Auto edits.
--
-- Idempotent: the deploy re-runs every migration.

create or replace function public.count_lifetime_auto_runs(
    p_user    uuid,
    p_exclude text default null
)
returns integer
language sql
stable
as $$
    select count(distinct run_id)
    from public.usage_events
    where user_id = p_user
      and operation like '/%'
      and run_id is not null
      and left(run_id, 7) <> 'design_'
      and (p_exclude is null or run_id <> p_exclude);
$$;

revoke all on function public.count_lifetime_auto_runs(uuid, text) from public;
grant execute on function public.count_lifetime_auto_runs(uuid, text) to service_role;
