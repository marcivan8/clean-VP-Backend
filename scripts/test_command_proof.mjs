import assert from 'node:assert/strict';
import { COMMANDS } from '../client/src/agent/CommandRegistry.js';
import { COMMAND_PROOF_POLICY, captureCommandProofState, verifyCommandProof } from '../client/src/agent/commandProof.js';

for (const command of COMMANDS) {
    assert.ok(COMMAND_PROOF_POLICY[command.id], `Missing proof policy for registry command: ${command.id}`);
}
for (const action of ['split_speakers', 'remove_speaker', 'semantic_cut', 'addSFX', 'auto_sfx']) {
    assert.ok(COMMAND_PROOF_POLICY[action], `Missing proof policy for engine action: ${action}`);
}
for (const action of ['addTransition', 'addTextOverlay', 'addTemplateClip', 'addMotionComponent', 'setAspectRatio']) {
    assert.ok(COMMAND_PROOF_POLICY[action], `Missing proof policy for executable store action: ${action}`);
}

const state = tracks => ({ tracks, aspectRatio: '16:9', assets: [] });
const video = (patch = {}) => ({
    tracks: [{ id: 'v1', type: 'video', clips: [{ id: 'clip-1', assetId: 'asset-1', start: 0, duration: 30, ...patch }] }],
});

// Layout/camera proof is specific: changing the grade cannot claim framing.
const camBefore = captureCommandProofState(video());
const gradedOnly = captureCommandProofState(video({ colorGrade: { exposure: 0.4 } }));
assert.equal(verifyCommandProof('layout_split_screen', camBefore, gradedOnly, { success: true }).ok, false);
const zoomOnly = captureCommandProofState(video({ transform: { scale: 1.2 } }));
assert.equal(verifyCommandProof('layout_split_screen', camBefore, zoomOnly, { success: true }).ok, false);
const framed = captureCommandProofState(video({ transform: { x: 25, y: 0, scale: 1.2 } }));
assert.equal(verifyCommandProof('layout_split_screen', camBefore, framed, { success: true }).ok, true);

// Caption style/content changes pass; success with no changed caption fails.
const captions = text => ({ tracks: [{ id: 't1', type: 'text', clips: [{ id: 'cap-1', start: 1, duration: 2, content: 'hello', style: { color: text } }] }] });
const capBefore = captureCommandProofState(captions('white'));
assert.equal(verifyCommandProof('auto_captions', capBefore, capBefore, { success: true }).ok, false);
const capAfter = captureCommandProofState(captions('yellow'));
const capProof = verifyCommandProof('auto_captions', capBefore, capAfter, { success: true });
assert.equal(capProof.ok, true);
assert.match(capProof.summary, /1 caption changed/);
assert.match(verifyCommandProof('auto_captions', capBefore, capAfter, { success: true }, 'fr').summary, /1 légende/);

// Store action names are what the executor passes to proof. A successful text
// overlay must survive, while a claimed success with no new text fails closed.
const emptyTimeline = captureCommandProofState({ tracks: [] });
const textOverlayState = captureCommandProofState({ tracks: [{ id: 'text-track', type: 'text', clips: [
    { id: 'text-new', type: 'text', start: 2, duration: 4, content: 'A clear title', position: 'top' },
] }] });
assert.equal(verifyCommandProof('addTextOverlay', emptyTimeline, textOverlayState, { success: true }).ok, true);
assert.equal(verifyCommandProof('addTextOverlay', emptyTimeline, emptyTimeline, { success: true }).ok, false);

// Interview cards and motion templates are stored as template clips on the
// overlay track. Verify the actual representation, including a failed/no-op.
const lowerThirdState = captureCommandProofState({ tracks: [{ id: 'overlay-track', type: 'overlay', clips: [
    { id: 'lower-third-1', type: 'template', start: 1, duration: 4,
        template: { kind: 'lower-third-minimal', params: { name: 'Guest', role: 'Artist' } } },
] }] });
assert.equal(verifyCommandProof('speaker_intro_cards', emptyTimeline, lowerThirdState, { success: true, details: { placed: 1 } }).ok, true);
assert.equal(verifyCommandProof('addTemplateClip', emptyTimeline, lowerThirdState, { success: true }).ok, true);
assert.equal(verifyCommandProof('addTemplateClip', emptyTimeline, emptyTimeline, { success: true }).ok, false);
const designedSceneState = captureCommandProofState({ tracks: [], scenes: {
    'scene-title-1': { id: 'scene-title-1', name: 'Opening title', layers: [{ id: 'headline', type: 'text', text: 'The Interview' }] },
} });
assert.equal(verifyCommandProof('addMotionComponent', emptyTimeline, designedSceneState, { success: true }).ok, true);
assert.equal(verifyCommandProof('addMotionComponent', emptyTimeline, emptyTimeline, { success: true }).ok, false);

