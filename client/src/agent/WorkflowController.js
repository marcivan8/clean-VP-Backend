import { createMachine, createActor, fromPromise } from 'xstate';
import { editJobManager } from './EditJobManager.js';
import useAIStore from '../store/useAIStore.js';
import useJobStore, { JOB_STATES, TERMINAL_STATES } from '../store/useJobStore.js';
import { EventBus, EVENT_TYPES } from './EventBus.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { trackEvent } from '../utils/trackEvent.js';
// R105 — first-run hints are fired from wherever the state actually
// changes, so every entry point (chat, command, Auto playbook) teaches the
// same lesson once.
import { triggerHint } from '../components/FirstRunHint.jsx';
import { countMetric, distributionMetric, nowMs } from '../utils/metrics.js';
import { getNextAction, getQuickChips } from './SuggestionEngine.js';
import { runAutopilot, stopAutopilot, isAutopilotRunning } from './StyleAutopilot.js';
import { isQuestion, isReferenceGuidedEditRequest } from './EditingStyles.js';
import { timelineFacts, editImpact, measuredCompletionMessage } from './EditRecap.js'; // R92 round B: measured impact per edit
import { uiLanguage } from '../utils/uiLanguage.js';
import { parseShortsGoal } from './runs/goalParser.js'; // R176b: a typed shorts request becomes a goal
import { projectOutcomeCompletion } from './runs/projectOutcomeVerification.js';
import { autoShortCount } from './PlatformProfiles.js';
import useMobileFlowStore from '../store/useMobileFlowStore.js';
import { domainForTool } from './ToolCapabilityCatalog.js';
import { platformPlanFromEditor, mergePlatformPlanActivity, platformGoalEvidence } from './runs/platformGoalProgress.js';
import { planPlatformWorkflow } from './runs/platformWorkflowPlan.js';
import { handoffToNextPlatformStep, blockPlatformWorkflowStep, navigateToPlatformStep } from './runs/platformWorkflowRuntime.js';
import { backgroundVisualRequest } from './backgroundVisualIntent.js';
import { createBackgroundVisual } from './backgroundThumbnail.js';

