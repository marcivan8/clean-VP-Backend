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
