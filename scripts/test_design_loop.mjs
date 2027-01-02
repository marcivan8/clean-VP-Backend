// R196 — ROKA's checklist loop. Step 1: honest checks.
// Run: node scripts/test_design_loop.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildChecklist, mergeModelItems } from '../client/src/design-studio/designChecklist.js';
import { createRequire } from 'node:module';
import { checkDesign, setExact, describeGaps, verificationRecord, standardChecks, checkSlidesMatch, alignSlides, innerSlideIndexes } from '../client/src/design-studio/designChecks.js';
import { createGoal } from '../client/src/agent/runs/goalContract.js';
import { runDesignLoop, locksFor, isBetter, LoopStopped } from '../client/src/design-studio/designLoop.js';
import { applyDesignOperations } from '../client/src/design-studio/designOperations.js';

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const F = { w: 1080, h: 1350 };

console.log('\n§1 the poster brief becomes exact items');
const poster = `Poster 1080x1350.
- Words "DON'T EDIT" in Bebas Neue size 300, color #4A5468, at x 72 y 80
- Words "SAY IT!" in Bebas Neue size 460, color #00E5FF, at x 72 y 400, with a cyan glow
- three #00E5FF circles`;
const posterList = buildChecklist(poster, { build: true, format: F });
const t = posterList.items.filter(i => i.kind === 'text');
ok(t.length === 2, 'one text item per quoted line');
ok(JSON.stringify(t[0].expect) === JSON.stringify({ fontFamily: 'Bebas Neue', fontSize: 300, fill: '#4a5468', x: 72, y: 80 }), 'font, size, colour and position of the first line');
ok(t[1].expect.fill === '#00e5ff' && t[1].expect.fontSize === 460 && t[1].expect.y === 400, 'values stay with their own line');
ok(posterList.items.some(i => i.kind === 'effect' && i.expect.effect === 'glow' && i.target.text === 'SAY IT!'), 'the glow belongs to "SAY IT!"');
ok(posterList.items.some(i => i.kind === 'shape' && i.expect.type === 'ellipse' && i.expect.count === 3 && i.expect.fill === '#00e5ff'), 'three cyan circles');
ok(posterList.items.some(i => i.kind === 'format' && i.expect.w === 1080 && i.expect.h === 1350), 'the stated size');
ok(!posterList.items.some(i => i.kind === 'keep'), 'a new design has no keep items');
ok(posterList.items.every(i => poster.replace(/\s+/g, ' ').toLowerCase().includes(i.quote.replace(/\s+/g, ' ').toLowerCase())), 'every item quotes the request');

