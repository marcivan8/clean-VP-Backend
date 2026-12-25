/**
 * Saved assistant logs exist in two formats: older entries store `details` as
 * an array, while Auto runs store an object with `done` and `report` fields.
 * Normalize at the read boundary so rendering never assumes one persistence
 * version or crashes while opening an older project.
 */
export function normalizeAssistantLogDetails(details) {
    const actionSteps = Array.isArray(details)
        ? details
        : Array.isArray(details?.done)
            ? details.done
            : [];
    const reportSteps = Array.isArray(details?.report?.steps)
        ? details.report.steps
        : [];
    return { actionSteps, reportSteps };
}

const INTERNAL_LABELS = Object.freeze({
    'ASSISTANT.EDITAPPLIED': 'Edit applied',
    clear_captions: 'Remove captions',
    virtual_multicam: 'Virtual multicamera',
    apply_aesthetic_preset: 'Apply visual style',
});
const INTERNAL_LABELS_FR = Object.freeze({
    'ASSISTANT.EDITAPPLIED': 'Modification appliquée',
    clear_captions: 'Supprimer les sous-titres',
    virtual_multicam: 'Multi-caméra virtuelle',
    apply_aesthetic_preset: 'Appliquer un style visuel',
});

/** Keep saved/internal identifiers out of the visible desktop conversation. */
export function userFacingAssistantText(value) {
    let text = String(value ?? '');
    const labels = uiLanguage() === 'fr' ? INTERNAL_LABELS_FR : INTERNAL_LABELS;
    for (const [internal, label] of Object.entries(labels)) {
        text = text.replace(new RegExp(internal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), label);
    }
    text = text.replace(/\basset-[a-z0-9-]+\b/gi, 'uploaded media');
    text = text.replace(/\bSPEAKER_(\d+)\b/gi, (_match, number) => `Speaker ${Number(number) + 1}`);
    text = text.replace(/\bvideo segments added\b/gi, 'clips arranged');
    text = text.replace(/\bvideo segment added\b/gi, 'clip arranged');
    return text;
}
import { uiLanguage } from '../../utils/uiLanguage.js';

