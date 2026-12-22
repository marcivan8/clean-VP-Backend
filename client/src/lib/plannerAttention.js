const ACTIONABLE_STATUSES = new Set([
    'awaiting_schedule_approval',
]);

const timestamp = run => {
    const value = run?.updatedAt || run?.createdAt || 0;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
};

/** Keep one current attention item per request while retaining its retry count. */
export function groupPlannerAttentionRuns(runs) {
    const grouped = new Map();
    for (const run of Array.isArray(runs) ? runs : []) {
        if (!ACTIONABLE_STATUSES.has(run?.status) || run?.goal?.kind !== 'post_export') continue;
        const title = String(run.goal?.request || run.goal?.label || 'ROKA task').trim();
        const key = [run.projectId || '', run.goal?.kind || '', title.toLocaleLowerCase()].join('|');
        const existing = grouped.get(key);
        if (!existing) {
            grouped.set(key, { ...run, displayTitle: title, duplicateCount: 1, _attentionTimestamp: timestamp(run) });
            continue;
        }
        existing.duplicateCount += 1;
        if (timestamp(run) > existing._attentionTimestamp) {
            grouped.set(key, { ...run, displayTitle: title, duplicateCount: existing.duplicateCount, _attentionTimestamp: timestamp(run) });
        }
    }
    return [...grouped.values()]
        .sort((a, b) => b._attentionTimestamp - a._attentionTimestamp)
        .map(({ _attentionTimestamp, ...run }) => run);
}

/** Replace raw pipeline errors with a short next-step summary; full text stays available in Details. */
export function plannerAttentionSummary(run) {
    if (run?.status === 'awaiting_schedule_approval' && run?.goal?.kind === 'post_export') return 'Review and approve this post before it is scheduled.';
    return '';
}

export default { groupPlannerAttentionRuns, plannerAttentionSummary };
