import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
const memoryStorage = new Map();
globalThis.localStorage = {
    getItem: key => memoryStorage.get(String(key)) ?? null,
    setItem: (key, value) => memoryStorage.set(String(key), String(value)),
    removeItem: key => memoryStorage.delete(String(key)),
};
const [{ shouldPlanFirst }, { IntentParser }, { default: useTimelineStore }, { responseLanguageForMessage }, { EditPlanner }] = await Promise.all([
    import('../client/src/agent/planFirst.js'),
    import('../client/src/agent/IntentParser.js'),
    import('../client/src/store/useTimelineStore.js'),
    import('../client/src/utils/uiLanguage.js'),
    import('../client/src/agent/EditPlanner.js'),
]);

assert.equal(shouldPlanFirst({ steps: [{ action: 'silence_removal' }] }), true,
    'removing silence requires approval on desktop and mobile');
assert.equal(shouldPlanFirst({ steps: [{ action: 'apply_target_ranges', operation: 'cut' }] }), true,
    'confirmed cut ranges are still destructive');
assert.equal(shouldPlanFirst({ steps: [{ action: 'auto_captions' }] }), false,
    'adding captions applies immediately with undo');
assert.equal(shouldPlanFirst({ steps: [{ action: 'apply_lut' }] }), false,
    'colour changes apply immediately with undo');
assert.equal(shouldPlanFirst({ steps: [{ action: 'add_transition' }] }), false,
    'additive transitions do not require a removal approval plan');

assert.equal(responseLanguageForMessage('Ajoute des sous-titres à cette vidéo', 'en'), 'fr');
assert.equal(responseLanguageForMessage('Add captions to this video', 'fr'), 'en');
assert.equal(responseLanguageForMessage('ok', 'fr'), 'fr', 'short ambiguous requests keep the platform locale');
const unclearEnglish = IntentParser._buildCommandSuggestions('');
assert.equal(unclearEnglish.needs_clarification, true, 'an unclear request pauses before any edit');
assert.equal(unclearEnglish.questions[0].options.length, 4, 'an unclear request has four tap-to-answer options');
assert.equal(unclearEnglish.originalPrompt, '', 'the clarification keeps the original request for re-parsing');
const unavailable = IntentParser._buildUnavailableResponse({
    needs_clarification: true,
    reason: 'This action is not supported.',
    nearestSupportedAction: { label: 'Add captions', command: 'add captions' },
}, '');
assert.equal(unavailable.operation, 'chat', 'unsupported requests do not enter the edit executor');
assert.equal(unavailable.commandSuggestions.length, 1, 'unsupported requests offer exactly one nearest action');

useTimelineStore.setState({
    duration: 180,
    currentTime: 0,
    aspectRatio: '16:9',
    editingStyle: 'interview',
    editingMode: 'normal',
    activeClipId: null,
    selectedClipIds: [],
    selectedTimelineRange: null,
    assets: [],
    transcripts: {},
    captions: [
        { start: 5, end: 5.3, word: 'The' }, { start: 5.3, end: 5.8, word: 'car' }, { start: 6, end: 6.4, word: 'moves' },
        { start: 91, end: 91.4, word: 'A' }, { start: 91.4, end: 92, word: 'car' }, { start: 92, end: 92.4, word: 'stops' },
    ],
    tracks: [{ id: 'chapters', type: 'chapter', clips: [
        { id: 'intro', isChapter: true, chapterSource: 'story-intelligence', label: 'Intro', start: 0, duration: 30, chapterRole: 'intro' },
        { id: 'chapter-1', isChapter: true, chapterSource: 'story-intelligence', label: 'Chapter 1 — The journey', start: 30, duration: 100, chapterRole: 'chapter' },
    ] }],
});

const topicAnswer = IntentParser._buildQuestionResponse('Where is the car discussed?');
assert.match(topicAnswer, /0:05/);
assert.match(topicAnswer, /1:31/);
assert.match(topicAnswer, /car/);
const structureAnswer = IntentParser._buildQuestionResponse('Show me the chapters');
assert.match(structureAnswer, /0:00–0:30 — Intro/);
assert.match(structureAnswer, /0:30–2:10 — Chapter 1/);
localStorage.setItem('vibed_lang', 'fr');
const unclearFrench = IntentParser._buildCommandSuggestions('fais quelque chose');
assert.match(unclearFrench.reason, /souhaitez-vous/);
assert.equal(unclearFrench.questions[0].options.length, 4);
const frenchAnswer = IntentParser._buildQuestionResponse('Où apparaît le mot car ?');
assert.match(frenchAnswer, /J’ai trouvé ces passages/);
assert.match(frenchAnswer, /0:05/);
useTimelineStore.setState({
    duration: 40,
    captions: [],
    assets: [{ id: 'asset-1', name: 'test.mov', type: 'video', userUploaded: true }],
    transcripts: { 'test.mov': [{ start: 52, end: 53, word: 'Car' }] },
    tracks: [{ id: 'video', type: 'video', clips: [{ id: 'clip-1', assetId: 'asset-1', name: 'test.mov', start: 10, duration: 20, offset: 50, speed: 2 }] }],
});
assert.match(IntentParser._buildQuestionResponse('Where is the car mentioned?'), /0:11/,
    'project questions map source transcript timestamps through trims and speed to the timeline');

const mediaBin = [
    { id: 'source-1', name: 'interview-a.mov', type: 'video', userUploaded: true, file: { name: 'interview-a.mov' } },
    { id: 'source-2', name: 'interview-b.mov', type: 'video', userUploaded: true, file: { name: 'interview-b.mov' } },
];
const sourcePlan = { steps: [{ action: 'silence_removal' }] };
const sourceIntent = { originalPrompt: 'clean the interview', intent: 'edit', operation: 'silence_removal' };
const sourceClarification = EditPlanner.prepareMediaBinSource(sourcePlan, sourceIntent, { tracks: [], assets: mediaBin });
assert.equal(sourceClarification.clarification.questions[0].options.length, 2,
    'ambiguous Media Bin source questions offer explicit asset choices');
const selectedSourcePlan = EditPlanner.prepareMediaBinSource(sourcePlan, {
    ...sourceIntent,
    constraints: { source_asset: 'source-2' },
}, { tracks: [], assets: mediaBin });
assert.equal(selectedSourcePlan.plan.sourceAssetId, 'source-2',
    'a tapped Media Bin asset answer selects that exact source for the edit');
const namedSourcePlan = EditPlanner.prepareMediaBinSource(sourcePlan, {
    ...sourceIntent,
    constraints: { source_asset: 'interview-b.mov' },
}, { tracks: [], assets: mediaBin });
assert.equal(namedSourcePlan.plan.sourceAssetId, 'source-2',
    'a typed Media Bin filename selects the matching source too');

console.log('ROKA action rules passed: removal approval, message language, project-wide chapters, and timed transcript answers.');
