import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { isNewTaskWhileClarifying } from '../client/src/agent/clarificationRouting.js';
import { preserveTranscriptWords } from '../client/src/agent/speechPreservation.js';
import { mapSourceRangesToTimeline, mergeTimelineRanges, groupSpeakerRangesByAsset } from '../client/src/agent/interviewTimelineRanges.js';
import { mapTranscriptToTimeline } from '../client/src/timeline/transcriptMap.js';

const require = createRequire(import.meta.url);
const { createSourceFetchCache } = require('../services/sourceFetchCache.js');

assert.equal(isNewTaskWhileClarifying("Écris mon devoir d'histoire"), true);
assert.equal(isNewTaskWhileClarifying('Remove the silence'), true);
assert.equal(isNewTaskWhileClarifying('9:16'), false);
assert.equal(isNewTaskWhileClarifying('both speakers'), false);

const speech = preserveTranscriptWords(
    [{ start: 0, end: 2 }, { start: 2.8, end: 5 }],
    [{ word: 'hello', start: 0.2, end: 0.5 }, { word: 'important', start: 2.3, end: 2.7 }, { word: 'world', start: 3, end: 3.4 }],
    5,
);
assert.equal(speech.restoredWords, 1, 'a word clipped by pause/frame refinement is restored');
assert.deepEqual(speech.segments.map(s => [s.start, s.end]), [[0, 2], [2.3, 5]]);

const fourAssetTimeline = [
    { id: 'a', assetId: 'asset-a', start: 0, offset: 0, duration: 60, speed: 1 },
    { id: 'b', assetId: 'asset-b', start: 60, offset: 0, duration: 90, speed: 1 },
    { id: 'c', assetId: 'asset-c', start: 150, offset: 5, duration: 45, speed: 1 },
    { id: 'd', assetId: 'asset-d', start: 195, offset: 0, duration: 30, speed: 1 },
];
const sourceMapped = mapSourceRangesToTimeline([{ start: 10, end: 12 }], fourAssetTimeline, 'asset-c');
assert.deepEqual(sourceMapped.map(({ start, end, offset, assetId }) => ({ start, end, offset, assetId })), [
    { start: 155, end: 157, offset: 10, assetId: 'asset-c' },
], 'source-time speaker turns map only through placements of the matching asset');
assert.deepEqual(mergeTimelineRanges([
    { start: 10, end: 12 }, { start: 11.99, end: 14 }, { start: 30, end: 31 },
]), [{ start: 10, end: 14 }, { start: 30, end: 31 }], 'mapped speaker turns merge to stable ripple cuts');
const speakerRanges = groupSpeakerRangesByAsset({
    'asset-a': [{ start: 1, end: 1.4 }, { start: 1.7, end: 2 }, { start: 9, end: 9.5 }],
    'asset-b': [{ start: 1, end: 1.5 }],
});
assert.deepEqual(speakerRanges, {
    'asset-a': [{ start: 1, end: 2 }, { start: 9, end: 9.5 }],
    'asset-b': [{ start: 1, end: 1.5 }],
}, 'speaker turns merge inside each source clock, never across assets');
assert.deepEqual(
    Object.entries(speakerRanges).flatMap(([assetId, ranges]) => mapSourceRangesToTimeline(ranges, fourAssetTimeline, assetId).map(r => [assetId, r.start, r.end])),
    [['asset-a', 1, 2], ['asset-a', 9, 9.5], ['asset-b', 61, 61.5]],
    'removing a role maps that role’s turns through every matching source placement');

const mappedFourAssetWords = mapTranscriptToTimeline({
    tracks: [{ id: 'track-default-video', type: 'video', clips: fourAssetTimeline }],
    assets: fourAssetTimeline.map((clip, i) => ({ id: clip.assetId, type: 'video', name: `clip-${i}.mov` })),
    transcripts: Object.fromEntries(fourAssetTimeline.map((clip, i) => [`clip-${i}.mov`, [
        { word: `asset${i}`, start: i === 2 ? 6 : 1, end: i === 2 ? 7 : 2 },
    ]])),
});
assert.deepEqual(mappedFourAssetWords.map(word => word.word), ['asset0', 'asset1', 'asset2', 'asset3'],
    'short selection can rebuild a complete transcript from four per-asset source transcripts');

