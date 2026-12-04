import React from 'react';
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * TrialBanner — "N days left in your free trial" (R188).
 * Shown on the dashboard and the mobile home while a new account is inside
 * its 7 day trial. daysLeft comes from lib/trial.js; the server is the gate.
 * Not shown once the trial is over: the plan sheet explains that moment.
 */
export default function TrialBanner({ daysLeft, onSeePlans, compact = false }) {
    const { t } = useTranslation('dashboard');
    if (!daysLeft || daysLeft < 1) return null;
    const text = daysLeft === 1
        ? t('trialBanner.lastDay')
        : t('trialBanner.days', { days: daysLeft });
    return (
        <div
            role="status"
            style={{
                display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                margin: compact ? '0 16px 10px' : '0 0 24px',
                padding: compact ? '10px 12px' : '12px 16px',
                borderRadius: 14,
                border: '1px solid color-mix(in oklch, var(--accent) 35%, transparent)',
                background: 'var(--accent-soft)',
            }}
        >
            <Sparkles size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} aria-hidden="true" />
            <span style={{ flex: 1, minWidth: 0, fontSize: compact ? 13 : 14, fontWeight: 600, color: 'var(--fg)' }}>{text}</span>
            {onSeePlans && (
                <button
                    type="button"
                    onClick={onSeePlans}
                    style={{ minHeight: 32, padding: '0 4px', border: 0, background: 'transparent', color: 'var(--accent)', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
                >
                    {t('trialBanner.seePlans')}
                </button>
            )}
        </div>
    );
}
