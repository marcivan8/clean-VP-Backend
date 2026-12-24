// Roka command pipeline: parse → plan → compile for every registry command,
// "clean up", combined clean-ups and colour grade.
// node scripts/test_command_pipeline.mjs
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'assert/strict';

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
const log = console.log; console.log = () => {}; console.warn = () => {}; console.info = () => {};

const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
const { default: useAIStore } = await import('../client/src/store/useAIStore.js');
const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { EditPlanner, colorLookQuery } = await import('../client/src/agent/EditPlanner.js');
const { CommandCompiler } = await import('../client/src/agent/CommandCompiler.js');
const { COMMANDS } = await import('../client/src/agent/CommandRegistry.js');
const { VideoEditorTools } = await import('../client/src/agent/VideoEditorTools.js');
const { MediaExecutionEngine } = await import('../client/src/agent/MediaExecutionEngine.js');

const tm = window.timelineManager;
tm.fromLegacyTracks([
    { id: 'track-default-video', type: 'video', name: 'V', clips: [
        { id: 'v1', clipId: 'ev1', assetId: 'a', type: 'video', name: 'IMG.MOV', start: 0, duration: 10, offset: 0, speed: 1 },
        { id: 'v2', clipId: 'ev2', assetId: 'a', type: 'video', name: 'IMG.MOV', start: 10, duration: 5, offset: 12, speed: 1 }] },
]);
useTimelineStore.setState({ tracks: tm.toLegacyTracks(), duration: 15, currentTime: 4, activeClipId: 'v1', uploadedFile: { name: 'IMG.MOV' }, assets: [{ id: 'a', type: 'video', name: 'IMG.MOV', duration: 20 }] });

async function run(prompt) {
    const intent = await IntentParser.parse(prompt);
    const plan = await EditPlanner.generatePlan(intent);
    let commands = [];
    let commandDetails = [];
    if (plan.success && plan.plan) {
        commandDetails = CommandCompiler.compile({ ...plan.plan, intent: { ...intent, confidence: 'HIGH' } }, useTimelineStore.getState()).commands || [];
        commands = commandDetails;
    }
    return { intent, plan, steps: plan.plan?.steps?.map(s => s.action) || [], commandDetails, commands: commands.map(c => c.action) };
}

// Registry commands reach a plan (they used to stop at an empty clarification
// because resolveCommand reports 'high' and the planner wants 'HIGH').
const PLANNED_BY_SERVER = new Set(['add_text_overlay', 'add_sfx', 'queue_export', 'virtual_multicam']);
for (const cmd of COMMANDS) {
    const phrase = (cmd.phrases || [])[0];
    if (!phrase) continue;
    const r = await run(phrase);
    assert.equal(r.intent.confidence, 'HIGH', `"${phrase}": confidence ${r.intent.confidence}`);
    if (r.plan.status === 'clarification_needed') {
        assert.ok(r.plan.preflight?.failures?.length, `"${phrase}" (${cmd.id}) must identify a missing prerequisite instead of failing later`);
        continue;
    }
    if (!PLANNED_BY_SERVER.has(r.intent.operation)) assert.ok(r.commands.length > 0, `"${phrase}" (${cmd.id}) compiled to nothing`);
}
log('✓ every registry command plans and compiles (no empty clarification)');

