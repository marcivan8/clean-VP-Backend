import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.innerWidth = 1200;
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });

const { IntentParser } = await import('../client/src/agent/IntentParser.js');

for (const prompt of [
    'add virtual multicalm',
    'add virtual multicam',
    'simulate multi-cam',
    'make it feel multi-camera',
]) {
    const intent = await IntentParser.parse(prompt);
    assert.equal(intent.operation, 'virtual_multicam', `"${prompt}" should apply speaker-aware multicam`);
}

for (const prompt of ['add zoom rhythm', 'make it more dynamic', 'add dynamic zoom']) {
    const intent = await IntentParser.parse(prompt);
    assert.equal(intent.operation, 'rhythm_zoom', `"${prompt}" should remain a zoom-rhythm edit`);
}

const { EditPlanner } = await import('../client/src/agent/EditPlanner.js');
const { CommandCompiler } = await import('../client/src/agent/CommandCompiler.js');
const planned = await EditPlanner.generatePlan(await IntentParser.parse('add virtual multicam'));
assert.equal(planned.success, true, 'multicam is planned locally, without the AI planner');
assert.deepEqual(planned.plan.steps.map(step => step.action), ['virtual_multicam']);

console.log('PASS explicit multicam and zoom-rhythm requests route to separate operations');
