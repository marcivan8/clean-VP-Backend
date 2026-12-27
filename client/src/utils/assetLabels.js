/**
 * utils/assetLabels.js
 *
 * A plain-language label for every uploaded asset (talking clip, b-roll,
 * photo, voiceover, music, graphic), shown in the asset panel and correctable
 * by the user.
 *
 * WHY: the planner decides how to use each file from
 * agent/AssetManifest.js's `suggestedUse`, which it guessed from the file name
 * and type and never showed anyone. A talking clip guessed as b-roll, or a
 * voiceover guessed as music, made ROKA "not understand" a perfectly clear
 * request. The label makes that guess visible, and a correction becomes the
 * first thing the manifest trusts.
 *
 * Pure and DOM-free so it can be tested directly.
 */

export const CONTENT_LABELS = ['talking', 'broll', 'photo', 'voiceover', 'music', 'graphic'];

/** How each label is used on the timeline (agent/AssetManifest.js vocabulary). */
export const LABEL_TO_SUGGESTED_USE = {
    talking:   'base_footage',
    broll:     'overlay_cutaway',
    photo:     'still_or_base',
    voiceover: 'voiceover',
    music:     'audio_bed',
    graphic:   'overlay_graphic',
};

/** Labels that make sense for a file of this kind. A photo can't be a voiceover. */
export function labelsForType(type) {
    const kind = String(type || '').toLowerCase();
    if (kind === 'audio') return ['voiceover', 'music'];
    if (kind === 'image') return ['photo', 'graphic'];
    return ['talking', 'broll', 'graphic'];
}

const GRAPHIC_WORDS = /\b(logo|watermark|icon|sticker|overlay|lower[ _-]?third|title[ _-]?card|graphic|badge|frame|border)\b/i;
const BROLL_WORDS = /\b(b[ -]?roll|cutaway|insert|broll|footage[ _-]?only|scenery|establishing)\b/i;
const VOICE_WORDS = /\b(voice[ _-]?over|voiceover|vo|narration|narrator|podcast|interview|speech)\b/i;
const MUSIC_WORDS = /\b(music|song|track|beat|instrumental|soundtrack|bgm|loop)\b/i;

/** File names use _ - . as separators; regex \b treats _ as a letter, so normalise first. */
function nameText(asset) {
    return [asset?.name, asset?.file?.name, asset?.suggestedLabel].filter(Boolean).join(' ')
        .replace(/[_.]+/g, ' ');
}

function analysisOf(asset) {
    return asset?.visualAnalysis || asset?.analysis || {};
}

/** Words actually spoken, from the transcript the app already has for this asset. */
function spokenWordCount(words) {
    return (Array.isArray(words) ? words : [])
        .filter(w => String(w?.word ?? w?.text ?? '').trim().length > 0).length;
}

/**
 * Best guess for an asset's label, with a confidence and a short reason.
 *
 * @param {object} asset
 * @param {{ transcriptWords?: Array }} [ctx]  transcriptsByAsset[asset.id] when known
 * @returns {{ label: string, confidence: number, reason: string }}
 */
export function inferContentLabel(asset = {}, ctx = {}) {
    const type = String(asset.type || '').toLowerCase();
    const name = nameText(asset);
    const a = analysisOf(asset);
    const words = spokenWordCount(ctx.transcriptWords);
    const transcriptKnown = Array.isArray(ctx.transcriptWords);

    if (type === 'image') {
        if (GRAPHIC_WORDS.test(name) || /\.svg$/i.test(String(asset.name || '')) || asset.hasAlpha === true) {
            return { label: 'graphic', confidence: 0.7, reason: 'name_or_transparency' };
        }
        return { label: 'photo', confidence: 0.85, reason: 'image' };
    }

    if (type === 'audio') {
        if (words >= 8) return { label: 'voiceover', confidence: 0.9, reason: 'speech' };
        if (VOICE_WORDS.test(name)) return { label: 'voiceover', confidence: 0.6, reason: 'name' };
        if (MUSIC_WORDS.test(name)) return { label: 'music', confidence: 0.6, reason: 'name' };
        if (transcriptKnown && words < 3) return { label: 'music', confidence: 0.7, reason: 'no_speech' };
        return { label: 'music', confidence: 0.35, reason: 'default' };
    }

    // Video
    if (GRAPHIC_WORDS.test(name)) return { label: 'graphic', confidence: 0.6, reason: 'name' };
    if (BROLL_WORDS.test(name)) return { label: 'broll', confidence: 0.7, reason: 'name' };

    const clipType = String(a.clip_type || a.clipType || a.shotType || a.shot_type || '').toLowerCase();
    const hasFace = a.has_face === true || a.hasFaces === true || a.has_faces === true
        || Number(a.face_count ?? a.faceCount) > 0;
    const noAudio = asset.hasAudio === false;

    if (/talking|interview|podcast|presenter|vlog/.test(clipType)) {
        return { label: 'talking', confidence: 0.85, reason: 'shot_type' };
    }
    if (noAudio) return { label: 'broll', confidence: 0.8, reason: 'no_audio' };
    if (words >= 15) {
        return { label: 'talking', confidence: hasFace ? 0.9 : 0.7, reason: 'speech' };
    }
    if (transcriptKnown && words < 3) return { label: 'broll', confidence: 0.75, reason: 'no_speech' };
    if (hasFace) return { label: 'talking', confidence: 0.5, reason: 'face' };
    // Nothing known yet (transcript not done): long clips are usually someone
    // talking, short ones usually b-roll. Low confidence, so the chip asks.
    const duration = Number(asset.duration) || 0;
    return duration >= 20
        ? { label: 'talking', confidence: 0.35, reason: 'default_long' }
        : { label: 'broll', confidence: 0.35, reason: 'default_short' };
}

/**
 * The label to show and use: the user's own choice when they made one,
 * otherwise the guess.
 * @returns {{ label: string, confidence: number, source: 'user'|'auto', reason: string }}
 */
export function effectiveContentLabel(asset = {}, ctx = {}) {
    if (asset.contentLabelSource === 'user' && CONTENT_LABELS.includes(asset.contentLabel)) {
        return { label: asset.contentLabel, confidence: 1, source: 'user', reason: 'user' };
    }
    return { ...inferContentLabel(asset, ctx), source: 'auto' };
}

/** Below this, the chip is shown as a question the user can answer in one tap. */
export const LOW_CONFIDENCE = 0.5;
