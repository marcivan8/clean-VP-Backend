/**
 * design-studio/maskRefine.js — R191 cutout quality.
 *
 * Pure, DOM-free post-processing for a background-removal mask, so it runs in
 * the browser (no server, no per-image cost) and in Node tests alike.
 *
 *   cleanupMask     drop stray specks, fill small holes inside the subject
 *   refineEdges     soft edges that follow the photo: a guided filter
 *                   (He, Sun & Tang) with the image as guide, applied only in
 *                   the uncertain band around the edge, so hair and fur get
 *                   partial transparency while the solid inside stays solid
 *   decontaminate   remove the old background's colour from edge pixels
 *                   (I = aF + (1-a)B, solved for F with a local B estimate)
 *   paintStroke     the Erase / Restore brush, soft-edged, in mask space
 *   composeCutout   original pixels + alpha -> RGBA cutout
 *
 * All masks are Float32Array of 0..1, row-major, one value per pixel.
 * Images are RGBA Uint8ClampedArray / Uint8Array (canvas ImageData layout).
 */

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Summed-area table of a Float32Array, (w+1)x(h+1). */
function integral(src, w, h) {
    const W = w + 1;
    const out = new Float64Array(W * (h + 1));
    for (let y = 0; y < h; y++) {
        let row = 0;
        for (let x = 0; x < w; x++) {
            row += src[y * w + x];
            out[(y + 1) * W + x + 1] = out[y * W + x + 1] + row;
        }
    }
    return out;
}

/** Mean over a (2r+1)^2 window, clipped at the borders (box filter in O(N)). */
function boxMean(src, w, h, r) {
    const S = integral(src, w, h);
    const W = w + 1;
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
        for (let x = 0; x < w; x++) {
            const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
            const sum = S[(y1 + 1) * W + x1 + 1] - S[y0 * W + x1 + 1] - S[(y1 + 1) * W + x0] + S[y0 * W + x0];
            out[y * w + x] = sum / ((x1 - x0 + 1) * (y1 - y0 + 1));
        }
    }
    return out;
}

/** Luminance 0..1 of an RGBA buffer. */
export function luminance(rgba, w, h) {
    const out = new Float32Array(w * h);
    for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = (0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]) / 255;
    return out;
}

/** Alpha channel of an RGBA buffer as a 0..1 mask. */
export function alphaFromRgba(rgba, w, h) {
    const out = new Float32Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + 3] / 255;
    return out;
}

/**
 * Label 4-connected regions of `inside` (Uint8Array 0/1). Returns labels
 * (Int32Array, 0 = not inside) and per-label { area, touchesBorder }.
 */
function components(inside, w, h) {
    const labels = new Int32Array(w * h);
    const info = [null];
    const stack = new Int32Array(w * h);
    let next = 1;
    for (let start = 0; start < inside.length; start++) {
        if (!inside[start] || labels[start]) continue;
        let top = 0, area = 0, border = false;
        stack[top++] = start; labels[start] = next;
        while (top > 0) {
            const i = stack[--top];
            area++;
            const x = i % w, y = (i / w) | 0;
            if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
            if (x > 0 && inside[i - 1] && !labels[i - 1]) { labels[i - 1] = next; stack[top++] = i - 1; }
            if (x < w - 1 && inside[i + 1] && !labels[i + 1]) { labels[i + 1] = next; stack[top++] = i + 1; }
            if (y > 0 && inside[i - w] && !labels[i - w]) { labels[i - w] = next; stack[top++] = i - w; }
            if (y < h - 1 && inside[i + w] && !labels[i + w]) { labels[i + w] = next; stack[top++] = i + w; }
        }
        info.push({ area, touchesBorder: border });
        next++;
    }
    return { labels, info };
}

/**
 * Remove specks and fill holes.
 * - Foreground islands smaller than `minSpeck` (fraction of the subject's
 *   largest island) are cleared: they are background noise, not subject.
 * - Background islands that do not touch the image edge and are smaller than
 *   `maxHole` (fraction of the image) are filled: a hole in a shirt, not the
 *   gap between an arm and the body (that one is large, so it stays).
 */
