import assert from 'node:assert/strict';
import { shouldReviewCutChanges } from '../client/src/agent/editReviewPolicy.js';

const exactCuts = [
    { action: 'cut_segment', args: { start: 10, end: 20 } },
    { operation: 'cut_source_range', args: { start: 10, end: 20 } },
    { action: 'cutSegment', args: { start: 10, end: 20 } },
];
for (const command of exactCuts) {
    assert.equal(shouldReviewCutChanges([command]), false, `${command.action || command.operation} should not wait for visual AI review`);
}

for (const action of ['silence_removal', 'remove_repeated_takes', 'smart_cleanup', 'create_video_from_assets']) {
    assert.equal(shouldReviewCutChanges([{ action }]), true, `${action} retains cut quality review`);
}

assert.equal(shouldReviewCutChanges([]), false, 'empty command lists do not request review');
assert.equal(shouldReviewCutChanges(null), false, 'invalid command lists fail closed');

console.log('ROKA speed review policy passed: exact cuts skip visual AI review; automatic and cleanup cuts retain it.');
