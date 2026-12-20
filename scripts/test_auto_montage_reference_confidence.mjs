import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.innerWidth = 1200;

const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { EditPlanner } = await import('../client/src/agent/EditPlanner.js');
const { isGenericEditRequest, isReferenceGuidedEditRequest, buildAutopilotSteps } = await import('../client/src/agent/EditingStyles.js');
const { planReferenceTransitions } = await import('../client/src/motion/ReferenceTransitions.js');
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');

for (const prompt of [
    'Edit the uploaded assets exactly like this reference',
    'Make this video similar to the attached example',
    'Apply the same edit as this reference video',
]) {
    assert.equal(isReferenceGuidedEditRequest(prompt), true, `reference edit should be recognized: ${prompt}`);
    assert.equal(isGenericEditRequest(prompt), true, `reference edit should enter the Auto playbook: ${prompt}`);
}
for (const prompt of [
    'make it shorter, like in the example',
    'make it louder, I would like an example',
    'make the video captions yellow like the example',
]) {
    assert.equal(isGenericEditRequest(prompt), false, `a specific request must run alone: ${prompt}`);
}
for (const style of ['interview', 'podcast']) {
    const steps = buildAutopilotSteps(style, 'Edit the uploaded assets exactly like this reference', {
        hasTranscript: true,
        hasStyleReference: true,
        singleAngleInterview: true,
        speakerCount: 2,
    });
    assert.ok(steps.some(step => step.key === 'creative'), `${style} reference edit should run the reference-driven visual pass`);
    assert.ok(!steps.some(step => step.key === 'motion'), `${style} should not stack a second generic motion pass on the reference blueprint`);
    assert.ok(!steps.some(step => step.key === 'speaker_cards'), `${style} should not add default graphics that are absent from its reference`);
}
const podcastWithoutReference = buildAutopilotSteps('podcast', 'Edit this podcast', { hasTranscript: true });
assert.ok(!podcastWithoutReference.some(step => step.key === 'creative'), 'podcasts without references retain the restrained default');
console.log('✓ reference requests enter the complete reference-driven Auto pass across styles, while Podcast defaults remain restrained');

const transitionPlan = planReferenceTransitions([
    { id: 'v1', type: 'video', clips: [
        { id: 'a1', assetId: 'source-a', start: 0, duration: 5, offset: 0 },
        { id: 'a2', assetId: 'source-a', start: 5, duration: 5, offset: 5 },
        { id: 'a3', assetId: 'source-a', start: 10, duration: 5, offset: 30 },
        { id: 'b1', assetId: 'source-b', start: 15, duration: 5, offset: 0 },
        { id: 'b2', assetId: 'source-b', start: 20, duration: 5, offset: 5, transition: { type: 'fade', duration: 0.3 } },
    ] },
], { transitionTypes: ['whip-left', 'dip'], transitionPacing: 'fast' });
assert.deepEqual(transitionPlan.map(update => [update.clipId, update.transition.type]), [['a3', 'whip-left'], ['b1', 'dip']]);
assert.ok(transitionPlan.every(update => update.transition.duration === 0.24));
assert.deepEqual(planReferenceTransitions([{ id: 'v', type: 'video', clips: [
    { id: '1', assetId: 'a', start: 0, duration: 2, offset: 0 },
    { id: '2', assetId: 'b', start: 2, duration: 2, offset: 0 },
] }], { transitionTypes: [] }), [], 'transition planning requires visual evidence from the reference');
useTimelineStore.getState().loadProject({ brandKit: { name: 'Saved kit' } });
assert.equal(useTimelineStore.getState().brandKit?.name, 'Saved kit', 'a project reopens with its brand kit');
useTimelineStore.getState().loadProject({});
assert.equal(useTimelineStore.getState().brandKit, null, 'a kit never carries into another project');
assert.match((await import('node:fs')).readFileSync(new URL('../client/src/hooks/useSupabasePersistence.js', import.meta.url), 'utf8'), /state\.brandKit\]/, 'a kit change reaches the cloud save');
console.log('✓ the brand kit is restored per project and saved to the cloud');
console.log('✓ reference transitions are limited to observed types at genuine scene changes; conversational cuts remain clean');

const originalParseViaAPI = IntentParser.parseViaAPI;
try {
    useTimelineStore.setState({
        tracks: [],
        assets: [
            { id: 'source-a', type: 'video', userUploaded: true, name: 'interview-a.mov', duration: 35 },
            {
                id: 'reference-a', type: 'video', userUploaded: true, assistantReference: true,
                name: 'reference.mov', duration: 20,
                visualStyleProfile: { profileVersion: 6 }, referenceAudioSummary: { duration: 20 },
            },
        ],
        captions: [],
    });
    IntentParser.parseViaAPI = async () => ({
        intent: 'long_form_build',
        operation: 'create_video_from_assets',
        parameters: { assetIds: ['source-a'], targetDuration: 60, style: 'editorial', sourceSegments: [
            { assetId: 'source-a', start: 2, end: 9, reason: 'Opening answer' },
        ] },
        confidence: 'MEDIUM',
        missingParameters: [],
    });

    const parsed = await IntentParser.parse(
        'Build an editable montage from the uploaded video clips only as the first stage of this request. Use the user brief to choose relevant source moments: edit these assets like the reference.'
    );
    assert.equal(parsed.operation, 'create_video_from_assets');
    assert.equal(parsed.confidence, 'HIGH', 'the Auto montage prerequisite should not be blocked by a MEDIUM creative-planning confidence');
    assert.deepEqual(parsed.constraints.assetIds, ['source-a']);
    assert.deepEqual(parsed.constraints.sourceSegments, [{ assetId: 'source-a', start: 2, end: 9, reason: 'Opening answer' }]);

    const planResult = await EditPlanner.generatePlan(parsed);
    assert.ok(planResult.plan, `expected an executable montage plan, got ${planResult.status || planResult.message}`);
    assert.equal(planResult.plan.steps[0].action, 'create_video_from_assets');
    console.log('✓ reference-guided Auto montage remains executable with a valid MEDIUM-confidence structured plan');
} finally {
    IntentParser.parseViaAPI = originalParseViaAPI;
}
