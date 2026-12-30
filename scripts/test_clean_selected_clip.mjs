// "clean the selected clip" used to reach the AI, which answered with an empty
// "I need a few more details to proceed." and only a Cancel button. It is now a
// local clean-up scoped to the selected clip's recording, and any low-confidence
// guess with nothing missing asks a real question.
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error('network not allowed in this test'); };
const quiet = { log: console.log, warn: console.warn, info: console.info };
console.log = () => {}; console.warn = () => {}; console.info = () => {};

const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { EditPlanner, asksForSelectedClip } = await import('../client/src/agent/EditPlanner.js');
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');

useTimelineStore.setState({
    assets: [
        { id: 'a1', type: 'video', name: 'one.mp4', gcsPath: 'raw/u/one.mp4', duration: 20 },
        { id: 'a2', type: 'video', name: 'two.mp4', gcsPath: 'raw/u/two.mp4', duration: 30 },
    ],
    tracks: [{ id: 'v1', type: 'video', clips: [
        { id: 'c1', assetId: 'a1', start: 0, duration: 20, offset: 0, sourceUrl: 'raw/u/one.mp4' },
        { id: 'c2', assetId: 'a2', start: 20, duration: 30, offset: 0, sourceUrl: 'raw/u/two.mp4' },
    ] }],
    transcripts: { 'one.mp4': [{ word: 'hi', start: 0, end: 1 }], 'two.mp4': [{ word: 'yo', start: 0, end: 1 }] },
    selectedClipIds: ['c2'],
    activeClipId: 'c2',
});

const results = {};
for (const p of ['clean the selected clip', 'clean up the selected clip', 'clean the current clip', 'nettoie le clip sélectionné']) {
    results[p] = await IntentParser.parse(p);
}
const scopedPlan = await EditPlanner.generatePlan({ ...results['clean the selected clip'], confidence: 'HIGH' });
const wholeIntent = await IntentParser.parse('clean up the video');
const wholePlan = await EditPlanner.generatePlan({ ...wholeIntent, confidence: 'HIGH' });
const vague = await EditPlanner.generatePlan({ intent: 'edit', operation: 'long_form_edit', confidence: 'MEDIUM', missingParameters: [], originalPrompt: 'do the thing to it' });
const vagueFr = await EditPlanner.generatePlan({ intent: 'edit', operation: 'long_form_edit', confidence: 'LOW', missingParameters: [], originalPrompt: 'fais le truc sur la vidéo' });
Object.assign(console, quiet);

// 1. Routing
for (const [p, r] of Object.entries(results)) {
    check(`"${p}" is a clean-up`, r?.operation === 'long_form_edit' && r?.confidence === 'HIGH' && !r?.needs_clarification);
}
check('...without calling the server', fetchCalls === 0);
check('asksForSelectedClip recognises the wording', asksForSelectedClip('clean the selected clip') && asksForSelectedClip('nettoie le clip sélectionné') && !asksForSelectedClip('clean up the video'));

// 2. Scope: only the selected clip's recording
const steps = scopedPlan?.plan?.steps || [];
const cutSteps = steps.filter(s => ['silence_removal', 'remove_filler_words', 'enhance_audio'].includes(s.action));
check('scoped plan has silence, filler and voice steps', ['silence_removal', 'remove_filler_words', 'enhance_audio'].every(a => cutSteps.some(s => s.action === a)));
check('...all on the selected clip\'s recording only', cutSteps.length === 3 && cutSteps.every(s => s.asset_id === 'a2' && s.clip_id === 'c2'));
check('...and repeated takes look at that recording', steps.find(s => s.action === 'remove_repeated_takes')?.asset_id === 'a2');
const wholeSilence = (wholePlan?.plan?.steps || []).filter(s => s.action === 'silence_removal');
// (The test store's timeline manager is empty, so the unscoped plan falls back
// to its generic step; what matters is that it is not narrowed to one clip.)
check('"clean up the video" is not narrowed to the selected clip', wholeSilence.length >= 1 && !wholeSilence.some(s => s.clip_id || s.asset_id === 'a2'));

// 3. A vague guess asks a question
check('a low-confidence guess asks a real question', vague?.status === 'clarification_needed' && vague.questions?.length === 1 && vague.questions[0].options?.length === 4);
check('...with a useful message, not "a few more details"', !/few more details/.test(vague?.message || '') && /which edit/i.test(vague?.message || ''));
check('...and the answer is parsed again rather than running the guess', vague?.originalIntent?.operation === null);
check('...in French when asked in French', /modification/.test(vagueFr?.message || '') && /Choisissez/.test(vagueFr?.questions?.[0]?.question || ''));

