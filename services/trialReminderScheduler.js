// services/trialReminderScheduler.js
// Wires services/trialReminderJob.js to production: Supabase, the send-email
// function, a daily schedule and a Redis lock so only one instance runs it
// when several web replicas are up. Same shape as retentionScheduler.js.
//
// Env:
//   TRIAL_REMINDER_JOB=off     disable the schedule (manual runs still work)
//   TRIAL_REMINDER_CRON        override the schedule (default 09:10 UTC daily)

'use strict';

const crypto = require('crypto');
const { runTrialReminders } = require('./trialReminderJob');
const { sendTransactionalEmail } = require('./emailClient');

const LOCK_KEY = 'vibed:trial-reminder:lock';
const LOCK_TTL_S = 30 * 60;
const DEFAULT_CRON = '10 9 * * *';

let running = false;

function deps() {
    const { supabaseAdmin } = require('../config/database');
    const publicUrl = process.env.PUBLIC_URL || 'https://www.viralpilot.fr';
    return {
        db: supabaseAdmin,
        getUser: async (userId) => {
            const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
            if (error || !data?.user?.email) return null;
            const meta = data.user.user_metadata || {};
            const fullName = typeof meta.full_name === 'string' ? meta.full_name : '';
            const lang = String(meta.locale || meta.language || '').slice(0, 2).toLowerCase();
            return {
                email: data.user.email,
                firstName: fullName.split(' ')[0] || '',
                locale: lang === 'fr' || lang === 'en' ? lang : null,
            };
        },
        sendEmail: ({ to, userId, firstName, locale, daysLeft, endsAt }) =>
            sendTransactionalEmail('trial_ending', to, {
                user_id: userId,
                first_name: firstName || '',
                days_left: daysLeft,
                trial_end_date: endsAt,
                locale: locale || undefined,
                cta_url: `${publicUrl}/dashboard`,
                account_url: `${publicUrl}/account`,
            }),
    };
}

/** Run once now. Used by the schedule and available for a manual run. */
async function runTrialRemindersNow({ dryRun = false } = {}) {
    if (running) throw new Error('trial reminder job already running in this process');
    running = true;
    try {
        return await runTrialReminders(deps(), { dryRun });
    } finally {
        running = false;
    }
}

async function withLock(fn) {
    let redis;
    try {
        ({ connection: redis } = require('../queue/connection'));
    } catch (err) {
        console.warn('[trial-reminder] Redis unavailable, skipping scheduled run:', err.message);
        return null;
    }
    const token = crypto.randomUUID();
    let acquired = false;
    try {
        acquired = (await redis.set(LOCK_KEY, token, 'EX', LOCK_TTL_S, 'NX')) === 'OK';
    } catch (err) {
        console.warn('[trial-reminder] could not take the lock, skipping this run:', err.message);
        return null;
    }
    if (!acquired) {
        console.log('[trial-reminder] another instance holds the lock, skipping');
        return null;
    }
    try {
        return await fn();
    } finally {
        try {
            if ((await redis.get(LOCK_KEY)) === token) await redis.del(LOCK_KEY);
        } catch { /* lock expires on its own */ }
    }
}

function startTrialReminderSchedule() {
    if (process.env.NODE_ENV !== 'production') return false;
    if (String(process.env.TRIAL_REMINDER_JOB || '').toLowerCase() === 'off') {
        console.log('[trial-reminder] schedule disabled (TRIAL_REMINDER_JOB=off)');
        return false;
    }
    let cron;
    try {
        cron = require('node-cron');
    } catch (err) {
        console.error('[trial-reminder] node-cron missing, schedule not started:', err.message);
        return false;
    }
    const expr = process.env.TRIAL_REMINDER_CRON || DEFAULT_CRON;
    if (!cron.validate(expr)) {
        console.error(`[trial-reminder] invalid TRIAL_REMINDER_CRON "${expr}", schedule not started`);
        return false;
    }
    cron.schedule(expr, () => {
        withLock(async () => {
            const report = await runTrialRemindersNow();
            console.log('[trial-reminder] run:', JSON.stringify({ ...report, errors: report.errors.slice(0, 5) }));
            return report;
        }).catch(err => console.error('[trial-reminder] run failed:', err.message));
    }, { timezone: 'Etc/UTC' });
    console.log(`[trial-reminder] scheduled (${expr} UTC)`);
    return true;
}

module.exports = { startTrialReminderSchedule, runTrialRemindersNow };
