/**
 * carouselRequest.js — ROKA builds a carousel from a chat request, with the
 * user's pictures.
 *
 * Pure parts (tested in node): spotting a carousel request, reading its slide
 * count, deciding whether there are enough pictures, the wording when there
 * are not. Browser parts (canvas, video): gathering and shrinking pictures.
 *
 * Where pictures come from:
 *   - Design Studio uploads (the Studio Media list): always.
 *   - Photos in the video editor's media bin: always.
 *   - Still frames from the bin's video clips: ONLY when the request came from
 *     the editor's ROKA chat (Marc's rule: a Design Studio chat request never
 *     samples video).
 * Every slide but the last (the call to action) takes one picture. When there
 * are fewer pictures than that, ROKA asks before building, unless the request
 * neither mentions pictures nor has any available (then it stays text-only,
 * as before).
 */
import { isReferenceAsset } from '../utils/assetRoles.js';
import { buildOriginalVideoUrl, buildVideoUrls } from '../utils/captureProjectThumbnail.js';
import { captureSourceFrameCandidates } from './sourceFrameCapture.js';
import { withoutQuoted } from './quotedText.js';

export const CAROUSEL_MIN_SLIDES = 3;
export const CAROUSEL_MAX_SLIDES = 10;
export const MAX_CAROUSEL_IMAGES = 16;
const MAX_FRAMES = 8;
const FRAMES_PER_VIDEO = 3;

