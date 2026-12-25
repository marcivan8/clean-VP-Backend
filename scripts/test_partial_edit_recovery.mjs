import assert from 'node:assert/strict';
import fs from 'node:fs';
import { clearResumableJob, getResumableJob, remainingCommandsFrom, saveResumableJob } from '../client/src/agent/longFormJobMemory.js';
import { projectOutcomeCompletion } from '../client/src/agent/runs/projectOutcomeVerification.js';

const commands = [{ action: 'captions' }, { action: 'cleanup' }, { action: 'grade' }];
assert.deepEqual(remainingCommandsFrom(commands, [
    { success: true }, { success: false },
]), [commands[1], commands[2]], 'Resume skips finished commands and keeps failed/unreached ones in order');

const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: (key, value) => storage.set(key, String(value)),
    getItem: key => storage.get(key) ?? null,
    removeItem: key => storage.delete(key),
} });
saveResumableJob({ projectId: 'auto-project', runId: 'auto-1', remainingCommands: [commands[1]], totalSteps: 3 });
saveResumableJob({ projectId: 'auto-project', runId: 'auto-1', remainingCommands: [commands[2]], totalSteps: 2 });
assert.deepEqual(getResumableJob('auto-project').remainingCommands, [commands[1], commands[2]],
    'one Auto Resume record retains every failed playbook step in run order');
saveResumableJob({ projectId: 'auto-project', runId: 'auto-2', remainingCommands: [commands[0]], totalSteps: 1 });
assert.deepEqual(getResumableJob('auto-project').remainingCommands, [commands[0]],
    'a newer Auto run replaces stale recovery commands');
clearResumableJob('auto-project');

const partial = projectOutcomeCompletion({ success: false, partialResult: true,
    remainingSteps: 2, message: 'Two steps completed; one failed.' });
assert.equal(partial.status, 'blocked', 'partial edits remain reviewable');
assert.equal(partial.retrySafe, false, 'a partial edit cannot be blindly replayed');
assert.equal(partial.result.partialResult, true, 'the persisted task identifies that timeline changes remain');
assert.equal(partial.result.remainingSteps, 2, 'the persisted result records the verified unfinished-step count');

const engine = fs.readFileSync(new URL('../client/src/agent/executeVerifiedEdit.js', import.meta.url), 'utf8');
assert.match(engine, /remainingCommandsFrom\(commands, results\)/, 'all edit surfaces derive the exact uncompleted commands');
assert.match(engine, /saveResumableJob\(/, 'all shared edit failures persist unfinished commands for Resume');
assert.match(engine, /partialResult: execution\?\.partial === true \|\| Number\(execution\?\.completedSteps\) > 0/,
    'execution failures tell callers when successful edits remain applied');

const auto = fs.readFileSync(new URL('../client/src/agent/StyleAutopilot.js', import.meta.url), 'utf8');
assert.match(auto, /saveRokaUndoCheckpoint\(checkpointProjectId, autoCheckpoint\)/,
    'Auto checkpoints the timeline before its first playbook step');
assert.match(auto, /beginHistoryGroup\(\{ durableCheckpointProjectId: checkpointProjectId \}\)/,
    'the complete Auto run is one durable restore boundary');
assert.match(auto, /if \(!autoUndoCommitted\) clearRokaUndoCheckpoint\(checkpointProjectId\)/,
    'a no-op/failed-before-change Auto run does not leave a stale restore action');

const media = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
assert.match(media, /hasDurableParentCheckpoint/, 'nested Auto steps preserve the full-run checkpoint');
assert.match(media, /hasDurableParentCheckpoint\s*\|\|\s*await saveRokaUndoCheckpoint/,
    'nested steps cannot replace the persisted Auto baseline with an intermediate state');

const card = fs.readFileSync(new URL('../client/src/components/Assistant/AgentRunPresence.jsx', import.meta.url), 'utf8');
for (const action of ['keep', 'resume', 'restore']) {
    assert.match(card, new RegExp(`data-testid="roka-partial-${action}"`), `the partial result card offers ${action}`);
}
assert.match(card, /latest\?\._rokaDurableCheckpoint !== true[\s\S]*?state\.undo\(\)/,
    'Restore is available only when the matching ROKA checkpoint is the latest undo entry');
assert.match(card, /loadRokaUndoCheckpointAsync\(projectId\)/,
    'Restore is hidden after later manual edits invalidate the durable checkpoint');
assert.match(card, /clearResumableJob\(projectId\)/,
    'Keep and Restore discard stale Resume work');

console.log('ROKA partial edit recovery tests passed');
