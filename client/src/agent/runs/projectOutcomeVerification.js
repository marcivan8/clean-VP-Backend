/** Translate editor output into a truthful persisted outcome. */
export function projectOutcomeCompletion(output, { auto = false } = {}) {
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

    const partial = output?.success && auto && report?.status === 'partial';
    const reason = partial
        ? 'Auto applied only part of its playbook. Review the completed and skipped steps before continuing.'
        : output?.message || (output?.success
            ? `The task did not pass completion verification${auto ? ' (the Auto report is missing or incomplete)' : ''}.`
            : 'The request could not be completed.');
    return {
        status: 'blocked', stage: output?.requiresClarification ? 'clarification' : 'blocked',
        progress: 0, result: { message: output?.message || null, ...details },
        stopReason: reason, retrySafe: !partial && output?.partialResult !== true,
    };
}

export default projectOutcomeCompletion;
