-- A temporary capability/provider failure is resumable, not terminal.
-- The run stores resumeFrom so the client can retry only the blocked step.
alter table public.agent_runs drop constraint if exists agent_runs_status_check;
alter table public.agent_runs add constraint agent_runs_status_check check (status in (
    'awaiting_plan_approval',
    'finding',
    'awaiting_short_review',
    'finishing',
    'preparing_posts',
    'awaiting_schedule_approval',
    'posting',
    'interrupted',
    'blocked',
    'done',
    'stopped',
    'failed'
));
