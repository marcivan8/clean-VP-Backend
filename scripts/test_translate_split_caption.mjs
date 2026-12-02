// Translating one half of a split caption must not rewrite the other half,
// although both halves start out sharing one caption entity.
// node scripts/test_translate_split_caption.mjs
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'assert/strict';

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
const log = console.log; console.log = () => {}; console.warn = () => {}; console.info = () => {};

const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
const tm = window.timelineManager;
tm.fromLegacyTracks([
    { id: 'text-1', type: 'text', name: 'Captions', clips: [
        { id: 'c1', clipId: 'caption-shared', type: 'text', content: 'bonjour le monde', start: 0, duration: 4 },
    ] },
]);
useTimelineStore.setState({ tracks: tm.toLegacyTracks(), duration: 4 });
const clips = () => useTimelineStore.getState().tracks.find(t => t.type === 'text').clips;
useTimelineStore.getState().splitClip('text-1', clips()[0].id, 2);
const shared = Object.values(tm.getState().entities.placements).map(p => p.clipId);
assert.equal(new Set(shared).size, 1, 'precondition: both halves share one entity');

const applied = useTimelineStore.getState().applyCaptionTranslations([{ clipId: clips()[0].id, fields: { content: 'hello world', name: 'hello world', words: [] } }]);
assert.equal(applied, true);
assert.equal(clips()[0].content, 'hello world');
assert.equal(clips()[1].content, 'bonjour le monde');
log('✓ translating one half leaves the other half unchanged');
process.exit(0);