// 4. Compiler and executor carry the recording through
const fs = await import('node:fs');
const compiler = fs.readFileSync(new URL('../client/src/agent/CommandCompiler.js', import.meta.url), 'utf8');
check('compiler passes the recording to repeated-take detection', /function compileRemoveRepeatedTakes[\s\S]{0,900}step\.asset_id \? \{ asset_id: step\.asset_id \}/.test(compiler));
const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
check('executor skips the every-recording pass when one is named', engine.includes("command.args?.optional === true && !command.args?.asset_id"));

// 5. One recording in several pieces with other clips between them
// (production log: "expanded baseClips from 1 to 3 clips", then the step was
// rolled back for overlapping clips and the user saw "An edit step could not
// be completed").
const { packSegments, clipsAreOneRun, packSegmentsPerClip } = await import('../client/src/agent/segmentPacking.js');
const { findIntroducedTimelineIntegrityIssues, snapshotTimelineIntegrityState } = await import('../client/src/agent/timelineIntegrityDelta.js');
const A1 = { id: 'A1', assetId: 'A', start: 0, duration: 20, offset: 0, sourceUrl: 'a' };
const B  = { id: 'B',  assetId: 'B', start: 20, duration: 10, offset: 0, sourceUrl: 'b' };
const A2 = { id: 'A2', assetId: 'A', start: 30, duration: 20, offset: 40, sourceUrl: 'a' };
const A3 = { id: 'A3', assetId: 'A', start: 50, duration: 10, offset: 20, sourceUrl: 'a' }; // moved earlier source later
const kept = [{ start: 0, duration: 10 }, { start: 15, duration: 15 }, { start: 40, duration: 15 }];
const beforeState = { assets: [{ id: 'A' }, { id: 'B' }], tracks: [{ id: 'v1', type: 'video', clips: [A1, B, A2, A3] }] };
check('pieces with a clip between them are not one run', !clipsAreOneRun([A1, A2, A3]));
check('back-to-back pieces in source order are one run', clipsAreOneRun([{ start: 0, duration: 5, offset: 0 }, { start: 5, duration: 5, offset: 10 }]));

const layout = (pieceSets, others, shiftAt) => [
    ...pieceSets.flatMap(({ pieces }, i) => pieces.map((p, j) => ({ id: `n${i}_${j}`, assetId: 'A', sourceUrl: 'a', start: p.outStart, duration: p.duration, offset: p.start }))),
    ...others.map(c => ({ ...c, start: c.start - shiftAt(c.start) })),
];
// The old single run puts A's kept parts on top of B:
const run = packSegments(kept, [A1, A2, A3], 0);
const oldAfter = { ...beforeState, tracks: [{ id: 'v1', type: 'video', clips: [
    ...run.pieces.map((p, j) => ({ id: `o${j}`, assetId: 'A', sourceUrl: 'a', start: p.outStart, duration: p.duration, offset: p.start })),
    { ...B },
] }] };
check('the old single run overlaps the clip in between', findIntroducedTimelineIntegrityIssues(snapshotTimelineIntegrityState(beforeState), snapshotTimelineIntegrityState(oldAfter)).some(i => i.type === 'timeline_overlap'));

const { perClip, shiftAt } = packSegmentsPerClip(kept, [A1, A2, A3]);
const newAfter = { ...beforeState, tracks: [{ id: 'v1', type: 'video', clips: layout(perClip, [B], shiftAt) }] };
const issues = findIntroducedTimelineIntegrityIssues(snapshotTimelineIntegrityState(beforeState), snapshotTimelineIntegrityState(newAfter));
check('re-cutting each piece in place leaves no overlap or gap', issues.length === 0);
const sorted = [...newAfter.tracks[0].clips].sort((a, b) => a.start - b.start);
check('...the clip in between keeps its place in the order', sorted.findIndex(c => c.id === 'B') === perClip[0].pieces.length);
check('...each piece keeps only its own kept source', Math.abs(perClip[0].kept - 15) < 1e-6 && Math.abs(perClip[1].kept - 15) < 1e-6 && Math.abs(perClip[2].kept - 10) < 1e-6);
check('...and later clips move left by what earlier pieces lost', Math.abs(newAfter.tracks[0].clips.find(c => c.id === 'B').start - 15) < 1e-6);

const engineSrc = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
check('the clean-up uses the in-place path for separated pieces on one track', /baseClips\.length > 1 && singleTrack && !clipsAreOneRun\(baseClips\)/.test(engineSrc));

// 6. The user is told why the step was undone
const { safeFailureMessage } = await import('../client/src/agent/EditJobManager.js');
const rolled = 'This edit step was rolled back because it introduced a timeline integrity issue. Video clips overlap by 3.20s without a transition.';
check('an integrity rollback is explained, not "could not be completed"', /on top of each other/.test(safeFailureMessage(rolled)) && !/could not be completed/.test(safeFailureMessage(rolled)));
check('...in French too', /superposé/.test(safeFailureMessage(rolled, 'fr')));
check('...and a blank gap is named as such', /blank gap/.test(safeFailureMessage('rolled back because it introduced a timeline integrity issue. A 2.00s blank gap was introduced')));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
