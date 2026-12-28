/**
 * design-studio/carousel.js — R190 social-media carousels.
 *
 * A carousel is a design with several PAGES (slides) that share one format.
 * The editor keeps editing ONE layer list (the active page), exactly as before;
 * this module holds everything page-shaped around it, all pure so it can be
 * tested without a browser:
 *
 *   - page list helpers (add, duplicate, delete, move, normalise a saved list)
 *   - turning the /api/ai/design-carousel answer into pages: each slide is the
 *     cover or inner-slide TEMPLATE with that slide's copy substituted into the
 *     operations BEFORE they are applied, so text boxes are sized for the real
 *     words (applyDesignOperations fits text bounds when a layer is added)
 *   - export packaging: numbered PNGs in a ZIP, and a PDF (one slide per page,
 *     the format LinkedIn accepts as a document carousel)
 */
import { zipSync } from 'fflate';
import { applyDesignOperations } from './designOperations.js';

export const MAX_PAGES = 20;
export const CAROUSEL_SLIDE_RANGE = { min: 3, max: 10 };

let seq = 0;
export const newPageId = () => `page-${Date.now().toString(36)}-${(seq++).toString(36)}`;

const blankBackground = (fill = '#0F172A') => [{ id: 'background', name: 'Background', type: 'bg', fill, visible: true, locked: false }];

/** A saved page list, repaired: always at least one page, ids unique, layers arrays. */
export function normalisePages(saved, fallbackLayers) {
    const seen = new Set();
    const list = (Array.isArray(saved) ? saved : [])
        .filter(p => p && Array.isArray(p.layers))
        .slice(0, MAX_PAGES)
        .map((p, i) => {
            let id = String(p.id || '') || newPageId();
            if (seen.has(id)) id = newPageId();
            seen.add(id);
            return { id, name: String(p.name || `Slide ${i + 1}`).slice(0, 40), layers: p.layers };
        });
    if (list.length > 0) return list;
    return [{ id: 'page-1', name: 'Slide 1', layers: Array.isArray(fallbackLayers) && fallbackLayers.length ? fallbackLayers : blankBackground() }];
}

/** Write the live layers of the active page back into the list (the save shape). */
export function withActiveLayers(pages, activeId, layers) {
    return pages.map(p => (p.id === activeId ? { ...p, layers } : p));
}

/** A new empty slide after `afterId`, keeping the current background so the series matches. */
export function addPage(pages, afterId, { background } = {}) {
    if (pages.length >= MAX_PAGES) return { pages, id: null };
    const bg = background && background.type === 'bg' ? [{ ...background, id: 'background' }] : blankBackground();
    const page = { id: newPageId(), name: `Slide ${pages.length + 1}`, layers: bg };
    const at = Math.max(0, pages.findIndex(p => p.id === afterId)) + 1;
    return { pages: [...pages.slice(0, at), page, ...pages.slice(at)], id: page.id };
}

/** Copy of a slide, with fresh layer ids so selecting one never selects the other. */
export function duplicatePage(pages, id) {
    if (pages.length >= MAX_PAGES) return { pages, id: null };
    const i = pages.findIndex(p => p.id === id);
    if (i < 0) return { pages, id: null };
    const stamp = Date.now().toString(36);
    const copy = {
        id: newPageId(),
        name: `${pages[i].name} copy`.slice(0, 40),
        layers: pages[i].layers.map((l, k) => ({ ...l, id: l.type === 'bg' ? l.id : `${l.id}-c${stamp}${k}` })),
    };
    return { pages: [...pages.slice(0, i + 1), copy, ...pages.slice(i + 1)], id: copy.id };
}

/** Remove a slide; the last one can't be removed. Returns the slide to show next. */
export function removePage(pages, id) {
    if (pages.length <= 1) return { pages, id: pages[0]?.id ?? null };
    const i = pages.findIndex(p => p.id === id);
    if (i < 0) return { pages, id: pages[0].id };
    const next = pages.filter(p => p.id !== id);
    return { pages: next, id: next[Math.min(i, next.length - 1)].id };
}

/** Move a slide one step left (-1) or right (+1). */
export function movePage(pages, id, delta) {
    const i = pages.findIndex(p => p.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= pages.length) return pages;
    const copy = pages.slice();
    const [item] = copy.splice(i, 1);
    copy.splice(j, 0, item);
    return copy;
}

const PLACEHOLDER = /\{\{\s*(headline|body|number|total)\s*\}\}/g;

/**
 * The template operations with one slide's copy filled in. Unused body lines
 * are dropped. The {{image}} slot of an image layer takes the slide's picture
 * (`values.image`, a media id); a slide without one loses that layer.
 */
