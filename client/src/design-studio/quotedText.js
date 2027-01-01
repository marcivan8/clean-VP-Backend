/**
 * quotedText.js — quoted copy in a ROKA request is CONTENT, never an instruction.
 *
 * "Set the slide text to 'Thumbnails, carousels and calendar'" used to build
 * six new slides (the word "carousels"), and "…'Thumbnails, posts and
 * calendar'" started the thumbnail tool: every detector read the quoted words
 * as if the user had asked for them. Everything that CHOOSES an action reads
 * `withoutQuoted(text)`; whatever EXTRACTS the copy reads the original text.
 *
 * Quotes recognised: "…", “…”, «…», ‘…’, and '…' only when the opening quote
 * starts a word and the closing one ends it (so "I'm" and "don't" are not
 * quotes). Each span is replaced, quote marks included, by a placeholder made
 * of private-use characters: no letters or digits a keyword or number rule
 * could match, and `restoreQuoted` puts the exact copy back.
 */

const PAIRS = [
    ['"', '"'],
    ['\u201C', '\u201D'],
    ['\u00AB', '\u00BB'],
    ['\u2018', '\u2019'],
    ["'", "'"],
];
const OPEN = '\uE000';
const CLOSE = '\uE001';
const TOKEN = /\uE000([\uE100-\uE1FF])\uE001/g;

const isWordChar = ch => !!ch && /[\p{L}\p{N}]/u.test(ch);

/** @returns {{ masked: string, spans: string[] }} */
export function maskQuoted(text) {
    const source = String(text || '');
    const spans = [];
    let out = '';
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        const pair = PAIRS.find(([open]) => open === ch);
        let end = -1;
        if (pair && spans.length < 256) {
            const [, close] = pair;
            const straightSingle = ch === "'";
            // An apostrophe inside a word is not an opening quote.
            if (!(straightSingle && isWordChar(source[i - 1]))) {
                let j = i + 1;
                while (j < source.length) {
                    if (source[j] === close && (!straightSingle || !isWordChar(source[j + 1]))) { end = j; break; }
                    j++;
                }
            }
            if (end > i + 1 && source.slice(i + 1, end).trim()) {
                out += OPEN + String.fromCharCode(0xE100 + spans.length) + CLOSE;
                spans.push(source.slice(i, end + 1));
                i = end + 1;
                continue;
            }
        }
        out += ch;
        i++;
    }
    return { masked: out, spans };
}

/** The request with every quoted span blanked out, for choosing the action. */
export function withoutQuoted(text) {
    return maskQuoted(text).masked.replace(TOKEN, ' "…" ');
}

/** Put the quoted copy back into a piece of a masked string. */
export function restoreQuoted(masked, spans) {
    return String(masked || '').replace(TOKEN, (_, code) => spans[code.charCodeAt(0) - 0xE100] ?? '');
}

/** True when the request asks to keep the rest of the design as it is. */
export function asksToPreserve(text) {
    const s = withoutQuoted(text).toLowerCase();
    return /\b(?:keep|preserve|leave|only|don'?t|do not|without (?:changing|touching|removing)|nothing else|garde[rz]?|conserve[rz]?|laisse[rz]?|uniquement|seulement|ne (?:change|touche|modifie|supprime|retire|enl[eè]ve)|sans (?:changer|toucher|modifier|supprimer)|rien d'autre)\b/.test(s);
}

/** True when the request (outside quotes) asks to remove or replace something. */
export function asksToRemove(text) {
    const s = withoutQuoted(text).toLowerCase();
    // "do not remove …" / "don't delete …" is the opposite of a removal request.
    const cleaned = s.replace(/\b(?:do not|don'?t|never|without|ne|sans)\s+(?:\w+\s+){0,2}?(?:remove|removing|delete|deleting|erase|clear|replace|supprime[rz]?|enl[eè]ve[rz]?|efface[rz]?|retire[rz]?|remplace[rz]?)\b/g, ' ');
    return /\b(?:remove|delete|erase|clear|get rid|replace|swap|supprime[rz]?|enl[eè]ve[rz]?|efface[rz]?|retire[rz]?|remplace[rz]?)\b/.test(cleaned);
}
