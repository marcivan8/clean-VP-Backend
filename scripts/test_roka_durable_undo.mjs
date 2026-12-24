import assert from 'node:assert/strict';
import fs from 'node:fs';
import { clearRokaUndoCheckpoint, loadRokaUndoCheckpoint, saveRokaUndoCheckpoint } from '../client/src/agent/rokaUndoCheckpoint.js';

const values = new Map();
const storage = {
    setItem: (key, value) => values.set(key, String(value)),
    getItem: key => values.get(key) ?? null,
    removeItem: key => values.delete(key),
};
const baseline = {
    _timelineState: { entities: { placements: { before: { id: 'before', startTime: 0 } } } },
    currentTime: 3,
    activeClipId: 'before',
    selectedClipIds: ['before'],
    aspectRatio: '9:16',
    scenes: {},
    _extraState: { captions: [{ id: 'caption-before', text: 'Before' }], duration: 12 },
};

assert.equal(saveRokaUndoCheckpoint('project-a', baseline, storage), true);
assert.equal(loadRokaUndoCheckpoint('project-a', storage)._timelineState.entities.placements.before.id, 'before',
    'a reload can restore the full pre-edit timeline snapshot');
assert.equal(loadRokaUndoCheckpoint('project-b', storage), null,
    'a checkpoint is never loaded into a different project');
assert.equal(loadRokaUndoCheckpoint('project-a', storage)._rokaDurableCheckpoint, true,
    'the checkpoint is marked for removal when consumed by normal Undo');

const blockedStorage = { setItem() { throw new Error('quota'); }, getItem: () => null, removeItem() {} };
assert.equal(saveRokaUndoCheckpoint('project-a', baseline, blockedStorage), false,
    'ROKA detects persistence failure and can refuse to start an unsafe edit');
clearRokaUndoCheckpoint('project-a', storage);
assert.equal(loadRokaUndoCheckpoint('project-a', storage), null, 'Undo consumption removes the durable checkpoint');

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const engineRun = engine.slice(engine.indexOf('async runJob(job)'), engine.indexOf('async executeCommands(job)'));
assert.match(engineRun, /saveRokaUndoCheckpoint\(checkpointProjectId, durableCheckpoint\)/,
    'every ROKA job persists a pre-run snapshot');
assert.ok(engineRun.indexOf('saveRokaUndoCheckpoint') < engineRun.indexOf('beginHistoryGroup?.({ durableCheckpointProjectId'),
    'the durable snapshot is committed before the first edit can run');
assert.match(engineRun, /Could not save an undo checkpoint, so ROKA did not start/,
    'ROKA reports that it refused an edit when recovery could not be persisted');

const store = fs.readFileSync(new URL('../client/src/store/useTimelineStore.js', import.meta.url), 'utf8');
assert.match(store, /past: _preRestoredRokaCheckpoint \? \[_preRestoredRokaCheckpoint\] : \[\]/,
    'local projects restore the checkpoint into normal Undo during synchronous hydration');
assert.match(store, /if \(previous\?\._rokaDurableCheckpoint\)[\s\S]*?clearRokaUndoCheckpoint/,
    'normal Undo consumes the durable checkpoint');
assert.match(store, /beginHistoryGroup: \(options = \{\}\)[\s\S]*?durableCheckpointProjectId/,
    'the same checkpoint is marked in the session history stack');
const editorPage = fs.readFileSync(new URL('../client/src/pages/EditorPage.jsx', import.meta.url), 'utf8');
assert.match(editorPage, /loadRokaUndoCheckpoint\(project\.id\)/,
    'cloud projects reattach a project-matched checkpoint after hydration');

console.log('ROKA durable undo checkpoint tests passed');
