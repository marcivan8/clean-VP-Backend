'use strict';

const PARSE_INTENT_OPERATIONS = new Set([
    'split_clip', 'remove_clip', 'trim_clip', 'set_clip_speed', 'set_aspect_ratio',
    'silence_removal', 'remove_filler_words', 'export_video', 'undo_action', 'redo_action',
    'add_transition', 'add_filter', 'add_text_overlay', 'color_grade', 'adjust_volume',
    'mute_clip', 'add_clip', 'audio_denoise', 'normalize_audio', 'sync_clips_to_beat',
    'auto_captions', 'long_form_edit', 'analyze_structure', 'find_hook', 'remove_repetition',
    'build_from_rushes', 'create_video_from_assets', 'reorder_segment', 'rhythm_zoom', 'virtual_multicam',
    'split_speakers', 'organize_clips', 'compound_clean_dynamic', 'animate_automatically',
    'add_motion_component', 'design_scene', 'apply_motion_expression', 'set_track_matte',
    'set_layer_parent', 'set_vector_trim', 'apply_aesthetic_preset', 'compose_motion',
    'remove_background', 'chat',
]);

const PARSE_INTENT_KINDS = new Set([
    'edit', 'cut', 'apply_effect', 'export', 'creative_edit', 'optimize',
    'undo', 'redo', 'analyze', 'long_form_build', 'chat',
]);

/** Keep client-provided history as data, never as provider message roles. */
function sanitizeConversationHistory(history) {
    if (!Array.isArray(history)) return [];
    return history
        .filter(item => item && (item.role === 'user' || item.role === 'assistant')
            && typeof item.content === 'string' && item.content.trim())
        .slice(-10)
        .map(item => ({ role: item.role, content: item.content.trim().slice(0, 2000) }));
}

/** Validate model-proposed intent before it enters the planning pipeline. */
function validateParsedIntent(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || !PARSE_INTENT_OPERATIONS.has(value.operation)
        || !PARSE_INTENT_KINDS.has(value.intent)
        || !value.parameters || typeof value.parameters !== 'object' || Array.isArray(value.parameters)) return null;
    try {
        if (JSON.stringify(value.parameters).length > 12000) return null;
    } catch {
        return null;
    }
    if (value.target_clip_id != null && typeof value.target_clip_id !== 'string') return null;
    if (value.target_track_id != null && typeof value.target_track_id !== 'string') return null;
    return value;
}

/** Enforce the user's explicit multicam feature request over a model's zoom guess. */
function enforceExplicitMulticamIntent(intent, prompt) {
    if (!intent || typeof intent !== 'object' || intent.operation !== 'rhythm_zoom') return intent;
    const text = String(prompt || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const asksForMulticam = /\b(?:virtual\s+)?multi[\s-]?cam(?:era)?s?\b|\bmulticalm\b|\binterview\s+angles?\b|\bcut\s+between\s+(?:the\s+)?speakers\b|\bswitch\s+between\s+(?:the\s+)?speakers\b/.test(text);
    const explicitlyAsksForZoom = /\b(?:zoom\s+rhythm|rhythm\s+zoom|dynamic\s+zoom|push[- ]?ins?|punch[- ]?ins?)\b/.test(text);
    return asksForMulticam && !explicitlyAsksForZoom
        ? { ...intent, intent: 'edit', operation: 'virtual_multicam', parameters: {} }
        : intent;
}

module.exports = {
    PARSE_INTENT_OPERATIONS,
    sanitizeConversationHistory,
    validateParsedIntent,
    enforceExplicitMulticamIntent,
};
