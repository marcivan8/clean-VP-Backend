// Editor-chat workspace handoffs: Planner navigation and export preset routing.
// node scripts/test_roka_workspace_handoffs.mjs
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.innerWidth = 1200;
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });

const [{ IntentParser }, { EditPlanner }, { CommandCompiler }, { default: timeline }] = await Promise.all([
    import('../client/src/agent/IntentParser.js'),
    import('../client/src/agent/EditPlanner.js'),
    import('../client/src/agent/CommandCompiler.js'),
    import('../client/src/store/useTimelineStore.js'),
]);

async function compiled(prompt) {
    const intent = await IntentParser.parse(prompt);
    const planned = await EditPlanner.generatePlan(intent);
    assert.equal(planned.success, true, `${prompt}: planner should succeed`);
    return CommandCompiler.compile({ ...planned.plan, intent: { ...intent, confidence: 'HIGH' } }, timeline.getState()).commands;
}

const planner = await compiled('Ouvre le Planner');
assert.equal(planner.length, 1);
assert.equal(planner[0].action, 'open_planner');

const exportCommands = await compiled('Exporte la vidéo en 1080p');
const openExport = exportCommands.find(command => command.action === 'open_export_modal');
assert.ok(openExport, 'export should open the existing review modal');
assert.equal(openExport.args.resolution, '1080p');

const postCommands = await compiled('Prépare un post Instagram');
const preparePost = postCommands.find(command => command.action === 'prepare_social_post');
assert.ok(preparePost, 'social post request should hand off to a Planner draft');
assert.match(preparePost.args.request, /Instagram/i);

const scheduledCommands = await compiled('Quelles publications sont prévues ?');
assert.ok(scheduledCommands.some(command => command.action === 'list_scheduled_posts'), 'publication query should read Planner data');

const designCommands = await compiled('Ouvre la miniature');
assert.ok(designCommands.some(command => command.action === 'open_saved_design'), 'thumbnail open request should target saved project designs');

console.log('ROKA workspace handoff checks passed.');
