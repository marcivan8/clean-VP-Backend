import React, { useState } from 'react';
import { Check, Loader2, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import MobileSheet from './MobileSheet.jsx';
import { startCheckout } from '../lib/checkout.js';
import {
    PLAN_LABELS, planPrice, nextPlan, nextUsageReset, getProjectLimit, aiOpsMeter,
    FREE_TRIAL_AUTO_RUNS, TRIAL_DAYS,
} from '../lib/planLimits.js';
import { featureFromPayload, planForFeature } from '../lib/upgradeFeatures.js';
import UpgradeFeatureDetails from './UpgradeFeatureDetails.jsx';

/**
 * PlanSheet — the mobile plan-limit sheet (mockup "OutOfOps").
 *   reason 'ai_ops'   → out of AI operations (editor, from QUOTA_EXCEEDED)
 *   reason 'projects' → project limit reached (dashboard)
 *   reason 'plans'    → "See plans" from the dashboard usage meter
 *   reason 'auto_trial' → the free Auto edits are used up (mobile flow, R148)
 *   reason 'paid_feature' + feature → a plan-gated feature (R172)
 * When the refusal names a feature (upgradeFeatures.js), the sheet explains
 * THAT feature: what it does, what the plan adds, what still works without
 * it, then the plan's other lines. Otherwise the next plan's first features
 * (same copy as the pricing page). Upgrade (Stripe Checkout) and Not now.
 */
export default function PlanSheet({ open, reason = 'ai_ops', plan = 'free', upgradeTo, feature: featureProp, code, used = null, onClose, onBilling }) {
    const { t, i18n } = useTranslation('common');
    const { t: tl } = useTranslation('landing');
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);

    const feature = reason === 'plans' ? null : featureFromPayload({ feature: featureProp, code, reason });
    const target = feature ? planForFeature(feature, { upgradeTo, currentPlan: plan }) : (upgradeTo || nextPlan(plan));
    const planLabel = PLAN_LABELS[plan] || PLAN_LABELS.free;
    const targetLabel = target ? (PLAN_LABELS[target] || target) : null;
    const resetDate = new Intl.DateTimeFormat(i18n.language || 'en', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(nextUsageReset());
    const meter = aiOpsMeter(used, plan);

    let title;
    let body;
    if (reason === 'projects') {
        title = t('planSheet.projectsTitle');
        body = t('planSheet.projectsBody', { plan: planLabel, count: getProjectLimit(plan) });
    } else if (reason === 'plans') {
        title = t('planSheet.plansTitle');
        body = meter.unlimited
            ? t('planSheet.plansBodyUnlimited', { plan: planLabel })
            : t('planSheet.plansBody', { plan: planLabel, date: resetDate });
    } else if (reason === 'auto_trial' && code === 'TRIAL_ENDED') {
        title = t('planSheet.trialEndedTitle');
        body = t('planSheet.trialEndedBody', { days: TRIAL_DAYS });
    } else if (reason === 'auto_trial') {
        title = t('planSheet.autoTrialTitle');
        body = t('planSheet.autoTrialBody', { total: FREE_TRIAL_AUTO_RUNS });
    } else if (feature && !['aiOps', 'autoTrial', 'projects'].includes(feature)) {
        title = t(`upgradeFeatures.${feature}.title`);
        body = null; // the feature block below carries it
    } else if (reason === 'paid_feature') {
        title = t('planSheet.paidFeatureTitle', 'Upgrade to unlock');
        body = t('planSheet.paidFeatureBody', 'Editing styles and Auto mode are available on Creator and Pro plans.');
    } else {
        title = t('planSheet.aiOpsTitle');
        body = t('planSheet.aiOpsBody', { date: resetDate });
    }

    const features = target ? tl(`pricing.plans.${target}.features`, { returnObjects: true }) : [];
    const featureList = Array.isArray(features) ? features.slice(0, 4) : [];

    const handleUpgrade = async () => {
        if (!target) return;
        setFailed(false);
        setLoading(true);
        const redirected = await startCheckout(target);
        if (!redirected) { setLoading(false); setFailed(true); }
    };

    return (
        <MobileSheet open={open} title={title} onClose={onClose}>
            {body && <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, color: 'var(--fg-2)' }}>{body}</p>}

            {reason === 'plans' && used !== null && !meter.unlimited && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div aria-hidden="true" style={{ height: 6, borderRadius: 3, background: 'var(--line)', overflow: 'hidden' }}>
                        <div style={{ width: `${Math.round(meter.ratio * 100)}%`, height: '100%', background: meter.exhausted ? 'var(--coral)' : 'var(--accent)' }} />
                    </div>
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--fg-2)' }}>{meter.used} / {meter.limit}</span>
                </div>
            )}

            {target && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 14, borderRadius: 16, border: '1px solid color-mix(in oklch, var(--accent) 35%, transparent)', background: 'var(--accent-soft)' }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 16, fontWeight: 700 }}>
                            <Zap size={16} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                            {targetLabel}
                        </span>
                        {planPrice(target, i18n.language) && (
                            <span style={{ fontFamily: 'var(--f-mono)', fontSize: 13, color: 'var(--fg)' }}>
                                {t('planSheet.perMonth', { price: planPrice(target, i18n.language) })}
                            </span>
                        )}
                    </div>
                    {feature ? (
                        <UpgradeFeatureDetails feature={feature} plan={target} compact showBody={body === null} />
                    ) : <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {featureList.map((f) => (
                            <li key={f} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, color: 'var(--fg-2)' }}>
                                <Check size={14} style={{ color: 'var(--mint)', flexShrink: 0 }} aria-hidden="true" />
                                {f}
                            </li>
                        ))}
                    </ul>}
                </div>
            )}

            {failed && (
                <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--coral)' }}>{t('planSheet.checkoutFailed')}</p>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {target ? (
                    <button
                        type="button"
                        onClick={handleUpgrade}
                        disabled={loading}
                        style={{ minHeight: 52, padding: '0 24px', borderRadius: 999, border: 0, background: 'var(--ds-action-primary-bg)', color: 'var(--ds-action-primary-fg)', fontFamily: 'var(--f-sans)', fontSize: 16, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, opacity: loading ? 0.7 : 1, boxShadow: '0 12px 30px -12px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.95)' }}
                    >
                        {loading ? <Loader2 size={18} className="animate-spin" /> : t('planSheet.upgradeTo', { plan: targetLabel })}
                    </button>
                ) : onBilling && (
                    <button
                        type="button"
                        onClick={onBilling}
                        style={{ minHeight: 52, padding: '0 24px', borderRadius: 999, border: 0, background: 'var(--ds-action-primary-bg)', color: 'var(--ds-action-primary-fg)', fontFamily: 'var(--f-sans)', fontSize: 16, fontWeight: 700, boxShadow: '0 12px 30px -12px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.95)' }}
                    >
                        {t('planSheet.manageBilling')}
                    </button>
                )}
                <button
                    type="button"
                    onClick={onClose}
                    style={{ minHeight: 52, padding: '0 24px', borderRadius: 999, border: '1px solid rgba(255,255,255,0.13)', background: 'rgba(255,255,255,0.07)', color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 15, fontWeight: 600 }}
                >
                    {t('planSheet.notNow')}
                </button>
            </div>
        </MobileSheet>
    );
}
