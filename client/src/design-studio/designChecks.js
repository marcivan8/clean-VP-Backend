/**
 * designChecks.js — R196 step 1: does the design match the checklist, and
 * does it pass the standard checks every design must pass? No network.
 *
 *   checkDesign(layers, checklist, { format, before })  → results
 *   setExact(layers, checklist, results, { format })     → layers with every
 *        stated value that failed written straight onto its layer
 *
 * Tolerance: 2 px for positions and sizes; words and colours exact.
 * Text is measured with textWrap.js, so call loadFontsForLayers() first or
 * the widths are the fallback font's.
 */
import { showsWords, expandHex } from './designChecklist.js';
import { wrapTextLayer, measurerFor } from './textWrap.js';
import { isPlaceholderText } from './designOperations.js';
import { contrastRatio } from '../motion/ColorTheory.js';
import { gradientForFill } from './textStyle.js';

export const PX_TOLERANCE = 2;
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const near = (a, b) => Math.abs(num(a) - num(b)) <= PX_TOLERANCE;
const sameColour = (a, b) => !!expandHex(a) && expandHex(a) === expandHex(b);
const isBg = (l) => l?.type === 'bg' || l?.id === 'background';
const visible = (l) => l && l.visible !== false && num(l.opacity, 100) > 0;
const label = (l) => String(l?.name || l?.text || l?.type || 'layer').replace(/\s+/g, ' ').slice(0, 40);

const EFFECT_KEY = { glow: 'textGlow', shadow: 'textShadow', gradient: 'textGradient' };
const EFFECT_NAME = { glow: 'glow', shadow: 'shadow', gradient: 'gradient' };

/** The text layers showing these words, best match (most stated values right) first. */
function textTargets(layers, item) {
    const found = layers.filter(l => showsWords(l, item.target?.text));
    const score = (l) => Object.entries(item.expect || {}).filter(([k, v]) => (k === 'fill' ? sameColour(l.fill, v) : ['x', 'y', 'fontSize'].includes(k) ? near(l[k], v) : l[k] === v)).length;
    return found.sort((a, b) => score(b) - score(a));
}

const KEEP_KEYS = ['type', 'text', 'fill', 'stroke', 'strokeWidth', 'fontSize', 'fontFamily', 'fontWeight', 'textAlign', 'opacity', 'rotation', 'visible', 'src', 'imageFit', 'cornerRadius', 'textTransform'];
const KEEP_JSON = ['textGradient', 'textShadow', 'textGlow'];
const KEEP_GEOMETRY = ['x', 'y', 'w', 'h'];

function changedFields(now, was) {
    const out = [];
    for (const k of KEEP_GEOMETRY) if (!near(now[k], was[k])) out.push(k);
    for (const k of KEEP_KEYS) if ((now[k] ?? null) !== (was[k] ?? null)) out.push(k);
    for (const k of KEEP_JSON) if (JSON.stringify(now[k] ?? null) !== JSON.stringify(was[k] ?? null)) out.push(k);
    return out;
}

function describeExpect(k, v) {
    if (k === 'fontSize') return `size ${v}`;
    if (k === 'fontFamily') return v;
    if (k === 'fill') return `colour ${v}`;
    return `${k} ${v}`;
}
function describeActual(k, layer) {
    if (k === 'fill') return expandHex(layer.fill) || String(layer.fill || 'none');
    return String(layer[k] ?? 'unset');
}

