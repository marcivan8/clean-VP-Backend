/**
 * Split-speaker overlays need a short lead-in to load and seek their video
 * elements before they become visible at the cut.
 */
export const DUO_SPLIT_PRELOAD_LEAD_SECONDS = 0.5;

export function shouldPreloadDuoSplitClip(clip, currentTime, leadSeconds = DUO_SPLIT_PRELOAD_LEAD_SECONDS) {
    const start = Number(clip?.start);
    const now = Number(currentTime);
    const lead = Math.max(0, Number(leadSeconds) || 0);
    return (clip?.duoSplit === 'top' || clip?.duoSplit === 'bottom')
        && Number.isFinite(start)
        && Number.isFinite(now)
        && now < start
        && start - now <= lead;
}

export default { DUO_SPLIT_PRELOAD_LEAD_SECONDS, shouldPreloadDuoSplitClip };
