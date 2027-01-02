/**
 * briefConstraints.js — what a ROKA request states exactly, so nothing
 * downstream (the brand kit, the visual critic's repair pass) overrides it.
 *
 * Reported: colours named in the brief lost to the default brand kit; three
 * lines asked at 270 px came out at three sizes; "on all 6 slides" changed
 * slide 1 only. Quoted copy is never read as a constraint ("Blue Monday" is a
 * title, not a colour).
 */
import { withoutQuoted } from './quotedText.js';

const COLOUR_WORDS = [
    'white', 'black', 'red', 'orange', 'yellow', 'green', 'blue', 'navy', 'purple', 'violet', 'pink', 'magenta',
    'brown', 'beige', 'cream', 'grey', 'gray', 'gold', 'golden', 'silver', 'cyan', 'teal', 'turquoise', 'lime', 'coral', 'maroon',
    'blanc', 'blanche', 'noir', 'noire', 'rouge', 'jaune', 'vert', 'verte', 'bleu', 'bleue', 'rose', 'marron', 'gris', 'grise', 'dore', 'doree', 'argent',
];
const fold = (text) => withoutQuoted(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** True when the request names a colour (outside quoted copy). */
export function namesColours(text) {
    const s = fold(text);
    if (/#[0-9a-f]{3}(?:[0-9a-f]{3})?\b|\brgba?\(/.test(s)) return true;
    return new RegExp(`\\b(?:${COLOUR_WORDS.join('|')})\\b`).test(s);
}

/**
 * The brand kit to send with this request: without its colours when the brief
 * names colours (the kit's fonts and logo still apply), so the model has no
 * competing palette to fall back on.
 */
export function brandKitForBrief(brandKit, text) {
    if (!brandKit || !namesColours(text)) return brandKit;
    const { accent, accent2, surface, text: textColour, ...rest } = brandKit;
    return { ...rest, note: 'Colours come from the brief, not this kit.' };
}

/** Font sizes stated in the request ("270 px", "size 48", "48pt"). */
export function statedFontSizes(text) {
    const s = fold(text);
    const sizes = new Set();
    for (const m of s.matchAll(/\b(\d{2,4})\s*(?:px|pt|pixels?)\b/g)) sizes.add(Number(m[1]));
    for (const m of s.matchAll(/\b(?:size|taille|font size|font-size)\s*(?:of|de|:|=|to|a)?\s*(\d{2,4})\b/g)) sizes.add(Number(m[1]));
    return [...sizes].filter(n => n >= 8 && n <= 2000);
}

/** "on all 6 slides", "every slide", "toutes les slides / diapos". */
export function wantsAllSlides(text) {
    const s = fold(text);
    return /\b(?:all|every|each)\s+(?:(?:the|of the|\d+|six|five|four|three|ten)\s+)*(?:slides?|pages?)\b/.test(s)
        || /\b(?:toutes?|chaque)\s+(?:les\s+)?(?:\d+\s+)?(?:slides?|diapos?(?:itives?)?|pages?)\b/.test(s)
        || /\b(?:slides?|pages?)\s+(?:1\s*(?:-|to|a|à)\s*\d+)\b/.test(s);
}

/** True when the request asks for new or different words (quoted copy, "say…", "rewrite…"). */
export function asksForNewWords(text) {
    const raw = String(text || '');
    if (/["\u201C\u00AB\u2018]|(?:^|\s)'[^']+'/.test(raw)) return true;
    const s = fold(raw);
    return /\b(?:say|says|saying|read|reads|write|wording|copy|rewrite|rephrase|reword|translate|translation|shorten the (?:text|headline|title)|typo|spelling|spell|text to|headline to|title to|subtitle to|body to|words?|ecris|ecrire|texte|traduis|reformule|corrige)\b/.test(s);
}

/**
 * R194: the local keyword parser ("circle", "pill", "size 56") is a shortcut
 * for ONE short command. Inside a long brief it used to fire on a single
 * keyword ("white circle" in a 16-item brief: only a circle was added; "size
 * 56" resized the selected headline) and the rest of the brief was dropped.
 * It now runs only when the whole message (quoted copy aside) is one short
 * command: at most 8 words, one sentence, no list.
 */
export const SHORT_COMMAND_MAX_WORDS = 8;
export function isShortCommand(text) {
    const bare = withoutQuoted(String(text || '')).trim();
    if (!bare) return false;
    if (/[\n;,:•]/.test(bare)) return false;
    if (/[.!?]\s+\S/.test(bare)) return false;
    if (/^\s*(?:[-*]|\d+[.)])\s/.test(bare)) return false;
    return bare.split(/\s+/).filter(Boolean).length <= SHORT_COMMAND_MAX_WORDS;
}

/**
 * R194: ROKA searches the edit's video for a frame only when asked for one
 * ("use a frame from my video", "a still from the interview"). It used to
 * start on any brief mentioning a thumbnail, a cover, a poster or a frame,
 * and a slow or failed search stopped the whole design.
 */
export function asksForVideoFrame(text) {
    const bare = withoutQuoted(String(text || '')).toLowerCase();
    const picture = /\b(?:frame|still|screenshot|screen ?grab|snapshot|capture|shot|image|photo|picture|moment|image|photo|capture d'écran)s?\b/;
    const source = /\b(?:video|vid[ée]o|edit|montage|clip|interview|footage|recording|timeline|rush(?:es)?)\b/;
    if (!picture.test(bare) || !source.test(bare)) return false;
    return /\b(?:from|of|in|out of|de|du|dans)\s+(?:my|the|this|our|ma|mon|la|le|cette|ce|notre)?\s*(?:video|vid[ée]o|edit|montage|clip|interview|footage|recording|timeline|rush(?:es)?)\b/.test(bare)
        || /\b(?:grab|pick|take|use|choose|pull|extract|prends?|utilise|choisis)\b[^.]{0,30}\b(?:frame|still|screenshot|snapshot|capture)\b/.test(bare);
}

// ── R195: stated values are checked, and what was not applied is said ──────

const expandHex = (hex) => {
    const h = String(hex || '').trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(h)) return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
    return /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/.test(h) ? h.slice(0, 7) : null;
};

/** Hex colours the request names (quoted copy excluded), normalised to #rrggbb. */
export function statedHexColours(text) {
    const bare = withoutQuoted(String(text || ''));
    return [...new Set((bare.match(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi) || []).map(expandHex).filter(Boolean))];
}

/** Text effects the request asks for: 'glow' | 'shadow' | 'gradient'. */
export function requestedEffects(text) {
    const f = fold(text);
    if (/\b(?:no|without|remove|sans|enleve|supprime)\s+(?:the\s+|la\s+|le\s+|l')?(?:glow|shadow|gradient|lueur|ombre|degrade)/.test(f)) return [];
    const out = [];
    if (/\b(?:glow|glowing|neon|lueur|halo)\b/.test(f)) out.push('glow');
    if (/\b(?:drop\s+)?shadow\b|\bombre\b/.test(f)) out.push('shadow');
    if (/\bgradient\b|\bdegrade\b/.test(f)) out.push('gradient');
    return out;
}

/** True when the request is about where things sit or how big they are. */
export function asksToMove(text) {
    const f = fold(text);
    return /\b(?:move|moves|moved|position|place|placed|put|align|aligned|center|centre|centered|centred|left|right|top|bottom|corner|layout|arrange|rearrange|spacing|space|margin|gap|resize|bigger|smaller|larger|wider|narrower|taller|shorter|width|height|deplace|place|aligne|centre|gauche|droite|haut|bas|coin|espace|agrandi|reduis)\b/.test(f)
        || /\b[xy]\s*[:=]?\s*-?\d/.test(f);
}

/** Colours a layer shows, normalised. */
function layerColours(layer = {}) {
    const out = [];
    const add = (v) => { const h = expandHex(v); if (h) out.push(h); };
    add(layer.fill); add(layer.stroke);
    if (typeof layer.fill === 'string') (layer.fill.match(/#[0-9a-f]{3,8}\b/gi) || []).forEach(add);
    if (layer.textGradient) { add(layer.textGradient.from); add(layer.textGradient.to); }
    if (layer.textGlow) add(layer.textGlow.color);
    if (layer.textShadow) add(layer.textShadow.color);
    return out;
}

/**
 * What the request stated that the design does not show: each named hex
 * colour must appear on some layer, and each requested effect on some text.
 * @returns {string[]} e.g. ['#4a5468', 'glow']
 */
export function missingStatedValues(text, layers = []) {
    const shown = new Set((Array.isArray(layers) ? layers : []).flatMap(layerColours));
    const missing = statedHexColours(text).filter(hex => !shown.has(hex));
    const texts = (Array.isArray(layers) ? layers : []).filter(l => l?.type === 'text');
    for (const effect of requestedEffects(text)) {
        const key = effect === 'glow' ? 'textGlow' : effect === 'shadow' ? 'textShadow' : 'textGradient';
        const onShapes = effect === 'gradient' && (layers || []).some(l => typeof l?.fill === 'string' && /gradient/i.test(l.fill));
        if (!texts.some(l => l[key]) && !onShapes) missing.push(effect);
    }
    return missing;
}