function checkItem(item, layers, { format, before, looks }) {
    const kind = item.kind;
    if (kind === 'look') {
        // Judged by the vision critic; until it has seen this version the item is pending.
        const answer = looks && looks[item.id];
        if (!answer) return { pass: null, pending: true, reason: 'not checked yet' };
        return answer.pass ? { pass: true, reason: answer.reason || '' } : { pass: false, reason: answer.reason || 'not visible in the design' };
    }
    if (kind === 'text') {
        const [layer] = textTargets(layers, item);
        if (!layer) return { pass: false, reason: `the words "${item.target.text}" are not on the slide` };
        const wrong = [];
        for (const [k, v] of Object.entries(item.expect || {})) {
            const ok = k === 'fill' ? sameColour(layer.fill, v) : ['x', 'y', 'fontSize'].includes(k) ? near(layer[k], v) : layer[k] === v;
            if (!ok) wrong.push({ key: k, want: v, got: describeActual(k, layer) });
        }
        if (wrong.length) return { pass: false, layerId: layer.id, wrong,
            reason: wrong.map(w => `${describeExpect(w.key, w.want)} (it is ${w.got})`).join(', ') };
        return { pass: true, layerId: layer.id };
    }
    if (kind === 'effect') {
        const [layer] = textTargets(layers, item);
        if (!layer) return { pass: false, reason: `the words "${item.target.text}" are not on the slide` };
        const value = layer[EFFECT_KEY[item.expect.effect]];
        if (!value) return { pass: false, layerId: layer.id, reason: `no ${EFFECT_NAME[item.expect.effect]} on "${item.target.text}"` };
        if (item.expect.color && !sameColour(value.color, item.expect.color)) {
            return { pass: false, layerId: layer.id, reason: `the ${EFFECT_NAME[item.expect.effect]} is ${expandHex(value.color) || 'another colour'}, not ${item.expect.color}` };
        }
        return { pass: true, layerId: layer.id };
    }
    if (kind === 'shape') {
        const found = layers.filter(l => visible(l) && l.type === item.expect.type && sameColour(l.fill, item.expect.fill));
        if (found.length < item.expect.count) return { pass: false, reason: `${found.length} of ${item.expect.count} ${item.expect.fill} ${item.expect.type === 'ellipse' ? 'circle' : item.expect.type}${item.expect.count === 1 ? '' : 's'}` };
        return { pass: true, layerId: found[0]?.id };
    }
    if (kind === 'media') {
        const layer = layers.find(l => l.type === 'image' && (l.mediaId === item.target.mediaId || (item.target.url && l.src === item.target.url)));
        if (!layer) return { pass: false, reason: `the picture "${item.quote}" is not on the slide` };
        if (!visible(layer)) return { pass: false, layerId: layer.id, reason: `the picture "${item.quote}" is hidden` };
        return { pass: true, layerId: layer.id };
    }
    if (kind === 'format') {
        const ok = num(format?.w) === item.expect.w && num(format?.h) === item.expect.h;
        return ok ? { pass: true } : { pass: false, reason: `the slide is ${num(format?.w)}x${num(format?.h)}, not ${item.expect.w}x${item.expect.h}` };
    }
    if (kind === 'keep') {
        const layerId = item.target?.layerIds?.[0];
        const was = (before || []).find(l => l.id === layerId);
        const now = layers.find(l => l.id === layerId);
        if (!was) return { pass: true };
        if (!now) return { pass: false, layerId, reason: `"${item.label || label(was)}" was deleted` };
        if (item.expect?.unchanged) {
            const changed = changedFields(now, was);
            if (changed.length) return { pass: false, layerId, changed, reason: `"${item.label || label(was)}" changed (${changed.join(', ')})` };
        }
        return { pass: true, layerId };
    }
    return { pass: true, skipped: true };
}

// ── Standard checks ────────────────────────────────────────────────────────

/** Where a text layer's drawn lines actually sit. */
export function measuredTextBox(layer) {
    const lines = wrapTextLayer(layer);
    const measure = measurerFor(layer);
    const size = Math.max(1, num(layer.fontSize, 32));
    const lh = num(layer.lineHeight, 1.15);
    const height = size + Math.max(0, lines.length - 1) * size * lh;
    const widths = lines.map(line => measure(line));
    const width = Math.min(num(layer.w) || Infinity, Math.max(0, ...widths));
    const x0 = num(layer.x), y0 = num(layer.y), w = num(layer.w), h = num(layer.h, height);
    const align = layer.textAlign || 'left';
    const x = align === 'center' ? x0 + (w - width) / 2 : align === 'right' ? x0 + w - width : x0;
    const va = layer.verticalAlign || 'top';
    const y = va === 'middle' ? y0 + (h - height) / 2 : va === 'bottom' ? y0 + h - height : y0;
    return { x, y, w: width, h: height, lines: lines.length, neededHeight: height, widest: Math.max(0, ...widths) };
}

const overlapArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const plainHex = (v) => (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v.trim()) ? expandHex(v) : null);

/** The solid colour behind a point, or null when it is an image or a gradient. */
function colourBehind(layers, index, px, py) {
    for (let i = index - 1; i >= 0; i--) {
        const l = layers[i];
        if (!visible(l) || l.type === 'text') continue;
        const inside = isBg(l) || (px >= num(l.x) && px <= num(l.x) + num(l.w) && py >= num(l.y) && py <= num(l.y) + num(l.h));
        if (!inside) continue;
        if (l.type === 'image') return null;
        if (num(l.opacity, 100) < 95) return null;
        return plainHex(l.fill);
    }
    return '#ffffff';
}

export function standardChecks(layers, { format, statedWords = [] } = {}) {
    const W = num(format?.w, 1280), H = num(format?.h, 720);
    const out = [];
    const texts = [];
    layers.forEach((layer, index) => {
        if (!visible(layer) || layer.type !== 'text' || !String(layer.text || '').trim()) return;
        const box = measuredTextBox(layer);
        texts.push({ layer, box });
        const x = num(layer.x), y = num(layer.y), w = num(layer.w), h = num(layer.h, box.neededHeight);
        if (x < -1 || y < -1 || x + w > W + 1 || y + h > H + 1) out.push({ check: 'inside', layerId: layer.id, detail: `"${label(layer)}" crosses the edge of the slide` });
        if (box.neededHeight > h + PX_TOLERANCE || box.widest > w + PX_TOLERANCE) {
            out.push({ check: 'fits', layerId: layer.id, detail: `"${label(layer)}" does not fit its box` });
        }
        const scaled = num(layer.fontSize, 32) * 1080 / Math.max(1, W);
        if (scaled < 24) out.push({ check: 'size', layerId: layer.id, detail: `"${label(layer)}" is too small to read (${num(layer.fontSize)} px)` });
        const stated = statedWords.some(words => showsWords(layer, words));
        if (!stated && isPlaceholderText(layer.text, {})) out.push({ check: 'words', layerId: layer.id, detail: `"${label(layer)}" is still placeholder text` });
        const fill = plainHex(layer.fill);
        const behind = colourBehind(layers, index, box.x + box.w / 2, box.y + box.h / 2);
        if (fill && behind) {
            const ratio = contrastRatio(fill, behind);
            const need = scaled >= 48 ? 3 : 4.5;
            if (Number.isFinite(ratio) && ratio < need) out.push({ check: 'contrast', layerId: layer.id, detail: `"${label(layer)}" is hard to read (contrast ${ratio.toFixed(1)}:1, needs ${need}:1)` });
        }
    });
    for (let i = 0; i < texts.length; i++) {
        for (let j = i + 1; j < texts.length; j++) {
            const a = texts[i], b = texts[j];
            const area = overlapArea(a.box, b.box);
            if (area > 0.15 * Math.min(a.box.w * a.box.h, b.box.w * b.box.h)) {
                out.push({ check: 'overlap', layerId: b.layer.id, otherId: a.layer.id, detail: `"${label(b.layer)}" overlaps "${label(a.layer)}"` });
            }
        }
    }
    return out;
}

/**
 * @returns {{ items: object[], standard: object[], mustFailed: object[], passed: number, total: number }}
 */
export function checkDesign(layers, checklist, { format = null, before = [], looks = null } = {}) {
    const list = Array.isArray(layers) ? layers : [];
    const items = (checklist?.items || []).map(item => ({ ...item, ...checkItem(item, list, { format, before, looks }) }));
    const statedWords = (checklist?.items || []).filter(i => i.kind === 'text').map(i => i.target.text);
    const standard = standardChecks(list, { format, statedWords });
    const mustFailed = items.filter(i => i.must && i.pass === false);
    const pending = items.filter(i => i.pending);
    return { items, standard, mustFailed, pending, passed: items.filter(i => i.pass === true).length, total: items.length };
}

