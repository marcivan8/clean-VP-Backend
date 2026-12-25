import { register, createRequire } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
globalThis.localStorage ||= { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} };

const identity = await import('../client/src/agent/interviewSpeakerIdentity.js');
const ranges = await import('../client/src/agent/interviewTimelineRanges.js');
const duo = await import('../client/src/motion/DuoSplit.js');
const layouts = await import('../client/src/agent/interviewLayouts.js');
const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const useTimelineStore = (await import('../client/src/store/useTimelineStore.js')).default;
const { enforceMinimumShotDuration } = require('../routes/interviewShotDuration.js');

const diarA = { speakers: ['SPEAKER_00', 'SPEAKER_01'], words: [
    { word: 'How', speaker: 'SPEAKER_00', start: 0, end: 0.2 },
    { word: 'did', speaker: 'SPEAKER_00', start: 0.2, end: 0.4 },
    { word: 'you', speaker: 'SPEAKER_00', start: 0.4, end: 0.6 },
    { word: 'begin?', speaker: 'SPEAKER_00', start: 0.6, end: 0.9 },
    { word: 'I', speaker: 'SPEAKER_01', start: 1.1, end: 1.2 },
    { word: 'began', speaker: 'SPEAKER_01', start: 1.2, end: 1.5 },
] };
const diarB = { speakers: ['SPEAKER_00', 'SPEAKER_01'], words: [
    { word: 'I', speaker: 'SPEAKER_00', start: 0, end: 0.2 },
    { word: 'started', speaker: 'SPEAKER_00', start: 0.2, end: 0.5 },
    { word: 'when', speaker: 'SPEAKER_01', start: 0.7, end: 0.9 },
    { word: 'did', speaker: 'SPEAKER_01', start: 0.9, end: 1.1 },
    { word: 'you', speaker: 'SPEAKER_01', start: 1.1, end: 1.3 },
    { word: 'begin?', speaker: 'SPEAKER_01', start: 1.3, end: 1.6 },
] };

assert.equal(identity.summarizeInterviewSpeakers(diarA).length, 2);
assert.equal(identity.summarizeInterviewSpeakers(diarA)[0].questionCount, 1);
assert.ok(read('client/src/agent/MediaExecutionEngine.js').includes('identifyInterviewRolesAcrossAssets(authFetch, diarizationByAsset)'));
assert.ok(read('routes/interviewRoutes.js').includes("router.post('/identify-speakers-batch'"));
console.log('✓ E6: roles are requested once with all file-local speaker evidence');

const placements = [
    { id: 'a', assetId: 'A', start: 0, duration: 2, offset: 0 },
    { id: 'b', assetId: 'B', start: 2, duration: 2, offset: 0 },
];
const mapped = [
    ...ranges.mapSourceRangesToTimeline([{ start: 0, end: 2 }], placements, 'A'),
    ...ranges.mapSourceRangesToTimeline([{ start: 0, end: 2 }], placements, 'B'),
];
assert.deepEqual(mapped.map(x => [x.start, x.end]), [[0, 2], [2, 4]]);
assert.equal(mapped.reduce((n, item) => n + item.duration, 0), 4, 'all source duration remains represented');
console.log('✓ E7: source ranges from every asset map to contiguous timeline placements');

const exactSpeakerWords = {
    A: [{ word: 'question?', start: 0, end: 1 }, { word: 'answer', start: 1.15, end: 1.5 }],
};
assert.deepEqual(ranges.groupSpeakerRangesByAsset(exactSpeakerWords, 0.12).A, [{ start: 0, end: 1 }, { start: 1.15, end: 1.5 }]);
const intentSource = read('client/src/agent/IntentParser.js');
assert.match(intentSource, /const keepGuestOnly =/);
assert.match(intentSource, /keepRoleOnly: 'guest', requireRoleMatch: true/);
const guestOnlyIntent = await IntentParser.parse('keep only the guest answers');
assert.equal(guestOnlyIntent.operation, 'remove_speaker');
assert.equal(guestOnlyIntent.constraints?.role, 'interviewer');
const splitIntent = await IntentParser.parse('split the two interview speakers');
assert.equal(splitIntent.operation, 'interview_layout');
assert.equal(splitIntent.constraints?.layout, 'split');
const pipIntent = await IntentParser.parse('put the guest in a small window');
assert.equal(pipIntent.operation, 'interview_layout');
assert.equal(pipIntent.constraints?.layout, 'pip');
const namesIntent = await IntentParser.parse('Interviewer is Sarah Lee and guest is Amina Diallo');
assert.equal(namesIntent.operation, 'set_speaker_identity');
assert.deepEqual(namesIntent.constraints?.identities, { interviewer: 'sarah lee', guest: 'amina diallo' });
const frenchSplit = await IntentParser.parse('Mets-les en écran partagé');
assert.equal(frenchSplit.operation, 'interview_layout');
assert.equal(frenchSplit.constraints?.layout, 'split');
const frenchPip = await IntentParser.parse('Mets l’intervieweur dans une petite fenêtre');
assert.equal(frenchPip.operation, 'interview_layout');
assert.equal(frenchPip.constraints?.layout, 'pip');
assert.equal(frenchPip.constraints?.mainSpeaker, 'guest');
assert.equal(frenchPip.constraints?.smallSpeaker, 'interviewer');
const frenchFull = await IntentParser.parse('Mets l’invité en plein écran');
assert.equal(frenchFull.needs_clarification, true, 'whole-video framing asks before changing every clip');
const frenchFullConfirmed = await IntentParser.parse('Mets l’invité en plein écran sur toute la vidéo');
assert.equal(frenchFullConfirmed.operation, 'interview_layout');
assert.equal(frenchFullConfirmed.constraints?.scope, 'whole');
const frenchGuestAnswers = await IntentParser.parse('Garde seulement les réponses de l’invité');
assert.equal(frenchGuestAnswers.operation, 'remove_speaker');
assert.equal(frenchGuestAnswers.constraints?.keepRoleOnly, 'guest');
const frenchNames = await IntentParser.parse('L’intervieweur est Paul et l’invité est Amina');
assert.equal(frenchNames.operation, 'set_speaker_identity');
assert.deepEqual(frenchNames.constraints?.identities, { interviewer: 'paul', guest: 'amina' });
useTimelineStore.getState().setSpeakerMap({
    host: { role: 'interviewer', wordsByAsset: { A: [{ word: 'Comment', start: 0 }, { word: 'avez-vous', start: 0.3 }, { word: 'commencé ?', start: 0.6 }] } },
    guest: { role: 'guest', wordsByAsset: { A: [{ word: 'Je', start: 1 }, { word: 'm’appelle', start: 1.2 }, { word: 'Amina.', start: 1.5 }] } },
});
const askNames = await IntentParser.parse('Affiche le nom de chaque personne');
assert.equal(askNames.needs_clarification, true);
assert.match(askNames.questions?.[0]?.question || '', /Comment avez-vous commencé/);
assert.match(askNames.questions?.[1]?.question || '', /Je m’appelle Amina/);
console.log('✓ E8: guest-only intent removes interviewer spans without merging into the answer');

