import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateFillerCutProposal } from '../client/src/agent/fillerCutGuard.js';
import { validateSpeechCutSafety } from '../client/src/agent/speechCutGuard.js';

const normal = validateFillerCutProposal({
    totalDuration: 42.8,
    removedSegments: [{ start: 12.1, end: 12.55 }, { start: 30, end: 30.4 }],
    activeSegments: [{ start: 0, end: 12.1 }, { start: 12.55, end: 30 }, { start: 30.4, end: 42.8 }],
});
assert.equal(normal.valid, true, 'a cut matching detected filler spans is allowed');
assert.ok(Math.abs(normal.proposedRemovedSec - normal.detectedRemovedSec) < 1e-8);

const overcut = validateFillerCutProposal({
    totalDuration: 42.8,
    removedSegments: [{ start: 12.1, end: 12.6 }],
    activeSegments: [{ start: 0, end: 12.1 }, { start: 27.1, end: 42.8 }],
});
assert.equal(overcut.valid, false, 'a proposal that removes far more than detected fillers is rejected');
assert.match(overcut.reason, /timeline was left unchanged/i);
assert.ok(overcut.proposedRemovedSec >= 15);

assert.equal(validateFillerCutProposal({ totalDuration: 20, removedSegments: [], activeSegments: [{ start: 0, end: 19 }] }).valid, false,
    'missing detected filler ranges fail closed');
assert.equal(validateFillerCutProposal({ totalDuration: 20, removedSegments: [{ start: 4, end: 4.3 }], activeSegments: [] }).valid, false,
    'an empty retained range proposal fails closed');
assert.equal(validateFillerCutProposal({ totalDuration: 0, removedSegments: [{ start: 4, end: 4.3 }], activeSegments: [{ start: 0, end: 19 }] }).valid, false,
    'missing source duration fails closed');

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const fillerBlock = engine.slice(engine.indexOf("if (command.action === 'fillerDetect'"), engine.indexOf('// ── 5. Audio denoise'));
assert.match(fillerBlock, /validateFillerCutProposal\(/, 'the runtime validates backend filler proposals');
assert.ok(fillerBlock.indexOf('validateFillerCutProposal(') < fillerBlock.indexOf('_applySegmentsToTimeline('), 'the guard runs before timeline mutation');
assert.doesNotMatch(fillerBlock, /_refineCutsWithIntelligence|_refineCutPointFrames/, 'filler word cuts bypass silence-only refinement');

const joinWords = [
    { word: 'We', start: 0, end: 0.2 }, { word: 'really', start: 0.21, end: 0.5 },
    { word: 'need', start: 0.51, end: 0.8 }, { word: 'this.', start: 0.81, end: 1.1 },
];
const safeExactJoin = validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 0.21 }, { start: 0.5, end: 1.1 }],
    plannedRemovedSegments: [{ start: 0.21, end: 0.5 }], words: joinWords, toleranceSec: 0,
});
assert.equal(safeExactJoin.valid, true, 'an exact filler span can be removed without extending into adjacent words');
const clippedJoin = validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 0.21 }, { start: 0.55, end: 1.1 }],
    plannedRemovedSegments: [{ start: 0.21, end: 0.5 }], words: joinWords, toleranceSec: 0,
});
assert.equal(clippedJoin.valid, false, 'a join that clips an unplanned spoken word is rejected');
assert.match(clippedJoin.reason, /not named for removal/);
assert.match(fs.readFileSync(new URL('../jobs/audioProcessor.js', import.meta.url), 'utf8'), /applyPaddingToSegments\(activeSegments, 0, totalDuration\)/,
    'filler cuts do not pad across neighboring speech');
assert.match(fillerBlock, /toleranceSec: 0/, 'timeline application rejects even small cuts through transcript words');
const compiler = fs.readFileSync(new URL('../client/src/agent/CommandCompiler.js', import.meta.url), 'utf8');
assert.match(compiler, /requested_fillers: Array\.isArray\(step\.requested_fillers\)/, 'requested filler terms reach the API request');
assert.match(compiler, /asset_ids: Array\.isArray\(step\.asset_ids\)/, 'one source analysis can target every duplicate import');
const route = fs.readFileSync(new URL('../routes/audioRoutes.js', import.meta.url), 'utf8');
assert.match(route, /requestedFillers: Array\.isArray\(requested_fillers\)/, 'the audio job receives requested filler terms');

console.log('Filler cut safety checks passed: grounded cuts apply and overcuts are rejected before timeline mutation.');
