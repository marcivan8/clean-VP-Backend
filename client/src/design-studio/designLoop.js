/**
 * designLoop.js — R196 step 2: ROKA repeats until the checks pass or the
 * rounds run out, and always ends on the best version it reached.
 *
 *   checklist → act → check the facts (code) → check the look (vision, only
 *   once the facts pass) → repair only what failed → check again → report
 *
 * Everything with a side effect is passed in (the model calls, the preview,
 * the canvas, the clock, the Stop signal), so the loop runs in tests with fakes.
 *
 * Keeping a repair: only if fewer must items fail, or the same number fail
 * with fewer high findings (then fewer medium). An item that passed and now
 * fails means the repair made things worse: the best version is put back.
 * Severity decides, not the score: a high finding triggers a repair, a medium
 * one only while a further round is left, a low one never.
 */

export const LOOP_LIMITS = Object.freeze({ rounds: 3, calls: 10, ms: 90_000, noProgressRounds: 2 });

export class LoopStopped extends Error {
    constructor() { super('Stopped by the user.'); this.name = 'LoopStopped'; }
}

const high = (review) => (review?.findings || []).filter(f => f.severity === 'high');
const medium = (review) => (review?.findings || []).filter(f => f.severity === 'medium');
const failedIds = (checked) => new Set((checked?.mustFailed || []).map(i => i.id));
const EXACT_KEYS = ['fontFamily', 'fontSize', 'fill', 'x', 'y'];
const EFFECT_KEY = { glow: 'textGlow', shadow: 'textShadow', gradient: 'textGradient' };

/** Items the model can act on (the slide size is not the model's to change). */
const repairableFailures = (checked) => (checked?.mustFailed || []).filter(i => i.kind !== 'format');

/**
 * Standard-check failures the model may fix: not those on a layer whose stated
 * size or position is the cause (a 460 px headline wider than the slide is the
 * user's call, reported, never "fixed" by shrinking it).
 */
export function repairableStandard(checked) {
    const stated = new Map();
    for (const item of checked?.items || []) {
        if (item.kind === 'text' && item.pass && item.layerId) stated.set(item.layerId, Object.keys(item.expect || {}));
    }
    return (checked?.standard || []).filter(s => {
        const keys = stated.get(s.layerId);
        if (!keys) return true;
        if (s.check === 'fits' || s.check === 'inside') return !keys.some(k => ['fontSize', 'x', 'y'].includes(k));
        if (s.check === 'size') return !keys.includes('fontSize');
        if (s.check === 'contrast') return !keys.includes('fill');
        return true;
    });
}

/** What already matches is locked: stated fields on passing items, whole kept layers. */
export function locksFor(checked) {
    const locks = {};
    const add = (id, keys) => {
        if (!id) return;
        if (keys === true) { locks[id] = true; return; }
        if (locks[id] === true) return;
        locks[id] = [...new Set([...(locks[id] || []), ...keys])];
    };
    for (const item of checked?.items || []) {
        if (!item.pass) continue;
        if (item.kind === 'keep' && item.expect?.unchanged) add(item.target?.layerIds?.[0], true);
        else if (item.kind === 'text') add(item.layerId, ['text', ...Object.keys(item.expect || {}).filter(k => EXACT_KEYS.includes(k))]);
        else if (item.kind === 'effect') add(item.layerId, [EFFECT_KEY[item.expect?.effect]].filter(Boolean));
        else if (item.kind === 'media') add(item.layerId, ['src', 'visible', 'opacity']);
    }
    return locks;
}

/** Is `cand` better than `best`? (Never when a passing item broke.) */
export function isBetter(best, cand) {
    const before = failedIds(best.checked);
    const regressed = (cand.checked?.mustFailed || []).some(i => !before.has(i.id));
    if (regressed) return { better: false, regressed: true };
    // A look item the critic has not seen on the new version yet still counts
    // as failing when it failed before: a repair is not "better" just because
    // nobody has looked at it.
    const stillOpen = (cand.checked?.pending || []).filter(i => before.has(i.id)).length;
    const a = best.checked.mustFailed.length, b = cand.checked.mustFailed.length + stillOpen;
    if (b < a) return { better: true };
    if (b > a) return { better: false };
    if (!cand.review || !best.review) {
        const sa = repairableStandard(best.checked).length, sb = repairableStandard(cand.checked).length;
        return { better: sb < sa, needsLook: sb >= sa };
    }
    const ha = high(best.review).length, hb = high(cand.review).length;
    if (hb !== ha) return { better: hb < ha };
    const ma = medium(best.review).length, mb = medium(cand.review).length;
    if (mb !== ma) return { better: mb < ma };
    return { better: repairableStandard(cand.checked).length < repairableStandard(best.checked).length };
}

/** A short name for what the next round fixes ("the headline colour"). */
function nextFixLabel(failures, standard, findings) {
    const item = failures[0];
    if (item) {
        if (item.kind === 'text') {
            const key = item.wrong?.[0]?.key;
            const what = key === 'fill' ? 'colour' : key === 'fontSize' ? 'size' : key === 'fontFamily' ? 'font' : key ? 'position' : 'words';
            return `"${String(item.target?.text || '').slice(0, 24)}" ${what}`;
        }
        if (item.kind === 'effect') return `the ${item.expect?.effect} on "${String(item.target?.text || '').slice(0, 24)}"`;
        if (item.kind === 'shape') return `the ${item.expect?.type === 'ellipse' ? 'circles' : `${item.expect?.type}s`}`;
        if (item.kind === 'keep') return `"${item.label || 'a layer'}"`;
        if (item.kind === 'media') return 'the picture';
        if (item.kind === 'look') return String(item.expect?.wish || 'the look').replace(/\.$/, '').slice(0, 60).replace(/^./, c => c.toLowerCase());
    }
    if (standard[0]) return { fits: 'text that does not fit', inside: 'text at the edge', overlap: 'overlapping text', contrast: 'the contrast', size: 'text that is too small', words: 'placeholder text' }[standard[0].check] || 'the layout';
    if (findings[0]) return `the ${findings[0].area || 'design'}`;
    return 'the design';
}

