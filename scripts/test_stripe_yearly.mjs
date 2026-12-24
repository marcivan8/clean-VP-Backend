#!/usr/bin/env node
/**
 * Regression: yearly billing.
 *
 * A yearly price must resolve to the SAME plan as the monthly one (every limit in
 * usageGate.js keys on the plan, not the interval), checkout must pick the
 * price for the interval asked, and a lookup key that lands on a price with the
 * wrong interval must be refused rather than silently billing the wrong cycle.
 *
 * Hermetic: `stripe` and `config/database` are replaced in the require cache, so
 * nothing reaches Stripe or Supabase.
 *
 * Run: node scripts/test_stripe_yearly.mjs
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

process.env.STRIPE_SECRET_KEY = 'sk_test_placeholder'; // not a key: the fake client only needs a string
delete process.env.STRIPE_PRICE_CREATOR;
delete process.env.STRIPE_PRICE_PRO;
delete process.env.STRIPE_PRICE_CREATOR_YEARLY;
delete process.env.STRIPE_PRICE_PRO_YEARLY;
process.env.PUBLIC_URL = 'https://www.vibedstudio.com';

// ── Fakes ────────────────────────────────────────────────────────────────────
const PRICES = {
    vibed_creator_monthly: { id: 'price_cm', lookup_key: 'vibed_creator_monthly', recurring: { interval: 'month' } },
    vibed_pro_monthly:     { id: 'price_pm', lookup_key: 'vibed_pro_monthly',     recurring: { interval: 'month' } },
    vibed_creator_yearly:  { id: 'price_cy', lookup_key: 'vibed_creator_yearly',  recurring: { interval: 'year' } },
    // Deliberately wrong: a yearly key sitting on a MONTHLY price.
    vibed_pro_yearly:      { id: 'price_bad', lookup_key: 'vibed_pro_yearly',     recurring: { interval: 'month' } },
};
const sessions = [];
class FakeStripe {
    constructor() {
        this.prices = { list: async ({ lookup_keys }) => ({ data: PRICES[lookup_keys[0]] ? [PRICES[lookup_keys[0]]] : [] }) };
        this.customers = { list: async () => ({ data: [{ id: 'cus_1' }] }), create: async () => ({ id: 'cus_1' }) };
        this.checkout = { sessions: { create: async (args) => { sessions.push(args); return { id: 'cs_1', url: 'https://checkout.stripe.com/x' }; } } };
    }
}
const chain = { select() { return this; }, eq() { return this; }, update() { return this; },
                maybeSingle: async () => ({ data: { stripe_customer_id: 'cus_1' }, error: null }) };
const fakeDb = { supabaseAdmin: { from: () => ({ ...chain }), rpc: async () => ({ data: null }) } };

require.cache[require.resolve('stripe')] = { id: 'stripe', filename: 'stripe', loaded: true, exports: FakeStripe };
const dbPath = require.resolve('../config/database.js');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

const { _internals: I } = require('../routes/stripeWebhook.js');

let passed = 0, failed = 0;
const check = (name, ok, detail) => {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`      ${detail}`); }
};

function fakeRes() {
    return { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
}
async function checkout(body) {
    const res = fakeRes();
    await I.handleCheckout({ body, user: { id: 'user_1', email: 'a@example.com' } }, res);
    return res;
}

console.log('plan resolution');
check('yearly creator lookup key → creator', I.planForPrice({ id: 'x', lookup_key: 'vibed_creator_yearly' }) === 'creator');
check('yearly pro lookup key → pro',         I.planForPrice({ id: 'x', lookup_key: 'vibed_pro_yearly' }) === 'pro');
check('monthly keys still resolve',          I.planForPrice({ id: 'x', lookup_key: 'vibed_pro_monthly' }) === 'pro');
check('unknown key → no plan',               I.planForPrice({ id: 'x', lookup_key: 'vibed_ultra_yearly' }) === null);

console.log('interval');
check('year read from the price',  I.intervalForSubscription({ items: { data: [{ price: { recurring: { interval: 'year' } } }] } }) === 'year');
check('month read from the price', I.intervalForSubscription({ items: { data: [{ price: { recurring: { interval: 'month' } } }] } }) === 'month');
check('odd interval → null',       I.intervalForSubscription({ items: { data: [{ price: { recurring: { interval: 'week' } } }] } }) === null);

console.log('price lookup');
check('creator yearly → yearly price',     (await I.priceIdForPlan('creator', 'year')) === 'price_cy');
check('creator default → monthly price',   (await I.priceIdForPlan('creator')) === 'price_cm');
check('interval mismatch is refused',      (await I.priceIdForPlan('pro', 'year')) === null);

console.log('checkout');
sessions.length = 0;
let r = await checkout({ plan: 'creator', interval: 'year' });
check('yearly checkout succeeds',          r.code === 200 && !!r.body?.url, JSON.stringify(r.body));
check('charges the yearly price',          sessions[0]?.line_items?.[0]?.price === 'price_cy');
check('records the interval in metadata',  sessions[0]?.subscription_data?.metadata?.billing_interval === 'year');
check('keeps client_reference_id',         sessions[0]?.client_reference_id === 'user_1');

sessions.length = 0;
r = await checkout({ plan: 'pro' });
check('no interval → monthly',             sessions[0]?.line_items?.[0]?.price === 'price_pm');

r = await checkout({ plan: 'creator', interval: 'weekly' });
check('invalid interval → 400',            r.code === 400);
r = await checkout({ plan: 'pro', interval: 'year' });
check('misconfigured yearly price → 503, no session', r.code === 503);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
