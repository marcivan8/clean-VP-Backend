export const DESIGN_QUALITY_TARGET = 82;
export const DESIGN_REPAIR_PASSES = 2;

export function passesDesignReview(review) {
    if (!review || Number(review.score) < DESIGN_QUALITY_TARGET) return false;
    return !(Array.isArray(review.findings) && review.findings.some(item => item?.severity === 'high'));
}

export function shouldRepairDesign(review) {
    return Boolean(review) && !passesDesignReview(review);
}

export function shouldKeepDesignCandidate(currentReview, candidateReview) {
    if (!candidateReview) return false;
    const currentScore = Number(currentReview?.score) || 0;
    const candidateScore = Number(candidateReview.score) || 0;
    if (candidateScore !== currentScore) return candidateScore > currentScore;
    const countHigh = review => (Array.isArray(review?.findings) ? review.findings : []).filter(item => item?.severity === 'high').length;
    if (countHigh(candidateReview) !== countHigh(currentReview)) return countHigh(candidateReview) < countHigh(currentReview);
    return (candidateReview.findings?.length || 0) < (currentReview?.findings?.length || 0);
}

export function buildDesignRepairPrompt({ visualKind, review, previousScore, brandKit }) {
    const findings = (Array.isArray(review?.findings) ? review.findings : []).slice(0, 5).map(item => ({
        severity: item.severity,
        area: item.area,
        issue: item.issue,
        fix: item.fix,
    }));
    return [
        `Refine this existing ${visualKind || 'graphic'} so it passes the visual quality review. This is repair pass after score ${Number(previousScore) || 0}/100; the target is at least ${DESIGN_QUALITY_TARGET}/100 with no high-severity visible issue.`,
        'Preserve the user’s requested content, names, exact title, source image, identity, and brand kit. Change only what is needed to fix visible defects. Keep the strongest existing composition decisions.',
        'For a thumbnail, optimize the complete composition for a 320x180 YouTube browse preview: one obvious focal subject, short readable headline, strong text/background separation, safe margins, clear face visibility, and no competing decoration. Do not invent claims or replace the source image.',
        brandKit ? `Brand constraints to preserve: ${JSON.stringify(brandKit).slice(0, 500)}` : 'No brand kit was supplied.',
        `Visual findings to fix: ${JSON.stringify(findings)}`,
        `Reviewer summary: ${String(review?.summary || '').slice(0, 300)}`,
    ].join('\n');
}

export function getDesignQualityStatus(review, reviewFailed = false) {
    if (reviewFailed || !review) return 'unreviewed';
    return passesDesignReview(review) ? 'reviewed' : 'needs-review';
}
