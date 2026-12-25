import assert from 'node:assert/strict';
import { COMMANDS } from '../client/src/agent/CommandRegistry.js';
import { COMMAND_PROOF_POLICY, captureCommandProofState, verifyCommandProof } from '../client/src/agent/commandProof.js';

for (const command of COMMANDS) {
    assert.ok(COMMAND_PROOF_POLICY[command.id], `Missing proof policy for registry command: ${command.id}`);
}
for (const action of ['split_speakers', 'remove_speaker', 'semantic_cut', 'addSFX', 'auto_sfx']) {
    assert.ok(COMMAND_PROOF_POLICY[action], `Missing proof policy for engine action: ${action}`);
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

// Result-only commands also need an explicit returned artifact/operation.
assert.equal(verifyCommandProof('open_design_studio', {}, {}, { success: true, message: 'Opening.' }).ok, false);
assert.equal(verifyCommandProof('open_design_studio', {}, {}, { success: true, navigationRequested: true }).ok, true);

console.log(`command proof checks passed (${COMMANDS.length} registry commands + engine aliases)`);