/**
 * Write every stated value that failed onto its layer: colour, size, font,
 * position, effect; put back a kept layer that changed or was deleted. No
 * model call, and nothing else moves. Words that are missing entirely need
 * the model and are left as they are.
 * @returns {{ layers: object[], fixed: string[] }}
 */
export function setExact(layers, checklist, results, { before = [] } = {}) {
    let next = (Array.isArray(layers) ? layers : []).map(l => ({ ...l }));
    const fixed = [];
    for (const result of results?.items || []) {
        if (result.pass) continue;
        if (result.kind === 'text' && result.layerId && result.wrong?.length) {
            const layer = next.find(l => l.id === result.layerId);
            if (!layer) continue;
            for (const w of result.wrong) layer[w.key] = w.want;
            fixed.push(result.id);
        } else if (result.kind === 'effect' && result.layerId) {
            const layer = next.find(l => l.id === result.layerId);
            if (!layer) continue;
            const colour = result.expect.color || plainHex(layer.fill) || '#00e5ff';
            if (result.expect.effect === 'glow') layer.textGlow = { ...(layer.textGlow || {}), color: colour, blur: num(layer.textGlow?.blur, 12) || 12 };
            else if (result.expect.effect === 'shadow') layer.textShadow = { ...(layer.textShadow || {}), color: result.expect.color || '#000000', opacity: 60, blur: 8, x: 0, y: 4 };
            else layer.textGradient = gradientForFill(layer.fill);
            fixed.push(result.id);
        } else if (result.kind === 'keep') {
            const layerId = result.target?.layerIds?.[0];
            const was = (before || []).find(l => l.id === layerId);
            if (!was) continue;
            const at = next.findIndex(l => l.id === layerId);
            if (at >= 0) next[at] = { ...was };
            else {
                const oldIndex = before.findIndex(l => l.id === layerId);
                next.splice(Math.min(oldIndex, next.length), 0, { ...was });
            }
            fixed.push(result.id);
        }
    }
    return { layers: next, fixed };
}

/** Short reply text for what is still not done (never "Done" while a must item fails). */
export function describeGaps(results, max = 3) {
    const lines = (results?.mustFailed || []).slice(0, max).map(item => {
        if (item.kind === 'keep' || item.kind === 'media' || item.kind === 'format') return item.reason;
        if (item.kind === 'look') return `${item.expect?.wish || item.quote}${item.reason ? ` (${item.reason.replace(/\.$/, '')})` : ''}`;
        if (item.kind === 'text' || item.kind === 'effect') {
            return String(item.reason || '').startsWith('the words') || String(item.reason || '').startsWith('no ') || String(item.reason || '').startsWith('the ')
                ? item.reason : `"${item.target.text}": ${item.reason}`;
        }
        return `${item.quote}: ${item.reason}`;
    });
    const more = (results?.mustFailed?.length || 0) - lines.length;
    return more > 0 ? [...lines, `and ${more} more`] : lines;
}

/** The verification saved with the run: the real result of each check, no pictures. */
export function verificationRecord(results, extra = {}) {
    const items = (results?.items || []).slice(0, 120).map(i => ({ id: i.id, kind: i.kind, pass: i.pending ? null : !!i.pass, quote: String(i.quote || '').slice(0, 160), ...(i.pass === true ? {} : { reason: String(i.reason || '').slice(0, 200) }) }));
    const standard = (results?.standard || []).slice(0, 40).map(s => ({ check: s.check, layerId: s.layerId, detail: String(s.detail || '').slice(0, 160) }));
    return {
        status: results?.mustFailed?.length ? 'failed' : results?.pending?.length ? 'partly_checked' : 'passed',
        completed: true,
        domains: ['design_studio'],
        plannedCount: results?.total || 0,
        observedCount: results?.passed || 0,
        unconfirmed: (results?.mustFailed || []).slice(0, 40).map(i => String(i.quote || i.reason || '').slice(0, 160)),
        items,
        standard,
        ...extra,
    };
}

