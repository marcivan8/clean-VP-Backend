/** Translate editor output into a truthful persisted outcome. */
export function projectOutcomeCompletion(output, { auto = false } = {}) {
    const executionDetails = Array.isArray(output?.details) ? output.details : [];
    const hasApprovalCheckpoint = output?.requiresApproval === true || executionDetails.some(item =>
        item?.requiresApproval === true || item?.result?.requiresApproval === true);
    // Some outcomes must pause at a real UI approval point. In particular,
    // opening export settings is not the same as rendering a file: leave the
    // task resumable until IDELayout reports the actual export result.
    if (hasApprovalCheckpoint) {
        return {
            status: 'blocked', stage: 'approval', progress: 0,
            result: { message: output.message || executionDetails.find(item => item?.result?.requiresApproval)?.message || 'Waiting for your confirmation.' },
            stopReason: output.message || executionDetails.find(item => item?.result?.requiresApproval)?.message || 'Review the settings and confirm to continue.',
            retrySafe: true,
        };
    }
    const report = output?.details?.report || output?.report || null;
    const validation = output?.validation || null;
    const passed = auto ? report?.status === 'complete' : validation?.success === true;
    const details = {
        operation: output?.operation || null,
        validation,
        report,
    };

    if (output?.success && passed) {
        return {
            status: 'done', stage: 'complete', progress: 100,
            result: { message: output.message || null, ...details },
            stopReason: null, retrySafe: false,
        };
    }

    const partial = output?.partialResult === true
        || output?.execution?.partial === true
        || (output?.success && auto && report?.status === 'partial');
    const reason = partial
        ? 'Auto applied only part of its playbook. Review the completed and skipped steps before continuing.'
        : output?.message || (output?.success
            ? `The task did not pass completion verification${auto ? ' (the Auto report is missing or incomplete)' : ''}.`
            : 'The request could not be completed.');
    return {
        status: 'blocked', stage: output?.requiresClarification ? 'clarification' : 'blocked',
        progress: 0, result: { message: output?.message || null, ...details, partialResult: partial,
            remainingSteps: Number(output?.remainingSteps) || undefined },
        stopReason: reason, retrySafe: !partial && output?.partialResult !== true,
    };
}

export default projectOutcomeCompletion;
