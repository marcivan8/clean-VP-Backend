/**
 * designRun.js — R196: one ROKA design request, from the request to the reply,
 * with no React, DOM or store. The chat (DesignStudioAiDirector) and the
 * benchmark (scripts/bench_design_loop.mjs) run THIS code, so what the
 * benchmark measures is what ships.
 *
 * Everything with a side effect comes in `deps`:
 *   call(url, body, timeoutMs) → a fetch-like Response ({ ok, status, json() })
 *   capture(layers)            → a preview data URL of those layers, or null
 *   captureSlide(id, layers)   → the same for one slide of several
 *   show(layers)               → put a version on the canvas
 *   progress(text)             → one short line of progress
 *   signal                     → the Stop signal
 *   loadFonts(layers)          → wait for the fonts (browser); optional
 */
import { applyDesignOperations, buildComponentCatalog, isBuildRequest, hasCanvasContent } from './designOperations.js';
import { withoutQuoted, asksToRemove } from './quotedText.js';
import { brandKitForBrief, statedFontSizes, namesColours, asksForNewWords, asksToMove } from './briefConstraints.js';
import { buildChecklist, mergeModelItems } from './designChecklist.js';
import { checkDesign, setExact, describeGaps, checkSlidesMatch, alignSlides, describeSlideMismatch } from './designChecks.js';
import { runDesignLoop, LOOP_LIMITS, LoopStopped, repairableStandard } from './designLoop.js';

/** A design call that failed before anything changed: the reply says why. */
export class ActError extends Error {
    constructor(message, { quota = false } = {}) { super(message); this.name = 'ActError'; this.quota = quota; }
}