/**
 * @param {object} deps
 *   act():            → { layers, ... }                  one model call (the build/edit)
 *   check(layers, { looks }): → { layers, checked }     code checks + setExact, no call; `looks`
 *                     are the critic's answers to the look items for these layers
 *   review(layers):   → { ok, score, findings, looks: [{id, pass, reason}] } | null
 *                     one call; null = no preview (no call)
 *   repair(layers, task): → { layers, applied } | null   one call
 *   show(layers), progress(text), signal, now, limits
 * @returns {Promise<object>} { layers, checked, review, reviewed, reviewUnavailable,
 *   rounds, calls, stopped, reason, first }
 */
export async function runDesignLoop({ act, check, review, repair, show = () => {}, progress = () => {}, signal = null, now = Date.now, limits = LOOP_LIMITS } = {}) {
    const lim = { ...LOOP_LIMITS, ...(limits || {}) };
    const started = now();
    let calls = 0;
    let rounds = 0;
    let noProgress = 0;
    let reviewUnavailable = false;
    let reason = 'passed';
    const tried = new Map(); // item id → rounds it was asked for
    const stoppedNow = () => !!signal?.aborted;
    const canCall = () => calls < lim.calls && now() - started < lim.ms;

    if (stoppedNow()) throw new LoopStopped();
    calls++;
    const first = await act();
    // An act that made no model call (a carousel slide already built, the local
    // parser) does not use the budget; one that retried used two.
    if (first?.noCall) calls--;
    calls += Math.max(0, Number(first?.extraCalls) || 0);
    if (stoppedNow()) throw new LoopStopped();
    progress('Checking the result');
    let best = { ...(await check(first.layers)), review: null };
    show(best.layers);

    // Vision review with one retry; after two failures the look is not reviewed again.
    const look = async (layers) => {
        for (let attempt = 0; attempt < 2 && !reviewUnavailable; attempt++) {
            if (!canCall() || stoppedNow()) return null;
            calls++;
            let out = null;
            try { out = await review(layers); } catch (error) { if (stoppedNow()) throw new LoopStopped(); out = { ok: false, error }; }
            if (out === null) { calls--; reviewUnavailable = true; return null; } // no preview: nothing was sent
            if (out?.ok) return { ...out, looks: Object.fromEntries((out.looks || []).map(l => [l.id, l])) };
        }
        reviewUnavailable = true;
        return null;
    };

    const result = (stopped = false) => ({
        layers: best.layers, checked: best.checked, review: best.review,
        reviewed: !!best.review, reviewUnavailable, rounds, calls, stopped, reason: stopped ? 'stopped' : reason, first,
    });

    try {
        for (;;) {
            if (stoppedNow()) throw new LoopStopped();
            if (!best.review && !reviewUnavailable && best.checked.mustFailed.length === 0) {
                progress('Checking the result');
                best.review = await look(best.layers);
                if (best.review) best.checked = (await check(best.layers, { looks: best.review.looks })).checked;
            }
            const failures = repairableFailures(best.checked);
            const standard = repairableStandard(best.checked);
            const findings = [...high(best.review), ...(rounds + 1 < lim.rounds ? medium(best.review) : [])];
            if (!failures.length && !standard.length && !findings.length) { reason = best.checked.mustFailed.length ? 'cannot_fix' : 'passed'; break; }
            if (rounds >= lim.rounds) { reason = 'rounds'; break; }
            if (!canCall()) { reason = now() - started >= lim.ms ? 'time' : 'calls'; break; }
            rounds++;
            progress(`Fixing ${nextFixLabel(failures, standard, findings)} (${rounds} of ${lim.rounds})`);
            for (const item of failures) tried.set(item.id, (tried.get(item.id) || 0) + 1);
            const rebuild = failures.filter(i => tried.get(i.id) >= 2);
            calls++;
            let out = null;
            try {
                out = await repair(best.layers, { failures, standard, findings, locks: locksFor(best.checked), rebuild, round: rounds });
            } catch {
                if (stoppedNow()) throw new LoopStopped();
                out = null;
            }
            if (stoppedNow()) throw new LoopStopped();
            let kept = false;
            if (out?.layers && out.applied > 0) {
                const cand = { ...(await check(out.layers)), review: null };
                let verdict = isBetter(best, cand);
                if (!verdict.regressed && verdict.needsLook && cand.checked.mustFailed.length === 0 && best.review) {
                    show(cand.layers);
                    cand.review = await look(cand.layers);
                    if (cand.review) {
                        cand.checked = (await check(cand.layers, { looks: cand.review.looks })).checked;
                        verdict = isBetter(best, cand);
                    }
                }
                if (verdict.better) { best = cand; kept = true; }
            }
            show(best.layers); // a rejected repair is never left on the canvas
            noProgress = kept ? 0 : noProgress + 1;
            if (noProgress >= lim.noProgressRounds) { reason = 'no_progress'; break; }
        }
    } catch (error) {
        if (error instanceof LoopStopped) { show(best.layers); return result(true); }
        throw error;
    }
    return result(false);
}

export default { runDesignLoop, LOOP_LIMITS, LoopStopped, locksFor, isBetter, repairableStandard };
