// R195 regression: the visual review gets time to run, stated values are kept
// or reported, effects reach the AI, undo covers slide changes, menus close.
// Run: node scripts/test_design_studio_r195.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (p) => path.join(here, '..', 'client', 'src', p);
const read = (p) => fs.readFileSync(src(p), 'utf8');
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}`); } };
const section = (t) => console.log(`\n── ${t}`);
const load = (p) => import(pathToFileURL(src(p)).href);

const dir = code(read('design-studio/components/DesignStudioAiDirector.jsx') + '\n' + read('design-studio/designRun.js'));
const page = code(read('pages/DesignStudioPage.jsx'));
const controller = fs.readFileSync(path.join(here, '..', 'controllers', 'aiAgentController.js'), 'utf8');
const routes = fs.readFileSync(path.join(here, '..', 'routes', 'projectRoutes.js'), 'utf8');

section('1. The visual review has time to run');
// R196: one review function, called by the loop for every review.
ok(/'\/api\/ai\/design-review'[^\n]*\}, 30_000\)/.test(dir) && !/design-review[\s\S]{0,400}?\}, 8_000\)/.test(dir), 'the review call waits 30 s, not 8 s');
ok(/capturePreview\(\{ maxWidth: 1024, mime: 'image\/jpeg'/.test(dir), 'the critic gets a 1024 px JPEG, not the full-size render');

section('2. Gallery previews');
ok(/\.select\('id, updated_at'\)/.test(routes) && /updatedAt: updated\[0\]\.updated_at/.test(routes), 'the preview upload returns the row\'s new revision');
ok(/revisionRef\.current = next/.test(page), 'the editor adopts it, so the next save is not read as another tab\'s save');
ok(!/await \(await fetch\(shot\)\)/.test(page), 'the preview is decoded without fetch');

section('3. Stated positions, colours and effects');
const { applyDesignOperations } = await load('design-studio/designOperations.js');
const bg = [{ id: 'background', type: 'bg', fill: '#000000' }];
const long = 'A HEADLINE LONG ENOUGH TO WANT A VERY WIDE BOX ON THIS SLIDE';
let r = applyDesignOperations(bg, [{ op: 'add_layer', layer: { type: 'text', text: long, x: 72, y: 120, w: 400, fontSize: 64 } }], { format: { w: 1080, h: 1350 }, mode: 'build' });
const head = r.layers.find(l => l.type === 'text');
ok(head.x === 72, `a headline asked at x 72 stays at x 72 (got ${head.x})`);
ok(head.x + head.w <= 1080 - 48 + 1, 'its box narrows to the room on its right instead of pushing it left');
r = applyDesignOperations(bg, [{ op: 'add_layer', layer: { type: 'text', text: 'Hi', x: 24, y: 24, w: 200, fontSize: 40 } }], { format: { w: 1080, h: 1350 }, mode: 'build' });
ok(r.layers.find(l => l.type === 'text').x === 24, 'a small stated margin (x 24) is kept');
r = applyDesignOperations(bg, [{ op: 'add_layer', layer: { type: 'text', text: 'GLOW', x: 100, y: 100, w: 400, fontSize: 80, textGlow: { color: '#00E5FF', blur: 18 }, textShadow: { color: 'red', blur: 999 }, textGradient: { from: '#fff', to: 'nope' } } }], { format: { w: 1080, h: 1080 }, mode: 'build' });
const glow = r.layers.find(l => l.type === 'text');
ok(glow.textGlow?.color === '#00E5FF' && glow.textGlow.blur === 18, 'a glow from the AI reaches the layer');
ok(glow.textShadow?.color === '#000000' && glow.textShadow.blur === 80, 'a malformed shadow is cleaned (colour defaulted, blur capped)');
ok(!glow.textGradient, 'a gradient with an invalid colour is dropped, not guessed');
const base = [...bg, { id: 't', type: 'text', text: 'X', x: 10, y: 10, w: 200, h: 80, textGlow: { color: '#fff', blur: 10 } }];
r = applyDesignOperations(base, [{ op: 'update_layer', layerId: 't', patch: { textGlow: null } }], { format: { w: 1080, h: 1080 } });
ok(!r.layers.find(l => l.id === 't').textGlow, 'an effect can be removed with null');
r = applyDesignOperations(base, [{ op: 'update_layer', layerId: 't', patch: { x: 500, fill: '#ff0000' } }], { format: { w: 1080, h: 1080 }, lockedKeys: ['x', 'y'] });
ok(r.layers.find(l => l.id === 't').x === 10 && r.layers.find(l => l.id === 't').fill === '#ff0000', 'locked placement: the colour changes, the position does not');

const { missingStatedValues, asksToMove, statedHexColours, requestedEffects } = await load('design-studio/briefConstraints.js');
const brief = 'Headlines in #4A5468 and #00E5FF at x 72, with a cyan glow on the title. Footer says "call #FFF now".';
ok(statedHexColours(brief).join() === '#4a5468,#00e5ff', 'stated colours are read, quoted copy excluded');
const cream = [{ id: 'a', type: 'text', fill: '#F4EDE2' }, { id: 'b', type: 'text', fill: '#F4EDE2' }];
ok(missingStatedValues(brief, cream).join() === '#4a5468,#00e5ff,glow', 'cream headlines and no glow are all reported as not applied');
const right = [{ id: 'a', type: 'text', fill: '#4A5468' }, { id: 'b', type: 'text', fill: '#00e5ff', textGlow: { color: '#00E5FF', blur: 12 } }];
ok(missingStatedValues(brief, right).length === 0, 'nothing is reported when the design shows them');
ok(requestedEffects('remove the glow').length === 0 && requestedEffects('add a drop shadow and a gradient').join() === 'shadow,gradient', 'effect requests are read, removals are not requests');
ok(!asksToMove('make the headline red and bold') && asksToMove('move the arrow to the left') && asksToMove('put the title at x 72'), 'placement requests are told apart from style edits');
ok(/keepPlacement \? \['x', 'y'\]/.test(dir) && /keepPlacement \|\| statesPositions \? \['x', 'y'\]/.test(dir), 'edits and the critic repair keep layers in place unless asked to move them');
ok(/'textGradient', 'textGlow', 'textShadow'\] : \[\]\)/.test(dir), 'the repair pass cannot repaint effects when colours were stated');
// R196 replaced the slide-wide colour search with a per-layer checklist (test_design_loop.mjs).
ok(/describeGaps\(checked/.test(dir) && /Done except/.test(dir), 'the reply says what was not applied');
ok(/'textGradient', 'textShadow', 'textGlow'/.test(controller) && /textGlow \{"color":"#hex","blur":12\}/.test(controller), 'the AI is told the effect fields and sees them on existing layers');
ok(/never move, resize or restyle a layer the request does not mention/.test(controller), 'the AI is told an edit touches only what it is about');

section('4. Undo after slide changes');
ok(/const entry = \{ slides: snapshot, activeId: snapshotActiveId \};\s*setUndoStack\(\[entry\]\)/.test(page), 'a slide-level change is put on the undo stack (the button is live)');
ok(/if \(prev && prev\.slides\) \{ setRedoStack\(r => \[\.\.\.r, currentSlidesEntry\(\)\]\); restoreSlides\(prev\); return; \}/.test(page), 'Undo restores the slides, and Redo can bring the change back');

section('5. Menus close; gradients show; long names fit');
const dismiss = read('design-studio/useDismiss.js');
ok(/'Escape'/.test(dismiss) && /'pointerdown'/.test(dismiss) && /root\.contains\(event\.target\)/.test(dismiss), 'useDismiss closes on Escape and on a press outside');
ok(/useDismiss\(downloadMenuOpen, closeDownloadMenu, downloadMenuRef\)/.test(page) && /ref=\{downloadMenuRef\}/.test(page), 'the Download menu uses it');
ok(/useDismiss\(versionsOpen, closeVersions, versionsRef\)/.test(page), 'the Versions menu uses it');
const { gradientForFill } = await load('design-studio/textStyle.js');
for (const fill of ['#00E5FF', '#FFFFFF', '#0F172A', '#8A2BE2', undefined]) {
    const g = gradientForFill(fill);
    ok(g.from.toLowerCase() !== g.to.toLowerCase(), `a gradient switched on over ${fill || 'no fill'} has two different colours (${g.from} → ${g.to})`);
}
ok(/gradientForFill\(effectiveFill\(layer\)\)/.test(read('design-studio/components/PropertiesInspector.jsx')), 'the Properties toggle uses it');
ok(/title=\{fmt\.label\} style=\{\{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis'/.test(page) && /maxWidth: 'calc\(100vw - 24px\)'/.test(page), 'long format names are cut with … and the menu stays on screen');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
