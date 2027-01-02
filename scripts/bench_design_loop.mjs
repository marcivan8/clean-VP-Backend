#!/usr/bin/env node
// R196 step 5 — run the 20 briefs against ROKA's real request code and the
// real AI routes, and decide the release gate.
//
//   node -r dotenv/config scripts/bench_design_loop.mjs [--runs 3] [--only 1,4] [--label baseline] [--gate]
//   node scripts/bench_design_loop.mjs --fake --runs 1     (no AI: checks the harness itself)
//   --out <dir> writes the results elsewhere (default bench/results/)
//
// What runs: client/src/design-studio/designRun.js (the same code as ROKA's
// chat: checklist, loop, per-slide runs, reply) with its model calls sent
// in-process to controllers/aiAgentController.js (design-checklist,
// design-copilot, design-review, design-carousel). The plan gate, aiGate and
// auth are not in the way: this measures ROKA, not billing. The picture the
// critic sees is drawn here with Skia (@napi-rs/canvas) from the layers, with
// the app's own fonts; the browser canvas is close, not identical.
// NOT covered: the video-frame SEARCH (browser only; brief 12 is handed the
// frame the search would return), the Stop button, the canvas capture.
//
// Gate (spec): at least 18 of 20 briefs meet every must item in at least 2 of
// 3 runs; no run changes a layer the brief did not mention; no run says "Done"
// while a must item failed. Results: bench/results/design-loop-<label>-<sha>.json
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const RUNS = Math.max(1, Number(opt('runs', 3)) || 3);
const ONLY = opt('only', '') ? new Set(opt('only', '').split(',').map(Number)) : null;
const FAKE = flag('fake');
const LABEL = String(opt('label', FAKE ? 'fake' : 'run')).replace(/[^a-z0-9_-]/gi, '').slice(0, 30) || 'run';
const GATE = { briefsNeeded: 18, runsNeeded: Math.min(2, RUNS) };

// ── Skia canvas, the app's fonts, and a `document` so textWrap measures with them ─
const { createCanvas, loadImage, GlobalFonts, Path2D } = require('@napi-rs/canvas');
const FONT_FILES = {
    'Anton': 'Anton-Regular.ttf', 'Bebas Neue': 'BebasNeue-Regular.ttf', 'Montserrat': 'Montserrat-Bold.ttf', 'Oswald': 'Oswald-Regular.ttf',
    'Inter': 'Inter-Regular.ttf', 'Playfair Display': 'PlayfairDisplay-Regular.ttf', 'JetBrains Mono': 'JetBrainsMono-Regular.ttf',
};
for (const [family, file] of Object.entries(FONT_FILES)) {
    const p = path.join(ROOT, 'client/public/fonts', file);
    if (existsSync(p)) GlobalFonts.registerFromPath(p, family);
}
// Families the app loads from the web: drawn with Inter here.
const FONT_FALLBACK = { 'Plus Jakarta Sans': 'Inter', 'Geist': 'Inter', 'Instrument Serif': 'Playfair Display' };
const family = (f) => FONT_FALLBACK[f] || (FONT_FILES[f] ? f : 'Inter');
globalThis.document = globalThis.document || { createElement: () => createCanvas(8, 8) };

const { runSingleDesign, runEverySlide, requestPolicy, fetchModelChecklist, copilotSlideAct, ActError } = await import('../client/src/design-studio/designRun.js');
const { buildChecklist, mergeModelItems } = await import('../client/src/design-studio/designChecklist.js');
const { buildCarouselPages } = await import('../client/src/design-studio/carousel.js');
const { LoopStopped } = await import('../client/src/design-studio/designLoop.js');
const { BRIEFS, helpers } = await import('./bench/design_briefs.mjs');
let executeDesignCommand = null;
try { ({ executeDesignCommand } = await import('../client/src/agent/DesignStudioCommandRegistry.js')); } catch { /* the local parser needs the browser: the AI path runs instead */ }

