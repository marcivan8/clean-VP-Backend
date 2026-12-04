// scripts/test_trial_7days.mjs
// R188. The 7 day free trial: a new account gets full access (every style,
// Auto mode, the Creator operations cap) for 7 days with no card, then falls
// back to the free plan. It replaces the one-time 3 Auto run grant for
// accounts created on or after the cutover; older accounts keep that grant.
//
// Behavioural: aiGate is driven with a fake req/res and a stubbed database.

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://mock.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'mock-key';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'mock-anon-key';
// A fixed cutover in the past, so "an account created 3 days ago" is on the
// trial whenever this runs. The shipped default is asserted separately below.
process.env.TRIAL_CUTOVER_AT = '2020-01-01T00:00:00Z';
delete process.env.BYPASS_USAGE_GATE;

import assert from 'assert/strict';
import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

const db = {
    plan: 'free', createdAt: null, monthlyOps: 0, lifetimeRuns: 0, inserted: [], rpc: [],
    reset() { this.plan = 'free'; this.createdAt = null; this.monthlyOps = 0; this.lifetimeRuns = 0; this.inserted = []; this.rpc = []; },
};
const testDatabase = {
    supabaseAdmin: {
        from() {
            const chain = {
                select: () => chain,
                eq: () => chain,
                order: () => chain,
                limit: async () => ({ data: [], error: null }),
                single: async () => ({ data: { plan: db.plan, created_at: db.createdAt }, error: null }),
            };
            return { select: chain.select, insert: async (row) => { db.inserted.push(row); return { error: null }; } };
        },
        rpc: async (fn, args) => {
            db.rpc.push({ fn, args });
            if (fn === 'count_monthly_ops') return { data: db.monthlyOps, error: null };
            if (fn === 'count_lifetime_auto_runs') return { data: db.lifetimeRuns, error: null };
            return { data: 0, error: null };
        },
    },
};
const databasePath = require.resolve('../config/database.js');
require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: testDatabase };

const { aiGate, PLAN_LIMITS, TRIAL_DAYS, TRIAL_AI_OPS, trialState } = require('../middleware/usageGate.js');

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const mkReq = (body = {}) => ({ user: { id: 'u1' }, path: '/chat', body, get: () => undefined });
const mkRes = () => { const r = { statusCode: null, payload: null }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (p) => { r.payload = p; return r; }; return r; };
async function run(req) { const res = mkRes(); let nexted = false; await aiGate(req, res, () => { nexted = true; }); return { res, nexted, req }; }
let passed = 0;
const ok = (label) => { console.log(`  ok  ${label}`); passed += 1; };

console.log('── 1. trialState is pure and cautious ──');
{
    const now = new Date('2026-12-10T12:00:00Z');
    const day0 = trialState('2026-12-10T12:00:00Z', now);
    assert.deepEqual([day0.eligible, day0.active, day0.daysLeft], [true, true, 7]);
    const day6 = trialState('2026-12-03T13:00:00Z', now);
    assert.deepEqual([day6.eligible, day6.active, day6.daysLeft], [true, true, 1]);
    const day7 = trialState('2026-12-03T12:00:00Z', now);
    assert.deepEqual([day7.eligible, day7.active, day7.daysLeft], [true, false, 0], 'exactly 7 days is over');
    assert.equal(day7.endsAt, '2026-12-10T12:00:00.000Z');
    ok('active for 7 days from signup, then over, with the end date reported');

    assert.equal(trialState(null, now).eligible, false);
    assert.equal(trialState('not a date', now).eligible, false);
    assert.equal(trialState('2019-06-01T00:00:00Z', now).eligible, false, 'accounts from before the cutover are grandfathered');
    ok('a missing, unparseable or pre-cutover date is NOT on the trial (legacy path), never guessed');
}

