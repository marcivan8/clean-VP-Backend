#!/usr/bin/env node
/**
 * Regression: style edits on an authored text clip (a title, not a generated
 * caption) must reach the store, so they are saved and exported.
 *
 * a056d93d made applyCaptionUpdate caption-only, so that a GLOBAL caption change
 * never rewrites titles. It also made every direct edit to a title return 0
 * without writing: the Text panel looked edited, but backgrounds, colours and
 * fonts set on a title never reached the project or the export.
 *
 * Boots the REAL store (no mirror), with a minimal browser shim.
 * Run: node scripts/test_title_style_edits.mjs
 */
const mem = new Map();
globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k), clear: () => mem.clear(), key: () => null, length: 0 };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.window = globalThis.window || { localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {}, innerWidth: 1280, location: { href: 'http://localhost/', search: '' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {}, createElement: () => ({ getContext: () => null, style: {} }), body: {} };
if (!globalThis.navigator) globalThis.navigator = { userAgent: 'node' };

const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');

let passed = 0, failed = 0;
const check = (name, ok, detail) => {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`      ${detail}`); }
};

const s = () => useTimelineStore.getState();
const title = { id: 'clip-text-1', type: 'text', start: 0, duration: 4, content: 'My title', fontSize: 48, color: '#ffffff' };
const capA = { id: 'caption-1', type: 'text', start: 0, duration: 2, content: 'hello', words: [{ word: 'hello', start: 0, end: 1 }], isCaption: true };
const capB = { id: 'caption-2', type: 'text', start: 2, duration: 2, content: 'world', words: [{ word: 'world', start: 2, end: 3 }], isCaption: true };

function load(tracks) {
    s().loadProject({ tracks, duration: 10, assets: [] });
}
const find = id => s().tracks.flatMap(t => t.clips || []).find(c => c.id === id);
const bg = { backgroundColor: '#e11d48', backgroundOpacity: 88, backgroundPaddingX: 0.42, backgroundPaddingY: 0.2, backgroundRadius: 0.28 };

console.log('title alone on a text track');
load([{ id: 'v', type: 'video', name: 'Video', clips: [] }, { id: 'tt', type: 'text', name: 'Text', clips: [{ ...title }] }]);
let n = s().applyCaptionUpdate(bg, { clipId: title.id });
let c = find(title.id);
check('reports one clip updated', n === 1, `got ${n}`);
check('background colour saved', c?.backgroundColor === '#e11d48', JSON.stringify(c));
check('opacity, padding and radius saved', c?.backgroundOpacity === 88 && c?.backgroundPaddingX === 0.42 && c?.backgroundPaddingY === 0.2 && c?.backgroundRadius === 0.28);
s().applyCaptionUpdate({ backgroundColor: null }, { clipId: title.id });
check('background can be turned off again', find(title.id)?.backgroundColor == null);

console.log('title next to captions');
load([{ id: 'v', type: 'video', name: 'Video', clips: [] },
      { id: 'tt', type: 'text', name: 'Text', clips: [{ ...title }] },
      { id: 'ct', type: 'text', name: 'Captions', clips: [{ ...capA }, { ...capB }] }]);
s().setCaptionEditScope?.('global');
n = s().applyCaptionUpdate({ color: '#00ff00' }, { clipId: title.id });
check('editing the title changes only the title', n === 1 && find(title.id)?.color === '#00ff00' && find('caption-1')?.color !== '#00ff00' && find('caption-2')?.color !== '#00ff00');
n = s().applyCaptionUpdate({ color: '#ff00ff' }, { clipId: 'caption-1' });
check('global caption edit still reaches every caption', find('caption-1')?.color === '#ff00ff' && find('caption-2')?.color === '#ff00ff', `n=${n}`);
check('global caption edit leaves the title alone', find(title.id)?.color === '#00ff00');
s().applyCaptionUpdate({ content: 'New title' }, { clipId: title.id });
check('title text can be edited', find(title.id)?.content === 'New title');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
