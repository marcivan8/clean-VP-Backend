import { buildRecap, timelineFacts, hasMeasuredTimelineChange } from './EditRecap.js'; // R92 round B
import { createJobActor, mapStateToJobState, isTerminalState } from './JobStateMachine.js';
import { IntentParser } from './IntentParser.js';
import { EditPlanner } from './EditPlanner.js';
import { CommandCompiler } from './CommandCompiler.js';
import { executeVerifiedEdit } from './executeVerifiedEdit.js';
import { formatTimelineCutReview } from './timelineCutReview.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { AgentFeedbackService } from './AgentFeedbackService.js';
import useJobStore from '../store/useJobStore.js';
import { transcriptionManager } from './TranscriptionManager.js';
import { editSessionMemory } from './EditSessionMemory.js';
import useAIStore from '../store/useAIStore.js';
import { EventBus, EVENT_TYPES } from './EventBus.js';
import { shouldPlanFirst, timelineLength } from './planFirst.js';
import { uiLanguage } from '../utils/uiLanguage.js';
import { estimatePlanDuration, presentPlanSteps, selectPlanSteps } from './planApproval.js';

// Same breakpoint as hooks/useDeviceType.js (mobile < 768px).
const isMobileViewport = () =>
    typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth < 768;

const logStep = (message) => {
    const text = String(message || '');
    const french = uiLanguage() === 'fr';
    const count = text.match(/(\d+)/)?.[1];
    const operations = text.match(/Executing (\d+) operation\(s\)/i);
    const localized = french ? (
        /Planning edits/i.test(text) ? 'Préparation du montage…'
            : /Auto mode: applying without asking/i.test(text) ? 'Mode automatique : application du montage…'
                : /Waiting for your approval/i.test(text) ? 'En attente de votre approbation…'
                    : /Approved — starting execution/i.test(text) ? 'Approuvé : démarrage du montage…'
                        : /Plan ready/i.test(text) ? `Plan prêt : ${count || 0} étape(s) à appliquer`
                            : operations ? `Application de ${operations[1]} opération(s)…`
                                : /Verifying edits/i.test(text) ? 'Vérification du montage…' : text
    ) : text;
    useAIStore.getState().addLog({
    id: `step-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
    type: 'step',
    message: localized,
    timestamp: new Date().toLocaleTimeString()
    });
};

/**
 * EditJobManager — Fixed + Enhanced Version
 *
 * Original fixes:
 * 1. ValidationService.validate() is async — always await it
 * 2. CommandCompiler confidence check — force HIGH when plan is valid
 *
 * New:
 * 4. Uses TranscriptionManager cached analysis — skips ContentAnalyzer if ready
 * 5. Records edits to EditSessionMemory for conversational follow-ups
 * 6. Handles 'query_session_summary' intent without running the pipeline
 * 7. Generates pre-execution brief for plans with > 3 steps
 */
export class EditJobManager {
    constructor() {
        this.activeActors = new Map();
        this.abortControllers = new Map();
        // R91: jobs started by Auto mode skip the plan approval gate. The
        // caller removes the id once the job settled (cleanup() runs before).
        this.autoApproveJobs = new Set();
    }

    /**
     * @param {string} userPrompt
     * @param {{autoApprove?: boolean}} [options] R91: Auto mode (StyleAutopilot)
     *   runs each playbook step without the plan approval dialog. Normal
     *   prompts never pass it.
     */
    async processEditRequest(userPrompt, options = {}) {
        const store = useJobStore.getState();
        const jobId = store.createJob(userPrompt);
        if (options?.autoApprove) this.autoApproveJobs.add(jobId);
        console.log(`[EditJobManager] Starting job: ${jobId}`);

        const abortController = new AbortController();
        this.abortControllers.set(jobId, abortController);

        const actor = createJobActor(jobId, userPrompt, (update) => {
            const jobState = mapStateToJobState(update.state.toLowerCase());
            if (!jobState) return;   // unmapped state — never fall back to IDLE
            store.transitionTo(jobId, jobState, {
                progress: update.progress,
                error: update.error,
            });
            if (update.intent) store.setJobIntent(jobId, update.intent);
            if (update.plan) store.setJobPlan(jobId, update.plan);
        });

        this.activeActors.set(jobId, actor);
        actor.start();

        try {
            actor.send({ type: 'START', jobId, userPrompt });

            console.log('[EditJobManager] Parsing intent...');
            const intentResult = await IntentParser.parse(userPrompt, abortController.signal);

            if (options.commandParameters && typeof options.commandParameters === 'object') {
                intentResult.parameters = {
                    ...(intentResult.parameters || {}),
                    ...options.commandParameters,
                };
            }

            if (abortController.signal.aborted) throw new Error('Cancelled by user');

            // ── Session summary query — no pipeline needed ─────────────────────
            if (intentResult.operation === 'query_session_summary') {
                actor.send({ type: 'PLAN_GENERATED', plan: { plan_id: jobId, steps: [] } });
                actor.send({ type: 'EXECUTION_COMPLETE', result: { success: true } });
                actor.send({ type: 'VALIDATION_COMPLETE', result: { success: true } });
                // R92: the saved ledger (what / why / impact), not the
                // in-memory "Planning: <op>" list that was lost on reload.
                const recapState = useTimelineStore.getState();
                const ledger = recapState.editHistory || [];
                return {
                    success: true,
                    jobId,
                    message: ledger.length
                        ? buildRecap(ledger, { style: recapState.editingStyle, facts: timelineFacts(recapState) })
                        : editSessionMemory.getSummary(),
                    suggestions: ['Continue editing', 'Undo the last change', 'Export the video'],
                };
            }

            // ── Conversational Chat — no pipeline needed ───────────────────────
            if (intentResult.operation === 'chat') {
                actor.send({ type: 'PLAN_GENERATED', plan: { plan_id: jobId, steps: [] } });
                actor.send({ type: 'EXECUTION_COMPLETE', result: { success: true } });
                actor.send({ type: 'VALIDATION_COMPLETE', result: { success: true } });
                return {
                    success: true,
                    jobId,
                    operation: 'chat',
                    message: intentResult.message,
                    commandSuggestions: intentResult.commandSuggestions || [],
                    suggestions: [],
                };
            }

            if (intentResult.needs_clarification) {
                actor.send({ type: 'CLARIFICATION_NEEDED', message: intentResult.reason });
                return {
                    success: false,
                    jobId,
                    message: intentResult.reason,
                    requiresClarification: true,
                    originalIntent: intentResult,
                };
            }


            // ── organize_clips — bypass EditPlanner ─────────────────────────────
            // EditPlanner sees "0 clips on timeline" and generates a chat step
            // ("The timeline has no clips") instead of the STORE command.
            // organize_clips is deterministic — no planning needed. Skip the LLM
            // and directly inject a synthetic one-step plan.
            if (intentResult.operation === 'organize_clips') {
                actor.send({ type: 'INTENT_PARSED', intent: intentResult });
                const syntheticPlan = {
                    plan_id: jobId,
                    operation: 'organize_clips',
                    steps: [{
                        step_id:  `step_organize_${Date.now()}`,
                        action:   'organize_clips',
                        reason:   'Place bin assets onto the timeline and semantically order them.',
                        targets:  [],
                        parameters: {},
                    }],
                };
                actor.send({ type: 'PLAN_GENERATED', plan: syntheticPlan });
                return await this.runPipeline(jobId, { ...intentResult, _syntheticPlan: syntheticPlan }, abortController, actor);
            }

            // ── virtual_multicam — bypass EditPlanner ──────────────────────────
            // Like organize_clips, this is a deterministic operation. EditPlanner
            // would see the timeline and produce a generic step — bypass it with a
            // pre-built synthetic plan so it routes directly to MediaExecutionEngine.
            if (intentResult.operation === 'virtual_multicam') {
                actor.send({ type: 'INTENT_PARSED', intent: intentResult });
                const syntheticPlan = {
                    plan_id:   jobId,
                    operation: 'virtual_multicam',
                    steps: [{
                        step_id:    `step_vm_${Date.now()}`,
                        action:     'virtual_multicam',
                        reason:     'Create virtual multicam angles from diarized interview footage.',
                        targets:    [],
                        parameters: intentResult.parameters || {},
                    }],
                };
                actor.send({ type: 'PLAN_GENERATED', plan: syntheticPlan });
                return await this.runPipeline(jobId, { ...intentResult, _syntheticPlan: syntheticPlan }, abortController, actor);
            }

            actor.send({ type: 'INTENT_PARSED', intent: intentResult });
            return await this.runPipeline(jobId, intentResult, abortController, actor);

        } catch (error) {
            console.error(`[EditJobManager] Job ${jobId} failed:`, error);
            const a = this.activeActors.get(jobId);
            if (a) a.send({ type: 'ERROR', error: error.message });
            return { success: false, jobId, message: error.message };
        } finally {
            this.cleanup(jobId);
        }
    }

    async resumeJob(jobId, originalIntent, clarificationAnswers) {
        console.log(`[EditJobManager] Resuming job ${jobId}`);

        let updatedIntent;
        const store = useJobStore.getState();
        const abortController = new AbortController();
        this.abortControllers.set(jobId, abortController);

        // If the original intent was missing an operation (e.g. spaCy returned clarification_required early)
        if (!originalIntent.operation || !originalIntent.intent) {
            console.log('[EditJobManager] Re-parsing intent with clarification answers...');
            const combinedPrompt = `${originalIntent.originalPrompt || ''}. Clarification answers: ${JSON.stringify(clarificationAnswers)}`;
            
            try {
                const reParsedIntent = await IntentParser.parse(combinedPrompt, abortController.signal);
                if (reParsedIntent.needs_clarification) {
                    return {
                        success: false,
                        jobId,
                        message: reParsedIntent.reason,
                        requiresClarification: true,
                        originalIntent: reParsedIntent,
                    };
                }
                updatedIntent = {
                    ...reParsedIntent,
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false
                };
            } catch (err) {
                console.error(`[EditJobManager] Re-parsing failed:`, err);
                return { success: false, jobId, message: err.message };
            }
        } else {
            updatedIntent = {
                ...originalIntent,
                confidence: 'HIGH',
                parameters: { ...(originalIntent.parameters || {}), ...(originalIntent.constraints || {}), ...clarificationAnswers },
                constraints: { ...(originalIntent.constraints || {}), ...clarificationAnswers },
                missingParameters: [],
                needs_clarification: false,
            };
        }

        // Retire the actor from the pre-clarification round before standing up
        // its replacement, so only one actor ever drives this job's state.
        this._retireActor(jobId);

        const actor = createJobActor(jobId, updatedIntent.intent || 'Resumed Job', (update) => {
            const jobState = mapStateToJobState(update.state.toLowerCase());
            if (!jobState) return;   // unmapped state — never fall back to IDLE
            store.transitionTo(jobId, jobState, { progress: update.progress, error: update.error });
        });

        this.activeActors.set(jobId, actor);
        actor.start();

        try {
            actor.send({ type: 'START', jobId, userPrompt: updatedIntent.intent });
            actor.send({ type: 'INTENT_PARSED', intent: updatedIntent });
            return await this.runPipeline(jobId, updatedIntent, abortController, actor);
        } catch (error) {
            console.error(`[EditJobManager] Resumed job ${jobId} failed:`, error);
            return { success: false, jobId, message: error.message };
        } finally {
            this.cleanup(jobId);
        }
    }

    async runPipeline(jobId, intentResult, abortController, actor) {
        if (!actor) actor = this.activeActors.get(jobId);
        const store = useJobStore.getState();

        // ── FIX 4: Inject cached analysis from TranscriptionManager ───────────
        // If transcription + analysis already ran in the background (triggered on
        // file upload), we skip the ContentAnalyzer call inside EditPlanner by
        // attaching the cached result to the intent object. EditPlanner reads
        // intent._cachedAnalysis before calling ContentAnalyzer.
        const cachedAnalysis = transcriptionManager.getCachedAnalysis();
        if (cachedAnalysis) {
            console.log('[EditJobManager] Using pre-cached analysis — skipping ContentAnalyzer call');
            intentResult = { ...intentResult, _cachedAnalysis: cachedAnalysis };
        }

        // ── Generate Plan ─────────────────────────────────────────────────────
        logStep('Planning edits…');
        let planResult;

        if (intentResult._syntheticPlan) {
            // Bypass EditPlanner — caller already injected a pre-built plan
            console.log('[EditJobManager] Using synthetic plan (bypassing EditPlanner)');
            planResult = { success: true, plan: intentResult._syntheticPlan };
        } else {
            console.log('[EditJobManager] Generating plan...');
            planResult = await EditPlanner.generatePlan(intentResult, abortController.signal);
        }

        if (abortController.signal.aborted) throw new Error('Cancelled by user');

        if (planResult.status === 'clarification_needed') {
            return {
                success: false,
                jobId,
                message: planResult.message || 'Need more information to proceed.',
                requiresClarification: true,
                questions: planResult.questions,
                originalIntent: planResult.originalIntent,
            };
        }

        if (!planResult.success) {
            actor.send({ type: 'ERROR', error: planResult.error || 'Failed to generate plan' });
            return { success: false, jobId, message: planResult.error || 'Could not generate an edit plan.' };
        }

        actor.send({ type: 'PLAN_GENERATED', plan: planResult.plan });

        // ── Approval gate ─────────────────────────────────────────────────────
        // If the plan is marked requiresApproval, pause and wait for the user to
        // confirm before executing. ROKA plan approvals are rendered once, as
        // an inline checklist in ReasoningPanel, on both desktop and mobile.
        // Legacy approvals without a plan still use ApprovalDialog / the mobile
        // sheet, so the video remains visible while an edit plan is reviewed.
        const planFirst = !planResult.plan?.requiresApproval
            && shouldPlanFirst(intentResult.operation, isMobileViewport());
        // R91: Auto mode already chose to run the whole playbook (one undo).
        const autoApproved = this.autoApproveJobs.has(jobId);
        if (autoApproved && (planResult.plan?.requiresApproval || planFirst)) {
            logStep('Auto mode: applying without asking');
        }
        if (!autoApproved && (planResult.plan?.requiresApproval || planFirst)) {
            logStep('Waiting for your approval…');
            useAIStore.getState().setIsAnalyzing(false); // stop spinner while waiting

            const approvalSteps = presentPlanSteps(planResult.plan.steps || [], uiLanguage());
            const stepLines = approvalSteps.map(s => `• ${s.label}${s.detail ? ` — ${s.detail}` : ''}`).join('\n');

            EventBus.emit(EVENT_TYPES.APPROVAL_REQUIRED, {
                jobId,
                kind: planFirst ? 'plan_first' : 'plan_approval',
                operation: intentResult.operation || null,
                currentLength: timelineLength(useTimelineStore.getState().tracks),
                estimatedDuration: estimatePlanDuration(planResult.plan.steps || [], timelineLength(useTimelineStore.getState().tracks)),
                title: 'Approve AI Edit Plan',
                description: planResult.plan.approvalMessage ||
                    `The AI wants to make ${planResult.plan.step_count} edit(s) to your timeline.`,
                ...(approvalSteps.length ? { planSteps: approvalSteps } : {}),
                actions: stepLines || null,
                reasons: ['These changes will modify your timeline. You can undo afterwards.'],
            });

            const approvalDecision = await new Promise((resolve) => {
                const done = (value) => {
                    unsubGrant(); unsubDeny();
                    abortController.signal.removeEventListener('abort', onAbort);
                    resolve(value);
                };
                const unsubGrant = EventBus.on(EVENT_TYPES.APPROVAL_GRANTED, (payload) => {
                    if (payload?.jobId === jobId) done(payload);
                });
                const unsubDeny = EventBus.on(EVENT_TYPES.APPROVAL_DENIED, ({ jobId: id }) => {
                    if (id === jobId) done(false);
                });
                // Stop pressed while the plan is on screen: don't wait forever.
                const onAbort = () => done(false);
                abortController.signal.addEventListener('abort', onAbort);
            });

            useAIStore.getState().setIsAnalyzing(true); // resume spinner after decision

            if (!approvalDecision) {
                return {
                    success: false,
                    jobId,
                    operation: 'chat',
                    message: 'Edit plan cancelled. Let me know if you want a different approach.',
                };
            }

            // A user can remove individual actions from the approval plan. Compile
            // and execute only the checked steps; never silently restore omitted ones.
            if (Array.isArray(approvalDecision.selectedStepIds)) {
                const selectedPlan = selectPlanSteps(planResult.plan, approvalDecision.selectedStepIds);
                if (!selectedPlan.steps.length) {
                    return { success: false, jobId, operation: 'chat', message: 'No edit steps were selected.' };
                }
                planResult = { ...planResult, plan: selectedPlan };
                actor.send({ type: 'PLAN_GENERATED', plan: selectedPlan });
            }

            logStep('Approved — starting execution…');
        }

        // ── Record to session memory (before execution) ───────────────────────
        editSessionMemory.recordEdit(
            jobId,
            intentResult.operation,
            `Planning: ${intentResult.operation}`,
            planResult.plan.steps || []
        );

        // ── Pre-execution brief for sizeable plans ────────────────────────────
        let preExecutionBrief = null;
        if ((planResult.plan.steps || []).length > 3) {
            preExecutionBrief = AgentFeedbackService.generatePreExecutionBrief(
                planResult.plan,
                cachedAnalysis
            );
        }

        // ── Compile Commands ──────────────────────────────────────────────────
        logStep(`Plan ready — ${(planResult.plan.steps || []).length} step(s) queued`);
        console.log('[EditJobManager] Compiling commands...');

        // FIX 2 (original): Override intent confidence to HIGH when plan is valid
        // so CommandCompiler's confidence gate doesn't block MEDIUM-confidence intents.
        const planForCompilation = {
            ...planResult.plan,
            intent: intentResult.confidence === 'HIGH'
                ? intentResult
                : { ...intentResult, confidence: 'HIGH' },
        };

        const compileResult = CommandCompiler.compile(planForCompilation, useTimelineStore.getState());

        if (!compileResult.success && compileResult.commands.length === 0) {
            actor.send({ type: 'ERROR', error: compileResult.error });
            return { success: false, jobId, message: compileResult.error || 'Could not compile edit commands.' };
        }

        actor.send({ type: 'COMMANDS_COMPILED', commands: compileResult.commands });

        // ── Execute Commands ──────────────────────────────────────────────────
        const preExecutionFacts = timelineFacts(useTimelineStore.getState());
        logStep(`Executing ${compileResult.commands.length} operation(s)…`);
        console.log(`[EditJobManager] Executing ${compileResult.commands.length} commands...`);
        const verifiedEdit = await executeVerifiedEdit(
            compileResult.commands,
            planForCompilation,
            {
                onProgress: (progress) => actor.send({ type: 'PROGRESS', progress }),
                signal: abortController.signal,
            }
        );
        const executionResult = verifiedEdit.execution || { success: false, error: verifiedEdit.error, results: verifiedEdit.results };

        if (abortController.signal.aborted) throw new Error('Cancelled by user');

        if (!verifiedEdit.success) {
            actor.send({ type: 'ERROR', error: executionResult.error });
            return {
                success: false,
                jobId,
                message: verifiedEdit.error || executionResult.error || 'Edit execution failed.',
                details: executionResult.results,
                ...(verifiedEdit.validation ? { validation: verifiedEdit.validation } : {}),
                ...(verifiedEdit.partialResult ? { partialResult: true } : {}),
            };
        }

        actor.send({ type: 'EXECUTION_COMPLETE', result: executionResult });

        // ── Validate Results ──────────────────────────────────────────────────
        logStep('Verifying edits…');
        console.log('[EditJobManager] Validating results...');

        // FIX 1 (original): ValidationService.validate() is ASYNC — must await
        const validationResult = verifiedEdit.validation;

        if (!validationResult.success) {
            actor.send({ type: 'VALIDATION_FAILED', error: validationResult.error, result: validationResult });
            return {
                success: false,
                jobId,
                message: validationResult.message || validationResult.error || 'The edit ran but did not pass verification.',
                details: executionResult.results,
                validation: validationResult,
                partialResult: true,
            };
        }

        // R11: a successful command result is not proof that the project
        // changed. Fail closed when an edit left every measured timeline item
        // untouched, so the UI cannot announce success for a no-op.
        const postExecutionFacts = timelineFacts(useTimelineStore.getState());
        if (!hasMeasuredTimelineChange(preExecutionFacts, postExecutionFacts)) {
            const message = uiLanguage() === 'fr'
                ? 'Aucun changement détecté dans le montage. La timeline est restée inchangée.'
                : 'No change made. The timeline was left unchanged.';
            actor.send({ type: 'ERROR', error: message });
            return {
                success: false,
                noChange: true,
                jobId,
                operation: intentResult.operation,
                message,
                details: executionResult.results,
                validation: validationResult,
            };
        }

        actor.send({ type: 'VALIDATION_COMPLETE', result: validationResult });

        // ── Mark as approved in session memory ───────────────────────────────
        editSessionMemory.approveEdit(jobId);

        // ── Generate Feedback ─────────────────────────────────────────────────
        const feedback = AgentFeedbackService.generateFeedback(
            intentResult,
            planResult.plan,
            executionResult,
            validationResult
        );

        const cutReviewNote = formatTimelineCutReview(verifiedEdit.editReview);

        store.setJobResult(jobId, { validation: validationResult, feedback });
        console.log(`[EditJobManager] Job ${jobId} completed successfully`);

        return {
            success: true,
            jobId,
            operation: intentResult.operation,   // ← WorkflowController needs this to emit per-op UI
            message: `${feedback.message || ''}${cutReviewNote}`,
            // R92: the plan's reasons become the "why" of the edit recap.
            reasons: (planResult.plan?.steps || []).map(st => st?.reason).filter(Boolean),
            suggestions: feedback.suggestions,
            details: executionResult.results,
            validation: validationResult,
            ...(verifiedEdit.editReview ? { editReview: verifiedEdit.editReview } : {}),
            preExecutionBrief, // UI can surface this before the next prompt if needed
        };
    }


    // R91: callers now `return await this.runPipeline(...)`. Without the
    // await, their finally ran this cleanup as soon as the promise was
    // returned and removed the abort controller while the pipeline was still
    // running, so Stop (cancelJob) could not abort a running silence or
    // caption job.
    cleanup(jobId) {
        // NOTE: deliberately does NOT stop the actor. Both call sites sit in a
        // `finally` that guards `return await this.runPipeline(...)` — in an async
        // function that finally executes as soon as the promise is RETURNED, not
        // when it settles, so the pipeline is typically still running here.
        // Stopping the actor at this point would silently drop every event the
        // rest of the pipeline still sends it. Stale actors are retired in
        // _retireActor(), at the one place a replacement is created.
        this.activeActors.delete(jobId);
        this.abortControllers.delete(jobId);
    }

    /**
     * Stop and discard any actor still attached to this jobId.
     *
     * An un-stopped actor keeps its store subscription alive. The
     * clarification-resume path builds a SECOND actor for a jobId that already
     * has one, so without this both would drive the same job's state — every
     * transition applied twice, and the stale actor able to contradict the live
     * one. Called only when we are about to replace the actor, which is the one
     * moment the old one is provably finished with.
     */
    _retireActor(jobId) {
        const stale = this.activeActors.get(jobId);
        if (!stale) return;
        try {
            stale.stop();
        } catch (err) {
            console.warn(`[EditJobManager] could not stop stale actor for ${jobId}:`, err.message);
        }
        this.activeActors.delete(jobId);
    }

    cancelJob(jobId) {
        const abortController = this.abortControllers.get(jobId);
        if (abortController) abortController.abort();
        const actor = this.activeActors.get(jobId);
        if (actor) actor.send({ type: 'CANCEL' });
        useJobStore.getState().cancelJob(jobId);
        console.log(`[EditJobManager] Job ${jobId} cancelled`);
        return true;
    }

    getActiveJobs() {
        return Array.from(this.activeActors.keys());
    }
}

export const editJobManager = new EditJobManager();
export default EditJobManager;
