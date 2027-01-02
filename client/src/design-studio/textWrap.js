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

// R194: a design opened before its fonts load was measured with the fallback
// font, and the wrong widths were cached: "DESIGN IT." broke onto two lines
// until the text was retyped. Widths are cached only once the font is ready,
// the cache is cleared whenever a font finishes loading, and listeners (the
// canvas) redraw then.
const fontListeners = new Set();
let fontVersion = 0;
const fontSet = () => (typeof document !== 'undefined' && document.fonts ? document.fonts : null);
function fontIsReady(font) {
    const fonts = fontSet();
    if (!fonts || typeof fonts.check !== 'function') return true;
    try { return fonts.check(font); } catch { return true; }
}
function fontsChanged() {
    measureCache.clear();
    fontVersion += 1;
    fontListeners.forEach(fn => { try { fn(fontVersion); } catch { /* a listener failing must not stop the others */ } });
}
if (fontSet()?.addEventListener) fontSet().addEventListener('loadingdone', fontsChanged);

/** Drop every cached width (tests, or after fonts change). */
export function clearMeasureCache() { measureCache.clear(); }
export const measureCacheSize = () => measureCache.size;
export const getFontVersion = () => fontVersion;
/** Called with a new version number each time fonts finish loading. */
export function subscribeFonts(fn) { fontListeners.add(fn); return () => fontListeners.delete(fn); }

/** The font shorthands text layers use, one per family/weight. */
export function fontsForLayers(layers = []) {
    const out = new Set();
    for (const layer of layers) {
        if (!layer || layer.type !== 'text') continue;
        out.add(`${layer.fontWeight || 700} 40px "${layer.fontFamily || 'Plus Jakarta Sans'}"`);
    }
    return [...out];
}

/**
 * Load every font these layers use, then clear the measure cache and tell
 * listeners. Resolves with true once done (false when nothing needed loading).
 */
export async function loadFontsForLayers(layers = []) {
    const fonts = fontSet();
    if (!fonts || typeof fonts.load !== 'function') return false;
    const missing = fontsForLayers(layers).filter(f => !fontIsReady(f));
    if (missing.length === 0) return false;
    await Promise.all(missing.map(f => fonts.load(f).catch(() => null)));
    fontsChanged();
    return true;
}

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
            // A width measured with the fallback font (the real one still
            // loading) is wrong for this text forever: only remember widths
            // measured with the font actually available.
            if (fontIsReady(font)) {
                if (measureCache.size > 4000) measureCache.clear();
                measureCache.set(key, width);
            }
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