// ── Step 4: slides that belong together match each other ────────────────────

const visibleTexts = (layers) => (Array.isArray(layers) ? layers : []).filter(l => l?.type === 'text' && visible(l) && String(l.text || '').trim());
/** The slide's headline: its largest visible text. */
export function slideHeadline(layers) {
    return visibleTexts(layers).sort((a, b) => num(b.fontSize) - num(a.fontSize))[0] || null;
}
/** The inner slides: all but the cover (and the last slide, the call to action, from 4 slides). */
export const innerSlideIndexes = (count) => Array.from({ length: count }, (_, i) => i).filter(i => i > 0 && (count < 4 || i < count - 1));
function mode(values) {
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    let best = values[0], top = 0;
    for (const v of values) if (counts.get(v) > top) { best = v; top = counts.get(v); }
    return best;
}

/**
 * Inner slides share one headline size, one left margin and one headline top.
 * @param {Array<{id, layers}>} slides
 * @returns {{ target: {fontSize, margin, top} | null, mismatches: Array<{slideId, index, key, value, want}> }}
 */
export function checkSlidesMatch(slides) {
    const inner = innerSlideIndexes(slides.length).map(i => ({ index: i, slide: slides[i], head: slideHeadline(slides[i]?.layers) })).filter(x => x.head);
    if (inner.length < 2) return { target: null, mismatches: [] };
    const facts = inner.map(x => ({ ...x, fontSize: Math.round(num(x.head.fontSize)), margin: Math.round(Math.min(...visibleTexts(x.slide.layers).map(l => num(l.x)))), top: Math.round(num(x.head.y)) }));
    const target = { fontSize: mode(facts.map(f => f.fontSize)), margin: mode(facts.map(f => f.margin)), top: mode(facts.map(f => f.top)) };
    const mismatches = [];
    for (const f of facts) {
        for (const key of ['fontSize', 'margin', 'top']) {
            if (Math.abs(f[key] - target[key]) > PX_TOLERANCE) mismatches.push({ slideId: f.slide.id, index: f.index, key, value: f[key], want: target[key] });
        }
    }
    return { target, mismatches };
}

/** Code writes the shared values onto the slides that differ. @returns {{ slides, fixed: string[] }} */
export function alignSlides(slides, match = checkSlidesMatch(slides)) {
    if (!match.target || !match.mismatches.length) return { slides, fixed: [] };
    const bySlide = new Map();
    for (const m of match.mismatches) bySlide.set(m.slideId, [...(bySlide.get(m.slideId) || []), m]);
    const fixed = [];
    const next = slides.map(slide => {
        const wrong = bySlide.get(slide.id);
        if (!wrong) return slide;
        const head = slideHeadline(slide.layers);
        const shift = wrong.find(m => m.key === 'margin');
        const layers = slide.layers.map(l => {
            if (l.type !== 'text' || !visible(l)) return l;
            const out = { ...l };
            if (shift) out.x = num(l.x) + (shift.want - shift.value);
            if (l.id === head?.id) {
                if (wrong.some(m => m.key === 'fontSize')) out.fontSize = match.target.fontSize;
                if (wrong.some(m => m.key === 'top')) out.y = match.target.top;
            }
            return out;
        });
        fixed.push(slide.id);
        return { ...slide, layers };
    });
    return { slides: next, fixed };
}

export const describeSlideMismatch = (m) => `slide ${m.index + 1}: ${m.key === 'fontSize' ? `headline size ${m.value} (the others ${m.want})` : m.key === 'margin' ? `left margin ${m.value} (the others ${m.want})` : `headline top ${m.value} (the others ${m.want})`}`;

export default { checkDesign, setExact, standardChecks, describeGaps, verificationRecord, measuredTextBox, checkSlidesMatch, alignSlides, slideHeadline };
