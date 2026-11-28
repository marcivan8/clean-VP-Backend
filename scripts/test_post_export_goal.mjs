import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGoal, GOAL_KINDS, checkStep } from '../client/src/agent/runs/goalContract.js';
import { createRun, applyRunEvent, STATUS } from '../client/src/agent/runs/runState.js';

const serverRoutes = readFileSync(new URL('../routes/agentRunRoutes.js', import.meta.url), 'utf8');
const socialPublisher = readFileSync(new URL('../client/src/components/SocialPublisher.jsx', import.meta.url), 'utf8');
const plannerPage = readFileSync(new URL('../client/src/pages/PlannerPage.jsx', import.meta.url), 'utf8');
const presence = readFileSync(new URL('../client/src/components/Assistant/AgentRunPresence.jsx', import.meta.url), 'utf8');
const runStore = readFileSync(new URL('../client/src/store/useAgentRunStore.js', import.meta.url), 'utf8');
const NOW = Date.UTC(2026, 10, 28, 10);
const goal = createGoal(GOAL_KINDS.POST_EXPORT, {
    sourceId: 'processed/user/final.mp4', provider: 'youtube', request: 'Use a concise hook',
});
assert.equal(goal.ok, true, 'an existing export and supported provider form a posting goal');
assert.equal(createGoal(GOAL_KINDS.POST_EXPORT, { sourceId: 'x', provider: 'tiktok' }).ok, false, 'unsupported destinations are refused');
assert.equal(checkStep(GOAL_KINDS.POST_EXPORT, 'post').ok, true, 'posting is part of this explicit goal');
assert.equal(checkStep(GOAL_KINDS.POST_EXPORT, 'publish_now').ok, false, 'immediate publishing stays forbidden');

let run = createRun(goal.goal, { id: 'post-run', now: NOW });
let next = applyRunEvent(run, { type: 'approve_plan', reason: 'Prepare this export' }, NOW + 1);
assert.equal(next.ok, true);
run = next.run;
assert.equal(run.status, STATUS.PREPARING_POSTS);
assert.equal(run.approvals[0].kind, 'plan');
assert.match(serverRoutes, /prev\.goal\?\.kind === 'post_export' && next\.status === 'preparing_posts' && !approvalOf\(next\.state, 'plan'\)/, 'server requires a saved plan approval before copy generation');
assert.match(serverRoutes, /prev\.goal\?\.kind === 'post_export' && next\.status === 'awaiting_schedule_approval'.*prepared post is required/s, 'server requires a prepared draft before schedule review');
const submitFlow = socialPublisher.slice(socialPublisher.indexOf('const submit = async'));
assert.ok(submitFlow.indexOf('await beforeSubmit?.(') < submitFlow.indexOf("authFetch('/api/social/publications'"), 'the saved approval gate runs before the publishing request');
assert.match(socialPublisher, /rokaDraft\.status === 'awaiting_schedule_approval'/, 'Planner restores an in-flight ROKA post draft');
assert.match(plannerPage, /rokaSourceId=\{picked\.id\}/, 'the persisted goal is bound to the selected export id');
assert.match(plannerPage, /approved\.provider !== provider \|\| approved\.title !== title \|\| approved\.caption !== caption \|\| approved\.scheduledAt !== proposedTime/, 'resumed scheduling must match the saved approval receipt exactly');
assert.match(plannerPage, /Resume post/, 'the active Planner task has a resume action');
assert.match(plannerPage, /initialExportId=\{newPostSourceId\}/, 'the resume dialog is bound to the exact export');
assert.match(presence, /run\?\.goal\?\.kind === 'post_export'\) \{ navigate\('\/planner'\)/, 'editor ROKA presence routes export-post tasks to Planner');
assert.match(runStore, /latestRunRemote\(projectId, 'post_export'\)/, 'the editor restores the latest export-post task alongside Shorts tasks');

next = applyRunEvent(run, { type: 'posts_prepared', note: 'Draft ready', posts: [{
    key: 'export-post', shortId: 'processed/user/final.mp4', platform: 'shorts', provider: 'youtube',
    title: 'A useful hook', caption: 'The reviewed caption', scheduledAt: '2026-12-02T12:00:00.000Z', copyFromAI: true,
}] }, NOW + 2);
assert.equal(next.ok, true);
run = next.run;
assert.equal(run.status, STATUS.AWAITING_SCHEDULE);
next = applyRunEvent(run, { type: 'approve_schedule', posts: run.posts, reason: 'Approved in Planner' }, NOW + 3);
assert.equal(next.ok, true);
run = next.run;
assert.equal(run.status, STATUS.POSTING);
assert.deepEqual(run.approvals.at(-1).posts, [{
    key: 'export-post', provider: 'youtube', scheduledAt: '2026-12-02T12:00:00.000Z',
    title: 'A useful hook', caption: 'The reviewed caption',
}]);

next = applyRunEvent(run, { type: 'step_failed', error: 'Publisher temporarily unavailable' }, NOW + 4);
assert.equal(next.ok, true);
assert.equal(next.run.status, STATUS.BLOCKED);
assert.equal(next.run.resumeFrom, 'post');
next = applyRunEvent(next.run, { type: 'resume' }, NOW + 5);
assert.equal(next.ok, true);
assert.equal(next.run.status, STATUS.POSTING);
assert.equal(next.run.approvals.at(-1).posts[0].caption, 'The reviewed caption', 'resume keeps the exact user-approved post immutable');
console.log('Post export goal checks passed.');
