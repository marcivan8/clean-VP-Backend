import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { checkStep, createGoal, GOAL_KINDS, EFFECT } from '../client/src/agent/runs/goalContract.js';
import { checkToolApproval, checkToolApprovalReceipt } from '../client/src/agent/ToolCapabilityCatalog.js';
import { projectOutcomeCompletion } from '../client/src/agent/runs/projectOutcomeVerification.js';

const require = createRequire(import.meta.url);
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
process.env.SUPABASE_ANON_KEY ||= 'test-anon-key';
const route = require('../routes/agentRunRoutes.js');
const ok = (value, label) => { assert.ok(value, label); console.log(`  ✓ ${label}`); };

const goal = createGoal(GOAL_KINDS.PROJECT_OUTCOME, { request: '  Clean up this interview and add readable captions  ' });
ok(goal.ok && goal.goal.request === 'Clean up this interview and add readable captions', 'project task preserves a clean user outcome request');
ok(goal.goal.params && Object.keys(goal.goal.params).length === 0, 'generic project goals do not inherit Shorts-only controls');
ok(checkStep(GOAL_KINDS.PROJECT_OUTCOME, 'apply').ok, 'the contract permits project edits');
ok(!checkStep(GOAL_KINDS.PROJECT_OUTCOME, 'publish').ok && !checkStep(GOAL_KINDS.PROJECT_OUTCOME, 'purchase').ok, 'publishing and spending are excluded from generic project runs');
ok(!checkToolApproval('publish_video', {}).ok && checkToolApproval('publish_video', { publish: true }).ok, 'tool execution requires a positive publish approval receipt');
ok(!checkToolApproval('checkout_upgrade', {}).ok && checkToolApproval('checkout_upgrade', { spend: true }).ok, 'tool execution requires a positive spending approval receipt');
ok(!checkToolApprovalReceipt('publish_video', { kind: 'publish', decision: 'approved', action: 'publish_video' }).ok, 'approval cannot bypass the gate without explicit user confirmation');
ok(!checkToolApprovalReceipt('publish_video', { kind: 'publish', decision: 'approved', action: 'schedule_post', confirmedByUser: true }).ok, 'a receipt for a different action cannot authorize publishing');
ok(checkToolApprovalReceipt('publish_video', { kind: 'publish', decision: 'approved', action: 'publish_video', confirmedByUser: true }).ok, 'a matching explicit user receipt authorizes the approved publishing action');
ok(Object.values(EFFECT).includes(EFFECT.OUTWARD), 'the common capability effect vocabulary remains intact');
ok(projectOutcomeCompletion({ success: true, validation: { success: true }, message: 'verified' }).status === 'done', 'a normal project task completes only with successful validation evidence');
ok(projectOutcomeCompletion({ success: true, validation: { success: false } }).status === 'blocked', 'a nominally successful edit without passing validation remains blocked');
const partialAuto = projectOutcomeCompletion({ success: true, operation: 'auto_edit', details: { report: { status: 'partial', steps: [{ key: 'captions', status: 'complete' }, { key: 'cleanup', status: 'skipped' }] } } }, { auto: true });
ok(partialAuto.status === 'blocked' && partialAuto.retrySafe === false && partialAuto.result.report.steps.length === 2, 'partial Auto playbooks are transparent blockers and are never replayed blindly');
ok(projectOutcomeCompletion({ success: true, details: { report: { status: 'complete', steps: [] } } }, { auto: true }).status === 'done', 'Auto completes only when its playbook report says every step is complete');