export function cleanupMask(alpha, w, h, { minSpeck = 0.02, maxHole = 0.004 } = {}) {
    const out = Float32Array.from(alpha);
    const fg = new Uint8Array(w * h);
    for (let i = 0; i < fg.length; i++) fg[i] = alpha[i] >= 0.5 ? 1 : 0;
    const F = components(fg, w, h);
    const largest = F.info.reduce((m, c) => (c && c.area > m ? c.area : m), 0);
    let removedSpecks = 0, filledHoles = 0;
    if (largest > 0) {
        const drop = new Uint8Array(F.info.length);
        for (let k = 1; k < F.info.length; k++) if (F.info[k].area < largest * minSpeck) { drop[k] = 1; removedSpecks++; }
        for (let i = 0; i < out.length; i++) if (drop[F.labels[i]]) out[i] = 0;
    }
    const bg = new Uint8Array(w * h);
    for (let i = 0; i < bg.length; i++) bg[i] = out[i] < 0.5 ? 1 : 0;
    const B = components(bg, w, h);
    const holeMax = w * h * maxHole;
    const fill = new Uint8Array(B.info.length);
    for (let k = 1; k < B.info.length; k++) if (!B.info[k].touchesBorder && B.info[k].area <= holeMax) { fill[k] = 1; filledHoles++; }
    for (let i = 0; i < out.length; i++) if (fill[B.labels[i]]) out[i] = 1;
    return { alpha: out, removedSpecks, filledHoles };
}

/** Pixels within `r` of the 0.5 boundary (the only place edges are re-solved). */
export function edgeBand(alpha, w, h, r) {
    const fg = new Float32Array(w * h);
    for (let i = 0; i < fg.length; i++) fg[i] = alpha[i] >= 0.5 ? 1 : 0;
    const m = boxMean(fg, w, h, r);
    const band = new Uint8Array(w * h);
    for (let i = 0; i < band.length; i++) band[i] = m[i] > 0.001 && m[i] < 0.999 ? 1 : 0;
    return band;
}

/**
 * Colour guided-filter edge refinement (He, Sun & Tang). Inside the band, alpha
 * becomes a local linear function of the pixel's RGB colour, so a strand of
 * hair whose colour differs from the background gets its own partial alpha.
 * RGB, not brightness: a red subject on a blue wall can have the same
 * brightness as the wall, and a brightness guide then cannot tell them apart.
 * Outside the band the mask is made fully solid or fully clear.
 *
 * `radius` is the filter window; `band` how far from the model's edge pixels
 * may change (hair reaches further out than a small model's mask).
 */
