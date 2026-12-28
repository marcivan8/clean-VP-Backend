/**
 * Spoken-moment search: answers "what's the clip where the guest says she's
 * from Sierra Leone?" from the transcripts, with no model call.
 *
 * Pure: no store, no network. IntentParser hands it the prompt and the
 * project's transcripts and gets back an answer to show in chat.
 *
 * Why it exists: such a question used to reach the server parser, which
 * only knows editing actions, and came back as "I could not safely map it
 * to an available editing action". The local question path missed it too
 * ("what's the" was not a question opener), and its word search used exact
 * substrings, so a misspelt name ("Siera Leonne") found nothing.
 */

const EDIT_VERBS = /\b(?:cut|remove|delete|trim|keep|split|move|mute|add|zoom|extract|make|put|place|replace|speed|slow|crop|blur|caption|export|coupe|supprime|enl[eè]ve|garde|d[ée]place|ajoute)\b/i;

const QUESTION_OPENER = /^(?:(?:hey|ok|okay|so|please|roka)[,\s]+)*(?:what(?:'s|’s|\s+is|\s+was)?|which|where|when|at\s+what\s+(?:point|time)|find|show(?:\s+me)?|locate|search(?:\s+for)?|is\s+there|can\s+you\s+(?:find|show|tell)|do\s+you\s+know|quel(?:le)?s?|o[uù]|quand|trouve|montre(?:-moi)?|cherche|y\s+a-t-il|est-ce\s+qu)(?![\p{L}\p{N}])/iu;

const SPEECH_VERB = /\b(?:says?|said|saying|mentions?|mentioned|mentioning|talks?\s+about|talked\s+about|talking\s+about|speaks?\s+about|spoke\s+about|tells?|told|explains?|explained|dit|a\s+dit|dis|parle\s+de|parlent\s+de|mentionne|explique|raconte)\b/i;

/** True for a question asking WHERE something is said, never for an edit. */
export function isSpokenMomentQuestion(prompt) {
    const text = String(prompt || '').trim();
    if (!text || !QUESTION_OPENER.test(text)) return false;
    const verb = text.match(SPEECH_VERB);
    if (!verb) return false;
    // "find the part where he says X and cut it" is an edit, not a question.
    // Only the words around the quote are checked: what the person says
    // ("I cut my hair") may contain any verb.
    const before = text.slice(0, verb.index);
    const after = text.slice(verb.index + verb[0].length);
    const trailingInstruction = after.match(/\b(?:and|then|et|puis)\s+(?:cut|remove|delete|trim|keep|split|move|mute|add|zoom|extract|make|put|place|coupe|supprime|garde|ajoute)\b/i);
    return !EDIT_VERBS.test(before) && !trailingInstruction;
}

/** The words after the speech verb: what the person is supposed to say. */
export function extractSpokenPhrase(prompt) {
    const text = String(prompt || '').trim();
    const match = text.match(SPEECH_VERB);
    if (!match) return '';
    let phrase = text.slice(match.index + match[0].length);
    phrase = phrase.replace(/^\s*(?:that|about|the\s+words?|qu['’]|que|the\s+line)\s+/i, '');
    return phrase.replace(/[?!.]+\s*$/, '').replace(/^["“'‘]|["”'’]$/g, '').trim();
}

const STOP = new Set([
    // English
    'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'from', 'about', 'that', 'this',
    'she', 'he', 'they', 'her', 'his', 'their', 'him', 'them', 'i', 'im', 'me', 'my', 'we', 'our', 'you', 'your',
    'is', 'was', 'are', 'were', 'be', 'been', 'am', 'its', 'it', 'has', 'have', 'had', 'does', 'did', 'do',
    'shes', 'hes', 'theyre', 'thats', 'really', 'just', 'very', 'so', 'like', 'some', 'there', 'where', 'when',
    // French
    'le', 'la', 'les', 'un', 'une', 'des', 'de', 'du', 'et', 'ou', 'en', 'au', 'aux', 'que', 'qui', 'quil',
    'elle', 'il', 'ils', 'elles', 'je', 'est', 'etait', 'sont', 'son', 'sa', 'ses', 'vient', 'viens', 'suis',
]);

/** Lowercase, no accents, letters and digits only, doubled letters collapsed. */
export function normalizeTerm(word) {
    return String(word || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
        .replace(/(.)\1+/g, '$1');
}

/** The words of a phrase worth searching for. */
export function phraseTerms(phrase) {
    const seen = new Set();
    return String(phrase || '')
        .replace(/['’]/g, ' ')
        .split(/\s+/)
        .map(normalizeTerm)
        .filter(term => term.length >= 3 && !STOP.has(term) && !seen.has(term) && seen.add(term));
}

function editDistanceAtMost(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return false;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        let best = i;
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (row[j] < best) best = row[j];
        }
        if (best > max) return false;
        prev = row;
    }
    return prev[b.length] <= max;
}

/** Typo-tolerant match between a searched term and a transcript word. */
export function termMatches(term, word) {
    if (!term || !word) return false;
    if (term === word) return true;
    if (term.length >= 5 && word.length >= 5 && (word.startsWith(term) || term.startsWith(word))) return true;
    if (term.length < 4) return false;
    return editDistanceAtMost(term, word, term.length >= 7 ? 2 : 1);
}

const wordText = w => String(w?.word ?? w?.text ?? w?.content ?? '').trim();

/**
 * Find where the phrase is spoken in one transcript.
 * Returns windows (≤ 10 s) that contain enough of the searched terms,
 * best first.
 */
export function searchTranscript(words, terms, { windowSeconds = 10 } = {}) {
    const list = (Array.isArray(words) ? words : [])
        .map(w => ({ text: wordText(w), norm: normalizeTerm(wordText(w)), start: Number(w?.start), end: Number(w?.end) }))
        .filter(w => w.text && Number.isFinite(w.start))
        .sort((a, b) => a.start - b.start);
    if (!terms.length || !list.length) return [];
    const needed = terms.length <= 2 ? terms.length : Math.ceil(terms.length * 0.6);
    const hits = [];
    for (let i = 0; i < list.length; i++) {
        if (!terms.some(t => termMatches(t, list[i].norm))) continue;
        const matched = new Set();
        let last = i;
        for (let j = i; j < list.length && list[j].start - list[i].start <= windowSeconds; j++) {
            const found = terms.filter(t => termMatches(t, list[j].norm));
            if (found.length) { found.forEach(t => matched.add(t)); last = j; }
        }
        if (matched.size < needed) continue;
        const prevHit = hits[hits.length - 1];
        if (prevHit && list[i].start <= prevHit.end + 2) {
            if (matched.size > prevHit.matched) Object.assign(prevHit, { matched: matched.size, end: Math.max(prevHit.end, list[last].end || list[last].start), lastIndex: Math.max(prevHit.lastIndex, last) });
            continue;
        }
        hits.push({ start: list[i].start, end: list[last].end || list[last].start, matched: matched.size, firstIndex: i, lastIndex: last });
    }
    return hits.map(hit => ({
        start: hit.start,
        end: hit.end,
        score: hit.matched / terms.length,
        quote: list.slice(Math.max(0, hit.firstIndex - 6), Math.min(list.length, hit.lastIndex + 8)).map(w => w.text).join(' ').slice(0, 220),
    })).sort((a, b) => b.score - a.score || a.start - b.start);
}

/**
 * Search every transcript the project has: clips on the timeline first
 * (with their timeline position), then media-bin assets not on it.
 */
export function findSpokenMoments({ phrase, placements = [], assets = [], transcriptsByAsset = {}, transcripts = {} } = {}) {
    const terms = phraseTerms(phrase);
    const basename = value => String(value || '').split(/[\\/]/).pop();
    const assetById = new Map((Array.isArray(assets) ? assets : []).filter(a => a?.id).map(a => [String(a.id), a]));
    const wordsFor = (assetId) => {
        const byId = transcriptsByAsset?.[String(assetId)];
        if (Array.isArray(byId) && byId.length) return byId;
        const asset = assetById.get(String(assetId));
        for (const key of [asset?.name, asset?.gcsPath, asset?.filePath, asset?.fileName].filter(Boolean)) {
            const words = transcripts?.[basename(key)];
            if (Array.isArray(words) && words.length) return words;
        }
        return null;
    };
    const results = [];
    const searched = new Set();
    let transcriptCount = 0;
    const assetIds = [
        ...placements.map(p => String(p.assetId)),
        ...(Array.isArray(assets) ? assets : []).filter(a => a?.id && a.type !== 'image').map(a => String(a.id)),
    ];
    for (const assetId of assetIds) {
        if (searched.has(assetId)) continue;
        searched.add(assetId);
        const words = wordsFor(assetId);
        if (!words) continue;
        transcriptCount += 1;
        const asset = assetById.get(assetId);
        const assetName = asset?.name || placements.find(p => String(p.assetId) === assetId)?.assetName || 'a clip';
        for (const hit of searchTranscript(words, terms)) {
            const placement = placements.find(p => String(p.assetId) === assetId
                && hit.start >= p.sourceStart - 0.05 && hit.start <= p.sourceEnd + 0.05);
            results.push({
                assetId,
                assetName,
                sourceStart: hit.start,
                timelineStart: placement ? placement.timelineStart + (hit.start - placement.sourceStart) / (placement.speed || 1) : null,
                onTimeline: !!placement,
                score: hit.score,
                quote: hit.quote,
            });
        }
    }
    results.sort((a, b) => b.score - a.score || Number(b.onTimeline) - Number(a.onTimeline) || a.sourceStart - b.sourceStart);
    return { terms, transcriptCount, results };
}

const timecode = (seconds) => {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(value / 3600);
    const m = Math.floor((value % 3600) / 60);
    const s = String(value % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

/** The chat answer for a spoken-moment question. */
export function formatSpokenMomentsAnswer({ phrase, terms, transcriptCount, results }, { french = false } = {}) {
    if (!transcriptCount) {
        return french
            ? 'Aucun clip n’a encore de transcription. Ajoutez les sous-titres, puis je pourrai retrouver qui dit quoi.'
            : 'None of your clips has a transcript yet. Add captions first and I can find who says what.';
    }
    if (!terms.length) {
        return french
            ? 'Quels mots cherchez-vous exactement ? Donnez-moi une partie de la phrase.'
            : 'Which words should I look for? Give me part of what they say.';
    }
    if (!results.length) {
        return french
            ? `Je n’ai trouvé personne qui dit « ${phrase} » dans les transcriptions (${transcriptCount} clip${transcriptCount > 1 ? 's' : ''}). Essayez avec d’autres mots de la phrase.`
            : `I couldn’t find anyone saying “${phrase}” in the transcripts (${transcriptCount} clip${transcriptCount > 1 ? 's' : ''}). Try other words from the sentence.`;
    }
    const lines = results.slice(0, 3).map(r => {
        const where = r.onTimeline
            ? (french ? `à ${timecode(r.sourceStart)} (timeline ${timecode(r.timelineStart)})` : `at ${timecode(r.sourceStart)} (timeline ${timecode(r.timelineStart)})`)
            : (french ? `à ${timecode(r.sourceStart)} (pas encore sur la timeline)` : `at ${timecode(r.sourceStart)} (not on the timeline yet)`);
        return `• “${r.assetName}” ${where}: “…${r.quote}…”`;
    });
    const intro = results.length === 1
        ? (french ? 'C’est dans ce clip :' : 'It’s in this clip:')
        : (french ? 'Voici où c’est dit :' : 'Here’s where it’s said:');
    return `${intro}\n${lines.join('\n')}`;
}