// Eight real transition fields on video clips prove the eight cut edits; an
// unchanged timeline remains a failure and is not rescued by result text.
const transitionState = count => captureCommandProofState({ tracks: [{ id: 'v1', type: 'video', clips: Array.from({ length: 9 }, (_, i) => ({
    id: `clip-${i}`, assetId: 'asset-1', start: i * 10, duration: 10,
    ...(i < count ? { transition: { type: 'dip', duration: 0.5 } } : {}),
})) }] });
const noTransitions = transitionState(0);
const eightTransitions = transitionState(8);
const transitionsProof = verifyCommandProof('addTransition', noTransitions, eightTransitions, { success: true });
assert.equal(transitionsProof.ok, true);
assert.match(transitionsProof.summary, /8 transitions on 8 cuts/);
assert.equal(verifyCommandProof('addTransition', noTransitions, noTransitions, { success: true, count: 8 }).ok, false);

// Sound proof requires a newly present SFX clip, not a regular audio change.
const audioOnly = captureCommandProofState({ tracks: [{ id: 'a1', type: 'audio', clips: [{ id: 'music', start: 0, duration: 30, volume: 0.5 }] }] });
assert.equal(verifyCommandProof('addSFX', audioOnly, audioOnly, { success: true }).ok, false);
const sfxAdded = captureCommandProofState({ tracks: [{ id: 'a1', type: 'audio', clips: [
    { id: 'music', start: 0, duration: 30, volume: 0.5 },
    { id: 'sfx-new', start: 4, duration: 1, isSFX: true, assetId: 'whoosh-1' },
] }] });
const sfxProof = verifyCommandProof('addSFX', audioOnly, sfxAdded, { success: true });
assert.equal(sfxProof.ok, true);
assert.match(sfxProof.summary, /1 sound effect added/);

// Every no-op fails closed; measured timeline duration is reported from state.
const noOp = verifyCommandProof('remove_clip', camBefore, camBefore, { success: true, message: 'Removed.' });
assert.equal(noOp.ok, false);
const shorter = captureCommandProofState({ tracks: [{ id: 'v1', type: 'video', clips: [
    { id: 'clip-1', assetId: 'asset-1', start: 0, duration: 24 },
] }] });
const cutProof = verifyCommandProof('silence_removal', camBefore, shorter, { success: true });
assert.equal(cutProof.ok, true);
assert.match(cutProof.summary, /0:30 → 0:24/);

// A format step is valid when the requested format was already active, but a
// mismatched request with no timeline change must still fail.
const portrait = captureCommandProofState({ tracks: [], aspectRatio: '9:16' });
const landscape = captureCommandProofState({ tracks: [], aspectRatio: '16:9' });
const aspectAlreadySet = verifyCommandProof('setAspectRatio', portrait, portrait, { success: true }, 'en', { requestedRatio: '9:16' });
assert.equal(aspectAlreadySet.ok, true);
assert.match(aspectAlreadySet.summary, /already set to 9:16/);
assert.equal(verifyCommandProof('setAspectRatio', landscape, landscape, { success: true }, 'en', { requestedRatio: '9:16' }).ok, false);
assert.equal(verifyCommandProof('setAspectRatio', landscape, portrait, { success: true }, 'en', { requestedRatio: '9:16' }).ok, true);

// Result-only commands also need an explicit returned artifact/operation.
assert.equal(verifyCommandProof('open_design_studio', {}, {}, { success: true, message: 'Opening.' }).ok, false);
assert.equal(verifyCommandProof('open_design_studio', {}, {}, { success: true, navigationRequested: true }).ok, true);

console.log(`command proof checks passed (${COMMANDS.length} registry commands + engine aliases)`);
