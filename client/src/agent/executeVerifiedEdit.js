import { mediaExecutionEngine } from './MediaExecutionEngine.js';
import { ValidationService } from './ValidationService.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { isSilentNoop } from './editChangeCheck.js';
import { reviewChangedTimelineCuts } from './timelineCutReview.js';
import { saveResumableJob, clearResumableJob, remainingCommandsFrom } from './longFormJobMemory.js';
import { currentAutoRunId } from './autoRunContext.js';

const CUT_REVIEW_ACTIONS = new Set([
    'silence_removal', 'remove_filler_words', 'remove_repeated_takes', 'cut_segment', 'cutSegment',
    'cut_source_range', 'reorder_segment', 'reorderSegment', 'reorder_clips', 'organize_clips',
    'long_form_edit', 'longFormEdit', 'create_video_from_assets', 'smart_cleanup',
    'remove_repetition', 'removeRepetition', 'polish_short', 'repurpose_shorts', 'auto_reel',
    'trim_clip', 'trimClip', 'split_clip', 'splitClip', 'remove_clip', 'removeClip',
    'apply_storyboard', 'storyboard_video',
]);

/** Shared post-compile path for every edit surface. */
export async function executeVerifiedEdit(commands, plan, { signal = null, onProgress = null } = {}) {
    if (!Array.isArray(commands) || commands.length === 0) {
        return { success: false, error: 'The edit plan produced no executable operations.', results: [] };
    }
    const before = useTimelineStore.getState();
    const autoRunId = currentAutoRunId();
    const execution = await mediaExecutionEngine.execute(commands, onProgress, signal);
    if (!execution?.success) {
        const results = execution?.results || [];
        const remainingCommands = remainingCommandsFrom(commands, results);
        const projectId = useTimelineStore.getState().projectId;
        if (remainingCommands.length > 0) {
            saveResumableJob({
                projectId,
                planId: plan?.plan_id || plan?.id || null,
                remainingCommands,
                failedMessage: execution?.error || 'Edit execution failed.',
                totalSteps: commands.length,
                runId: autoRunId,
            });
        } else if (!autoRunId) clearResumableJob(projectId);
        return {
            success: false,
            error: execution?.error || 'Edit execution failed.',
            execution,
            results,
            partialResult: execution?.partial === true || Number(execution?.completedSteps) > 0,
            ...(remainingCommands.length ? { remainingSteps: remainingCommands.length } : {}),
        };
    }
    // R105: "done" over an unchanged project is the worst outcome a command can
    // have (R30). Every command reported success while nothing moved is now
    // said plainly instead of announced as done.
    if (isSilentNoop(commands, before, useTimelineStore.getState())) {
        console.warn('[executeVerifiedEdit] commands succeeded but the project did not change:', commands.map(c => c?.action || c?.operation));
        return {
            success: false,
            // A command that already explained itself ("no silences found",
            // "captions already there") keeps its own words.
            error: [execution?.message, ...(execution?.results || []).map(r => r?.message || r?.result?.message)]
                .find(m => typeof m === 'string' && /\b(no|nothing|none|already|aucun|aucune|rien|déjà)\b/i.test(m))
                || "I understood the request, but nothing in the project changed, so it was not applied. Try saying which clip or which moment, or select the clip first.",
            noChange: true,
            execution,
            results: execution.results || [],
            partialResult: false,
        };
    }
    const validation = await ValidationService.validate(plan, execution);
    if (!validation?.success) {
        if (!autoRunId) clearResumableJob(useTimelineStore.getState().projectId);
        return {
            success: false,
            error: validation?.message || validation?.error || 'The edit ran but did not pass verification.',
            execution,
            validation,
            results: execution.results || [],
            partialResult: true,
        };
    }
    // R201: take a bounded, read-only visual look at cuts introduced or moved
    // by this edit. Review failures are advisory and must never invalidate a
    // structurally valid edit or make Auto roll back the work.
    const shouldReviewCuts = commands.some(command => CUT_REVIEW_ACTIONS.has(String(command?.action || command?.operation || '')));
    const editReview = shouldReviewCuts
        ? await reviewChangedTimelineCuts({ beforeTracks: before.tracks || [], signal })
        : null;
    if (!autoRunId) clearResumableJob(useTimelineStore.getState().projectId);
    const reviewedExecution = editReview ? { ...execution, editReview } : execution;
    return { success: true, execution: reviewedExecution, validation, results: execution.results || [], ...(editReview ? { editReview } : {}) };
}