// Quoted copy never decides anything: "make the text 'Thumbnails, carousels
// and calendar'" is not a carousel request.
const fold = text => withoutQuoted(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** "Make a carousel about…", "a 5-slide post for LinkedIn", French too. */
export function isCarouselRequest(text) {
    const t = fold(text);
    if (/\bcarr?ousels?\b/.test(t)) return true;
    return /\b(?:\d+|three|four|five|six|seven|eight|nine|ten|trois|quatre|cinq|six|sept|huit|neuf|dix)[\s-]*(?:slides?|diapos?(?:itives?)?)\b/.test(t)
        && /\b(?:instagram|linkedin|post|publication|social|carr?ousel|swipe)\b/.test(t);
}

const NUMBER_WORDS = { three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, trois: 3, quatre: 4, cinq: 5, sept: 7, huit: 8, neuf: 9, dix: 10 };

/** The slide count the request asks for, clamped to 3–10; 6 when it says nothing. */
export function slideCountFromText(text, fallback = 6) {
    const t = fold(text);
    const m = t.match(/\b(\d+|three|four|five|six|seven|eight|nine|ten|trois|quatre|cinq|sept|huit|neuf|dix)[\s-]*(?:slides?|diapos?(?:itives?)?|pages?)\b/);
    const n = m ? (Number(m[1]) || NUMBER_WORDS[m[1]]) : fallback;
    return Math.max(CAROUSEL_MIN_SLIDES, Math.min(CAROUSEL_MAX_SLIDES, Math.round(n) || fallback));
}

/** True when the request talks about using pictures. */
export function wantsImages(text) {
    return /\b(?:images?|photos?|pictures?|pics|visuals?|uploads?|uploaded|assets?|media|frames?|stills?|screenshots?|visuels?|medias?|captures?)\b/.test(fold(text));
}

/**
 * Enough pictures? Every slide except the last needs one.
 * @returns {{ needed:number, have:number, missing:number, ask:boolean, useImages:boolean, fewerSlides:number|null }}
 */
export function planCarouselImages({ slideCount, have, wanted }) {
    const needed = Math.max(0, slideCount - 1);
    const count = Math.max(0, Math.floor(Number(have) || 0));
    const missing = Math.max(0, needed - count);
    const useImages = count > 0 || !!wanted;
    const fewer = count + 1;
    return {
        needed,
        have: count,
        missing,
        useImages,
        ask: useImages && missing > 0,
        fewerSlides: fewer >= CAROUSEL_MIN_SLIDES && fewer < slideCount ? fewer : null,
    };
}

/** ROKA's question when pictures are missing. */
export function missingImagesMessage(plan, { slideCount }) {
    const have = plan.have === 0 ? 'no pictures yet' : `${plan.have} picture${plan.have === 1 ? '' : 's'}`;
    const lines = [
        `A ${slideCount}-slide carousel needs ${plan.needed} pictures (one per slide, the last slide stays text-only), and I have ${have}.`,
        `Upload ${plan.missing} more${plan.fewerSlides ? `, make ${plan.fewerSlides} slides instead` : ''}, or continue and I'll leave the rest of the slides without a picture.`,
    ];
    return lines.join(' ');
}

export function missingImagesActions(plan) {
    return [
        { id: 'upload', label: `Upload ${plan.missing} more` },
        ...(plan.fewerSlides ? [{ id: 'fewer', label: `Make ${plan.fewerSlides} slides` }] : []),
        { id: 'continue', label: 'Continue anyway' },
    ];
}

/** Pictures already available without sampling video (pure). */
export function listCarouselPictures({ studioMedia = [], timelineAssets = [] } = {}) {
    const out = [];
    for (const m of Array.isArray(studioMedia) ? studioMedia : []) {
        if (m?.id && m.url && String(m.type || 'image') === 'image') out.push({ id: m.id, name: m.name || '', kind: m.origin === 'design-studio-source-frame' ? 'frame' : 'upload', url: m.url, analysis: m.analysis || null, inStudio: true });
    }
    const already = new Set(out.map(p => p.id));
    for (const a of Array.isArray(timelineAssets) ? timelineAssets : []) {
        const id = `bin-${a?.id}`;
        if (!a?.id || already.has(id) || String(a.type || '').toLowerCase() !== 'image' || isReferenceAsset(a)) continue;
        const url = a.url || a.thumbnailUrl || a.proxyUrl || a.sourceUrl;
        if (url) out.push({ id, name: a.name || '', kind: 'photo', url, analysis: a.designAnalysis || null, inStudio: false });
    }
    return out.slice(0, MAX_CAROUSEL_IMAGES);
}

/** Video clips in the bin that still frames can be taken from (pure). */
export function listFrameSources(timelineAssets = []) {
    return (Array.isArray(timelineAssets) ? timelineAssets : [])
        .filter(a => a?.id && String(a.type || '').toLowerCase() === 'video' && !isReferenceAsset(a));
}

/** How many still frames video clips could give, before sampling (pure). */
export function framesAvailable(timelineAssets = []) {
    return Math.min(MAX_FRAMES, listFrameSources(timelineAssets).length * FRAMES_PER_VIDEO);
}

/** An image URL redrawn as a JPEG data URL no larger than `maxEdge` (browser). */
export async function shrinkImage(url, maxEdge = 512, quality = 0.82) {
    if (typeof document === 'undefined' || !url) return null;
    try {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.decoding = 'async';
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('timeout')), 12000);
            img.onload = () => { clearTimeout(timer); resolve(); };
            img.onerror = () => { clearTimeout(timer); reject(new Error('load')); };
            img.src = url;
        });
        const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        canvas.height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', quality);
    } catch {
        return null;
    }
}

/** The clearest still frames from the bin's video clips (browser, editor requests only). */
export async function sampleVideoFrames(timelineAssets = [], limit = MAX_FRAMES) {
    const frames = [];
    for (const asset of listFrameSources(timelineAssets)) {
        if (frames.length >= limit) break;
        const urls = [...new Set([buildOriginalVideoUrl(asset), ...buildVideoUrls(asset)].filter(Boolean))];
        let candidates = [];
        for (const url of urls) {
            try { candidates = await captureSourceFrameCandidates(url, { start: 0, duration: Number(asset.duration) || 0 }); } catch { candidates = []; }
            if (candidates.length) break;
        }
        const best = [...candidates].sort((a, b) => b.clarity - a.clarity).slice(0, FRAMES_PER_VIDEO)
            .sort((a, b) => a.time - b.time);
        for (const frame of best) {
            if (frames.length >= limit) break;
            const t = Math.round(frame.time);
            frames.push({
                id: `frame-${asset.id}-${t}`,
                name: `${asset.name || 'Video'} · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`,
                kind: 'frame',
                url: frame.image,
                analysis: null,
                inStudio: false,
                sourceTime: frame.time,
            });
        }
    }
    return frames;
}
