/**
 * Build compact, project-wide speaker evidence for one stable role pass.
 * WhisperX speaker labels are local to each file; this summarizes each local
 * label without confusing the same SPEAKER_00 string across different files.
 */
export function summarizeInterviewSpeakers(diarization) {
    const words = Array.isArray(diarization?.words) ? diarization.words : [];
    const speakers = Array.isArray(diarization?.speakers) && diarization.speakers.length
        ? diarization.speakers
        : [...new Set(words.map(word => word?.speaker).filter(Boolean))].sort();
    return speakers.map(id => {
        const own = words.filter(word => word?.speaker === id);
        let turns = 0;
        let previous = null;
        for (const word of words) {
            if (!word?.speaker) continue;
            if (word.speaker !== previous) turns += word.speaker === id ? 1 : 0;
            previous = word.speaker;
        }
        // Evenly sample the full clip so a short opening doesn't dominate a
        // long interview answer. Keep payloads bounded for multi-file projects.
        const max = 180;
        const stride = Math.max(1, Math.ceil(own.length / max));
        const sample = own.filter((_, index) => index % stride === 0).slice(0, max)
            .map(word => String(word.word || '').trim()).filter(Boolean).join(' ');
        return {
            id,
            wordCount: own.length,
            turnCount: turns,
            questionCount: own.filter(word => String(word.word || '').trim().endsWith('?')).length,
            sample,
        };
    });
}

/** Returns roles indexed by asset id and then by that file's local speaker id. */
export async function identifyInterviewRolesAcrossAssets(authFetch, diarizationByAsset) {
    const clips = Object.entries(diarizationByAsset || {}).map(([assetId, diar]) => ({
        assetId,
        speakers: summarizeInterviewSpeakers(diar),
    })).filter(clip => clip.speakers.length);
    if (!clips.length) return {};
    const response = await authFetch('/api/interview/identify-speakers-batch', {
        method: 'POST', body: JSON.stringify({ clips }),
    });
    if (!response.ok) throw new Error(`speaker identity pass returned ${response.status}`);
    return (await response.json())?.roles || {};
}

export default { summarizeInterviewSpeakers, identifyInterviewRolesAcrossAssets };
