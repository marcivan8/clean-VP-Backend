/**
 * trial.js
 *
 * The 7 day free trial a new account gets (R188). The server is the gate
 * (middleware/usageGate.js trialState); this mirrors it only so the dashboard
 * can say "N days left" without another request.
 *
 * TRIAL_CUTOVER_AT mirrors the default in usageGate.js: accounts created
 * before it keep the old one-time Auto grant and are never on the trial. A
 * missing or unparseable date is NOT on the trial, same as the server.
 */
import { TRIAL_DAYS } from './planLimits.js';

export const TRIAL_CUTOVER_AT = '2026-12-05T00:00:00Z';

const DAY_MS = 24 * 60 * 60 * 1000;
const NONE = { eligible: false, active: false, ended: false, daysLeft: 0, endsAt: null };

/**
 * @param {string|Date|null} createdAt  the account's signup date
 * @param {string} plan                 only a free account can be on the trial
 * @returns {{ eligible: boolean, active: boolean, ended: boolean, daysLeft: number, endsAt: string|null }}
 */
export function trialInfo(createdAt, plan = 'free', now = new Date()) {
    if (plan !== 'free' || !createdAt) return NONE;
    const created = new Date(createdAt);
    const cutover = new Date(TRIAL_CUTOVER_AT);
    if (Number.isNaN(created.getTime()) || Number.isNaN(cutover.getTime())) return NONE;
    if (created < cutover) return NONE;
    const endsAt = new Date(created.getTime() + TRIAL_DAYS * DAY_MS);
    const left = endsAt.getTime() - now.getTime();
    if (left <= 0) return { eligible: true, active: false, ended: true, daysLeft: 0, endsAt: endsAt.toISOString() };
    return { eligible: true, active: true, ended: false, daysLeft: Math.max(1, Math.ceil(left / DAY_MS)), endsAt: endsAt.toISOString() };
}
