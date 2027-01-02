/**
 * R193 — Design Studio round 2: all-slides edits, brief colours and sizes win,
 * ROKA's visual check actually sees the design, full-slide pictures, text
 * controls, real fill colours, slide delete with undo, download menu, carousel
 * replace-or-add, gallery previews, text layers named by their words.
 *   node scripts/test_design_studio_r193.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = p => fs.readFileSync(path.join(root, p), 'utf8');
const mod = p => import(path.join(root, p));
let passed = 0, failed = 0;
const ok = (cond, label) => { if (cond) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ ${label}`); } };

const B = await mod('client/src/design-studio/briefConstraints.js');
const O = await mod('client/src/design-studio/designOperations.js');
const T = await mod('client/src/design-studio/textStyle.js');

console.log('\n── 1. What the brief states wins');
ok(B.wantsAllSlides('On all 6 slides, make the headline white') && B.wantsAllSlides('sur toutes les diapos') && B.wantsAllSlides('on every slide'), '"all 6 slides" / "every slide" / French are all-slide requests');
ok(!B.wantsAllSlides('make the headline on this slide white'), 'a one-slide request is not');
ok(B.namesColours('white text on a navy background') && B.namesColours('use #ff3366'), 'colour words and hex codes are read');
ok(!B.namesColours('Set the title to "Blue Monday"'), 'a colour inside quoted copy is copy, not a colour');
const kit = { name: 'VIBED Studio Kit', accent: '#00E5FF', accent2: '#C85A17', surface: '#1F140E', text: '#F4EDE2', display: 'Anton' };
const sent = B.brandKitForBrief(kit, 'white headline on navy');
ok(!sent.accent && !sent.accent2 && !sent.surface && !sent.text && sent.display === 'Anton', 'with colours in the brief, the kit is sent without its colours (fonts kept)');
ok(B.brandKitForBrief(kit, 'make it punchier') === kit, 'without colours in the brief, the kit is sent whole');
ok(JSON.stringify(B.statedFontSizes('headline 270px on three lines, body size 48')) === '[270,48]', 'stated font sizes are read');
ok(B.asksForNewWords('change the headline to "Go now"') && B.asksForNewWords('rewrite the subtitle') && !B.asksForNewWords('make the headline white and bigger'), 'an edit asking for no new words is recognised');

console.log('\n── 2. Edits cannot clobber copy, sizes or colours');
const slide = [{ id: 'background', type: 'bg' }, { id: 'h1', type: 'text', name: 'Headline', text: 'Thumbnails, carousels and calendar', fontSize: 270, fill: '#FFFFFF' }];
const placeholder = O.applyDesignOperations(slide, [{ op: 'update_layer', layerId: 'h1', patch: { text: 'HEADLINE', fill: '#000000' } }]);
ok(placeholder.layers[1].text === 'Thumbnails, carousels and calendar' && placeholder.layers[1].fill === '#000000', 'a placeholder "HEADLINE" never replaces real copy (the rest of the change applies)');
ok(O.isPlaceholderText('{{headline}}') && O.isPlaceholderText('Headline', { name: 'Headline', text: 'Real words' }) && !O.isPlaceholderText('Real new words', { name: 'Headline', text: 'Old' }), 'placeholder detection');
const locked = O.applyDesignOperations(slide, [{ op: 'update_layer', layerId: 'h1', patch: { text: 'New', fontSize: 120, fill: '#123456', x: 80 } }], { lockedKeys: ['text', 'fontSize', 'fill'] });
ok(locked.layers[1].text === slide[1].text && locked.layers[1].fontSize === 270 && locked.layers[1].fill === '#FFFFFF' && locked.layers[1].x === 80, 'locked fields are kept; the others change');
const three = ['Thumbnails', 'Carousels and posts', 'Calendar planning made simple'].map(text => ({ op: 'add_layer', layer: { type: 'text', text, fontSize: 270, x: 60, y: 60, w: 900 } }));
const built = O.applyDesignOperations([slide[0]], three, { format: { w: 1080, h: 1350 }, mode: 'build', keepFontSizes: true });
ok(built.warnings.some(w => /wider than the slide at 270 px/.test(w)), 'a word wider than the slide at the stated size is reported, not shrunk');
ok(built.layers.filter(l => l.type === 'text').every(l => l.fontSize === 270), `three lines asked at 270 px all stay 270 px (${built.layers.filter(l => l.type === 'text').map(l => l.fontSize).join(', ')})`);
const huge = O.applyDesignOperations([slide[0]], [{ op: 'add_layer', layer: { type: 'text', text: 'Supercalifragilisticexpialidocious', fontSize: 270 } }], { format: { w: 1080, h: 1350 } });
ok(huge.layers[1].fontSize < 270, 'with no stated size, the font shrinks only when one word cannot fit the slide');

console.log('\n── 3. Names, fills and text styles');
ok(built.layers.filter(l => l.type === 'text').map(l => l.name).join('|') === 'Thumbnails|Carousels and posts|Calendar planning made simple', 'AI-made texts are named by their words');
const renamed = O.applyDesignOperations([{ id: 't', type: 'text', name: 'text', text: 'Old' }], [{ op: 'update_layer', layerId: 't', patch: { text: 'Fresh words' } }]);
ok(renamed.layers[0].name === 'Fresh words', 'a generic name follows new words');
ok(O.applyDesignOperations([{ id: 't', type: 'text', name: 'My title', text: 'Old' }], [{ op: 'update_layer', layerId: 't', patch: { text: 'Fresh words' } }]).layers[0].name === 'My title', 'a name the user gave is kept');
ok(T.displayName({ type: 'text', name: 'text', text: 'Hello there' }) === 'Hello there' && T.nameFromText('A very long headline that keeps going and going').endsWith('…'), 'the layers list shows the words');
ok(T.effectiveFill({ type: 'text' }) === '#EDEAE3' && T.effectiveFill({ type: 'text', fill: '#FFFFFF' }) === '#FFFFFF' && T.hasNoFill({ type: 'image' }), 'Properties shows the real fill (and none for a picture)');
ok(T.colorInputValue('rgba(255, 255, 255, 0.5)') === '#ffffff' && T.colorInputValue('#fff') === '#ffffff' && T.colorInputValue('white') === '#ffffff', 'colour pickers can show any colour format');
const box = { type: 'text', text: 'Hi', fontSize: 40, h: 300, w: 400 };
ok(T.textVerticalOffset({ ...box, verticalAlign: 'top' }) === 0 && T.textVerticalOffset({ ...box, verticalAlign: 'bottom' }) > T.textVerticalOffset({ ...box, verticalAlign: 'middle' }), 'vertical alignment moves the text inside its box');
ok(JSON.stringify(T.gradientVector(0)) === '{"x1":0,"y1":0.5,"x2":1,"y2":0.5}', 'gradient angle 0 runs left to right');

console.log('\n── 4. Wiring');
const page = src('client/src/pages/DesignStudioPage.jsx');
const canvas = src('client/src/design-studio/components/InteractiveVectorCanvas.jsx');
const props = src('client/src/design-studio/components/PropertiesInspector.jsx');
const director = (src('client/src/design-studio/components/DesignStudioAiDirector.jsx') + '\n' + src('client/src/design-studio/designRun.js'));
const strip = src('client/src/design-studio/components/SlideStrip.jsx');
const route = src('routes/projectRoutes.js');
const server = src('controllers/aiAgentController.js');
ok(/refNode\?\.matches\?\.\('svg\[data-design-artboard="true"\]'\) \? refNode/.test(page), 'the preview capture finds the artboard (it searched inside it and always got nothing)');
ok(/credentials: sameSite \? 'include' : 'omit'/.test(page), 'pictures from our own media are fetched with the media cookie');
ok(/x: 0,\s*y: 0,\s*w: currentFormat\.w,\s*h: currentFormat\.h,\s*imageFit: 'cover'/.test(page), 'a picture from Media fills the slide');
ok(!/window\.confirm\('Delete this slide\?'\)/.test(page) && /offerSlidesUndo\(/.test(page) && /label: 'Undo'/.test(page), 'slides are deleted at once with Undo, no confirm box');
ok(/selectedPageIds/.test(page) && /event\.shiftKey \|\| event\.metaKey \|\| event\.ctrlKey/.test(page) && /selectedIds=\{selectedPageIds\}/.test(page) && /onSelect\(page\.id, e\)/.test(strip), 'several slides can be selected and deleted together');
ok(/aria-haspopup="menu"/.test(page) && /This slide · PNG/.test(page) && /PNG \(ZIP\)/.test(page), 'the download button opens a menu');
ok(/placement === 'append' && !onlyBlank/.test(page) && /Replace my slides/.test(director) && /designHasContent=\{/.test(page), 'a new carousel asks to replace or add, and replaces by default');
ok(/wantsAllSlides\(textToRun\) && existingSlides > 1/.test(director) && /onEditAllSlides\(changed, \{ base: slides, activeId \}\)/.test(director) && /onEditAllSlides=\{handleEditAllSlides\}/.test(page), '"on all slides" edits every slide, one undo');
ok(/keepFontSizes: keepSizes/.test(director) && /const keepSizes = statedFontSizes\(textToRun\)\.length > 0/.test(director) && /brandKit: briefKit/.test(director) && /lockedKeys: repairGlobalLocks/.test(director) && /lockedKeys: editLocks/.test(director), 'brief colours/sizes/words are protected in the edit and the repair pass');
ok(/any colour, font or size the brief names overrides the brand kit/.test(server), 'the model is told the brief beats the brand kit');
ok(/api\/projects\/\$\{projectId\}\/thumbnail/.test(page) && /scheduleThumbnailRef\.current\?\.\(\)/.test(page), 'a saved design uploads a gallery preview');
ok(/\.eq\('user_id', userId\)/.test(route.slice(route.indexOf("router.post('/:id/thumbnail'"))), "the thumbnail route only updates the user's own project");
ok(/url\(#tg_\$\{svgId\(layer\.id\)\}\)/.test(canvas) && /url\(#tf_\$\{svgId\(layer\.id\)\}\)/.test(canvas) && /textVerticalOffset\(layer\)/.test(canvas), 'the canvas draws gradient, shadow/glow and vertical alignment');
ok(/function TextLayoutControls/.test(props) && /function TextEffectControls/.test(props) && /aria-label="Line height"/.test(props) && /aria-label="Letter spacing"/.test(props), 'Properties has line height, spacing, alignment and effects');
ok(/colorInputValue\(effectiveFill\(primaryLayer\)\)/.test(props) && /!hasNoFill\(primaryLayer\)/.test(props), 'Properties shows the real fill and hides it for pictures');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
