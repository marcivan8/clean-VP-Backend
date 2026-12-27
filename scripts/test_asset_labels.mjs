#!/usr/bin/env node
/**
 * Regression: asset labels (talking clip, b-roll, photo, voiceover, music,
 * graphic). The guess must follow real evidence (transcript, shot type,
 * audio), a user's correction must win everywhere the planner looks, and the
 * correction must be saved on the asset.
 *
 * Real modules, no mirror: utils/assetLabels.js, agent/AssetManifest.js and the
 * real timeline store (with a minimal browser shim).
 * Run: node scripts/test_asset_labels.mjs
 */
const mem = new Map();
globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k), clear: () => mem.clear(), key: () => null, length: 0 };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.window = globalThis.window || { localStorage: globalThis.localStorage, addEventListener() {}, removeEventListener() {}, innerWidth: 1280, location: { href: 'http://localhost/', search: '' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {}, createElement: () => ({ getContext: () => null, style: {} }), body: {} };
if (!globalThis.navigator) globalThis.navigator = { userAgent: 'node' };

const L = await import('../client/src/utils/assetLabels.js');
const { buildAssetManifest } = await import('../client/src/agent/AssetManifest.js');
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
const fs = await import('node:fs');

let passed = 0, failed = 0;
const check = (name, ok, detail) => {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`      ${detail}`); }
};
const words = n => Array.from({ length: n }, (_, i) => ({ word: `w${i}`, start: i, end: i + 0.5 }));
const guess = (asset, ctx) => L.inferContentLabel(asset, ctx).label;

console.log('guesses');
check('photo', guess({ type: 'image', name: 'salon.jpg' }) === 'photo');
check('logo image → graphic', guess({ type: 'image', name: 'brand-logo.png' }) === 'graphic');
check('audio with speech → voiceover', guess({ type: 'audio', name: 'take1.m4a' }, { transcriptWords: words(30) }) === 'voiceover');
check('audio, transcript empty → music', guess({ type: 'audio', name: 'take1.m4a' }, { transcriptWords: [] }) === 'music');
check('video with lots of speech → talking', guess({ type: 'video', name: 'IMG_0001.MOV' }, { transcriptWords: words(40) }) === 'talking');
check('video, transcript empty → b-roll', guess({ type: 'video', name: 'IMG_0002.MOV' }, { transcriptWords: [] }) === 'broll');
check('video with no audio → b-roll', guess({ type: 'video', name: 'clip.mp4', hasAudio: false }) === 'broll');
check('talking-head shot type → talking', guess({ type: 'video', name: 'a.mp4', analysis: { clip_type: 'talking_head_medium' } }, { transcriptWords: [] }) === 'talking');
check('"broll" in the name → b-roll', guess({ type: 'video', name: 'broll_street.mp4' }, { transcriptWords: words(40) }) === 'broll');
const unknown = L.inferContentLabel({ type: 'video', name: 'x.mp4', duration: 8 });
check('nothing known yet → low confidence, so the chip asks', unknown.confidence < L.LOW_CONFIDENCE);
check('only sensible options per type', JSON.stringify(L.labelsForType('audio')) === '["voiceover","music"]' && !L.labelsForType('image').includes('voiceover'));

console.log('user correction wins');
const corrected = { id: 'a1', type: 'video', name: 'IMG_0002.MOV', contentLabel: 'talking', contentLabelSource: 'user' };
check('effective label is the user\'s', L.effectiveContentLabel(corrected, { transcriptWords: [] }).label === 'talking');
let m = buildAssetManifest([corrected])[0];
check('manifest: talking → base footage', m.suggestedUse === 'base_footage' && m.labelSource === 'user' && m.label === 'talking', JSON.stringify(m));
m = buildAssetManifest([{ id: 'a2', type: 'video', name: 'interview.mp4', contentLabel: 'broll', contentLabelSource: 'user' }])[0];
check('manifest: b-roll → cutaway even with a talking name', m.suggestedUse === 'overlay_cutaway');
m = buildAssetManifest([{ id: 'a3', type: 'audio', name: 'song.mp3', contentLabel: 'voiceover', contentLabelSource: 'user' }])[0];
check('manifest: audio corrected to voiceover', m.suggestedUse === 'voiceover' && m.role === 'audio');
m = buildAssetManifest([{ id: 'a4', type: 'video', name: 'logo.mp4' }])[0];
check('manifest: no correction → old behaviour, labelSource auto', m.suggestedUse === 'overlay_graphic' && m.labelSource === 'auto');
m = buildAssetManifest([{ id: 'r', type: 'video', name: 'ref.mp4', role: 'reference', contentLabel: 'talking', contentLabelSource: 'user' }])[0];
check('a reference asset stays a reference', m.role === 'reference' && m.suggestedUse === 'reference');

console.log('store');
const s = () => useTimelineStore.getState();
useTimelineStore.setState({ assets: [{ id: 'v1', type: 'video', name: 'IMG.MOV' }] });
check('sets a user label', s().setAssetContentLabel('v1', 'broll') === true && s().assets[0].contentLabel === 'broll' && s().assets[0].contentLabelSource === 'user');
check('rejects an unknown label', s().setAssetContentLabel('v1', 'nonsense') === false && s().assets[0].contentLabel === 'broll');
check('null goes back to automatic', s().setAssetContentLabel('v1', null) === true && s().assets[0].contentLabelSource == null);
s().setAssetContentLabel('v1', 'talking');
const saved = JSON.parse(globalThis.localStorage.getItem([...mem.keys()].find(k => (mem.get(k) || '').includes('"contentLabel"')) || 'null') || 'null');
const savedAsset = saved && (saved.assets || saved.state?.assets || []).find?.(a => a.id === 'v1');
check('label is saved with the project', savedAsset?.contentLabel === 'talking' && savedAsset?.contentLabelSource === 'user', savedAsset ? JSON.stringify(savedAsset) : 'no saved project found');

console.log('copy');
for (const lang of ['en', 'fr']) {
    const d = JSON.parse(fs.readFileSync(new URL(`../client/src/locales/${lang}/editor.json`, import.meta.url)));
    const labels = d.draggableAsset?.labels || {};
    check(`${lang}: every label has text`, L.CONTENT_LABELS.every(k => typeof labels[k] === 'string' && labels[k].length > 0));
    const mine = JSON.stringify({ labels, a: d.draggableAsset?.labelAria, g: d.draggableAsset?.labelGuess, c: d.draggableAsset?.labelConfirmed, u: d.draggableAsset?.labelAuto });
    check(`${lang}: no em dashes in the label copy`, !mine.includes('\u2014'));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
