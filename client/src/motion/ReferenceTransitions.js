/**
 * Apply the reference's observed transition vocabulary only at real scene
 * changes. Conversational jump cuts within one take stay clean.
 */
export function planReferenceTransitions(tracks, referenceStyle) {
    const types = [...new Set((Array.isArray(referenceStyle?.transitionTypes) ? referenceStyle.transitionTypes : [])
        .map(value => String(value || '').trim().toLowerCase().replace(/[ _]+/g, '-'))
        .filter(Boolean))];
    if (!Array.isArray(tracks) || types.length === 0) return [];

    const videoTrack = tracks.find(track => track?.type === 'video' && Array.isArray(track.clips) && track.clips.length > 1);
    if (!videoTrack) return [];
    const clips = [...videoTrack.clips].sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
    const overlayClips = tracks.filter(track => track?.type === 'overlay')
        .flatMap(track => Array.isArray(track.clips) ? track.clips : []);
    const pace = referenceStyle.transitionPacing;
    const transitionDuration = pace === 'fast' ? 0.24 : pace === 'slow' ? 0.48 : 0.34;
    const updates = [];

    for (let i = 1; i < clips.length; i += 1) {
        const previous = clips[i - 1];
        const clip = clips[i];
        if (clip.transition) continue;
        const cutTime = Number(clip.start) || 0;
        const previousSpeed = Number(previous.speed) > 0 ? Number(previous.speed) : 1;
        const previousSourceEnd = (Number(previous.offset) || 0) + (Number(previous.duration) || 0) * previousSpeed;
        const hasOverlayChange = overlayClips.some(overlay =>
            Math.abs((Number(overlay.start) || 0) - cutTime) <= 0.3
            || Math.abs((Number(overlay.start) || 0) + (Number(overlay.duration) || 0) - cutTime) <= 0.3);
        const sceneChange = String(previous.assetId || '') !== String(clip.assetId || '')
            || (Number(clip.offset) || 0) < previousSourceEnd - 0.05
            || (Number(clip.offset) || 0) - previousSourceEnd > 10
            || hasOverlayChange;
        if (!sceneChange) continue;

        const type = types[updates.length % types.length];
        updates.push({ trackId: videoTrack.id, clipId: clip.id, transition: { type, duration: transitionDuration } });
    }
    return updates;
}

export default { planReferenceTransitions };