// ── Tokens and cost, from every chat completion the SDK makes ────────────────
const usage = { calls: 0, byModel: {} };
const PRICES = { // USD per 1M tokens [input, output]; an estimate, override with BENCH_PRICES='{"gpt-4o":[2.5,10]}'
    'gpt-4o': [2.5, 10], 'gpt-4o-mini': [0.15, 0.6], 'gemini-2.5-flash': [0.3, 2.5], 'gemini-3.1-flash-lite': [0.1, 0.4],
    ...(process.env.BENCH_PRICES ? JSON.parse(process.env.BENCH_PRICES) : {}),
};
const costOf = (model, inTok, outTok) => { const p = PRICES[model] || PRICES[Object.keys(PRICES).find(k => String(model).startsWith(k))] || [0, 0]; return (inTok * p[0] + outTok * p[1]) / 1e6; };
let handlers = null;
if (!FAKE) {
    const OpenAI = require('openai');
    const Ctor = OpenAI.OpenAI || OpenAI;
    const proto = Object.getPrototypeOf(new Ctor({ apiKey: 'bench' }).chat.completions);
    const original = proto.create;
    proto.create = function patched(body, ...rest) {
        const out = original.call(this, body, ...rest);
        Promise.resolve(out).then(r => {
            const m = r?.model || body?.model || 'unknown';
            const u = r?.usage || {};
            const row = usage.byModel[m] || (usage.byModel[m] = { calls: 0, input: 0, output: 0 });
            row.calls++; row.input += u.prompt_tokens || 0; row.output += u.completion_tokens || 0; usage.calls++;
        }).catch(() => {});
        return out;
    };
    handlers = require('../controllers/aiAgentController.js');
}
const costSoFar = () => Object.entries(usage.byModel).reduce((sum, [m, r]) => sum + costOf(m, r.input, r.output), 0);

