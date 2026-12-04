// scripts/test_trial_reminder.mjs
// R188. The 7 day trial's countdown and its one reminder email.
//
//  - services/trialReminderJob.js: who is selected, that it is ONCE (marked
//    only after a successful send), that opt-outs and paid accounts are left
//    alone, and that every failure is reported rather than swallowed.
//  - client/src/lib/trial.js mirrors the server's rule for "N days left".
//  - The wiring: migration, scheduler, send-email function, template, banner.

process.env.TRIAL_CUTOVER_AT = '2020-01-01T00:00:00Z';

import assert from 'assert/strict';
import fs from 'fs';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import path from 'path';

const require = createRequire(import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const { runTrialReminders, reminderWindow, TRIAL_REMINDER_DAYS } = require('../services/trialReminderJob.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-10T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * DAY).toISOString();
let passed = 0;
const ok = (label) => { console.log(`  ok  ${label}`); passed += 1; };

// A stub that records the filters the job asked for and the updates it made.
function stubDb(rows, { readError = null, markError = null } = {}) {
    const calls = { filters: [], updates: [] };
    const chain = {
        select: () => chain,
        eq: (c, v) => { calls.filters.push(['eq', c, v]); return chain; },
        is: (c, v) => { calls.filters.push(['is', c, v]); return chain; },
        gt: (c, v) => { calls.filters.push(['gt', c, v]); return chain; },
        lte: (c, v) => { calls.filters.push(['lte', c, v]); return chain; },
        order: () => chain,
        limit: async () => ({ data: readError ? null : rows, error: readError }),
    };
    return {
        calls,
        db: {
            from: () => ({
                select: chain.select,
                update: (patch) => ({ eq: async (c, v) => { calls.updates.push({ patch, c, v }); return { error: markError }; } }),
            }),
        },
    };
}
const USER = { email: 'a@example.com', firstName: 'Ana', locale: 'fr' };
function mkDeps(rows, over = {}) {
    const stub = stubDb(rows, over.db);
    const sent = [];
    return {
        stub, sent,
        deps: {
            db: stub.db,
            getUser: over.getUser || (async () => USER),
            sendEmail: over.sendEmail || (async (p) => { sent.push(p); return true; }),
        },
    };
}

console.log('── 1. Who is asked for ──');
{
    const w = reminderWindow(NOW);
    assert.equal(w.newest, ago(5), 'created at least 5 days ago: 2 days or fewer left');
    assert.equal(w.oldest, ago(7), 'and the trial has not ended');
    assert.equal(TRIAL_REMINDER_DAYS, 2);
    const { deps, stub } = mkDeps([]);
    await runTrialReminders(deps, { now: NOW });
    const f = stub.calls.filters;
    assert.ok(f.some(x => x[0] === 'eq' && x[1] === 'plan' && x[2] === 'free'), 'paid accounts are never selected');
    assert.ok(f.some(x => x[0] === 'is' && x[1] === 'trial_reminder_sent_at' && x[2] === null), 'an account already reminded is never selected');
    assert.ok(f.some(x => x[0] === 'gt' && x[2] === w.oldest) && f.some(x => x[0] === 'lte' && x[2] === w.newest));
    ok('the query is free accounts, no reminder yet, trial ending within 2 days');
    // Before the cutover the window never reaches back past it.
}

console.log('── 2. Once, and only after a successful send ──');
{
    const { deps, sent, stub } = mkDeps([{ id: 'u1', created_at: ago(5.5), plan: 'free', email_opt_out: false }]);
    const r = await runTrialReminders(deps, { now: NOW });
    assert.equal(r.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'a@example.com');
    assert.equal(sent[0].userId, 'u1');
    assert.equal(sent[0].daysLeft, 2);
    assert.equal(sent[0].locale, 'fr');
    assert.deepEqual(stub.calls.updates[0].patch, { trial_reminder_sent_at: NOW.toISOString() });
    assert.equal(stub.calls.updates[0].v, 'u1');
    ok('a trial ending in under 2 days gets the email, then the account is marked');
}
{
    const { deps, stub } = mkDeps([{ id: 'u1', created_at: ago(5.5), plan: 'free' }], { sendEmail: async () => false });
    const r = await runTrialReminders(deps, { now: NOW });
    assert.equal(r.failed, 1);
    assert.equal(r.sent, 0);
    assert.equal(stub.calls.updates.length, 0, 'a failed send must NOT be marked, or it is never retried');
    ok('a failed email is not marked, so the next run retries it');
}
{
    const { deps, r } = await (async () => {
        const m = mkDeps([{ id: 'u1', created_at: ago(5.5), plan: 'free' }], { db: { markError: { message: 'boom' } } });
        return { deps: m, r: await runTrialReminders(m.deps, { now: NOW }) };
    })();
    assert.equal(r.sent, 1);
    assert.ok(r.errors.some(e => /mark u1: boom/.test(e)), 'sent but not recorded is reported: it would be a duplicate tomorrow');
    ok('an email sent but not recorded is reported, not swallowed');
}

console.log('── 3. Who is left alone ──');
for (const [label, row, over] of [
    ['a trial with more than 2 days left (even if the database returned it)', { id: 'a', created_at: ago(1), plan: 'free' }, {}],
    ['a trial that already ended', { id: 'b', created_at: ago(7.5), plan: 'free' }, {}],
    ['an account created before the cutover', { id: 'c', created_at: '2019-01-01T00:00:00Z', plan: 'free' }, {}],
    ['someone who unsubscribed', { id: 'd', created_at: ago(5.5), plan: 'free', email_opt_out: true }, {}],
    ['an account with no email', { id: 'e', created_at: ago(5.5), plan: 'free' }, { getUser: async () => null }],
]) {
    const { deps, sent, stub } = mkDeps([row], over);
    const r = await runTrialReminders(deps, { now: NOW });
    assert.equal(sent.length, 0, label);
    assert.equal(stub.calls.updates.length, 0, label);
    assert.equal(r.skipped, 1, label);
}
ok('too early, already over, pre-cutover, opted out and no-email accounts are all skipped');

console.log('── 4. Dry run and failures ──');
{
    const { deps, sent, stub } = mkDeps([{ id: 'u1', created_at: ago(5.5), plan: 'free' }]);
    const r = await runTrialReminders(deps, { dryRun: true, now: NOW });
    assert.equal(r.wouldSend, 1);
    assert.equal(sent.length, 0);
    assert.equal(stub.calls.updates.length, 0);
    ok('a dry run counts but sends nothing and marks nothing');
}
{
    const { deps } = mkDeps([], { db: { readError: { message: 'db down' } } });
    const r = await runTrialReminders(deps, { now: NOW });
    assert.ok(r.errors.some(e => /db down/.test(e)));
    ok('a database error is reported, and the job does not throw');
}
{
    const { deps } = mkDeps([
        { id: 'x', created_at: ago(5.5), plan: 'free' },
        { id: 'y', created_at: ago(5.6), plan: 'free' },
    ], { getUser: async (id) => { if (id === 'x') throw new Error('auth blip'); return USER; } });
    const r = await runTrialReminders(deps, { now: NOW });
    assert.equal(r.failed, 1);
    assert.equal(r.sent, 1, 'one account failing must not stop the others');
    ok('one account failing does not stop the rest of the batch');
}

console.log('── 5. The countdown mirrors the server ──');
{
    const mod = await import(pathToFileURL(path.resolve(new URL('../client/src/lib/trial.js', import.meta.url).pathname)).href);
    const { trialInfo, TRIAL_CUTOVER_AT } = mod;
    assert.equal(TRIAL_CUTOVER_AT, /TRIAL_CUTOVER_AT \|\| '([^']+)'/.exec(read('../services/trialState.js'))[1], 'client and server default cutover must match');
    // The module's own cutover is 2026-12-05: use a date after it.
    const now = new Date('2026-12-10T12:00:00Z');
    const a = trialInfo('2026-12-08T12:00:00Z', 'free', now);
    assert.deepEqual([a.active, a.daysLeft], [true, 5]);
    assert.deepEqual([trialInfo('2026-12-03T13:00:00Z', 'free', now).active], [false], 'created before the cutover: not on the trial');
    assert.equal(trialInfo('2026-12-04T00:00:00Z', 'free', now).active, false);
    assert.equal(trialInfo('2026-12-06T12:00:00Z', 'free', new Date('2026-12-15T12:00:00Z')).ended, true, 'the picker can distinguish an expired trial from a grandfathered free account');
    const last = trialInfo('2026-12-06T13:00:00Z', 'free', new Date('2026-12-13T12:00:00Z'));
    assert.deepEqual([last.active, last.daysLeft], [true, 1], 'the last day reads as 1, never 0');
    assert.equal(trialInfo('2026-12-06T00:00:00Z', 'free', new Date('2026-12-14T00:00:00Z')).active, false, 'over after 7 days');
    assert.equal(trialInfo('2026-12-08T12:00:00Z', 'creator', now).active, false, 'a paid account is never on the trial');
    assert.equal(trialInfo(null, 'free', now).active, false);
    ok('days left, the last day, the end, paid accounts and missing dates all behave like the server');
}

console.log('── 6. Wiring ──');
{
    const mig = read('../migrations/012_trial_reminder.sql');
    assert.match(mig, /add column if not exists trial_reminder_sent_at timestamptz/);
    assert.match(mig, /where trial_reminder_sent_at is null and plan = 'free'/);
    ok('the migration adds the once-only ledger column and its partial index');

    const sched = read('../services/trialReminderScheduler.js');
    assert.match(sched, /sendTransactionalEmail\('trial_ending'/);
    assert.match(sched, /TRIAL_REMINDER_JOB/);
    assert.match(sched, /NODE_ENV !== 'production'/);
    assert.match(sched, /redis\.set\(LOCK_KEY, token, 'EX', LOCK_TTL_S, 'NX'\)/, 'one instance runs it, as the retention job does');
    assert.match(sched, /user_id: userId/, 'the function needs user_id to sign the unsubscribe link and honour the opt-out');
    assert.match(read('../index.js'), /startTrialReminderSchedule\(\)/);
    ok('the scheduler is production-only, locked across replicas, and started at boot');

    const fn = read('../supabase/functions/send-email/index.ts');
    assert.match(fn, /'trial_ending'/);
    assert.match(fn, /type === 'trial_ending'/, 'trial_ending honours the opt-out and gets a signed unsubscribe link');
    assert.match(fn, /case 'trial_ending'/);
    const tpl = read('../supabase/functions/send-email/templates.ts');
    assert.match(tpl, /export function trialEndingEmail/);
    assert.match(tpl, /export function trialEndingSubject/);
    for (const needle of ['Your Vibed free trial ends in', 'Votre essai gratuit Vibed se termine dans', '3 AI operations a month', '3 opérations IA par mois']) {
        assert.ok(tpl.includes(needle), `the email states: ${needle}`);
    }
    ok('the send-email function knows the type, and the email says what ends and what stays, in both languages');

    const dash = read('../client/src/pages/DashboardPage.jsx');
    assert.match(dash, /trialInfo\(user\?\.created_at, plan\)/);
    assert.match(dash, /<TrialBanner daysLeft=\{trial\.daysLeft\}/);
    assert.match(dash, /trial=\{trial\}/, 'the mobile home receives the trial');
    assert.match(dash, /updateUser\(\{ data: \{ locale: lang \} \}\)/, 'the app language is saved on the account so the email follows it');
    const mh = read('../client/src/components/MobileHome.jsx');
    assert.match(mh, /aiOpsMeter\(aiOpsUsed, trial\?\.active \? 'creator' : plan\)/, 'the meter must not show the free 3 during the trial');
    assert.match(mh, /<TrialBanner compact/);
    for (const lang of ['en', 'fr']) {
        const tb = JSON.parse(read(`../client/src/locales/${lang}/dashboard.json`)).trialBanner;
        assert.ok(tb.days && tb.lastDay && tb.seePlans, `${lang} has the countdown copy`);
        assert.match(tb.days, /\{\{days\}\}/);
        assert.ok(!/\{\{count\}\}/.test(tb.days), `${lang}: count would trigger pluralisation`);
    }
    ok('the dashboard and mobile home show the countdown, and the meter reflects the trial cap');
}

console.log(`\n${passed} checks passed.`);
