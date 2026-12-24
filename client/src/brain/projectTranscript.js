import { mapTranscriptToTimeline } from '../timeline/transcriptMap.js';

const textOf = (word) => String(word?.word ?? word?.text ?? word?.content ?? '').trim();

function formatTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Build a compact, timecoded transcript distributed across the complete edit.
 * Each 30-second window gets a proportional character budget so long projects
 * retain coverage at the beginning, middle, and end instead of a start-only
 * prefix. If a window is truncated, retain both its opening and closing words.
 */
export function buildTimecodedTranscript(words, { duration = 0, maxChars = 18000, windowSeconds = 30 } = {}) {
    const valid = (Array.isArray(words) ? words : [])
        .map((word) => ({ ...word, text: textOf(word), start: Number(word?.start), end: Number(word?.end) }))
        .filter((word) => word.text && Number.isFinite(word.start) && word.start >= 0)
        .sort((a, b) => a.start - b.start);
    if (!valid.length) return '';

    const totalDuration = Math.max(Number(duration) || 0, valid.at(-1)?.end || valid.at(-1)?.start || 0);
    const bucketCount = Math.max(1, Math.ceil(totalDuration / windowSeconds));
    const charsPerBucket = Math.max(1, Math.floor(maxChars / bucketCount) - 16);
    const buckets = Array.from({ length: bucketCount }, () => []);
    for (const word of valid) {
        const index = Math.min(bucketCount - 1, Math.floor(word.start / windowSeconds));
        buckets[index].push(word);
    }

    const lines = [];
    for (let index = 0; index < buckets.length; index += 1) {
        const bucket = buckets[index];
        if (!bucket.length) continue;
        const runs = [];
        for (const word of bucket) {
            const speaker = word.speaker || word.speakerId || word.speaker_id || null;
            const last = runs[runs.length - 1];
            if (last && last.speaker === speaker) last.words.push(word.text);
            else runs.push({ speaker, words: [word.text] });
        }
        const fullText = runs.map((run) => `${run.speaker ? `${run.speaker}: ` : ''}${run.words.join(' ')}`)
            .join(' ')
            .replace(/\s+([,.!?;:])/g, '$1');
        let excerpt = fullText;
        if (excerpt.length > charsPerBucket) {
            const headSize = Math.ceil((charsPerBucket - 1) * 0.62);
            const tailSize = Math.max(0, charsPerBucket - headSize - 1);
            excerpt = `${excerpt.slice(0, headSize).trimEnd()}…${excerpt.slice(-tailSize).trimStart()}`;
        }
        lines.push(`[${formatTime(bucket[0].start)}] ${excerpt}`);
    }
    return lines.join('\n').slice(0, maxChars);
}

/** Preserve short, readable dialogue runs while covering the whole timeline. */
export function sampleTranscriptAcrossTimeline(words, maxWords = 120, wordsPerRun = 10) {
    const list = Array.isArray(words) ? words : [];
    if (list.length <= maxWords) return list;
    const runSize = Math.max(1, Math.min(wordsPerRun, maxWords));
    const runCount = Math.max(1, Math.floor(maxWords / runSize));
    const maxStart = Math.max(0, list.length - runSize);
    const selected = [];
    for (let run = 0; run < runCount; run += 1) {
        const start = runCount === 1 ? 0 : Math.round(run * maxStart / (runCount - 1));
        selected.push(...list.slice(start, start + runSize));
    }
    return selected.slice(0, maxWords);
}

/** Returns verified words mapped onto the actual main-track timeline. */
export function getProjectTimelineWords(state = {}) {
    const verifiedTranscripts = Object.fromEntries(
        Object.entries(state.transcripts || {}).filter(([key, words]) => state.transcriptVerified?.[key] === true && Array.isArray(words))
    );
    return mapTranscriptToTimeline({
        tracks: state.tracks || [],
        assets: state.assets || [],
        transcripts: verifiedTranscripts,
        fallbackWords: state.captions || [],
    });
}

export { formatTime as formatTranscriptTime };
