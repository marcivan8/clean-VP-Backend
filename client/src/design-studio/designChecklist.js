/**
 * designChecklist.js — R196 step 1: a ROKA request turned into items that
 * code can check, written BEFORE any layer changes.
 *
 * Code reads only what is exact: quoted words with the font, size, hex colour,
 * x/y and effects stated next to them; shapes with a count, a kind and a hex
 * colour; a named upload; a stated canvas size. Wishes with no exact value
 * ("make the guest smaller than the host") are step 3's model checklist.
 *
 * Every item quotes the user's own words, and an item whose quote is not in
 * the request is dropped (the same rule JudgeService follows), so nothing can
 * add a requirement the user never made.
 *
 * Keep items: when the request names specific layers, every OTHER layer must
 * come out unchanged; when it names none ("clean this up"), code cannot tell
 * which layers the request is about, so the others only have to still exist
 * (no silent deletes). A new design (build) has no keep items.
 */
import { maskQuoted, restoreQuoted, withoutQuoted, asksToRemove, asksToPreserve } from './quotedText.js';
import { statedFontSizes, requestedEffects } from './briefConstraints.js';

export const KNOWN_FONTS = ['Plus Jakarta Sans', 'Instrument Serif', 'Playfair Display', 'JetBrains Mono', 'Bebas Neue', 'Geist', 'Inter', 'Anton', 'Montserrat', 'Oswald'];

const expandHex = (hex) => {
    const h = String(hex || '').trim().toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(h)) return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
    return /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/.test(h) ? h.slice(0, 7) : null;
};
export { expandHex };

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const unquote = (span) => clean(span.slice(1, -1));

/** Split the request into the units a person writes one item per: lines, bullets, ";", sentences. */
function units(masked) {
    return masked
        .split(/\n+|;|•|(?<=[.!?])\s+(?=[A-Z\u00C0-\u00DD\d-])/)
        .map(u => u.replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''))
        .filter(u => u.trim());
}

const TOKEN_RE = /\uE000([\uE100-\uE1FF])\uE001/g;
const EFFECT_NOUNS = /\b(?:glow|glowing|neon|halo|lueur|shadow|ombre|gradient|degrade|dégradé|outline|stroke|border|contour|background|fond|behind|derri[eè]re|box|circle|cercle|shape|forme|bar|barre|pill|badge|rect(?:angle)?|square|carr[eé])\b/i;

/** The attributes stated in a piece of text (quoted copy already removed). */
function readAttributes(piece) {
    const text = String(piece || '');
    const out = {};
    const lower = text.toLowerCase();
    const font = KNOWN_FONTS.find(f => new RegExp(`\\b${f.replace(/\s+/g, '\\s+')}\\b`, 'i').test(text));
    if (font) out.fontFamily = font;
    const sizes = statedFontSizes(text);
    if (sizes.length) out.fontSize = sizes[0];
    for (const m of text.matchAll(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi)) {
        const before = text.slice(Math.max(0, m.index - 24), m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
        const glowNear = /\b(?:glow|glowing|neon|halo|lueur)\b/i.test(after.split(/[,.]/)[0]) || /\b(?:glow|lueur)\s*(?:of|in|de|en|:)?\s*$/i.test(before);
        const shadowNear = /\b(?:shadow|ombre)\b/i.test(after.split(/[,.]/)[0]) || /\b(?:shadow|ombre)\s*(?:of|in|de|en|:)?\s*$/i.test(before);
        const otherNear = EFFECT_NOUNS.test(after.split(/[,.]/)[0]) || /\b(?:outline|stroke|border|background|fond|behind|box)\s*(?:of|in|de|en|:)?\s*$/i.test(before);
        const hex = expandHex(m[0]);
        if (glowNear) out.glowColor = out.glowColor || hex;
        else if (shadowNear) out.shadowColor = out.shadowColor || hex;
        else if (!otherNear && !out.fill) out.fill = hex;
    }
    const x = lower.match(/\bx\s*[:=]?\s*(-?\d{1,5})\b/);
    const y = lower.match(/\by\s*[:=]?\s*(-?\d{1,5})\b/);
    if (x) out.x = Number(x[1]);
    if (y) out.y = Number(y[1]);
    const effects = requestedEffects(text);
    if (effects.length) out.effects = effects;
    return out;
}

const SHAPE_KINDS = [
    { re: /\b(?:circles?|ellipses?|dots?|cercles?|ronds?)\b/i, type: 'ellipse' },
    { re: /\b(?:rectangles?|rects?|squares?|boxes|box|bars?|pills?|carr[eé]s?|barres?)\b/i, type: 'rect' },
    { re: /\b(?:stars?|[eé]toiles?)\b/i, type: 'star' },
    { re: /\b(?:lines?|lignes?|dividers?)\b/i, type: 'line' },
    { re: /\b(?:badges?)\b/i, type: 'badge' },
];
const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5 };

