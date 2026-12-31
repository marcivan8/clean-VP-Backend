/**
 * client/src/design-studio/imageBackgroundRemoval.js
 *
 * Precision semantic background removal for design images and photos.
 *
 * Hybrid pipeline:
 * 1. On-device semantic person/subject segmentation using Google MediaPipe
 *    Selfie Multiclass (hair, face, skin, clothes, accessories).
 * 2. High-speed edge-connected contour flood-fill fallback for non-human objects
 *    or when ML vision bundle is unreachable.
 *
 * Runs 100% locally in browser memory with zero server latency.
 */

import { refineCutout, processingSize } from './maskRefine.js';

const TASKS_VERSION = '0.10.17';
const VENDOR_BASE = `/vendor/mediapipe/tasks-vision/${TASKS_VERSION}`;
const TASKS_URL_MIRRORS = [`${VENDOR_BASE}/vision_bundle.mjs`];
const WASM_URL_MIRRORS = [`${VENDOR_BASE}/wasm`];
const MODEL_URL = '/vendor/mediapipe/models/selfie_multiclass_256x256.tflite';

let _imageSegmenterPromise = null;

/**
 * Initializes and caches the MediaPipe ImageSegmenter instance.
 */
async function getOrInitImageSegmenter() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    if (_imageSegmenterPromise) return _imageSegmenterPromise;

    _imageSegmenterPromise = (async () => {
        let vision = null;
        for (const url of TASKS_URL_MIRRORS) {
            try {
                vision = await import(/* @vite-ignore */ url);
                if (vision) break;
            } catch (_) {}
        }
        if (!vision) return null;

        let fileset = null;
        for (const url of WASM_URL_MIRRORS) {
            try {
                fileset = await vision.FilesetResolver.forVisionTasks(url);
                if (fileset) break;
            } catch (_) {}
        }
        if (!fileset) return null;

        const make = delegate => vision.ImageSegmenter.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: MODEL_URL, delegate },
            runningMode: 'IMAGE',
            outputCategoryMask: true,
            outputConfidenceMasks: true,
        });

        try {
            return await make('GPU');
        } catch (_) {
            try {
                return await make('CPU');
            } catch (_) {
                return null;
            }
        }
    })().catch(() => null);

    return _imageSegmenterPromise;
}

/**
 * Segments person/subject from an image using MediaPipe semantic segmentation.
 *
 * @param {HTMLImageElement} img
 * @returns {Promise<string|null>} Data URL or null if failed / non-human
 */
async function segmentWithMediaPipe(img, options = {}) {
    try {
        const segmenter = await getOrInitImageSegmenter();
        if (!segmenter) return null;

        const result = segmenter.segment(img);
        if (!result || !result.categoryMask) return null;

        const categoryMask = result.categoryMask;
        const confidenceMasks = result.confidenceMasks || [];
        const maskW = categoryMask?.width || confidenceMasks[0]?.width;
        const maskH = categoryMask?.height || confidenceMasks[0]?.height;
        if (!maskW || !maskH) return null;
        const maskData = categoryMask?.getAsUint8Array?.() || null;
        const confidenceData = confidenceMasks.map(mask => mask.getAsFloat32Array?.() || null);
        const intensity = Math.max(0, Math.min(100, Number(options.intensity ?? 55)));
        // Higher intensity removes more uncertain edge/background pixels.
        const threshold = 0.18 + (intensity / 100) * 0.38;

        let personPixels = 0;
        for (let i = 0; i < maskData.length; i++) {
            const confidence = confidenceData.length > 1 && confidenceData.some(Boolean)
                ? confidenceData.slice(1).reduce((sum, mask) => sum + (mask?.[i] || 0), 0)
                : (maskData?.[i] > 0 ? 1 : 0);
            if (confidence >= threshold) personPixels++;
        }

        // If no significant person detected (< 0.8% of pixels), fall back to contour flood-fill
        if (personPixels < (maskW * maskH * 0.008)) {
            return null;
        }

        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = maskW;
        maskCanvas.height = maskH;
        const mCtx = maskCanvas.getContext('2d');
        if (!mCtx) return null;

        const maskImgData = mCtx.createImageData(maskW, maskH);
        const d = maskImgData.data;

        for (let i = 0; i < maskData.length; i++) {
            const foregroundConfidence = confidenceData.length > 1 && confidenceData.some(Boolean)
                ? Math.min(1, confidenceData.slice(1).reduce((sum, mask) => sum + (mask?.[i] || 0), 0))
                : (maskData?.[i] > 0 ? 1 : 0);
            const alpha = Math.max(0, Math.min(1, (foregroundConfidence - (threshold - 0.13)) / 0.26));
            const pIdx = i * 4;
            d[pIdx] = 255;
            d[pIdx + 1] = 255;
            d[pIdx + 2] = 255;
            d[pIdx + 3] = Math.round(alpha * 255);
        }
        mCtx.putImageData(maskImgData, 0, 0);

        // Render composite onto destination canvas with bilinear edge feathering
        const finalCanvas = document.createElement('canvas');
        const finalW = img.naturalWidth || img.width || 800;
        const finalH = img.naturalHeight || img.height || 600;
        finalCanvas.width = finalW;
        finalCanvas.height = finalH;
        const fCtx = finalCanvas.getContext('2d');
        if (!fCtx) return null;

        fCtx.drawImage(img, 0, 0, finalW, finalH);
        fCtx.globalCompositeOperation = 'destination-in';
        fCtx.drawImage(maskCanvas, 0, 0, finalW, finalH);
        fCtx.globalCompositeOperation = 'source-over';

        return finalCanvas.toDataURL('image/png');
    } catch (err) {
        console.warn('[imageBackgroundRemoval] MediaPipe segmentation fallback triggered:', err?.message);
        console.warn('[DesignStudio] Could not load the app-hosted MediaPipe runtime.');
        return null;
    }
}