function colourGuidedFilter(alpha, rgba, w, h, r, eps, band) {
    const N = w * h;
    const Ir = new Float32Array(N), Ig = new Float32Array(N), Ib = new Float32Array(N);
    for (let i = 0, q = 0; i < N; i++, q += 4) { Ir[i] = rgba[q] / 255; Ig[i] = rgba[q + 1] / 255; Ib[i] = rgba[q + 2] / 255; }
    const p = alpha;
    const mul = (x, y) => { const o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = x[i] * y[i]; return o; };
    const mR = boxMean(Ir, w, h, r), mG = boxMean(Ig, w, h, r), mB = boxMean(Ib, w, h, r), mP = boxMean(p, w, h, r);
    const mRP = boxMean(mul(Ir, p), w, h, r), mGP = boxMean(mul(Ig, p), w, h, r), mBP = boxMean(mul(Ib, p), w, h, r);
    const mRR = boxMean(mul(Ir, Ir), w, h, r), mRG = boxMean(mul(Ir, Ig), w, h, r), mRB = boxMean(mul(Ir, Ib), w, h, r);
    const mGG = boxMean(mul(Ig, Ig), w, h, r), mGB = boxMean(mul(Ig, Ib), w, h, r), mBB = boxMean(mul(Ib, Ib), w, h, r);
    const aR = new Float32Array(N), aG = new Float32Array(N), aB = new Float32Array(N), bb = new Float32Array(N);
    for (let i = 0; i < N; i++) {
        const cR = mRP[i] - mR[i] * mP[i], cG = mGP[i] - mG[i] * mP[i], cB = mBP[i] - mB[i] * mP[i];
        // Covariance of the colour in the window, regularised by eps.
        const s11 = mRR[i] - mR[i] * mR[i] + eps, s12 = mRG[i] - mR[i] * mG[i], s13 = mRB[i] - mR[i] * mB[i];
        const s22 = mGG[i] - mG[i] * mG[i] + eps, s23 = mGB[i] - mG[i] * mB[i], s33 = mBB[i] - mB[i] * mB[i] + eps;
        // Inverse of the symmetric 3x3 matrix.
        const i11 = s22 * s33 - s23 * s23, i12 = s13 * s23 - s12 * s33, i13 = s12 * s23 - s13 * s22;
        const i22 = s11 * s33 - s13 * s13, i23 = s12 * s13 - s11 * s23, i33 = s11 * s22 - s12 * s12;
        const det = s11 * i11 + s12 * i12 + s13 * i13;
        const inv = det !== 0 ? 1 / det : 0;
        aR[i] = (i11 * cR + i12 * cG + i13 * cB) * inv;
        aG[i] = (i12 * cR + i22 * cG + i23 * cB) * inv;
        aB[i] = (i13 * cR + i23 * cG + i33 * cB) * inv;
        bb[i] = mP[i] - aR[i] * mR[i] - aG[i] * mG[i] - aB[i] * mB[i];
    }
    const maR = boxMean(aR, w, h, r), maG = boxMean(aG, w, h, r), maB = boxMean(aB, w, h, r), mb = boxMean(bb, w, h, r);
    const out = new Float32Array(N);
    const flat = (8 / 255) ** 2;
    for (let i = 0; i < N; i++) {
        if (!band[i]) { out[i] = alpha[i] >= 0.5 ? 1 : 0; continue; }
        // Where the photo has no colour detail there is no edge to follow, and
        // the filter would only blur: keep the input there.
        const v = (mRR[i] - mR[i] * mR[i]) + (mGG[i] - mG[i] * mG[i]) + (mBB[i] - mB[i] * mB[i]);
        const t = v / (v + flat);
        out[i] = clamp01(t * (maR[i] * Ir[i] + maG[i] * Ig[i] + maB[i] * Ib[i] + mb[i]) + (1 - t) * alpha[i]);
    }
    return out;
}

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7071, 0.7071], [-0.7071, 0.7071], [0.7071, -0.7071], [-0.7071, -0.7071]];

/**
 * Soft edges, trimap style with shared sampling (after Gastal & Oliveira).
 *
 * The band around the model's edge is treated as UNKNOWN. For each band pixel
 * we walk outward in 8 directions to the first confident subject pixel and the
 * first confident background pixel, giving up to 8 real colours of each. The
 * (subject, background) pair that best explains this pixel's colour as a mix
 * of the two gives its alpha. Real colours, not local averages: a dark-hair /
 * light-face / dark-wall neighbourhood has no meaningful average colour.
 *
 * The colour estimate is trusted only as far as it explains the pixel (small
 * residual) and the two colours are distinct; otherwise the model's value is
 * kept. Turning model-background into subject needs a near-perfect match, so
 * a background patch that merely resembles the subject is not pulled in.
 * The colour guided filter then removes noise while following the photo.
 */