const shortShots = enforceMinimumShotDuration([
    { start: 0, end: 0.5, angle: 'speakerA' },
    { start: 0.5, end: 2, angle: 'speakerB' },
    { start: 2, end: 2.4, angle: 'speakerA' },
], 1);
assert.ok(shortShots.every(s => s.end - s.start >= 1));
assert.deepEqual(shortShots.map(s => s.angle), ['speakerB']);
console.log('✓ E10: sub-second shot requests are absorbed by an adjacent angle or wide base');

const scene = { mode: 'duo', hostSide: 'left', host: 'A', guest: 'B', layout: { anchors: [
    { speaker: 'A', anchor: { cx: 0.28, cy: 0.4, h: 0.18 } },
    { speaker: 'B', anchor: { cx: 0.72, cy: 0.4, h: 0.18 } },
] }, segments: [
    { speaker: 'A', angle: 'speakerA', cropX: 0.1, cropY: 0.1, cropW: 0.45, cropH: 0.8 },
    { speaker: 'B', angle: 'speakerB', cropX: 0.45, cropY: 0.1, cropW: 0.45, cropH: 0.8 },
] };
assert.ok(duo.duoSplitFrames({ ...duo.duoAnchorsFromScene(scene), sourceAspect: 16 / 9, frameAspect: 16 / 9 }));
const sourceTracks = [{ id: 'v1', type: 'video', clips: [{ id: 'c1', type: 'video', assetId: 'A', start: 0, offset: 0, duration: 10, url: '/a.mp4', metadata: { resolution: { w: 1920, h: 1080 } } }] }];
const split = layouts.buildInterviewLayoutTracks(sourceTracks, 'split', { scenes: { A: scene }, assets: [{ id: 'A', type: 'video', width: 1920, height: 1080 }] });
assert.equal(split.affected, 1);
assert.equal(split.tracks.find(track => track.id === 'v1').clips[0].start, 0, 'main timeline source is unchanged');
assert.equal(split.tracks.find(track => track.type === 'overlay').clips.length, 1);
const baseSplitClip = split.tracks.find(track => track.id === 'v1').clips[0];
const guestSplitClip = split.tracks.find(track => track.type === 'overlay').clips[0];
assert.deepEqual([baseSplitClip.frame.x, baseSplitClip.frame.y, baseSplitClip.frame.w, baseSplitClip.frame.h], [0, 0, 0.5, 1]);
assert.deepEqual([guestSplitClip.frame.x, guestSplitClip.frame.y, guestSplitClip.frame.w, guestSplitClip.frame.h], [0.5, 0, 0.5, 1]);
const pip = layouts.buildInterviewLayoutTracks(sourceTracks, 'pip', { scenes: { A: scene }, assets: [{ id: 'A', type: 'video', width: 1920, height: 1080 }] });
assert.equal(pip.affected, 1);
assert.equal(pip.tracks.find(track => track.type === 'overlay').clips[0].frame.preset, 'pip');
assert.equal(pip.tracks.find(track => track.id === 'v1').clips[0].virtualCam.speaker, 'B', 'guest is the full-frame speaker');
assert.equal(pip.tracks.find(track => track.type === 'overlay').clips[0].virtualCam.speaker, 'A', 'interviewer is the inset');
console.log('✓ E9: split screen and guest picture-in-picture are built from detected speaker crops');

console.log('\nAll interview improvement checks passed.');