/**
 * Computes color distance in RGB space.
 */
function colorDistance(r1, g1, b1, r2, g2, b2) {
    const dr = r1 - r2;
    const dg = g1 - g2;
    const db = b1 - b2;
    return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Edge-connected flood fill fallback for non-human objects and offline mode.
 */
function fallbackFloodFillRemoval(img, options = {}) {
    const maxDim = options.maxDimension || 1200;
    let w = img.naturalWidth || img.width || 800;
    let h = img.naturalHeight || img.height || 600;

    if (w > maxDim || h > maxDim) {
        if (w > h) {
            h = Math.round((h * maxDim) / w);
            w = maxDim;
        } else {
            w = Math.round((w * maxDim) / h);
            h = maxDim;
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return img.src;

    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;

    // Sample perimeter border colors
    const samples = [];
    const samplePts = [
        [0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1],
        [Math.floor(w / 2), 0], [0, Math.floor(h / 2)],
        [w - 1, Math.floor(h / 2)], [Math.floor(w / 2), h - 1]
    ];

    for (const [sx, sy] of samplePts) {
        const idx = (sy * w + sx) * 4;
        samples.push({ r: data[idx], g: data[idx + 1], b: data[idx + 2] });
    }

    const avgBg = samples.reduce(
        (acc, c) => ({ r: acc.r + c.r / samples.length, g: acc.g + c.g / samples.length, b: acc.b + c.b / samples.length }),
        { r: 0, g: 0, b: 0 }
    );

    const intensity = Math.max(0, Math.min(100, Number(options.intensity ?? 55)));
    const tolerance = options.tolerance ?? (20 + intensity * 0.5);
    const feather = options.feather ?? 16;
    const visited = new Uint8Array(w * h);
    const queue = [];

    // Seed BFS flood-fill from all 4 borders
    for (let x = 0; x < w; x++) {
        queue.push(x, 0);
        queue.push(x, h - 1);
        visited[x] = 1;
        visited[(h - 1) * w + x] = 1;
    }
    for (let y = 0; y < h; y++) {
        queue.push(0, y);
        queue.push(w - 1, y);
        visited[y * w] = 1;
        visited[y * w + (w - 1)] = 1;
    }

    let head = 0;
    while (head < queue.length) {
        const cx = queue[head++];
        const cy = queue[head++];
        const cIdx = (cy * w + cx) * 4;

        const dist = colorDistance(data[cIdx], data[cIdx + 1], data[cIdx + 2], avgBg.r, avgBg.g, avgBg.b);

        if (dist < tolerance + feather) {
            if (dist <= tolerance) {
                data[cIdx + 3] = 0;
            } else {
                const alphaRatio = (dist - tolerance) / feather;
                data[cIdx + 3] = Math.min(data[cIdx + 3], Math.round(alphaRatio * 255));
            }

            const neighbors = [
                [cx + 1, cy], [cx - 1, cy],
                [cx, cy + 1], [cx, cy - 1]
            ];

            for (const [nx, ny] of neighbors) {
                if (nx >= 0 && nx < w && ny >= 0 && ny < h) {
                    const nPos = ny * w + nx;
                    if (!visited[nPos]) {
                        visited[nPos] = 1;
                        const nIdx = nPos * 4;
                        const nDist = colorDistance(data[nIdx], data[nIdx + 1], data[nIdx + 2], avgBg.r, avgBg.g, avgBg.b);
                        if (nDist < tolerance + feather) {
                            queue.push(nx, ny);
                        }
                    }
                }
            }
        }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png');
}

/**
 * Removes background from an image source with person & object awareness.
 *
 * @param {string} src - The image URL or data URL
 * @param {object} [options] - Configuration options
 * @returns {Promise<string>} Transparent PNG data URL
 */
function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = (err) => reject(new Error(`Failed to load image for background removal: ${err?.message || 'Network/CORS error'}`));
        img.src = src;
    });
}

/** The model's rough cutout (MediaPipe for people, flood fill otherwise), as a data URL. */
async function roughCutout(img, options) {
    try {
        const mpResult = await segmentWithMediaPipe(img, options);
        if (mpResult) return mpResult;
    } catch { /* fall through to the flood fill */ }
    return fallbackFloodFillRemoval(img, options);
}

function pixelsOf(source, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h).data;
}