// Per-operation editorial descriptions and next-step suggestions.
// Keys must match the `operation` field returned by IntentParser / EditJobManager.
const OPERATION_META = {
    // Captions
    auto_captions:     { description: 'Captions generated from your spoken audio — each word is timed to the frame.', suggestion: 'Style your captions', suggestionPrompt: null, suggestionTab: 'captions' },

    // Silence / filler / cleanup
    silence_removal:   { description: 'Dead air trimmed out. Your video now flows without the awkward pauses.', suggestion: 'Make it more dynamic', suggestionPrompt: 'Make it more dynamic' },
    remove_filler_words: { description: 'Filler words, ums, and uhs removed — your delivery sounds cleaner and more confident.', suggestion: 'Make it more dynamic', suggestionPrompt: 'Make it more dynamic' },
    remove_filler:     { description: 'Filler words and hesitations removed. Your delivery sounds sharper.', suggestion: 'Make it more dynamic', suggestionPrompt: 'Make it more dynamic' },

    // Dynamic / rhythm
    dynamic_rhythm:    { description: 'Dynamic zoom keyframes applied — cuts punch in sync with your speech energy.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },
    rhythm_zoom:       { description: 'Dynamic zoom rhythm applied — scale keyframes pulse in sync with your speech energy.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },

    // AI Animation Intelligence (R68)
    animate_automatically: { description: 'The most interesting moments — reveals, punchlines, emphasis, and emotional beats — now have motion graphics applied automatically.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },

    // R91 — Auto mode (editing style playbook) and the Reel short picker
    auto_edit:         { description: 'Auto edit finished. Review the completed and skipped steps; one undo reverts the changes.', suggestion: 'Export for social', suggestionPrompt: 'Export for TikTok' },
    design_scene:      { description: 'A graphics sequence was designed from the brief: titles, points and a call to action, timed in order.', suggestion: null, suggestionPrompt: null },
    add_motion_component: { description: 'An editable multi-layer motion composition was added to the timeline.', suggestion: 'Animate the new title or graphic', suggestionPrompt: 'Animate the new title with a subtle, polished entrance' },
    apply_motion_effect_stack: { description: 'The requested footage effects were applied to the selected video clip or the clip under the playhead.', suggestion: 'Fine-tune the effect stack', suggestionPrompt: null, suggestionTab: 'effects' },
    polish_short:      { description: 'The short got a pro finish: hook title, platform captions, camera moves, pops, transitions and sounds.', suggestion: 'Export it', suggestionPrompt: null },
    repurpose_shorts:  { description: 'Shorts were picked from the strongest moments, several per video for variety. The main edit is unchanged.', suggestion: 'Open the Shorts tab', suggestionPrompt: null, suggestionTab: 'shorts' },
    remove_background: { description: 'The background behind the person was changed. Fine-tune it in the Background panel.', suggestion: 'Try a solid colour', suggestionPrompt: 'Replace the background with black' },
    compose_motion:    { description: 'Custom motion was written for the layers. Undo reverts it in one step.', suggestion: 'Try another feel', suggestionPrompt: 'Make the title animation more elegant' },
    extract_short:     { description: 'One short was created in the Shorts tab. Your main edit is unchanged.', suggestion: 'Open the Shorts tab', suggestionPrompt: null, suggestionTab: 'shorts' },
    place_contextual_broll: { description: 'B-roll matched to the dialogue — local footage first, stock footage (Pexels) for anything the project did not cover.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },
    fetch_stock_broll: { description: 'Stock footage added from Pexels.', suggestion: 'Export for YouTube', suggestionPrompt: 'Export for YouTube' },

    // Compound clean + dynamic
    compound_clean_dynamic: { description: 'Silences removed and dynamic zoom applied — your edit flows tighter and punches with energy.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },
    compound_clean_virtual_multicam: { description: 'Silences removed and virtual camera angles generated. Tight, professional multi-shot feel.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },

    // Multicam / speakers
    virtual_multicam:  { description: 'Virtual camera angles generated — the edit punches in on the active speaker.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },
    split_speakers:    { description: 'Speakers diarized onto separate tracks — each voice lives on its own layer.', suggestion: 'Apply virtual multicam', suggestionPrompt: 'Apply virtual multicam' },
    compound_split_speakers_virtual_multicam: { description: 'Speakers separated and virtual multicam angles applied. Your edit now feels like a professional two-camera interview.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },

    // Organize / b-roll
    organize_clips:    { description: 'Clips analyzed and organized — main footage and B-Roll placed on separate tracks.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },

    // Music
    music:             { description: 'Background music added and ducked under your voice automatically.', suggestion: 'Export for YouTube', suggestionPrompt: 'Export for YouTube' },

    // Color
    color_grade:       { description: 'Color grade applied across all clips.', suggestion: 'Export for YouTube', suggestionPrompt: 'Export for YouTube' },

    // Trim / export
    trim:              { description: 'Timeline trimmed to your specified range.', suggestion: 'Export for YouTube', suggestionPrompt: 'Export for YouTube' },
    export:            { description: 'Render queued. Your video will be ready to download shortly.', suggestion: null },

    // Long-form
    long_form_edit:    { description: 'Complete edit applied — content-aware structure, captions, graphics, and animation for your video.', suggestion: 'Add captions', suggestionPrompt: 'Add captions' },
    remove_repetition: { description: 'Repetitive and low-value segments removed — only your best takes remain.', suggestion: 'Make it more dynamic', suggestionPrompt: 'Make it more dynamic' },
};

const platformStepPrompt = (step, run) => {
    const prompt = String(step?.prompt || run?.goal?.request || '').trim();
    const assetId = run?.platformContext?.designTimelineAssetId;
    if (!assetId || !['editing', 'motion'].includes(step?.domain)) return prompt;
    return `A Design Studio graphic was saved to this project's timeline as asset ${assetId}. Use and preserve that existing overlay in this edit; do not create a duplicate. User's requested step: ${prompt}`.slice(0, 900);
};

function getOperationMeta(operation) {
    return OPERATION_META[operation] || {
        description: null,
        suggestion: 'Export for YouTube',
        suggestionPrompt: 'Export for YouTube',
    };
}

/**
 * WorkflowController V2
 * Rewired to use the new EditJobManager pipeline.
 * 
 * Flow:
 * 1. User sends prompt via processUserPrompt()
 * 2. EditJobManager handles the full pipeline (intent → plan → compile → execute → validate)
 * 3. Job state updates are reflected in UI via useJobStore
 * 4. Results are added to AI logs for display
 */

// The state machine and execution engine bound individual work. This outer
// watchdog must leave room for several per-file cleanup analyses plus the
// remaining Auto stages on a long interview or podcast.
const PROCESSING_TIMEOUT_MS = 65 * 60 * 1000;

function promptText(value) {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object') return '';
    for (const key of ['prompt', 'text', 'content', 'message', 'command', 'request']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    return '';
}

function activityDomain(action) {
    const normalized = String(action || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    const aliases = { remove_silence: 'silence_removal', remove_fillers: 'remove_filler_words', add_music: 'add_sfx', apply_color_grade: 'color_grade_clip', make_captions: 'auto_captions', render_video: 'export_video' };
    const canonical = aliases[normalized] || normalized;
    if (/^(?:export|render|download|queue_export)/.test(canonical)) return 'export';
    if (/^(?:schedule|publish|post)/.test(canonical)) return 'publishing';
    return domainForTool(canonical);
}

const SLOW_AI_COMMAND_MS = 60 * 1000;

function platformHandoffFor(prompt) {
    const text = String(prompt || '').trim();
    if (!text || isQuestion(text)) return null;
    const normalized = text.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
    // Hand off only explicit publishing/scheduling requests. The Planner owns
    // export selection, destination checks, and the final schedule approval.
    if (/\b(?:schedule|planif(?:y|ie|ier)|program(?:me|mer)|publish|publ(?:ie|ier)|post|poste)\b/.test(normalized)
        && /\b(?:this|it|ce|cette|le|la|video|edit|montage|export|short|reel|clip|publication|youtube|instagram|tiktok)\b/.test(normalized)) {
        return { path: '/planner', param: 'rokaCompose', value: '1', requestParam: 'rokaRequest', message: 'I’m opening the Planner. Choose the export and destination there; ROKA will prepare the post, then you approve its exact copy and time before it is scheduled.' };
    }
    // A carousel is built in Design Studio. Words like "video" and "frames"
    // are expected here (stills from the clips), so only real footage edits
    // keep it in the editor. The Design Studio chat may then use still frames
    // from the bin's video clips, which it never does for its own requests.
    if (/\bcarr?ousels?\b/.test(normalized)
        && /\b(?:create|make|design|build|generate|turn|cree|creer|fais|faire|transforme)\b/.test(normalized)
        && !/\b(?:cut|trim|clean|cleanup|caption|captions|subtitle|subtitles|multicam|silence|silences|filler|zoom)\b/.test(normalized)) {
        return { path: '/design', param: 'rokaPrompt', value: text.slice(0, 1800), fromEditor: true, message: 'I’m opening Design Studio with your carousel brief. Name the design project and ROKA will build the slides from your media.' };
    }
    // A mixed request must stay with the editor agent so it can apply the
    // footage work first. A thumbnail keyword used to discard those clauses.
    const asksForVideoWork = /\b(?:edit|editing|clean|cleanup|crop|cropping|speaker|speakers|multicam|multi-camera|cut|trim|caption|captions|subtitle|subtitles|zoom|frame|full screen|full frame|timeline|video|interview|montage|silence|filler)\b/.test(normalized);
    if (!asksForVideoWork
        && /\b(?:thumbnail|miniature|poster|affiche|cover art|social graphic|social post graphic|visuel|graphique|marketing graphic|ad creative|packaging design|packaging)\b/.test(normalized)
        && /\b(?:create|make|design|build|generate|redo|update|cree|creer|concois|concevoir|fais|faire)\b/.test(normalized)) {
        return { path: '/design', param: 'rokaPrompt', value: text, message: 'I’m opening Design Studio with your brief. Name the design project and ROKA will build it on the canvas.' };
    }
    return null;
}

function trackAICommandOutcome(attrs, durationMs) {
    trackEvent('ai_edit_finished', {
        ...attrs,
        duration_ms: Math.round(durationMs),
        slow: durationMs >= SLOW_AI_COMMAND_MS,
    });
}

async function checkpointClarifiedProjectTask(result, needsClarification = false) {
    try {
        const { default: store } = await import('../store/useProjectOutcomeRunStore.js');
        const run = store.getState().run;
        if (run?.goal?.kind !== 'project_outcome' || (run.jobId && result?.jobId && run.jobId !== result.jobId)) return;
        const patch = projectOutcomeCompletion(result);
        if (needsClarification) {
            patch.status = 'blocked'; patch.stage = 'clarification'; patch.retrySafe = false;
        }
        await store.getState().update(patch);
    } catch (error) {
        console.error('[Workflow] could not checkpoint the clarified project task:', error);
    }
}

/**
 * Sentry metrics for AI commands: latency from prompt to applied edit and a
 * finished counter, both tagged with the operation (IntentParser's fixed
 * vocabulary, so low-cardinality) and the outcome. Never alters the result
 * or the error — it only observes, then returns/rethrows unchanged.
 *
 * The same outcome and duration also go to PostHog as 'ai_edit_finished'.
 * The 'ai_edit:<operation>' event fires only on success, so without this
 * event failed and slow edits are not visible next to session replays.
 */
async function measureAICommand(phase, run) {
    const t0 = nowMs();
    try {
        const result = await run();
        const outcome = result?.requiresClarification ? 'clarification'
            : (result?.success ? 'success' : 'failed');
        const attrs = { phase, operation: result?.operation || 'unknown', outcome };
        distributionMetric('ai.command.duration', nowMs() - t0, 'millisecond', attrs);
        countMetric('ai.command.finished', attrs);
        trackAICommandOutcome(attrs, nowMs() - t0);
        return result;
    } catch (err) {
        const attrs = { phase, operation: 'unknown', outcome: 'error' };
        distributionMetric('ai.command.duration', nowMs() - t0, 'millisecond', attrs);
        countMetric('ai.command.finished', attrs);
        trackAICommandOutcome({ ...attrs, error_name: err?.name || null }, nowMs() - t0);
        throw err;
    }
}

const workflowMachine = createMachine({
    id: 'videoAgent',
    initial: 'idle',
    context: {
        userPrompt: '',
        resumeProjectOutcomeId: null,
        platformWorkflowRunId: null,
        currentJobId: null,
        lastResult: null,
        initialHistoryLen: 0
    },
    states: {
        idle: {
            entry: () => {
                useAIStore.getState().setIsAnalyzing(false);
            },
            on: {
                START: {
                    target: 'processing',
                    actions: ({ context, event }) => {
                        console.log('[Workflow] Starting new job:', event.prompt);
                        useAIStore.getState().setIsAnalyzing(true);
                        context.userPrompt = event.prompt;
                        context.resumeProjectOutcomeId = event.resumeProjectOutcomeId || null;
                        context.platformWorkflowRunId = event.platformWorkflowRunId || null;
                        context.initialHistoryLen = useTimelineStore.getState().past.length;
                        context.preJobFacts = timelineFacts(useTimelineStore.getState());
                        context.wasPlaying = useTimelineStore.getState().isPlaying;
                    }
                }
            }
        },

        processing: {
            invoke: {
                src: fromPromise(async ({ input }) => {
                    const { userPrompt, resumeProjectOutcomeId, platformWorkflowRunId } = input;
                    console.log('[Workflow] Processing via EditJobManager...');

                    // R91: Auto mode runs the editing style's whole playbook
                    // (StyleAutopilot). Questions stay normal chat.
                    const { editingMode } = useTimelineStore.getState();
                    // A reference-guided edit is a complete creative brief,
                    // even when the editor's general mode is Normal. Route it
                    // through the selected style playbook so reference analysis
                    // and the coordinated Pro Finish stage actually run.
                    const auto = !isQuestion(userPrompt)
                        && (editingMode === 'auto' || isReferenceGuidedEditRequest(userPrompt));
                    // Use the new pipeline
                    const outcomeTracked = !isQuestion(userPrompt);
                    const result = await measureAICommand(auto ? 'auto' : 'prompt', async () => {
                        if (!outcomeTracked) return auto ? runAutopilot(userPrompt) : editJobManager.processEditRequest(userPrompt);
                        const { default: outcomeStore } = await import('../store/useProjectOutcomeRunStore.js');
                        const projectId = useTimelineStore.getState().projectId;
                        let taskStart;
                        if (platformWorkflowRunId) {
                            let savedRun = outcomeStore.getState().run;
                            if (savedRun?.id !== platformWorkflowRunId) {
                                const loaded = await outcomeStore.getState().loadById(platformWorkflowRunId);
                                savedRun = loaded.run;
                            }
                            if (!savedRun || savedRun.goal?.kind !== 'project_outcome' || !savedRun.executionPlan?.steps?.length) {
                                return { success: false, message: 'The saved multi-step ROKA task could not be restored.' };
                            }
                            if (savedRun.status === 'awaiting_plan_approval') await outcomeStore.getState().update({ status: 'finding', stage: 'apply', currentDomain: savedRun.executionPlan.steps[0]?.domain || 'editing', currentActivity: 'Starting the approved workflow' });
                            taskStart = { ok: true, run: outcomeStore.getState().run };
                        } else if (resumeProjectOutcomeId) {
                            const savedRun = outcomeStore.getState().run;
                            if (savedRun?.id !== resumeProjectOutcomeId || !['blocked', 'interrupted'].includes(savedRun.status) || !savedRun.retrySafe) {
                                return { success: false, message: 'This saved task is no longer safe to retry. Review the project and start a new request.' };
                            }
                            await outcomeStore.getState().update({ status: 'finding', stage: 'apply', progress: 0, stopReason: null,
                                currentDomain: savedRun.currentDomain || 'editing', currentActivity: 'Retrying the saved request', retrySafe: false });
                            taskStart = { ok: true, run: outcomeStore.getState().run };
                        } else taskStart = await outcomeStore.getState().start(userPrompt, projectId);
                        if (!taskStart?.ok || !taskStart.run?.id) {
                            // The edit remains available when task persistence is
                            // unavailable, but do not attach its events to a stale
                            // task from a previously opened project.
                            useAIStore.getState().addLog({
                                id: `project-task-unsaved-${Date.now()}`,
                                type: 'warning',
                                message: `I couldn't save this task for progress tracking or recovery${taskStart?.error ? `: ${taskStart.error}` : '.'} I'll still try the edit, but this task may not be resumable if it stops.`,
                                timestamp: new Date().toLocaleTimeString(),
                            });
                            return auto ? runAutopilot(userPrompt) : editJobManager.processEditRequest(userPrompt);
                        }
                        let writeChain = Promise.resolve();
                        let observedJobId = null;
                        let executionStarted = false;
                        let activePrompt = userPrompt;
                        const startedAt = Date.now();
                        const pendingActivities = new Map();
                        let activityFlushTimer = null;
                        let activityWriteChain = Promise.resolve();
                        const flushActivities = () => {
                            if (activityFlushTimer) { clearTimeout(activityFlushTimer); activityFlushTimer = null; }
                            if (!pendingActivities.size) return activityWriteChain;
                            const batch = [...pendingActivities.values()];
                            pendingActivities.clear();
                            activityWriteChain = activityWriteChain.then(async () => {
                                const latest = outcomeStore.getState().run;
                                if (!latest || latest.goal?.kind !== 'project_outcome') return;
                                const activities = [...(latest.activities || [])];
                                for (const item of batch) {
                                    const at = activities.findIndex(existing => existing.key === item.key);
                                    if (at >= 0) activities[at] = { ...activities[at], ...item };
                                    else activities.push(item);
                                }
                                const currentActivity = batch[batch.length - 1];
                                const executionPlan = platformWorkflowRunId
                                    ? latest.executionPlan
                                    : batch.reduce((current, item) => mergePlatformPlanActivity(current, item), latest.executionPlan);
                                await outcomeStore.getState().update({ activities: activities.slice(-60), currentDomain: currentActivity.domain,
                                    currentActivity: currentActivity.label || currentActivity.action || null, executionPlan, stage: 'apply' });
                            });
                            return activityWriteChain;
                        };
                        const unsubscribeEditSteps = EventBus.on(EVENT_TYPES.EDIT_STEP, (event = {}) => {
                            if (!executionStarted || !event.jobId || !Number.isFinite(Number(event.index))) return;
                            const normalizedAction = String(event.action || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
                            const key = `${event.jobId}:${event.index}`;
                            const pending = pendingActivities.get(key);
                            pendingActivities.set(key, {
                                key, jobId: String(event.jobId), index: Number(event.index), action: normalizedAction,
                                domain: activityDomain(event.action), label: String(event.label || normalizedAction || 'Working'),
                                state: event.state || 'running', message: event.message || pending?.message || null,
                                durationMs: Number.isFinite(Number(event.durationMs)) ? Number(event.durationMs) : pending?.durationMs || null,
                            });
                            if (!activityFlushTimer) activityFlushTimer = setTimeout(() => {
                                flushActivities().catch(error => console.error('[Workflow] activity checkpoint failed:', error));
                            }, 300);
                        });
                        const unsubscribe = useJobStore.subscribe((state) => {
                            const jobs = Object.values(state.jobs || {});
                            const job = jobs.find(candidate => candidate.userPrompt === activePrompt && candidate.createdAt >= startedAt);
                            if (!job || job.id === observedJobId) {
                                if (job) observedJobId = job.id;
                            }
                            if (!job) return;
                            observedJobId = job.id;
                            const stageByState = { IDLE: 'queued', PLANNING: 'plan', CLARIFYING: 'clarification', WAITING_APPROVAL: 'approval', EXECUTING: 'apply', VERIFYING: 'verify', DONE: 'complete', FAILED: 'blocked', TIMEOUT: 'blocked' };
                            if (['EXECUTING', 'VERIFYING'].includes(job.state)) executionStarted = true;
                            const editorPlan = job.plan ? platformPlanFromEditor(job.plan) : null;
                            const patch = { stage: stageByState[job.state] || 'working', progress: job.progress || 0, jobId: job.id,
                                plan: job.plan || null, executionPlan: platformWorkflowRunId ? outcomeStore.getState().run?.executionPlan : (editorPlan || outcomeStore.getState().run?.executionPlan || null),
                                intent: job.intent?.operation || null };
                            if (editorPlan?.steps?.length) {
                                patch.currentDomain = editorPlan.steps[0].domain;
                                patch.currentActivity = editorPlan.steps[0].label || 'Plan ready';
                            }
                            if (['EXECUTING', 'VERIFYING'].includes(job.state)) patch.status = 'finding';
                            else if (job.state === 'FAILED' || job.state === 'TIMEOUT') {
                                patch.status = 'blocked'; patch.stopReason = job.error || 'The editing job stopped before completion.'; patch.retrySafe = false;
                            }
                            writeChain = writeChain.then(() => outcomeStore.getState().update(patch));
                        });
                        try {
                            let output;
                            if (platformWorkflowRunId) {
                                const workflow = outcomeStore.getState().run;
                                const steps = workflow?.executionPlan?.steps || [];
                                const activeIndex = steps.findIndex(step => step.status === 'running');
                                const localSteps = [];
                                for (let index = Math.max(0, activeIndex); index < steps.length; index += 1) {
                                    const step = steps[index];
                                    if (!['editing', 'motion', 'export'].includes(step.domain)) break;
                                    if (step.status !== 'done') localSteps.push(step);
                                }
                                let completed = 0;
                                for (const step of localSteps) {
                                    if (step.status === 'done') { completed += 1; continue; }
                                    activePrompt = platformStepPrompt(step, workflow) || userPrompt;
                                    await outcomeStore.getState().updatePlatformStep(step.id, 'running');
                                    await outcomeStore.getState().update({ status: 'finding', stage: step.domain, currentDomain: step.domain, currentActivity: step.label, stopReason: null, retrySafe: false });
                                    const stepAuto = auto && step.domain === 'editing';
                                    const stepOutput = await (stepAuto ? runAutopilot(activePrompt) : editJobManager.processEditRequest(activePrompt));
                                    const completion = projectOutcomeCompletion(stepOutput, { auto: stepAuto });
                                    if (stepOutput?.requiresClarification || completion.status !== 'done') {
                                        const message = stepOutput?.message || completion.stopReason || `ROKA could not verify: ${step.label}.`;
                                        await outcomeStore.getState().updatePlatformStep(step.id, 'blocked', { message, retrySafe: stepOutput?.requiresApproval === true || completion.stage === 'approval' || !executionStarted });
                                        await outcomeStore.getState().update({ status: 'blocked', stage: stepOutput?.requiresClarification ? 'clarification' : step.domain,
                                            stopReason: message, retrySafe: stepOutput?.requiresApproval === true || completion.stage === 'approval' || !executionStarted });
                                        output = stepOutput;
                                        break;
                                    }
                                    await outcomeStore.getState().updatePlatformStep(step.id, 'done', { result: stepOutput.message || null });
                                    completed += 1;
                                    output = stepOutput;
                                }
                                if (completed === localSteps.length && !output?.requiresClarification) {
                                    await flushActivities();
                                    await Promise.all([writeChain, activityWriteChain]);
                                    const handoff = await handoffToNextPlatformStep(platformWorkflowRunId);
                                    if (!handoff.ok) throw new Error(handoff.error || 'The next platform step could not start.');
                                    if (handoff.handedOff) {
                                        output = { success: true, operation: 'platform_workflow', workflowHandoff: true,
                                            message: `Finished the video work. Continuing with ${handoff.step.label.toLowerCase()}.`, validation: { success: true } };
                                    } else output = { success: true, operation: 'platform_workflow', message: 'All requested platform steps are complete.', validation: { success: true } };
                                }
                            } else output = await (auto ? runAutopilot(userPrompt) : editJobManager.processEditRequest(userPrompt));
                            const latestRun = outcomeStore.getState().run;
                            if (platformWorkflowRunId) {
                                await flushActivities();
                                await Promise.all([writeChain, activityWriteChain]);
                                return output;
                            }
                            // A real export may finish while the command that
                            // opened its modal is still unwinding. Never let
                            // that earlier approval handoff overwrite the
                            // export completion checkpoint.
                            const patch = projectOutcomeCompletion(output, { auto });
                            if (patch.stage === 'approval' && latestRun?.status === 'done') {
                                await flushActivities();
                                await Promise.all([writeChain, activityWriteChain]);
                                return output;
                            }
                            patch.verification = {
                                ...platformGoalEvidence({ plan: latestRun?.executionPlan, activities: latestRun?.activities, output, auto }),
                                status: patch.status === 'done' ? 'passed' : 'blocked',
                                completed: patch.status === 'done',
                            };
                            if (patch.status === 'blocked' && !output?.partialResult && !output?.success && !output?.requiresClarification) {
                                patch.retrySafe = !executionStarted;
                            }
                            await flushActivities();
                            await Promise.all([writeChain, activityWriteChain]);
                            await outcomeStore.getState().update(patch);
                            return output;
                        } catch (error) {
                            await flushActivities();
                            await Promise.all([writeChain, activityWriteChain]);
                            const activeStep = platformWorkflowRunId && outcomeStore.getState().run?.executionPlan?.steps?.find(step => step.status === 'running');
                            if (activeStep) await blockPlatformWorkflowStep(platformWorkflowRunId, activeStep.id, error.message || 'The request failed.');
                            else await outcomeStore.getState().update({ status: 'blocked', stage: 'blocked', stopReason: error.message || 'The request failed.', retrySafe: false });
                            throw error;
                        } finally {
                            unsubscribe();
                            unsubscribeEditSteps?.();
                            if (activityFlushTimer) clearTimeout(activityFlushTimer);
                        }
                    });

                    console.log('[Workflow] Job completed:', result);
                    return result;
                }),
                input: ({ context }) => ({ userPrompt: context.userPrompt, resumeProjectOutcomeId: context.resumeProjectOutcomeId, platformWorkflowRunId: context.platformWorkflowRunId }),
                onDone: [
                    {
                        target: 'clarifying',
                        guard: ({ event }) => event.output.requiresClarification,
                        actions: ({ context, event }) => {
                            console.log('[Workflow] Clarification required:', event.output.message);
                            context.lastResult = event.output;
                            checkpointClarifiedProjectTask(event.output, true);
                            context.currentJobId = event.output.jobId;

                            // Keep the clarification in the chat feed. The normal
                            // composer accepts the answer and resumes this task.
                            EventBus.emit(EVENT_TYPES.CLARIFICATION_NEEDED, {
                                jobId: event.output.jobId,
                                message: event.output.message,
                                questions: event.output.questions,
                                originalIntent: event.output.originalIntent
                            });

                            // Single authoritative assistant bubble; clarification is
                            // conversational and must not interrupt with a modal/card.
                            useAIStore.getState().addLog({
                                id: 'clarification-' + Date.now(),
                                type: 'assistant',
                                message: event.output.message || 'Could you clarify a bit more?',
                                data: {
                                    questions: event.output.questions || [],
                                    jobId: event.output.jobId,
                                    clarificationActive: true,
                                },
                                timestamp: new Date().toLocaleTimeString(),
                            });

                            useAIStore.getState().setIsAnalyzing(false); // Stop spinner, wait for user
                        }
                    },
                    {
                        target: 'completed',
                        actions: ({ context, event }) => {
                            console.log('[Workflow] Job finished:', event.output);
                            context.lastResult = event.output;
                            context.currentJobId = event.output.jobId;

                            useAIStore.getState().setIsAnalyzing(false);

                            const result = event.output;

                            if (result.success) {
                                // Track every successful AI edit (not chat replies)
                                if (result.operation && result.operation !== 'chat') {
                                    trackEvent(`ai_edit:${result.operation}`);

                                    // R105 — teach undo the first time an AI edit
                                    // lands. A user whose first instruction does
                                    // not do quite what they meant, and who does
                                    // not know one undo reverts all of it, is a
                                    // user who closes the tab. Fired here rather
                                    // than in the UI so it covers every surface
                                    // that can run an edit.
                                    triggerHint('first_ai_edit');
                                    // The style picker and Auto are the step up
                                    // from one instruction at a time. Offer it
                                    // once they have seen a single edit work.
                                    if (result.operation !== 'polish_short') triggerHint('auto_available');
                                    if (/caption|subtitle/i.test(String(result.operation || ''))) {
                                        const timeline = useTimelineStore.getState();
                                        const hasCaptions = (timeline.captions || []).length > 0
                                            || timeline.tracks.some(track => track.type === 'text' && (track.clips || []).length > 0);
                                        if (hasCaptions) triggerHint('first_captions');
                                    }
                                }

                                if (result.operation === 'chat') {
                                    useAIStore.getState().addLog({
                                        id: 'chat-' + Date.now(),
                                        type: result.commandSuggestions?.length ? 'command_suggestions' : 'assistant',
                                        message: result.message || 'Sure thing!',
                                        commandSuggestions: result.commandSuggestions || undefined,
                                        timestamp: new Date().toLocaleTimeString()
                                    });
                                } else {
                                    const stepsApplied = useTimelineStore.getState().past.length - context.initialHistoryLen;
                                    const opMeta = getOperationMeta(result.operation);
                                    const completedFacts = timelineFacts(useTimelineStore.getState());
                                    const measuredImpact = editImpact(context.preJobFacts || null, completedFacts);
                                    const completionMessage = `${measuredCompletionMessage(
                                        result.message,
                                        context.preJobFacts || null,
                                        completedFacts,
                                        result.responseLanguage || uiLanguage(),
                                    )}${result.completionNotice || ''}`;

                                    // Record what just happened BEFORE resolving the next
                                    // step, so the suggestion engine (and the Editorial
                                    // Brain, which reads editHistory via buildProjectState)
                                    // both reason over a timeline that includes this edit.
                                    // R92: with WHY (plan reasons) and measured IMPACT
                                    // (before/after facts) so "what did you do?" can explain it.
                                    useTimelineStore.getState().recordEdit?.(result.operation, {
                                        summary: completionMessage || null,
                                        params:  result.details || null,
                                        reasons: result.reasons || null,
                                        description: opMeta?.description || null,
                                        before: context.preJobFacts || null,
                                        after: completedFacts,
                                    });

                                    // Next step is resolved from the LIVE timeline — coverage
                                    // of each effect, transcript presence, what's already in
                                    // the ledger — instead of OPERATION_META's fixed
                                    // per-operation string, which could not react to anything
                                    // the user had already done.
                                    let nextAction = null;
                                    try {
                                        nextAction = getNextAction({ justCompleted: result.operation });
                                    } catch (sugErr) {
                                        console.warn('[WorkflowController] suggestion resolution failed:', sugErr.message);
                                    }

                                    // Keep the prompt-bar chips in step with the same state.
                                    try {
                                        const chips = getQuickChips({ justCompleted: result.operation });
                                        if (chips.length > 0) useAIStore.getState().setQuickChips?.(chips);
                                    } catch { /* chips are cosmetic — never block completion */ }

                                    // Font style picker appears BEFORE the completion card so it's
                                    // visible above the Keep/Undo buttons when the panel auto-scrolls.
                                    if (result.operation === 'auto_captions') {
                                        useAIStore.getState().addLog({
                                            id: 'caption-styles-' + Date.now(),
                                            type: 'caption_styles',
                                            timestamp: new Date().toLocaleTimeString(),
                                        });
                                    }

                                    useAIStore.getState().addLog({
                                        id: 'task-complete-' + Date.now(),
                                        type: 'task_complete',
                                        message: completionMessage,
                                        data: {
                                            operation: result.operation,
                                            jobId: result.jobId,
                                            details: result.details,
                                            measuredImpact,
                                            validation: result.validation,
                                            stepsApplied,
                                            preTaskHistoryLen: context.initialHistoryLen,
                                            editDescription: opMeta.description,
                                            // Live suggestion, with the static map as a last
                                            // resort only if the engine returned nothing.
                                            nextSuggestion:       nextAction?.label  ?? opMeta.suggestion,
                                            nextSuggestionPrompt: nextAction ? nextAction.prompt : opMeta.suggestionPrompt,
                                            nextSuggestionTab:    nextAction ? nextAction.tab    : opMeta.suggestionTab,
                                            nextSuggestionReason: nextAction?.reason ?? null,
                                        },
                                        timestamp: new Date().toLocaleTimeString()
                                    });

                                    // P5: After the edit, ensure the canvas shows a valid frame.
                                    // If the current time now falls in a gap (e.g. after silence
                                    // removal), quietly seek to the nearest clip start.
                                    // If playback was active when the edit started or if in auto mode,
                                    // keep playing seamlessly.
                                    setTimeout(() => {
                                        const ts = useTimelineStore.getState();
                                        const allMediaClips = ts.tracks
                                            ?.flatMap(t => t.clips || [])
                                            .filter(c => c.type !== 'text')
                                            .sort((a, b) => a.start - b.start) ?? [];
                                        const t = ts.currentTime;
                                        const inValidClip = allMediaClips.some(
                                            c => t >= c.start - 0.001 && t < c.start + c.duration + 0.001
                                        );
                                        if (!inValidClip && allMediaClips.length > 0) {
                                            // Playhead landed in a gap — snap to first clip start
                                            ts.seek(allMediaClips[0].start);
                                        } else {
                                            // Still in a valid clip; just re-render the current frame
                                            ts.playbackEngine?.renderOnce?.();
                                            ts.playbackEngine?.seek?.(t);
                                        }

                                        // Option A: keep playback paused after edit so user can review at their own pace without preview reload freezes
                                        const shouldResume = false;
                                        if (shouldResume && !ts.isPlaying) {
                                            ts.setIsPlaying(true);
                                        }
                                    }, 300);
                                }

                                // next_actions suggestion removed — TaskCompletionCard already shows the next step
                            } else {
                                useAIStore.getState().addLog({
                                    id: 'job-error-' + Date.now(),
                                    type: 'warning',
                                    message: result.message || 'Edit failed',
                                    timestamp: new Date().toLocaleTimeString()
                                });
                            }
                        }
                    }
                ],
                onError: {
                    target: 'idle',
                    actions: ({ context, event }) => {
                        console.error('[Workflow] Job failed:', event);
                        useAIStore.getState().setIsAnalyzing(false);

                        const errorMsg = event.error?.message || 'Unknown error occurred';

                        useAIStore.getState().addLog({
                            id: 'job-crash-' + Date.now(),
                            type: 'warning',
                            message: `Error: ${errorMsg}`,
                            timestamp: new Date().toLocaleTimeString()
                        });
                    }
                }
            },
            after: {
                [PROCESSING_TIMEOUT_MS]: {
                    target: 'idle',
                    actions: () => {
                        countMetric('ai.command.timeout', { phase: 'prompt' });
                        stopAutopilot(); // R91: no further Auto steps after the UI said it stopped.
                        trackEvent('ai_edit_timeout', { phase: 'prompt', timeout_ms: PROCESSING_TIMEOUT_MS });
                        console.error('[Workflow] Processing timed out after 65 minutes');
                        useAIStore.getState().setIsAnalyzing(false);
                        useAIStore.getState().addLog({
                            id: 'timeout-' + Date.now(),
                            type: 'warning',
                            message: '⏱ The operation took too long and was stopped. ' +
                                     'This can happen with very long videos. Please try again, ' +
                                     'or try a more specific request.',
                            timestamp: new Date().toLocaleTimeString()
                        });
                    }
                }
            }
        },

        clarifying: {
            on: {
                RESUME: {
                    target: 'resuming',
                    actions: ({ context, event }) => {
                        console.log('[Workflow] Resuming with answers:', event.answers);
                        useAIStore.getState().setIsAnalyzing(true);
                        context.initialHistoryLen = useTimelineStore.getState().past.length;
                        context.preJobFacts = timelineFacts(useTimelineStore.getState());
                    }
                },
                // If the user sends a NEW prompt while we are waiting for clarification,
                // treat it as "abandon this clarification and start fresh". Transition back
                // to idle so the next START event is accepted.
                CANCEL: {
                    target: 'idle',
                    actions: () => {
                        console.log('[Workflow] Clarification cancelled — returning to idle');
                        EventBus.emit(EVENT_TYPES.CLARIFICATION_PROVIDED, { cancelled: true });
                        useAIStore.getState().setIsAnalyzing(false);
                    }
                }
            }
        },

        resuming: {
            invoke: {
                src: fromPromise(async ({ input }) => {
                    const { jobId, originalIntent, answers } = input;
                    return await measureAICommand('clarification_answer',
                        () => editJobManager.resumeJob(jobId, originalIntent, answers));
                }),
                input: ({ context, event }) => ({
                    jobId: context.currentJobId,
                    originalIntent: context.lastResult.originalIntent,
                    answers: event.answers
                }),
                onDone: [
                    {
                        target: 'clarifying',
                        guard: ({ event }) => event.output.requiresClarification,
                        actions: ({ context, event }) => {
                            // Handle subsequent clarification loops if needed
                            // Same logic as before
                            context.lastResult = event.output;
                            useAIStore.getState().addLog({
                                id: 'clarification-' + Date.now(),
                                type: 'assistant',
                                message: event.output.message,
                                data: { questions: event.output.questions || [], jobId: event.output.jobId, clarificationActive: true }
                            });
                            useAIStore.getState().setIsAnalyzing(false);
                        }
                    },
                    {
                        target: 'completed',
                        actions: ({ context, event }) => {
                            // Same success logic
                            context.lastResult = event.output;
                            checkpointClarifiedProjectTask(event.output, false);
                            useAIStore.getState().setIsAnalyzing(false);

                            if (event.output.success) {
                                const stepsApplied = useTimelineStore.getState().past.length - context.initialHistoryLen;
                                const completedFacts = timelineFacts(useTimelineStore.getState());
                                const measuredImpact = editImpact(context.preJobFacts || null, completedFacts);
                                const completionMessage = `${measuredCompletionMessage(
                                    event.output.message,
                                    context.preJobFacts || null,
                                    completedFacts,
                                    event.output.responseLanguage || uiLanguage(),
                                )}${event.output.completionNotice || ''}`;
                                // R92: answers to a clarification are edits too; record them.
                                if (event.output.operation && event.output.operation !== 'chat') {
                                    useTimelineStore.getState().recordEdit?.(event.output.operation, {
                                        summary: completionMessage || null,
                                        reasons: event.output.reasons || null,
                                        description: getOperationMeta(event.output.operation)?.description || null,
                                        before: context.preJobFacts || null,
                                        after: completedFacts,
                                    });
                                }
                                useAIStore.getState().addLog({
                                    id: 'task-complete-' + Date.now(),
                                    type: 'task_complete',
                                    message: completionMessage,
                                    data: {
                                        jobId: event.output.jobId,
                                        stepsApplied,
                                        measuredImpact,
                                        preTaskHistoryLen: context.initialHistoryLen,
                                    }
                                });
                            } else {
                                useAIStore.getState().addLog({
                                    id: 'job-error-' + Date.now(),
                                    type: 'warning',
                                    message: event.output.message
                                });
                            }
                        }
                    }
                ],
                onError: {
                    target: 'idle',
                    actions: ({ context, event }) => {
                        useAIStore.getState().setIsAnalyzing(false);
                        useAIStore.getState().addLog({
                            id: 'resume-error-' + Date.now(),
                            type: 'warning',
                            message: `Error: ${event.error?.message}`
                        });
                    }
                }
            },
            after: {
                [PROCESSING_TIMEOUT_MS]: {
                    target: 'idle',
                    actions: () => {
                        countMetric('ai.command.timeout', { phase: 'clarification_answer' });
                        useAIStore.getState().setIsAnalyzing(false);
                        useAIStore.getState().addLog({
                            id: 'timeout-' + Date.now(),
                            type: 'warning',
                            message: '⏱ Operation timed out. Please try again.',
                            timestamp: new Date().toLocaleTimeString()
                        });
                    }
                }
            }
        },

        completed: {
            // Auto-transition back to idle after completion
            always: 'idle'
        }
    }
});

export class WorkflowController {
    constructor() {
        this.actor = createActor(workflowMachine);
        this.actor.start();

        // Subscribe to state changes for logging
        this.actor.subscribe(state => {
            const stateValue = typeof state.value === 'string'
                ? state.value
                : JSON.stringify(state.value);
            console.log(`[Workflow] State: ${stateValue}`);
        });

        // Also subscribe to job store for real-time updates
        useJobStore.subscribe((state) => {
            const activeJob = state.getActiveJob();
            if (activeJob) {
                console.log(`[Workflow] Job ${activeJob.id}: ${activeJob.state} (${activeJob.progress}%)`);
            }
        });
    }

    /**
     * Process a user prompt through the full pipeline
     * @param {string} prompt - User's edit request
     */
    processUserPrompt(prompt, { resumeProjectOutcomeId = null } = {}) {
        const request = promptText(prompt);
        if (!request) {
            console.warn('[Workflow] Empty or unreadable prompt ignored', { promptType: typeof prompt });
            return;
        }
        // R93: a request always edits the main edit, never a short being previewed.
        try { useTimelineStore.getState().exitShortPreview?.(); } catch (err) { console.error('[Workflow] could not end the short preview:', err); }

        const currentState = this.getState();

        // If waiting for clarification, treat this as "user abandoned it and wants
        // a fresh start". Cancel the stale job and transition the machine back to idle
        // so it can accept the new START event.
        if (currentState === 'clarifying') {
            console.warn('[Workflow] processUserPrompt called while clarifying — cancelling stale job');
            this.cancelCurrentJob();
            this.actor.send({ type: 'CANCEL' }); // transition clarifying → idle
        }

        // R91: an Auto run can outlive the 15 min UI limit (long podcast). A
        // prompt sent meanwhile would land inside its single undo step.
        if (isAutopilotRunning()) {
            useAIStore.getState().addLog({
                id: 'auto-busy-' + Date.now(),
                type: 'warning',
                message: 'Auto edit is still finishing its current step. Send this again when it is done.',
                timestamp: new Date().toLocaleTimeString(),
            });
            return;
        }

        // Prevent double-tap / double-call duplicates while already running.
        if (currentState === 'processing' || currentState === 'resuming') {
            console.warn('[Workflow] Already processing — ignoring duplicate processUserPrompt call');
            return;
        }

        // R176b: "make 3 TikToks under 60 s with captions in our colours" is a
        // GOAL, not one command: it becomes an agent run with checkable
        // criteria, whose plan waits for approval in the Shorts tab. Normal
        // mode on desktop only (the run UI is not on mobile yet, and Auto mode
        // keeps running its own playbook).
        // A saved multi-surface run resumes at its active step, rather than
        // being reparsed as a fresh one-command editor request.
        if (resumeProjectOutcomeId) {
            this._resumePlatformWorkflow(request, resumeProjectOutcomeId);
            return;
        }

        const goal = this._shortsGoalFor(request);
        if (goal) {
            this._startShortsRun(goal);
            return;
        }

        // Standalone visual assets belong in a background design workflow.
        // Explicit timeline placement/animation requests keep using the editor.
        const visualRequest = backgroundVisualRequest(request);
        if (visualRequest) {
            void createBackgroundVisual(visualRequest);
            return;
        }

        const platformPlan = planPlatformWorkflow(request);
        if (platformPlan) {
            this._startPlatformWorkflow(request, platformPlan);
            return;
        }

        const handoff = platformHandoffFor(request);
        if (handoff && typeof window !== 'undefined') {
            const ai = useAIStore.getState();
            ai.setIsAnalyzing(false);
            ai.addLog({ id: `roka-handoff-${Date.now()}`, type: 'assistant', message: handoff.message, timestamp: new Date().toLocaleTimeString() });
            const url = new URL(handoff.path, window.location.origin);
            url.searchParams.set(handoff.param, handoff.value);
            if (handoff.requestParam) url.searchParams.set(handoff.requestParam, request.slice(0, 500));
            if (handoff.path === '/planner') {
                const projectId = useTimelineStore.getState().projectId;
                if (projectId) url.searchParams.set('rokaProjectId', projectId);
            }
            if (handoff.fromEditor) {
                url.searchParams.set('rokaSource', 'editor');
                const projectId = useTimelineStore.getState().projectId;
                if (projectId) url.searchParams.set('rokaProjectId', projectId);
            }
            window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: `${url.pathname}${url.search}` } }));
            return;
        }

        this.actor.send({ type: 'START', prompt: request, resumeProjectOutcomeId });
    }

    async _resumePlatformWorkflow(prompt, runId) {
        try {
            const store = (await import('../store/useProjectOutcomeRunStore.js')).default;
            const loaded = store.getState().run?.id === runId ? { run: store.getState().run } : await store.getState().loadById(runId);
            const run = loaded?.run;
            if (run?.executionPlan?.steps?.length) {
                const step = run.executionPlan.steps.find(item => item.status === 'running' || item.status === 'blocked')
                    || run.executionPlan.steps.find(item => item.status === 'queued');
                if (!step) return;
                await store.getState().updatePlatformStep(step.id, 'running');
                await store.getState().update({ status: 'finding', stage: step.domain, currentDomain: step.domain,
                    currentActivity: step.label, stopReason: null, retrySafe: false });
                const isLocalStep = ['editing', 'motion', 'export'].includes(step.domain);
                if (isLocalStep && typeof window !== 'undefined' && window.location.pathname.startsWith('/editor')) {
                    this.actor.send({ type: 'START', prompt: platformStepPrompt(step, run) || prompt, platformWorkflowRunId: runId });
                    return;
                }
                if (!navigateToPlatformStep(store.getState().run, step)) throw new Error(`Could not reopen ${step.domain.replace('_', ' ')}.`);
                return;
            }
            this.actor.send({ type: 'START', prompt, resumeProjectOutcomeId: runId });
        } catch (error) {
            console.error('[Workflow] saved platform task could not resume:', error);
            useAIStore.getState().addLog({ id: `platform-resume-${Date.now()}`, type: 'warning',
                message: error.message || 'The saved task could not resume. Review its current step and try again.', timestamp: new Date().toLocaleTimeString() });
        }
    }

    async _startPlatformWorkflow(request, executionPlan) {
        const ai = useAIStore.getState();
        const log = (type, message) => ai.addLog({ id: `platform-workflow-${Date.now()}`, type, message, timestamp: new Date().toLocaleTimeString() });
        try {
            const projectId = useTimelineStore.getState().projectId;
            const store = (await import('../store/useProjectOutcomeRunStore.js')).default;
            const created = await store.getState().start(request.trim().slice(0, 1200), projectId, executionPlan);
            if (!created.ok || !created.run?.id) {
                log('warning', `I found a multi-part request, but could not save it as a resumable task${created.error ? `: ${created.error}` : '.'} Save the current project and try again.`);
                return;
            }
            const first = executionPlan.steps[0];
            await store.getState().updatePlatformStep(first.id, 'running');
            await store.getState().update({ status: 'finding', stage: first.domain, currentDomain: first.domain,
                currentActivity: first.label, progress: 0, retrySafe: false, stopReason: null });
            log('assistant', `I’ve split this into ${executionPlan.steps.length} connected steps: ${executionPlan.summary}. I’ll carry the same task across each workspace and pause if a step needs your approval or is blocked.`);
            if (['editing', 'motion'].includes(first.domain)) {
                this.actor.send({ type: 'START', prompt: first.prompt, platformWorkflowRunId: created.run.id });
                return;
            }
            const routed = navigateToPlatformStep(store.getState().run, first);
            if (!routed) {
                const { blockPlatformWorkflowStep } = await import('./runs/platformWorkflowRuntime.js');
                await blockPlatformWorkflowStep(created.run.id, first.id, `Could not open ${first.domain.replace('_', ' ')}.`);
                log('warning', `The task is saved, but I couldn’t open ${first.domain.replace('_', ' ')}. You can resume it from ROKA tasks.`);
            }
        } catch (error) {
            console.error('[Workflow] cross-platform task could not start:', error);
            log('warning', 'I couldn’t start the multi-step task. The request is still here; try again after the project is ready.');
        }
    }

    /** The shorts goal a prompt asks for, or null when it should run as a normal edit. */
    _shortsGoalFor(prompt) {
        try {
            const st = useTimelineStore.getState();
            if (st.editingMode === 'auto' || isQuestion(prompt)) return null;
            // R181: phones run goals too (the Shorts tab of the bottom sheet
            // shows the run card), except inside the guided creation flow,
            // which drives its own steps.
            if (typeof window !== 'undefined' && window.innerWidth < 768 && useMobileFlowStore.getState().active) return null;
            const total = (st.tracks || []).reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
            if (total < 10) return null; // the command explains "too short" better than a plan would
            return parseShortsGoal(prompt, { defaultCount: autoShortCount(total) });
        } catch (err) {
            console.error('[Workflow] shorts goal check failed; running as a normal edit:', err);
            return null;
        }
    }

    async _startShortsRun(goal) {
        const ai = useAIStore.getState();
        const log = (type, message) => ai.addLog({ id: `agent-run-${Date.now()}`, type, message, timestamp: new Date().toLocaleTimeString() });
        try {
            ai.setIsAnalyzing(false);
            const { getUserPlanDirect } = await import('../hooks/useUserPlan.js');
            if ((await getUserPlanDirect()) === 'free') {
                EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, { reason: 'paid_feature', feature: 'shorts', upgradeRequired: 'creator',
                    message: 'AI Shorts repurposing is available on Creator and Pro plans.' });
                return;
            }
            // R179: scheduling the shorts is social publishing, Pro only (R167).
            if (goal.kind === 'shorts_to_posts' && (await getUserPlanDirect()) !== 'pro') {
                EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, { reason: 'paid_feature', feature: 'social', upgradeRequired: 'pro',
                    message: 'Scheduling posts is available on Pro. Ask for the shorts alone to make them on your plan.' });
                return;
            }
            const { default: useAgentRunStore } = await import('../store/useAgentRunStore.js');
            const res = await useAgentRunStore.getState().start({ goal });
            if (!res?.ok) { log('warning', useAgentRunStore.getState().error || 'The shorts run could not start.'); return; }
            // Show the run card: the Shorts tab, opened as a sheet on a phone.
            if (ai.requestPanel) ai.requestPanel('shorts'); else ai.setActiveTab?.('shorts');
            const c = goal.criteria || {};
            const wants = [
                c.count ? `${c.count} short${c.count === 1 ? '' : 's'}` : null,
                c.maxSeconds ? `under ${c.maxSeconds} s` : null,
                c.captions === true ? 'captions on' : c.captions === false ? 'no captions' : null,
                c.brand ? 'your brand colours' : null,
            ].filter(Boolean);
            log('assistant', goal.kind === 'shorts_to_posts'
                ? `I drafted a plan in the Shorts tab${wants.length ? ` (${wants.join(', ')})` : ''}. Approve it there and I'll find the passages; you keep or drop each one, I finish the kept ones, then I show you the whole schedule (times and copy) to approve once before anything is exported or scheduled.`
                : `I drafted a plan in the Shorts tab${wants.length ? ` (${wants.join(', ')})` : ''}. Approve it there and I'll find the passages; you keep or drop each one, then I finish the kept ones and check them against what you asked.`);
        } catch (err) {
            console.error('[Workflow] could not start the shorts run:', err);
            log('warning', 'The shorts run could not start. Try again from the Shorts tab.');
        }
    }

    /**
     * Submit clarification answers to resume a suspended job
     * @param {object} answers - Map of parameter keys to values
     */
    submitClarification(answers) {
        EventBus.emit(EVENT_TYPES.CLARIFICATION_PROVIDED, {});
        if (this.getState() !== 'clarifying') {
            console.warn('[Workflow] Not in clarifying state, ignoring answers');
            return;
        }
        const run = import('../store/useProjectOutcomeRunStore.js').then(({ default: store }) => {
            const current = store.getState().run;
            if (current?.status === 'blocked' && current.stage === 'clarification') {
                return store.getState().update({ status: 'finding', stage: 'apply', stopReason: null, retrySafe: false });
            }
            return null;
        }).catch(error => console.error('[Workflow] could not resume the persisted project task:', error));
        void run;
        this.actor.send({ type: 'RESUME', answers });
    }

    cancelClarification() {
        if (this.getState() !== 'clarifying') return false;
        this.cancelCurrentJob();
        this.actor.send({ type: 'CANCEL' });
        return true;
    }

    /** Resume only the commands left by the verified-edit executor. */
    async resumeBlockedProjectOutcome() {
        const [{ default: outcomeStore }, { getResumableJob }, { VideoEditorTools }] = await Promise.all([
            import('../store/useProjectOutcomeRunStore.js'),
            import('./longFormJobMemory.js'),
            import('./VideoEditorTools.js'),
        ]);
        const store = outcomeStore.getState();
        const run = store.run;
        const projectId = useTimelineStore.getState().projectId;
        if (!run || run.projectId !== projectId || !['blocked', 'interrupted'].includes(run.status)
            || run.stage === 'clarification') {
            return { success: false, message: 'There is no saved edit step to resume for this project.' };
        }

        if (!getResumableJob(projectId) && run.retrySafe) {
            this.processUserPrompt(run.goal.request, { resumeProjectOutcomeId: run.id });
            return { success: true, message: 'Retrying the saved request from its persisted task.' };
        }
        if (!getResumableJob(projectId)) return { success: false, message: 'This task may have already changed the timeline. Review it before continuing.' };

        await store.update({ status: 'finding', stage: 'apply', progress: Math.max(1, run.progress || 0),
            stopReason: null, retrySafe: false, currentDomain: 'editing', currentActivity: 'Resuming the remaining edit steps' });
        const unsubscribe = EventBus.on(EVENT_TYPES.EDIT_STEP, event => {
            if (!event?.jobId || !Number.isFinite(Number(event.index))) return;
            outcomeStore.getState().recordActivity({ ...event, domain: activityDomain(event.action) })
                .catch(error => console.error('[Workflow] resumed edit activity checkpoint failed:', error));
        });
        try {
            const result = await new VideoEditorTools().resumeFailedJob();
            const latest = outcomeStore.getState().run;
            if (!latest || latest.id !== run.id) return result;
            await outcomeStore.getState().update(result?.success
                ? { status: 'done', stage: 'complete', progress: 100, currentActivity: null,
                    result: { message: result.message || null, operation: 'resume_failed_job' }, stopReason: null, retrySafe: false }
                : { status: 'blocked', stage: 'blocked', currentActivity: null,
                    stopReason: result?.message || 'The remaining edit steps could not be resumed.', retrySafe: false });
            return result;
        } catch (error) {
            const latest = outcomeStore.getState().run;
            if (latest?.id === run.id) await outcomeStore.getState().update({ status: 'blocked', stage: 'blocked',
                currentActivity: null, stopReason: error.message || 'The remaining edit steps could not be resumed.', retrySafe: false });
            return { success: false, message: error.message || 'The remaining edit steps could not be resumed.' };
        } finally {
            unsubscribe();
        }
    }

    /**
     * Cancel the current job
     */
    cancelCurrentJob() {
        stopAutopilot(); // R91: Stop also ends an Auto run after the current step.
        const activeJob = useJobStore.getState().getActiveJob();
        if (activeJob && !TERMINAL_STATES.includes(activeJob.state)) {
            editJobManager.cancelJob(activeJob.id);
        }
    }

    /**
     * Get current workflow state
     */
    getState() {
        return this.actor.getSnapshot().value;
    }

    /**
     * Check if currently processing
     */
    isProcessing() {
        const state = this.getState();
        return state === 'processing' || state === 'resuming';
    }

    // Legacy methods for backward compatibility
    approvePlan() {
        console.warn('[Workflow] approvePlan() is deprecated in V2 pipeline - edits execute automatically');
    }

    rejectPlan() {
        this.cancelCurrentJob();
    }
}

// Singleton instance
export const workflowController = new WorkflowController();
export default WorkflowController;
