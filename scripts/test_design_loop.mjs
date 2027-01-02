// R196 — ROKA's checklist loop. Step 1: honest checks.
// Run: node scripts/test_design_loop.mjs
import { readFileSync } from 'node:fs';
import { buildChecklist } from '../client/src/design-studio/designChecklist.js';
import { checkDesign, setExact, describeGaps, verificationRecord, standardChecks } from '../client/src/design-studio/designChecks.js';
import { createGoal } from '../client/src/agent/runs/goalContract.js';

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
const director = read('client/src/design-studio/components/DesignStudioAiDirector.jsx');
const controller = read('controllers/aiAgentController.js');
ok(/buildChecklist\(textToRun/.test(director) && /const beforeLayers/.test(director) && director.indexOf('buildChecklist(textToRun') < director.indexOf("'/api/ai/design-copilot'"), 'the checklist is written before the design changes');
ok(/checkFacts\(result\.layers\)/.test(director) && /checkFacts\(refined\.layers\)/.test(director), 'facts are checked after the build and after the repair');
ok(/verificationRecord\(checked/.test(director) && !/verification: \{ status: 'passed'/.test(director), 'no hard-coded "passed" verification');
ok(/status: 'not_checked'/.test(director), 'the local shortcut is saved as not checked');
ok(/Done except/.test(director) && /failedCount\s*\?\s*`Done except/.test(director), 'never "Done" while a must item fails');
ok(!/Visual check \$\{/.test(director), 'no "Visual check N/100" in the chat');
ok(/repair: \{ findings/.test(director) && !/repairPrompt/.test(director), 'findings go in their own field (limit 2)');
ok(/DESIGN_REQUEST_MAX = 6000/.test(controller) && /prompt\.length > DESIGN_REQUEST_MAX/.test(controller) && /Request: "\$\{prompt\}"\$\{repairText\}/.test(controller), 'requests up to 6,000 characters, longer refused (limit 1)');
ok(/designRepairText\(repair\)/.test(controller) && /Requested items not met yet/.test(controller), 'the repair field reaches the model');
ok(/slice\(0, 80\)\)\}\nRelevant component catalog/.test(controller) && !/summarizeDesignLayers\(layers, selectedLayerId\)\.slice\(0, 40\)/.test(controller), 'the model sees all 80 layers (limit 6)');
ok(createGoal('project_outcome', { request: 'x'.repeat(7000) }).goal.request.length === 6000, 'a saved request keeps 6,000 characters');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
