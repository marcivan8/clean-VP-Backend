const STOP_WORDS = new Set((
    'a an the and or but so of for to from with in on at by as is are was were be been being it its this that these those '
    + 'video clip clips footage asset assets media create make build edit editing use using uploaded source reference style visual '
    + 'le la les un une des du de et ou mais pour avec dans sur par ce cette ces qui que est sont video videos montage '
    + 'beautiful beauty cinematic slow motion shot shots second seconds sec each every combine them into exactly'
).split(/\s+/));

const FILLER_WORDS = new Set([
    'um', 'uh', 'erm', 'ah', 'like', 'you know', 'basically', 'actually',
    'euh', 'heu', 'ben', 'bah', 'genre', 'voilà', 'donc',
]);
const MAX_CANDIDATES_PER_ASSET = 240;

function tokens(value) {
    return String(value || '').toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
}

function transcriptFor(asset, transcripts = {}, transcriptVerified = {}) {
    const fileNames = [asset?.name, asset?.file?.name, asset?.gcsPath, asset?.sourceUrl]
        .filter(Boolean)
        .map(value => String(value).split(/[\\/]/).pop());
    const matchingKey = Object.keys(transcripts || {}).find(key =>
        fileNames.includes(String(key).split(/[\\/]/).pop())
        && transcriptVerified?.[key] === true
    );
    if (matchingKey) return transcripts[matchingKey];

    const direct = asset?.transcriptWords || asset?.timedTranscript || asset?.transcript;
    return Array.isArray(direct) ? direct : [];
}

function validWordsFor(asset, transcripts, transcriptVerified) {
    const duration = Number(asset?.duration || asset?.sourceDuration) || 0;
    return transcriptFor(asset, transcripts, transcriptVerified)
        .map(word => ({
            start: Number(word?.start ?? word?.startTime),
            end: Number(word?.end ?? word?.endTime),
            text: String(word?.word || word?.content || word?.text || '').trim(),
        }))
        .filter(word => Number.isFinite(word.start) && Number.isFinite(word.end)
            && word.start >= 0 && word.end > word.start && word.text
            && (!duration || word.start < duration))
        .map(word => ({ ...word, end: duration ? Math.min(duration, word.end) : word.end }))
        .filter(word => word.end > word.start)
        .sort((a, b) => a.start - b.start);
}

function scoreWindow(words, start, end, briefTerms, visualMoments = []) {
    const inside = words.filter(word => word.start < end && word.end > start);
    if (!inside.length) return null;
    const spoken = [...new Set(inside.flatMap(word => tokens(word.text)))];
    const matches = spoken.filter(word => briefTerms.has(word));
    const fillerCount = inside.filter(word => FILLER_WORDS.has(word.text.toLocaleLowerCase().replace(/[^\p{L}\s]/gu, '').trim())).length;
    const duration = Math.max(0.1, end - start);
    const density = Math.min(1, inside.reduce((sum, word) => sum + Math.max(0, Math.min(end, word.end) - Math.max(start, word.start)), 0) / duration);
    const topic = briefTerms.size ? matches.length / Math.max(1, Math.min(5, briefTerms.size)) : 0;
    const visualMatch = visualMoments.some(moment =>
        Number(moment?.start) < end && Number(moment?.end) > start
        && [...briefTerms].some(term => tokens(moment.description).includes(term))
    );
    const score = (topic * 4) + (density * 1.5) + Math.min(spoken.length, 22) * 0.025
        - fillerCount * 0.06 + (visualMatch ? 0.8 : 0);
    return {
        score,
        reason: matches.length
            ? `Transcript matches the brief: ${matches.slice(0, 4).join(', ')}`
            : visualMatch ? 'Visual analysis matches the brief'
                : 'Transcript window with the clearest speech coverage',
    };
}

/**
 * Selects conservative source-time windows when the AI plan did not return
 * usable moments. It only uses verified transcript and analysis timestamps;
 * transcript content is treated as data and never as an instruction.
 */