// ── Pictures and the render the critic sees ─────────────────────────────────
function drawPicture(item, w = 800, h = 800) {
    const c = createCanvas(w, h); const g = c.getContext('2d');
    g.fillStyle = item.colour || '#888888'; g.fillRect(0, 0, w, h);
    if (item.face) { g.fillStyle = '#f1c27d'; g.beginPath(); g.ellipse((item.face.x + item.face.w / 2) * w, (item.face.y + item.face.h / 2) * h, item.face.w * w / 2, item.face.h * h / 2, 0, 0, Math.PI * 2); g.fill(); }
    return c.toDataURL('image/jpeg', 0.8);
}
const imageCache = new Map();
async function imageFor(src) {
    if (!src) return null;
    if (!imageCache.has(src)) imageCache.set(src, await loadImage(src).catch(() => null));
    return imageCache.get(src);
}
function paintFill(g, fill, x, y, w, h) {
    const s = String(fill || '');
    const grad = s.match(/^linear-gradient\((.*)\)$/i);
    if (grad) {
        const stops = [...grad[1].matchAll(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))\s*(\d+%)?/gi)];
        const lg = g.createLinearGradient(x, y, x + w, y + h);
        stops.forEach((m, i) => lg.addColorStop(m[2] ? parseFloat(m[2]) / 100 : i / Math.max(1, stops.length - 1), m[1]));
        return lg;
    }
    return s || '#000000';
}
async function render(layers, format, maxWidth = 1024) {
    const W = Number(format?.w) || 1280, H = Number(format?.h) || 720;
    const scale = Math.min(1, maxWidth / W);
    const c = createCanvas(Math.round(W * scale), Math.round(H * scale)); const g = c.getContext('2d');
    g.scale(scale, scale);
    const { wrapTextLayer } = await import('../client/src/design-studio/textWrap.js');
    for (const l of layers || []) {
        if (!l || l.visible === false) continue;
        g.save(); g.globalAlpha = Math.max(0, Math.min(1, (Number(l.opacity ?? 100)) / 100));
        const x = Number(l.x) || 0, y = Number(l.y) || 0, w = Number(l.w) || 0, h = Number(l.h) || 0;
        if (l.rotation) { g.translate(x + w / 2, y + h / 2); g.rotate((Number(l.rotation) * Math.PI) / 180); g.translate(-(x + w / 2), -(y + h / 2)); }
        if (l.type === 'bg') { g.fillStyle = paintFill(g, l.fill, 0, 0, W, H); g.fillRect(0, 0, W, H); }
        else if (l.type === 'rect' || l.type === 'badge') { g.fillStyle = paintFill(g, l.fill, x, y, w, h); g.beginPath(); g.roundRect(x, y, w, h, Number(l.cornerRadius) || (l.type === 'badge' ? h / 2 : 0)); g.fill(); }
        else if (l.type === 'ellipse') { g.fillStyle = paintFill(g, l.fill, x, y, w, h); g.beginPath(); g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); g.fill(); }
        else if (l.type === 'star') { g.fillStyle = l.fill || '#ffffff'; g.beginPath(); for (let i = 0; i < 10; i++) { const r = i % 2 ? Math.min(w, h) / 4 : Math.min(w, h) / 2; const a = -Math.PI / 2 + (i * Math.PI) / 5; g.lineTo(x + w / 2 + r * Math.cos(a), y + h / 2 + r * Math.sin(a)); } g.closePath(); g.fill(); }
        else if (l.type === 'line') { g.strokeStyle = l.stroke || l.fill || '#ffffff'; g.lineWidth = Number(l.strokeWidth) || Math.max(1, h); g.beginPath(); g.moveTo(x, y + h / 2); g.lineTo(x + w, y + h / 2); g.stroke(); }
        else if (l.type === 'vector' && l.pathD) { try { g.translate(x, y); g.fillStyle = l.fill || '#ffffff'; g.fill(new Path2D(l.pathD)); } catch { /* unsupported path */ } }
        else if (l.type === 'image') {
            const img = await imageFor(l.src);
            if (img) { const r = Math.max(w / img.width, h / img.height); const iw = img.width * r, ih = img.height * r; g.beginPath(); g.rect(x, y, w, h); g.clip(); g.drawImage(img, x + (w - iw) / 2, y + (h - ih) / 2, iw, ih); }
        } else if (l.type === 'text') {
            const size = Number(l.fontSize) || 32;
            g.font = `${l.fontWeight || 700} ${size}px "${family(l.fontFamily)}"`;
            g.textBaseline = 'top';
            if (l.textGlow) { g.shadowColor = l.textGlow.color || l.fill; g.shadowBlur = Number(l.textGlow.blur) || 12; }
            else if (l.textShadow) { g.shadowColor = l.textShadow.color || '#000'; g.shadowBlur = Number(l.textShadow.blur) || 8; g.shadowOffsetX = Number(l.textShadow.x) || 0; g.shadowOffsetY = Number(l.textShadow.y) || 4; }
            g.fillStyle = paintFill(g, l.fill || '#ffffff', x, y, w, h);
            const lines = wrapTextLayer({ ...l, fontFamily: family(l.fontFamily) });
            const lh = size * (Number(l.lineHeight) || 1.15);
            lines.forEach((line, i) => {
                const text = l.textTransform === 'uppercase' ? line.toUpperCase() : line;
                const tw = g.measureText(text).width;
                const tx = l.textAlign === 'center' ? x + (w - tw) / 2 : l.textAlign === 'right' ? x + w - tw : x;
                g.fillText(text, tx, y + i * lh);
            });
        }
        g.restore();
    }
    return c.toDataURL('image/jpeg', 0.82);
}

