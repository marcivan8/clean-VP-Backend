import React, { useMemo } from 'react';
import { Check, Circle, Loader2, TriangleAlert, WandSparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import useEditStepsStore from '../../store/useEditStepsStore.js';
import RokaWorkingIndicator from './RokaWorkingIndicator.jsx';

/** A compact, factual live journal for the work ROKA is doing on the timeline. */
export default function RokaWorkJournal({ logs = [], active = false, onCancel, compact = false }) {
    const { t } = useTranslation('editor');
    const { steps, startedAt } = useEditStepsStore(useShallow(state => ({
        steps: state.steps,
        startedAt: state.startedAt,
    })));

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

    if (!active) return null;

    return (
        <section
            className={`roka-work-journal ${compact ? 'roka-work-journal--compact' : ''}`}
            role="status"
            aria-live="polite"
            aria-atomic="false"
        >
            <div className="roka-work-journal__top">
                <span className="roka-work-journal__mark" aria-hidden="true"><WandSparkles size={15} /></span>
                <span className="roka-work-journal__eyebrow">{t('assistant.journalLabel')}</span>
                <RokaWorkingIndicator />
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
                <span>{currentTitle}</span>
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
                            <span>{step.label}</span>
                            {step.message && <span className="roka-work-journal__result">{step.message}</span>}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
