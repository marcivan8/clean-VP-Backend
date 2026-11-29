'use strict';

const { getPlatform } = require('./PlatformKnowledge');

const RUBRIC = Object.freeze([
    { id: 'hook', label: 'Hook timing' },
    { id: 'pacing', label: 'Speech pacing' },
    { id: 'captions', label: 'Caption readability' },
    { id: 'audio', label: 'Audio clarity' },
    { id: 'cut_rhythm', label: 'Cut rhythm' },
]);

const finite = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const wordsOf = (item) => String(item?.word ?? item?.text ?? item?.content ?? '').trim();

function measured(score, evidence, finding = null) {
    return { status: 'measured', score, evidence, ...(finding ? { finding } : {}) };
}

function unavailable(reason) {
    return { status: 'unmeasured', score: null, evidence: reason };
}

/**
 * Score only signals the editor has actually measured. This is a production
 * QA aid, not a claim about audience performance; retention data and visual
 * review remain separate evidence lanes.
 */
function assessVideoQuality({ captions = [], cut = [], platform = null, audioQuality = null } = {}) {
    const spec = getPlatform(platform);
    const words = (Array.isArray(captions) ? captions : [])
        .filter(item => wordsOf(item) && finite(item?.start) && finite(item?.end) && Number(item.end) > Number(item.start))
        .map(item => ({ text: wordsOf(item), start: Number(item.start), end: Number(item.end) }))
        .sort((a, b) => a.start - b.start);
    const clips = (Array.isArray(cut) ? cut : [])
        .filter(item => finite(item?.duration) && Number(item.duration) > 0)
        .map(item => Number(item.duration))
        .sort((a, b) => a - b);

    const hookLimit = Number(spec?.hookDuration?.max) || 3;
    let hook = unavailable('No timestamped transcript is available to assess the opening.');
    if (words.length) {
        const first = words[0];
        const delay = Math.max(0, first.start);
        hook = measured(delay <= hookLimit ? 100 : 35,
            `First detected speech begins at ${delay.toFixed(1)}s; the ${spec?.name || platform || 'selected platform'} hook window is ${hookLimit}s.`,
            delay > hookLimit ? 'Speech starts after the platform hook window.' : null);
    }

    // Approximate conversational pace from timed transcript words. This is
    // explicitly a speech proxy: it does not infer dead air from transcript
    // gaps or confuse a deliberate pause with a mistake.
    let pacing = unavailable('Timed transcript words are not available.');
    if (words.length >= 8) {
        const span = words[words.length - 1].end - words[0].start;
        const longPauses = words.slice(1).reduce((sum, word, index) =>
            sum + Math.max(0, word.start - words[index].end - 0.6), 0);
        const elapsed = Math.max(1, span - longPauses);
        const wpm = words.length / elapsed * 60;
        const low = 85, high = 220;
        const score = wpm >= low && wpm <= high ? 100 : wpm < low ? Math.max(25, 100 - (low - wpm) * 0.7) : Math.max(25, 100 - (wpm - high) * 0.6);
        pacing = measured(Math.round(score), `Estimated speech rate ${Math.round(wpm)} words/min (transcript timing proxy).`,
            score < 70 ? 'Speech pace is far from the broad conversational range; review the actual delivery before changing it.' : null);
    }

    // Estimate caption line length and reading speed by grouping actual timed
    // words with the same pause/word-count boundaries used by captioning.
    let captionsCheck = unavailable('Timed transcript words are not available for caption timing checks.');
    if (words.length) {
        const lines = [];
        let line = [];
        for (const word of words) {
            const pause = line.length ? word.start - line[line.length - 1].end : 0;
            if (line.length && (pause > 0.4 || line.length >= 6)) {
                lines.push(line);
                line = [];
            }
            line.push(word);
        }
        if (line.length) lines.push(line);
        const measures = lines.map(group => {
            const text = group.map(w => w.text).join(' ');
            const duration = Math.max(0.1, group[group.length - 1].end - group[0].start);
            return { chars: text.length, charsPerSecond: text.length / duration };
        });
        const maxChars = Math.max(...measures.map(m => m.chars));
        const maxCps = Math.max(...measures.map(m => m.charsPerSecond));
        const score = Math.max(20, Math.min(100,
            100 - Math.max(0, maxChars - 42) * 1.5 - Math.max(0, maxCps - 17) * 2));
        captionsCheck = measured(Math.round(score), `Estimated caption groups: longest ${maxChars} characters; peak ${maxCps.toFixed(1)} characters/s. Timing/text proxy only; rendered size, contrast and safe-area placement are not visible here.`,
            score < 75 ? 'Some caption groups may be too long or too fast to read; verify the rendered captions.' : null);
    }

    let cutRhythm = unavailable('A clip sequence is not available.');
    if (clips.length === 1) {
        cutRhythm = unavailable('One continuous shot has no cut rhythm to score.');
    } else if (clips.length > 1) {
        const average = clips.reduce((sum, value) => sum + value, 0) / clips.length;
        const cutsPerMinute = clips.length / (clips.reduce((sum, value) => sum + value, 0) / 60 || 1);
        const target = spec?.cutRate;
        const inRange = !target || (cutsPerMinute >= target.min && cutsPerMinute <= target.max);
        const score = inRange ? 100 : cutsPerMinute < target.min
            ? Math.max(25, 100 - (target.min - cutsPerMinute) * 5)
            : Math.max(25, 100 - (cutsPerMinute - target.max) * 3);
        cutRhythm = measured(Math.round(score), `${clips.length} video shot(s), average ${average.toFixed(1)}s, ${cutsPerMinute.toFixed(1)} cuts/min${target ? `; platform reference ${target.min}–${target.max}` : ''}.`,
            !inRange ? 'Cut rate is outside the platform reference; review whether it suits the story before changing it.' : null);
    }

    // Loudness is a useful technical check, but is not the same as speech
    // intelligibility. Do not claim clarity without a noise/intelligibility
    // measurement from the audio analyzer.
    const rawLoudness = audioQuality?.integratedLoudness ?? audioQuality?.lufs;
    const loudness = finite(rawLoudness) ? Number(rawLoudness) : null;
    const audio = loudness !== null
        ? measured(100, `Integrated loudness measured at ${loudness.toFixed(1)} LUFS. Speech clarity/noise has not been scored.`)
        : unavailable('No measured output loudness or speech-clarity result was supplied.');

    const criteria = { hook, pacing, captions: captionsCheck, audio, cut_rhythm: cutRhythm };
    const findings = Object.entries(criteria)
        .filter(([, item]) => item.status === 'measured' && item.finding)
        .map(([id, item]) => ({ id, text: item.finding, evidence: item.evidence }));
    return {
        rubric: RUBRIC.map(item => item.id),
        criteria,
        findings,
        unmeasured: Object.entries(criteria).filter(([, item]) => item.status === 'unmeasured').map(([id]) => id),
        scope: 'Measured technical/editorial proxies only; not a substitute for human review or platform retention outcomes.',
    };
}

module.exports = { RUBRIC, assessVideoQuality };