export function fillTemplate(operations, values) {
    return (Array.isArray(operations) ? operations : []).map(op => {
        if (op?.op === 'add_layer' && op.layer?.type === 'image' && op.layer.mediaId === '{{image}}') {
            return values?.image ? { ...op, layer: { ...op.layer, mediaId: values.image } } : null;
        }
        if (op?.op !== 'add_layer' || op.layer?.type !== 'text' || typeof op.layer.text !== 'string') return op;
        const raw = op.layer.text;
        if (!PLACEHOLDER.test(raw)) { PLACEHOLDER.lastIndex = 0; return op; }
        PLACEHOLDER.lastIndex = 0;
        const text = raw.replace(PLACEHOLDER, (_, key) => String(values?.[key] ?? '')).trim();
        return text ? { ...op, layer: { ...op.layer, text } } : null;
    }).filter(Boolean);
}

/**
 * Pages from the carousel endpoint's answer.
 * @returns {{ pages: Array, skipped: Array<string> }}
 */
export function buildCarouselPages(answer, { format = {}, background = null, media = [] } = {}) {
    const slides = Array.isArray(answer?.slides) ? answer.slides : [];
    const total = slides.length;
    const skipped = [];
    // A picture is placed only if it is one of the user's media items; the
    // text-only "plain" template carries a slide that has no picture.
    const known = new Set((Array.isArray(media) ? media : []).filter(m => m?.id && m.url).map(m => m.id));
    const pages = slides.map((slide, i) => {
        const image = slide.imageId && known.has(slide.imageId) ? slide.imageId : null;
        const plain = answer?.plain?.operations;
        const template = i === 0 ? answer?.cover?.operations
            : (!image && Array.isArray(plain) && plain.length ? plain : answer?.slide?.operations);
        const ops = fillTemplate(template, { headline: slide.headline, body: slide.body, number: i + 1, total, image });
        const base = background && background.type === 'bg' ? [{ ...background, id: 'background' }] : blankBackground();
        const result = applyDesignOperations(base, ops, { format, mode: 'build', media });
        skipped.push(...result.skipped);
        return { id: newPageId(), name: i === 0 ? 'Cover' : i === total - 1 ? 'Call to action' : `Slide ${i + 1}`, layers: result.layers };
    });
    return { pages, skipped };
}

/** True when every slide got its copy (no slide is just a background). */
export function carouselLooksComplete(pages) {
    return pages.length >= CAROUSEL_SLIDE_RANGE.min
        && pages.every(p => p.layers.some(l => l.type === 'text' && String(l.text || '').trim()));
}

/** File name for slide i: zero-padded so they sort in order everywhere. */
export const slideFileName = (base, i, total, ext) => `${base}-${String(i + 1).padStart(String(total).length < 2 ? 2 : String(total).length, '0')}.${ext}`;

/** A ZIP of numbered slide images. `files` = [{ name, bytes: Uint8Array }]. */
export function zipSlides(files) {
    const entries = {};
    for (const f of files) entries[f.name] = [f.bytes, { level: 0 }]; // PNG/JPEG are already compressed
    return zipSync(entries);
}

const enc = new TextEncoder();

/**
 * A PDF with one slide per page, page size = slide size in points (1 px = 1 pt,
 * so a 1080x1350 slide is a 1080x1350 pt page). Images must be JPEG bytes:
 * PDF embeds them directly (DCTDecode), no encoder needed.
 * @param {Array<{ bytes: Uint8Array, width: number, height: number }>} slides
 * @returns {Uint8Array}
 */
export function buildSlidesPdf(slides) {
    const chunks = [];
    const offsets = [];
    let length = 0;
    const push = (data) => { const b = typeof data === 'string' ? enc.encode(data) : data; chunks.push(b); length += b.length; };
    const object = (n, body) => { offsets[n] = length; push(`${n} 0 obj\n`); for (const part of body) push(part); push('\nendobj\n'); };

    const n = slides.length;
    // 1 catalog, 2 pages, then per slide: page, image, content.
    const pageObj = i => 3 + i * 3, imageObj = i => 4 + i * 3, contentObj = i => 5 + i * 3;
    push('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n');
    object(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
    object(2, [`<< /Type /Pages /Count ${n} /Kids [${slides.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] >>`]);
    slides.forEach((s, i) => {
        const w = Math.round(s.width), h = Math.round(s.height);
        object(pageObj(i), [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im${i} ${imageObj(i)} 0 R >> >> /Contents ${contentObj(i)} 0 R >>`]);
        object(imageObj(i), [`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${s.bytes.length} >>\nstream\n`, s.bytes, '\nendstream']);
        const draw = `q ${w} 0 0 ${h} 0 0 cm /Im${i} Do Q`;
        object(contentObj(i), [`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`]);
    });
    const xref = length;
    const total = 3 + n * 3;
    push(`xref\n0 ${total}\n0000000000 65535 f \n`);
    for (let k = 1; k < total; k++) push(`${String(offsets[k]).padStart(10, '0')} 00000 n \n`);
    push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(length);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
}
