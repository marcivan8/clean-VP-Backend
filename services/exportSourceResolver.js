'use strict';

function parseStoragePath(value, bucketName) {
    if (typeof value !== 'string' || !value) return null;
    const raw = value.trim();
    if (raw.startsWith('raw/')) return raw.split(/[?#]/, 1)[0];
    if (raw.startsWith('gs://')) {
        const match = raw.match(/^gs:\/\/[^/]+\/(.+)$/);
        return match?.[1]?.split(/[?#]/, 1)[0] || null;
    }
    try {
        const url = new URL(raw, 'https://local.invalid');
        const storagePrefix = `/` + bucketName + `/`;
        if (url.hostname === 'storage.googleapis.com' && url.pathname.startsWith(storagePrefix)) {
            return decodeURIComponent(url.pathname.slice(storagePrefix.length));
        }
        const proxyMatch = url.pathname.match(/\/api\/proxy\/gcs-media\/(.+)$/);
        if (proxyMatch) return decodeURIComponent(proxyMatch[1]);
    } catch (_) {}
    return null;
}

function isPreviewPath(value) {
    return /^(?:proxies|processed|previews)\//i.test(String(value || '').replace(/^\/+/, ''));
}

function isPreviewUrl(value, bucketName) {
    if (typeof value !== 'string' || !value) return false;
    const path = parseStoragePath(value, bucketName);
    if (path && isPreviewPath(path)) return true;
    return /\/api\/proxy\/gcs-media\/(?:proxies|processed|previews)\//i.test(value);
}

function resolveOriginalGcsPath(clip, asset, bucketName) {
    const explicitRawPaths = [
        asset?.rawGcsPath,
        asset?.originalGcsPath,
        asset?.gcsPath,
        asset?.storagePath,
        clip?.rawGcsPath,
        clip?.originalGcsPath,
        clip?.gcsPath,
        clip?.storagePath,
    ];
    for (const candidate of explicitRawPaths) {
        const path = parseStoragePath(candidate, bucketName);
        if (path?.startsWith('raw/')) return path;
    }

    const urls = [
        asset?.sourceUrl,
        asset?.originalUrl,
        asset?.url,
        clip?.sourceUrl,
        clip?.originalUrl,
        clip?.url,
        clip?.videoUrl,
        clip?.src,
        asset?.proxyUrl,
        clip?.proxyUrl,
    ];
    for (const candidate of urls) {
        const path = parseStoragePath(candidate, bucketName);
        if (path?.startsWith('raw/')) return path;
    }
    return null;
}

function resolveDirectOriginalUrl(clip, asset, bucketName) {
    for (const candidate of [asset?.sourceUrl, asset?.originalUrl, clip?.sourceUrl, clip?.originalUrl, clip?.url, clip?.videoUrl, clip?.src]) {
        if (typeof candidate !== 'string' || !/^https?:\/\//i.test(candidate)) continue;
        if (isPreviewUrl(candidate, bucketName)) continue;
        return candidate;
    }
    return null;
}

module.exports = { parseStoragePath, isPreviewPath, isPreviewUrl, resolveOriginalGcsPath, resolveDirectOriginalUrl };
