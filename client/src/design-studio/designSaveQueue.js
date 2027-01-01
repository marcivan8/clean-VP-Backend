/**
 * designSaveQueue.js — how a Design Studio design reaches the account.
 *
 * Reported: after styling six carousel slides, a reload brought back an older
 * version while the header had said "Saved". Three weaknesses, each able to
 * lose work on its own:
 *   1. The editor opened on the ACCOUNT copy and overwrote the browser's copy,
 *      so a change whose upload had not finished (the header said "Saving") was
 *      thrown away on reload.
 *   2. Saves were not ordered: a 2.5 MB upload still in flight could finish
 *      AFTER a newer one and put the older design back in the account.
 *   3. The header kept saying "Saved" for the 1.5 s debounce after a change,
 *      nothing warned before leaving, and a failed save was never retried.
 *
 * This module is the ordering and retry part, with no React and no network:
 * one save at a time, the LATEST payload always wins, identical content is not
 * sent again (switching slides changes nothing worth uploading), and a failure
 * is retried with a growing delay. `pickOpeningCopy` is the fix for 1.
 */

/** Retry delays after a failed save, then every 30 s. */
export const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];

/**
 * A cheap fingerprint of the design's CONTENT. Long strings (pictures stored
 * as data URLs) are summarised by length and ends, so fingerprinting a 2.5 MB
 * design on every change stays fast. `activePageId` is left out on purpose:
 * which slide is open is not a change to the design.
 */
export function contentSignature(payload = {}) {
    const { activePageId, updatedAt, ...content } = payload || {};
    return JSON.stringify(content, (_, value) => (typeof value === 'string' && value.length > 512
        ? `\u0000${value.length}:${value.slice(0, 48)}:${value.slice(-48)}`
        : value));
}

/**
 * Which copy to open with: the browser's, when it is newer than the account's
 * (its upload had not landed before the page closed), otherwise the account's.
 * Every cloud save carries the updatedAt of the local copy it came from, so
 * "equal" means the same save and the account copy is used.
 */
export function pickOpeningCopy(local, cloud) {
    const localAt = Number(local?.updatedAt) || 0;
    const cloudAt = Number(cloud?.updatedAt) || 0;
    if (local && Array.isArray(local.layers) && localAt > cloudAt) return { design: local, pending: true };
    return { design: cloud || local || {}, pending: false };
}

/**
 * @param {{ save: (payload) => Promise<boolean>, onState: (state) => void,
 *           setTimer?: Function, clearTimer?: Function }} deps
 *   state: 'saved' | 'unsaved' | 'saving' | 'error'
 */
export function createSaveQueue({ save, onState, setTimer = setTimeout, clearTimer = clearTimeout, initialSignature = null }) {
    let latest = null;            // newest payload handed in
    let latestSig = null;
    let savedSig = initialSignature; // content the account is known to hold
    let inFlight = false;
    let retryTimer = null;
    let failures = 0;
    let state = 'saved';
    const set = (next) => { if (next !== state) { state = next; onState(next); } };

    const run = async () => {
        if (inFlight || !latest) return;
        if (latestSig === savedSig) { failures = 0; set('saved'); return; }
        inFlight = true;
        const payload = latest;
        const sig = latestSig;
        set('saving');
        let ok = false;
        try { ok = await save(payload); } catch { ok = false; }
        inFlight = false;
        if (ok) {
            savedSig = sig;
            failures = 0;
        } else {
            failures += 1;
        }
        if (latestSig !== savedSig) {
            if (ok) { run(); return; }   // a newer change arrived while saving
            set('error');
            const delay = RETRY_DELAYS_MS[Math.min(failures - 1, RETRY_DELAYS_MS.length - 1)];
            clearTimer(retryTimer);
            retryTimer = setTimer(() => { retryTimer = null; run(); }, delay);
            return;
        }
        set('saved');
    };

    return {
        /** Record the current design; call `flush()` (debounced by the caller) to upload it. */
        update(payload) {
            latest = payload;
            latestSig = contentSignature(payload);
            if (latestSig !== savedSig && state === 'saved') set('unsaved');
            return latestSig !== savedSig;
        },
        flush() { clearTimer(retryTimer); retryTimer = null; return run(); },
        /** True while something is not in the account yet. */
        isDirty() { return latestSig !== null && latestSig !== savedSig; },
        get state() { return state; },
        markUnsaved() { if (state === 'saved') set('unsaved'); },
        dispose() { clearTimer(retryTimer); retryTimer = null; },
    };
}
