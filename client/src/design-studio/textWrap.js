/**
 * textWrap.js — text layers wrap to their box width.
 *
 * Text used to be drawn one SVG line per "\n", so a long line ran off the
 * slide and changing the box width changed nothing but the box. The canvas,
 * its exports (they are rasterised from the same SVG) and the layer
 * thumbnails all go through `wrapTextLayer`, so what you see is what exports.
 *
 * `wrapLines` is pure (tested in node with a fake measurer); `measurerFor`
 * uses a shared canvas context in the browser and a width estimate elsewhere.
 */

/**
 * Greedy word wrap. Explicit line breaks are kept; a single word wider than
 * the box is broken between characters rather than overflowing.
 * @param {string} text
 * @param {number} maxWidth
 * @param {(s: string) => number} measure
 * @returns {string[]}
 */
export function wrapLines(text, maxWidth, measure) {
    const paragraphs = String(text ?? '').split('\n');
    if (!(maxWidth > 0) || typeof measure !== 'function') return paragraphs;
    const out = [];
    // A word wider than the box is broken between characters; returns the
    // unfinished last piece so the next word can follow it.
    const breakWord = (word) => {
        let piece = '';
        for (const ch of word) {
            if (piece && measure(piece + ch) > maxWidth) { out.push(piece); piece = ch; }
            else piece += ch;
        }
        return piece;
    };
    for (const paragraph of paragraphs) {
        let line = '';
        for (const part of paragraph.split(/(\s+)/).filter(Boolean)) {
            if (/^\s+$/.test(part)) { if (line) line += part; continue; }
            if (line && measure((line + part).trimEnd()) > maxWidth) {
                out.push(line.trimEnd());
                line = '';
            }
            line = line ? line + part : (measure(part) > maxWidth ? breakWord(part) : part);
        }
        out.push(line.trimEnd());
    }
    return out;
}

let sharedContext = null;
const measureCache = new Map();

/** A width function for one text layer's font. */
export function measurerFor(layer = {}) {
    const size = Math.max(1, Number(layer.fontSize) || 32);
    const weight = layer.fontWeight || 700;
    const family = layer.fontFamily || 'Plus Jakarta Sans';
    const spacing = Number(layer.letterSpacing) || 0;
    const upper = layer.textTransform === 'uppercase';
    const lower = layer.textTransform === 'lowercase';
    const font = `${weight} ${size}px "${family}", sans-serif`;
    if (!sharedContext && typeof document !== 'undefined') {
        try { sharedContext = document.createElement('canvas').getContext('2d'); } catch { sharedContext = null; }
    }
    return (s) => {
        const text = upper ? s.toUpperCase() : lower ? s.toLowerCase() : s;
        const extra = Math.max(0, [...text].length - 1) * spacing;
        if (!sharedContext) return [...text].length * size * 0.56 + extra;
        const key = `${font}\u0000${text}`;
        let width = measureCache.get(key);
        if (width === undefined) {
            sharedContext.font = font;
            width = sharedContext.measureText(text).width;
            if (measureCache.size > 4000) measureCache.clear();
            measureCache.set(key, width);
        }
        return width + extra;
    };
}

/** The lines a text layer draws at its current width. */
export function wrapTextLayer(layer = {}) {
    const width = Number(layer.w) || 0;
    return wrapLines(layer.text || '', width > 0 ? width : Infinity, measurerFor(layer));
}

/** The height a text layer needs to show every wrapped line. */
export function textLayerHeight(layer = {}) {
    const size = Math.max(1, Number(layer.fontSize) || 32);
    const lineHeight = Number(layer.lineHeight) || 1.15;
    const lines = wrapTextLayer(layer).length;
    return Math.ceil(size + Math.max(0, lines - 1) * size * lineHeight + size * 0.3);
}

/** Fields that change how a text layer wraps. */
export const TEXT_FLOW_KEYS = ['text', 'w', 'fontSize', 'fontFamily', 'fontWeight', 'lineHeight', 'letterSpacing', 'textTransform'];
