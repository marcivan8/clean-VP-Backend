const PREFIX = 'vp_roka_undo_checkpoint:';

export function rokaCheckpointProjectKey(projectId) {
    return String(projectId || 'local').trim() || 'local';
}

function checkpointKey(projectId) {
    return `${PREFIX}${encodeURIComponent(rokaCheckpointProjectKey(projectId))}`;
}

/** Persist the pre-ROKA timeline snapshot before an edit is allowed to start. */
export function saveRokaUndoCheckpoint(projectId, snapshot, storage = globalThis.localStorage) {
    if (!snapshot || typeof snapshot !== 'object' || !storage?.setItem) return false;
    try {
        storage.setItem(checkpointKey(projectId), JSON.stringify({
            version: 1,
            projectId: rokaCheckpointProjectKey(projectId),
            createdAt: Date.now(),
            snapshot: {
                ...snapshot,
                _rokaDurableCheckpoint: true,
                _rokaCheckpointProjectId: rokaCheckpointProjectKey(projectId),
            },
        }));
        return true;
    } catch (error) {
        console.error('[ROKA] Could not persist the pre-edit undo checkpoint:', error?.message || error);
        return false;
    }
}

/** Read only a checkpoint owned by this project; never cross-load another project. */
export function loadRokaUndoCheckpoint(projectId, storage = globalThis.localStorage) {
    if (!storage?.getItem) return null;
    try {
        const raw = storage.getItem(checkpointKey(projectId));
        if (!raw) return null;
        const value = JSON.parse(raw);
        if (value?.version !== 1 || value.projectId !== rokaCheckpointProjectKey(projectId)
            || !value.snapshot?._timelineState) return null;
        return value.snapshot;
    } catch (_) {
        return null;
    }
}

export function clearRokaUndoCheckpoint(projectId, storage = globalThis.localStorage) {
    try { storage?.removeItem?.(checkpointKey(projectId)); } catch (_) { /* private mode */ }
}
