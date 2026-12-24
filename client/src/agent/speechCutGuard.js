function validIntervals(segments) {
    return (Array.isArray(segments) ? segments : []).map(segment => {
        const start = Number(segment?.start);
        const end = Number.isFinite(Number(segment?.end))
            ? Number(segment.end)
            : start + Number(segment?.duration || 0);
        return { start, end };
    }).filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start)
        .sort((a, b) => a.start - b.start);
}

/** Fail closed when a proposed cut drops transcript words outside named spans. */
export function validateSpeechCutSafety({
    activeSegments,
    words,
    plannedRemovedSegments = [],
    requireWords = false,
    toleranceSec = 0.04,
    maxExamples = 3,
} = {}) {
    if (!Array.isArray(words) || words.length === 0) {
        if (requireWords) {
            return { valid: false, checkedWords: 0, unplannedWords: [],
                reason: 'Speech could not be verified because no transcript is available. Generate captions first; the timeline was left unchanged.' };
        }
        return { valid: true, checkedWords: 0, unplannedWords: [] };
    }
    const retained = validIntervals(activeSegments);
    if (!retained.length) {
        return { valid: false, checkedWords: words.length, unplannedWords: words.slice(0, maxExamples),
            reason: 'No retained ranges were returned, so the cut was stopped to protect speech.' };
    }
    const planned = validIntervals(plannedRemovedSegments);
    const pad = Math.max(0, Number(toleranceSec) || 0);
    const dropped = [];

    for (const word of words) {
        const start = Number(word?.start);
        const end = Number(word?.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const kept = retained.some(range => range.start <= start + pad && range.end >= end - pad);
        if (kept) continue;
        const explicitlyPlanned = planned.some(range => range.start <= start + pad && range.end >= end - pad);
        if (!explicitlyPlanned) dropped.push(word);
    }

    if (dropped.length) {
        const examples = dropped.slice(0, maxExamples).map(word => String(word.word || word.text || '').trim()).filter(Boolean);
        return {
            valid: false,
            checkedWords: words.length,
            unplannedWordCount: dropped.length,
            unplannedWords: dropped.slice(0, maxExamples),
            reason: `The cut was stopped because it would remove ${dropped.length} transcript word(s) that were not named for removal${examples.length ? ` (for example: ${examples.join(', ')})` : ''}. The timeline was left unchanged.`,
        };
    }
    return { valid: true, checkedWords: words.length, unplannedWords: [] };
}