// R1/R3: compound requests retain each understood action, its numeric scope,
// and its translation target; unsupported clauses are surfaced explicitly.
let r = await run('add captions and translate them into Arabic');
assert.equal(r.intent.operation, 'multi_command');
assert.deepEqual(r.intent.commands.map(item => item.operation), ['auto_captions', 'translate_captions']);
assert.equal(r.intent.commands[1].constraints.targetLanguage, 'ar');
r = await run('add captions and say hello');
assert.equal(r.plan.status, 'clarification_needed');
assert.match(r.intent.reason, /could not map/i);
assert.ok(r.intent.requestCoverage.some(item => item.status === 'understood'));
assert.ok(r.intent.requestCoverage.some(item => item.status === 'not_understood'));
useTimelineStore.setState({ captions: [{ word: 'hello', start: 0, end: 0.3 }] });
r = await run('remove silences longer than 3 seconds');
assert.equal(r.intent.constraints.min_duration, 3);
assert.equal(r.plan.plan.steps[0].min_duration, 3);
r = await run('denoise all clips');
assert.equal(r.intent.operation, 'denoise_audio');
assert.equal(r.plan.plan.steps[0].asset_id, 'a', 'all source files keep explicit identity through compilation');
assert.equal(r.commandDetails[0].args.asset_id, 'a');
assert.equal(r.plan.plan.steps[0].target_clip_count, 2, 'target scope counts every timeline placement of the source');
r = await run('normalize audio on this clip');
assert.equal(r.intent.constraints.target, 'clip');
assert.equal(r.plan.plan.steps[0].target_clip_count, 1, 'a selected clip scope stays on one timeline placement');
assert.equal(r.commandDetails[0].args.clip_id, 'v1', 'the selected placement identity reaches the executor');
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ url: 'processed/selected-only.mp4' }) });
const selectedAudioResult = await new MediaExecutionEngine().executeApiCall(r.commandDetails[0], { signal: new AbortController().signal });
assert.equal(selectedAudioResult.updatedClipCount, 1, 'selected audio processing reports one changed placement');
const clipsAfterSelectedAudio = (useTimelineStore.getState().manager?.toLegacyTracks() || useTimelineStore.getState().tracks).find(t => t.type === 'video').clips;
assert.equal(clipsAfterSelectedAudio.find(c => c.id === 'v1').url, 'processed/selected-only.mp4');
assert.notEqual(clipsAfterSelectedAudio.find(c => c.id === 'v2').url, 'processed/selected-only.mp4',
    'a selected-clip audio result does not leak to another placement of the same source');
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ url: 'processed/all-clips.mp4' }) });
r = await run('denoise all clips');
const allAudioResult = await new MediaExecutionEngine().executeApiCall(r.commandDetails[0], { signal: new AbortController().signal });
assert.equal(allAudioResult.updatedClipCount, 2, 'source-wide audio processing reports all measured placements');
const clipsAfterAllAudio = (useTimelineStore.getState().manager?.toLegacyTracks() || useTimelineStore.getState().tracks).find(t => t.type === 'video').clips;
assert.ok(clipsAfterAllAudio.every(c => c.url === 'processed/all-clips.mp4'), 'source-wide audio processing reaches every matching placement');
globalThis.fetch = originalFetch;
r = await run('make it 20% louder');
assert.equal(r.intent.operation, 'adjust_volume');
assert.equal(r.plan.plan.steps[0].volume, 1.2, 'relative volume change keeps the requested amount');
assert.equal(r.plan.plan.steps[0].target_count, 2, 'volume adjustment defaults to every timeline clip');
assert.equal(r.commandDetails[0].args.clipId, '$ALL_CLIPS');
const volumeResult = await new MediaExecutionEngine().executeCommand(r.commandDetails[0], {});
assert.equal(volumeResult.updatedClipCount, 2, 'execution reports its measured target count');
log('✓ compound actions, unsupported clauses, and explicit duration values are preserved');

// R5/R7: contradictory pause scope and missing transcript are stopped before
// an edit command reaches the compiler/executor.
r = await run('cut all silences but keep the pauses');
assert.equal(r.plan.status, 'clarification_needed');
assert.match(r.plan.questions[0].question, /Which pauses/);
useTimelineStore.setState({ captions: [], transcripts: {} });
r = await run('remove silence');
assert.equal(r.plan.status, 'clarification_needed');
assert.equal(r.plan.preflight.failures[0].missing.includes('transcript'), true);
useTimelineStore.setState({ captions: [{ word: 'hello', start: 0, end: 0.3 }] });
log('✓ ambiguous pause requests and missing transcript are reported before execution');

// R4: close semantic neighbors stay on their distinct command paths.
for (const [phrase, operation] of [
    ['add a whoosh sound', 'add_sfx'],
    ['add a fade transition', 'add_transition'],
    ['blur the guest face', 'add_blur_zone'],
    ['remove the background', 'remove_background'],
    ['show the guest full screen', 'layout_fullscreen'],
    ['switch camera between speakers', 'edit_multicam_interview'],
]) {
    r = await run(phrase);
    assert.equal(r.intent.operation, operation, `${phrase} routes to ${operation}`);
}
log('✓ sound, transitions, face blur, background removal, fullscreen and camera switching route separately');
r = await run('sync audio');
assert.equal(r.intent.operation, 'align_audio_waveform');
assert.equal(r.plan.status, 'clarification_needed');
assert.ok(r.plan.preflight.failures.some(item => item.missing.includes('audioTrack')),
    'syncing audio without a separate audio track is stopped before execution');
