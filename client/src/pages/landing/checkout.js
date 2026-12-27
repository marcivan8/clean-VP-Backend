import { supabase } from '../../lib/supabaseClient';
import { captureEvent } from '../../lib/posthog';

/**
 * Starts a Stripe checkout session for a paid plan.
 * Sends the visitor to /auth first when there is no session.
 */
export async function createCheckout(plan, interval = 'month') {
    try {
        captureEvent('checkout_started', { plan: plan || 'unknown', interval });
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
            window.location.href = '/auth?next=/';
            return { ok: false, redirected: true };
        }
        const res = await fetch('/api/checkout/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
            body: JSON.stringify({ plan, interval }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || !payload.url) {
            console.error('[checkout] failed', { status: res.status, error: payload.error || 'Checkout URL missing' });
            return { ok: false, error: payload.error || 'Checkout could not be started.' };
        }
        window.location.href = payload.url;
        return { ok: true };
    } catch (error) {
        console.error('[checkout] error', error);
        return { ok: false, error: 'Checkout could not be started.' };
    }
}

/** Sends the visitor to signup and records which CTA sent them. */
export function goToSignup(location) {
    captureEvent('landing_cta_click', { location });
    window.location.href = '/auth';
}

export default createCheckout;
