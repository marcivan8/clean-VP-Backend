import { domainForTool } from '../ToolCapabilityCatalog.js';

const DOMAIN_LABELS = Object.freeze({
    editing: 'Editing', media: 'Media', audio: 'Audio', motion: 'Motion',
    design_studio: 'Design Studio', export: 'Export', planner: 'Planner',
    publishing: 'Publishing', account: 'Account',
});

const cleanText = (value, max = 180) => String(value || '').trim().replace(/\s+/g, ' ').slice(0, max);

/** Convert an editor plan into a compact, domain-aware plan safe to persist. */
export function platformPlanFromEditor(plan) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    const normalized = steps.slice(0, 40).map((step, index) => {
        const action = cleanText(step?.action || step?.tool || step?.command, 80).toLowerCase();
        if (!action) return null;
        return {
            id: cleanText(step?.step_id || step?.id, 80) || `step_${index + 1}`,
            action,
            domain: domainForTool(action),
            label: cleanText(step?.reason || step?.description || step?.label || action),
            status: 'planned',
        };
    }).filter(Boolean);
    const domains = [...new Set(normalized.map(step => step.domain))];
    return {
        id: cleanText(plan?.plan_id || plan?.id, 100) || null,
        summary: cleanText(plan?.summary || plan?.description || plan?.operation, 240) || null,
        steps: normalized,
        domains,
    };
}

/** Merge observed command events into the displayed plan without losing order. */
export function mergePlatformPlanActivity(plan, activity) {
    if (!plan || !activity?.action) return plan || null;
    const action = cleanText(activity.action, 80).toLowerCase();
    const steps = Array.isArray(plan.steps) ? [...plan.steps] : [];
    const index = steps.findIndex(step => step.action === action && step.status !== 'done');
    if (index >= 0) steps[index] = { ...steps[index], status: activity.state || 'running' };
    else steps.push({
        id: `observed_${steps.length + 1}`,
        action,
        domain: activity.domain || domainForTool(action),
        label: cleanText(activity.label || action),
        status: activity.state || 'running',
        observed: true,
    });
    return { ...plan, steps: steps.slice(0, 40), domains: [...new Set(steps.map(step => step.domain).filter(Boolean))] };
}

/** Evidence summary for a finished/blocked task; never claims a missing step ran. */
export function platformGoalEvidence({ plan, activities = [], output = null, auto = false } = {}) {
    const planned = Array.isArray(plan?.steps) ? plan.steps : [];
    const observed = Array.isArray(activities) ? activities : [];
    const successfulActivities = observed.filter(item => !['failed', 'error', 'skipped'].includes(String(item.state || '').toLowerCase()));
    const completedActions = new Set(successfulActivities.map(item => cleanText(item.action, 80).toLowerCase()).filter(Boolean));
    const domains = [...new Set([
        ...(Array.isArray(plan?.domains) ? plan.domains : []),
        ...successfulActivities.map(item => item.domain).filter(Boolean),
    ])];
    const plannedSteps = planned.map(step => ({
        ...step,
        status: completedActions.has(step.action) ? 'observed' : (step.status || 'unconfirmed'),
    }));
    const report = output?.details?.report || output?.report || null;
    return {
        status: output?.success ? 'reported_success' : 'incomplete',
        domains,
        domainLabels: domains.map(domain => DOMAIN_LABELS[domain] || domain),
        plannedCount: planned.length,
        observedCount: successfulActivities.length,
        unconfirmed: plannedSteps.filter(step => step.status === 'unconfirmed' || step.status === 'planned').map(step => step.action),
        autoReport: auto ? (report?.status || null) : null,
        validationPassed: output?.validation?.success === true,
    };
}

export default { platformPlanFromEditor, mergePlatformPlanActivity, platformGoalEvidence };
