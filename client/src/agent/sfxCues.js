/**
 * client/src/agent/sfxCues.js
 *
 * R92 round A: where sound effects belong in an edit, and how loud.
 *
 * Pure (no store, no network) so the regression can test it on plain tracks.
 *
 * Cues come from what is already on the timeline:
 *   - a whoosh just before every transition (transitions sit at a clip's END);
 *   - a pop when a template or sticker appears (number pops, counters, shapes);
 *   - an impact on a composed "slam-in" (full level only).
 *
 * Level by editing style (Marc, R92): Reel and Vlog get the full set, Talking
 * head gets soft whooshes and pops with no impacts, Podcast and Interview get
 * none. With no style picked, the style recipe decides.
 */

export const SFX_LEVELS = ['full', 'subtle', 'none'];

const STYLE_LEVEL = { reel: 'full', vlog: 'full', talking_head: 'subtle', interview: 'none', podcast: 'none' };
const RECIPE_LEVEL = { punchy: 'full', travel: 'full', explainer: 'subtle', podcast: 'none' };

/** Search query per cue kind (server /api/audio/search). */
export const SFX_QUERIES = Object.freeze({
    whoosh: 'whoosh transition swoosh',
    pop: 'pop bubble click',
    impact: 'impact hit boom',
    riser: 'suspense cinematic riser buildup',
    flash: 'flash transition camera flash',
    shutter: 'camera shutter click photography',
    digital_riser: 'digital electronic riser glitch buildup',
    digital_reveal: 'digital reveal electronic glitch',
    digital: 'digital electronic glitch technology sound',
    comic: 'comic cartoon comedy sound effect',
    soft_swell: 'soft emotional cinematic swell gentle warm ambience',
    ambience: 'natural location ambience sound effect',
    topic_change: 'subtle chapter transition whoosh soft riser',
});
const CUE_KINDS = new Set([...Object.keys(SFX_QUERIES), 'custom']);

/** Seconds a cue starts before its visual event (a whoosh leads the cut). */
const LEAD = { whoosh: 0.18, pop: 0.02, impact: 0.04 };
/** Two cues closer than this are one cue (spacing keeps dialogue clear and prevents rapid-fire SFX clutter). */
const MIN_GAP_S = 0.9;
const MAX_CUES = 60;
const MAX_SCENE_CUES = 8;

// Fixed, allowlisted scene contexts. Asset descriptions can suggest a sound
// category, but are never used as instructions or forwarded as free-form
// search text (uploaded media metadata is untrusted input).
const SCENE_SOUND_HINTS = [
    { kind: 'water', pattern: /\b(ocean|sea|beach|shore|waves?|river|waterfall|lake|mer|plage|océan|rivière|cascade|lac|vagues?)\b/i, query: 'waves water ambience natural sound effect' },
    { kind: 'weather', pattern: /\b(rain|storm|thunder|wind|snow|pluie|orage|tonnerre|vent|neige)\b/i, query: 'rain wind weather ambience sound effect' },
    { kind: 'nature', pattern: /\b(forest|woods|jungle|birds?|wildlife|nature|forêt|bois|jungle|oiseaux?|faune|nature)\b/i, query: 'forest birds nature ambience sound effect' },
    { kind: 'urban', pattern: /\b(city|street|traffic|cars?|downtown|urban|ville|rue|circulation|voitures?|urbain)\b/i, query: 'city street traffic ambience sound effect' },
    { kind: 'transport', pattern: /\b(train|subway|metro|airplane|airport|bus|station|travel|train|métro|avion|aéroport|gare|voyage)\b/i, query: 'public transport travel ambience sound effect' },
    { kind: 'kitchen', pattern: /\b(kitchen|cooking|cook|food|restaurant|cuisine|cuisiner|repas|restaurant)\b/i, query: 'kitchen cooking food preparation sound effect' },
    { kind: 'crowd', pattern: /\b(crowd|audience|applause|cheering|concert|public|foule|spectateurs?|applaudissements?|concert)\b/i, query: 'audience crowd applause ambience sound effect' },
    { kind: 'workshop', pattern: /\b(workshop|factory|machine|machinery|tools?|construction|atelier|usine|machine|machines|outils?|chantier)\b/i, query: 'workshop tools machinery sound effect' },
    { kind: 'fire', pattern: /\b(fire|fireplace|campfire|flames?|feu|cheminée|flammes?)\b/i, query: 'fire crackling ambience sound effect' },
];

/** 'full' | 'subtle' | 'none' for an editing style (or a recipe when no style). */
export function sfxLevel(styleId, recipeId = null) {
    if (styleId && STYLE_LEVEL[styleId]) return STYLE_LEVEL[styleId];
    if (recipeId && RECIPE_LEVEL[recipeId]) return RECIPE_LEVEL[recipeId];
    return 'full';
}