/** A mask as a PNG data URL (white, with the mask as transparency), so it can be saved and edited. */
export function maskToDataUrl(alpha, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const out = ctx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
        out.data[i * 4] = 255; out.data[i * 4 + 1] = 255; out.data[i * 4 + 2] = 255;
        out.data[i * 4 + 3] = Math.round(Math.max(0, Math.min(1, alpha[i])) * 255);
    }
    ctx.putImageData(out, 0, 0);
    return canvas.toDataURL('image/png');
}

/** RGBA pixels as a PNG data URL. */
export function rgbaToDataUrl(rgba, w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const out = ctx.createImageData(w, h);
    out.data.set(rgba);
    ctx.putImageData(out, 0, 0);
    return canvas.toDataURL('image/png');
}

/** Load an image (photo or saved mask) and return its pixels at a given size. */
export async function loadPixels(src, w, h) {
    const img = await loadImage(src);
    return pixelsOf(img, w, h);
}

/**
 * R191: background removal with clean edges, and the mask kept for the brush.
 * 1. rough cutout from the on-device model (unchanged)
 * 2. at up to 2048 px: drop specks, fill holes, soft colour-matched edges for
 *    hair and fur, and remove the old background's colour from those edges
 *    (design-studio/maskRefine.js)
 * Runs entirely in the browser: no upload, no per-image cost.
 *
 * @returns {Promise<{ dataUrl: string, maskDataUrl: string, width: number, height: number, refined: boolean, stats: object|null }>}
 */
export async function removeBackgroundWithMask(src, options = {}) {
    if (!src) throw new Error('No image source provided for background removal.');
    const img = await loadImage(src);
    const rough = await roughCutout(img, options);
    const naturalW = img.naturalWidth || img.width || 800;
    const naturalH = img.naturalHeight || img.height || 600;
    const { w, h } = processingSize(naturalW, naturalH);
    const roughImg = await loadImage(rough);
    const photo = pixelsOf(img, w, h);
    const roughPx = pixelsOf(roughImg, w, h);
    const alpha = new Float32Array(w * h);
    for (let i = 0; i < alpha.length; i++) alpha[i] = roughPx[i * 4 + 3] / 255;
    if (options.refine === false) {
        return { dataUrl: rough, maskDataUrl: maskToDataUrl(alpha, w, h), width: w, height: h, refined: false, stats: null };
    }
    try {
        const result = refineCutout(photo, alpha, w, h);
        return { dataUrl: rgbaToDataUrl(result.rgba, w, h), maskDataUrl: maskToDataUrl(result.alpha, w, h), width: w, height: h, refined: true, stats: result.stats };
    } catch (err) {
        // Refinement is an improvement, never a reason to fail: keep the model's cutout.
        console.warn('[imageBackgroundRemoval] edge refinement failed, using the rough cutout:', err?.message);
        return { dataUrl: rough, maskDataUrl: maskToDataUrl(alpha, w, h), width: w, height: h, refined: false, stats: null };
    }
}

/** Same as before for existing callers (video editor, Background panel): a cutout data URL, now refined. */
export async function removeBackgroundFromImage(src, options = {}) {
    const { dataUrl } = await removeBackgroundWithMask(src, options);
    return dataUrl;
}
