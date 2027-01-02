/**
 * designOperations.js — apply the Design Studio AI's operations safely (R170).
 *
 * The copilot used to spread whatever the model returned straight onto the
 * canvas: unknown types, any field, unbounded numbers. This is the gate
 * between the model and the layers. Every operation is checked; what cannot be
 * applied is counted and reported, never silently dropped (R30).
 *
 * Pure: no React, no network. Layers are back to front; the background is the
 * layer of type 'bg' (the canvas paints it separately).
 */
import { sanitizeLayerPatch, isSafeFill } from './designVariations.js';
import { withoutQuoted, asksToPreserve } from './quotedText.js';
import { nameFromText, isGenericTextName } from './textStyle.js';
import { measurerFor, textLayerHeight } from './textWrap.js';

export const CREATABLE_TYPES = new Set(['rect', 'ellipse', 'star', 'line', 'badge', 'text', 'image', 'vector']);
export const MAX_LAYERS = 80;
const MAX_VECTOR_PATH_LENGTH = 12000;
const MAX_VECTOR_COMMANDS = 800;
const VECTOR_COMMAND_ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, Z: 0 };

let seq = 0;
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

/** Accept a deliberately small SVG path grammar; reject markup, arc commands,
 * malformed argument groups, and extreme values before paths reach the SVG DOM. */
export function isSafeVectorPath(pathD) {
    if (typeof pathD !== 'string' || !pathD.trim() || pathD.length > MAX_VECTOR_PATH_LENGTH) return false;
    const tokens = [];
    const tokenPattern = /([a-zA-Z])|([-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?)/gy;
    let cursor = 0;
    while (cursor < pathD.length) {
        while (cursor < pathD.length && /[\s,]/.test(pathD[cursor])) cursor++;
        if (cursor >= pathD.length) break;
        tokenPattern.lastIndex = cursor;
        const match = tokenPattern.exec(pathD);
        if (!match || match.index !== cursor) return false;
        tokens.push(match[1] || Number(match[2]));
        cursor = tokenPattern.lastIndex;
        if (tokens.length > MAX_VECTOR_COMMANDS * 7) return false;
    }
    let i = 0, command = null, commands = 0, hasMove = false;
    while (i < tokens.length) {
        if (typeof tokens[i] === 'string') {
            command = tokens[i++];
            if (!Object.hasOwn(VECTOR_COMMAND_ARGS, command.toUpperCase())) return false;
            if (++commands > MAX_VECTOR_COMMANDS) return false;
            if (command.toUpperCase() === 'Z') { command = null; continue; }
        } else if (!command) return false;
        const upper = command.toUpperCase();
        if (upper === 'M') hasMove = true;
        const arity = VECTOR_COMMAND_ARGS[upper];
        let groups = 0;
        while (i < tokens.length && typeof tokens[i] !== 'string') {
            if (i + arity > tokens.length) return false;
            for (let j = 0; j < arity; j++) {
                const value = tokens[i + j];
                if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 12000) return false;
            }
            i += arity;
            groups++;
        }
        if (!groups) return false;
        if (upper === 'M') command = command === 'm' ? 'l' : 'L';
    }
    return hasMove;
}

function safeVectorFields(src) {
    if (!isSafeVectorPath(src.pathD)) return null;
    const patch = sanitizeLayerPatch(src);
    if (src.fillRule === 'evenodd' || src.fillRule === 'nonzero') patch.fillRule = src.fillRule;
    if (['round', 'butt', 'square'].includes(src.strokeCap)) patch.strokeCap = src.strokeCap;
    if (['round', 'bevel', 'miter'].includes(src.strokeJoin)) patch.strokeJoin = src.strokeJoin;
    patch.pathD = src.pathD.trim();
    // The canvas outlines a stroke-less vector in cyan; a part with none has none.
    if (!patch.stroke) { patch.stroke = 'transparent'; patch.strokeWidth = 0; }
    return patch;
}

/**
 * Give AI-created text a box that can actually hold its type. Text wraps to its
 * box (textWrap.js), so the size the user or the model asked for is KEPT: the
 * box widens to the longest line (up to the safe width) and grows tall enough
 * for the wrapped lines. The font shrinks only when one single WORD is wider
 * than the slide, which no wrapping can fix. It used to shrink whenever a line
 * looked too wide, so "270 px on three lines" came out at three sizes.
 */
