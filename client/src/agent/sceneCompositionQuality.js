const BODY_SCENE_PREFIX = /^(?:short-storyboard-|short-timed-|short-moment-)/;
const DECORATIVE_KIND = /background|underline|highlight|gradient-wash|particle|\bburst\b/i;

/** Keep only findings whose safe bounded edit did not actually land. */
export function unresolvedVisualFindings(findings = [], applied = []) {
    return (Array.isArray(findings) ? findings : []).slice(0, 5)
        .filter(item => !Array.isArray(applied) || !applied.some(fix =>
            String(fix?.layerId || '') === String(item?.edit?.nodeId || '')
            && String(fix?.code || '') === String(item?.issue || ''),
        ))
        .map(item => ({
            severity: item?.severity,
            beat: item?.beat,
            issue: String(item?.issue || '').slice(0, 180),
            fix: String(item?.fix || '').slice(0, 180),
        }));
}

/** Fail a rendered ROKA sequence only for a clear, high-impact visual failure. */
export function shouldRejectRenderedSceneReview(review = {}) {
    if (review?.status !== 'reviewed') return false;
    const findings = Array.isArray(review.unresolvedFindings)
        ? review.unresolvedFindings
        : (Array.isArray(review.findings) ? review.findings : []);
    const repairedAllFindings = Array.isArray(review.applied) && review.applied.length > 0 && findings.length === 0;
    return (!repairedAllFindings && Number(review.score) < 55) || findings.some(item => item?.severity === 'high');
}

/** Review transcript-led story coverage separately from renderer success. */
export function auditAutoSceneComposition({ generatedLayers = [], duration = 0, visualReview = null, phase = 'rendered' } = {}) {
    const total = Math.max(0, Number(duration) || 0);
    const clips = (Array.isArray(generatedLayers) ? generatedLayers : [])
        .map(item => item?.clip || item)
        .filter(clip => clip?.id);
    const hooks = clips.filter(clip => /^short-hook-/.test(String(clip.id)) && !DECORATIVE_KIND.test(`${clip.name || ''} ${clip.template?.kind || ''}`));
    const outros = clips.filter(clip => /^short-cta-/.test(String(clip.id)) && !DECORATIVE_KIND.test(`${clip.name || ''} ${clip.template?.kind || ''}`));
    const body = clips.filter(clip => BODY_SCENE_PREFIX.test(String(clip.id))
        && !DECORATIVE_KIND.test(`${clip.name || ''} ${clip.template?.kind || ''}`))
        .sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
    const targetBodyScenes = total <= 18 ? 0 : Math.min(7, Math.max(1, Math.ceil((total - 12) / 25)));
    const missingBodyScenes = Math.max(0, targetBodyScenes - body.length);
    const outroStart = outros.length ? Math.min(...outros.map(clip => Number(clip.start) || total)) : total;
    const hookEnd = hooks.length ? Math.max(...hooks.map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0))) : 0;
    const bodyIntervals = body.map(clip => ({
        start: Math.max(hookEnd, Number(clip.start) || 0),
        end: Math.min(outroStart, (Number(clip.start) || 0) + (Number(clip.duration) || 0)),
    })).filter(interval => interval.end > interval.start).sort((a, b) => a.start - b.start);
    let cursor = hookEnd;
    let longestGap = 0;
    for (const interval of bodyIntervals) {
        longestGap = Math.max(longestGap, interval.start - cursor);
        cursor = Math.max(cursor, interval.end);
    }
    longestGap = Math.max(longestGap, Math.max(0, outroStart - cursor));
    const maxGapAllowed = Math.min(34, Math.max(14, total * 0.32));
    const graphicKinds = new Set(body.map(clip => String(clip.template?.kind || clip.name || clip.type || 'graphic').toLowerCase()));
    const repeatedTreatment = body.length >= 3 && graphicKinds.size < 2;
    const visualFindings = Array.isArray(visualReview?.unresolvedFindings)
        ? visualReview.unresolvedFindings
        : (Array.isArray(visualReview?.findings) ? visualReview.findings : []);
    const majorVisualFindings = visualFindings.filter(item => ['high', 'medium'].includes(item?.severity)).length;
    const visualReviewOkay = visualReview?.status === 'reviewed'
        && (Number(visualReview.score) >= 80 || (Array.isArray(visualReview.applied) && visualReview.applied.length > 0 && visualFindings.length === 0))
        && majorVisualFindings === 0;
    const reasons = [];

    if (missingBodyScenes) reasons.push(`Only ${body.length} of ${targetBodyScenes} planned story scenes were saved.`);
    if (total > 18 && longestGap > maxGapAllowed) reasons.push(`The longest stretch without a story graphic is ${Math.round(longestGap)}s.`);
    if (repeatedTreatment) reasons.push('The body scenes repeat one graphic treatment.');
    if (phase !== 'preflight') {
        if (visualReview?.status !== 'reviewed') reasons.push('Rendered visual review did not complete.');
        else if (!visualReviewOkay) reasons.push(`Rendered visual review scored ${Math.round(Number(visualReview.score) || 0)}/100 or found a significant issue.`);
    }

    let score = 100;
    score -= missingBodyScenes * 14;
    if (total > 18 && longestGap > maxGapAllowed) score -= Math.min(24, 10 + Math.round((longestGap - maxGapAllowed) / 4));
    if (repeatedTreatment) score -= 10;
    if (phase !== 'preflight') {
        if (visualReview?.status !== 'reviewed') score -= 18;
        else if (!visualReviewOkay) score -= 14 + Math.min(10, majorVisualFindings * 3);
    }
    score = Math.max(0, Math.min(100, score));
    const passed = reasons.length === 0;

    return {
        status: passed ? (phase === 'preflight' ? 'ready_for_render_review' : 'sampled_ok') : 'needs_review',
        phase: phase === 'preflight' ? 'preflight' : 'rendered',
        score,
        duration: Math.round(total * 100) / 100,
        hookScenes: hooks.length,
        bodyScenes: body.length,
        targetBodyScenes,
        missingBodyScenes,
        longestGraphicFreeStretch: Math.round(longestGap * 100) / 100,
        maxGraphicFreeStretch: Math.round(maxGapAllowed * 100) / 100,
        uniqueBodyTreatments: graphicKinds.size,
        visualReview: visualReview?.status || 'not_reviewed',
        visualReviewScore: visualReview?.status === 'reviewed' ? Math.round(Number(visualReview.score) || 0) : null,
        reasons,
    };
}

export default auditAutoSceneComposition;
