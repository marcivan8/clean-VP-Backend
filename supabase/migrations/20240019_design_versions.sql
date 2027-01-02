-- R194: previous versions of a Design Studio design.
--
-- A design is a `projects` row (timeline_state.kind = 'design'). The editor
-- keeps a copy of the account's design here before it is overwritten: on the
-- first save of a session, at most every 10 minutes, before a save that
-- removes most of the design, before a restore, and when another tab or device
-- had saved in between. Only the 20 newest are kept per design.
--
-- Written by the browser with the user's own session, so RLS restricts every
-- row to its owner AND to a project that owner owns.

create table if not exists public.design_versions (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.projects(id) on delete cascade,
    user_id uuid not null references auth.users(id) on delete cascade,
    design jsonb not null,
    reason text not null default 'autosave' check (char_length(reason) <= 40),
    layer_count integer not null default 0,
    slide_count integer not null default 1,
    created_at timestamptz not null default now()
);

create index if not exists design_versions_project_idx
    on public.design_versions (project_id, created_at desc);

alter table public.design_versions enable row level security;

drop policy if exists design_versions_owner on public.design_versions;
create policy design_versions_owner
    on public.design_versions
    for all
    using (auth.uid() = user_id)
    with check (
        auth.uid() = user_id
        and exists (select 1 from public.projects p where p.id = project_id and p.user_id = auth.uid())
    );

drop policy if exists design_versions_service on public.design_versions;
create policy design_versions_service
    on public.design_versions
    for all
    to service_role
    using (true)
    with check (true);

-- Keep the 20 newest versions of each design.
create or replace function public.prune_design_versions()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    delete from public.design_versions
    where project_id = new.project_id
      and id not in (
          select id from public.design_versions
          where project_id = new.project_id
          order by created_at desc
          limit 20
      );
    return new;
end;
$$;

drop trigger if exists design_versions_prune on public.design_versions;
create trigger design_versions_prune
    after insert on public.design_versions
    for each row execute function public.prune_design_versions();