function fitTextLayerBounds(layer, format, { keepFontSize = false, warnings = null } = {}) {
    if (layer?.type !== 'text') return layer;
    const canvasW = Number(format?.w) || 1280;
    const canvasH = Number(format?.h) || 720;
    const fontSize = Math.max(8, Number(layer.fontSize) || 48);
    const text = String(layer.text || layer.content || '');
    const safeWidth = Math.max(80, canvasW - 96);
    const measure = measurerFor({ ...layer, fontSize });
    const longestWord = Math.max(1, ...text.split(/\s+/).filter(Boolean).map(word => measure(word)));
    // A size the user stated is kept even then, and the overflow is reported.
    if (longestWord > safeWidth && keepFontSize && Array.isArray(warnings)) {
        const word = text.split(/\s+/).filter(Boolean).reduce((a, b) => (measure(b) > measure(a) ? b : a), '');
        warnings.push(`"${word.slice(0, 30)}" is wider than the slide at ${fontSize} px`);
    }
    const fittedFontSize = longestWord > safeWidth && !keepFontSize ? Math.max(8, Math.floor(fontSize * safeWidth / longestWord)) : fontSize;
    const fittedMeasure = fittedFontSize === fontSize ? measure : measurerFor({ ...layer, fontSize: fittedFontSize });
    const widestLine = Math.max(1, ...text.split('\n').map(line => fittedMeasure(line)));
    // A kept size wider than the slide widens the box to its longest word, so
    // the word runs past the edge (and is reported) instead of breaking apart.
    const longestFitted = fittedFontSize === fontSize ? longestWord : Math.max(1, ...text.split(/\s+/).filter(Boolean).map(word => fittedMeasure(word)));
    const minWidth = Math.round(longestFitted + 8);
    let fittedWidth = Math.round(Math.max(Math.min(safeWidth, Math.max(Number(layer.w) || 300, widestLine + 8)), minWidth));
    // R195: the position the model (or the user's brief) gave wins. The box
    // used to widen to the safe width and then be pushed left to fit, so a
    // headline asked at x 72 landed at x 48. Now the box keeps its x and
    // narrows to the room on its right (the text wraps); x moves only when a
    // single word needs more room than is left, or the box is off the canvas.
    let x = Number(layer.x) || 0;
    const oldW = Number(layer.w) || 300;
    if (layer.textAlign === 'center') x -= (fittedWidth - oldW) / 2;
    else if (layer.textAlign === 'right') x -= fittedWidth - oldW;
    if (layer.textAlign === 'center' || layer.textAlign === 'right') {
        x = Math.max(48, Math.min(canvasW - 48 - fittedWidth, x));
    } else {
        x = Math.max(0, x);
        const room = canvasW - 48 - x;
        if (fittedWidth > room) fittedWidth = Math.max(minWidth, Math.round(room));
        if (x + fittedWidth > canvasW) x = Math.max(0, canvasW - fittedWidth);
    }
    const fittedHeight = Math.max(Number(layer.h) || 80, textLayerHeight({ ...layer, fontSize: fittedFontSize, w: fittedWidth }));
    const y = Math.max(0, Math.min(Math.max(0, canvasH - 48 - fittedHeight), Number(layer.y) || 0));
    return { ...layer, x: Math.round(x), y: Math.round(y), w: fittedWidth, h: Math.round(fittedHeight), fontSize: fittedFontSize };
}

function makeEditablePart(src, groupId, originX = 0, originY = 0) {
    if (!src || !['vector', 'rect', 'ellipse', 'star', 'line', 'badge'].includes(src.type)) return null;
    if (src.type === 'vector' && !isSafeVectorPath(src.pathD)) return null;
    const clean = src.type === 'vector' ? safeVectorFields(src) : sanitizeLayerPatch(src);
    const w = Number(clean.w), h = Number(clean.h);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
    const x = Number.isFinite(Number(clean.x)) ? Number(clean.x) : 0;
    const y = Number.isFinite(Number(clean.y)) ? Number(clean.y) : 0;
    return {
        id: newId(src.type), name: String(src.name || src.type).slice(0, 60), type: src.type,
        visible: true, locked: false, groupId,
        ...clean,
        x: Math.round(originX + x), y: Math.round(originY + y), w: Math.round(w), h: Math.round(h),
    };
}

