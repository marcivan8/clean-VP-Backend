/**
 * designLocalStore.js — the browser's copy of a design, in IndexedDB.
 *
 * R194. The browser copy used to live in localStorage under
 * `vp_design_studio_<id>`, with pictures inlined as base64. localStorage holds
 * about 5 million characters per site; one carousel took 2.5 M of it, and once
 * it was full every write failed (QuotaExceededError) while the account save
 * succeeded and the header said "Saved". The next open then found a STALE
 * browser copy, or none at all: the editor read its first state back from that
 * key, so a design whose copy could not be written opened EMPTY, and the next
 * click saved the empty design over the account copy.
 *
 * Now:
 *   - the loader hands the design to the editor IN MEMORY (never through
 *     storage), so what opens is what was loaded;
 *   - the browser copy is a crash backup in IndexedDB (hundreds of MB), keyed
 *     by design id, holding { design, baseRevision, dirty, savedAt };
 *     baseRevision is the account's revision (projects.updated_at) the local
 *     changes were made on, so "newer" is decided by the SERVER's revision,
 *     never by a browser clock;
 *   - every failure here is caught and logged: losing the backup must never
 *     stop editing or saving.
 */

const DB_NAME = 'vibed-design-studio';
const STORE = 'drafts';
const LEGACY_PREFIX = 'vp_design_studio_';

let dbPromise = null;
function openDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!dbPromise) {
        dbPromise = new Promise((resolve) => {
            let request;
            try { request = indexedDB.open(DB_NAME, 1); } catch { resolve(null); return; }
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => { console.warn('[designLocalStore] IndexedDB unavailable:', request.error?.message); resolve(null); };
            request.onblocked = () => resolve(null);
        });
    }
    return dbPromise;
}

function run(mode, fn) {
    return openDb().then(db => {
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(STORE, mode);
                const result = fn(tx.objectStore(STORE));
                tx.oncomplete = () => resolve(result?.result ?? true);
                tx.onerror = () => { console.warn('[designLocalStore]', tx.error?.message || 'transaction failed'); resolve(null); };
                tx.onabort = () => { console.warn('[designLocalStore] write aborted:', tx.error?.message || 'quota?'); resolve(null); };
            } catch (error) {
                console.warn('[designLocalStore]', error?.message || error);
                resolve(null);
            }
        });
    });
}

/** @returns {Promise<{ design: object, baseRevision: string|null, dirty: boolean, savedAt: number } | null>} */
export async function readDraft(id) {
    if (!id) return null;
    const value = await run('readonly', store => store.get(String(id)));
    return value && typeof value === 'object' && value.design ? value : null;
}

export function writeDraft(id, { design, baseRevision = null, dirty = true }) {
    if (!id || !design) return Promise.resolve(null);
    return run('readwrite', store => store.put({ design, baseRevision, dirty: !!dirty, savedAt: Date.now() }, String(id)));
}

export function deleteDraft(id) {
    if (!id) return Promise.resolve(null);
    return run('readwrite', store => store.delete(String(id)));
}

/**
 * Which copy opens. The ACCOUNT copy is the reference; the browser copy wins
 * only when it holds unsaved changes made on exactly the revision the account
 * still has (the page closed before its upload landed). A dirty copy made on
 * an older revision lost the race: the account moved on since (another tab or
 * device saved), so it is returned as `stale` for the caller to keep as a
 * version rather than silently dropped or silently restored.
 */
export function chooseOpeningCopy(draft, cloudDesign, cloudRevision) {
    const usable = draft && draft.design && Array.isArray(draft.design.layers);
    if (usable && draft.dirty && draft.baseRevision && cloudRevision && draft.baseRevision === cloudRevision) {
        return { design: draft.design, pending: true, stale: null };
    }
    return { design: cloudDesign || {}, pending: false, stale: usable && draft.dirty ? draft.design : null };
}

/**
 * Move every old localStorage design copy into IndexedDB and delete it from
 * localStorage, freeing the space the video editor's autosave also needs.
 * Copies carry no revision, so they never auto-open over the account copy;
 * the loader offers them as a version when they differ. Also strips data-URL
 * thumbnails from the local design index (they were full-size PNGs).
 * @returns {Promise<number>} how many copies were moved
 */
export async function migrateLegacyCopies() {
    if (typeof localStorage === 'undefined') return 0;
    const keys = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(LEGACY_PREFIX)) keys.push(key);
        }
    } catch { return 0; }
    let moved = 0;
    for (const key of keys) {
        const id = key.slice(LEGACY_PREFIX.length);
        let design = null;
        try { design = JSON.parse(localStorage.getItem(key) || 'null'); } catch { design = null; }
        if (design && Array.isArray(design.layers)) {
            const existing = await readDraft(id);
            const ok = existing ? true : await writeDraft(id, { design, baseRevision: null, dirty: true });
            if (!ok) continue; // keep it in localStorage if it could not be moved
            moved += 1;
        }
        try { localStorage.removeItem(key); } catch { /* nothing more to do */ }
    }
    try {
        const list = JSON.parse(localStorage.getItem('vp_design_projects') || '[]');
        if (Array.isArray(list) && list.some(item => /^data:/i.test(String(item?.thumbnail_url || '')))) {
            localStorage.setItem('vp_design_projects', JSON.stringify(list.map(item => (/^data:/i.test(String(item?.thumbnail_url || '')) ? { ...item, thumbnail_url: null } : item))));
        }
    } catch { /* the index is a convenience */ }
    return moved;
}

/** Read an old localStorage copy for one id (legacy non-cloud designs). */
export function readLegacyCopy(id) {
    try { return JSON.parse(localStorage.getItem(`${LEGACY_PREFIX}${id}`) || 'null'); } catch { return null; }
}
