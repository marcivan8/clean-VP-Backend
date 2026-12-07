/**
 * client/src/motion/CaptionCompiler.js
 *
 * R63 — closes the gap identified while auditing the caption engine: word
 * timing, motion presets, textShadow, uppercase and glow are all fully built
 * and correctly wired into the live PREVIEW (TextOverlay.jsx via
 * resolveMotionAt), but the EXPORT still burns one static `drawtext` per
 * caption clip for its whole duration, reading only fontFamily/fontSize/
 * color/stroke — see `jobs/exportProcessor.js` STEP 4. Every animated,
 * shadowed, glowing, uppercased, or word-revealed caption exported flat,
 * silently, with no error — the exact preview/export divergence this whole
 * motion engine exists to prevent (R14/R16/R53/R56, cited throughout this
 * directory).
 *
 * ─── THE SAME ARCHITECTURE AS THE COMPOSITOR (R59-62), ON PURPOSE ──────────
 * This module computes a CAPTION PROGRAM once, on the client, using the exact
 * same `resolveMotionAt()` that drives the preview — not a second animation
 * implementation. The program is a serialisable list of sampled keyframes per
 * clip, shipped in export settings alongside `compositionPlan`. A server-side
 * compiler (`server/compositor/CaptionCompiler.js`) turns it into `drawtext`
 * filters. The client decides WHAT the caption does at every instant; the
 * server only decides HOW to spell that in FFmpeg syntax. Two implementations
 * of "what does this caption look like at time t" is exactly the mistake this
 * codebase keeps re-committing — see the Compositor.js header for the full
 * citation list (R14, R16, R53, R56).
 *
 * ─── THE NON-BREAKING GUARANTEE ─────────────────────────────────────────────
 * A caption clip with no animation, no textShadow, no uppercase transform,
 * and no word-reveal produces NO program entry. `exportProcessor.js` STEP 4
 * keeps rendering it exactly as it does today — same static drawtext, same
 * output. `planIsNoOp()` mirrors the compositor's guarantee: a project using
 * only plain captions (which is every project today, since none of this was
 * reachable before R58-62) is untouched.
 *
 * ─── SCOPE, STATED PLAINLY ──────────────────────────────────────────────────
 * Ships: animated x/y/scale/opacity, textShadow (first shadow layer only —
 * see `parseTextShadow`), glow (approximated as a soft multi-pass stroke
 * halo, not a true Gaussian blur — see the server compiler), uppercase, and
 * word-by-word reveal (typewriter / real word timings).
 * Per-word HIGHLIGHT colour, keyword EMPHASIS and ROTATION (R88) are not
 * drawtext features. Entries that need them carry a `raster` block and are
 * drawn as pre-rendered images by server/compositor/RasterCaptionCompiler.js
 * (node-canvas measures the real font, so per-word positions are exact).
 */

import { clipToMotionLayer } from './ClipAdapter.js';
import { resolveMotionAt, sampleKeyframeTrack } from './MotionResolver.js';
import { revealedWordCount, activeWordIndex, resolveEmphasis } from './CaptionModel.js';
import { highlightBreakpoints, highlightMixAt } from './TextCraft.js';
import { buildTimeMap, timelineToOutputTime, simplifySamples, sampleStepForFps } from './Compositor.js';

export const CAPTION_PROGRAM_VERSION = 1;

/**
 * Parse a CSS-style `text-shadow` value into ONE renderable shadow.
 *
 * Style packs sometimes stack multiple shadows (e.g. four offset copies to
 * fake a hard stroke — `bold-impact`/`hormozi`). Those packs also set a real
 * `clip.stroke`, which STEP 4 already renders via `borderw`/`bordercolor`, so
 * the multi-shadow trick is redundant with something that already works.
 * This takes the shadow with the LARGEST blur radius — the soft drop-shadow/
 * glow entries (e.g. `'0 2px 8px rgba(0,0,0,0.55)'`) are what's actually
 * being lost today, not the stroke fakery.
 *
 * @param {string} value e.g. '0 2px 8px rgba(0,0,0,0.55)' or a comma list
 * @returns {{x:number, y:number, blur:number, color:string}|null}
 */
