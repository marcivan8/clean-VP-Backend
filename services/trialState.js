// services/trialState.js
// The 7 day free trial's rules, pure and dependency free so the usage gate and
// the reminder job can never disagree about who is on it (R188).
//
// A new free account gets full access for TRIAL_DAYS from signup, with no
// card. It counts from profiles.created_at, so it needs no column. Accounts
// created before TRIAL_CUTOVER_AT keep the old one-time Auto grant.

'use strict';

const TRIAL_DAYS = 7;
const TRIAL_CUTOVER_AT = process.env.TRIAL_CUTOVER_AT || '2026-12-05T00:00:00Z';
const DAY_MS = 24 * 60 * 60 * 1000;

// Pure. eligible: this account is on the time based trial at all. active: it
// is still running. A missing or unparseable date is NOT eligible, which sends
// the account down the legacy path rather than guessing.
function trialState(createdAt, now = new Date()) {
    const none = { eligible: false, active: false, endsAt: null, daysLeft: 0 };
    const created = createdAt ? new Date(createdAt) : null;
    const cutover = new Date(TRIAL_CUTOVER_AT);
    if (!created || Number.isNaN(created.getTime()) || Number.isNaN(cutover.getTime())) return none;
    if (created < cutover) return none;
    const endsAt = new Date(created.getTime() + TRIAL_DAYS * DAY_MS);
    const left = endsAt.getTime() - now.getTime();
    return {
        eligible: true,
        active:   left > 0,
        endsAt:   endsAt.toISOString(),
        daysLeft: Math.max(0, Math.ceil(left / DAY_MS)),
    };
}

module.exports = { TRIAL_DAYS, TRIAL_CUTOVER_AT, DAY_MS, trialState };