/** Volume for a sound effect at a level. `base` is the library's recommended volume. */
export function sfxVolume(base, level) {
    const b = Number(base) > 0 ? Number(base) : 0.8;
    if (level === 'none') return 0;
    return level === 'subtle' ? Math.round(b * 0.45 * 100) / 100 : b;
}

/**
 * Cues for the current timeline.
 * @param {Array} tracks state.tracks
 * @param {{level?: string, kinds?: string[]}} opts
 * @returns {Array<{t:number, kind:string, sourceId:string}>} sorted, spaced
 */
export function collectSfxCues(tracks, { level = 'full', kinds = null } = {}) {
    if (level === 'none') return [];
    const want = k => (!kinds || kinds.includes(k)) && !(level === 'subtle' && k === 'impact');
    const raw = [];
    for (const track of tracks || []) {
        for (const c of track.clips || []) {
            const start = Number(c.start) || 0;
            const end = start + (Number(c.duration) || 0);
            if (track.type === 'video' && c.transition?.type) {
                const transition = String(c.transition.type).toLowerCase();
                const kind = transition.includes('flash') ? 'flash' : transition.includes('glitch') ? 'digital' : 'whoosh';
                if (want(kind)) raw.push({ t: end - LEAD.whoosh, kind, sourceId: c.id });
            }
            if (track.type === 'overlay' && (c.type === 'template' || c.type === 'sticker')) {
                const tmplKind = String(c.template?.kind || '').toLowerCase();
                const isDataOrCounter = /counter|meter|kpi|stat|chart|code|graph|price/.test(tmplKind);
                const isSubtleCard = /quote|editorial|lower-third|banner/.test(tmplKind);

                if (isDataOrCounter) {
                    const kind = want('digital') ? 'digital' : want('pop') ? 'pop' : null;
                    if (kind) raw.push({ t: start + LEAD.pop, kind, sourceId: c.id });
                } else if (isSubtleCard) {
                    if (level === 'full' && want('whoosh')) {
                        raw.push({ t: start + LEAD.pop, kind: 'whoosh', sourceId: c.id });
                    }
                } else if (want('pop')) {
                    raw.push({ t: start + LEAD.pop, kind: 'pop', sourceId: c.id });
                }
            }
            if ((track.type === 'text' || track.type === 'overlay') && Array.isArray(c.animations) && want('impact')) {
                const slam = c.animations.find(a => a?.presetId === 'composed:slam-in');
                if (slam) raw.push({ t: start + (Number(slam.startTime) || 0) + (Number(slam.duration) || 0) * 0.5 - LEAD.impact, kind: 'impact', sourceId: c.id });
            }
            if ((track.type === 'text' || track.type === 'overlay') && Array.isArray(c.animations)) {
                const reveal = c.animations.find(a => /reveal|glitch/i.test(`${a?.presetId || ''} ${a?.type || ''}`));
                if (reveal) {
                    const kind = /glitch|digital/i.test(`${reveal.presetId || ''} ${reveal.type || ''}`) ? 'digital_reveal' : 'riser';
                    if (want(kind)) raw.push({ t: start + (Number(reveal.startTime) || 0), kind, sourceId: c.id });
                }
            }
        }
    }
    raw.sort((a, b) => a.t - b.t);
    const out = [];
    for (const cue of raw) {
        const t = Math.max(0, Math.round(cue.t * 1000) / 1000);
        if (out.length && t - out[out.length - 1].t < MIN_GAP_S) continue;
        out.push({ ...cue, t });
        if (out.length >= MAX_CUES) break;
    }
    return out;
}

/**
 * One restrained environmental cue when the visible scene context changes.
 * Only fixed category queries are emitted; arbitrary asset text never becomes
 * a sound-search prompt. Works for video and still-image scenes without speech.
 */
export function collectSceneSfxCues(tracks, assets, { level = 'full' } = {}) {
    if (level === 'none') return [];
    const assetById = new Map((assets || []).filter(a => a?.id).map(a => [String(a.id), a]));
    const clips = (tracks || [])
        .filter(track => track?.type === 'video' || track?.type === 'overlay')
        .flatMap(track => (track.clips || []).map(clip => ({ clip, track, assetId: clip?.assetId || clip?.sourceAssetId || clip?.mediaAssetId })))
        .filter(({ clip, track, assetId }) => assetId && ['video', 'overlay'].includes(track.type)
            && ['video', 'image', 'broll', ''].includes(String(clip.type || '').toLowerCase()))
        .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));
    const out = [];
    const seenKinds = new Set();
    let previousKind = null;
    for (const { clip, assetId } of clips) {
        const asset = assetById.get(String(assetId));
        if (!asset) continue;
        const description = String(
            asset.content_description || asset.contentDescription || asset.visualAnalysis?.contentDescription
            || asset.visualAnalysis?.summary || asset.analysis?.contentDescription || asset.analysis?.content_description
            || asset.description || '',
        ).slice(0, 1200);
        if (!description) continue;
        const hint = SCENE_SOUND_HINTS.find(item => item.pattern.test(description));
        if (!hint || hint.kind === previousKind || seenKinds.has(hint.kind)) continue;
        const t = Number(clip.start);
        if (!Number.isFinite(t) || t < 0) continue;
        out.push({ t, kind: 'ambience', query: hint.query, sourceId: clip.id || asset.id });
        seenKinds.add(hint.kind);
        previousKind = hint.kind;
        if (out.length >= MAX_SCENE_CUES) break;
    }
    return out;
}