export function parseTextShadow(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim() === 'none') return null;

    const entries = value.split(/,(?![^(]*\))/g); // split on commas NOT inside rgba(...)
    let best = null;

    for (const raw of entries) {
        const s = raw.trim();
        // Pull the colour token (hex or rgb/rgba(...)) out first, then the
        // remaining space-separated tokens are the length values in order.
        const colorMatch = s.match(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))/);
        const color = colorMatch ? colorMatch[0] : '#000000';
        const lengths = s.replace(colorMatch ? colorMatch[0] : '', '')
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map(v => parseFloat(v))
            .filter(v => Number.isFinite(v));

        const [x = 0, y = 0, blur = 0] = lengths;
        const entry = { x, y, blur, color };
        if (!best || entry.blur > best.blur) best = entry;
    }

    return best;
}

/**
 * R92 round C: EVERY text clip with text goes through the program and is
 * drawn as an image (RasterCaptionCompiler), the same box the preview draws:
 * 80 % wide with wrapping, weight, italic, alignment, every shadow layer and a
 * centred stroke. The plain drawtext path drew one unwrapped line, a yellow
 * default instead of white, and dropped weight, italic, alignment and the
 * shadow of static captions. drawtext stays as the fallback if the image pass
 * fails. PARITY_ALL_TEXT = false restores the old selective behaviour.
 */
export const PARITY_ALL_TEXT = true;

/** Does this clip need anything the CURRENT static drawtext path can't render? */
function needsCaptionProgram(clip, layer) {
    if (!clip) return false;
    if (PARITY_ALL_TEXT && String(clip.content || clip.name || '').trim()) return true;
    if (Array.isArray(layer?.animations) && layer.animations.length > 0) return true;
    if (parseTextShadow(clip.textShadow)) return true;
    if (clip.captionStyle?.uppercase) return true;
    if (Math.abs(Number(clip.rotation) || 0) > 0.05) return true;
    if (activeHighlight(clip)) return true;
    if (resolveEmphasis(clip)) return true;
    return false;
}

/**
 * The style pack's active-word highlight, when the preview would actually
 * draw it: TextOverlay only renders per word when real word timings exist and
 * the mode is not 'none' (`needsWordRender`). Same gate here, nothing broader.
 */
function activeHighlight(clip) {
    const h = clip?.captionStyle?.wordHighlight;
    if (!h || !h.mode || h.mode === 'none') return null;
    if (!Array.isArray(clip.words) || clip.words.length === 0) return null;
    return h;
}

/**
 * Per-word display states over a clip's lifetime, in OUTPUT time, computed
 * with the SAME functions CaptionWords (TextOverlay.jsx) calls for the preview:
 * `revealedWordCount` for how many words are visible and `activeWordIndex`
 * for the highlighted one. Sampled at every word boundary plus the geometry
 * cadence (for reveal animations without word timings), then collapsed into
 * runs. Each run becomes one pre-rendered image on the server.
 *
 * R107 — each run also carries `mix`, the quantised strength of the
 * active-word highlight (TextCraft.highlightMixAt). The highlight blends in
 * over two or three frames instead of switching on one, and because the mix is
 * quantised the ramp is a step function whose breakpoints are sampled here:
 * the export renders one image per step and the preview reads the same step at
 * any time inside it, so the two cannot diverge. The cost is bounded — at most
 * `HIGHLIGHT_MIX_STEPS.length - 1` extra images per highlighted word.
 *
 * @returns {Array<{from:number,to:number,shown:number,active:number,mix:number}>}
 */
