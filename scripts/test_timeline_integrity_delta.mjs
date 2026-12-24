import assert from 'node:assert/strict';
import fs from 'node:fs';
import { findIntroducedTimelineIntegrityIssues, snapshotTimelineIntegrityState } from '../client/src/agent/timelineIntegrityDelta.js';

const clip = (id, start, duration, extra = {}) => ({ id, type: 'video', start, duration, assetId: `asset-${id}`, ...extra });
const project = (clips, extraTracks = [], assets = clips.map(item => item.assetId ? ({ id: item.assetId }) : null).filter(Boolean)) => ({
    assets,
    tracks: [{ id: 'track-default-video', type: 'video', order: 0, clips }, ...extraTracks],
});

const clean = project([clip('a', 0, 5), clip('b', 5, 5)]);
assert.deepEqual(findIntroducedTimelineIntegrityIssues(clean, project([clip('a', 0, 5), clip('b', 5, 5), clip('c', 10, 4)])), [],
    'a contiguous append is accepted');

const gap = findIntroducedTimelineIntegrityIssues(clean, project([clip('a', 0, 5), clip('b', 6, 5)]));
assert.equal(gap.length, 1, 'a newly introduced interior gap is rejected');
assert.equal(gap[0].type, 'timeline_gap');

const leadingGap = findIntroducedTimelineIntegrityIssues(project([]), project([clip('first', 0.3, 5)]));
assert.equal(leadingGap[0]?.type, 'timeline_gap', 'a new blank opening is rejected');

const overlap = findIntroducedTimelineIntegrityIssues(clean, project([clip('a', 0, 5), clip('b', 4.7, 5)]));
assert.equal(overlap[0]?.type, 'timeline_overlap', 'an unexplained clip overlap is rejected');

const transitionOverlap = findIntroducedTimelineIntegrityIssues(clean, project([
    clip('a', 0, 5), clip('b', 4.7, 5, { transition: { type: 'crossfade' } }),
]));
assert.deepEqual(transitionOverlap, [], 'a declared transition may overlap its neighbors');

const existingGap = project([clip('a', 0, 5), clip('b', 7, 5)]);
assert.deepEqual(findIntroducedTimelineIntegrityIssues(existingGap, existingGap), [],
    'pre-existing timeline gaps do not block unrelated work');
assert.deepEqual(findIntroducedTimelineIntegrityIssues(existingGap, project([clip('a', 0, 5), clip('b', 5, 5)])), [],
    'an edit that closes an existing gap is accepted');
assert.equal(findIntroducedTimelineIntegrityIssues(existingGap, project([clip('a', 0, 5), clip('b', 8, 5)]))[0]?.duration, 3,
    'making an existing gap materially wider is rejected');

const missingAsset = findIntroducedTimelineIntegrityIssues(clean, project([
    clip('a', 0, 5), { id: 'lost', type: 'video', start: 5, duration: 2, assetId: 'not-in-project' },
] , [], clean.assets));
assert.ok(missingAsset.some(issue => issue.type === 'missing_clip_source'), 'a video placement with a dangling asset ref is rejected');

const overlayOnly = findIntroducedTimelineIntegrityIssues(clean, project([clip('a', 0, 5), clip('b', 5, 5)], [
    { id: 'overlay-track', type: 'overlay', clips: [clip('over', 1, 0.2)] },
]));
assert.deepEqual(overlayOnly, [], 'sparse overlay tracks are not treated as picture-track holes');

assert.deepEqual(findIntroducedTimelineIntegrityIssues(clean, project([clip('a', 0, 5), clip('b', 5.03, 5)])), [],
    'sub-tolerance gaps are accepted');

const snapshot = snapshotTimelineIntegrityState(clean);
assert.notEqual(snapshot.tracks[0].clips[0], clean.tracks[0].clips[0], 'baseline copies clip objects for stable before/after comparison');

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
assert.match(engine, /findIntroducedTimelineIntegrityIssues\(/, 'the edit executor checks the integrity delta after command execution');
assert.match(engine, /cancelHistoryGroup\?\.\(\)/, 'rejected command mutations are rolled back');
assert.match(engine, /if \(integrityIssues\.length > 0\) break/, 'dependent later commands stop after a rejected timeline mutation');

console.log('Timeline integrity delta tests passed: new holes, unexplained overlaps, and dangling media refs roll back while existing project conditions do not block edits.');
