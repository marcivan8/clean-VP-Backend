/**
 * textStyle.js — what a layer really looks like, in one place.
 *
 * - `effectiveFill`: the colour the canvas actually paints. Properties used to
 *   show #0B7C91 for any layer with no explicit fill (a white text, a picture),
 *   which is the default of none of them.
 * - `nameFromText` / `displayName`: a text layer is named by its words, not
 *   "text".
 * - `textContentHeight` / `textVerticalOffset`: alignment inside the box.
 * - gradient, shadow and glow for text, drawn by the canvas as SVG (so every
 *   export, rasterised from the same SVG, has them too).
 * Pure: no React, no DOM beyond what textWrap.js measures.
 */
import { wrapTextLayer } from './textWrap.js';

/** Mirrors the fallbacks in InteractiveVectorCanvas's renderers. */
export const DEFAULT_FILL = {
    text: '#EDEAE3',
    rect: '#00E5FF',
    frame: '#00E5FF',
    ellipse: '#C85A17',
    circle: '#C85A17',
    polygon: '#0B7C91',
    star: '#00E5FF',
    badge: '#C85A17',
    vector: 'transparent',
    line: 'transparent',
};

/** Layers whose look comes from a picture, not a fill colour. */
export const hasNoFill = (layer) => layer?.type === 'image' || layer?.type === 'bg';

export function effectiveFill(layer = {}) {
    if (layer.fill) return layer.fill;
    return DEFAULT_FILL[layer.type] || '#FFFFFF';
}

/** A colour the <input type="color"> can show (it only takes #rrggbb). */
export function colorInputValue(color, fallback = '#FFFFFF') {
    const value = String(color || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(value)) return value;
    const short = value.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
    const rgb = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgb) return `#${[rgb[1], rgb[2], rgb[3]].map(n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')).join('')}`;
    if (/^white$/i.test(value)) return '#ffffff';
    if (/^black$/i.test(value)) return '#000000';
    return fallback;
}

const GENERIC_NAMES = /^(?:text|texte|heading|headline|title|subtitle|body|caption|label|copy|kicker|cta|text\s*\d+)$/i;

/** "Thumbnails, carousels and calendar" → "Thumbnails, carousels and…". */
export function nameFromText(text, max = 32) {
    const words = String(text || '').replace(/\s+/g, ' ').trim();
    if (!words) return 'Text';
    if (words.length <= max) return words;
    const cut = words.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return `${(space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

/** True when a text layer's name says nothing (or only repeats older words). */
export function isGenericTextName(layer = {}, previousText = null) {
    const name = String(layer.name || '').trim();
    if (!name || GENERIC_NAMES.test(name) || /^text_[\w-]+$/i.test(name)) return true;
    return previousText != null && name === nameFromText(previousText);
}

/** What the layers list shows. */
export function displayName(layer = {}) {
    if (layer.type === 'text' && isGenericTextName(layer)) return nameFromText(layer.text);
    return layer.name || layer.type || 'Layer';
}

/** Height of the drawn lines (first baseline to the last descender). */
export function textContentHeight(layer = {}) {
    const size = Math.max(1, Number(layer.fontSize) || 32);
    const lineHeight = Number(layer.lineHeight) || 1.15;
    const lines = wrapTextLayer(layer).length;
    return size * 1.2 + Math.max(0, lines - 1) * size * lineHeight;
}

/** How far the text block moves down inside its box for top / middle / bottom. */
export function textVerticalOffset(layer = {}) {
    const align = layer.verticalAlign;
    if (align !== 'middle' && align !== 'bottom') return 0;
    const spare = (Number(layer.h) || 0) - textContentHeight(layer);
    if (!(spare > 0)) return 0;
    return align === 'middle' ? spare / 2 : spare;
}

/** SVG-safe id fragment for per-layer gradients and filters. */
export const svgId = (id) => String(id || 'layer').replace(/[^a-zA-Z0-9_-]/g, '_');

/** Gradient end points (objectBoundingBox) for an angle in degrees, 0 = left→right. */
export function gradientVector(angle = 0) {
    const rad = (Number(angle) || 0) * Math.PI / 180;
    const dx = Math.cos(rad) / 2;
    const dy = Math.sin(rad) / 2;
    const f = (n) => Math.round(n * 1000) / 1000;
    return { x1: f(0.5 - dx), y1: f(0.5 - dy), x2: f(0.5 + dx), y2: f(0.5 + dy) };
}

export const DEFAULT_TEXT_GRADIENT = { from: '#FFFFFF', to: '#00E5FF', angle: 0 };

const rgbOf = (hex) => {
    const h = String(hex || '').replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h.slice(0, 6);
    if (!/^[0-9a-f]{6}$/i.test(full)) return null;
    return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
};

/**
 * R195: a gradient switched on starts from the text's colour and must END on
 * a clearly different one, or it shows nothing (cyan text got cyan → cyan).
 */
export function gradientForFill(fill) {
    const from = colorInputValue(fill, DEFAULT_TEXT_GRADIENT.from);
    const a = rgbOf(from) || [255, 255, 255];
    const candidates = ['#00E5FF', '#8A2BE2', '#FF4FA3', '#FFFFFF', '#0F172A'];
    const far = candidates.find(c => {
        const b = rgbOf(c);
        return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 160;
    }) || '#0F172A';
    return { ...DEFAULT_TEXT_GRADIENT, from, to: far };
}
export const DEFAULT_TEXT_SHADOW = { color: '#000000', opacity: 60, blur: 8, x: 0, y: 4 };
export const DEFAULT_TEXT_GLOW = { color: '#00E5FF', blur: 12 };

/** True when the text layer needs a per-layer SVG filter. */
export const textNeedsFilter = (layer = {}) => !!(layer.textShadow || layer.textGlow);