console.log('\n§2 a wrong value is named on its own layer (limit 3)');
// The old check passed as soon as #00E5FF appeared anywhere: here the cyan is
// on "SAY IT!" while the headline asked for #4A5468 came out cream.
const made = [
    { id: 'background', type: 'bg', fill: '#0b0b0f' },
    { id: 'a', type: 'text', text: "DON'T EDIT", fontFamily: 'Bebas Neue', fontSize: 300, fill: '#f5e6c8', x: 48, y: 80, w: 960, h: 360 },
    { id: 'b', type: 'text', text: 'SAY IT!', fontFamily: 'Bebas Neue', fontSize: 460, fill: '#00E5FF', x: 72, y: 400, w: 960, h: 560 },
];
const r = checkDesign(made, posterList, { format: F });
const gaps = describeGaps(r, 9).join(' | ');
ok(r.mustFailed.length >= 3, 'the failures are counted');
ok(/#4a5468 \(it is #f5e6c8\)/.test(gaps) && /x 72 \(it is 48\)/.test(gaps), 'the cream headline and the x 72 → 48 shift are named');
ok(/no glow on "SAY IT!"/.test(gaps), 'the missing glow is named');
ok(/0 of 3/.test(gaps), 'the missing circles are named');
const v = verificationRecord(r);
ok(v.status === 'failed' && v.observedCount < v.plannedCount && v.unconfirmed.length === r.mustFailed.length, 'the saved verification is the real result (limit 4)');

console.log('\n§3 setExact writes stated values, no model');
const fixed = setExact(made, posterList, r);
const after = checkDesign(fixed.layers, posterList, { format: F });
const head = fixed.layers.find(l => l.id === 'a');
ok(head.fill === '#4a5468' && head.x === 72, 'colour and position written onto the headline');
ok(fixed.layers.find(l => l.id === 'b').textGlow?.color?.toLowerCase() === '#00e5ff', 'the glow is added in the text colour');
ok(after.mustFailed.length === 1 && after.mustFailed[0].kind === 'shape', 'only what needs the model is left (the circles)');
ok(made.find(l => l.id === 'a').fill === '#f5e6c8', 'the input is not mutated');
ok(verificationRecord(checkDesign(fixed.layers, { items: posterList.items.filter(i => i.kind !== 'shape') }, { format: F })).status === 'passed', 'passes once everything holds');

console.log('\n§4 nothing unmentioned moves or goes');
const slide = [
    { id: 'background', type: 'bg', fill: '#111111' },
    { id: 'image_1', type: 'image', name: 'Photo', src: 'p.jpg', x: 0, y: 600, w: 1080, h: 750 },
    { id: 'arrow', type: 'vector', name: 'Arrow', x: 900, y: 1200, w: 80, h: 80 },
    { id: 'title', type: 'text', role: 'headline', name: 'Title', text: 'Hello', fontSize: 80, fill: '#ffffff', x: 72, y: 80, w: 900, h: 100 },
];
const edit = buildChecklist('Keep the picture. Make the headline cyan #00E5FF', { layers: slide, format: F });
const keeps = edit.items.filter(i => i.kind === 'keep');
ok(keeps.some(k => k.target.layerIds[0] === 'image_1' && k.quote === 'Keep the picture.'), '"Keep the picture" keeps the picture, quoting the user');
ok(keeps.some(k => k.target.layerIds[0] === 'arrow' && k.expect.unchanged), 'the arrow was not mentioned: it must stay unchanged');
ok(!keeps.some(k => k.target.layerIds[0] === 'title'), 'the headline is part of the request');
const moved = slide.map(l => l.id === 'arrow' ? { ...l, x: 700 } : l.id === 'image_1' ? null : l).filter(Boolean);
const rk = checkDesign(moved, edit, { format: F, before: slide });
ok(rk.mustFailed.some(i => /Arrow" changed \(x\)/.test(i.reason)) && rk.mustFailed.some(i => /deleted/.test(i.reason)), 'a moved arrow and a deleted picture are caught');
const restored = setExact(moved, edit, rk, { before: slide });
ok(restored.layers.find(l => l.id === 'arrow').x === 900 && restored.layers.some(l => l.id === 'image_1'), 'both are put back');
ok(!checkDesign(slide.map(l => l.id === 'arrow' ? { ...l, x: 901 } : l), edit, { format: F, before: slide }).mustFailed.some(i => i.kind === 'keep'), '2 px tolerance');
const vague = buildChecklist('Clean this up', { layers: slide, format: F });
ok(vague.items.every(i => i.kind !== 'keep' || i.expect.exists), 'a request naming no layer only protects against deletes');
ok(buildChecklist('remove everything', { layers: slide, allowDelete: true, format: F }).items.length === 0, 'an asked delete is not refused');

console.log('\n§5 quotes are copy, not layers or instructions');
const ref = buildChecklist('Make the layer called "Title" bigger', { layers: slide, format: F });
ok(!ref.items.some(i => i.kind === 'text'), 'a quoted layer name is a reference, not words to place');
ok(buildChecklist('Remove "Old title"', { layers: slide, format: F }).items.every(i => i.kind !== 'text'), 'quoted words being removed are not expected on the slide');
ok(buildChecklist('Add "Thumbnails, carousels and calendar"', { layers: slide, format: F }).items.filter(i => i.kind === 'text').length === 1, 'commas inside the quote do not split it');
ok(buildChecklist('Fais une affiche, titre « On en parle » en Anton', { build: true, format: F }).items.some(i => i.kind === 'text' && i.target.text === 'On en parle' && i.expect.fontFamily === 'Anton'), 'French quotes and attributes');

console.log('\n§6 the standard checks');
const std = standardChecks([
    { id: 'background', type: 'bg', fill: '#ffffff' },
    { id: 'grey', type: 'text', text: 'Light grey', fontSize: 40, fill: '#dddddd', x: 72, y: 72, w: 900, h: 60 },
    { id: 'tiny', type: 'text', text: 'Tiny', fontSize: 12, fill: '#000000', x: 72, y: 300, w: 300, h: 30 },
    { id: 'edge', type: 'text', text: 'Edge', fontSize: 60, fill: '#000000', x: 900, y: 500, w: 400, h: 80 },
    { id: 'ph', type: 'text', text: 'Headline', fontSize: 60, fill: '#000000', x: 72, y: 900, w: 600, h: 80 },
    { id: 'over', type: 'text', text: 'Headline two', fontSize: 60, fill: '#000000', x: 80, y: 905, w: 600, h: 80 },
], { format: F });
const has = (check, id) => std.some(s => s.check === check && s.layerId === id);
ok(has('contrast', 'grey'), 'low contrast');
ok(has('size', 'tiny'), 'under 24 px at 1080 wide');
ok(has('inside', 'edge'), 'a box crossing the edge');
ok(has('words', 'ph'), 'placeholder text left');
ok(has('overlap', 'over'), 'text on text');
ok(!standardChecks([{ id: 'w', type: 'text', text: 'Headline', fontSize: 60, fill: '#000', x: 72, y: 72, w: 900, h: 90 }], { format: F, statedWords: ['Headline'] }).some(s => s.check === 'words'), 'words the user asked for are not placeholders');

console.log('\n§7 wiring');
const director = (read('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + read('client/src/design-studio/designRun.js'));
const controller = read('controllers/aiAgentController.js');
ok(/buildChecklist\(textToRun/.test(director) && /const beforeLayers/.test(director) && director.indexOf('buildChecklist(textToRun') < director.indexOf("'/api/ai/design-copilot'"), 'the checklist is written before the design changes');
ok(/check: checkFacts/.test(director) && /const checkFacts = async/.test(director), 'facts are checked after the build and after every repair (the loop calls check)');
ok(/verificationRecord\(checked/.test(director) && !/verification: \{ status: 'passed'/.test(director), 'no hard-coded "passed" verification');
ok(/status: 'not_checked'/.test(director), 'the local shortcut is saved as not checked');
ok(/Done except/.test(director) && /failedCount\s*\?\s*`Done except/.test(director), 'never "Done" while a must item fails');
ok(!/Visual check \$\{/.test(director), 'no "Visual check N/100" in the chat');
ok(/repair: \{\s*findings: task\.findings/.test(director) && !/repairPrompt/.test(director), 'findings go in their own field (limit 2)');
ok(/DESIGN_REQUEST_MAX = 6000/.test(controller) && /prompt\.length > DESIGN_REQUEST_MAX/.test(controller) && /Request: "\$\{prompt\}"\$\{repairText\}/.test(controller), 'requests up to 6,000 characters, longer refused (limit 1)');
ok(/designRepairText\(repair\)/.test(controller) && /Requested items not met yet/.test(controller), 'the repair field reaches the model');
ok(/slice\(0, 80\)\)\}\nRelevant component catalog/.test(controller) && !/summarizeDesignLayers\(layers, selectedLayerId\)\.slice\(0, 40\)/.test(controller), 'the model sees all 80 layers (limit 6)');
ok(createGoal('project_outcome', { request: 'x'.repeat(7000) }).goal.request.length === 6000, 'a saved request keeps 6,000 characters');

console.log('\n§8 step 2: the loop keeps the best version');
const brief8 = 'Words "HELLO" in Anton size 120, color #ff0000, at x 100 y 100. Words "WORLD" in Anton size 120, color #00ff00, at x 100 y 400';
const list8 = buildChecklist(brief8, { build: true, format: F });
const check8 = async (ls) => {
    let checked = checkDesign(ls, list8, { format: F });
    let out = ls;
    if (checked.mustFailed.length) { const ex = setExact(ls, list8, checked); out = ex.layers; checked = checkDesign(out, list8, { format: F }); }
    return { layers: out, checked };
};
const bg = { id: 'background', type: 'bg', fill: '#ffffff' };
const hello = { id: 'h', type: 'text', text: 'HELLO', fontFamily: 'Anton', fontSize: 120, fill: '#ff0000', x: 100, y: 100, w: 700, h: 160 };
const world = { id: 'w', type: 'text', text: 'WORLD', fontFamily: 'Anton', fontSize: 120, fill: '#00ff00', x: 100, y: 400, w: 700, h: 160 };
const clock = () => { let t = 0; return () => (t += 1000); };
const shown = [];
const okReview = async () => ({ ok: true, score: 90, findings: [] });

// The build forgot "WORLD"; the first repair breaks "HELLO" (deletes it) and
// adds WORLD: worse (a passing item now fails), so it must be undone.
let repairs = 0;
const worse = await runDesignLoop({
    act: async () => ({ layers: [bg, hello], applied: 2 }),
    check: check8, review: okReview, now: clock(), show: (ls) => shown.push(ls),
    repair: async () => { repairs++; return repairs === 1 ? { layers: [bg, world], applied: 2 } : { layers: [bg, hello, world], applied: 1 }; },
});
ok(worse.checked.mustFailed.length === 0 && worse.layers.some(l => l.id === 'h') && worse.layers.some(l => l.id === 'w'), 'a worse repair is undone, the next one is kept');
ok(shown.some(ls => ls.length === 2 && ls[1].id === 'h') && shown[shown.length - 1].length === 3, 'the canvas goes back to the best version after the bad repair');
ok(worse.rounds === 2 && worse.reviewed, 'reviewed once the facts pass');

// A repair that never helps stops after 2 rounds without progress.
let calls9 = 0;
const stuck = await runDesignLoop({
    act: async () => ({ layers: [bg, hello], applied: 2 }),
    check: check8, review: okReview, now: clock(),
    repair: async (ls) => { calls9++; return { layers: [...ls], applied: 1 }; },
});
ok(stuck.reason === 'no_progress' && calls9 === 2 && stuck.checked.mustFailed.length === 1, 'two rounds without progress end the loop, the gap stays reported');

// Round and call limits.
const capped = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 2 }), check: check8, review: okReview, now: clock(),
    repair: async (ls, task) => ({ layers: ls, applied: 1 }), limits: { noProgressRounds: 9, rounds: 3 } });
ok(capped.rounds === 3 && capped.reason === 'rounds', 'at most 3 repair rounds');
const callCap = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 2 }), check: check8, review: okReview, now: clock(),
    repair: async (ls) => ({ layers: ls, applied: 1 }), limits: { noProgressRounds: 9, rounds: 9, calls: 3 } });
ok(callCap.calls <= 3 && callCap.reason === 'calls', 'the call budget is respected');
let tick = 0;
const slow = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 2 }), check: check8, review: okReview, now: () => (tick += 40_000),
    repair: async (ls) => ({ layers: ls, applied: 1 }), limits: { noProgressRounds: 9, rounds: 9 } });
ok(slow.reason === 'time', 'the 90 s budget ends the loop');

// Stop keeps the best version.
const stopper = new AbortController();
const stopped = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 2 }), check: check8, review: okReview, now: clock(), signal: stopper.signal,
    repair: async (ls) => { stopper.abort(); return { layers: [bg, world], applied: 1 }; } });
ok(stopped.stopped && stopped.layers.some(l => l.id === 'h'), 'Stop keeps the best version, not the half-done repair');
const early = new AbortController(); early.abort();
let threw = false;
try { await runDesignLoop({ act: async () => ({ layers: [bg], applied: 1 }), check: check8, review: okReview, repair: async () => null, signal: early.signal }); } catch (e) { threw = e instanceof LoopStopped; }
ok(threw, 'Stop before anything was made changes nothing');

console.log('\n§9 severity decides, and the look is checked only once the facts pass');
let reviewCalls = 0;
const lookFirst = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 2 }), check: check8, now: clock(),
    review: async () => { reviewCalls++; return { ok: true, score: 95, findings: [] }; },
    repair: async () => ({ layers: [bg, hello, world], applied: 1 }) });
ok(reviewCalls === 1 && lookFirst.reviewed && lookFirst.checked.mustFailed.length === 0, 'no review while a fact fails; one review once they pass');
const full = async () => ({ layers: [bg, hello, world], applied: 3 });
let fixes = 0;
const lowOnly = await runDesignLoop({ act: full, check: check8, now: clock(), review: async () => ({ ok: true, score: 60, findings: [{ severity: 'low', issue: 'x', fix: 'y' }] }), repair: async () => { fixes++; return null; } });
ok(fixes === 0 && lowOnly.reason === 'passed', 'a low finding (and a low score) triggers nothing');
let highFixes = 0;
const highOne = await runDesignLoop({ act: full, check: check8, now: clock(),
    review: async (ls) => ({ ok: true, score: 70, findings: ls.some(l => l.id === 'badge') ? [] : [{ severity: 'high', issue: 'no hierarchy', fix: 'add a badge' }] }),
    repair: async (ls) => { highFixes++; return { layers: [...ls, { id: 'badge', type: 'rect', fill: '#000000', x: 10, y: 10, w: 20, h: 20 }], applied: 1 }; } });
ok(highFixes === 1 && highOne.layers.some(l => l.id === 'badge') && (highOne.review.findings || []).length === 0, 'a high finding is repaired and the fix kept when it clears it');
let medFixes = 0;
await runDesignLoop({ act: full, check: check8, now: clock(), limits: { rounds: 1 },
    review: async () => ({ ok: true, score: 75, findings: [{ severity: 'medium', issue: 'tight', fix: 'space' }] }),
    repair: async () => { medFixes++; return null; } });
ok(medFixes === 0, 'a medium finding is not repaired with no further round left');
let reviewTries = 0;
const noLook = await runDesignLoop({ act: full, check: check8, now: clock(), review: async () => { reviewTries++; throw new Error('down'); }, repair: async () => null });
ok(reviewTries === 2 && noLook.reviewUnavailable && !noLook.reviewed, 'a failing review is tried twice, then the run finishes on the code checks');

console.log('\n§10 what passes is locked');
const locks = locksFor(checkDesign([bg, hello], list8, { format: F }));
ok(Array.isArray(locks.h) && ['fill', 'fontSize', 'x', 'y', 'text'].every(k => locks.h.includes(k)), 'a passing text locks its stated fields');
const editList = buildChecklist('Make the headline cyan #00E5FF', { layers: slide, format: F });
const editLocksMap = locksFor(checkDesign(slide, editList, { format: F, before: slide }));
ok(editLocksMap.arrow === true && editLocksMap.image_1 === true, 'an unmentioned layer is locked whole');
const guarded = applyDesignOperations(slide, [
    { op: 'update_layer', layerId: 'arrow', patch: { x: 10 } },
    { op: 'delete_layer', layerId: 'image_1' },
    { op: 'update_layer', layerId: 'title', patch: { fill: '#00e5ff', x: 5 } },
], { allowDelete: true, lockedByLayer: { arrow: true, image_1: true, title: ['x'] } });
ok(guarded.layers.find(l => l.id === 'arrow').x === 900 && guarded.layers.some(l => l.id === 'image_1'), 'a locked layer is neither changed nor deleted');
ok(guarded.layers.find(l => l.id === 'title').fill === '#00e5ff' && guarded.layers.find(l => l.id === 'title').x === 72, 'a field lock keeps that field only');
ok(isBetter({ checked: { mustFailed: [{ id: 'a' }], standard: [], items: [] } }, { checked: { mustFailed: [{ id: 'b' }], standard: [], items: [] } }).regressed, 'an item that passed and now fails is a regression');

console.log('\n§11 step 2 wiring');
const dir2 = (read('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + read('client/src/design-studio/designRun.js'));
ok(/runDesignLoop\(\{/.test(dir2) && !/Refining the composition/.test(dir2), 'the chat runs the loop');
ok(/'X-Vibed-Run-Id': newDesignRunId\(\)/.test(dir2) && /design_\$\{crypto\.randomUUID\(\)\}/.test(dir2), 'one design run id per request (one AI operation)');
ok(/'X-Vibed-Agent-Run': agentRunId/.test(dir2) && /makeRun\(outcome\?\.run\?\.id\)/.test(dir2), 'calls count under the agent run budget');
ok(/stopRef\.current\?\.abort\(\)/.test(dir2) && /Stopped\. I kept the best version so far/.test(dir2), 'a Stop button that keeps the best version');
ok(/I could not reach the AI after 2 tries\. Nothing was changed\./.test(dir2), 'two failed tries change nothing and say so');
ok(/lockedByLayer: locks/.test(dir2), 'repairs cannot touch what passes');
const mig = read('migrations/013_design_runs_not_auto.sql');
ok(/left\(run_id, 7\) <> 'design_'/.test(mig) && /create or replace function public\.count_lifetime_auto_runs/.test(mig), 'design runs do not use up free Auto edits');
const ctrl2 = read('controllers/aiAgentController.js');
ok(/layerIds\.has\(item\.layerId\)/.test(ctrl2) && /id: String\(layer\?\.id/.test(ctrl2), 'the critic gets layer ids and returns them');
ok(/do not update or delete them/.test(ctrl2) && /in a different way than before/.test(ctrl2), 'the repair says what is locked and what to rebuild');

console.log('\n§12 step 3: wishes with no exact value');
const guestBrief = 'Thumbnail with both speakers. Make the guest smaller than the host. Title: On en parle';
const modelSays = [
    { kind: 'look', wish: 'The guest appears smaller than the host', quote: 'Make the guest smaller than the host' },
    { kind: 'look', wish: 'Add a red border', quote: 'with a red border' },             // not in the request: dropped
    { kind: 'text', text: 'On en parle', expect: { fontFamily: 'anton', fill: 'red' }, quote: 'Title: On en parle' },
    { kind: 'text', text: 'Invented headline', quote: 'Title: On en parle' },          // words not in the request: dropped
];
const merged = mergeModelItems(buildChecklist(guestBrief, { build: true, format: F }), modelSays, guestBrief);
const lookItem = merged.items.find(i => i.kind === 'look');
ok(lookItem && lookItem.expect.wish === 'The guest appears smaller than the host' && merged.items.filter(i => i.kind === 'look').length === 1, '"make the guest smaller than the host" becomes an item; an invented one is dropped');
const onEn = merged.items.find(i => i.kind === 'text' && i.target.text === 'On en parle');
ok(onEn && onEn.expect.fontFamily === 'Anton' && onEn.expect.fill === undefined && !merged.items.some(i => i.target?.text === 'Invented headline'), 'unquoted exact words kept with exact values only; invented words dropped');
ok(mergeModelItems({ items: [{ id: 't1', kind: 'text', target: { text: 'On en parle' }, expect: {}, quote: 'x' }] }, modelSays, guestBrief).items.filter(i => i.kind === 'text').length === 1, 'nothing code already read is added twice');
const lookOnly = { scope: 'slide', items: [lookItem] };
const pendingCheck = checkDesign([bg], lookOnly, { format: F });
ok(pendingCheck.mustFailed.length === 0 && pendingCheck.pending.length === 1 && verificationRecord(pendingCheck).status === 'partly_checked', 'a look item is pending (not passed) until the critic has seen the design');
const answered = checkDesign([bg], lookOnly, { format: F, looks: { [lookItem.id]: { pass: false, reason: 'the guest is as large as the host' } } });
ok(answered.mustFailed.length === 1 && /as large as the host/.test(describeGaps(answered)[0]), 'a "no" from the critic is a failed item, with its reason');

// The loop: the critic says no, the repair shrinks the guest, the critic says yes.
const guest0 = { id: 'guest', type: 'image', src: 'g.jpg', x: 540, y: 300, w: 500, h: 500 };
let guestReviews = 0;
const lookLoop = await runDesignLoop({
    act: async () => ({ layers: [bg, guest0], applied: 2 }),
    check: async (ls, { looks } = {}) => ({ layers: ls, checked: checkDesign(ls, lookOnly, { format: F, looks }) }),
    review: async (ls) => { guestReviews++; const small = ls.find(l => l.id === 'guest').w < 400; return { ok: true, score: 85, findings: [], looks: [{ id: lookItem.id, pass: small, reason: small ? 'the guest is smaller' : 'the guest is as large as the host' }] }; },
    repair: async (ls, task) => ({ layers: ls.map(l => l.id === 'guest' ? { ...l, w: 300, h: 300 } : l), applied: task.failures.some(f => f.kind === 'look') ? 1 : 0 }),
    now: clock(),
});
ok(lookLoop.checked.mustFailed.length === 0 && lookLoop.layers.find(l => l.id === 'guest').w === 300 && guestReviews === 2, 'the wish is repaired and confirmed by a second look');
ok(isBetter({ checked: { mustFailed: [{ id: 'l1' }], pending: [], standard: [], items: [] } }, { checked: { mustFailed: [], pending: [{ id: 'l1' }], standard: [], items: [] } }).better === false, 'an unchecked wish that failed before still counts as failing');

console.log('\n§13 step 3 wiring');
const dir3 = (read('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + read('client/src/design-studio/designRun.js'));
const ctrl3 = read('controllers/aiAgentController.js');
ok(/call\('\/api\/ai\/design-checklist'/.test(dir3) && dir3.indexOf("'/api/ai/design-checklist'") < dir3.indexOf('const act = async'), 'the model checklist is written before the design changes');
ok(/mergeModelItems\(checklist, await fetchModelChecklist\(deps, \{ textToRun, checklist, layers: beforeLayers \}\), textToRun\)/.test(dir3), 'its items go through the same rules on the client');
ok(/lookItems/.test(dir3) && /looks: Array\.isArray\(body\.looks\)/.test(dir3), 'the review answers the look items');
ok(/Done, but I could not check/.test(dir3), 'an unchecked wish is never reported as done');
ok(/router\.post\('\/design-checklist',\s+authenticateUser, designStudioGate, aiGate, designChecklistHandler\)/.test(read('routes/aiRoutes.js')), '/design-checklist behind the same Pro gate');
ok(/"looks":\[\{"id":"the item id","pass":true or false/.test(ctrl3) && /lookIds\.has\(String\(l\?\.id\)\)/.test(ctrl3), 'the critic answers yes or no per wish, only for the ids asked');
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'test';
let clean = null;
try { clean = createRequire(import.meta.url)('../controllers/aiAgentController.js').cleanChecklistItems; } catch (e) { console.log('  (controller not loadable here: ' + e.message.split('\n')[0] + ')'); }
if (clean) {
    const cleaned = clean(modelSays, guestBrief);
    ok(cleaned.length === 2 && cleaned.every(i => guestBrief.toLowerCase().includes(i.quote.toLowerCase())) && !cleaned.some(i => i.text === 'Invented headline'), 'the server drops items whose quote or words are not in the request');
}

console.log('\n§14 step 4: slides that belong together match');
const mkSlide = (id, size, x, y) => ({ id, layers: [bg,
    { id: `${id}-h`, type: 'text', text: `Headline ${id}`, fontSize: size, fill: '#111111', x, y, w: 900, h: size * 1.3 },
    { id: `${id}-b`, type: 'text', text: 'Body copy', fontSize: 40, fill: '#111111', x, y: y + 300, w: 900, h: 60 }] });
const six = [mkSlide('s1', 140, 60, 100), mkSlide('s2', 96, 72, 120), mkSlide('s3', 80, 72, 120), mkSlide('s4', 96, 48, 120), mkSlide('s5', 96, 72, 160), mkSlide('s6', 120, 60, 400)];
ok(JSON.stringify(innerSlideIndexes(6)) === '[1,2,3,4]' && JSON.stringify(innerSlideIndexes(3)) === '[1,2]', 'inner slides: not the cover, not the closing slide from 4 slides');
const m6 = checkSlidesMatch(six);
ok(m6.target.fontSize === 96 && m6.target.margin === 72 && m6.target.top === 120, 'the shared values are the ones most inner slides use');
ok(m6.mismatches.length === 3 && m6.mismatches.some(x => x.slideId === 's3' && x.key === 'fontSize') && m6.mismatches.some(x => x.slideId === 's4' && x.key === 'margin') && m6.mismatches.some(x => x.slideId === 's5' && x.key === 'top'), 'a different headline size, margin and headline top are each found');
const aligned6 = alignSlides(six, m6);
const after6 = checkSlidesMatch(aligned6.slides);
ok(after6.mismatches.length === 0 && aligned6.fixed.length === 3, 'a 6-slide carousel ends with the same headline size and margins on every inner slide');
ok(aligned6.slides[3].layers.find(l => l.id === 's4-b').x === 72 && aligned6.slides[0] === six[0] && aligned6.slides[5] === six[5], 'the whole text block moves with the margin; the cover and the closing slide are left alone');

let countedCalls = 0;
const noCallLoop = await runDesignLoop({ act: async () => ({ layers: [bg, hello], applied: 0, noCall: true }), check: async (ls) => ({ layers: ls, checked: checkDesign(ls, { items: [] }, { format: F }) }), now: clock(),
    review: async () => { countedCalls++; return { ok: true, findings: [] }; }, repair: async () => null, limits: { calls: 1 } });
ok(countedCalls === 1 && noCallLoop.calls === 1, 'an act that made no model call (a built carousel slide) uses none of the budget: the one allowed call goes to the review');

console.log('\n§15 step 4 wiring');
const dir4 = (read('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + read('client/src/design-studio/designRun.js'));
const page4 = read('client/src/pages/DesignStudioPage.jsx');
ok((dir4.match(/await checkEverySlide\(\{/g) || []).length === 2, 'all-slides edits and carousels both run the loop on every slide');
ok(/limits: \{ rounds: 2, calls: 10, ms: 90_000 \}/.test(dir4), 'per slide: 2 rounds, 10 calls, 90 s');
ok(/captureSlide\(slide\.id, candidate/.test(dir4) && /const captureSlide = async \(pageId, slideLayers, opts = \{\}\)/.test(page4) && /captureSlide=\{captureSlide\}/.test(page4), 'the critic sees each slide, rendered by the canvas capture');
ok(/checkSlidesMatch\(finalSlides\)/.test(dir4) && /alignSlides\(finalSlides, match\)/.test(dir4), 'the inner slides are made to match after the loop');
ok(/undoTo: result\.previous/.test(dir4) && /undoTo = null/.test(page4) && /pages: next, previous: current, builtIds/.test(page4), 'one undo returns to the slides before the carousel');
ok(/headers: carouselRun\.runHeaders/.test(dir4) && /\.\.\.\(headers \? \{ headers \} : \{\}\)/.test(page4), 'the carousel and its checks share one run id');
const gate4 = read('middleware/usageGate.js');
ok(/DESIGN_RUN_MAX_REQUESTS = 80/.test(gate4) && /startsWith\('design_'\)/.test(gate4) && /limit\(runCaps\(runId\)\.max \+ 1\)/.test(gate4) && /RUN_MAX_REQUESTS = 12;/.test(gate4), 'design runs group up to 80 requests; other runs keep 12');
ok(/verification: summary\.verification/.test(dir4) && !/verified: true, domain: 'design_studio', message \} \}\);\n    \};\n\n    const runCarousel/.test(dir4), 'all-slides runs save the real per-slide result');

console.log('\n§16 step 5: the 20-brief benchmark runs the shipped code (fake model, no AI)');
{
    const { BRIEFS } = await import('./bench/design_briefs.mjs');
    ok(BRIEFS.length === 20 && BRIEFS.every((b, i) => b.id === i + 1 && typeof b.expect === 'function' && b.text), 'the benchmark has the 20 briefs, each with its own independent pass conditions');
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, readdirSync: lsDir, rmSync } = await import('node:fs');
    const os = await import('node:os');
    const out = mkdtempSync(path.join(os.tmpdir(), 'bench-'));
    let report = null;
    try {
        execFileSync(process.execPath, ['scripts/bench_design_loop.mjs', '--fake', '--runs', '1', '--only', '2,3,4,5', '--out', out], { cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), stdio: 'pipe', timeout: 120_000 });
        report = JSON.parse(readFileSync(path.join(out, lsDir(out)[0]), 'utf8'));
    } catch (error) { console.log(String(error.stderr || error).slice(0, 600)); }
    finally { rmSync(out, { recursive: true, force: true }); }
    ok(report && report.results.length === 4 && report.results.every(r => r.runs[0].crash === null), 'the harness runs single-slide, all-slides and carousel briefs through designRun.js without crashing');
    ok(report && report.results.find(r => r.id === 3)?.pass && report.results.find(r => r.id === 5)?.pass, 'a brief the fake model can meet is scored as passing');
    ok(report && !report.results.find(r => r.id === 2)?.pass && report.saidDoneWhileFailing.includes('#2') && report.gate.passed === false, 'a brief it cannot meet fails, a "Done" over a failing must item is caught, and the gate says so');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
