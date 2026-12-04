// services/trialReminderJob.js
// One reminder email, two days before a free trial ends (R188).
//
// Who gets it: a free account on the time based trial (services/trialState.js)
// whose trial is still running with TRIAL_REMINDER_DAYS or fewer days left, and
// who has not had the reminder yet. Paid accounts are skipped (plan = 'free'),
// and so is anyone who unsubscribed (profiles.email_opt_out).
//
// Exactly once: trial_reminder_sent_at is set only AFTER the send succeeded,
// so a failed email is retried on the next run (it stays inside the window
// until the trial ends) and a sent one is never selected again. The send-email
// function must know the 'trial_ending' type: until it is deployed it answers
// 400 for it, nothing is marked, and the job just tries again tomorrow.
//
// Pure of side effects except through the injected dependencies, so the
// regression drives it with a stubbed database.

'use strict';

const { TRIAL_DAYS, TRIAL_CUTOVER_AT, DAY_MS, trialState } = require('./trialState');

const TRIAL_REMINDER_DAYS = 2;
const BATCH_LIMIT = 200;

// created_at window for "trial ends within TRIAL_REMINDER_DAYS and has not
// ended": older than (TRIAL_DAYS - TRIAL_REMINDER_DAYS) days, newer than
// TRIAL_DAYS days, and never before the cutover.
function reminderWindow(now = new Date()) {
    const newest = new Date(now.getTime() - (TRIAL_DAYS - TRIAL_REMINDER_DAYS) * DAY_MS);
    const oldest = new Date(Math.max(
        now.getTime() - TRIAL_DAYS * DAY_MS,
        new Date(TRIAL_CUTOVER_AT).getTime() || 0,
    ));
    return { oldest: oldest.toISOString(), newest: newest.toISOString() };
}

/**
 * @param {object} deps
 * @param {object} deps.db        supabase admin client
 * @param {Function} deps.getUser (userId) => { email, firstName, locale } | null
 * @param {Function} deps.sendEmail ({ to, userId, firstName, locale, daysLeft, endsAt }) => Promise<boolean>
 * @param {{ dryRun?: boolean, now?: Date }} opts
 */
async function runTrialReminders(deps, { dryRun = false, now = new Date() } = {}) {
    const report = { checked: 0, sent: 0, wouldSend: 0, skipped: 0, failed: 0, errors: [] };
    const { oldest, newest } = reminderWindow(now);

    const { data: rows, error } = await deps.db
        .from('profiles')
        .select('id, created_at, plan, email_opt_out')
        .eq('plan', 'free')
        .is('trial_reminder_sent_at', null)
        .gt('created_at', oldest)
        .lte('created_at', newest)
        .order('created_at', { ascending: true })
        .limit(BATCH_LIMIT);

    if (error) {
        report.errors.push(`profiles read: ${error.message}`);
        return report;
    }

    for (const row of rows || []) {
        report.checked += 1;
        try {
            const trial = trialState(row.created_at, now);
            if (!trial.eligible || !trial.active || trial.daysLeft > TRIAL_REMINDER_DAYS) { report.skipped += 1; continue; }
            if (row.email_opt_out === true) { report.skipped += 1; continue; }

            const user = await deps.getUser(row.id);
            if (!user?.email) { report.skipped += 1; continue; }

            if (dryRun) { report.wouldSend += 1; continue; }

            const sent = await deps.sendEmail({
                to: user.email,
                userId: row.id,
                firstName: user.firstName || '',
                locale: user.locale || null,
                daysLeft: trial.daysLeft,
                endsAt: trial.endsAt,
            });
            if (!sent) { report.failed += 1; continue; }

            const { error: markError } = await deps.db
                .from('profiles')
                .update({ trial_reminder_sent_at: now.toISOString() })
                .eq('id', row.id);
            if (markError) {
                // Sent but not recorded: it WILL be sent again tomorrow. Loud,
                // because that is a duplicate email, not a silent miss.
                report.errors.push(`mark ${row.id}: ${markError.message}`);
            }
            report.sent += 1;
        } catch (err) {
            report.failed += 1;
            report.errors.push(`${row.id}: ${err.message}`);
        }
    }
    return report;
}

module.exports = { runTrialReminders, reminderWindow, TRIAL_REMINDER_DAYS, BATCH_LIMIT };