export function buildWordStates(clip, layer, timeMap, tokenCount, highlight, fps = 30, audioWaveformsByAsset = {}) {
    const start = Number(layer.startTime) || 0;
    const end = start + (Number(layer.duration) || 0);
    const words = Array.isArray(clip.words) && clip.words.length > 0 ? clip.words : null;

    const times = new Set([start]);
    const sampleStep = sampleStepForFps(fps);
    for (let t = start + sampleStep; t < end; t += sampleStep) times.add(Number(t.toFixed(4)));
    if (words) {
        for (const w of words) {
            for (const edge of [w?.start, w?.end]) {
                if (!Number.isFinite(edge)) continue;
                // A word boundary is sampled exactly and just after (activeWordIndex
                // uses an inclusive end, so `end` itself still shows that word).
                for (const tt of [edge, edge + 0.0005]) if (tt >= start && tt < end) times.add(Number(tt.toFixed(4)));
            }
            // R107 — and at each step of this word's highlight ramp, so the
            // export has an image for every value the preview will show.
            if (highlight && Number.isFinite(w?.start)) {
                for (const tt of highlightBreakpoints(w.start, Number(w.end) - Number(w.start))) {
                    // Rounded UP, not to nearest: every other time here is
                    // rounded to 4 dp, and a breakpoint rounded DOWN lands a
                    // hair inside the previous step, so the export would render
                    // that step twice and never render this one.
                    const at = Math.ceil(tt * 10000) / 10000;
                    if (at >= start && at < end) times.add(at);
                }
            }
        }
    }

    const sorted = [...times].sort((a, b) => a - b);
    const runs = [];
    for (const t of sorted) {
        const m = resolveMotionAt(layer, t, { audioWaveformsByAsset });
        // Same rule as CaptionWords: emphasis alone shows the whole caption.
        const revealing = m.reveal < 1 || (!!highlight && !!words);
        const shown = revealing ? revealedWordCount(words, t, m.reveal, tokenCount) : tokenCount;
        const active = highlight && words ? activeWordIndex(words, t) : -1;
        // The same rule CaptionWords uses: no word timing means no moment the
        // highlight arrives, so there is nothing to ramp and it is simply on.
        const aw = active >= 0 && words ? words[active] : null;
        const mix = aw
            ? highlightMixAt(t, Number(aw.start), Number(aw.end) - Number(aw.start))
            : 1;
        const prev = runs[runs.length - 1];
        if (prev && prev.shown === shown && prev.active === active && prev.mix === mix) continue;
        runs.push({ fromTimeline: t, shown, active, mix });
    }

    const out = [];
    for (let i = 0; i < runs.length; i++) {
        const from = timelineToOutputTime(timeMap, runs[i].fromTimeline);
        const to = i + 1 < runs.length ? timelineToOutputTime(timeMap, runs[i + 1].fromTimeline) : timelineToOutputTime(timeMap, end);
        if (!(to > from)) continue;
        out.push({ from: Number(from.toFixed(4)), to: Number(to.toFixed(4)), shown: runs[i].shown, active: runs[i].active, mix: runs[i].mix });
    }
    return out;
}

/**
 * Sample a numeric channel of `resolveMotionAt()` across a clip's lifetime,
 * converting each sample's time into OUTPUT time and simplifying with the
 * SAME Douglas-Peucker reduction the compositor uses for overlay geometry
 * (`Compositor.simplifySamples`) — not a second, potentially-diverging copy.
 */
function sampleChannel(layer, timeMap, keys, fps = 30, audioWaveformsByAsset = {}, opacityAtTime = null) {
    const start = Number(layer.startTime) || 0;
    const duration = Number(layer.duration) || 0;
    const end = start + duration;

    const samples = [];
    const push = (tTimeline) => {
        const m = resolveMotionAt(layer, tTimeline, { audioWaveformsByAsset });
        const tOut = timelineToOutputTime(timeMap, tTimeline);
        const point = { t: Number(tOut.toFixed(4)) };
        for (const k of keys) {
            const value = Number.isFinite(m[k]) ? m[k] : 0;
            point[k] = k === 'opacity' && typeof opacityAtTime === 'function'
                ? value * opacityAtTime(tTimeline)
                : value;
        }
        const prev = samples[samples.length - 1];
        if (prev && keys.every(k => Math.abs(prev[k] - point[k]) < 1e-4)) return;
        samples.push(point);
    };

    const sampleStep = sampleStepForFps(fps);
    push(start);
    if (duration > 0) {
        for (let t = start + sampleStep; t < end; t += sampleStep) push(t);
        push(end);
    }

    return simplifySamples(samples, 0.0015, keys);
}