/** A fresh id grouping one request's calls into one AI operation (R148 / R196). */
export const newDesignRunId = () => {
    try { if (typeof crypto !== 'undefined' && crypto.randomUUID) return `design_${crypto.randomUUID()}`; } catch { /* fall through */ }
    return `design_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
};

/**
 * What the request allows (R170–R195): build or edit, deletes, the brand kit
 * without its colours when the brief names colours, which fields an edit and a
 * repair may not change.
 */
export function requestPolicy(textToRun, { layers = [], brandKit = null } = {}) {
    const canvasHasContent = hasCanvasContent(layers);
    const build = isBuildRequest(textToRun, { canvasHasContent });
    const routeText = withoutQuoted(textToRun);
    const allowDelete = build || asksToRemove(textToRun);
    const briefKit = brandKitForBrief(brandKit, textToRun);
    // R195: an edit that is not about placement keeps every layer where it is.
    const keepPlacement = !build && !asksToMove(textToRun);
    const statesPositions = /\b[xy]\s*[:=]?\s*-?\d/i.test(routeText);
    const editLocks = [
        ...(build || asksForNewWords(textToRun) ? [] : ['text']),
        ...(keepPlacement ? ['x', 'y'] : []),
    ];
    const repairLocks = ['text',
        ...(statedFontSizes(textToRun).length ? ['fontSize'] : []),
        ...(namesColours(textToRun) ? ['fill', 'stroke', 'textGradient', 'textGlow', 'textShadow'] : []),
        ...(keepPlacement || statesPositions ? ['x', 'y'] : [])];
    return { canvasHasContent, build, routeText, allowDelete, briefKit, keepPlacement, statesPositions, editLocks, repairLocks };
}

const json = async (res) => { try { return await res.json(); } catch { return null; } };
const formatBody = (format, selectedFormat) => ({ w: format?.w || 1280, h: format?.h || 720, id: format?.id || selectedFormat });

/** The model's checklist items, or [] when the call fails (ROKA goes on with what code read). */
export async function fetchModelChecklist(deps, { textToRun, checklist, layers }) {
    try {
        const res = await deps.call('/api/ai/design-checklist', {
            prompt: textToRun,
            items: (checklist?.items || []).filter(i => !i.auto).map(i => ({ kind: i.kind, quote: i.quote })),
            layers: (layers || []).map(l => ({ id: l.id, type: l.type, name: l.name, text: l.text })),
        }, 15_000);
        const body = await json(res);
        if (res.status === 402) throw new ActError(body?.message || 'You have used your AI operations for this month.', { quota: true });
        return res.ok && body?.success ? (body.items || []) : [];
    } catch (error) {
        if (error instanceof ActError) throw error;
        if (deps.signal?.aborted) throw new LoopStopped();
        return [];
    }
}

/**
 * One design, start to finish.
 * @returns {{ loop, checklist, askedCount, data, reply, beforeLayers }}
 * @throws ActError (nothing changed; the message says why), LoopStopped (stopped before the first result)
 */
export async function runSingleDesign(deps, {
    textToRun, layers, selectedLayerIds = [], format, selectedFormat = null, brandKit = null,
    media = [], mediaAssets = [], components = [],
    sourceFrameImage = null, sourceFrameContext = '', sourceNarrativeContext = '', selectedFrameAsset = null,
    frameCalls = 0, frameNote = '',
}) {
    const policy = requestPolicy(textToRun, { layers, brandKit });
    const { build, allowDelete, briefKit, keepPlacement, editLocks, repairLocks } = policy;
    const progress = deps.progress || (() => {});

    // R196: the checklist is written before any layer changes, and it
    // decides what ROKA may call done.
    const beforeLayers = Array.isArray(layers) ? layers.map(l => ({ ...l })) : [];
    let checklist = buildChecklist(textToRun, { layers: beforeLayers, selectedLayerIds, build, allowDelete, media: mediaAssets, format });
    // R196 step 3: one short model call adds what code cannot read.
    progress('Reading your request');
    const checklistCalls = 1;
    checklist = mergeModelItems(checklist, await fetchModelChecklist(deps, { textToRun, checklist, layers: beforeLayers }), textToRun);
    const askedCount = checklist.items.filter(i => !i.auto).length;
    progress(askedCount ? `Reading your request: ${askedCount} thing${askedCount === 1 ? '' : 's'} to do` : 'Building the design');

    // Check the facts, write any stated value that is wrong straight onto
    // its layer (no model call), and check again.
    const checkFacts = async (candidate, { looks = null } = {}) => {
        try { await deps.loadFonts?.(candidate); } catch { /* measured with the fallback font */ }
        let checked = checkDesign(candidate, checklist, { format, before: beforeLayers, looks });
        let out = candidate;
        if (checked.mustFailed.some(i => i.kind !== 'look')) {
            const exact = setExact(candidate, checklist, checked, { before: beforeLayers });
            if (exact.fixed.length) {
                out = exact.layers;
                // Written values change the picture: the critic's answers no longer apply.
                checked = checkDesign(out, checklist, { format, before: beforeLayers });
            }
        }
        return { layers: out, checked };
    };
    const modelMedia = selectedFrameAsset
        ? [...media.filter(item => item.id !== selectedFrameAsset.id).slice(-19), selectedFrameAsset]
        : media.slice(0, 20);
    const keepSizes = statedFontSizes(textToRun).length > 0;
    const copilotBase = (current) => ({
        layers: Array.isArray(current) ? current : [],
        selectedLayerId: selectedLayerIds[0] || null,
        format: formatBody(format, selectedFormat),
        brandKit: briefKit,
        catalog: buildComponentCatalog(components),
        media: modelMedia.map(m => ({ id: m.id, name: m.name })),
        sourceFrameContext,
        sourceNarrativeContext,
    });
    let data = null;
    const act = async () => {
        progress('Building the design');
        for (let attempt = 0; attempt < 2; attempt++) {
            let res, body;
            try {
                res = await deps.call('/api/ai/design-copilot', { ...copilotBase(layers), prompt: textToRun, mode: build ? 'build' : 'edit', sourceFrameImage }, 24_000);
                body = await json(res);
            } catch {
                if (deps.signal?.aborted) throw new LoopStopped();
                continue;
            }
            if (res.status === 402) throw new ActError(body?.message || 'You have used your AI operations for this month.', { quota: true });
            if (res.status === 400 || res.status === 429) throw new ActError(body?.error || body?.message || 'The AI could not design that. Try describing it differently.');
            if (!res.ok || !body?.success) continue;
            data = body;
            const applied = applyDesignOperations(layers, body.operations, { components, media, format, mode: build ? 'build' : 'edit', allowDelete, lockedKeys: editLocks, keepFontSizes: keepSizes });
            if (applied.applied === 0) {
                // R30: never "done" over an unchanged canvas.
                throw new ActError(`Nothing was changed. ${applied.skipped.length ? `The AI proposed ${applied.skipped.slice(0, 3).join(', ')}, which could not be applied.` : 'The AI did not propose a usable change.'}`);
            }
            if (selectedFrameAsset && !applied.layers.some(layer => layer.type === 'image' && layer.src === selectedFrameAsset.url)) {
                const backgroundIndex = applied.layers.findIndex(layer => layer.type === 'bg' || layer.id === 'background');
                applied.layers.splice(backgroundIndex >= 0 ? backgroundIndex + 1 : 0, 0, {
                    id: `source-frame-layer-${Date.now()}`, name: selectedFrameAsset.name, type: 'image', origin: 'design-studio-source-frame',
                    src: selectedFrameAsset.url, x: 0, y: 0, w: Number(format?.w) || 1280, h: Number(format?.h) || 720,
                    imageFit: 'cover', opacity: 100, visible: true, locked: false,
                });
                applied.applied += 1;
            }
            return { ...applied, extraCalls: attempt };
        }
        throw new ActError('I could not reach the AI after 2 tries. Nothing was changed. Try again?');
    };
    const review = async (candidate) => {
        const preview = deps.capture ? await deps.capture(candidate) : null;
        if (!preview) return null;
        const lookItems = checklist.items.filter(i => i.kind === 'look').map(i => ({ id: i.id, wish: i.expect.wish }));
        const res = await deps.call('/api/ai/design-review', { preview, brief: textToRun, narrativeContext: sourceNarrativeContext, format, brandKit: briefKit, layers: candidate, lookItems }, 30_000);
        const body = await json(res);
        return res.ok && body?.success
            ? { ok: true, score: body.score, findings: Array.isArray(body.findings) ? body.findings : [], looks: Array.isArray(body.looks) ? body.looks : [] }
            : { ok: false };
    };
    // Layers that were already on the slide keep their place during a
    // repair when the request was not about placement.
    const placementLocks = keepPlacement ? Object.fromEntries(beforeLayers.map(l => [l.id, ['x', 'y']])) : {};
    const repairGlobalLocks = repairLocks.filter(k => k !== 'x' && k !== 'y');
    const repair = async (current, task) => {
        const locks = { ...placementLocks };
        for (const [id, lock] of Object.entries(task.locks)) locks[id] = lock === true || locks[id] === true ? true : [...new Set([...(locks[id] || []), ...lock])];
        const failedItems = [...describeGaps({ mustFailed: task.failures }, 10), ...task.standard.slice(0, 6).map(x => x.detail)];
        const res = await deps.call('/api/ai/design-copilot', {
            ...copilotBase(current), prompt: textToRun, mode: 'edit',
            repair: {
                findings: task.findings, failedItems,
                locked: Object.entries(locks).filter(([, v]) => v === true).map(([id]) => id),
                rebuild: task.rebuild.map(i => `${describeGaps({ mustFailed: [i] }, 1)[0]} (already tried ${task.round - 1} time${task.round - 1 === 1 ? '' : 's'}: take a different approach for this part only)`),
            },
        }, 18_000);
        const body = await json(res);
        if (!res.ok || !body?.success) return null;
        return applyDesignOperations(current, body.operations, { components, media, format, mode: 'edit', allowDelete, lockedKeys: repairGlobalLocks, lockedByLayer: locks, keepFontSizes: keepSizes });
    };
    const loop = await runDesignLoop({
        act,
        check: checkFacts,
        review,
        repair,
        show: deps.show || (() => {}),
        progress,
        signal: deps.signal || null,
        now: deps.now || Date.now,
        limits: { calls: Math.max(4, LOOP_LIMITS.calls - frameCalls - checklistCalls) },
    });
    return { loop, checklist, askedCount, data, beforeLayers, reply: composeSingleReply({ loop, askedCount, data, frameNote }) };
}

/** The reply: the checklist's result. ROKA never says "Done" while a must item fails. */
export function composeSingleReply({ loop, askedCount, data, frameNote = '' }) {
    const result = { ...loop.first, layers: loop.layers };
    const { checked, reviewed } = loop;
    const gaps = describeGaps(checked, 3);
    const failedCount = checked.mustFailed.length;
    const askedPassed = checked.items.filter(i => !i.auto && i.pass).length;
    const headline = loop.stopped
        ? `Stopped. I kept the best version so far${askedCount ? `: ${askedPassed} of ${askedCount} done` : ''}.`
        : failedCount
            ? `Done except ${failedCount === 1 ? 'one' : failedCount}: ${gaps.join('; ')}.`
            : checked.pending?.length
                ? `Done, but I could not check ${checked.pending.length === 1 ? 'one thing' : `${checked.pending.length} things`} you asked for: ${checked.pending.slice(0, 2).map(i => i.expect?.wish || i.quote).join('; ')}.`
            : askedCount ? `Done. All ${askedCount} thing${askedCount === 1 ? '' : 's'} you asked for ${askedCount === 1 ? 'is' : 'are'} in place.`
                : (data?.message || 'Updated the design.');
    const looks = repairableStandard(checked).slice(0, 2).map(x => x.detail);
    const stillHigh = (loop.review?.findings || []).filter(f => f.severity === 'high').slice(0, 1).map(f => f.issue);
    const qualityNote = loop.reviewUnavailable && !reviewed ? ' I could not review the look this time.' : '';
    const note = `${result.skipped?.length ? ` Skipped: ${result.skipped.slice(0, 3).join(', ')}.` : ''}${result.warnings?.length ? ` Kept your size: ${result.warnings.slice(0, 2).join('; ')}.` : ''}${[...looks, ...stillHigh].length ? ` Worth a look: ${[...looks, ...stillHigh].join('; ')}.` : ''}`;
    return `${headline}${note}${qualityNote}${frameNote} One undo reverts it.`;
}

/** The AI edit of one slide of several (tried twice). */
export async function copilotSlideAct(deps, { slide, index, count, text, format, selectedFormat, briefKit, components, media, allowDelete, editLocks, keepSizes }) {
    for (let attempt = 0; attempt < 2; attempt++) {
        let res, body;
        try {
            res = await deps.call('/api/ai/design-copilot', {
                prompt: `${text}\n(This is slide ${index + 1} of ${count}; apply the request to this slide.)`,
                mode: 'edit', layers: slide.layers, selectedLayerId: null,
                format: formatBody(format, selectedFormat),
                brandKit: briefKit, catalog: buildComponentCatalog(components), media: media.slice(0, 20).map(m => ({ id: m.id, name: m.name })),
            }, 24_000);
            body = await json(res);
        } catch {
            if (deps.signal?.aborted) throw new LoopStopped();
            continue;
        }
        if (res.status === 402) throw new ActError(body?.message || 'no AI operations left this month', { quota: true });
        if (!res.ok || !body?.success) continue;
        const result = applyDesignOperations(slide.layers, body.operations, { components, media, format, mode: 'edit', allowDelete, lockedKeys: editLocks, keepFontSizes: keepSizes });
        if (result.applied === 0) throw new ActError('nothing to change');
        return { ...result, extraCalls: attempt };
    }
    throw new ActError('the AI could not be reached after 2 tries');
}

/**
 * R196 step 4: the loop on every slide, each slide with its own limits
 * (2 repair rounds, 10 calls, 90 s), then one check that the inner slides
 * match each other (headline size, left margin, headline top), fixed by code.
 * Returns { changed: {slideId: layers}, reports, stopped, aligned, quota }.
 */
export async function runEverySlide(deps, { slides, text, actFor, checklistFor, allowDelete, repairLocks = ['text'], briefKit, format, selectedFormat = null, components = [], media = [] }) {
    const keepSizes = statedFontSizes(text).length > 0;
    const changed = {};
    const reports = [];
    let stopped = false;
    let quota = '';
    for (let i = 0; i < slides.length; i++) {
        if (deps.signal?.aborted) { stopped = true; break; }
        const slide = slides[i];
        const before = slide.layers.map(l => ({ ...l }));
        const checklist = checklistFor(slide, i);
        const check = async (candidate, { looks = null } = {}) => {
            try { await deps.loadFonts?.(candidate); } catch { /* fallback font widths */ }
            let checked = checkDesign(candidate, checklist, { format, before, looks });
            let out = candidate;
            if (checked.mustFailed.some(item => item.kind !== 'look')) {
                const exact = setExact(candidate, checklist, checked, { before });
                if (exact.fixed.length) { out = exact.layers; checked = checkDesign(out, checklist, { format, before }); }
            }
            return { layers: out, checked };
        };
        const review = async (candidate) => {
            const preview = deps.captureSlide ? await deps.captureSlide(slide.id, candidate) : null;
            if (!preview) return null;
            const lookItems = checklist.items.filter(item => item.kind === 'look').map(item => ({ id: item.id, wish: item.expect.wish }));
            const res = await deps.call('/api/ai/design-review', { preview, brief: `${text}\n(Slide ${i + 1} of ${slides.length}.)`, format, brandKit: briefKit, layers: candidate, lookItems }, 30_000);
            const body = await json(res);
            return res.ok && body?.success ? { ok: true, score: body.score, findings: body.findings || [], looks: body.looks || [] } : { ok: false };
        };
        const repair = async (current, task) => {
            const res = await deps.call('/api/ai/design-copilot', {
                prompt: text, mode: 'edit', layers: current, selectedLayerId: null,
                format: formatBody(format, selectedFormat),
                brandKit: briefKit, catalog: buildComponentCatalog(components), media: media.slice(0, 20).map(m => ({ id: m.id, name: m.name })),
                repair: {
                    findings: task.findings,
                    failedItems: [`This is slide ${i + 1} of ${slides.length}.`, ...describeGaps({ mustFailed: task.failures }, 10), ...task.standard.slice(0, 6).map(x => x.detail)],
                    locked: Object.entries(task.locks).filter(([, v]) => v === true).map(([id]) => id),
                    rebuild: task.rebuild.map(item => `${describeGaps({ mustFailed: [item] }, 1)[0]} (take a different approach for this part only)`),
                },
            }, 18_000);
            const body = await json(res);
            if (!res.ok || !body?.success) return null;
            return applyDesignOperations(current, body.operations, { components, media, format, mode: 'edit', allowDelete, lockedKeys: repairLocks.filter(k => k !== 'x' && k !== 'y'), lockedByLayer: task.locks, keepFontSizes: keepSizes });
        };
        try {
            const out = await runDesignLoop({
                act: () => actFor(slide, i, { components, media, keepSizes }),
                check, review, repair,
                progress: (line) => deps.progress?.(`Slide ${i + 1} of ${slides.length}: ${line}`),
                signal: deps.signal || null,
                now: deps.now || Date.now,
                limits: { rounds: 2, calls: 10, ms: 90_000 },
            });
            if (JSON.stringify(out.layers) !== JSON.stringify(slide.layers)) changed[slide.id] = out.layers;
            reports.push({ index: i, slideId: slide.id, checked: out.checked, reviewed: out.reviewed, reviewUnavailable: out.reviewUnavailable, rounds: out.rounds, calls: out.calls, score: out.review?.score ?? null });
            if (out.stopped) { stopped = true; break; }
        } catch (error) {
            if (error instanceof LoopStopped) { stopped = true; break; }
            reports.push({ index: i, slideId: slide.id, error: error?.message || 'The AI could not be reached.' });
            if (error?.quota) { quota = error.message; break; }
        }
    }
    // The slides as they now are, then the inner slides made to match.
    const finalSlides = slides.map(slide => (changed[slide.id] ? { ...slide, layers: changed[slide.id] } : slide));
    const match = checkSlidesMatch(finalSlides);
    let aligned = [];
    if (!stopped && match.mismatches.length) {
        const out = alignSlides(finalSlides, match);
        aligned = match.mismatches;
        for (const slide of out.slides) if (out.fixed.includes(slide.id)) changed[slide.id] = slide.layers;
    }
    return { changed, reports, stopped, aligned, quota };
}

/** What the slides report adds up to, for the reply and the saved run. */
export function slidesSummary(reports, aligned) {
    const gaps = [];
    for (const r of reports) {
        if (r.error) gaps.push(`slide ${r.index + 1}: ${r.error}`);
        else for (const g of describeGaps(r.checked, 2)) gaps.push(`slide ${r.index + 1}: ${g}`);
    }
    const unreviewed = reports.filter(r => !r.error && !r.reviewed).map(r => r.index + 1);
    const verification = {
        status: gaps.length ? 'failed' : unreviewed.length ? 'partly_checked' : 'passed', completed: true, domains: ['design_studio'],
        plannedCount: reports.reduce((n, r) => n + (r.checked?.total || 0), 0),
        observedCount: reports.reduce((n, r) => n + (r.checked?.passed || 0), 0),
        unconfirmed: gaps.slice(0, 40),
        slides: reports.map(r => ({ index: r.index, ...(r.error ? { error: String(r.error).slice(0, 160) } : {
            status: r.checked.mustFailed.length ? 'failed' : 'passed', rounds: r.rounds, calls: r.calls, reviewed: r.reviewed, score: r.score }) })),
        matched: aligned.slice(0, 20).map(describeSlideMismatch),
    };
    const matchNote = aligned.length ? ` Made the inner slides match: ${[...new Set(aligned.map(m => m.index + 1))].map(n => `slide ${n}`).join(', ')} (${[...new Set(aligned.map(m => (m.key === 'fontSize' ? 'headline size' : m.key === 'margin' ? 'left margin' : 'headline position')))].join(', ')}).` : '';
    const gapNote = gaps.length ? ` Not done yet: ${gaps.slice(0, 3).join('; ')}${gaps.length > 3 ? ` and ${gaps.length - 3} more` : ''}.` : '';
    const lookNote = unreviewed.length && reports.length ? ` I could not review the look of slide${unreviewed.length === 1 ? '' : 's'} ${unreviewed.join(', ')}.` : '';
    return { gaps, verification, note: `${matchNote}${gapNote}${lookNote}` };
}

export default { ActError, newDesignRunId, requestPolicy, fetchModelChecklist, runSingleDesign, composeSingleReply, copilotSlideAct, runEverySlide, slidesSummary };