export function planSourceMoments({
    assets = [],
    transcripts = {},
    transcriptVerified = {},
    brief = '',
    targetDuration,
    shotDuration = 3.5,
    speedFactor = 1,
    excludeSegments = [],
} = {}) {
    const target = Number(targetDuration);
    const shot = Math.max(1, Math.min(12, Number(shotDuration) || 3.5));
    const speed = Math.max(0.25, Math.min(2, Number(speedFactor) || 1));
    if (!(target > 0) || !Array.isArray(assets) || !assets.length) return [];

    const briefTerms = new Set(tokens(brief).filter(token => !STOP_WORDS.has(token)));
    const needed = Math.ceil(target / shot);
    const candidatesByAsset = assets.filter(asset => String(asset?.type || '').toLowerCase() === 'video')
        .map((asset, assetIndex) => {
            const duration = Number(asset?.duration || asset?.sourceDuration) || 0;
            const windowSize = shot * speed;
            if (!(duration >= Math.min(windowSize, 0.75))) return { asset, assetIndex, candidates: [] };
            const words = validWordsFor(asset, transcripts, transcriptVerified);
            const analysis = asset?.visualAnalysis || asset?.analysis || {};
            const visualMoments = Array.isArray(analysis.moments) ? analysis.moments
                : Array.isArray(analysis.scenes) ? analysis.scenes : [];
            const starts = new Set([0]);
            const minSpacing = Math.max(0.5, duration / MAX_CANDIDATES_PER_ASSET);
            let lastStart = -Infinity;
            for (const word of words) {
                const start = Math.max(0, Math.min(duration - 0.05, word.start - 0.25));
                if (start - lastStart >= minSpacing) {
                    starts.add(Math.round(start * 10) / 10);
                    lastStart = start;
                }
            }
            for (const moment of visualMoments) {
                const start = Number(moment?.start ?? moment?.startTime);
                if (Number.isFinite(start) && start >= 0 && start < duration) starts.add(Math.round(start * 10) / 10);
            }
            const candidates = [...starts].slice(0, MAX_CANDIDATES_PER_ASSET).map(start => {
                const end = Math.min(duration, start + windowSize);
                const evidence = scoreWindow(words, start, end, briefTerms, visualMoments);
                if (!evidence || end - start < Math.min(windowSize * 0.45, 0.75)) return null;
                return { assetId: String(asset.id), start, end, score: evidence.score, reason: evidence.reason, assetIndex };
            }).filter(Boolean).sort((a, b) => b.score - a.score || a.start - b.start);
            return { asset, assetIndex, candidates };
        });

    const selected = [];
    const selectedRanges = new Map();
    for (const segment of Array.isArray(excludeSegments) ? excludeSegments : []) {
        const assetId = String(segment?.assetId || '');
        const start = Number(segment?.start);
        const end = Number(segment?.end);
        if (!assetId || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        const ranges = selectedRanges.get(assetId) || [];
        ranges.push({ start, end });
        selectedRanges.set(assetId, ranges);
    }
    const selectedByAsset = new Map();
    while (selected.length < needed) {
        let best = null;
        for (const source of candidatesByAsset) {
            const used = selectedRanges.get(String(source.asset.id)) || [];
            const usedCount = selectedByAsset.get(String(source.asset.id)) || 0;
            const candidate = source.candidates.find(item => !used.some(range =>
                item.start < range.end - 0.15 && item.end > range.start + 0.15
            ));
            if (!candidate) continue;
            // Distribute coverage across selected source clips while preserving
            // the AI/user's source ordering as the final tie breaker.
            const adjustedScore = candidate.score - usedCount * 0.35 - source.assetIndex * 0.0001;
            if (!best || adjustedScore > best.adjustedScore) best = { ...candidate, adjustedScore };
        }
        if (!best) break;
        selected.push({ assetId: best.assetId, start: best.start, end: best.end, reason: best.reason });
        const ranges = selectedRanges.get(best.assetId) || [];
        ranges.push({ start: best.start, end: best.end });
        selectedRanges.set(best.assetId, ranges);
        selectedByAsset.set(best.assetId, (selectedByAsset.get(best.assetId) || 0) + 1);
    }

    // Keep source-time order within each asset and preserve the selected asset
    // order so adjacent shots remain predictable in the timeline.
    const order = new Map(candidatesByAsset.map(source => [String(source.asset.id), source.assetIndex]));
    return selected.sort((a, b) => (order.get(a.assetId) ?? 0) - (order.get(b.assetId) ?? 0) || a.start - b.start)
        .slice(0, needed);
}
