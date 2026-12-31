#!/usr/bin/env node
/**
 * R191 regression: cutout quality (cleanup, soft edges, colour fix, brush).
 *
 * Synthetic photo with a KNOWN true alpha: a red disc with thin bright "hair"
 * strands on a blue background. The input mask is what a small model gives
 * after upscaling: the right shape, but blurred, missing the strands, with a
 * stray speck and a hole. Each step must measurably move the result towards
 * the truth. Real module, no browser.
 * Run: node scripts/test_cutout_refine_r191.mjs
 */
const M = await import('../client/src/design-studio/maskRefine.js');

let passed = 0, failed = 0;
const check = (name, ok, detail) => {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`      ${detail}`); }
};

const W = 320, H = 320, cx = 160, cy = 170, R = 90;
const BG = [40, 90, 200], FG = [200, 40, 40], HAIR = [250, 210, 120];
const rgba = new Uint8ClampedArray(W * H * 4);
const truth = new Float32Array(W * H);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    let a = Math.hypot(x - cx, y - cy) <= R ? 1 : 0;
    // The top of the subject is hair (inside the model's mask, as a real
    // segmenter includes most hair); only the fine strands stick out past it.
    let col = a ? (y < cy - R * 0.55 ? HAIR : FG) : BG;
    // Hair: 1.5 px strands sticking out of the top of the disc, 10 px long.
    for (let s = -4; s <= 4; s++) {
        const hx = cx + s * 14;
        const topOfDisc = cy - Math.sqrt(Math.max(0, R * R - (hx - cx) ** 2));
        if (Math.abs(x - hx) <= 0.75 && y < topOfDisc && y > topOfDisc - 10) { a = 1; col = HAIR; }
    }
    truth[i] = a;
    rgba.set([col[0], col[1], col[2], 255], i * 4);
}
// The "model" mask: disc only (no hair), box-blurred like a 256 px upscale.
let coarse = new Float32Array(W * H);
for (let i = 0; i < coarse.length; i++) { const x = i % W, y = (i / W) | 0; coarse[i] = Math.hypot(x - cx, y - cy) <= R ? 1 : 0; }
const blur = (m, r) => { const o = new Float32Array(m.length); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let s = 0, n = 0; for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < W && yy < H) { s += m[yy * W + xx]; n++; } } o[y * W + x] = s / n; } return o; };
coarse = blur(coarse, 5);
// A speck in the background and a hole in the subject.
for (let y = 20; y < 26; y++) for (let x = 20; x < 26; x++) coarse[y * W + x] = 1;
for (let y = 165; y < 171; y++) for (let x = 155; x < 161; x++) coarse[y * W + x] = 0;

const err = (m) => { let e = 0; for (let i = 0; i < m.length; i++) e += Math.abs(m[i] - truth[i]); return e / m.length; };
const hairAlpha = (m) => { let s = 0, n = 0; for (let i = 0; i < m.length; i++) { const x = i % W, y = (i / W) | 0; if (truth[i] === 1 && Math.hypot(x - cx, y - cy) > R + 3) { s += m[i]; n++; } } return s / Math.max(1, n); };
// Pixels the model called background and truly are background: must not be pulled in.
const falseSubject = (m) => { let s = 0, n = 0; for (let i = 0; i < m.length; i++) if (truth[i] === 0) { s += m[i]; n++; } return s / n; };

console.log('cleanup');
const c = M.cleanupMask(coarse, W, H);
check('stray speck removed', c.alpha[22 * W + 22] === 0 && c.removedSpecks >= 1);
check('hole inside the subject filled', c.alpha[168 * W + 158] === 1 && c.filledHoles >= 1);
check('subject itself untouched', c.alpha[cy * W + cx - 40] === 1);

console.log('soft edges');
const refined = M.refineEdges(c.alpha, rgba, W, H, { radius: 6, band: 12 });
const e0 = err(coarse), e1 = err(c.alpha), e2 = err(refined);
check(`edge error falls: coarse ${e0.toFixed(4)} → cleaned ${e1.toFixed(4)} → refined ${e2.toFixed(4)}`, e1 < e0 && e2 < e1);
const h0 = hairAlpha(coarse), h2 = hairAlpha(refined);
check(`hair strands recovered (mean alpha ${h0.toFixed(2)} → ${h2.toFixed(2)})`, h2 > h0 + 0.15, `before ${h0} after ${h2}`);
check(`no background pulled into the subject (${falseSubject(c.alpha).toFixed(4)} → ${falseSubject(refined).toFixed(4)})`, falseSubject(refined) <= falseSubject(c.alpha) + 0.001);
check('solid inside stays solid', refined[cy * W + cx] === 1 && refined[(cy + 40) * W + cx] === 1);
check('far background stays clear', refined[5 * W + 300] === 0 && refined[300 * W + 5] === 0);
let inRange = true; for (const v of refined) if (!(v >= 0 && v <= 1)) { inRange = false; break; }
check('alpha stays within 0..1', inRange);

