/**
 * useUserPlan.js
 *
 * Reads the current user's subscription plan from the `profiles` table.
 * Returns 'free' for unauthenticated users or when the profile row has no plan set.
 *
 * Requires: profiles table has a `plan` column (migration 002_usage_gates.sql).
 * Requires: RLS policy allowing users to SELECT their own profile row.
 */

import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabaseClient.js';
import { trialInfo } from '../lib/trial.js';

/**
 * @returns {{ plan: 'free'|'creator'|'pro', loading: boolean, trialActive: boolean }}
 */
export function useUserPlan() {
    const [plan,    setPlan]    = useState('free');
    const [loading, setLoading] = useState(true);
    const [trialActive, setTrialActive] = useState(false);
    const [trialEnded, setTrialEnded] = useState(false);

    useEffect(() => {
        let cancelled = false;

        async function fetchPlan() {
            try {
                const { data: { user } } = await supabase.auth.getUser();
                if (!user) { if (!cancelled) setLoading(false); return; }

                const { data, error } = await supabase
                    .from('profiles')
                    .select('plan, created_at')
                    .eq('id', user.id)
                    .single();

                if (!cancelled) {
                    // Use the same profile timestamp as the server usage gate,
                    // so the picker and API agree exactly at the trial boundary.
                    const trial = trialInfo(data?.created_at, data?.plan || 'free');
                    setTrialActive(trial.active);
                    setTrialEnded(trial.ended);
                    if (!error && data?.plan) {
                        setPlan(data.plan);
                    }
                    setLoading(false);
                }
            } catch (e) {
                console.warn('[useUserPlan] Could not fetch plan:', e.message);
                if (!cancelled) setLoading(false);
            }
        }

        fetchPlan();
        return () => { cancelled = true; };
    }, []);

    return { plan, loading, isPro: plan === 'pro', trialActive, trialEnded };
}

/**
 * Direct async lookup of current user plan outside React component lifecycle.
 * @returns {Promise<'free'|'creator'|'pro'>}
 */
export async function getUserPlanDirect() {
    try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return 'free';
        const { data, error } = await supabase
            .from('profiles')
            .select('plan')
            .eq('id', user.id)
            .single();
        if (!error && data?.plan) return data.plan;
        return 'free';
    } catch {
        return 'free';
    }
}

/**
 * Plan and trial for a caller that refuses on them. Null when the account
 * cannot be read, so a failed lookup never locks a paying user out.
 * @returns {Promise<{plan: 'free'|'creator'|'pro', trialActive: boolean}|null>}
 */
export async function getPlanAccessOrNull() {
    try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return null;
        const { data, error } = await supabase.from('profiles').select('plan, created_at').eq('id', user.id).single();
        if (error) return null;
        const plan = data?.plan || 'free';
        return { plan, trialActive: trialInfo(data?.created_at, plan).active };
    } catch {
        return null;
    }
}