console.log('── 2. Inside the trial: full access, Creator cap, no lifetime count ──');
db.reset(); db.createdAt = ago(3);
{
    const body = { editingMode: 'auto', editingStyle: { id: 'reel' }, ProjectContext: { editingMode: 'auto' } };
    const { nexted, req } = await run(mkReq(body));
    assert.ok(nexted);
    assert.equal(req.autoTrialActive, true);
    assert.equal(req.trial.daysLeft, 4);
    assert.equal(body.editingMode, 'auto', 'Auto is not downgraded during the trial');
    assert.ok(!db.rpc.some(c => c.fn === 'count_lifetime_auto_runs'), 'the one-time grant is not consulted on the time based trial');
    ok('a 3 day old account runs Auto and styles untouched, with 4 days left');
}
db.reset(); db.createdAt = ago(3); db.monthlyOps = 50;
{
    const { nexted } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(nexted, '50 operations is well inside the trial cap, far past the free 3');
    ok('the trial uses the Creator operations cap, not the free 3');
}
db.reset(); db.createdAt = ago(3); db.monthlyOps = TRIAL_AI_OPS;
{
    const { res, nexted } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(!nexted);
    assert.equal(res.payload.error, 'AI_OPS_LIMIT');
    assert.equal(res.payload.limit, TRIAL_AI_OPS);
    assert.equal(TRIAL_AI_OPS, PLAN_LIMITS.creator.ai_ops);
    ok('the trial is capped, so unlimited use cannot run up the AI bill');
}

console.log('── 3. After the trial: back to the free plan, not locked ──');
db.reset(); db.createdAt = ago(8);
{
    const body = { editingMode: 'auto' };
    const { res, nexted } = await run(mkReq(body));
    assert.ok(!nexted);
    assert.equal(res.statusCode, 402);
    assert.equal(res.payload.error, 'TRIAL_ENDED');
    assert.equal(res.payload.upgradeRequired, 'creator');
    assert.ok(res.payload.trialEndedAt);
    assert.equal(db.inserted.length, 0, 'a refused request is not billed');
    assert.equal(body.editingMode, 'auto', 'refused, never silently downgraded');
    ok('Auto after day 7 is refused explicitly with TRIAL_ENDED');
}
db.reset(); db.createdAt = ago(8); db.monthlyOps = PLAN_LIMITS.free.ai_ops;
{
    const { res, nexted } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(!nexted);
    assert.equal(res.payload.error, 'TRIAL_ENDED', 'trial expiry takes precedence over the free AI quota');
    ok('trial-ended requests stay explicit even when the free monthly quota is also exhausted');
}
db.reset(); db.createdAt = ago(8);
{
    const { nexted } = await run(mkReq({ prompt: 'remove the silences' }));
    assert.ok(nexted, 'plain AI work stays available on the free plan after the trial');
    ok('after the trial the account is not locked: plain operations still run');
}
db.reset(); db.createdAt = ago(8); db.monthlyOps = PLAN_LIMITS.free.ai_ops;
{
    const { res, nexted } = await run(mkReq({ prompt: 'hello' }));
    assert.ok(!nexted);
    assert.equal(res.payload.error, 'AI_OPS_LIMIT');
    assert.equal(res.payload.limit, PLAN_LIMITS.free.ai_ops, 'the free cap of 3 applies again');
    ok('the free plan limit (3 a month) applies again after the trial');
}
assert.equal(PLAN_LIMITS.free.max_duration, 1200, 'the free video cap stays at 20 minutes');
ok('the free 20 minute video cap is unchanged');

console.log('── 4. Existing and unknown accounts keep the old grant ──');
db.reset(); db.createdAt = '2019-06-01T00:00:00Z'; db.lifetimeRuns = 0;
{
    const { nexted, req } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(nexted);
    assert.equal(req.autoTrialActive, true);
    assert.ok(db.rpc.some(c => c.fn === 'count_lifetime_auto_runs'));
    ok('an account from before the cutover still gets its 3 Auto runs');
}
db.reset(); db.createdAt = '2019-06-01T00:00:00Z'; db.lifetimeRuns = 3;
{
    const { res } = await run(mkReq({ editingMode: 'auto' }));
    assert.equal(res.payload.error, 'AUTO_TRIAL_SPENT');
    ok('and a spent legacy grant is still AUTO_TRIAL_SPENT');
}
db.reset(); db.createdAt = null; db.lifetimeRuns = 0;
{
    const { nexted } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(nexted);
    assert.ok(db.rpc.some(c => c.fn === 'count_lifetime_auto_runs'));
    ok('an unknown signup date falls back to the legacy grant instead of guessing');
}

