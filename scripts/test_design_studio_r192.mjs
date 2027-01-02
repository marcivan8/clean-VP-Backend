/**
 * R192 — Design Studio: no lost work, editable text, wrapping, ROKA edits only
 * what it was asked, quoted copy never picks the tool.
 *   node scripts/test_design_studio_r192.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = p => fs.readFileSync(path.join(root, p), 'utf8');
const mod = p => import(path.join(root, p));

let passed = 0, failed = 0;
const ok = (cond, label) => { if (cond) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ ${label}`); } };

const Q = await mod('client/src/design-studio/quotedText.js');
const O = await mod('client/src/design-studio/designOperations.js');
const C = await mod('client/src/design-studio/carouselRequest.js');
const W = await mod('client/src/design-studio/textWrap.js');
const S = await mod('client/src/design-studio/designSaveQueue.js');
const R = await mod('client/src/agent/DesignStudioCommandRegistry.js');

console.log('\n── 1. Quoted copy is content, not an instruction');
const carouselCopy = 'Set the slide text to "Thumbnails, carousels and calendar"';
const thumbCopy = 'Change the title to "Thumbnails, posts and calendar"';
ok(!/carousel/i.test(Q.withoutQuoted(carouselCopy)), 'the quoted words are blanked out for routing');
ok(Q.restoreQuoted(Q.maskQuoted(carouselCopy).masked, Q.maskQuoted(carouselCopy).spans) === carouselCopy, 'masking round-trips exactly');
ok(Q.maskQuoted("I'm sure we don't need it").spans.length === 0, "apostrophes (I'm, don't) are not quotes");
ok(Q.maskQuoted('Title «Bonjour, tout le monde» et “Hello”').spans.length === 2, 'French and curly quotes are recognised');
ok(!C.isCarouselRequest(carouselCopy), 'a quoted "carousels" does not build a carousel');
ok(C.isCarouselRequest('Make a carousel about my trip'), 'a real carousel request still builds one');
ok(!O.isBuildRequest(thumbCopy, { canvasHasContent: true }), 'a quoted "posts" is not a new-design brief');
const routed = R.resolveDesignCommand(thumbCopy);
ok(routed.match?.id !== 'ds_generate_thumbnail', `the local parser does not start the thumbnail tool (got ${routed.match?.id || 'none'})`);
ok(!R.splitCompoundPrompt(Q.maskQuoted(thumbCopy).masked).some(c => /calendar/.test(c)), 'commas and "and" inside quotes do not split the command');

console.log('\n── 2. A slide with work on it is edited, never rebuilt');
const long = 'On this slide change the headline colour to white and make it a little bigger, keep the picture exactly where it is. Do not change or remove anything else on the slide please.';
ok(long.split(/\s+/).length >= 25, 'fixture: the message is 25+ words');
ok(!O.isBuildRequest(long, { canvasHasContent: true }), 'a long edit on a slide with content is an edit');
const brief = 'A bold announcement for our spring sale with a bright orange headline at the top, a short line under it about free shipping, our logo in the corner and a button that says shop now';
ok(O.isBuildRequest(brief, { canvasHasContent: false }) && !O.isBuildRequest(brief, { canvasHasContent: true }), 'a long brief is a build on an empty canvas only');
ok(O.isBuildRequest('Create a bold YouTube thumbnail with a big headline', { canvasHasContent: true }), 'an explicit "create a thumbnail" is still a build');
ok(!Q.asksToRemove('Do not change or remove anything else'), '"do not remove" is not a removal request');
ok(Q.asksToRemove('remove the logo') && Q.asksToRemove('replace the photo'), 'remove / replace are removal requests');
const slide = [{ id: 'background', type: 'bg', fill: '#000' }, { id: 'pic', type: 'image', name: 'Photo', src: 'x.jpg' }, { id: 't1', type: 'text', text: 'Old' }];
const ops = [{ op: 'delete_layer', layerId: 'pic' }, { op: 'update_layer', layerId: 't1', patch: { fill: '#FFFFFF' } }];
const guarded = O.applyDesignOperations(slide, ops, { mode: 'edit', allowDelete: false });
ok(guarded.layers.some(l => l.id === 'pic') && guarded.skipped.some(s => /did not ask/.test(s)), 'a delete the user did not ask for is refused and reported');
ok(guarded.layers.find(l => l.id === 't1').fill === '#FFFFFF' && guarded.applied === 1, 'the asked-for change is still applied');
ok(O.applyDesignOperations(slide, ops, { mode: 'edit' }).layers.every(l => l.id !== 'pic'), 'deletes still work when allowed');
ok(O.hasCanvasContent(slide) && !O.hasCanvasContent([slide[0]]), 'hasCanvasContent ignores the background');

console.log('\n── 3. Text wraps to its box');
const m = s => s.length * 10;
ok(JSON.stringify(W.wrapLines('the quick brown fox jumps', 100, m)) === JSON.stringify(['the quick', 'brown fox', 'jumps']), 'words wrap at the box width');
ok(W.wrapLines('aaaaaaaaaaaaaaaaaaaaa', 100, m).every(l => m(l) <= 100), 'a word longer than the box is broken, never overflows');
ok(JSON.stringify(W.wrapLines('one\n\ntwo', 100, m)) === JSON.stringify(['one', '', 'two']), 'explicit line breaks and blank lines are kept');
const narrow = W.wrapTextLayer({ text: 'Thumbnails, carousels and calendar', w: 200, fontSize: 40 });
const wide = W.wrapTextLayer({ text: 'Thumbnails, carousels and calendar', w: 2000, fontSize: 40 });
ok(narrow.length > 1 && wide.length === 1, 'changing the box width changes the wrapping');
ok(W.textLayerHeight({ text: 'a b c d e f g h', w: 30, fontSize: 20 }) > W.textLayerHeight({ text: 'a', w: 30, fontSize: 20 }), 'more lines need a taller box');

console.log('\n── 4. Saving never loses the newest work');
const sleep = ms => new Promise(r => setTimeout(r, ms));
{
    const stored = []; const states = [];
    let release;
    const q = S.createSaveQueue({ save: async p => { await new Promise(r => { release = r; }); stored.push(p.v); return true; }, onState: s => states.push(s), initialSignature: S.contentSignature({ layers: [], v: 0 }) });
    ok(q.update({ layers: [], v: 1 }) && q.state === 'unsaved', 'a change shows "Unsaved changes" at once');
    q.flush(); await sleep(0);
    q.update({ layers: [], v: 2 }); q.flush(); // a newer change while the first upload runs
    release(); await sleep(0); release(); await sleep(0);
    ok(JSON.stringify(stored) === '[1,2]', `uploads run one at a time, newest last (${JSON.stringify(stored)})`);
    ok(q.state === 'saved' && !q.isDirty(), 'then the header says Saved');
}
{
    const sends = [];
    const q = S.createSaveQueue({ save: async p => { sends.push(p); return true; }, onState: () => {}, initialSignature: S.contentSignature({ layers: [1], activePageId: 'a' }) });
    ok(!q.update({ layers: [1], activePageId: 'b' }), 'switching slides is not a change');
    await q.flush();
    ok(sends.length === 0, 'and nothing is uploaded for it');
    const big = 'data:image/png;base64,' + 'A'.repeat(300000);
    ok(S.contentSignature({ layers: [{ src: big }] }).length < 400, 'a large picture is fingerprinted cheaply');
    ok(S.contentSignature({ layers: [{ src: big }] }) !== S.contentSignature({ layers: [{ src: big.slice(0, -1) + 'B' }] }), 'but a different picture still counts as a change');
}
{
    let attempts = 0; const timers = [];
    const q = S.createSaveQueue({ save: async () => (++attempts >= 2), onState: () => {}, setTimer: (fn, ms) => { timers.push(ms); fn(); return 1; }, clearTimer: () => {} });
    q.update({ layers: [1] });
    await q.flush(); await sleep(0); await sleep(0);
    ok(attempts === 2 && timers[0] === S.RETRY_DELAYS_MS[0], 'a failed save is retried after a delay');
    ok(q.state === 'saved', 'and lands');
}
const localNewer = { layers: [{ id: 'x' }], updatedAt: 2000 };
ok(S.pickOpeningCopy(localNewer, { layers: [], updatedAt: 1000 }).pending === true, 'on opening, a newer browser copy wins (its upload never landed)');
ok(S.pickOpeningCopy({ layers: [], updatedAt: 1000 }, { layers: [1], updatedAt: 1000 }).pending === false, 'the same save: the account copy is used');
ok(S.pickOpeningCopy(null, { layers: [1], updatedAt: 5 }).design.layers.length === 1, 'no browser copy: the account copy');

console.log('\n── 5. Wiring');
const page = src('client/src/pages/DesignStudioPage.jsx');
const canvas = src('client/src/design-studio/components/InteractiveVectorCanvas.jsx');
const props = src('client/src/design-studio/components/PropertiesInspector.jsx');
const director = (src('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + src('client/src/design-studio/designRun.js'));
const projects = src('client/src/lib/designProjects.js');
// R194: the choice moved to chooseOpeningCopy (server revision, IndexedDB); see test_design_studio_r194.mjs.
ok(/chooseOpeningCopy\(draft, loaded\.design, loaded\.revision\)/.test(page), 'the loader keeps unsaved browser changes instead of overwriting them');
ok(/createSaveQueue\(/.test(page) && /'beforeunload'/.test(page) && /'pagehide'/.test(page), 'the editor saves through the queue and guards leaving');
ok(/'Unsaved changes'/.test(page) && /'Not saved, retrying'/.test(page), 'the header names every state');
ok(/payload\.updatedAt/.test(projects), 'the account copy carries the local copy time');
ok(/onDoubleClick=\{layer\.type === 'text'/.test(canvas) && /<foreignObject[\s\S]{0,80}data-text-editor/.test(canvas), 'double-clicking a text opens an editor on the canvas');
ok(/setEditingText\(\{ id: textId, value: 'Type something', selectAll: true \}\)/.test(canvas), 'a new text opens ready to type over the placeholder');
ok(/wrapTextLayer\(layer\)\.map/.test(canvas), 'the canvas (and so every export) draws wrapped lines');
ok(/function TextContentField/.test(props) && /<TextContentField/.test(props), 'Properties has a text field');
ok(/TEXT_FLOW_KEYS\.some/.test(page) && /textLayerHeight\(/.test(page), 'a text box grows to fit its wrapped lines');
ok(/isBuildRequest\(textToRun, \{ canvasHasContent \}\)/.test(director) && /allowDelete = build \|\| asksToRemove\(textToRun\)/.test(director), 'ROKA only rebuilds an empty canvas and only deletes when asked');
ok(/mode: 'edit', allowDelete, lockedKeys: repairGlobalLocks/.test(director), 'the guard also covers the visual-review repair pass');
ok(/existingSlides <= 1 \|\|/.test(director) && /existingSlides=\{pages\.length\}/.test(page), 'an existing carousel is not rebuilt by a message that mentions it');
ok(/withoutQuoted\(clauseText\)/.test(src('client/src/agent/DesignStudioCommandRegistry.js')), 'the local parser routes on unquoted text');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
