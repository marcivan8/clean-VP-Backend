import React, { useMemo } from 'react';
import { Check, Circle, Loader2, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import useEditStepsStore from '../../store/useEditStepsStore.js';
import useJobStore from '../../store/useJobStore.js';
import RokaWorkingIndicator from './RokaWorkingIndicator.jsx';
import { userFacingAssistantText } from './assistantLogDetails.js';

/** A compact, factual live journal for the work ROKA is doing on the timeline. */
export default function RokaWorkJournal({ logs = [], active = false, onCancel, compact = false }) {
    const { t } = useTranslation('editor');
    const { steps, startedAt } = useEditStepsStore(useShallow(state => ({
        steps: state.steps,
        startedAt: state.startedAt,
    })));
    const activeJob = useJobStore(state => state.activeJobId ? state.jobs[state.activeJobId] : null);
    const [clockNow, setClockNow] = React.useState(Date.now());
    React.useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => setClockNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [active]);

    const latestUserLog = useMemo(() => [...logs].reverse().find(log =>
        log.type === 'info' && (log.id?.startsWith('user-') || log.message?.startsWith('You:'))
    ), [logs]);
    const runStartedAt = Number(latestUserLog?._at) || 0;
    const currentRunSteps = startedAt && startedAt >= runStartedAt ? steps : [];
    const currentRunPhases = logs.filter(log => log.type === 'step' && (!runStartedAt || Number(log._at) >= runStartedAt));
    const runningStep = currentRunSteps.find(step => step.state === 'running');
    const failedStep = [...currentRunSteps].reverse().find(step => step.state === 'failed');
    const completedSteps = currentRunSteps.filter(step => step.state === 'done').slice(-2);
    const latestPhase = currentRunPhases[currentRunPhases.length - 1];
    const completedPhases = currentRunPhases.slice(0, -1).slice(-2);
    const describePhase = (message = '') => {
        if (/^Planning edits/i.test(message)) return t('assistant.journalPlanning');
        if (/^Auto mode/i.test(message)) return t('assistant.journalAuto');
        if (/^Waiting for your approval/i.test(message)) return t('assistant.journalApproval');
        if (/^Approved/i.test(message)) return t('assistant.journalExecuting');
        if (/^Plan ready/i.test(message)) {
            const count = Number(message.match(/\d+/)?.[0]) || 0;
            return t('assistant.journalPlanReady', { count });
        }
        const operations = message.match(/^Executing (\d+) operation/i);
        if (operations) return t('assistant.journalExecutingCount', { count: Number(operations[1]) });
        if (/^Verifying edits/i.test(message)) return t('assistant.journalVerifying');
        return message;
    };
    const currentTitle = runningStep?.label
        || (failedStep && !runningStep ? failedStep.label : null)
        || (latestPhase && describePhase(latestPhase.message))
        || t('assistant.journalStarting');
    const progress = Number(activeJob?.progress) || 0;
    const elapsedMs = Math.max(0, clockNow - (Number(activeJob?.createdAt) || startedAt || clockNow));
    const remainingMs = progress >= 5 && progress < 100 && elapsedMs >= 5000
        ? Math.max(0, Math.round(elapsedMs * (100 - progress) / progress))
        : null;
    const remainingText = remainingMs == null ? null : remainingMs < 60_000
        ? t('assistant.journalUnderMinute', 'less than a minute left')
        : t('assistant.journalMinutesLeft', { count: Math.max(1, Math.ceil(remainingMs / 60_000)), defaultValue: '{{count}} min left' });

    if (!active) return null;

    return (
        <section
            className={`roka-work-journal ${compact ? 'roka-work-journal--compact' : ''}`}
            role="status"
            aria-live="polite"
            aria-atomic="false"
        >
            <div className="roka-work-journal__top">
                <RokaWorkingIndicator />
                <span className="roka-work-journal__eyebrow">{t('assistant.journalLabel')}</span>
                {onCancel && (
                    <button type="button" className="roka-work-journal__cancel" onClick={onCancel}>
                        {t('assistant.cancel')}
                    </button>
                )}
            </div>

            <div className={`roka-work-journal__current${failedStep && !runningStep ? ' is-failed' : ''}`}>
                {failedStep && !runningStep
                    ? <TriangleAlert size={17} aria-hidden="true" />
                    : runningStep
                        ? <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                        : <Circle size={17} aria-hidden="true" />}
                <span>{userFacingAssistantText(currentTitle)}{remainingText ? ` · ${remainingText}` : ''}</span>
            </div>

            {(completedPhases.length > 0 || completedSteps.length > 0) && (
                <ul className="roka-work-journal__done">
                    {completedPhases.map(phase => (
                        <li key={phase.id}>
                            <Check size={13} aria-hidden="true" />
                            <span>{describePhase(phase.message)}</span>
                        </li>
                    ))}
                    {completedSteps.map(step => (
                        <li key={`${step.index}-${step.label}`}>
                            <Check size={13} aria-hidden="true" />
                            <span>{userFacingAssistantText(step.label)}</span>
                            {step.message && <span className="roka-work-journal__result">{userFacingAssistantText(step.message)}</span>}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
