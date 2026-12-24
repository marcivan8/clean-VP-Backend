/**
 * Plan and place the small, editable introductions used by Interview Auto.
 * Diarization supplies speaker IDs and may estimate conversational roles; it
 * never verifies a real-world name. A card is only planned after a user has
 * explicitly confirmed a speaker name in the project speaker map.
 */

const finite = value => Number.isFinite(Number(value)) ? Number(value) : null;
const isPlaceholderName = value => {
    const name = String(value || '').trim();
    return !name
        || /^\[.*\]$/.test(name)
        || /^speaker[_ -]?\d+$/i.test(name)
        || /^(interviewer|host|presenter|guest|interviewee|unknown)$/i.test(name)
        || /name of (the )?(person|speaker)|speaker'?s name/i.test(name);
};

function roleTitle(info) {
    const explicit = info?.jobTitleConfirmed === true && info?.identitySource === 'user'
        ? String(info?.jobTitle || '').trim()
        : '';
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
        }))
        : (() => {
            return [...captionWords].map(([id, words]) => ({ id, info: {}, words }));
        })();

    const planned = [];
    for (const speaker of speakers) {
        const times = speaker.words.map(word => finite(word?.start)).filter(time => time !== null);
        if (!times.length) continue;
        const firstWord = Math.min(...times);
        // Auto's cards introduce a person while their close-up is on screen.
        // Use the camera tag emitted by virtual_multicam, not the first word
        // in the source timeline (which is often still a two-person wide shot).
        const closeUp = (videoClips || [])
            .filter(clip => clip?.virtualCam
                && clip.virtualCam.speaker === speaker.id
                && !['wide', 'reactionA', 'reactionB'].includes(clip.virtualCam.angle)
                && (finite(clip.duration) || 0) >= 1.25)
            .sort((a, b) => (finite(a.start) || 0) - (finite(b.start) || 0))[0];
        if (!closeUp) continue;
        const start = Math.max(0, finite(closeUp.start) || 0);
        if (start === null || start < 0 || (duration > 0 && start >= duration)) continue;

        const title = roleTitle(speaker.info);
        const metadataName = speaker.info?.nameConfirmed === true && speaker.info?.identitySource === 'user'
            ? String(speaker.info?.confirmedName || speaker.info?.name || '').trim()
            : '';
        if (isPlaceholderName(metadataName)) continue;
        const role = String(speaker.info?.role || '').toLowerCase();
        planned.push({ speakerId: speaker.id, name: metadataName, role: title, start, duration: Math.min(4.5, finite(closeUp.duration) || 0) });
    }
    return planned.sort((a, b) => a.start - b.start);
}

export function placeInterviewPresentationCards(store) {
    const state = store?.getState?.();
    if (!state?.addTemplateClip) return { placed: 0, skipped: 'timeline unavailable' };
    const videoClips = (state.tracks || []).filter(track => track.type === 'video').flatMap(track => track.clips || []);
    // `detect_speakers` and virtual multicam cache source-time turns per asset;
    // they do not necessarily populate the older project-wide speakerMap.
    // Merge those verified turns so the card planner can match speakers to
    // virtual-camera clips after either path has run.
    const speakerMap = Object.fromEntries(Object.entries(state.speakerMap || {}).map(([id, info]) => [id, { ...(info || {}), words: [...(info?.words || [])] }]));
    for (const diarization of Object.values(state.diarizationByAsset || {})) {
        const words = Array.isArray(diarization?.words) ? diarization.words : [];
        const ids = new Set([
            ...(Array.isArray(diarization?.speakers) ? diarization.speakers : []),
            ...words.map(word => word?.speaker).filter(Boolean),
        ]);
        for (const id of ids) {
            const entry = speakerMap[id] || (speakerMap[id] = { words: [] });
            const matching = words.filter(word => word?.speaker === id);
            entry.words = [...(entry.words || []), ...matching];
        }
    }
    const plan = planInterviewPresentationCards({
        speakerMap,
        captions: state.captions || [],
        videoClips,
        duration: Number(state.duration) || 0,
    });
    if (!plan.length) return { placed: 0, skipped: 'speaker turns are available, but no speaker names have been confirmed. Ask the user to confirm each name before adding cards.' };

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
        }, { start: card.start, duration: card.duration, x: 40, y: 82, select: false, skipHistory: true });
        if (result?.success) placed++;
    }
    return { placed, skipped: placed ? null : 'speaker cards already exist' };
}

export default { planInterviewPresentationCards, placeInterviewPresentationCards };
