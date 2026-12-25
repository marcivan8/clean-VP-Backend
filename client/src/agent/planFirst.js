/**
 * planFirst.js — which AI edits show a plan and wait for "Apply" first.
 *
 * Content-removing edits show what ROKA will do and wait for Apply on every
 * surface. Non-destructive edits apply immediately and remain undoable.
 *
 * Pure: no store, no DOM.
 */

export const PLAN_FIRST_OPERATIONS = Object.freeze([
    'silence_removal',
    'remove_filler_words',
    'remove_filler',
    'remove_repetition',
    'semantic_cut',
    'remove_speaker',
    'cut_source_range',
    'long_form_edit',
    'compound_clean_dynamic',
    'compound_clean_virtual_multicam',
]);

/** @returns {boolean} */
const REMOVING_ACTIONS = new Set([
    'silence_removal', 'remove_filler_words', 'remove_filler', 'remove_repetition',
    'remove_repeated_takes', 'semantic_cut', 'cut_segment', 'cut_source_range',
    'remove_speaker', 'remove_clip', 'trim_clip_start', 'trim_clip_end',
    'ripple_delete', 'long_form_edit', 'smart_cleanup', 'compound_clean_dynamic',
    'compound_clean_virtual_multicam', 'polish_short', 'auto_reel',
]);

/** Approval depends on what the generated plan will actually remove, not on
 * a broad operation label or the current device. */
export function planRemovesContent(plan) {
    return (plan?.steps || []).some(step => {
        const action = String(step?.action || '').toLowerCase();
        if (REMOVING_ACTIONS.has(action)) return true;
        if (action === 'apply_target_ranges' && /^(?:cut|remove|delete)$/i.test(String(step?.operation || ''))) return true;
        if (action === 'split_clip') return step?.removeContent === true;
        return false;
    });
}

export function shouldPlanFirst(planOrOperation) {
    if (planOrOperation && typeof planOrOperation === 'object') return planRemovesContent(planOrOperation);
    // Kept for older callers, but no longer gated by mobile/desktop.
    return typeof planOrOperation === 'string' && PLAN_FIRST_OPERATIONS.includes(planOrOperation);
}

/**
 * i18n keys (editor namespace, mobileRoka.*) for the plan sheet's bullet
 * lines. Written per operation on the client so the sheet is in the app's
 * language and never claims numbers we don't know before running it.
 */
const LINES = {
    silence_removal: ['planSilence'],
    remove_filler_words: ['planFillers'],
    remove_filler: ['planFillers'],
    remove_repetition: ['planRepetition'],
    semantic_cut: ['planCut'],
    cut_source_range: ['planCut'],
    remove_speaker: ['planSpeaker'],
    long_form_edit: ['planLongForm'],
    compound_clean_dynamic: ['planSilence', 'planZoom'],
    compound_clean_virtual_multicam: ['planSilence', 'planMulticam'],
};

export function planLineKeys(operation) {
    return LINES[operation] || ['planGeneric'];
}

/** "1:12" from seconds (for the "current length" line). */
export function formatLength(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** End of the last clip on any track, in seconds. */
export function timelineLength(tracks) {
    let end = 0;
    for (const t of Array.isArray(tracks) ? tracks : []) {
        for (const c of t?.clips || []) end = Math.max(end, (Number(c.start) || 0) + (Number(c.duration) || 0));
    }
    return end;
}
