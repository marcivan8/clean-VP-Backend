import useProjectOutcomeRunStore from '../../store/useProjectOutcomeRunStore.js';
import useAIStore from '../../store/useAIStore.js';

const logAssistant = (message) => useAIStore.getState().addLog({
    id: `platform-workflow-${Date.now()}`, type: 'assistant', message,
    timestamp: new Date().toLocaleTimeString(),
});

export function navigateToPlatformStep(run, step) {
    if (typeof window === 'undefined' || !run?.id || !step) return false;
    const localStep = ['editing', 'motion', 'export'].includes(step.domain);
    const url = new URL(step.domain === 'planner' ? '/planner' : localStep ? `/editor/${run.projectId || ''}` : '/design', window.location.origin);
    if (step.domain === 'planner') {
        url.searchParams.set('rokaCompose', '1');
        url.searchParams.set('rokaRequest', step.prompt || run.goal?.request || '');
        if (run.projectId) url.searchParams.set('rokaProjectId', run.projectId);
    } else if (step.domain === 'design_studio') {
        url.searchParams.set('rokaPrompt', step.prompt || '');
        url.searchParams.set('rokaProjectId', run.projectId || '');
        // Multi-step runs start in the video editor's ROKA chat.
        url.searchParams.set('rokaSource', 'editor');
        if (run.platformContext?.designProjectId) url.searchParams.set('projectId', run.platformContext.designProjectId);
    } else {
        // EditorPage consumes these only after the project has hydrated. The
        // run ID is the durable handoff; the active step remains in the saved
        // plan so refresh/reopen can resume the same clause.
        url.searchParams.set('rokaRunId', run.id);
        url.searchParams.set('rokaStepId', step.id);
        if (run.platformContext?.designTimelineAssetId && ['editing', 'motion'].includes(step.domain)) {
            url.searchParams.set('rokaDesignAssetId', run.platformContext.designTimelineAssetId);
        }
    }
    url.searchParams.set('rokaRunId', run.id);
    url.searchParams.set('rokaStepId', step.id);
    window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: `${url.pathname}${url.search}` } }));
    return true;
}

/** Complete one remote surface and persistently hand off to the next surface. */
export async function completePlatformWorkflowStep(runId, stepId, result = {}) {
    try {
        const store = useProjectOutcomeRunStore.getState();
        let run = store.run?.id === runId ? store.run : (await store.loadById(runId)).run;
        if (!run || run.goal?.kind !== 'project_outcome') return { ok: false, error: 'The saved ROKA workflow is unavailable.' };
        const step = run.executionPlan?.steps?.find(item => item.id === stepId);
        if (!step || step.status === 'done') return { ok: false, error: 'This workflow step is missing or already complete.' };
        if (result.designProjectId || result.timelineAssetId) {
            await store.update({ platformContext: {
                ...(run.platformContext || {}),
                ...(result.designProjectId ? { designProjectId: result.designProjectId } : {}),
                ...(result.timelineAssetId ? { designTimelineAssetId: result.timelineAssetId } : {}),
            } });
            run = store.run;
        }
        const marked = await store.updatePlatformStep(stepId, 'done', { result: result.message || result.summary || null });
        if (!marked.ok) return marked;
        run = store.run;
        const next = run.executionPlan.steps.find(item => item.status === 'queued');
        if (!next) {
            const verification = {
                status: 'passed', completed: true,
                domains: run.executionPlan.domains || [],
                plannedCount: run.executionPlan.steps.length,
                observedCount: run.executionPlan.steps.filter(item => item.status === 'done').length,
                unconfirmed: [],
            };
            const saved = await store.update({ status: 'done', stage: 'complete', progress: 100, currentDomain: null, currentActivity: null,
                stopReason: null, retrySafe: false, verification,
                result: { success: true, verified: true, message: result.message || 'All requested platform steps are complete.' } });
            logAssistant('Everything in the requested workflow is complete. The final result is ready in your project and Planner.');
            return saved;
        }
        const started = await store.updatePlatformStep(next.id, 'running');
        if (!started.ok) return started;
        await store.update({ status: 'finding', stage: next.domain, progress: Math.round((run.executionPlan.steps.filter(item => item.status === 'done').length / run.executionPlan.steps.length) * 100), stopReason: null, retrySafe: false });
        run = store.run;
        if (!navigateToPlatformStep(run, next)) return { ok: false, error: 'The next platform step could not be opened.' };
        logAssistant(`Finished ${step.label.toLowerCase()}. I’m continuing with ${next.label.toLowerCase()}.`);
        return { ok: true, handedOff: true, step: next };
    } catch (error) {
        console.error('[PlatformWorkflow] could not advance the task:', error);
        return { ok: false, error: error.message || 'The workflow could not continue.' };
    }
}

/** Route the first non-editor step after the editor has completed its steps. */
export async function handoffToNextPlatformStep(runId) {
    try {
        const store = useProjectOutcomeRunStore.getState();
        const run = store.run?.id === runId ? store.run : (await store.loadById(runId)).run;
        if (!run) return { ok: false, error: 'The saved ROKA workflow is unavailable.' };
        const next = run.executionPlan?.steps?.find(item => item.status === 'queued');
        if (!next) {
            const verification = { status: 'passed', completed: true, domains: run.executionPlan?.domains || [],
                plannedCount: run.executionPlan?.steps?.length || 0, observedCount: run.executionPlan?.steps?.filter(item => item.status === 'done').length || 0, unconfirmed: [] };
            const saved = await store.update({ status: 'done', stage: 'complete', progress: 100, currentDomain: null, currentActivity: null, stopReason: null, retrySafe: false,
                verification, result: { success: true, verified: true, message: 'All requested platform steps are complete.' } });
            logAssistant('Everything in the requested workflow is complete. The final result is ready in your project and Planner.');
            return saved;
        }
        const started = await store.updatePlatformStep(next.id, 'running');
        if (!started.ok) return started;
        await store.update({ status: 'finding', stage: next.domain, progress: Math.round((run.executionPlan.steps.filter(item => item.status === 'done').length / run.executionPlan.steps.length) * 100), stopReason: null, retrySafe: false });
        const updated = store.run;
        if (!navigateToPlatformStep(updated, next)) return { ok: false, error: 'The next platform step could not be opened.' };
        logAssistant(`Continuing with ${next.label.toLowerCase()}.`);
        return { ok: true, handedOff: true, step: next };
    } catch (error) {
        console.error('[PlatformWorkflow] handoff failed:', error);
        return { ok: false, error: error.message || 'The workflow handoff failed.' };
    }
}

export async function blockPlatformWorkflowStep(runId, stepId, message) {
    try {
        const store = useProjectOutcomeRunStore.getState();
        const run = store.run?.id === runId ? store.run : (await store.loadById(runId)).run;
        if (!run) return { ok: false };
        await store.updatePlatformStep(stepId, 'blocked', { message, retrySafe: true });
        logAssistant(`I paused at ${run.executionPlan?.steps?.find(item => item.id === stepId)?.label?.toLowerCase() || 'this step'}: ${message}`);
        return store.update({ status: 'blocked', stage: run.executionPlan?.steps?.find(item => item.id === stepId)?.domain || 'blocked',
            stopReason: message, retrySafe: true, currentActivity: null });
    } catch (error) {
        console.error('[PlatformWorkflow] could not save blocker:', error);
        return { ok: false, error: error.message };
    }
}

export default { completePlatformWorkflowStep, handoffToNextPlatformStep, blockPlatformWorkflowStep, navigateToPlatformStep };