const base = { goal: goal.goal, status: 'awaiting_plan_approval', state: { approvals: [] } };
ok(!!route.validateRunTransition(base, { ...base, status: 'finding' }).error, 'server refuses project edits without an approval receipt');
const approved = { ...base, status: 'finding', state: { approvals: [{ kind: 'plan', decision: 'approved', source: 'user_request' }] } };
ok(route.validateRunTransition(base, approved).value, 'a user request authorizes its in-app project edit');
ok(route.validateRunTransition(approved, { ...approved, status: 'blocked', state: { ...approved.state, stopReason: 'temporary service error' } }).value, 'a failed project edit is saved as a blocker');
const blocked = { ...approved, status: 'blocked', state: approved.state };
ok(route.validateRunTransition(blocked, approved).value, 'a fixed blocker can resume from the saved project step');
ok(route.validateRunTransition(approved, { ...approved, status: 'interrupted' }).value, 'an interrupted edit can be recovered without an automatic replay');
const routeSource = await readFile(new URL('../routes/agentRunRoutes.js', import.meta.url), 'utf8');
ok(/router\.get\('\/active'/.test(routeSource) && /\.eq\('user_id', req\.user\.id\)\.in\('status', activeStatuses\)/.test(routeSource), 'the cross-platform active task feed is limited to the authenticated owner');

const source = await readFile(new URL('../client/src/agent/WorkflowController.js', import.meta.url), 'utf8');
ok(/useProjectOutcomeRunStore/.test(source) && /useJobStore\.subscribe/.test(source), 'ROKA persists project tasks and mirrors live job progress');
ok(/patch\.retrySafe = !executionStarted/.test(source), 'retry is disabled once an edit may have partially changed the timeline');
ok(/resumeProjectOutcomeId/.test(source) && /savedRun\?\.id !== resumeProjectOutcomeId/.test(source)
    && /status: 'finding', stage: 'apply'/.test(source), 'safe motion/editor retries resume the same saved goal after validating its owner and checkpoint');
ok(/taskStart = await outcomeStore\.getState\(\)\.start\(userPrompt, projectId\)/.test(source) && /if \(!taskStart\?\.ok \|\| !taskStart\.run\?\.id\)/.test(source) && /this task may not be resumable/.test(source), 'an edit can proceed if persistence is unavailable without attaching it to a stale task');
ok(/projectOutcomeCompletion\(output, \{ auto \}\)/.test(source), 'the persisted goal uses verified outcomes rather than job success alone');
ok(/EventBus\.on\(EVENT_TYPES\.EDIT_STEP/.test(source) && /activityDomain\(event\.action\)/.test(source), 'the project task records live editing and media steps by platform domain');
const tools = await readFile(new URL('../client/src/agent/VideoEditorTools.js', import.meta.url), 'utf8');
ok(/checkToolApprovalReceipt\(action\.name, executionContext\?\.approvalReceipt\)/.test(tools) && !/checkToolApproval\(action\.name, action\.approvals/.test(tools), 'publishing and paid tool gates only accept a trusted user-confirmation receipt');
const panel = await readFile(new URL('../client/src/components/Assistant/AgentRunPresence.jsx', import.meta.url), 'utf8');
ok(/project-outcome-run-presence/.test(panel) && /Review the timeline first/.test(panel) && /projectTask\.activities/.test(panel), 'the assistant shows step outcomes and explains interrupted work safely');
ok(/getResumableJob\(projectId\)/.test(panel) && /resumeBlockedProjectOutcome/.test(panel) && /agentRun\.continueRemainingSteps/.test(panel), 'the assistant offers a localized action to resume only saved remaining edit steps');
ok(/async resumeBlockedProjectOutcome\(\)/.test(source) && /resumeFailedJob\(\)/.test(source) && /finally\s*\{\s*unsubscribe\(\)/.test(source), 'resuming continues the saved edit steps and always closes its activity subscription');
const api = await readFile(new URL('../client/src/agent/runs/runsApi.js', import.meta.url), 'utf8');
ok(/activities: run\.activities/.test(api) && /currentDomain: run\.currentDomain/.test(api), 'domain activity checkpoints persist with the task');
const designCopilot = await readFile(new URL('../client/src/design-studio/components/DesignStudioAiDirector.jsx', import.meta.url), 'utf8');
ok(/loadLatest\(projectId\)/.test(designCopilot) && /run\.stage === 'design_studio' && run\.retrySafe/.test(designCopilot), 'Design Studio restores only its own safely retryable task');
ok(/handleExecute\(recoverableRun\.goal\?\.request, recoverableRun\)/.test(designCopilot) && /Resume saved request/.test(designCopilot), 'Design Studio resumes the exact saved prompt after a blocker');
const planner = await readFile(new URL('../client/src/pages/PlannerPage.jsx', import.meta.url), 'utf8');
ok(/\/api\/agent-runs\/active/.test(planner) && /planner-agent-runs/.test(planner) && /navigate\(`\/editor\//.test(planner), 'the Planner surfaces active outcomes, blockers, and a route back to the owning project');

console.log('\nProject outcome run checks passed.');