let downloadCount = 0;
const fetchSource = async (_clip, destination) => {
    downloadCount += 1;
    await new Promise(resolve => setTimeout(resolve, 5));
    return destination;
};
const fetchCached = createSourceFetchCache(fetchSource);
const clips = Array.from({ length: 29 }, (_, i) => ({ assetId: 'same-365mb-source', url: `/proxy/changing-token-${i}` }));
const cached = await Promise.all(clips.map((clip, i) => fetchCached(clip, `/tmp/clip-${i}.mp4`)));
assert.equal(downloadCount, 1, '29 timeline clips sharing an asset cause one concurrent source download');
assert.ok(cached.every(value => value === '/tmp/clip-0.mp4'));

for (const file of [
    '../client/src/vision/MatteBaker.js',
    '../client/src/design-studio/imageBackgroundRemoval.js',
]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /\/vendor\/mediapipe\//, `${file} uses same-origin MediaPipe assets`);
    assert.doesNotMatch(source, /cdn\.jsdelivr\.net\/npm\/@mediapipe/, `${file} does not depend on blocked CDN assets`);
}
assert.ok(fs.statSync(new URL('../client/public/vendor/mediapipe/models/selfie_multiclass_256x256.tflite', import.meta.url)).size > 10_000_000,
    'the segmentation model is bundled in the app public directory');

const mediaExecution = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const authSource = fs.readFileSync(new URL('../middleware/auth.js', import.meta.url), 'utf8');
assert.match(authSource, /User authenticated: \$\{user\.id\}/, 'auth logs identify the account by ID only');
assert.doesNotMatch(authSource, /User authenticated:.*user\.email/, 'auth logs never write the user email');
const runJobSource = mediaExecution.slice(mediaExecution.indexOf('async runJob(job)'), mediaExecution.indexOf('async executeCommands(job)'));
assert.match(runJobSource, /beginHistoryGroup/, 'every ROKA job starts a grouped undo boundary');
assert.match(runJobSource, /completedSteps, failedSteps, partial/, 'partial failures report applied and incomplete steps');
assert.match(runJobSource, /if \(hasCompletedStep\).*?endHistoryGroup/s, 'successful steps remain applied as one undoable edit after a later step fails');
const commandLoopSource = mediaExecution.slice(mediaExecution.indexOf('async executeCommands(job)'), mediaExecution.indexOf('    resolveSymbolicRefs(command) {'));
assert.match(commandLoopSource, /beginHistoryGroup/, 'each ROKA command gets a nested atomic group');
assert.match(commandLoopSource, /result\?\.success === false[\s\S]*?cancelHistoryGroup/, 'failed command writes are restored before the next step');
const splitStart = mediaExecution.indexOf("case 'split_speakers': {");
const splitEnd = mediaExecution.indexOf("case 'remove_speaker': {", splitStart);
assert.ok(splitStart >= 0 && splitEnd > splitStart, 'speaker split implementation is present');
const splitSource = mediaExecution.slice(splitStart, splitEnd);
assert.match(splitSource, /beginHistoryGroup/, 'speaker splitting is one undoable history operation');
assert.doesNotMatch(splitSource, /\.removeClip\(/, 'speaker splitting does not delete original source placements');
assert.match(splitSource, /for \(const \[assetIndex, asset\] of videoAssets\.entries\(\)\)/, 'speaker splitting analyzes every unique timeline source');
assert.match(mediaExecution, /wordsByAsset\?\.\[assetId\]/, 'cached speaker turns are filtered by their source asset');
assert.match(mediaExecution, /groupSpeakerRangesByAsset\(wordsByAsset(?:, [0-9.]+)?\)/, 'remove-speaker ranges stay separated by source clock');
assert.match(mediaExecution, /authoritative timeline transcript map failed/, 'short selection remaps all known source transcripts');
assert.match(mediaExecution, /speaker-role analysis (?:failed for|unavailable)/, 'multicam analyzes speaker identity per source asset');
assert.match(mediaExecution, /requestedAssetId \|\| filenameAsset\?\.id \|\| null/, 'audio processing targets an identified source asset and never guesses the first clip');

console.log('Report regression checks passed: task routing, speech guard, local segmentation assets and one-download export cache.');