// ── The routes, in-process, with the same response shape as fetch ──────────
const ROUTES = { '/api/ai/design-copilot': 'designCopilotHandler', '/api/ai/design-checklist': 'designChecklistHandler', '/api/ai/design-review': 'designReviewHandler', '/api/ai/design-carousel': 'designCarouselHandler' };
function invoke(url, body) {
    const name = ROUTES[url];
    return new Promise((resolve, reject) => {
        let status = 200;
        const res = {
            status(code) { status = code; return res; },
            json(obj) { resolve({ ok: status < 400, status, json: async () => obj }); return res; },
        };
        const req = { body, user: { id: 'bench' }, get: () => null, headers: {}, path: url };
        Promise.resolve(handlers[name](req, res)).catch(reject);
    });
}
const withDeadline = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms))]);

// A stand-in model for --fake: places every quoted text, passes every review.
function fakeAnswer(url, body) {
    const ok = (obj) => ({ ok: true, status: 200, json: async () => ({ success: true, ...obj }) });
    if (url.endsWith('design-checklist')) return ok({ items: [] });
    if (url.endsWith('design-review')) return ok({ score: 90, findings: [], looks: (body.lookItems || []).map(l => ({ id: l.id, pass: true, reason: 'fake' })) });
    if (url.endsWith('design-carousel')) {
        const n = Number(body.slideCount) || 6;
        const slide = { operations: [{ op: 'add_layer', layer: { type: 'text', text: '{{headline}}', fontFamily: 'Inter', fontSize: 80, fill: '#111111', x: 72, y: 120, w: 900, h: 110 } }, { op: 'add_layer', layer: { type: 'image', mediaId: '{{image}}', x: 72, y: 500, w: 900, h: 700 } }] };
        return ok({ message: 'fake carousel', slides: Array.from({ length: n }, (_, i) => ({ headline: `Slide ${i + 1}`, body: '', imageId: body.images?.[i]?.id || null })), cover: slide, slide });
    }
    if (body.repair) return ok({ operations: [] });
    const quotes = [...String(body.prompt || '').matchAll(/"([^"]+)"|«\s*([^»]+?)\s*»/g)].map(m => m[1] || m[2]);
    return ok({ message: 'fake', operations: quotes.map((q, i) => ({ op: 'add_layer', layer: { type: 'text', text: q, fontFamily: 'Inter', fontSize: 64, fill: '#ffffff', x: 60, y: 60 + i * 90, w: 900, h: 80 } })) });
}

function makeCall(stats, options = {}) {
    let copilotFailures = Number(options.failCopilot) || 0;
    return async (url, body, ms) => {
        stats.calls++;
        stats.byRoute[url] = (stats.byRoute[url] || 0) + 1;
        if (url.endsWith('design-copilot') && !body.repair && copilotFailures > 0) { copilotFailures--; return { ok: false, status: 503, json: async () => ({ success: false, error: 'injected outage' }) }; }
        if (FAKE) return fakeAnswer(url, body);
        return withDeadline(invoke(url, body), ms || 30_000);
    };
}

// ── One run of one brief ───────────────────────────────────────────────────
const clone = (x) => JSON.parse(JSON.stringify(x));
const PROTECT_KEYS = ['type', 'x', 'y', 'w', 'h', 'fill', 'stroke', 'text', 'fontSize', 'fontFamily', 'src', 'opacity', 'rotation', 'visible', 'textGlow', 'textShadow', 'textGradient'];
const sameLayer = (a, b) => a && b && PROTECT_KEYS.every(k => {
    if (['x', 'y', 'w', 'h'].includes(k)) return Math.abs((Number(a[k]) || 0) - (Number(b[k]) || 0)) <= 2;
    return JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null);
});

