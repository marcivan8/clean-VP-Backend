/**
 * NOT MOUNTED TODAY (R191): tested helper, no caller yet. Silence cleanup is
 * guarded by speechCutGuard.js. Reviving this means calling
 * preserveTranscriptWords() on the segments before they are applied.
 */
/** Keep every transcript word fully inside retained intervals after silence cleanup. */
export function preserveTranscriptWords(segments, words, totalDuration, pad = 0.02) {
    const duration = Math.max(0, Number(totalDuration) || 0);
    const normalized = (Array.isArray(segments) ? segments : []).map(segment => {
        const start = Math.max(0, Number(segment?.start));
        const end = Math.min(duration || Infinity, Number.isFinite(Number(segment?.end))
            ? Number(segment.end) : start + Number(segment?.duration || 0));
        return { ...segment, start, end, duration: Math.max(0, end - start) };
    }).filter(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start)
        .sort((a, b) => a.start - b.start);
    if (!normalized.length || !Array.isArray(words) || !words.length) return { segments: normalized, restoredWords: 0 };

    let restoredWords = 0;
    for (const word of words) {
        const start = Math.max(0, Number(word?.start));
        const end = Math.min(duration || Infinity, Number(word?.end));
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const covered = normalized.some(segment => segment.start <= start + pad && segment.end >= end - pad);
        if (covered) continue;
        let closest = 0;
        let distance = Infinity;
        for (let index = 0; index < normalized.length; index += 1) {
            const segment = normalized[index];
            const gap = end < segment.start ? segment.start - end : start > segment.end ? start - segment.end : 0;
            if (gap < distance) { distance = gap; closest = index; }
        }
        const target = normalized[closest];
        target.start = Math.min(target.start, start);
        target.end = Math.max(target.end, end);
        target.duration = target.end - target.start;
        restoredWords += 1;
    }

    const merged = [];
    for (const segment of normalized) {
        const previous = merged[merged.length - 1];
        if (previous && segment.start <= previous.end + pad) {
            previous.end = Math.max(previous.end, segment.end);
            previous.duration = previous.end - previous.start;
        } else merged.push({ ...segment });
    }
    return { segments: merged, restoredWords };
}
