import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validateSpeechCutSafety } from '../client/src/agent/speechCutGuard.js';

const speech = [
    { word: 'the', start: 0.2, end: 0.4 },
    { word: 'answer', start: 1.1, end: 1.5 },
];
assert.equal(validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 1 }, { start: 1.05, end: 2 }], words: speech,
}).valid, true, 'a retained timeline that covers every transcript word is allowed');

const unplanned = validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 1 }, { start: 1.6, end: 2 }],
    words: speech,
});
assert.equal(unplanned.valid, false, 'silence cleanup cannot remove a word that was not named for removal');
assert.equal(unplanned.unplannedWordCount, 1);
assert.match(unplanned.reason, /answer/);
assert.match(unplanned.reason, /timeline was left unchanged/i);
assert.equal(validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 1 }], words: [], requireWords: true,
}).valid, false, 'cleanup fails closed when it has no transcript evidence to protect');

const exactFiller = validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 1 }, { start: 1.4, end: 2 }],
    words: [
        { word: 'we', start: 0.5, end: 0.8 },
        { word: 'um', start: 1.1, end: 1.3 },
        { word: 'should', start: 1.45, end: 1.8 },
    ],
    plannedRemovedSegments: [{ start: 1.1, end: 1.3 }],
});
assert.equal(exactFiller.valid, true, 'only transcript words inside the named filler ranges may be omitted');

const fillerOvercut = validateSpeechCutSafety({
    activeSegments: [{ start: 0, end: 1 }, { start: 1.6, end: 2 }],
    words: [
        { word: 'um', start: 1.1, end: 1.3 },
        { word: 'important', start: 1.35, end: 1.55 },
    ],
    plannedRemovedSegments: [{ start: 1.1, end: 1.3 }],
});
assert.equal(fillerOvercut.valid, false, 'filler removal cannot also cut an adjacent unplanned word');
assert.match(fillerOvercut.reason, /important/);

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const fillerStart = engine.indexOf("if (command.action === 'fillerDetect' && result.activeSegments)");
const fillerEnd = engine.indexOf('// ── 5. Audio denoise', fillerStart);
const fillerBlock = engine.slice(fillerStart, fillerEnd);
assert.ok(fillerBlock.indexOf('validateSpeechCutSafety(') < fillerBlock.indexOf('_applySegmentsToTimeline('),
    'filler speech guard runs before the timeline mutation');
const silenceStart = engine.indexOf("if (command.action === 'silenceDetect')");
const silenceEnd = engine.indexOf('// ── 9.', silenceStart);
const silenceBlock = engine.slice(silenceStart, silenceEnd);
assert.ok(silenceBlock.indexOf('validateSpeechCutSafety(') < silenceBlock.indexOf('_applySegmentsToTimeline('),
    'silence speech guard runs before the timeline mutation');
const retakeStart = engine.indexOf("if (command.action === 'detectRepeatedTakes')");
const retakeEnd = engine.indexOf('// ── 7.', retakeStart);
const retakeBlock = engine.slice(retakeStart, retakeEnd);
assert.ok(retakeBlock.indexOf('validateSpeechCutSafety(') < retakeBlock.indexOf('_applySegmentsToTimeline('),
    'retake speech guard runs before the timeline mutation');
assert.match(engine, /success: appliedAssets\.length > 0 \|\| \(analyzedAssets > 0 && failures\.length === 0\)/,
    'a retake safety rejection is reported as a failure, not a successful no-op');

console.log('Speech cut guard tests passed: unplanned spoken words reject silence and filler cuts before timeline mutation.');