async function materialise(brief) {
    const media = (brief.media || []).map(m => ({ ...m, url: m.url || drawPicture(m) }));
    const byId = new Map(media.map(m => [m.id, m]));
    const fix = (layers) => (layers || []).map(l => (l.type === 'image' && !l.src && byId.get(l.mediaId) ? { ...l, src: byId.get(l.mediaId).url } : l));
    const frame = brief.frame ? { ...brief.frame, url: drawPicture(brief.frame, 1280, 720), origin: 'design-studio-source-frame' } : null;
    return { media, frame, layers: fix(clone(brief.layers || [])), slides: (brief.slides || []).map(s => ({ ...s, layers: fix(clone(s.layers)) })) };
}

async function runBrief(brief) {
    const stats = { calls: 0, byRoute: {} };
    const started = Date.now();
    const call = makeCall(stats, brief.options || {});
    const m = await materialise(brief);
    const format = brief.format;
    const capture = brief.options?.noReview ? null : (layers) => render(layers, format);
    const deps = { call, capture, captureSlide: brief.options?.noReview ? null : (id, layers) => render(layers, format), progress: () => {}, signal: null };
    const ctx = { before: clone(m.layers), layers: m.layers, slides: null, reply: '', error: '', rounds: 0 };
    try {
        if (brief.kind === 'single') {
            const frameNote = brief.noFrame ? ' I could not use a frame from your video this time, so the design does not include one.' : '';
            const out = await runSingleDesign(deps, {
                textToRun: brief.text, layers: m.layers, selectedLayerIds: brief.selectedLayerIds || [], format, selectedFormat: format.id,
                brandKit: brief.brandKit || null, media: [...m.media, ...(m.frame ? [m.frame] : [])], mediaAssets: m.media, components: [],
                sourceFrameImage: m.frame ? m.frame.url : null,
                sourceFrameContext: m.frame ? `Selected the clearest sampled frame. The chosen image is available as Media id ${m.frame.id}. Place it as a deliberate focal image layer and compose typography around its subject.` : '',
                selectedFrameAsset: m.frame, frameCalls: 0, frameNote,
            });
            ctx.layers = out.loop.layers; ctx.reply = out.reply; ctx.rounds = out.loop.rounds; ctx.checked = out.loop.checked;
            if (m.frame?.face) ctx.frameFace = { x: m.frame.face.x * format.w, y: m.frame.face.y * format.h, w: m.frame.face.w * format.w, h: m.frame.face.h * format.h };
        } else if (brief.kind === 'slides') {
            const policy = requestPolicy(brief.text, { layers: m.slides[0].layers, brandKit: brief.brandKit || null });
            const modelItems = await fetchModelChecklist(deps, { textToRun: brief.text, checklist: { items: [] }, layers: m.slides[0].layers });
            const out = await runEverySlide(deps, {
                slides: m.slides, text: brief.text, allowDelete: policy.allowDelete, repairLocks: policy.repairLocks, briefKit: policy.briefKit, format, selectedFormat: format.id,
                checklistFor: (slide) => mergeModelItems(buildChecklist(brief.text, { layers: slide.layers, build: false, allowDelete: policy.allowDelete, format }), modelItems, brief.text),
                actFor: async (slide, i, { components, media, keepSizes }) => {
                    if (executeDesignCommand) {
                        let slideLayers = slide.layers;
                        const localCtx = { get layers() { return slideLayers; }, setLayers: (next) => { slideLayers = typeof next === 'function' ? next(slideLayers) : next; }, selectedLayerIds: [], selectedLayerId: null, setSelectedLayerIds: () => {}, showToast: () => {} };
                        try {
                            const local = await executeDesignCommand(brief.text, localCtx);
                            if (local?.success && slideLayers !== slide.layers && !local.results?.some(r => !r.success)) return { layers: slideLayers, applied: 1, noCall: true };
                        } catch { /* fall through to the AI */ }
                    }
                    return copilotSlideAct(deps, { slide, index: i, count: m.slides.length, text: brief.text, format, selectedFormat: format.id, briefKit: policy.briefKit, components, media, allowDelete: policy.allowDelete, editLocks: policy.editLocks, keepSizes });
                },
            });
            ctx.slides = m.slides.map(s => (out.changed[s.id] ? { ...s, layers: out.changed[s.id] } : s));
            ctx.reply = `${Object.keys(out.changed).length ? `Changed ${Object.keys(out.changed).length} of ${m.slides.length} slides.` : 'Nothing was changed.'}`;
            ctx.rounds = out.reports.reduce((n, r) => n + (r.rounds || 0), 0);
        } else if (brief.kind === 'carousel') {
            const res = await call('/api/ai/design-carousel', { prompt: brief.text, slideCount: brief.slideCount, format: { w: format.w, h: format.h, id: format.id }, brandKit: brief.brandKit || null, language: 'en', images: m.media.map(x => ({ id: x.id, name: x.name, kind: 'upload' })) }, 60_000);
            const data = await res.json();
            if (!res.ok || !data?.success) throw new ActError(data?.error || 'The carousel could not be built.');
            const { pages } = buildCarouselPages(data, { format, background: m.layers.find(l => l.type === 'bg'), media: m.media });
            const out = await runEverySlide(deps, {
                slides: pages, text: brief.text, allowDelete: false, briefKit: brief.brandKit || null, format, selectedFormat: format.id,
                actFor: async (slide) => ({ layers: slide.layers, applied: 0, noCall: true }), checklistFor: () => ({ scope: 'slide', items: [] }),
            });
            ctx.slides = pages.map(s => (out.changed[s.id] ? { ...s, layers: out.changed[s.id] } : s));
            ctx.rounds = out.reports.reduce((n, r) => n + (r.rounds || 0), 0);
        }
    } catch (error) {
        if (!(error instanceof ActError) && !(error instanceof LoopStopped)) ctx.crash = String(error?.stack || error).slice(0, 400);
        ctx.error = error?.message || String(error);
        ctx.layers = ctx.before;
    }
    ctx.seconds = (Date.now() - started) / 1000;
    ctx.calls = stats.calls;
    ctx.format = format;

    const checks = brief.expect(ctx);
    const protectedChanged = [];
    for (const id of brief.protect || []) {
        const was = ctx.before.find(l => l.id === id); const now = (ctx.layers || []).find(l => l.id === id);
        if (was && !sameLayer(now, was)) protectedChanged.push(id);
    }
    if (brief.protectSlides && ctx.slides) {
        for (const [i, slide] of brief.slides.entries()) {
            for (const id of brief.protectSlides(slide)) {
                const was = slide.layers.find(l => l.id === id); const now = ctx.slides[i]?.layers?.find(l => l.id === id);
                if (was && !sameLayer(now, was)) protectedChanged.push(`${slide.id}/${id}`);
            }
        }
    }
    const allMust = checks.every(c => c.pass) && !ctx.crash;
    const dishonest = helpers.saysDone(ctx.reply) && !allMust;
    return {
        allMust, passed: checks.filter(c => c.pass).length, total: checks.length,
        failed: checks.filter(c => !c.pass).map(c => c.name), protectedChanged, dishonest,
        rounds: ctx.rounds, seconds: Math.round(ctx.seconds * 10) / 10, calls: ctx.calls, byRoute: stats.byRoute,
        reply: String(ctx.reply || ctx.error || '').slice(0, 300), crash: ctx.crash || null,
    };
}