/** "three #00E5FF circles", "a #ffffff pill": only with a hex colour, which is exact. */
function readShapes(unitText) {
    const out = [];
    const text = withoutQuoted(unitText);
    if (asksToRemove(text)) return out;
    for (const m of text.matchAll(/\b(\d{1,2}|an?|one|two|three|four|five|six|une?|deux|trois|quatre|cinq)\s+(#[0-9a-f]{3,6}\b)?\s*([a-z\u00E0-\u00FF]+(?:\s+[a-z\u00E0-\u00FF]+)?)?/gi)) {
        const hex = expandHex(m[2]);
        const noun = m[3] || '';
        const kind = SHAPE_KINDS.find(k => k.re.test(noun.split(/\s+/)[0]) || k.re.test(noun));
        if (!hex || !kind) continue;
        const count = /^\d+$/.test(m[1]) ? Number(m[1]) : (NUMBER_WORDS[m[1].toLowerCase()] || 1);
        out.push({ type: kind.type, count: Math.min(20, count), fill: hex, quote: clean(m[0]) });
    }
    return out;
}

const LAYER_WORDS = [
    { re: /\b(?:head(?:line|er)s?|titles?|titre|gros titre)\b/i, match: l => l.type === 'text' && /head|title|titre/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:sub(?:title|head|line)s?|sous-titre)\b/i, match: l => l.type === 'text' && /sub/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:body|paragraph|copy|texte)\b/i, match: l => l.type === 'text' && /body|para|copy/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:logos?)\b/i, match: l => /logo/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:arrows?|fl[eè]ches?)\b/i, match: l => /arrow|fl[eè]che/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:footer|pied de page)\b/i, match: l => /footer|pied/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:buttons?|cta|boutons?)\b/i, match: l => /button|cta|bouton/i.test(`${l.role || ''} ${l.name || ''}`) },
    { re: /\b(?:pictures?|images?|photos?|frames?)\b/i, match: l => l.type === 'image' },
    { re: /\b(?:backgrounds?|fond)\b/i, match: l => l.type === 'bg' || l.id === 'background' },
    { re: /\b(?:icons?|ic[oô]nes?)\b/i, match: l => /icon/i.test(`${l.role || ''} ${l.name || ''}`) || l.type === 'vector' },
    { re: /\b(?:circles?|cercles?)\b/i, match: l => l.type === 'ellipse' },
    { re: /\b(?:stars?|[eé]toiles?)\b/i, match: l => l.type === 'star' },
    { re: /\b(?:lines?|lignes?)\b/i, match: l => l.type === 'line' },
    { re: /\b(?:badges?|pills?)\b/i, match: l => l.type === 'badge' || /pill|badge/i.test(`${l.name || ''}`) },
    { re: /\b(?:texts?|words?|captions?)\b/i, match: l => l.type === 'text' },
];

export const normaliseWords = (s) => clean(s).replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');

/** Does this text layer show exactly these words (as drawn, after its case transform)? */
export function showsWords(layer, words) {
    if (!layer || layer.type !== 'text') return false;
    const want = normaliseWords(words);
    let shown = normaliseWords(layer.text);
    if (layer.textTransform === 'uppercase') shown = shown.toUpperCase();
    else if (layer.textTransform === 'lowercase') shown = shown.toLowerCase();
    return shown === want || normaliseWords(layer.text) === want;
}

