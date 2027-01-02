// R192: Components tab folders/groups + the new illustration and button libraries.
import assert from 'node:assert/strict';
import { splitCategory, buildLibrary, previewSurface } from '../client/src/design-studio/componentLibrary.js';
import { LINE_ILLUSTRATION_COMPONENTS } from '../client/src/design-studio/lineIllustrationLibrary.js';
import { SOCIAL_BUTTON_COMPONENTS } from '../client/src/design-studio/socialButtonLibrary.js';
import { EXTRA_ICON_COMPONENTS } from '../client/src/design-studio/extraIconLibrary.js';
import { existsSync } from 'node:fs';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };

check('splitCategory reads "Folder · Group"', () => {
    assert.deepEqual(splitCategory('Buttons · Outline'), { folder: 'Buttons', group: 'Outline' });
    assert.deepEqual(splitCategory('Cards'), { folder: 'Cards', group: '' });
    assert.deepEqual(splitCategory(undefined), { folder: 'Other', group: '' });
});

const wrap = list => list.map(component => ({ component, custom: false }));
const sample = wrap([
    { id: 'a', name: 'Primary', category: 'Buttons', tags: [] },
    { id: 'b', name: 'Subscribe', category: 'Buttons · Outline', tags: ['cta'] },
    { id: 'c', name: 'Camera', category: 'Illustrations · Creator & video', tags: ['video'] },
    { id: 'd', name: 'Chart', category: 'Data', tags: [] },
]);

check('buildLibrary groups into sorted folders, ungrouped items first', () => {
    const lib = buildLibrary(sample);
    assert.deepEqual(lib.map(f => f.folder), ['Buttons', 'Data', 'Illustrations']);
    assert.deepEqual(lib[0].groups.map(g => g.group), ['', 'Outline']);
    assert.equal(lib[0].total, 2);
});

check('buildLibrary search matches tags and category', () => {
    assert.deepEqual(buildLibrary(sample, 'cta').map(f => f.folder), ['Buttons']);
    assert.deepEqual(buildLibrary(sample, 'creator').map(f => f.folder), ['Illustrations']);
    assert.equal(buildLibrary(sample, 'zzz').length, 0);
});

check('tile background: dark button on light tile, white button on dark tile', () => {
    const btn = fill => ({ w: 180, h: 56, layers: [{ type: 'rect', w: 180, h: 56, fill }, { type: 'text', fill: fill === '#111827' ? '#FFFFFF' : '#111827' }] });
    assert.equal(previewSurface(btn('#111827')), 'light');
    assert.equal(previewSurface(btn('#FFFFFF')), 'dark');
});

check('tile background: dark line art and outline buttons sit on light tiles', () => {
    assert.equal(previewSurface(LINE_ILLUSTRATION_COMPONENTS[0]), 'light');
    const outline = SOCIAL_BUTTON_COMPONENTS.find(c => c.category === 'Buttons · Outline');
    assert.equal(previewSurface(outline), 'light');
});

check('libraries land in the existing Illustrations and Buttons folders', () => {
    assert.equal(LINE_ILLUSTRATION_COMPONENTS.length, 200);
    assert.equal(SOCIAL_BUTTON_COMPONENTS.length, 208);
    assert.ok(LINE_ILLUSTRATION_COMPONENTS.every(c => splitCategory(c.category).folder === 'Illustrations'));
    assert.ok(SOCIAL_BUTTON_COMPONENTS.every(c => splitCategory(c.category).folder === 'Buttons'));
});

check('no glow and no brand colours in the new libraries', () => {
    const json = JSON.stringify([LINE_ILLUSTRATION_COMPONENTS, SOCIAL_BUTTON_COMPONENTS]);
    for (const c of ['#00E5FF', '#00B8CC', '#8A2BE2', '#A857EC', 'textGlow']) assert.ok(!json.includes(c), c);
});

check('every layer is editable native geometry with a unique id per component', () => {
    for (const c of [...LINE_ILLUSTRATION_COMPONENTS, ...SOCIAL_BUTTON_COMPONENTS]) {
        assert.ok(c.layers.length > 0, c.id);
        assert.equal(new Set(c.layers.map(l => l.id)).size, c.layers.length, c.id);
        for (const l of c.layers) {
            assert.ok(['vector', 'rect', 'text'].includes(l.type), `${c.id} ${l.type}`);
            if (l.type === 'vector') assert.match(l.pathD, /^M/);
        }
    }
    const ids = [...LINE_ILLUSTRATION_COMPONENTS, ...SOCIAL_BUTTON_COMPONENTS].map(c => c.id);
    assert.equal(new Set(ids).size, ids.length);
});

check('R193 icon sets sit in the Icons folder, MIT licences shipped', () => {
    const groups = new Set(EXTRA_ICON_COMPONENTS.map(c => c.category));
    assert.deepEqual([...groups].sort(), ['Icons · Bootstrap fill', 'Icons · Eva fill', 'Icons · Iconoir', 'Icons · Tabler filled']);
    assert.ok(EXTRA_ICON_COMPONENTS.length >= 600);
    for (const f of ['TABLER', 'BOOTSTRAP-ICONS', 'EVA-ICONS', 'ICONOIR']) {
        assert.ok(existsSync(new URL(`../client/src/design-studio/licenses/${f}-MIT-LICENSE.txt`, import.meta.url)), f);
    }
});

check('R193 icons are plain recolourable vectors in a 24 box', () => {
    const ids = new Set();
    for (const c of EXTRA_ICON_COMPONENTS) {
        assert.equal(c.w, 24); assert.equal(c.h, 24);
        assert.ok(!ids.has(c.id), c.id); ids.add(c.id);
        for (const l of c.layers) {
            assert.equal(l.type, 'vector');
            assert.match(l.pathD, /^M/);
            assert.ok(l.fill === '#111827' || l.stroke === '#111827', c.id);
        }
    }
    assert.equal(previewSurface(EXTRA_ICON_COMPONENTS[0]), 'light');
});

console.log(`\n${passed} checks passed`);
