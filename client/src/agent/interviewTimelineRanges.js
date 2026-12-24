/**
 * Map source-file time ranges through their timeline placements.
 * Diarization is always in the source clip's clock; the editor timeline can
 * reorder, trim, repeat, or speed those placements up.
 */
export function mapSourceRangesToTimeline(sourceRanges, placements, assetId = null) {
    const mapped = [];
    const clips = (Array.isArray(placements) ? placements : [])
        .filter(clip => !assetId || clip?.assetId === assetId)
        .filter(clip => Number(clip?.duration) > 0);

    for (const clip of clips) {
        const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
        const sourceStart = Math.max(0, Number(clip.offset) || 0);
        const sourceEnd = sourceStart + Number(clip.duration) * speed;
        const timelineStart = Number(clip.start) || 0;
        for (const range of (Array.isArray(sourceRanges) ? sourceRanges : [])) {
            const start = Math.max(Number(range?.start) || 0, sourceStart);
            const end = Math.min(Number(range?.end) || 0, sourceEnd);
            if (!(end > start)) continue;
            mapped.push({
                start: timelineStart + (start - sourceStart) / speed,
                end: timelineStart + (end - sourceStart) / speed,
                duration: (end - start) / speed,
                offset: start,
                assetId: clip.assetId || null,
                placementId: clip.id || null,
                trackId: clip._trackId || null,
            });
        }
    }
    return mapped.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function mergeTimelineRanges(ranges, tolerance = 0.02) {
    const sorted = (Array.isArray(ranges) ? ranges : [])
        .map(range => ({ start: Number(range?.start), end: Number(range?.end) }))
        .filter(range => Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start)
        .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const range of sorted) {
        const previous = merged[merged.length - 1];
        if (previous && range.start <= previous.end + tolerance) previous.end = Math.max(previous.end, range.end);
        else merged.push({ ...range });
    }
    return merged;
}

/** Group diarized words into source-clock speaking ranges for each asset. */
export function groupSpeakerRangesByAsset(wordsByAsset, mergeGap = 0.5) {
    const grouped = {};
    for (const [assetId, words] of Object.entries(wordsByAsset || {})) {
        const sorted = (Array.isArray(words) ? words : [])
            .filter(word => Number.isFinite(Number(word?.start)) && Number.isFinite(Number(word?.end)) && Number(word.end) > Number(word.start))
            .slice().sort((a, b) => Number(a.start) - Number(b.start));
        const ranges = [];
        for (const word of sorted) {
            const start = Number(word.start), end = Number(word.end);
            const previous = ranges[ranges.length - 1];
            if (previous && start - previous.end <= mergeGap) previous.end = Math.max(previous.end, end);
            else ranges.push({ start, end });
        }
        if (ranges.length) grouped[assetId] = ranges;
    }
    return grouped;
}
