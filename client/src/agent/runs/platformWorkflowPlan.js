/**
 * Build a conservative cross-platform plan from an explicit multi-area brief.
 * This is intentionally a router, not a creative planner: every step keeps
 * the user's own clause and is later executed by the owning platform surface.
 */
const fold = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const SPLITTER = /[,;\n]+|\b(?:and then|then|after that|after\s+(?:the\s+)?(?:edit|editing|export|render|video)|next|finally|also)\b|\band\s+(?=(?:please\s+)?(?:edit|clean|remove|cut|trim|add|create|make|design|generate|animate|build|take|capture|snapshot|schedule|publish|post|turn|convert|reframe|translate|caption|export)\b)/i;

function classifyClause(clause) {
    const text = fold(clause);
    if (/\b(schedule|scheduled|publish|publishing|post it|post this|planner|program(?:me|mer)|planif(?:y|ie|ier)|publie)\b/.test(text)) return 'planner';
    if (/\b(design studio|design asset|design assets|thumbnail|snapshot|poster|cover art|social graphic|social post graphic|marketing graphic|ad creative|miniature|affiche|visuel)\b/.test(text)) return 'design_studio';
    if (/\b(export|render|download the (?:final )?video|final export)\b/.test(text)) return 'export';
    if (/\b(motion graphics?|animations?|animate|animated|vector composition|title sequence|motion design)\b/.test(text)) return 'motion';
    if (/\b(edit|editing|clean|cleanup|silence|filler|captions?|subtitles?|translate|multicam|speaker|zoom|crop|trim|cut|reframe|video|interview|footage|export|short|reel|clip|transitions?|sound effects?)\b/.test(text)) return 'editing';
    return null;
}

function directPrompt(clause, domain) {
    let prompt = String(clause || '').trim().replace(/^(?:and|then|after that|next|finally|also|please)\s+/i, '').replace(/[.!?]+$/, '').trim();
    if (!prompt) return '';
    if (domain === 'design_studio' && !/\b(create|make|design|generate|build|snapshot|take|capture)\b/i.test(prompt)) {
        prompt = `Create a Design Studio asset: ${prompt}`;
    }
    if (domain === 'planner' && !/\b(schedule|publish|post|planner|program|planif)\b/i.test(prompt)) {
        prompt = `Schedule the finished video: ${prompt}`;
    }
    return prompt.slice(0, 500);
}

/**
 * Return an ordered multi-surface workflow, or null when the brief belongs to
 * one surface and should continue through its existing command flow. Clause
 * order is preserved so generated assets can precede the edit that consumes them.
 */
export function planPlatformWorkflow(request) {
    const original = String(request || '').trim();
    if (!original || original.length > 1200) return null;
    const clauses = original.split(SPLITTER).map(item => item.trim()).filter(Boolean);
    const grouped = [];
    for (const clause of clauses) {
        const domain = classifyClause(clause);
        if (!domain) continue;
        const prompt = directPrompt(clause, domain);
        if (!prompt) continue;
        // Keep adjacent clauses together, but preserve separated appearances
        // as separate steps. "Create the graphic, edit the video with it" must
        // reach Design Studio before the editor step that consumes it.
        const existing = grouped[grouped.length - 1];
        if (existing?.domain === domain) existing.prompt = `${existing.prompt}. ${prompt}`.slice(0, 900);
        else grouped.push({ domain, prompt });
    }

    // When the user explicitly says the generated design assets will be used
    // in the edit, create them before the editor step even if the request
    // mentioned the edit first. This gives the downstream step a real,
    // persisted timeline scene to work with instead of a future intention.
    const designIndex = grouped.findIndex(item => item.domain === 'design_studio'
        && /\b(?:use|used|using|place|put|include|incorporate|add)\b.{0,80}\b(?:edit|video|timeline|motion)\b|\b(?:edit|video|timeline|motion)\b.{0,80}\b(?:use|used|using|place|put|include|incorporate|add)\b/i.test(item.prompt));
    const firstEditIndex = grouped.findIndex(item => ['editing', 'motion'].includes(item.domain));
    if (designIndex >= 0 && firstEditIndex >= 0 && designIndex > firstEditIndex) {
        const [designStep] = grouped.splice(designIndex, 1);
        grouped.splice(firstEditIndex, 0, designStep);
    }

    // Planner schedules a rendered export, not an unsaved timeline. When a
    // single request edits and then schedules, make rendering an explicit
    // approval checkpoint between those two surfaces.
    if (grouped.some(item => item.domain === 'planner')
        && grouped.some(item => ['editing', 'motion'].includes(item.domain))
        && !grouped.some(item => item.domain === 'export')) {
        const plannerIndex = grouped.findIndex(item => item.domain === 'planner');
        grouped.splice(plannerIndex, 0, { domain: 'export', prompt: 'Export the completed video as a high-quality MP4 for the requested Planner post.' });
    }

    const domains = [...new Set(grouped.map(item => item.domain))];
    if (domains.length < 2) return null;
    const steps = grouped.map((item, index) => ({
        id: `platform_${index + 1}`,
        domain: item.domain,
        action: item.domain,
        label: ({ editing: 'Edit the video', motion: 'Add motion graphics', export: 'Export the video', design_studio: 'Create the Design Studio asset', planner: 'Prepare scheduling in Planner' })[item.domain],
        prompt: item.prompt,
        status: 'queued',
    }));
    return {
        id: `platform_workflow_${Date.now().toString(36)}`,
        summary: steps.map(step => step.label).join(' → '),
        domains: [...new Set(steps.map(step => step.domain))],
        steps,
    };
}

export default { planPlatformWorkflow };
