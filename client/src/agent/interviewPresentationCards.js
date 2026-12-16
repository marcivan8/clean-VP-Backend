/**
 * Plan and place the small, editable introductions used by Interview Auto.
 * Diarization supplies roles, not real-world names or job titles; the card
 * therefore uses the known role label and keeps both text fields editable.
 */

const finite = value => Number.isFinite(Number(value)) ? Number(value) : null;

function timelineTimeForSourceTime(sourceTime, clips) {
    const matches = (clips || []).filter(clip => {
        const offset = finite(clip.offset) ?? 0;
        const speed = finite(clip.speed) > 0 ? finite(clip.speed) : 1;
        const sourceEnd = offset + (finite(clip.duration) || 0) * speed;
        return sourceTime >= offset - 0.02 && sourceTime <= sourceEnd + 0.02;
    }).map(clip => {
        const offset = finite(clip.offset) ?? 0;
        const speed = finite(clip.speed) > 0 ? finite(clip.speed) : 1;
        return (finite(clip.start) || 0) + Math.max(0, (sourceTime - offset) / speed);
    });
    return matches.length ? Math.min(...matches) : null;
}

function roleTitle(info) {
    const explicit = String(info?.jobTitle || info?.occupation || info?.title || '').trim();
    if (explicit) return explicit;
    const role = String(info?.role || '').toLowerCase();
    if (role.includes('interview') || role.includes('host') || role.includes('presenter')) return 'Host';
    if (role.includes('guest') || role.includes('interviewee')) return 'Interview guest';
    const label = String(info?.label || '').trim();
    if (/^(interviewer|host|presenter)$/i.test(label)) return 'Host';
    if (/^(guest|interviewee)$/i.test(label)) return 'Interview guest';
    return 'Interview participant';
}

export function planInterviewPresentationCards({ speakerMap = {}, captions = [], videoClips = [], duration = 0 } = {}) {
    const captionWords = new Map();
    for (const word of captions || []) {
        const id = word?.speaker || word?.speakerId;
        if (!id) continue;
        captionWords.set(id, [...(captionWords.get(id) || []), word]);
    }
    const entries = Object.entries(speakerMap || {});
    const speakers = entries.length
        ? entries.map(([id, info]) => ({
            id, info: info || {},
            words: (info?.words || []).length ? info.words : (captionWords.get(id) || []),
            sourceTimed: (info?.words || []).length > 0,
        }))
        : (() => {
            return [...captionWords].map(([id, words]) => ({ id, info: {}, words, sourceTimed: false }));
        })();

    const planned = [];
    for (const [index, speaker] of speakers.entries()) {
        const times = speaker.words.map(word => finite(word?.start)).filter(time => time !== null);
        if (!times.length) continue;
        const firstWord = Math.min(...times);
        const start = speaker.sourceTimed
            ? timelineTimeForSourceTime(firstWord, videoClips)
            : firstWord;
        if (start === null || start < 0 || (duration > 0 && start >= duration)) continue;

        const title = roleTitle(speaker.info);
        const metadataName = String(speaker.info?.name || speaker.info?.fullName || '').trim();
        const label = String(speaker.info?.label || '').trim();
        const role = String(speaker.info?.role || '').toLowerCase();
        const fallbackName = role.includes('interview') || role.includes('host') || /^(interviewer|host|presenter)$/i.test(label)
            ? 'Interviewer'
            : role.includes('guest') || role.includes('interviewee') || /^(guest|interviewee)$/i.test(label)
                ? 'Guest'
                : `Speaker ${index + 1}`;
        const name = metadataName || (label && !/^speaker[_ -]?\d+$/i.test(label) && !/^(interviewer|host|presenter|guest|interviewee)$/i.test(label)
            ? label
            : fallbackName);
        planned.push({ speakerId: speaker.id, name, role: title, start: Math.max(0, start), duration: Math.min(4.5, Math.max(0.5, duration > start ? duration - start : 4.5)) });
    }
    return planned.sort((a, b) => a.start - b.start);
}

export function placeInterviewPresentationCards(store) {
    const state = store?.getState?.();
    if (!state?.addTemplateClip) return { placed: 0, skipped: 'timeline unavailable' };
    const videoClips = (state.tracks || []).filter(track => track.type === 'video').flatMap(track => track.clips || []);
    const plan = planInterviewPresentationCards({
        speakerMap: state.speakerMap || {},
        captions: state.captions || [],
        videoClips,
        duration: Number(state.duration) || 0,
    });
    if (!plan.length) return { placed: 0, skipped: 'speaker names/turns are not available yet' };

    const existing = (state.tracks || []).filter(track => track.type === 'overlay')
        .flatMap(track => track.clips || [])
        .filter(clip => clip.template?.kind === 'lower-third-minimal')
        .map(clip => clip.template?.params?.autoInterviewSpeakerId)
        .filter(Boolean);
    let placed = 0;
    for (const card of plan) {
        if (existing.includes(card.speakerId)) continue;
        const result = store.getState().addTemplateClip('lower-third-minimal', {
            name: card.name,
            role: card.role,
            color: '#FFFFFF',
            autoInterviewSpeakerId: card.speakerId,
        }, { start: card.start, duration: card.duration, x: 27, y: 82, select: false, skipHistory: true });
        if (result?.success) placed++;
    }
    return { placed, skipped: placed ? null : 'speaker cards already exist' };
}

export default { planInterviewPresentationCards, placeInterviewPresentationCards };
