/** Shared caption-track classification for editor commands and canvas edits. */
export function isCaptionTrack(track) {
    return /captions?|subtitles?/i.test(String(track?.name || ''))
        || ['caption', 'subtitle'].includes(String(track?.type || '').toLowerCase());
}

export function isCaptionClip(clip, track = null) {
    if (!clip || typeof clip !== 'object') return false;
    if (clip.isCaption === true || clip.caption === true || clip.style === 'subtitle') return true;
    const ids = [clip.id, clip.clipId].map(value => String(value || ''));
    if (ids.some(id => /^(?:short-)?caption[-_:]/i.test(id))) return true;
    // Timed word data is the durable signal used by generated caption clips.
    // Track name alone is not enough: users can keep authored titles alongside
    // captions, and whole-track operations must not alter those titles.
    return Array.isArray(clip.words) && clip.words.length > 0 && isCaptionTrack(track);
}

export function captionEntries(tracks) {
    return (tracks || []).flatMap(track => (track.clips || [])
        .filter(clip => isCaptionClip(clip, track))
        .map(clip => ({ track, clip })));
}