r = await run('split by speaker');
assert.equal(r.intent.operation, 'split_speakers');
assert.equal(r.plan.status, 'clarification_needed');
assert.ok(r.plan.preflight.failures.some(item => item.missing.includes('diarization')),
    'speaker splitting without speaker detection is stopped before execution');
useTimelineStore.setState({ activeClipId: null, selectedClipIds: [] });
r = await run('normalize audio on this clip');
assert.equal(r.plan.status, 'clarification_needed');
assert.ok(r.plan.preflight.failures.some(item => item.missing.includes('selection')),
    'explicit clip scope without a selected clip cannot fall back to all clips');
useTimelineStore.setState({ activeClipId: 'v1', selectedClipIds: [] });
log('✓ missing audio-track and speaker-analysis prerequisites are caught before execution');
const savedProjectState = useTimelineStore.getState();
useTimelineStore.setState({ tracks: [], assets: [], captions: [], transcripts: {}, activeClipId: null, selectedClipIds: [] });
r = await run('add captions');
assert.equal(r.plan.status, 'clarification_needed');
assert.ok(r.plan.preflight.failures.some(item => item.missing.includes('clips')),
    'an empty project is told that a video source is needed before captioning');
useTimelineStore.setState(savedProjectState);
log('✓ empty-project requests explain the missing source before execution');

for (const p of ['clean up', 'Clean it up', 'clean up my video', 'clean up the video']) {
    const r = await run(p);
    // R92: plus voice enhancement, last and optional.
    assert.deepEqual(r.steps, ['remove_repeated_takes', 'silence_removal', 'remove_filler_words', 'enhance_audio'], p);
    assert.deepEqual(r.commands, ['detectRepeatedTakes', 'silenceDetect', 'fillerDetect', 'audioEnhance'], p);
    assert.equal(r.plan.plan.steps[0].optional, true, 'repeated takes are optional inside a clean-up');
    assert.equal(r.plan.plan.steps[3].optional, true, 'voice enhancement is optional inside a clean-up');
}
log('✓ "clean up" = repeated takes + silences + fillers + voice enhancement (optional ones flagged)');

r = await run('Remove silences and filler words');
assert.deepEqual(r.steps, ['silence_removal', 'remove_filler_words'], 'chip runs both, not fillers only');
r = await run('remove the pauses and the ums');
assert.deepEqual(r.steps, ['silence_removal', 'remove_filler_words']);
r = await run('remove filler words');
assert.deepEqual(r.steps, ['remove_filler_words'], 'single command unchanged');
assert.equal(r.commandDetails[0]?.args?.payload?.language, 'auto', 'filler analysis identifies the spoken language instead of assuming English');
r = await run('clean it up and make it dynamic');
assert.equal(r.intent.operation, 'compound_clean_dynamic', 'dynamic compound unchanged');
log('✓ combined clean-ups run every named action; single ones unchanged');

for (const p of ['color grade', 'Add a color grade', 'make it cinematic', 'warm it up']) {
    r = await run(p);
    assert.deepEqual(r.steps, ['visual_color_grade'], p);
    assert.deepEqual(r.commands, ['reviewColorGrade'], p);
}
log('✓ a plain color-grade request reviews actual footage instead of guessing a LUT');

for (const [p, q] of [['apply a lut', 'cinematic'], ['apply a warm lut', 'warm']]) {
    r = await run(p);
    assert.deepEqual(r.steps, ['apply_lut'], p);
    assert.deepEqual(r.commands, ['apply_lut'], p);
    assert.equal(r.plan.plan.steps[0].query, q, p);
}
assert.equal(colorLookQuery({ style: 'teal orange' }, 'whatever'), 'teal orange');
log('✓ plain colour looks use visual grading; explicit LUT requests keep the curated LUT path');

