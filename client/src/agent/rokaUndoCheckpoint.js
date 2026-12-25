import { authFetch } from '../utils/authFetch.js';

const PREFIX = 'vp_roka_undo_checkpoint:';
const DB_NAME = 'vibed-roka-recovery';
const STORE_NAME = 'checkpoints';
const DB_VERSION = 1;
const serverQueues = new Map();

function enqueueServerOperation(projectId, operation) {
    const key = rokaCheckpointProjectKey(projectId);
    const previous = serverQueues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation).finally(() => {
        if (serverQueues.get(key) === next) serverQueues.delete(key);
    });
    serverQueues.set(key, next);
    return next;
}

export function rokaCheckpointProjectKey(projectId) {
    return String(projectId || 'local').trim() || 'local';
}

function checkpointKey(projectId) {
    return `${PREFIX}${encodeURIComponent(rokaCheckpointProjectKey(projectId))}`;
}

function makeEnvelope(projectId, snapshot) {
    const key = rokaCheckpointProjectKey(projectId);
    return {
        version: 1,
        projectId: key,
        createdAt: Date.now(),
        snapshot: {
            ...snapshot,
            _rokaDurableCheckpoint: true,
            _rokaCheckpointProjectId: key,
        },
    };
}

function openCheckpointDb(indexedDBImpl = globalThis.indexedDB) {
    if (!indexedDBImpl?.open) return Promise.reject(new Error('IndexedDB unavailable'));
    return new Promise((resolve, reject) => {
        const request = indexedDBImpl.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'projectId' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Could not open recovery storage'));
        request.onblocked = () => reject(new Error('Recovery storage upgrade is blocked'));
    });
}

async function writeIndexedDb(envelope, indexedDBImpl) {
    const db = await openCheckpointDb(indexedDBImpl);
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(envelope);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error('Could not save local recovery copy'));
            tx.onabort = () => reject(tx.error || new Error('Local recovery save was interrupted'));
        });
    } finally { db.close(); }
}

async function readIndexedDb(projectId, indexedDBImpl) {
    const db = await openCheckpointDb(indexedDBImpl);
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const request = tx.objectStore(STORE_NAME).get(rokaCheckpointProjectKey(projectId));
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error || new Error('Could not read local recovery copy'));
        });
    } finally { db.close(); }
}

async function deleteIndexedDb(projectId, indexedDBImpl) {
    if (!indexedDBImpl?.open) return;
    const db = await openCheckpointDb(indexedDBImpl);
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(rokaCheckpointProjectKey(projectId));
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error('Could not delete recovery copy'));
        });
    } finally { db.close(); }
}

// Persist locally first so an edit never waits for a database/network write.
// A quota error in the legacy localStorage path is harmless once IndexedDB commits.
export async function saveRokaUndoCheckpoint(projectId, snapshot, storage = globalThis.localStorage, indexedDBImpl = globalThis.indexedDB, fetchImpl = authFetch) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const envelope = makeEnvelope(projectId, snapshot);
    let localSaved = false;
    try {
        await writeIndexedDb(envelope, indexedDBImpl);
        localSaved = true;
    } catch (error) {
        console.warn('[ROKA] IndexedDB checkpoint save failed; trying legacy local storage:', error?.message || error);
    }
    if (!localSaved && storage?.setItem) {
        try { storage.setItem(checkpointKey(projectId), JSON.stringify(envelope)); localSaved = true; }
        catch (error) { console.error('[ROKA] Could not persist local pre-edit checkpoint:', error?.message || error); }
    }
    if (!localSaved) return false;
    if (rokaCheckpointProjectKey(projectId) !== 'local') {
        void enqueueServerOperation(projectId, () => backupCheckpointWithRetry(projectId, envelope, fetchImpl));
    }
    return true;
}

export async function backupCheckpointWithRetry(projectId, envelope, fetchImpl = authFetch) {
    const url = `/api/projects/${encodeURIComponent(rokaCheckpointProjectKey(projectId))}/roka-checkpoint`;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const response = await fetchImpl(url, { method: 'PUT', body: JSON.stringify({ checkpoint: envelope }) });
            if (response.ok) return true;
            if (response.status < 500 && response.status !== 429) return false;
        } catch (error) {
            if (attempt === 1) console.warn('[ROKA] Server checkpoint backup failed; local copy remains available:', error?.message || error);
        }
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 350));
    }
    return false;
}

function validateEnvelope(projectId, value) {
    return value?.version === 1 && value.projectId === rokaCheckpointProjectKey(projectId)
        && value.snapshot?._timelineState ? value.snapshot : null;
}

/** Synchronous legacy read retained for store bootstrapping. */
export function loadRokaUndoCheckpoint(projectId, storage = globalThis.localStorage) {
    try { return validateEnvelope(projectId, JSON.parse(storage?.getItem?.(checkpointKey(projectId)) || 'null')); }
    catch (_) { return null; }
}

/** Read the durable local copy first, then legacy localStorage, then server backup. */
export async function loadRokaUndoCheckpointAsync(projectId, storage = globalThis.localStorage, indexedDBImpl = globalThis.indexedDB, fetchImpl = authFetch) {
    try {
        const local = validateEnvelope(projectId, await readIndexedDb(projectId, indexedDBImpl));
        if (local) return local;
    } catch (_) { /* use legacy/server copy */ }
    const legacy = loadRokaUndoCheckpoint(projectId, storage);
    if (legacy) return legacy;
    if (rokaCheckpointProjectKey(projectId) === 'local') return null;
    try {
        const response = await fetchImpl(`/api/projects/${encodeURIComponent(rokaCheckpointProjectKey(projectId))}/roka-checkpoint`);
        if (!response.ok) return null;
        const envelope = await response.json();
        const snapshot = validateEnvelope(projectId, envelope?.checkpoint || envelope);
        if (snapshot) {
            try { await writeIndexedDb(envelope.checkpoint || envelope, indexedDBImpl); } catch (_) {}
        }
        return snapshot;
    } catch (_) { return null; }
}

export function clearRokaUndoCheckpoint(projectId, storage = globalThis.localStorage, indexedDBImpl = globalThis.indexedDB) {
    try { storage?.removeItem?.(checkpointKey(projectId)); } catch (_) { /* private mode */ }
    void deleteIndexedDb(projectId, indexedDBImpl).catch(() => {});
    if (rokaCheckpointProjectKey(projectId) !== 'local') {
        void enqueueServerOperation(projectId, async () => {
            try { await authFetch(`/api/projects/${encodeURIComponent(rokaCheckpointProjectKey(projectId))}/roka-checkpoint`, { method: 'DELETE' }); }
            catch (_) { /* local copy is already cleared */ }
        });
    }
}