/** Compact catalog for the prompt: id, name, category and the text slots. */
export function buildComponentCatalog(components) {
    return (Array.isArray(components) ? components : []).map(c => ({
        id: c.id,
        name: c.name,
        category: c.category,
        size: [c.w, c.h],
        slots: (c.layers || []).filter(l => l.type === 'text').map(l => l.id),
    }));
}

/**
 * Whether a prompt asks for a whole design rather than one change. A build
 * REPLACES every layer but the background, so it must never be guessed on a
 * canvas that already has work on it:
 *   - quoted copy never counts ("set the text to 'Thumbnails, posts…'" is an edit);
 *   - "keep the picture", "do not change anything else" → an edit, always;
 *   - a long message (25+ words) is a brief only on an EMPTY canvas. It used
 *     to be a build anywhere, so a careful, detailed edit on a carousel slide
 *     wiped its picture and texts.
 * @param {string} prompt
 * @param {{ canvasHasContent?: boolean }} [opts]
 */
export function isBuildRequest(prompt, { canvasHasContent = false } = {}) {
    const s = withoutQuoted(prompt).toLowerCase().trim();
    if (canvasHasContent && asksToPreserve(prompt)) return false;
    const words = s.split(/\s+/).filter(Boolean).length;
    const creates = /^(please\s+)?(create|design|make|build|generate|draft|compose|produce|cr[ée]e|cr[ée]er|fais|faire|g[ée]n[èe]re|g[ée]n[ée]rer|con[çc]ois|r[ée]alise)\b/.test(s);
    const wholeThing = /\b(thumbnail|miniature|poster|affiche|cover|couverture|banner|banni[èe]re|ad\b|pub\b|publicit|post\b|visual|visuel|design|layout|flyer|card|carte|story)\b/.test(s);
    if (creates && wholeThing) return true;
    return !canvasHasContent && words >= 25;
}

const PLACEHOLDER_WORDS = /^(?:headline|heading|title|subtitle|subline|body|body text|caption|label|text|kicker|cta|your text here|type something|lorem ipsum.*)$/i;
/** A model "update" that writes a template word or the layer's name over real copy. */
export function isPlaceholderText(value, target = {}) {
    const v = String(value || '').trim();
    if (!v) return true;
    if (/\{\{[^}]*\}\}/.test(v)) return true;
    if (PLACEHOLDER_WORDS.test(v) && !PLACEHOLDER_WORDS.test(String(target.text || '').trim())) return true;
    const name = String(target.name || '').trim();
    return !!name && v.toLowerCase() === name.toLowerCase() && v !== String(target.text || '').trim();
}

/** True when a canvas holds anything besides its background. */
export const hasCanvasContent = (layers) => Array.isArray(layers) && layers.some(l => l && l.type !== 'bg' && l.id !== 'background');

function placeComponent(op, components, format) {
    const cmp = components.find(c => c.id === op.componentId);
    if (!cmp) return null;
    const scale = Math.min(6, Math.max(0.2, Number(op.scale) || 1));
    const ox = Number.isFinite(Number(op.x)) ? Number(op.x) : Math.round(((Number(format?.w) || 1280) - (cmp.w || 0) * scale) / 2);
    const oy = Number.isFinite(Number(op.y)) ? Number(op.y) : Math.round(((Number(format?.h) || 720) - (cmp.h || 0) * scale) / 2);
    const instance = newId(cmp.id);
    const texts = op.text && typeof op.text === 'object' ? op.text : {};
    return (cmp.layers || []).map(child => {
        const l = {
            ...child,
            id: `${instance}_${child.id}`,
            groupId: instance,
            x: Math.round(ox + (Number(child.x) || 0) * scale),
            y: Math.round(oy + (Number(child.y) || 0) * scale),
            w: Math.round((Number(child.w) || 0) * scale),
            h: Math.round((Number(child.h) || 0) * scale),
            visible: true,
            locked: false,
        };
        if (child.fontSize) l.fontSize = Math.round(child.fontSize * scale);
        if (child.type === 'text' && typeof texts[child.id] === 'string' && texts[child.id].trim()) l.text = texts[child.id].slice(0, 400);
        return l;
    });
}

