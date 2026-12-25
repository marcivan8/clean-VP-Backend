import React, { useEffect, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import useTimelineStore from '../../store/useTimelineStore';
import useAIStore from '../../store/useAIStore';
import useAgentRunStore from '../../store/useAgentRunStore';
import useProjectOutcomeRunStore from '../../store/useProjectOutcomeRunStore';
import { STATUS } from '../../agent/runs/runState.js';
import { clearResumableJob, getResumableJob } from '../../agent/longFormJobMemory.js';
import { loadRokaUndoCheckpointAsync } from '../../agent/rokaUndoCheckpoint.js';
import RokaMark from './RokaMark.jsx';

const STATUS_COPY = Object.freeze({
    [STATUS.AWAITING_PLAN]: ['agentRun.presencePlan', 'Plan ready for your review'],
    [STATUS.FINDING]: ['agentRun.finding', 'Finding the strongest passages…'],
    [STATUS.AWAITING_REVIEW]: ['agentRun.presenceReview', 'Your shorts are ready to review'],
    [STATUS.FINISHING]: ['agentRun.finishing', 'Finishing your selected shorts…'],
    [STATUS.PREPARING_POSTS]: ['agentRun.preparingPosts', 'Preparing post copy and times…'],
    [STATUS.AWAITING_SCHEDULE]: ['agentRun.presenceSchedule', 'Schedule ready for your approval'],
    [STATUS.POSTING]: ['agentRun.posting', 'Exporting and scheduling approved posts…'],
    [STATUS.INTERRUPTED]: ['agentRun.interrupted', 'This run paused when the page closed.'],
    [STATUS.BLOCKED]: ['agentRun.blocked', 'This run needs attention:'],
    [STATUS.DONE]: ['agentRun.presenceDone', 'Goal complete'],
    [STATUS.STOPPED]: ['agentRun.stopped', 'This run was stopped.'],
    [STATUS.FAILED]: ['agentRun.failed', 'This run could not finish:'],
});

const OPERATION_LABELS = Object.freeze({
    apply_lut: 'Apply a colour grade',
    recommend_luts: 'Choose a colour grade',
    place_contextual_broll: 'Add relevant B-roll',
    rhythm_zoom: 'Add motion and pacing',
    search_sfx: 'Find sound effects',
    add_sfx: 'Add sound effects',
    auto_captions: 'Add captions',
    virtual_multicam: 'Create virtual camera angles',
});

export default function AgentRunPresence() {
    const { t } = useTranslation('editor');
    const navigate = useNavigate();
    const location = useLocation();
    const projectId = useTimelineStore(state => state.projectId);
    const latestHistorySnapshot = useTimelineStore(state => state.past.at(-1) || null);
    const run = useAgentRunStore(state => state.run);
    const saved = useAgentRunStore(state => state.saved);
    const outcome = useProjectOutcomeRunStore(state => state.run);
    const outcomeSaved = useProjectOutcomeRunStore(state => state.saved);
    const [persistedPartialCheckpoint, setPersistedPartialCheckpoint] = useState(null);

    useEffect(() => {
        if (!projectId) return;
        useAgentRunStore.getState().loadLatest(projectId).catch(error => {
            console.error('[AgentRunPresence] could not load the latest run:', error);
        });
        useProjectOutcomeRunStore.getState().loadLatest(projectId).catch(error => {
            console.error('[AgentRunPresence] could not load the latest project task:', error);
        });
    }, [projectId]);

    useEffect(() => {
        let current = true;
        if (!projectId) { setPersistedPartialCheckpoint(null); return () => { current = false; }; }
        loadRokaUndoCheckpointAsync(projectId).then(checkpoint => {
            if (current) setPersistedPartialCheckpoint(checkpoint);
        });
        return () => { current = false; };
    }, [projectId]);

    const projectTask = outcome?.projectId === projectId ? outcome : null;
    const projectTaskActive = projectTask && !['done', 'stopped', 'failed'].includes(projectTask.status);
    const hasResumableEdit = !!(projectTask && ['blocked', 'interrupted'].includes(projectTask.status)
        && projectTask.stage !== 'clarification' && getResumableJob(projectId));
    const hasPartialEdit = !!(projectTask && ['blocked', 'interrupted'].includes(projectTask.status)
        && projectTask.result?.partialResult === true);
    const canRestorePartialEdit = hasPartialEdit
        && !!persistedPartialCheckpoint
        && latestHistorySnapshot?._rokaDurableCheckpoint === true
        && String(latestHistorySnapshot?._rokaCheckpointProjectId || '') === String(projectId || 'local');
    const activePlatformStep = projectTask?.executionPlan?.steps?.find(step => ['running', 'blocked'].includes(step.status))
        || projectTask?.executionPlan?.steps?.find(step => step.status === 'queued');
    const stageLabels = { understand: 'Understanding your request', plan: 'Planning the work', approval: 'Waiting for your approval', apply: 'Applying project changes', verify: 'Checking the result', complete: 'Task complete', clarification: 'Needs your input', blocked: 'Needs attention', queued: 'Starting' };
    const domainLabels = { editing: 'Editing', media: 'Media', audio: 'Audio', motion: 'Motion', design_studio: 'Design Studio', export: 'Export', planner: 'Planner', publishing: 'Publishing', account: 'Account' };

    const [statusKey, statusDefault] = run ? (STATUS_COPY[run.status] || ['agentRun.presenceWorking', 'Working toward your goal…']) : ['agentRun.presenceWorking', 'Working toward your goal…'];
    const busy = !!run && [STATUS.FINDING, STATUS.FINISHING, STATUS.PREPARING_POSTS, STATUS.POSTING].includes(run.status);
    const request = String(run?.goal?.request || '').trim();
    const openRun = () => {
        if (run?.goal?.kind === 'post_export') { navigate('/planner'); return; }
        const ai = useAIStore.getState();
        if (typeof ai.requestPanel === 'function') ai.requestPanel('shorts');
        else ai.setActiveTab?.('shorts');
    };
    const openSavedTask = async (task, step = null) => {
        const targetProjectId = task?.projectId || (task?.id === projectTask?.id ? projectId : null);
        const opensPlatformSurface = ['design_studio', 'planner'].includes(step?.domain) || task?.goal?.kind === 'post_export';
        if (!targetProjectId && !opensPlatformSurface) {
            navigate('/planner');
            return;
        }

        const isLocalStep = step && ['editing', 'motion', 'export'].includes(step.domain);
        // Opening a task is a navigation action, not approval to replay an
        // interrupted editor mutation. A non-retry-safe blocked step must be
        // reviewed in the editor without resubmitting its command.
        if (isLocalStep && (step.status === 'running' || (step.status === 'blocked' && step.retrySafe !== true))) {
            navigate(`/editor/${targetProjectId}`);
            return;
        }

        if (step && (['design_studio', 'planner'].includes(step.domain)
            || step.status === 'queued'
            || (step.status === 'blocked' && step.retrySafe === true))) {
            try {
                const { navigateToPlatformStep } = await import('../../agent/runs/platformWorkflowRuntime.js');
                if (navigateToPlatformStep(task, step)) return;
            } catch (error) {
                console.error('[AgentRunPresence] could not open the saved task step:', error);
            }
        }
        if (step?.domain === 'planner' || task?.goal?.kind === 'post_export') navigate('/planner');
        else if (step?.domain === 'design_studio' || task?.currentDomain === 'design_studio') {
            navigate(`/design${targetProjectId ? `?rokaProjectId=${encodeURIComponent(targetProjectId)}` : ''}`, { state: location.pathname.startsWith('/editor') ? { backgroundLocation: location } : undefined });
        } else navigate(`/editor/${targetProjectId}`);
    };
    const openProjectTask = () => openSavedTask(projectTask, activePlatformStep);
    const resolvePartialEdit = async (resolution) => {
        if (!projectTask || !hasPartialEdit) return;
        if (resolution === 'resume') {
            try {
                const { workflowController } = await import('../../agent/WorkflowController.js');
                await workflowController.resumeBlockedProjectOutcome();
            } catch (error) {
                console.error('[AgentRunPresence] could not resume partial edit:', error);
            }
            return;
        }
        if (resolution === 'restore') {
            const state = useTimelineStore.getState();
            const latest = state.past?.at(-1);
            const checkpoint = await loadRokaUndoCheckpointAsync(projectId);
            if (!checkpoint || latest?._rokaDurableCheckpoint !== true
                || String(latest?._rokaCheckpointProjectId || '') !== String(projectId || 'local')
            ) return;
            state.undo();
        }
        clearResumableJob(projectId);
        await useProjectOutcomeRunStore.getState().update({
            status: 'done', stage: 'complete', progress: 100, currentActivity: null,
            stopReason: null, retrySafe: false,
            result: {
                ...(projectTask.result || {}),
                partialResult: false,
                resolution,
                message: resolution === 'restore'
                    ? 'The partial ROKA edit was restored to the version from before it started.'
                    : 'Kept the completed ROKA steps. The unfinished steps were cleared.',
            },
        });
    };

    return (
        <>
        {projectTask && <section className="mx-1 mb-2 overflow-hidden rounded-xl" role="status" aria-live="polite" data-testid="project-outcome-run-presence" style={{ padding: 0, position: 'relative', background: 'linear-gradient(145deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018) 58%, rgba(255,255,255,0.035))', border: '1px solid rgba(255,255,255,0.13)' }}>
            <div className="h-px" style={{ background: 'linear-gradient(90deg, rgba(255,255,255,0.32), rgba(255,255,255,0.04) 72%, transparent)' }} />
            <div className="p-3">
                <div className="flex items-center gap-2"><RokaMark size={17} state={projectTaskActive ? (/cut|silence|trim|repetition/i.test(projectTask.currentActivity || '') ? 'cutting' : 'reading') : (['blocked', 'interrupted', 'failed'].includes(projectTask.status) ? 'needs-you' : 'done')} /><span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: 'var(--fg-2)', fontFamily: 'var(--f-mono)' }}>ROKA · PROJECT TASK</span>{!outcomeSaved && <span className="text-[10px] text-amber-300">Not saved</span>}</div>
                <p className="mt-1 line-clamp-2 text-xs" style={{ color: 'var(--fg)' }}>{projectTask.goal?.request}</p>
                <p className="mt-1 text-xs" style={{ color: 'var(--fg-2)' }}>{stageLabels[projectTask.stage] || 'Working toward your goal'}{projectTask.status === 'finding' && projectTask.progress > 0 ? ` · ${projectTask.progress}%` : ''}</p>
                {(projectTask.currentDomain || projectTask.currentActivity) && <p className="mt-1 text-[11px]" style={{ color: 'var(--fg-3, var(--fg-2))' }}>{domainLabels[projectTask.currentDomain] || 'Project'}{projectTask.currentActivity ? ` · ${OPERATION_LABELS[projectTask.currentActivity] || projectTask.currentActivity}` : ''}</p>}
                {projectTask.executionPlan?.domains?.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5" aria-label="ROKA work areas">
                    {projectTask.executionPlan.domains.map(domain => <span key={domain} className="rounded-full border px-2 py-0.5 text-[10px]" style={{ borderColor: 'var(--line-soft)', color: 'var(--fg-2)' }}>{domainLabels[domain] || domain}</span>)}
                </div>}
                {projectTask.executionPlan?.steps?.length > 0 && <ol className="mt-2 space-y-1 border-l pl-2" style={{ borderColor: 'var(--line-soft)' }} aria-label="Planned work">
                    {projectTask.executionPlan.steps.slice(0, projectTaskActive ? 5 : 3).map(step => <li key={step.id} className="truncate text-[11px]" style={{ color: step.status === 'failed' ? 'var(--amber, #fbbf24)' : 'var(--fg-2)' }}>
                        <span className="mr-1" aria-hidden="true">{step.status === 'done' || step.status === 'observed' ? '✓' : ['failed', 'blocked'].includes(step.status) ? '!' : step.status === 'running' ? '◌' : '·'}</span>{step.label || step.action}
                    </li>)}
                </ol>}
                {projectTask.verification && <p className="mt-1 text-[10px]" style={{ color: projectTask.verification.completed ? 'var(--fg-3, var(--fg-2))' : 'var(--amber, #fbbf24)' }}>
                    {projectTask.verification.completed ? 'Outcome checks passed' : 'Outcome needs review'}
                    {projectTask.verification.unconfirmed?.length ? ` · ${projectTask.verification.unconfirmed.length} planned step(s) had no activity confirmation` : ''}
                </p>}
                {(projectTask.activities || []).slice(-3).map(activity => <div key={activity.key} className="mt-1 flex min-w-0 items-baseline gap-2 text-[11px]" style={{ color: activity.state === 'failed' ? 'var(--amber, #fbbf24)' : 'var(--fg-2)' }}><span className="shrink-0" aria-hidden="true">{activity.state === 'done' ? '✓' : activity.state === 'failed' ? '!' : '·'}</span><span className="truncate">{activity.label || OPERATION_LABELS[activity.action] || activity.action}</span>{activity.message && <span className="truncate opacity-75">{activity.message}</span>}</div>)}
                {projectTask.stopReason && <p className="mt-1 text-xs text-amber-300">{projectTask.stopReason}</p>}
                {projectTask.executionPlan?.steps?.length > 0 && activePlatformStep && <button type="button" onClick={openProjectTask} className="vl-action-secondary mt-2 rounded-full px-3 py-1 text-[11px]">{activePlatformStep.status === 'blocked' && activePlatformStep.retrySafe !== true ? 'Review in editor' : 'Open current step'} <ArrowRight className="ml-1 inline h-3 w-3" /></button>}
                {projectTaskActive && <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full transition-all" style={{ width: `${Math.max(4, Math.min(100, projectTask.progress || 4))}%`, background: 'rgba(255,255,255,0.78)' }} /></div>}
                {hasPartialEdit && <div className="mt-2 flex flex-wrap gap-2" aria-label="Resolve partial ROKA edit">
                    <button type="button" data-testid="roka-partial-keep" onClick={() => resolvePartialEdit('keep')} className="vl-action-secondary rounded-full px-3 py-1 text-[11px]">Keep completed steps</button>
                    {hasResumableEdit && <button type="button" data-testid="roka-partial-resume" onClick={() => resolvePartialEdit('resume')} className="vl-action-secondary rounded-full px-3 py-1 text-[11px]">{t('agentRun.continueRemainingSteps', 'Continue remaining steps')}</button>}
                    {canRestorePartialEdit && <button type="button" data-testid="roka-partial-restore" onClick={() => resolvePartialEdit('restore')} className="vl-action-secondary rounded-full px-3 py-1 text-[11px]">Restore previous edit</button>}
                </div>}
                {['blocked', 'interrupted'].includes(projectTask.status) && projectTask.retrySafe && <button type="button" onClick={() => { import('../../agent/WorkflowController.js').then(({ workflowController }) => workflowController.processUserPrompt(projectTask.goal.request, { resumeProjectOutcomeId: projectTask.id })).catch(error => console.error('[AgentRunPresence] retry failed:', error)); }} className="vl-action-secondary mt-2 rounded-full px-3 py-1 text-[11px]">Resume saved request</button>}
                {projectTask.status === 'interrupted' && !hasResumableEdit && <p className="mt-1 text-[11px] text-muted-foreground">Review the timeline first. Then tell ROKA what should happen next.</p>}
                {projectTask.status === 'blocked' && !projectTask.retrySafe && !hasResumableEdit && <p className="mt-1 text-[11px] text-muted-foreground">Check the timeline before continuing so changes are not duplicated.</p>}
            </div>
        </section>}
        {(!run || (run.projectId && run.projectId !== projectId)) ? null : <section
            className="mx-1 mb-2 rounded-xl overflow-hidden"
            role="status"
            aria-live="polite"
            data-testid="agent-run-presence"
            style={{
                padding: 0,
                position: 'relative',
                background: 'linear-gradient(145deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018) 58%, rgba(255,255,255,0.035))',
                border: '1px solid rgba(255,255,255,0.13)',
            }}
        >
            <div className="h-px" style={{ background: 'linear-gradient(90deg, rgba(255,255,255,0.32), rgba(255,255,255,0.04) 72%, transparent)' }} />
            <div className="flex items-start gap-2.5 p-3">
                <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg" style={{ background: 'rgba(255,255,255,0.07)', color: 'var(--fg-2)', border: '1px solid rgba(255,255,255,0.1)' }}>
                    <RokaMark size={19} state={busy ? 'reading' : ([STATUS.BLOCKED, STATUS.INTERRUPTED, STATUS.AWAITING_REVIEW, STATUS.AWAITING_PLAN, STATUS.AWAITING_SCHEDULE].includes(run.status) ? 'needs-you' : run.status === STATUS.DONE ? 'done' : 'listening')} />
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                        <span className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: 'var(--fg-2)', fontFamily: 'var(--f-mono)' }}>
                            {t('agentRun.presenceTitle', 'ROKA goal')}
                        </span>
                        {!saved && <span className="text-[10px] text-amber-300">{t('agentRun.notSaved', 'Not saved')}</span>}
                    </div>
                    {request && <p className="mt-1 line-clamp-2 text-xs" style={{ color: 'var(--fg)', fontFamily: 'var(--f-sans)' }}>{request}</p>}
                    <p className="mt-1 text-xs" style={{ color: 'var(--fg-2)', fontFamily: 'var(--f-sans)' }}>
                        {run.status === STATUS.AWAITING_REVIEW
                            ? t(statusKey, { decided: run.shortIds.filter(id => run.decisions?.[id]).length, total: run.shortIds.length, defaultValue: 'Your shorts are ready to review ({{decided}}/{{total}}).' })
                            : t(statusKey, statusDefault)}
                    </p>
                    {(run.status === STATUS.BLOCKED || run.status === STATUS.INTERRUPTED) && run.stopReason && (
                        <p className="mt-1 text-xs text-amber-300">{run.stopReason}</p>
                    )}
                </div>
                <button
                    type="button"
                    onClick={openRun}
                    className="vl-action-secondary flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px]"
                    aria-label={t('agentRun.presenceOpen', 'Open goal actions')}
                >
                    {t('agentRun.presenceOpenLabel', 'Open')} <ArrowRight className="h-3 w-3" />
                </button>
            </div>
        </section>}
        </>
    );
}
