import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backupCheckpointWithRetry, clearRokaUndoCheckpoint, loadRokaUndoCheckpoint, loadRokaUndoCheckpointAsync, saveRokaUndoCheckpoint } from '../client/src/agent/rokaUndoCheckpoint.js';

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

assert.equal(await saveRokaUndoCheckpoint('project-a', baseline, storage, null, async () => ({ ok: true })), true);
assert.equal(loadRokaUndoCheckpoint('project-a', storage)._timelineState.entities.placements.before.id, 'before',
    'a reload can restore the full pre-edit timeline snapshot');
assert.equal(loadRokaUndoCheckpoint('project-b', storage), null,
    'a checkpoint is never loaded into a different project');
assert.equal(loadRokaUndoCheckpoint('project-a', storage)._rokaDurableCheckpoint, true,
    'the checkpoint is marked for removal when consumed by normal Undo');

const blockedStorage = { setItem() { throw new Error('quota'); }, getItem: () => null, removeItem() {} };
assert.equal(await saveRokaUndoCheckpoint('project-a', baseline, blockedStorage, null), false,
    'ROKA refuses to start only when both local recovery paths are unavailable');
clearRokaUndoCheckpoint('project-a', storage);
assert.equal(loadRokaUndoCheckpoint('project-a', storage), null, 'Undo consumption removes the durable checkpoint');

const fakeDatabases = new Map();
const fakeIndexedDB = {
    open(name) {
        const request = {};
        queueMicrotask(() => {
            let db = fakeDatabases.get(name);
            if (!db) {
                const records = new Map();
                db = {
                    objectStoreNames: { contains: store => store === 'checkpoints' && db.created },
                    createObjectStore() { db.created = true; return {}; },
                    transaction() {
                        const tx = { objectStore() { return {
                            put(value) { records.set(value.projectId, structuredClone(value)); queueMicrotask(() => tx.oncomplete?.()); },
                            get(key) { const result = { result: records.get(key) || null }; queueMicrotask(() => result.onsuccess?.()); return result; },
                            delete(key) { records.delete(key); queueMicrotask(() => tx.oncomplete?.()); },
                        }; } };
                        return tx;
                    }, close() {}, created: true,
                };
                fakeDatabases.set(name, db);
            }
            request.result = db;
            request.onsuccess?.();
        });
        return request;
    },
};
const quotaStorage = { setItem() { throw new Error('quota'); }, getItem: () => null, removeItem() {} };
for (let i = 0; i < 30; i++) {
    assert.equal(await saveRokaUndoCheckpoint('interview-36m', { ...baseline, currentTime: i }, quotaStorage, fakeIndexedDB, async () => ({ ok: true })), true,
        `edit ${i + 1} starts with an IndexedDB recovery copy even when localStorage is full`);
}
assert.equal((await loadRokaUndoCheckpointAsync('interview-36m', quotaStorage, fakeIndexedDB)).currentTime, 29,
    'the latest browser-first checkpoint is available after a reload');
let backupAttempts = 0;
assert.equal(await backupCheckpointWithRetry('interview-36m', { version: 1 }, async () => {
    backupAttempts++;
    return backupAttempts === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 };
}), true);
assert.equal(backupAttempts, 2, 'server checkpoint backup retries once after a transient failure');

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const engineRun = engine.slice(engine.indexOf('async runJob(job)'), engine.indexOf('async executeCommands(job)'));
assert.match(engineRun, /saveRokaUndoCheckpoint\(checkpointProjectId, durableCheckpoint\)/,
    'every ROKA job persists a pre-run snapshot');
assert.match(engineRun, /await saveRokaUndoCheckpoint/,
    'the edit waits only for the local recovery copy before starting');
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
assert.match(editorPage, /await loadRokaUndoCheckpointAsync\(project\.id\)/,
    'cloud projects reattach the IndexedDB/server recovery checkpoint after hydration');
const checkpointSource = fs.readFileSync(new URL('../client/src/agent/rokaUndoCheckpoint.js', import.meta.url), 'utf8');
assert.match(checkpointSource, /attempt < 2/,
    'the non-blocking server backup retries once after a transient failure');
const routes = fs.readFileSync(new URL('../routes/projectRoutes.js', import.meta.url), 'utf8');
assert.match(routes, /router\.put\('\/:id\/roka-checkpoint'/,
    'the server backup endpoint is wired');

console.log('ROKA durable undo checkpoint tests passed');