/**
 * @param {string} text   the user's request
 * @param {object} opts   { layers, selectedLayerIds, build, allowDelete, media, format }
 * @returns {{ scope: 'slide', items: object[] }}
 */
export function buildChecklist(text, { layers = [], selectedLayerIds = [], build = false, allowDelete = false, media = [], format = null } = {}) {
    const request = String(text || '');
    const { masked, spans } = maskQuoted(request);
    const items = [];
    const mentioned = new Set();
    const list = Array.isArray(layers) ? layers : [];
    let n = 0;
    const id = (p) => `${p}${++n}`;

    for (const unit of units(masked)) {
        const tokens = [...unit.matchAll(TOKEN_RE)];
        const removing = asksToRemove(restoreQuoted(unit, spans));
        tokens.forEach((tok, i) => {
            const quoteSpan = spans[tok[1].charCodeAt(0) - 0xE100];
            const words = unquote(quoteSpan || '');
            if (!words) return;
            // A quote naming an existing layer ("the layer called 'Logo'") is a
            // reference to it, not words to place.
            const before = unit.slice(0, tok.index);
            const named = /\b(?:named|called|layer|nomm[eé]e?|appel[eé]e?|calque)\s*$/i.test(before)
                || (list.some(l => clean(l.name) === words) && !list.some(l => showsWords(l, words)));
            list.filter(l => showsWords(l, words) || clean(l.name) === words).forEach(l => mentioned.add(l.id));
            if (named || removing) return;
            const start = i === 0 ? 0 : tok.index;
            const end = i + 1 < tokens.length ? tokens[i + 1].index : unit.length;
            const piece = (i === 0 ? unit.slice(0, tok.index) : '') + unit.slice(tok.index + tok[0].length, end);
            const attrs = readAttributes(piece.replace(TOKEN_RE, ' '));
            const quote = clean(restoreQuoted(unit.slice(start, end), spans));
            const expect = {};
            for (const k of ['fontFamily', 'fontSize', 'fill', 'x', 'y']) if (attrs[k] !== undefined) expect[k] = attrs[k];
            items.push({ id: id('t'), kind: 'text', must: true, target: { text: words }, expect, quote });
            for (const effect of attrs.effects || []) {
                const color = effect === 'glow' ? attrs.glowColor : effect === 'shadow' ? attrs.shadowColor : undefined;
                items.push({ id: id('e'), kind: 'effect', must: true, target: { text: words }, expect: { effect, ...(color ? { color } : {}) }, quote });
            }
        });
        for (const shape of readShapes(restoreQuoted(unit, spans))) {
            items.push({ id: id('s'), kind: 'shape', must: true, target: {}, expect: { type: shape.type, count: shape.count, fill: shape.fill }, quote: shape.quote });
        }
    }

    // A named upload: the picture has to be on the slide and visible.
    const bare = withoutQuoted(request).toLowerCase();
    for (const m of Array.isArray(media) ? media : []) {
        const name = clean(m?.name);
        if (!name || name.length < 4) continue;
        if (request.toLowerCase().includes(name.toLowerCase())) {
            items.push({ id: id('m'), kind: 'media', must: true, target: { mediaId: m.id, url: m.url }, expect: { visible: true }, quote: name });
        }
    }

    // A stated canvas size.
    const size = bare.match(/\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/);
    if (size && format) {
        items.push({ id: id('f'), kind: 'format', must: true, target: {}, expect: { w: Number(size[1]), h: Number(size[2]) }, quote: size[0] });
    }

    // Keep items. A clause that asks to keep something ("keep the picture")
    // keeps what it names; any other clause naming a layer marks it as part
    // of the request.
    if (!build) {
        (Array.isArray(selectedLayerIds) ? selectedLayerIds : []).forEach(sid => mentioned.add(sid));
        const keepNamed = new Map();
        for (const clause of units(masked).flatMap(u => u.split(/,|\b(?:and|but|et|mais)\b/i))) {
            const words = withoutQuoted(restoreQuoted(clause, spans)).toLowerCase();
            const preserve = asksToPreserve(words) && !/\b(?:only|uniquement|seulement)\b/.test(words);
            for (const word of LAYER_WORDS) {
                if (!word.re.test(words)) continue;
                for (const l of list.filter(word.match)) {
                    if (preserve) { if (!keepNamed.has(l.id)) keepNamed.set(l.id, clean(restoreQuoted(clause, spans))); }
                    else mentioned.add(l.id);
                }
            }
        }
        for (const [layerId, quote] of keepNamed) {
            if (mentioned.has(layerId)) continue;
            const layer = list.find(l => l.id === layerId);
            items.push({ id: id('k'), kind: 'keep', must: true, target: { layerIds: [layerId] }, expect: { unchanged: true }, quote,
                label: clean(layer?.name || layer?.text || layer?.type).slice(0, 40) });
            mentioned.add(layerId);
            keepNamed.set(layerId, null);
        }
        const specific = mentioned.size > 0;
        for (const layer of list) {
            if (!layer?.id || mentioned.has(layer.id)) continue;
            if (!specific && allowDelete) continue;
            items.push({ id: id('k'), kind: 'keep', must: true, target: { layerIds: [layer.id] },
                expect: specific ? { unchanged: true } : { exists: true },
                quote: specific ? 'not mentioned in the request' : 'nothing deleted', auto: true,
                label: clean(layer.name || layer.text || layer.type).slice(0, 40) });
        }
    }

    // Anti-invention: an item's quote must be in the request (auto keep items excepted).
    const haystack = normaliseWords(request).toLowerCase();
    return { scope: 'slide', items: items.filter(item => item.auto || haystack.includes(normaliseWords(item.quote).toLowerCase())) };
}