/**
 * Build the word-reveal "prefix step" list for one clip: at what OUTPUT time
 * does the visible prefix grow to N words, and until when does it hold there.
 *
 * Prefers real word timings (`clip.words`) — deterministic, no sampling
 * needed, since `revealedWordCount()` only grows with time. Falls back to
 * sampling the `reveal` animation channel (typewriter-style presets with no
 * real word data) at the same cadence as the geometry channels.
 *
 * @returns {Array<{prefixCount:number, fromOutput:number, toOutput:number}>}
 */
function buildRevealSteps(clip, layer, timeMap, tokens, fps = 30) {
    const start = Number(layer.startTime) || 0;
    const duration = Number(layer.duration) || 0;
    const end = start + duration;
    const clipOutEnd = timelineToOutputTime(timeMap, end);

    const boundaries = []; // [{ prefixCount, fromTimeline }]

    if (Array.isArray(clip.words) && clip.words.length > 0) {
        let n = 0;
        boundaries.push({ prefixCount: 0, fromTimeline: start });
        for (const w of clip.words) {
            n++;
            if (Number.isFinite(w?.start)) boundaries.push({ prefixCount: n, fromTimeline: Math.max(start, w.start) });
        }
    } else {
        // No real word data — sample the `reveal` channel and record every
        // point where the derived prefix count increases.
        const samples = sampleChannel(layer, timeMap, ['reveal'], fps);
        let lastCount = -1;
        for (const s of samples) {
            const count = revealedWordCount(null, undefined, s.reveal, tokens.length);
            if (count !== lastCount) {
                boundaries.push({ prefixCount: count, fromTimeline: null, fromOutput: s.t });
                lastCount = count;
            }
        }
        if (boundaries.length === 0 || boundaries[0].prefixCount !== 0) {
            boundaries.unshift({ prefixCount: 0, fromTimeline: null, fromOutput: 0 });
        }
    }

    // Convert to output time and pair each boundary with the next one's start.
    const withOutput = boundaries.map(b => ({
        prefixCount: b.prefixCount,
        fromOutput: Number.isFinite(b.fromOutput) ? b.fromOutput : timelineToOutputTime(timeMap, b.fromTimeline),
    }));

    const steps = [];
    for (let i = 0; i < withOutput.length; i++) {
        const from = withOutput[i].fromOutput;
        const to = i + 1 < withOutput.length ? withOutput[i + 1].fromOutput : clipOutEnd;
        if (!(to > from)) continue;
        steps.push({ prefixCount: withOutput[i].prefixCount, fromOutput: from, toOutput: to });
    }
    return steps;
}

/**
 * Build the caption program for a timeline.
 *
 * @param {Array} tracks   `state.tracks` (legacy projection shape)
 * @param {Array} baseClips the BASE video track's clips — same track
 *                          `buildCompositionPlan` treats as base, needed here
 *                          to build the identical timeline→output time map.
 *                          Pass `plan.base` info, or recompute with the same
 *                          `sortedVisualTracks` logic the caller already ran.
 * @returns {object} a serialisable program; `entries` is empty when nothing
 *                    needs anything beyond the existing static drawtext path.
 */
