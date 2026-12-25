import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { EditPlanner } = await import('../client/src/agent/EditPlanner.js');
const { default: store } = await import('../client/src/store/useTimelineStore.js');
const sfx = await import('../client/src/agent/sfxCues.js');

for (const phrase of ['Remove silences longer than 3 seconds', 'Enlève les silences de plus de 3 secondes']) {
    const intent = await IntentParser.parse(phrase);
    assert.equal(intent.operation, 'silence_removal', `${phrase} routes to silence removal`);
    assert.equal(Number(intent.constraints?.min_duration ?? intent.parameters?.min_duration), 3, `${phrase} keeps the 3s threshold`);
    const planned = EditPlanner.planSilenceRemoval('threshold-check', intent.constraints || intent.parameters || {});
    assert.equal(Number(planned.steps[0].min_duration), 3, `${phrase} sends the 3s threshold to the worker plan`);
}

const chapterIntent = await IntentParser.parse('Un petit son à chaque changement de sujet');
assert.equal(chapterIntent.operation, 'add_sfx');
store.setState({ editingStyle: 'interview', tracks: [{ id: 'chapters', type: 'marker', name: 'Chapters', clips: [
    { id: 'intro', type: 'marker', isChapter: true, start: 0 },
    { id: 'chapter-1', type: 'marker', isChapter: true, start: 35 },
] }] });
const soundPlan = await EditPlanner.generatePlan(chapterIntent);
const resolvedPlan = soundPlan?.plan || soundPlan;
assert.equal(resolvedPlan.steps[0].action, 'auto_sfx');
assert.equal(resolvedPlan.steps[0].args.chapterChanges, true);
assert.equal(resolvedPlan.steps[0].args.level, 'subtle');
assert.deepEqual(sfx.collectChapterSfxCues(store.getState().tracks, { level: 'subtle' }).map(c => c.kind), ['topic_change']);
assert.equal(sfx.sfxKindForEvent('CHAPTER_START'), 'topic_change');
console.log('Silence threshold parsing and explicit chapter sound routing passed.');