// Every unique source gets a compiled audio command, including duplicate
// asset records that resolve to the same recording and must update together.
const audioTargetTracks = [{ id: 'audio-test-video', type: 'video', clips: [
        { id: 'a1', assetId: 'asset-a', type: 'video', start: 0, duration: 5, sourceUrl: 'raw/u/interview.mp4' },
        { id: 'a2', assetId: 'asset-a-copy', type: 'video', start: 5, duration: 5, sourceUrl: 'raw/u/interview.mp4' },
        { id: 'b1', assetId: 'asset-b', type: 'video', start: 10, duration: 5, sourceUrl: 'raw/u/cutaway.mp4' },
    ] }];
tm.fromLegacyTracks(audioTargetTracks);
useTimelineStore.setState({
    tracks: tm.toLegacyTracks(),
    assets: [
        { id: 'asset-a', type: 'video', name: 'interview.mp4', gcsPath: 'raw/u/interview.mp4' },
        { id: 'asset-a-copy', type: 'video', name: 'interview.mp4', gcsPath: 'raw/u/interview.mp4' },
        { id: 'asset-b', type: 'video', name: 'cutaway.mp4', gcsPath: 'raw/u/cutaway.mp4' },
    ],
});
const audioPlan = EditPlanner.planNormalizeAudio('audio-target-test', {});
assert.equal(audioPlan.steps.length, 2, 'normalization plans one operation per distinct source file');
assert.deepEqual(audioPlan.steps.map(step => step.target_clip_count), [2, 1], 'each operation records how many timeline placements it covers');
const audioCommands = CommandCompiler.compile({ ...audioPlan, intent: { confidence: 'HIGH' } }, useTimelineStore.getState()).commands;
assert.equal(audioCommands.length, 2, 'every unique source is compiled');
assert.deepEqual(audioCommands[0].args.asset_ids, ['asset-a', 'asset-a-copy'], 'duplicate asset records travel through compilation together');
log('✓ audio processing plans every unique source and carries grouped placements into execution');
tm.fromLegacyTracks([{ id: 'track-default-video', type: 'video', name: 'V', clips: [
    { id: 'v1', clipId: 'ev1', assetId: 'a', type: 'video', name: 'IMG.MOV', start: 0, duration: 10, offset: 0, speed: 1 },
    { id: 'v2', clipId: 'ev2', assetId: 'a', type: 'video', name: 'IMG.MOV', start: 10, duration: 5, offset: 12, speed: 1 },
] }]);
useTimelineStore.setState({ tracks: tm.toLegacyTracks(), duration: 15, currentTime: 4, activeClipId: 'v1', uploadedFile: { name: 'IMG.MOV' }, assets: [{ id: 'a', type: 'video', name: 'IMG.MOV', duration: 20 }] });

useAIStore.getState().clearSession();
useAIStore.getState().addLog({ id: 'clarification-test', type: 'assistant', message: 'Which style?' });
useAIStore.getState().addLog({ id: 'chat-test', type: 'info', message: 'Keep this chat message' });
useAIStore.getState().clearClarificationLogs();
assert.deepEqual(useAIStore.getState().logs.map(l => l.id), ['chat-test'], 'running the clarified command should remove its clarification card and keep conversation history');
log('✓ answered clarification cards are dismissed without clearing chat history');

for (const p of ['repetition', 'repetitions', 'remove repetition', 'cut repetition', 'cut repetitions', 'enlever les répétitions', 'supprimer les répétitions']) {
    r = await run(p);
    assert.equal(r.intent.operation, 'remove_repetition', `${p} intent`);
    assert.deepEqual(r.steps, ['remove_repeated_takes'], `${p} steps`);
    assert.deepEqual(r.commands, ['detectRepeatedTakes'], `${p} commands`);
}
log('✓ repetition phrasings (single word, cut repetition, French) → remove_repeated_takes / detectRepeatedTakes');