export function buildCaptionProgram(tracks, baseClips, opts = {}) {
    const fps = Number(opts.fps) > 0 ? Number(opts.fps) : 30;
    const timeMap = buildTimeMap(baseClips || []);
    const textTracks = (Array.isArray(tracks) ? tracks : []).filter(t => t && t.type === 'text' && Array.isArray(t.clips));

    const entries = [];

    for (const track of textTracks) {
        for (const clip of track.clips) {
            if (!clip || !(Number(clip.duration) > 0)) continue;

            const layer = clipToMotionLayer(clip, track);
            if (!layer || !needsCaptionProgram(clip, layer)) continue;

            const outputStart = timelineToOutputTime(timeMap, layer.startTime);
            const outputEnd = timelineToOutputTime(timeMap, layer.startTime + layer.duration);
            if (!(outputEnd > outputStart)) continue; // whole span fell in a gap

            const rawText = clip.content || clip.name || '';
            const text = clip.captionStyle?.uppercase ? rawText.toUpperCase() : rawText;
            const tokens = text.split(' ').filter(Boolean);

            const geometry = sampleChannel(layer, timeMap, ['x', 'y', 'scale', 'opacity', 'glow', 'rotation'], fps,
                opts.audioWaveformsByAsset);

            // Keep parent opacity out of each child layer. The raster export
            // compositor applies it once after siblings have been isolated,
            // matching the preview's composition-group semantics.
            const compositionStack = (Array.isArray(clip.compositionStack) ? clip.compositionStack : []).map(group => {
                const duration = Math.max(0, Number(group?.duration) || 0);
                const start = Number(group?.start) || 0;
                const step = sampleStepForFps(fps);
                const times = new Set([start, start + duration]);
                for (let time = start + step; time < start + duration; time += step) times.add(time);
                const opacitySamples = [...times].sort((a, b) => a - b).map(time => {
                    const motion = resolveMotionAt({
                        startTime: start, duration, opacity: 1,
                        animations: group?.opacityAnimations || [],
                        expressions: group?.opacityExpression ? { opacity: group.opacityExpression } : {},
                    }, time);
                    return { t: Number(timelineToOutputTime(timeMap, time).toFixed(4)), value: Math.max(0, Math.min(1,
                        (Number(group?.opacity ?? 1) || 0) * (Number(motion.opacity) || 0))) };
                });
                return { id: String(group?.id || ''), opacity: 1, opacitySamples: simplifySamples(opacitySamples, 0.001, ['value']) };
            });

            // Effect keyframes are authored in clip-local time. Ship sampled
            // values in output time so export follows the same time map as the
            // caption itself, including cuts and source gaps.
            const effectSamples = (Array.isArray(clip.effects) ? clip.effects : []).map(effect => {
                const keyframes = { ...(effect?.keyframes || {}) };
                for (const [key, raw] of Object.entries(effect?.params || {})) {
                    if (!keyframes[key] && Array.isArray(raw?.keyframes)) keyframes[key] = raw.keyframes;
                }
                const animatedKeys = Object.entries(keyframes)
                    .filter(([, track]) => Array.isArray(track) && track.length)
                    .map(([key]) => key);
                if (!animatedKeys.length) return effect;
                const duration = Math.max(0, Number(layer.duration) || 0);
                const effectKind = effect?.kind || effect?.type;
                // Blur is visually sensitive to coarse stepped values, so
                // sample at frame cadence for short text animations. Other
                // color parameters use a lighter 10 Hz curve sample.
                const sampleStep = effectKind === 'blur' || effectKind === 'blur_gaussian'
                    ? Math.max(1 / 30, duration / 118)
                    : 0.1;
                const localTimes = new Set([0, duration]);
                for (let t = sampleStep; t < duration; t += sampleStep) localTimes.add(Number(t.toFixed(4)));
                for (const key of animatedKeys) for (const frame of keyframes[key]) {
                    const t = Number(frame?.time);
                    if (Number.isFinite(t) && t >= 0 && t <= duration) localTimes.add(t);
                }
                const samples = {};
                for (const key of animatedKeys) {
                    const base = effect.params?.[key]?.value ?? effect.params?.[key] ?? 0;
                    samples[key] = [...localTimes].sort((a, b) => a - b).map(localTime => ({
                        t: Number(timelineToOutputTime(timeMap, layer.startTime + localTime).toFixed(4)),
                        value: Number(sampleKeyframeTrack(keyframes[key], localTime, base)),
                    })).filter(point => Number.isFinite(point.t) && Number.isFinite(point.value));
                }
                return { ...effect, samples };
            });

            // Gate on a genuine reveal-type ANIMATION (e.g. the `word-reveal`
            // preset), not merely on `clip.words` being present. TextOverlay
            // only switches to per-word rendering when `motion.reveal < 1` or
            // word-highlight colouring is active (`needsWordRender` in
            // TextOverlay.jsx) — a caption with real word timings but neither
            // renders as a single flat string in the live preview today. This
            // module ships what the preview actually shows; inventing a
            // broader trigger here would make export MORE animated than
            // preview, which is the same class of divergence as the reverse.
            const needsReveal = Array.isArray(layer.animations) && layer.animations.some(a =>
                Array.isArray(a.keyframes) && a.keyframes.some(k => k.properties && 'reveal' in k.properties));

            const revealSteps = needsReveal ? buildRevealSteps(clip, layer, timeMap, tokens, fps) : null;

            // ── Raster entries (A2/A3) ─────────────────────────────────────
            // Rotation, the active-word highlight and keyword emphasis all need
            // per-word positions or a rotated glyph run — things drawtext cannot
            // do. Those clips are flagged `raster` and drawn server-side as
            // pre-rendered images (server/compositor/RasterCaptionCompiler.js).
            // Everything else in the entry is unchanged, so an older worker, or
            // the raster pass failing, still renders the text through the R63
            // drawtext path: the caption appears, only without those effects.
            const highlight = activeHighlight(clip);
            const emphasis = resolveEmphasis(clip, tokens.length);
            const rotated = geometry.some(g => Math.abs(Number(g.rotation) || 0) > 0.05);
            const wordRender = !!highlight || !!emphasis || needsReveal;
            const raster = PARITY_ALL_TEXT || rotated || !!highlight || !!emphasis;

            entries.push({
                clipId: clip.id,
                trackId: track.id,
                sceneId: clip.sceneId ?? null,
                text,
                tokens,
                outputStart: Number(outputStart.toFixed(4)),
                outputEnd: Number(outputEnd.toFixed(4)),
                style: {
                    // R92: same defaults as the preview (TextOverlay: Inter, white).
                    fontFamily: clip.fontFamily || 'Inter',
                    fontSize: Number(clip.fontSize) || 48,
                    color: clip.color || '#ffffff',
                    stroke: clip.stroke || null,
                    shadow: parseTextShadow(clip.textShadow),
                    backgroundColor: clip.backgroundColor || null,
                    // Null is the persisted "unset" value, not numeric zero.
                    // Number(null) === 0 otherwise silently removes the panel
                    // in exports while the editor displays its 100% default.
                    backgroundOpacity: clip.backgroundOpacity != null && Number.isFinite(Number(clip.backgroundOpacity))
                        ? Number(clip.backgroundOpacity) : 100,
                    backgroundPadding: Number(clip.backgroundPadding) || 0,
                    backgroundPaddingX: clip.backgroundPaddingX != null && Number.isFinite(Number(clip.backgroundPaddingX)) ? Number(clip.backgroundPaddingX) : undefined,
                    backgroundPaddingY: clip.backgroundPaddingY != null && Number.isFinite(Number(clip.backgroundPaddingY)) ? Number(clip.backgroundPaddingY) : undefined,
                    backgroundRadius: clip.backgroundRadius != null && Number.isFinite(Number(clip.backgroundRadius)) ? Number(clip.backgroundRadius) : undefined,
                },
                geometry,       // [{t, x, y, scale, opacity, glow, rotation}] in OUTPUT time
                compositionStack,
                revealSteps,    // [{prefixCount, fromOutput, toOutput}] | null — null means render `text` whole
                ...(raster ? {
                    raster: {
                        // The preview box: authored width (80% by default),
                        // pre-wrap, centred on (x, y) — TextOverlay.jsx's caption <div>.
                        layout: {
                            widthFrac: Math.max(0.2, Math.min(1, (Number(clip.textWidth) || 80) / 100)),
                            align: clip.textAlign || 'center',
                            lineHeight: 1.2,
                            // Per-word spans use a 0.25em right margin instead
                            // of a space (CaptionWords); plain text uses spaces.
                            wordGap: wordRender ? 'margin' : 'space',
                        },
                        font: {
                            weight: clip.fontWeight || 'normal',
                            style: clip.fontStyle || 'normal',
                        },
                        // Every layer of the CSS shadow (style packs stack
                        // several); the drawtext path keeps only one.
                        textShadow: typeof clip.textShadow === 'string' ? clip.textShadow : null,
                        // Preserve the authored layer effect stack for the
                        // raster compositor. Effects are not caption styling;
                        // they must remain attached to the text layer itself.
                        effects: effectSamples,
                        highlight: highlight || null,
                        emphasis: emphasis || null,
                        wordStates: wordRender ? buildWordStates(clip, layer, timeMap, tokens.length, highlight, fps, opts.audioWaveformsByAsset) : null,
                    },
                } : {}),
            });
        }
    }

    return { version: CAPTION_PROGRAM_VERSION, entries };
}