console.log('── 5. Paid plans are untouched ──');
db.reset(); db.plan = 'creator'; db.createdAt = ago(1); db.monthlyOps = 99;
{
    const { nexted, req } = await run(mkReq({ editingMode: 'auto' }));
    assert.ok(nexted);
    assert.equal(req.trial.eligible, false, 'a paid account is never on the free trial');
    ok('Creator keeps its own cap and never reads as on trial');
}

console.log('── 6. Wiring ──');
const gate = read('../middleware/usageGate.js');
const rules = read('../services/trialState.js');
assert.match(rules, /TRIAL_CUTOVER_AT = process\.env\.TRIAL_CUTOVER_AT \|\| '(\d{4}-\d\d-\d\dT[\d:]+Z)'/);
const m = /TRIAL_CUTOVER_AT \|\| '([^']+)'/.exec(rules);
assert.ok(!Number.isNaN(new Date(m[1]).getTime()), 'the shipped cutover is a real date');
assert.match(gate, /require\('\.\.\/services\/trialState'\)/, 'the gate and the reminder job share one definition of the trial');
assert.match(gate, /select\('plan, created_at'\)/, 'plan and signup date come from one read, so no extra query on every AI call');
ok('the shipped cutover date is valid and the account age comes with the plan read');

const planLimits = read('../client/src/lib/planLimits.js');
assert.equal(Number(/export const TRIAL_DAYS = (\d+)/.exec(planLimits)?.[1]), TRIAL_DAYS, 'client copy matches the server');
assert.equal(TRIAL_DAYS, 7);
ok('the client and server agree on 7 days');

assert.match(read('../client/src/lib/quotaReason.js'), /'TRIAL_ENDED'/);
assert.match(read('../client/src/lib/upgradeFeatures.js'), /TRIAL_ENDED: 'autoTrial'/);
const sheet = read('../client/src/components/PlanSheet.jsx');
assert.match(sheet, /code === 'TRIAL_ENDED'/);
assert.match(sheet, /planSheet\.trialEndedBody/);
const upgradeModal = read('../client/src/components/UpgradeModal.jsx');
assert.match(upgradeModal, /code === 'TRIAL_ENDED' \? tc\('planSheet\.trialEndedTitle'\)/);
assert.match(upgradeModal, /planSheet\.trialEndedBody', \{ days: TRIAL_DAYS \}/);
const picker = read('../client/src/components/Assistant/EditingStylePicker.jsx');
assert.match(picker, /trialActive/);
assert.match(picker, /trialEnded \? 'auto_trial' : 'paid_feature'/, 'an expired trial gets its explicit trial-ended upgrade copy from the picker');
assert.match(picker, /code: 'TRIAL_ENDED'/);
assert.match(picker, /hasStyleAccess = isPaid \|\| trialActive/);
assert.ok(!/setEditingMode\('normal'\)|setEditingStyle\(null\)/.test(picker), 'trial expiry must not silently rewrite an existing project selection');
ok('the style picker unlocks editing styles and Auto for active trial accounts');
for (const lang of ['en', 'fr']) {
    const ps = JSON.parse(read(`../client/src/locales/${lang}/common.json`)).planSheet;
    assert.ok(ps.trialEndedTitle && ps.trialEndedBody, `${lang} has the trial-ended copy`);
    assert.match(ps.trialEndedBody, /\{\{days\}\}/, `${lang} interpolates the day count`);
    assert.ok(!/\{\{count\}\}/.test(ps.trialEndedBody), `${lang} must not use count (triggers pluralisation)`);
}
ok('a refused request shows the trial-ended sheet, in English and French');

console.log(`\n${passed} checks passed.`);