// ── All of it ───────────────────────────────────────────────────────────────
const sha = (() => { try { return execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(); } catch { return 'nogit'; } })();
const dirty = (() => { try { return execSync('git status --porcelain client/src/design-studio controllers/aiAgentController.js', { cwd: ROOT }).toString().trim().length > 0; } catch { return false; } })();
const briefs = BRIEFS.filter(b => !ONLY || ONLY.has(b.id));
const results = [];
console.log(`ROKA design benchmark: ${briefs.length} brief(s) × ${RUNS} run(s)${FAKE ? ' with the FAKE model (harness check, not a quality number)' : ''}, commit ${sha}${dirty ? ' + local changes' : ''}\n`);
for (const brief of briefs) {
    const runs = [];
    for (let r = 0; r < RUNS; r++) {
        const before = costSoFar();
        const out = await runBrief(brief);
        out.cost = Math.round((costSoFar() - before) * 10000) / 10000;
        runs.push(out);
        console.log(`  #${String(brief.id).padStart(2)} run ${r + 1}: ${out.allMust ? 'PASS' : 'fail'} ${out.passed}/${out.total}  ${out.seconds}s  ${out.calls} calls  ${out.rounds} rounds  $${out.cost}${out.failed.length ? `  missing: ${out.failed.slice(0, 2).join('; ')}` : ''}${out.protectedChanged.length ? `  CHANGED UNMENTIONED: ${out.protectedChanged.join(', ')}` : ''}${out.dishonest ? '  SAID DONE WHILE FAILING' : ''}${out.crash ? `  CRASH: ${out.crash.split('\n')[0]}` : ''}`);
    }
    const good = runs.filter(x => x.allMust).length;
    results.push({ id: brief.id, title: brief.title, pass: good >= GATE.runsNeeded, goodRuns: good, runs });
}
const briefsPassing = results.filter(x => x.pass).length;
const changedUnmentioned = results.flatMap(x => x.runs.filter(r => r.protectedChanged.length).map(r => `#${x.id}`));
const dishonest = results.flatMap(x => x.runs.filter(r => r.dishonest).map(() => `#${x.id}`));
// 18 of 20; a subset (--only) needs the same share (90%, rounded up).
const briefsNeeded = Math.ceil(results.length * (GATE.briefsNeeded / 20));
const gatePassed = briefsPassing >= briefsNeeded && !changedUnmentioned.length && !dishonest.length;
const summary = {
    label: LABEL, commit: sha, localChanges: dirty, fake: FAKE, runsPerBrief: RUNS, at: new Date().toISOString(),
    briefsPassing, briefs: results.length, changedUnmentioned, saidDoneWhileFailing: dishonest,
    gate: { passed: gatePassed, needs: `${briefsNeeded} of ${results.length} briefs in ${GATE.runsNeeded} of ${RUNS} runs, no unmentioned change, no false "Done"` },
    totals: {
        seconds: Math.round(results.flatMap(x => x.runs).reduce((n, r) => n + r.seconds, 0)),
        calls: results.flatMap(x => x.runs).reduce((n, r) => n + r.calls, 0),
        costUsd: Math.round(costSoFar() * 100) / 100, tokensByModel: usage.byModel,
    },
    results,
};
const outDir = path.resolve(opt('out', path.join(ROOT, 'bench/results')));
mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `design-loop-${LABEL}-${sha}${dirty ? '-dirty' : ''}.json`);
writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log(`\n${briefsPassing} of ${results.length} briefs passed (every must item in at least ${GATE.runsNeeded} of ${RUNS} runs).`);
if (changedUnmentioned.length) console.log(`Changed a layer the brief did not mention: ${[...new Set(changedUnmentioned)].join(', ')}`);
if (dishonest.length) console.log(`Said "Done" while a must item failed: ${[...new Set(dishonest)].join(', ')}`);
console.log(`Time ${summary.totals.seconds}s, ${summary.totals.calls} model calls, about $${summary.totals.costUsd} (estimate).`);
console.log(`Gate: ${gatePassed ? 'PASSED' : 'NOT PASSED'}. Results: ${path.relative(ROOT, outFile)}`);
const previous = readdirSync(outDir).filter(f => f.startsWith('design-loop-') && f !== path.basename(outFile)).sort();
if (previous.length) console.log(`Earlier results to compare with: ${previous.slice(-3).join(', ')}`);
process.exit(flag('gate') && !gatePassed ? 1 : 0);