r = await run('Coupe de 0:10 à 0:20');
assert.equal(r.intent.operation, 'cut_segment', 'French explicit range routes to a range cut');
assert.deepEqual(r.intent.constraints, { start: 10, end: 20 });
assert.deepEqual(r.steps, ['cut_segment'], 'planner preserves the exact range-cut operation');
assert.deepEqual(r.commands, ['cutSegment'], 'compiled range cut reaches the atomic timeline range cut');
const appliedCut = new VideoEditorTools().cutSegment({ start: 10, end: 12 });
assert.equal(appliedCut.success, true, 'the timeline range cut actually applies');
const afterCut = useTimelineStore.getState();
assert.deepEqual(afterCut.tracks.find(t => t.type === 'video').clips.map(c => [c.start, c.duration, c.offset]), [[0, 10, 0], [10, 3, 14]],
    'the cut span is absent from source time and the remaining picture ripples left');
assert.equal(Math.round(afterCut.duration), 13, 'the remainder after the range ripples left');
const noOpCut = new VideoEditorTools().cutSegment({ start: 50, end: 60 });
assert.equal(noOpCut.success, false, 'a range with no media overlap cannot report success');
r = await run('Enlève les sous-titres');
assert.equal(r.intent.operation, 'clear_captions', 'French plural subtitle removal is a whole-track operation');
assert.equal(r.plan.status, 'clarification_needed', 'removing captions with no caption clips is reported as a no-op before execution');
assert.equal(r.plan.preflight.failures[0].missing.includes('captionClips'), true);
useTimelineStore.getState().addCaptionClips(Array.from({ length: 92 }, (_, i) => ({
    text: `Caption ${i + 1}`, start: i * 0.1, end: i * 0.1 + 0.09, words: [{ word: `Caption${i + 1}`, start: i * 0.1, end: i * 0.1 + 0.09 }],
})));
useTimelineStore.getState().addTextOverlay('Authored title', 'center', 1, { color: '#FF0000' });
const historyBeforeFormat = useTimelineStore.getState().past.length;
const frenchFormatIntent = await IntentParser.parse('Place les sous-titres en jaune en haut');
assert.equal(frenchFormatIntent.operation, 'format_caption_track', 'French whole-track caption formatting is recognized');
assert.deepEqual(frenchFormatIntent.constraints, { color: '#FFE500', position: 'top' });
const formatResult = await run('Make all captions yellow and at the top');
assert.equal(formatResult.intent.operation, 'format_caption_track', 'caption color/position request is routed as a whole-track format');
assert.deepEqual(formatResult.intent.constraints, { color: '#FFE500', position: 'top' });
assert.deepEqual(formatResult.commands, ['applyCaptionTrackFormat']);
const formatted = await new MediaExecutionEngine().executeCommand(formatResult.commandDetails[0], {});
assert.equal(formatted.success, true);
assert.equal(useTimelineStore.getState().past.length, historyBeforeFormat + 1, 'whole-track color and position use one undo step');
const captionClips = useTimelineStore.getState().tracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
    .filter(({ track, clip }) => /^(?:short-)?caption[-_:]/i.test(String(clip.clipId || clip.id)) || (track.name === 'Captions' && clip.words?.length));
assert.equal(captionClips.length, 92, 'all caption lines are found');
assert.ok(captionClips.every(({ clip }) => clip.color?.toUpperCase() === '#FFE500' && clip.y === 12), 'all captions receive color and top position');
const authoredTitle = useTimelineStore.getState().tracks.flatMap(t => t.clips || []).find(c => c.content === 'Authored title');
assert.ok(!authoredTitle || authoredTitle.color !== '#FFE500', 'authored title text is not included in caption styling');
const clearResult = await new MediaExecutionEngine().executeCommand({ engine: 'store', action: 'clear_captions', args: {} }, {});
assert.equal(clearResult.success, true, 'caption removal executes');
assert.equal(useTimelineStore.getState().tracks.flatMap(t => t.clips || []).filter(c => String(c.clipId || c.id).startsWith('caption-')).length, 0,
    'all caption clips are removed, not just the selected one');
assert.ok(useTimelineStore.getState().tracks.flatMap(t => t.clips || []).some(c => c.content === 'Authored title'),
    'remove captions leaves authored title text in place');
log('✓ French range cuts and remove-all-subtitles requests route to explicit timeline operations');

log('\nALL COMMAND-PIPELINE CHECKS PASSED');
process.exit(0);