// Same photo with strong per-pixel noise (±30 per channel), like a phone photo.
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const noisy = new Uint8ClampedArray(rgba);
for (let i = 0; i < noisy.length; i += 4) for (let c = 0; c < 3; c++) noisy[i + c] = rgba[i + c] + Math.round((rnd() - 0.5) * 60);
const refinedNoisy = M.refineEdges(c.alpha, noisy, W, H, { radius: 6, band: 12 });
check(`noisy photo: edge error still falls (${e1.toFixed(4)} → ${err(refinedNoisy).toFixed(4)})`, err(refinedNoisy) < e1 * 0.85);
check(`noisy photo: hair still recovered (${hairAlpha(refinedNoisy).toFixed(2)})`, hairAlpha(refinedNoisy) > 0.4);
// Subject and background the SAME colour: colour can't decide, the model's edge must be kept, not invented.
const same = new Uint8ClampedArray(rgba);
for (let i = 0; i < same.length; i += 4) same.set([120, 120, 120], i);
const refinedSame = M.refineEdges(c.alpha, same, W, H, { radius: 6, band: 12 });
check('same colour inside and out: model edge kept, nothing invented', Math.abs(err(refinedSame) - e1) < 0.01, `cleaned ${e1} refined ${err(refinedSame)}`);

console.log('colour fix');
// An edge pixel half covered: mix of red subject and blue background.
const mixed = new Uint8ClampedArray(rgba);
const ei = cy * W + (cx + R);   // right edge of the disc
mixed.set([120, 65, 120, 255], ei * 4);
const a = Float32Array.from(refined); a[ei] = 0.5;
const fixed = M.decontaminate(mixed, a, W, H, { radius: 10 });
check('blue background fringe removed from the edge pixel', fixed[ei * 4 + 2] < 120 && fixed[ei * 4] > 120, `rgb ${fixed[ei * 4]},${fixed[ei * 4 + 1]},${fixed[ei * 4 + 2]}`);
check('solid pixels unchanged', fixed[(cy * W + cx) * 4] === 200 && fixed[(cy * W + cx) * 4 + 2] === 40);

console.log('brush');
const m = Float32Array.from(refined);
const box = M.paintStroke(m, W, H, [{ x: cx - 30, y: cy }, { x: cx + 30, y: cy }], { radius: 8, hardness: 1, mode: 'erase' });
check('erase clears the stroke, with no gaps along a fast drag', m[cy * W + cx] === 0 && m[cy * W + cx - 30] === 0 && m[cy * W + cx + 15] === 0);
check('erase leaves the rest', m[(cy + 40) * W + cx] === 1);
check('returns the changed area', box && box.x <= cx - 38 && box.x + box.w >= cx + 38 && box.h <= 18);
M.paintStroke(m, W, H, [{ x: 22, y: 22 }], { radius: 6, hardness: 1, mode: 'restore' });
check('restore brings pixels back', m[22 * W + 22] === 1);
const soft = new Float32Array(W * H);
M.paintStroke(soft, W, H, [{ x: 100, y: 100 }], { radius: 10, hardness: 0, mode: 'restore' });
check('soft brush has a soft edge', soft[100 * W + 100] === 1 && soft[100 * W + 108] > 0 && soft[100 * W + 108] < 1);

console.log('full pass');
const full = M.refineCutout(rgba, coarse, W, H, { radius: 6, band: 12 });
check('one call does all three', err(full.alpha) < e0 && full.stats.removedSpecks >= 1 && full.stats.filledHoles >= 1);
check('output alpha written to the image', full.rgba[(5 * W + 300) * 4 + 3] === 0 && full.rgba[(cy * W + cx) * 4 + 3] === 255);
check('processing size caps the long side', JSON.stringify(M.processingSize(4000, 3000)) === JSON.stringify({ w: 2048, h: 1536 }) && M.processingSize(800, 600).w === 800);

console.log('speed');
const BW = 2048, BH = 1536;
const big = new Uint8ClampedArray(BW * BH * 4).fill(128);
const bigA = new Float32Array(BW * BH); for (let i = 0; i < bigA.length; i++) bigA[i] = (i % BW) < BW / 2 ? 1 : 0;
const t0 = performance.now(); M.refineCutout(big, bigA, BW, BH); const ms = performance.now() - t0;
check(`2048×1536 refined in ${Math.round(ms)} ms (budget 6000)`, ms < 6000);

console.log('wiring');
const fs = await import('node:fs');
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const removal = read('../client/src/design-studio/imageBackgroundRemoval.js');
check('removal runs the refinement and keeps the mask', /refineCutout\(photo, alpha, w, h\)/.test(removal) && /maskDataUrl/.test(removal));
check('refinement failure falls back to the model cutout, never an error', /edge refinement failed, using the rough cutout/.test(removal));
check('existing callers keep the same function (now refined)', /export async function removeBackgroundFromImage\(src, options = \{\}\) \{\s*const \{ dataUrl \} = await removeBackgroundWithMask/.test(removal));
const page = read('../client/src/pages/DesignStudioPage.jsx');
check('Design Studio saves the mask on the layer', /cutoutMask: cut\.maskDataUrl/.test(page));
check('brush result is undoable', /const handleApplyCutoutRefiner[\s\S]{0,200}pushUndo\(\)/.test(page));
check('older cutouts get a mask recreated once', /A cutout made before masks were saved/.test(page));
const inspector = read('../client/src/design-studio/components/PropertiesInspector.jsx');
check('inspector offers the brush on a cutout', /Erase \/ restore with a brush/.test(inspector) && /onRefineCutout\(primaryLayer\.id\)/.test(inspector));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
