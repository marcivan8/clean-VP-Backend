import { create } from 'zustand';
import { createGoal } from '../agent/runs/goalContract.js';
import { createRunRemote, saveRunRemote, latestRunRemote } from '../agent/runs/runsApi.js';

const nowIso = () => new Date().toISOString();

function mapRow(run) {
    if (!run) return null;
    return { ...run, stage: run.stage || 'queued', progress: Number(run.progress) || 0,
        retrySafe: run.retrySafe === true, result: run.result || null,
        activities: Array.isArray(run.activities) ? run.activities : [] };
}

const useProjectOutcomeRunStore = create((set, get) => ({
    run: null,
    saved: true,
    saveError: null,

    start: async (request, projectId) => {
        try {
            const built = createGoal('project_outcome', { request });
            if (!built.ok || !projectId) {
                const error = built.error || 'Save this project before asking ROKA to own a task.';
                set({ run: null, saved: false, saveError: error });
                return { ok: false, error };
            }
            const createdAt = Date.now();
            const run = { id: null, projectId, goal: built.goal, status: 'awaiting_plan_approval',
                stage: 'understand', progress: 0, retrySafe: false, result: null, stopReason: null,
                currentDomain: null, currentActivity: null, plan: null, executionPlan: null, verification: null,
                approvals: [], activities: [], steps: [{ id: 'understand', status: 'running', startedAt: createdAt }], createdAt };
            set({ run, saved: false, saveError: null });
            const res = await createRunRemote(run);
            if (!res.ok || !res.run?.id) {
                set({ run: null, saved: false, saveError: res.error || 'This task could not be saved for recovery.' });
                return { ok: false, error: res.error || 'This task could not be saved for recovery.' };
            }
            const saved = { ...run, id: res.run.id };
            set({ run: saved, saved: true });
            return { ok: true, run: saved };
        } catch (error) {
            console.error('[ProjectOutcomeRun] start failed:', error);
            set({ saveError: error.message || 'This task could not be saved.' });
            return { ok: false, error: error.message };
        }
    },

    update: async (patch) => {
        const current = get().run;
        if (!current) return { ok: false };
        const run = { ...current, ...patch, updatedAt: Date.now() };
        if (Array.isArray(patch.activities)) run.activities = patch.activities.slice(-60);
        if (patch.status === 'finding' && !run.approvals.some(a => a.kind === 'plan')) {
            run.approvals = [...run.approvals, { kind: 'plan', decision: 'approved', source: 'user_request', at: nowIso() }];
        }
        if (patch.status && patch.status !== current.status) {
            run.steps = [...(current.steps || []).map(s => s.status === 'running' ? { ...s, status: 'done', endedAt: Date.now() } : s),
                ...(patch.status === 'finding' ? [{ id: patch.stage || 'apply', status: 'running', startedAt: Date.now() }] : [])];
        }
        set({ run, saved: false, saveError: null });
        if (!run.id) return { ok: false };
        try {
            const res = await saveRunRemote(run);
            if (!res.ok) { set({ saveError: res.error, saved: false }); return res; }
            set({ run: { ...run, ...(res.run || {}) }, saved: true, saveError: null });
            return { ok: true };
        } catch (error) {
            console.error('[ProjectOutcomeRun] update failed:', error);
            set({ saveError: error.message || 'The task update could not be saved.', saved: false });
            return { ok: false, error: error.message };
        }
    },

    recordActivity: async (activity) => {
        const current = get().run;
        if (!current || !activity?.jobId || !Number.isFinite(Number(activity.index))) return { ok: false };
        if (['done', 'stopped', 'failed'].includes(current.status)) return { ok: false };
        const activities = [...(current.activities || [])];
        const key = `${activity.jobId}:${activity.index}`;
        const at = activities.findIndex(item => item.key === key);
        const next = { ...activity, key, updatedAt: Date.now() };
        if (at >= 0) activities[at] = { ...activities[at], ...next };
        else activities.push(next);
        return get().update({ currentDomain: next.domain || current.currentDomain || 'editing', currentActivity: next.label || next.action || null, activities });
    },

    loadLatest: async (projectId) => {
        try {
            if (!projectId) { set({ run: null }); return; }
            const res = await latestRunRemote(projectId, 'project_outcome');
            if (res.ok) {
                let run = mapRow(res.run);
                if (run && ['finding', 'awaiting_plan_approval'].includes(run.status)) {
                    const safeBeforeExecution = run.status === 'awaiting_plan_approval';
                    run = { ...run, status: 'interrupted', retrySafe: safeBeforeExecution,
                        stopReason: safeBeforeExecution ? 'The page closed before any edit was applied. You can safely try this request again.' : 'The page closed while this task was applying changes. Review the project before asking ROKA to continue.' };
                    set({ run, saved: false });
                    await get().update({ status: 'interrupted', stopReason: run.stopReason, retrySafe: safeBeforeExecution });
                } else set({ run, saved: true, saveError: null });
            }
        } catch (error) {
            console.error('[ProjectOutcomeRun] load failed:', error);
        }
    },
}));

export default useProjectOutcomeRunStore;
