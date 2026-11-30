create table if not exists public.user_editing_skills (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    skill_key text not null,
    name text not null check (char_length(name) between 1 and 60),
    summary text not null default '' check (char_length(summary) <= 180),
    instructions text not null check (char_length(instructions) between 1 and 1600),
    source text not null check (source in ('built_in', 'custom')),
    is_active boolean not null default true,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, skill_key)
);

create index if not exists user_editing_skills_active_idx
    on public.user_editing_skills (user_id, is_active);

alter table public.user_editing_skills enable row level security;

drop policy if exists user_editing_skills_self on public.user_editing_skills;
create policy user_editing_skills_self
    on public.user_editing_skills
    for all
    using (auth.uid() = user_id)
    with check (auth.uid() = user_id);

drop policy if exists user_editing_skills_service on public.user_editing_skills;
create policy user_editing_skills_service
    on public.user_editing_skills
    for all
    to service_role
    using (true)
    with check (true);
