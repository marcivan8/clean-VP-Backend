-- migrations/012_trial_reminder.sql
-- Run once in the Supabase SQL editor (Dashboard -> SQL Editor -> New query).
--
-- R188: the 7 day free trial sends ONE reminder email two days before it ends
-- (services/trialReminderJob.js). This column is the ledger that makes that
-- once-only: the job sets it after a successful send, and never selects a
-- profile that already has it. Additive and nullable, so it is safe to run
-- before the code that reads it ships.
alter table public.profiles
    add column if not exists trial_reminder_sent_at timestamptz;

-- The job asks "free accounts with no reminder yet, created in the last few
-- days". Partial, so it stays tiny: only accounts still waiting are indexed.
create index if not exists profiles_trial_reminder_due_idx
    on public.profiles (created_at)
    where trial_reminder_sent_at is null and plan = 'free';
