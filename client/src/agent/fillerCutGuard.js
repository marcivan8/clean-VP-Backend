/** Validate a filler-removal proposal against the exact spans the detector found. */
export function validateFillerCutProposal({ totalDuration, activeSegments, removedSegments, toleranceSec = 0.75 } = {}) {
    const duration = Number(totalDuration);
    if (!Number.isFinite(duration) || duration <= 0) {
        return { valid: false, reason: 'The source duration was unavailable, so filler removal was not applied.' };
    }

    const detected = (Array.isArray(removedSegments) ? removedSegments : []).reduce((sum, segment) => {
        const start = Number(segment?.start);
        const end = Number(segment?.end);
        const explicitDuration = Number(segment?.duration);
        const span = Number.isFinite(start) && Number.isFinite(end) && end > start
            ? end - start
            : explicitDuration;
        return Number.isFinite(span) && span > 0 ? sum + span : sum;
    }, 0);
    if (detected <= 0) {
        return { valid: false, reason: 'The filler detector did not return valid word ranges, so no cuts were applied.' };
    }

    const intervals = (Array.isArray(activeSegments) ? activeSegments : []).map(segment => {
        const start = Math.max(0, Number(segment?.start));
        const end = Number.isFinite(Number(segment?.end))
            ? Number(segment.end)
            : start + Number(segment?.duration || 0);
        return { start, end: Math.min(duration, end) };
    }).filter(segment => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start)
        .sort((a, b) => a.start - b.start);
    if (!intervals.length) return { valid: false, reason: 'No retained footage ranges were returned; filler removal was not applied.' };

    let retained = 0;
    let start = intervals[0].start;
    let end = intervals[0].end;
    for (const interval of intervals.slice(1)) {
        if (interval.start <= end) end = Math.max(end, interval.end);
        else { retained += end - start; start = interval.start; end = interval.end; }
    }
    retained += end - start;

    const proposedRemoved = Math.max(0, duration - retained);
    const allowedRemoved = detected + Math.max(0, Number(toleranceSec) || 0);
    if (proposedRemoved > allowedRemoved) {
        return {
            valid: false,
            detectedRemovedSec: detected,
            proposedRemovedSec: proposedRemoved,
            reason: `Filler removal was stopped because it would remove ${proposedRemoved.toFixed(1)} seconds, but the detected filler words account for only ${detected.toFixed(1)} seconds. The timeline was left unchanged.`,
        };
    }
    return { valid: true, detectedRemovedSec: detected, proposedRemovedSec: proposedRemoved, retainedSec: retained };
}