export function refineEdges(alpha, rgba, w, h, { radius, eps = 1e-4, band: bandRadius } = {}) {
    const N = w * h;
    const br = Math.max(2, Math.round(bandRadius ?? Math.max(w, h) / 120));
    const r = Math.max(1, Math.round(radius ?? br / 2));
    const band = edgeBand(alpha, w, h, br);
    const known = new Int8Array(N); // 1 subject, -1 background, 0 unknown
    for (let i = 0; i < N; i++) if (!band[i]) known[i] = alpha[i] >= 0.5 ? 1 : -1;
    const maxDist = br * 3;
    const raw = new Float32Array(N);
    const F = new Float32Array(24), B = new Float32Array(24);
    for (let i = 0; i < N; i++) {
        if (!band[i]) { raw[i] = known[i] === 1 ? 1 : 0; continue; }
        const x = i % w, y = (i / w) | 0;
        let nf = 0, nb = 0;
        for (const [dx, dy] of DIRS) {
            let gotF = false, gotB = false;
            for (let d = 1; d <= maxDist && !(gotF && gotB); d += 1) {
                const xx = Math.round(x + dx * d), yy = Math.round(y + dy * d);
                if (xx < 0 || yy < 0 || xx >= w || yy >= h) break;
                const j = yy * w + xx, k = known[j];
                if (k === 1 && !gotF) { F[nf * 3] = rgba[j * 4]; F[nf * 3 + 1] = rgba[j * 4 + 1]; F[nf * 3 + 2] = rgba[j * 4 + 2]; nf++; gotF = true; }
                else if (k === -1 && !gotB) { B[nb * 3] = rgba[j * 4]; B[nb * 3 + 1] = rgba[j * 4 + 1]; B[nb * 3 + 2] = rgba[j * 4 + 2]; nb++; gotB = true; }
            }
        }
        const model = alpha[i];
        if (nf === 0 || nb === 0) { raw[i] = model; continue; }
        const Ir = rgba[i * 4], Ig = rgba[i * 4 + 1], Ib = rgba[i * 4 + 2];
        let best = Infinity, bestA = model, bestLen = 0;
        for (let f = 0; f < nf; f++) {
            for (let g = 0; g < nb; g++) {
                const fr = F[f * 3], fg = F[f * 3 + 1], fb = F[f * 3 + 2];
                const gr = B[g * 3], gg = B[g * 3 + 1], gb = B[g * 3 + 2];
                const dr = fr - gr, dg = fg - gg, db = fb - gb;
                const len = dr * dr + dg * dg + db * db;
                if (len < 900) continue; // under ~30 levels apart: colour can't separate them
                const a = clamp01(((Ir - gr) * dr + (Ig - gg) * dg + (Ib - gb) * db) / len);
                const er = Ir - (gr + a * dr), eg = Ig - (gg + a * dg), eb = Ib - (gb + a * db);
                const res = Math.sqrt((er * er + eg * eg + eb * eb) / len); // residual relative to the F-B distance
                if (res < best) { best = res; bestA = a; bestLen = len; }
            }
        }
        if (!Number.isFinite(best)) { raw[i] = model; continue; }
        // Confidence: good fit and well-separated colours.
        let conf = Math.max(0, 1 - best / 0.2) * Math.min(1, bestLen / 6400);
        // Pulling a pixel the model called background INTO the subject needs a
        // near-perfect fit (hair strands), not just a plausible one.
        if (model < 0.2 && bestA > 0.5 && best > 0.06) conf = 0;
        raw[i] = model * (1 - conf) + bestA * conf;
    }
    return colourGuidedFilter(raw, rgba, w, h, r, eps, band);
}

/**
 * Remove the old background's colour from semi-transparent edge pixels. For
 * each edge pixel, B is the local mean of nearly-clear pixels and F is solved
 * from I = aF + (1-a)B; where no background is near, the local mean of solid
 * subject pixels is used instead. Writes the corrected colour into a copy.
 */
export function decontaminate(rgba, alpha, w, h, { radius } = {}) {
    const r = Math.max(2, Math.round(radius ?? Math.max(w, h) / 120));
    const out = new Uint8ClampedArray(rgba);
    const isBg = new Float32Array(w * h), isFg = new Float32Array(w * h);
    for (let i = 0; i < isBg.length; i++) { isBg[i] = alpha[i] < 0.1 ? 1 : 0; isFg[i] = alpha[i] > 0.9 ? 1 : 0; }
    const nBg = boxMean(isBg, w, h, r), nFg = boxMean(isFg, w, h, r);
    for (let c = 0; c < 3; c++) {
        const ch = new Float32Array(w * h);
        const chBg = new Float32Array(w * h), chFg = new Float32Array(w * h);
        for (let i = 0; i < ch.length; i++) { ch[i] = rgba[i * 4 + c]; chBg[i] = ch[i] * isBg[i]; chFg[i] = ch[i] * isFg[i]; }
        const sBg = boxMean(chBg, w, h, r), sFg = boxMean(chFg, w, h, r);
        for (let i = 0; i < ch.length; i++) {
            const al = alpha[i];
            if (al <= 0.02 || al >= 0.98) continue;
            let F;
            if (nBg[i] > 0) {
                const B = sBg[i] / nBg[i];
                F = (ch[i] - (1 - al) * B) / al;
            } else if (nFg[i] > 0) {
                F = sFg[i] / nFg[i];
            } else continue;
            // Blend towards the solved colour as transparency grows: nearly
            // solid pixels barely move, faint hair takes the solved colour.
            const t = 1 - al;
            out[i * 4 + c] = Math.round(ch[i] * (1 - t) + Math.max(0, Math.min(255, F)) * t);
        }
    }
    return out;
}

