/** Find a main-track clip that contains an entire candidate timeline range. */
export function findClipForTimelineRange(clips, start, end) {
    const from = Number(start);
    const to = Number(end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
    return (Array.isArray(clips) ? clips : []).find((clip) => {
        const clipStart = Number(clip?.start) || 0;
        const clipEnd = clipStart + (Number(clip?.duration) || 0);
        return from >= clipStart - 0.02 && to <= clipEnd + 0.02;
    }) || null;
}

/** Convert a timeline range into a standalone clip with the right source offset. */
export function buildTimelineHighlightClipPayload(baseClip, start, end, name) {
    if (!baseClip) return null;
    const timelineStart = Number(baseClip.start) || 0;
    const timelineEnd = timelineStart + (Number(baseClip.duration) || 0);
    const from = Math.max(timelineStart, Number(start));
    const to = Math.min(timelineEnd, Number(end));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
    const speed = Number(baseClip.speed) > 0 ? Number(baseClip.speed) : 1;
    const sourceStart = (Number(baseClip.offset) || 0) + (from - timelineStart) * speed;
    return {
        ...baseClip,
        id: `clip_quote_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        start: 0,
        duration: to - from,
        offset: sourceStart,
        name,
    };
}

export function formatTimelineTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    return hours
        ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
        : `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}