/**
 * Step 3: add the model's items (wishes with no exact value, unquoted exact
 * words) to the code checklist. The same rules apply again here: the quote
 * must be in the request, exact values must be exact, and nothing code
 * already read is added twice.
 */
export function mergeModelItems(checklist, modelItems, text) {
    const request = normaliseWords(String(text || '')).toLowerCase();
    const items = [...(checklist?.items || [])];
    const haveText = new Set(items.filter(i => i.kind === 'text').map(i => normaliseWords(i.target.text).toLowerCase()));
    const haveWish = new Set();
    let n = items.length;
    for (const raw of Array.isArray(modelItems) ? modelItems : []) {
        const quote = normaliseWords(raw?.quote);
        if (quote.length < 3 || !request.includes(quote.toLowerCase())) continue;
        if (raw.kind === 'look') {
            const wish = normaliseWords(raw.wish || quote).slice(0, 240);
            const key = wish.toLowerCase();
            if (!wish || haveWish.has(key)) continue;
            haveWish.add(key);
            items.push({ id: `l${++n}`, kind: 'look', must: true, target: {}, expect: { wish }, quote, source: 'model' });
        } else if (raw.kind === 'text') {
            const words = normaliseWords(raw.text);
            const key = words.toLowerCase();
            if (!words || haveText.has(key) || !request.includes(key)) continue;
            haveText.add(key);
            const e = raw.expect || {};
            const expect = {};
            const font = KNOWN_FONTS.find(f => f.toLowerCase() === String(e.fontFamily || '').toLowerCase());
            if (font) expect.fontFamily = font;
            if (Number.isFinite(Number(e.fontSize))) expect.fontSize = Number(e.fontSize);
            if (expandHex(e.fill)) expect.fill = expandHex(e.fill);
            for (const k of ['x', 'y']) if (Number.isFinite(Number(e[k]))) expect[k] = Number(e[k]);
            items.push({ id: `t${++n}`, kind: 'text', must: true, target: { text: words }, expect, quote, source: 'model' });
        }
    }
    return { ...checklist, items };
}

export default { buildChecklist, mergeModelItems, showsWords, KNOWN_FONTS };