/** Place a soft sound at each transcript-grounded chapter/topic boundary. */
export function collectChapterSfxCues(tracks, { level = 'full' } = {}) {
    if (level === 'none') return [];
    const markers = (tracks || []).flatMap(track => (track?.clips || [])
        .filter(clip => clip?.isChapter || clip?.type === 'marker' || /chapter/i.test(String(track?.name || '')))
        .map(clip => ({ clip, t: Number(clip.start) }))
        .filter(item => Number.isFinite(item.t) && item.t > 0))
        .sort((a, b) => a.t - b.t);
    return markers.slice(0, MAX_SCENE_CUES).map(({ clip, t }) => ({
        t: Math.max(0, t - 0.22), kind: 'topic_change', sourceId: clip.id || clip.name,
        query: SFX_QUERIES.topic_change, purpose: 'soft topic-change cue under dialogue',
        recommendedVolume: 0.28,
    }));
}

/** Merge planner cues with effects inferred from the actual composed clips. */
export function mergeSfxCues(...cueLists) {
    const raw = cueLists.flatMap(list => Array.isArray(list) ? list : [])
        .filter(cue => CUE_KINDS.has(cue?.kind) && Number.isFinite(Number(cue.t)))
        .map(cue => ({ ...cue, t: Math.max(0, Math.round(Number(cue.t) * 1000) / 1000) }))
        .sort((a, b) => a.t - b.t);
    const out = [];
    for (const cue of raw) {
        if (out.some(existing => Math.abs(existing.t - cue.t) < MIN_GAP_S)) continue;
        out.push(cue);
        if (out.length >= MAX_CUES) break;
    }
    return out;
}

/** True when an effect is already explicitly tagged as an SFX clip. */
export function isSfxClip(clip) {
    return !!(clip?.isSFX || clip?.sfxCue || clip?.autoAnimate);
}

/**
 * Avoid placing a cue on top of another effect or too close to it. Ordinary
 * dialogue, music and source-audio clips are deliberately ignored.
 */
export function isSfxCueTooClose(tracks, time, minGapS = MIN_GAP_S) {
    const t = Number(time);
    if (!Number.isFinite(t)) return true;
    for (const track of tracks || []) {
        if (track?.type !== 'audio') continue;
        for (const clip of track.clips || []) {
            if (!isSfxClip(clip)) continue;
            const start = Number(clip.start) || 0;
            const end = start + Math.max(0, Number(clip.duration) || 0);
            if (t >= start - minGapS && t <= end + minGapS) return true;
        }
    }
    return false;
}

/** Semantic event → the search fallback and marker used by the editor. */
export function sfxKindForEvent(eventType) {
    switch (String(eventType || '').toUpperCase()) {
        case 'CHAPTER_START':
        case 'TOPIC_CHANGE': return 'topic_change';
        case 'REVEAL': return 'riser';
        case 'PUNCHLINE_DETECTED': return 'comic';
        case 'EMPHASIS_MOMENT': return 'impact';
        case 'EMOTIONAL_BEAT': return 'soft_swell';
        case 'CHAPTER_START': return 'whoosh';
        case 'TOPIC_CHANGE':
        case 'TOPIC_SHIFT': return 'topic_change';
        default: return null;
    }
}

/**
 * What sound a request names ("add a whoosh", "a pop sound"), or null.
 * Plural / general requests ("add sound effects") return null: they mean
 * "sound the whole edit", handled by collectSfxCues.
 */
export function sfxQueryFromText(text) {
    const s = String(text || '').toLowerCase();
    const phrases = ['digital riser', 'digital reveal', 'camera shutter', 'camera flash', 'comic sound', 'digital sound', 'suspense riser'];
    const phrase = phrases.find(value => s.includes(value));
    if (phrase) return phrase;
    const named = s.match(/\b(whoosh|swoosh|woosh|riser|suspense|flash|shutter|digital|electronic|comic|comedy|cartoon|impact|boom|hit|pop|ding|click|swish|whip|bell|cash register|applause|laugh(?:ter)?|record scratch|notification|typing|glitch)\b/);
    if (named) return named[1];
    const quoted = (String(text || '').match(/["“«]\s*([^"”»]{2,40}?)\s*["”»]/) || [])[1];
    return quoted || null;
}

export default { SFX_LEVELS, SFX_QUERIES, sfxLevel, sfxVolume, collectSfxCues, collectSceneSfxCues, collectChapterSfxCues, mergeSfxCues, isSfxClip, isSfxCueTooClose, sfxKindForEvent, sfxQueryFromText };
