const CUT_REVIEW_ACTIONS = new Set([
    // Explicit range cuts are already fully specified by the user. Structural
    // validation and command proof are sufficient; rendering frames and
    // waiting for vision adds latency without changing the requested result.
    'silence_removal', 'remove_filler_words', 'remove_repeated_takes',
    'reorder_segment', 'reorderSegment', 'reorder_clips', 'organize_clips',
    'long_form_edit', 'longFormEdit', 'create_video_from_assets', 'smart_cleanup',
    'remove_repetition', 'removeRepetition', 'polish_short', 'repurpose_shorts', 'auto_reel',
    'trim_clip', 'trimClip', 'split_clip', 'splitClip', 'remove_clip', 'removeClip',
    'apply_storyboard', 'storyboard_video',
]);

/** Whether an edit benefits from a visual review of newly introduced cuts. */
export function shouldReviewCutChanges(commands = []) {
    return Array.isArray(commands) && commands.some(command =>
        CUT_REVIEW_ACTIONS.has(String(command?.action || command?.operation || ''))
    );
}
