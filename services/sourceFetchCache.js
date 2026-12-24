/** Share one source download across every clip that references the same media. */
function createSourceFetchCache(fetchSource) {
    const cache = new Map();
    return async function fetchCached(clip, localPath) {
        // Asset IDs are stable across signed URL/token refreshes during one
        // export. URL identity is the fallback for externally sourced media.
        // A file NAME is not an identity: two different recordings can both be
        // called IMG_0001.MOV. Without a stable id or location the clip is
        // fetched on its own.
        const identity = (clip?.assetId ? `asset:${clip.assetId}` : null)
            || clip?.fsPath || clip?.sourceUrl || clip?.videoUrl || clip?.url || clip?.proxyUrl || clip?.src;
        if (!identity) return fetchSource(clip, localPath);
        const key = String(identity);
        if (cache.has(key)) return cache.get(key);
        const pending = Promise.resolve().then(() => fetchSource(clip, localPath));
        cache.set(key, pending);
        const resolved = await pending;
        if (resolved) cache.set(key, resolved);
        else cache.delete(key);
        return resolved;
    };
}

module.exports = { createSourceFetchCache };
