import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
import { estimatePlanDuration, presentPlanSteps, selectPlanSteps } from '../client/src/agent/planApproval.js';

const repeatedPerAsset = {
    plan_id: 'p1',
    steps: [
        { step_id: 'silence_a', action: 'silence_removal', asset_id: 'asset-a', reason: 'Remove dead air and long pauses' },
        { step_id: 'silence_b', action: 'remove_silences', asset_id: 'asset-b', reason: 'Remove dead air and long pauses' },
        { step_id: 'silence_c', action: 'silence_removal', asset_id: 'asset-c', reason: 'Remove dead air and long pauses' },
        { step_id: 'captions', action: 'auto_captions', clip_id: 'clip-main' },
    ],
};
const actions = presentPlanSteps(repeatedPerAsset.steps);
assert.equal(actions.length, 2, 'per-asset implementation steps collapse into two user actions');
assert.match(actions[0].label, /silences/i);
assert.equal(actions[0].detail, 'Across 3 clips', 'plan says how many clips, without inventing detected silence count');
assert.equal(actions[0].number, 1);
assert.equal(actions[1].number, 2);

const cutAction = presentPlanSteps([
    { step_id: 'position', action: 'get_playhead_position' },
    { step_id: 'split', action: 'split_clip' },
], 'en', 'cut_at_playhead');
assert.equal(cutAction.length, 1, 'implementation details for one request remain one approval checkbox');
assert.equal(cutAction[0].label, 'Cut the video at the playhead');

const onlyCaptions = selectPlanSteps(repeatedPerAsset, [actions[1].id]);
assert.deepEqual(onlyCaptions.steps.map(step => step.step_id), ['captions'], 'unchecked grouped action is excluded from execution plan');
const onlySilences = selectPlanSteps(repeatedPerAsset, [actions[0].id]);
assert.deepEqual(onlySilences.steps.map(step => step.step_id), ['silence_a', 'silence_b', 'silence_c'], 'checked grouped action preserves all of its per-asset work');
assert.equal(selectPlanSteps(repeatedPerAsset, []).steps.length, 0, 'empty selection stays empty');
const lowLevelPlan = { operation: 'cut_at_playhead', steps: [{ step_id: 'position', action: 'get_playhead_position' }, { step_id: 'split', action: 'split_clip' }] };
assert.equal(selectPlanSteps(lowLevelPlan, [cutAction[0].id]).steps.length, 2, 'one selected user action keeps its full implementation sequence');

const measured = presentPlanSteps([{ step_id: 's1', action: 'silence_removal', removedCount: 12, removedSeconds: 18 }])[0];
assert.equal(measured.detail, '12 items, 18.0 s', 'measured counts and durations are shown when explicitly available');
assert.equal(presentPlanSteps([{ step_id: 'cut', action: 'cut_segment', start: 10, end: 20 }])[0].detail, 'From 10.0 s to 20.0 s');
assert.equal(presentPlanSteps([{ step_id: 'a', action: 'silence_removal', asset_id: 'x' }], 'fr')[0].detail, '', 'one clip with no measured count does not claim an unknown result');
assert.equal(presentPlanSteps([{ step_id: 'a', action: 'silence_removal', asset_id: 'x' }, { step_id: 'b', action: 'silence_removal', asset_id: 'y' }], 'fr')[0].detail, 'Sur 2 clips');

const quick = estimatePlanDuration([{ action: 'apply_lut' }], 60);
const longCleanup = estimatePlanDuration([{ action: 'silence_removal' }, { action: 'remove_filler_words' }], 36 * 60);
assert.ok(quick.lowerMinutes >= 1 && quick.upperMinutes > quick.lowerMinutes, 'short tasks get an explicitly approximate time range');
assert.ok(longCleanup.lowerMinutes > quick.lowerMinutes, 'long content analysis estimates more time than a quick styling action');

console.log('✓ R8/R9 plan presentation groups actions, keeps selected work exact, and estimates duration');