/** True when the program changes nothing — the existing static drawtext path handles everything. */
export function captionProgramIsNoOp(program) {
    return !program || !Array.isArray(program.entries) || program.entries.length === 0;
}

/**
 * Validate a program before shipping it. Mirrors `validateCompositionPlan` —
 * never throws, so the caller can fail open (render with plain static
 * captions rather than fail the export) exactly like the compositor and the
 * LUT lookup (R55) already do.
 */
export function validateCaptionProgram(program) {
    const errors = [];
    if (!program || typeof program !== 'object') return { valid: false, errors: ['program must be an object'] };
    if (program.version !== CAPTION_PROGRAM_VERSION) {
        errors.push(`unsupported caption program version ${program.version} (expected ${CAPTION_PROGRAM_VERSION})`);
    }
    if (!Array.isArray(program.entries)) errors.push('program.entries must be an array');

    (program.entries || []).forEach((e, i) => {
        if (typeof e.text !== 'string') errors.push(`entries[${i}]: text must be a string`);
        if (!(e.outputEnd > e.outputStart)) errors.push(`entries[${i}]: outputEnd must be greater than outputStart`);
        if (!Array.isArray(e.geometry) || e.geometry.length === 0) errors.push(`entries[${i}]: needs at least one geometry sample`);
        (e.geometry || []).forEach((g, k) => {
            for (const key of ['t', 'x', 'y', 'scale', 'opacity']) {
                if (!Number.isFinite(g[key])) errors.push(`entries[${i}].geometry[${k}]: ${key} is not finite`);
            }
        });
        if (e.compositionStack != null) {
            if (!Array.isArray(e.compositionStack) || e.compositionStack.length > 16) {
                errors.push(`entries[${i}]: compositionStack must be an array of at most 16 groups`);
            } else {
                e.compositionStack.forEach((group, depth) => {
                    if (!group || typeof group.id !== 'string' || !group.id
                        || !Number.isFinite(group.opacity) || group.opacity < 0 || group.opacity > 1) {
                        errors.push(`entries[${i}].compositionStack[${depth}]: invalid identity or opacity`);
                        return;
                    }
                    const samples = group.opacitySamples;
                    if (samples != null && (!Array.isArray(samples) || samples.length === 0 || samples.length > 12000
                        || samples.some((sample, index) => !sample || !Number.isFinite(sample.t) || sample.t < 0
                            || !Number.isFinite(sample.value) || sample.value < 0 || sample.value > 1
                            || (index > 0 && sample.t <= samples[index - 1].t)))) {
                        errors.push(`entries[${i}].compositionStack[${depth}]: invalid opacity samples`);
                    }
                });
            }
        }
    });

    return { valid: errors.length === 0, errors };
}

export default {
    CAPTION_PROGRAM_VERSION,
    parseTextShadow,
    buildCaptionProgram,
    captionProgramIsNoOp,
    validateCaptionProgram,
};
