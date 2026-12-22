import assert from 'node:assert/strict';
import { groupPlannerAttentionRuns, plannerAttentionSummary } from '../client/src/lib/plannerAttention.js';

const older = {
    id: 'old', projectId: 'p1', status: 'awaiting_schedule_approval', createdAt: 100,
    goal: { kind: 'post_export', request: 'Publish this interview' },
};
const latest = {
    id: 'new', projectId: 'p1', status: 'awaiting_schedule_approval', createdAt: 200,
    goal: { kind: 'post_export', request: 'Publish this interview' },
};
const separateProject = { ...older, id: 'other', projectId: 'p2', createdAt: 300 };
const failedEdit = { ...older, id: 'failed', status: 'blocked', goal: { kind: 'edit', request: 'Edit this interview' } };
const shortReview = { ...older, id: 'short', status: 'awaiting_short_review', goal: { kind: 'shorts', request: 'Review these shorts' } };
const completed = { ...older, id: 'done', status: 'done', createdAt: 400 };

const grouped = groupPlannerAttentionRuns([older, latest, separateProject, failedEdit, shortReview, completed]);
assert.equal(grouped.length, 2, 'only posts awaiting schedule approval are shown');
assert.equal(grouped[0].id, 'other', 'newest distinct attention item comes first');
assert.equal(grouped[1].id, 'new', 'latest retry supplies the visible status and details');
assert.equal(grouped[1].duplicateCount, 2);
assert.equal(plannerAttentionSummary({ status: 'awaiting_schedule_approval', goal: { kind: 'post_export' } }), 'Review and approve this post before it is scheduled.');
assert.equal(plannerAttentionSummary({ status: 'blocked', goal: { kind: 'edit' } }), '');

console.log('Planner attention grouping and summaries passed.');
