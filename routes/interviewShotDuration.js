const EPS = 1e-4;

/**
 * Remove unintended sub-second multicam cuts. Short speech turns borrow the
 * neighboring camera angle; if isolated by a long pause, omit the angle so the
 * editor's continuous base shot supplies that interval as wide footage.
 */
function enforceMinimumShotDuration(segments, minimumSeconds = 1, maxMergeGap = 1.25) {
    const min = Math.max(0, Number(minimumSeconds) || 0);
    const sorted = (Array.isArray(segments) ? segments : [])
        .filter(segment => Number.isFinite(Number(segment?.start)) && Number.isFinite(Number(segment?.end)) && Number(segment.end) > Number(segment.start))
        .map(segment => ({ ...segment, start: Number(segment.start), end: Number(segment.end) }))
        .sort((a, b) => a.start - b.start);
    const output = [];
    for (let index = 0; index < sorted.length; index += 1) {
        const segment = sorted[index];
        if (segment.end - segment.start + EPS >= min) {
            output.push(segment);
            continue;
        }
        const previous = output[output.length - 1];
        const next = sorted[index + 1];
        if (previous && segment.start - previous.end <= maxMergeGap) {
            previous.end = Math.max(previous.end, segment.end);
        } else if (next && next.start - segment.end <= maxMergeGap) {
            next.start = Math.min(next.start, segment.start);
        }
        // A short isolated speaking turn is intentionally omitted: the base
        // timeline remains visible and the silence stays on its wide shot.
    }
    return output;
}

module.exports = { enforceMinimumShotDuration };
