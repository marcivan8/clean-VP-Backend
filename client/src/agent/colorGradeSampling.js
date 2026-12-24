export const MAX_COLOR_GRADE_SAMPLES = 8;

/** Evenly sample a timeline while retaining each clip's source identity. */
export function selectColorGradeSamples(clips, maxSamples = MAX_COLOR_GRADE_SAMPLES) {
    const eligible = (Array.isArray(clips) ? clips : []).filter(item => item?.clip?.type === 'video'
        && Number(item.clip.duration) > 0 && !item.clip.grading?._manuallyAdjusted);
    if (!eligible.length) return [];
    const count = Math.min(eligible.length, Math.max(1, Math.floor(Number(maxSamples) || MAX_COLOR_GRADE_SAMPLES)));
    if (count === eligible.length) return eligible;
    return Array.from({ length: count }, (_, index) => eligible[Math.round(index * (eligible.length - 1) / Math.max(1, count - 1))]);
}
