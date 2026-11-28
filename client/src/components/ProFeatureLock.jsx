/**
 * client/src/components/ProFeatureLock.jsx — what a plan below the required one
 * sees instead of a paid feature (R104). The server refuses the same requests
 * (middleware/usageGate.js requirePlan); this screen only explains why and
 * offers the upgrade, it is not the gate.
 */
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Lock, Sparkles } from 'lucide-react';
import { startCheckout } from '../lib/checkout.js';
import { planPrice, PLAN_LABELS } from '../lib/planLimits.js';
import UpgradeFeatureDetails from './UpgradeFeatureDetails.jsx';

export default function ProFeatureLock({ feature, required = 'pro', variant = 'page' }) {
    const { t, i18n } = useTranslation('common');
    const navigate = useNavigate();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const planName = PLAN_LABELS[required];
    const price = planPrice(required, i18n.language);

    const upgrade = async () => {
        setBusy(true);
        setFailed(false);
        try {
            const ok = await startCheckout(required);
            if (!ok) setFailed(true);
        } catch (error) {
            console.error('[ProFeatureLock] checkout failed:', error);
            setFailed(true);
        } finally {
            setBusy(false);
        }
    };

    const title = t(`planLock.${feature}.title`);
    const body = t(`planLock.${feature}.body`);
    const cta = t('planLock.cta', { plan: planName, price });

    if (variant === 'compact') {
        return (
            <section
                aria-labelledby={`plan-lock-${feature}-title`}
                style={{
                    width: '100%',
                    maxHeight: 'min(40dvh, 340px)',
                    overflowY: 'auto',
                    boxSizing: 'border-box',
                    padding: '12px 14px',
                    borderRadius: 14,
                    border: '1px solid var(--line)',
                    background: 'linear-gradient(135deg, rgba(0,229,255,0.055), rgba(138,43,226,0.07)), var(--glass, rgba(255,255,255,0.035))',
                    boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.06)',
                    color: 'var(--fg)',
                    textAlign: 'left',
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Lock size={15} color="var(--accent)" aria-hidden="true" />
                    <h3 id={`plan-lock-${feature}-title`} style={{ margin: 0, fontSize: 14, lineHeight: 1.35, fontWeight: 700 }}>
                        {title}
                    </h3>
                </div>
                <p style={{
                    margin: '6px 0 8px',
                    color: 'var(--fg-2)',
                    fontSize: 12.5,
                    lineHeight: 1.45,
                    display: '-webkit-box',
                    WebkitBoxOrient: 'vertical',
                    WebkitLineClamp: 2,
                    overflow: 'hidden',
                }}>
                    {body}
                </p>
                <details style={{ marginBottom: 10, color: 'var(--fg-2)' }}>
                    <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--fg-3)', userSelect: 'none' }}>
                        {t('planLock.details')}
                    </summary>
                    <div style={{ maxHeight: 150, overflowY: 'auto', padding: '10px 2px 2px' }}>
                        <UpgradeFeatureDetails feature={feature} plan={required} compact showBody={false} />
                    </div>
                </details>
                <button
                    type="button"
                    onClick={upgrade}
                    disabled={busy}
                    className="vl-action-primary"
                    style={{
                        width: '100%',
                        minHeight: 42,
                        padding: '0 14px',
                        borderRadius: 999,
                        background: 'var(--ds-action-primary-bg)',
                        color: 'var(--ds-action-primary-fg)',
                        fontSize: 13,
                        fontWeight: 700,
                        boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.95)',
                    }}
                >
                    <Sparkles size={14} aria-hidden="true" /> {busy ? t('planLock.working') : cta}
                </button>
                {failed && <p role="alert" style={{ margin: '7px 0 0', color: 'var(--warning, #f5a524)', fontSize: 12 }}>{t('planLock.failed')}</p>}
            </section>
        );
    }

    if (variant === 'inline') {
        return (
            <div className="mt-2 p-2.5 rounded-lg border border-primary/30 bg-primary/10 text-[11px]">
                <div className="flex items-center gap-1.5 font-semibold text-foreground mb-1">
                    <Lock className="w-3 h-3 text-primary" /> {title}
                </div>
                <p className="text-muted-foreground mb-2 leading-relaxed">{body}</p>
                <div className="mb-2"><UpgradeFeatureDetails feature={feature} plan={required} compact showBody={false} /></div>
                <button type="button" onClick={upgrade} disabled={busy}
                    className="vl-action-primary"
                    style={{ minHeight: 36, padding: '0 12px', fontSize: 12 }}>
                    <Sparkles className="w-3 h-3" /> {cta}
                </button>
                {failed && <p role="alert" className="mt-1.5 text-amber-400">{t('planLock.failed')}</p>}
            </div>
        );
    }

    return (
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: 'var(--bg)', color: 'var(--fg)', fontFamily: 'var(--f-sans)' }}>
            <div style={{ maxWidth: 460, width: '100%', textAlign: 'center', padding: '32px 24px', borderRadius: 16, background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.09)' }}>
                <div style={{ width: 44, height: 44, margin: '0 auto 16px', borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'color-mix(in oklch, var(--accent) 14%, transparent)', border: '0.5px solid color-mix(in oklch, var(--accent) 28%, transparent)' }}>
                    <Lock size={20} color="var(--accent)" />
                </div>
                <h1 style={{ fontSize: 22, margin: '0 0 8px' }}>{title}</h1>
                <p style={{ color: 'var(--fg-2)', fontSize: 14.5, lineHeight: 1.55, margin: '0 0 18px' }}>{body}</p>
                <div style={{ margin: '0 0 22px' }}><UpgradeFeatureDetails feature={feature} plan={required} showBody={false} /></div>
                <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
                    <button type="button" onClick={upgrade} disabled={busy} className="vl-action-primary" style={{ fontSize: 14 }}>
                        {cta}
                    </button>
                    <button type="button" onClick={() => navigate('/dashboard')} className="vl-action-secondary" style={{ fontSize: 14 }}>
                        {t('planLock.back')}
                    </button>
                </div>
                {failed && <p role="alert" style={{ color: 'var(--warning, #f5a524)', fontSize: 13, marginTop: 14 }}>{t('planLock.failed')}</p>}
            </div>
        </div>
    );
}