/**
 * One brush stroke on the mask. `points` in mask pixels, `radius` in pixels,
 * `hardness` 0..1 (1 = hard edge), `mode` 'erase' | 'restore'.
 * Returns the changed bounding box (or null) so callers re-refine only there.
 */
export function paintStroke(alpha, w, h, points, { radius = 20, hardness = 0.6, mode = 'erase' } = {}) {
    if (!Array.isArray(points) || points.length === 0) return null;
    const R = Math.max(1, radius);
    const inner = R * Math.max(0, Math.min(1, hardness));
    const target = mode === 'restore' ? 1 : 0;
    // Densify so a fast drag leaves no gaps between samples.
    const pts = [];
    for (let k = 0; k < points.length; k++) {
        const a = points[k], b = points[k + 1];
        pts.push(a);
        if (!b) break;
        const d = Math.hypot(b.x - a.x, b.y - a.y), step = Math.max(1, R / 3);
        for (let s = step; s < d; s += step) pts.push({ x: a.x + (b.x - a.x) * (s / d), y: a.y + (b.y - a.y) * (s / d) });
    }
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (const pt of pts) {
        const cx = pt.x, cy = pt.y;
        const ax = Math.max(0, Math.floor(cx - R)), bx = Math.min(w - 1, Math.ceil(cx + R));
        const ay = Math.max(0, Math.floor(cy - R)), by = Math.min(h - 1, Math.ceil(cy + R));
        for (let y = ay; y <= by; y++) {
            for (let x = ax; x <= bx; x++) {
                const d = Math.hypot(x - cx, y - cy);
                if (d > R) continue;
                const strength = d <= inner ? 1 : 1 - (d - inner) / Math.max(1e-6, R - inner);
                const i = y * w + x;
                const next = alpha[i] + (target - alpha[i]) * strength;
                alpha[i] = target === 1 ? Math.max(alpha[i], next) : Math.min(alpha[i], next);
            }
        }
        x0 = Math.min(x0, ax); y0 = Math.min(y0, ay); x1 = Math.max(x1, bx); y1 = Math.max(y1, by);
    }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** Original pixels with the mask as transparency. */
export function composeCutout(rgba, alpha, w, h) {
    const out = new Uint8ClampedArray(rgba);
    for (let i = 0; i < w * h; i++) out[i * 4 + 3] = Math.round(clamp01(alpha[i]) * 255);
    return out;
}

/**
 * The full automatic pass: cleanup, edge refinement, colour fix.
 * @returns {{ alpha: Float32Array, rgba: Uint8ClampedArray, stats: object }}
 */
export function refineCutout(rgba, alpha, w, h, opts = {}) {
    const cleaned = cleanupMask(alpha, w, h, opts);
    const soft = refineEdges(cleaned.alpha, rgba, w, h, opts);
    const colour = decontaminate(rgba, soft, w, h, opts);
    return {
        alpha: soft,
        rgba: composeCutout(colour, soft, w, h),
        stats: { removedSpecks: cleaned.removedSpecks, filledHoles: cleaned.filledHoles },
    };
}

/** Longest side used for refinement: sharp enough for a 4:5 post, fast enough to stay interactive. */
export const REFINE_MAX_SIDE = 2048;
export function processingSize(w, h, max = REFINE_MAX_SIDE) {
    const s = Math.min(1, max / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}