/**
 * @param {Array} layers     current layers
 * @param {Array} operations the model's operations
 * @param {{ components?: Array, media?: Array, format?: {w,h}, mode?: 'edit'|'build', allowDelete?: boolean }} ctx
 *   allowDelete: false refuses every delete_layer (reported as skipped). The
 *   chat passes false unless the user asked to remove or replace something:
 *   "keep the picture" must never cost the picture because the model chose to
 *   rebuild a slide by deleting and re-adding its layers.
 *   lockedKeys: fields an update may not change (the words when the request
 *   asked for none, sizes/colours the user stated, during the repair pass).
 *   keepFontSizes: the request stated sizes, so text keeps them even when a word
 *   is wider than the slide (reported in `warnings`) instead of shrinking.
 *   A text update to a placeholder ("HEADLINE", "{{body}}") or to the layer's
 *   own name is always refused: it replaced a real headline with "HEADLINE".
 * @returns {{ layers: Array, applied: number, skipped: Array<string>, selectIds: Array<string> }}
 */
export function applyDesignOperations(layers, operations, { components = [], media = [], format = {}, mode = 'edit', allowDelete = true, lockedKeys = [], keepFontSizes = false, lockedByLayer = null } = {}) {
    const warnings = [];
    // R196: per-layer locks from the checklist loop. `{ layerId: true }` locks a
    // whole layer (no update, no delete); `{ layerId: ['fill', 'x'] }` locks
    // those fields only. Everything that already passes is protected this way.
    const layerLock = (id) => (lockedByLayer && Object.prototype.hasOwnProperty.call(lockedByLayer, id) ? lockedByLayer[id] : null);
    const locked = new Set(Array.isArray(lockedKeys) ? lockedKeys : []);
    let next = (Array.isArray(layers) ? layers : []).map(l => ({ ...l }));
    const skipped = [];
    const selectIds = [];
    let applied = 0;
    const ops = Array.isArray(operations) ? operations.slice(0, 60) : [];

    // A build replaces the canvas content, keeping the user's background only if
    // the model does not set a new one and leaving their uploads in Media.
    if (mode === 'build' && ops.some(o => ['add_layer', 'add_component', 'add_illustration'].includes(o?.op))) {
        next = next.filter(l => l.type === 'bg' || layerLock(l.id) === true);
    }

    for (const op of ops) {
        const kind = op?.op;
        if (kind === 'set_background') {
            if (!isSafeFill(op.fill)) { skipped.push('background colour it could not use'); continue; }
            const bg = next.find(l => l.type === 'bg');
            if (bg) next = next.map(l => (l === bg ? { ...l, fill: op.fill.trim() } : l));
            else next = [{ id: 'background', name: 'Background', type: 'bg', fill: op.fill.trim(), visible: true, locked: false }, ...next];
            applied++;
        } else if (kind === 'add_layer') {
            const src = op.layer || {};
            if (!CREATABLE_TYPES.has(src.type)) { skipped.push(`a "${src.type || 'unknown'}" layer`); continue; }
            if (next.length >= MAX_LAYERS) { skipped.push('layers beyond the 80-layer limit'); continue; }
            if (src.type === 'vector' && !isSafeVectorPath(src.pathD)) { skipped.push('a vector path with invalid or unsupported SVG commands'); continue; }
            const layer = { id: newId(src.type), name: String(src.name || src.type).slice(0, 60), type: src.type, visible: true, locked: false, ...(src.type === 'vector' ? safeVectorFields(src) : sanitizeLayerPatch(src)) };
            if (src.type === 'image') {
                const asset = media.find(m => m.id === src.mediaId);
                if (!asset?.url) { skipped.push('an image that is not in your media'); continue; }
                layer.src = asset.url;
                // Frames sampled from the active edit are useful art direction
                // references in Design Studio. Keep their provenance so the
                // timeline bridge can avoid turning a still into a full-frame
                // freeze over the source video.
                if (asset.origin === 'design-studio-source-frame') layer.origin = asset.origin;
                layer.name = layer.name === 'image' ? (asset.name || 'Image') : layer.name;
            }
            if (!Number.isFinite(layer.w) || !Number.isFinite(layer.h)) { layer.w = layer.w || 300; layer.h = layer.h || (src.type === 'text' ? 80 : 200); }
            if (!Number.isFinite(layer.x)) layer.x = 48;
            if (!Number.isFinite(layer.y)) layer.y = 48;
            if (src.type === 'text') Object.assign(layer, fitTextLayerBounds(layer, format, { keepFontSize: keepFontSizes, warnings }));
            // A text is named by its words, not "text".
            // The role word the model used ("Headline", "Body") is kept as `role`,
            // so later edits still know which text is which.
            if (src.type === 'text' && isGenericTextName(layer)) {
                const roleWord = String(layer.name || '').trim().toLowerCase();
                if (roleWord && roleWord !== 'text' && !/^text_/.test(roleWord)) layer.role = roleWord.slice(0, 30);
                layer.name = nameFromText(layer.text);
            }
            next = [...next, layer];
            selectIds.push(layer.id);
            applied++;
        } else if (kind === 'add_illustration') {
            const parts = Array.isArray(op.parts) ? op.parts.slice(0, 24) : [];
            if (parts.length < 2) { skipped.push('an illustration with at least two editable parts'); continue; }
            const x = Number(op.x), y = Number(op.y), w = Number(op.w), h = Number(op.h);
            if (![x, y, w, h].every(Number.isFinite) || w < 24 || h < 24 || w > 6000 || h > 6000) { skipped.push('an illustration with usable placement bounds'); continue; }
            const groupId = newId('illustration');
            const placed = parts.map(part => makeEditablePart(part, groupId, x, y));
            const withinBounds = placed.every((part, index) => {
                const src = parts[index];
                const px = Number(src?.x) || 0, py = Number(src?.y) || 0;
                return part && px >= 0 && py >= 0 && px + part.w <= w + 1 && py + part.h <= h + 1;
            });
            if (!withinBounds || placed.length !== parts.length) { skipped.push('an illustration with invalid parts or parts outside its bounds'); continue; }
            if (next.length + placed.length > MAX_LAYERS) { skipped.push('an illustration beyond the 80-layer limit'); continue; }
            next = [...next, ...placed];
            selectIds.push(...placed.map(layer => layer.id));
            applied++;
        } else if (kind === 'add_component') {
            const placed = placeComponent(op, components, format);
            if (!placed) { skipped.push(`a component that does not exist ("${op.componentId}")`); continue; }
            if (next.length + placed.length > MAX_LAYERS) { skipped.push('a component beyond the 80-layer limit'); continue; }
            next = [...next, ...placed];
            selectIds.push(...placed.map(l => l.id));
            applied++;
        } else if (kind === 'update_layer') {
            const id = op.layerId || op.layer?.id;
            const target = next.find(l => l.id === id);
            if (!target) { skipped.push('a change to a layer that is not on the canvas'); continue; }
            const lock = layerLock(id);
            if (lock === true) { skipped.push(`a change to "${target.name || id}", which already matches your request`); continue; }
            const patch = sanitizeLayerPatch(op.patch || op.layer || {});
            for (const key of locked) delete patch[key];
            if (Array.isArray(lock)) for (const key of lock) delete patch[key];
            if (target.type === 'text' && typeof patch.text === 'string' && isPlaceholderText(patch.text, target)) delete patch.text;
            if (Object.keys(patch).length === 0) { skipped.push(`a change to "${target.name || id}" with nothing usable`); continue; }
            if (target.type === 'text' && typeof patch.text === 'string' && isGenericTextName(target, target.text)) patch.name = nameFromText(patch.text);
            next = next.map(l => (l.id === id ? { ...l, ...patch } : l));
            applied++;
        } else if (kind === 'delete_layer') {
            const id = op.layerId || op.layer?.id;
            if (!allowDelete) { skipped.push(`removing "${next.find(l => l.id === id)?.name || 'a layer'}", which you did not ask for`); continue; }
            if (layerLock(id)) { skipped.push(`removing "${next.find(l => l.id === id)?.name || 'a layer'}", which already matches your request`); continue; }
            if (!next.some(l => l.id === id)) { skipped.push('removing a layer that is not on the canvas'); continue; }
            next = next.filter(l => l.id !== id);
            applied++;
        } else {
            skipped.push(`an unknown operation ("${kind}")`);
        }
    }
    return { layers: next, applied, skipped, selectIds, warnings };
}
