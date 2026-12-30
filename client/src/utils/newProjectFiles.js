/**
 * newProjectFiles.js — the media chosen in the desktop "New project" window.
 * Pure, no imports.
 *
 * Each pick or drop used to REPLACE the files chosen before it, so a user who
 * picked their clips one at a time ended up with only the last one. Picks now
 * add up, and the same file picked twice is kept once.
 */

const MEDIA_EXTENSIONS = /\.(mp4|mov|m4v|webm|mkv|avi|mts|m2ts|3gp|hevc|mp3|wav|m4a|aac|flac|ogg|opus|jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;

/** Video, audio or image, by MIME type or, when the browser gives none (some .mov/.mkv), by extension. */
export function isProjectMedia(file) {
    if (!file) return false;
    if (/^(video|audio|image)\//i.test(file.type || '')) return true;
    return !file.type && MEDIA_EXTENSIONS.test(file.name || '');
}

export function fileKey(file) {
    return `${file?.name || ''}|${file?.size || 0}|${file?.lastModified || 0}`;
}

/** The current files plus the new media ones, in pick order, without duplicates. */
export function mergePickedFiles(current, picked) {
    const out = Array.isArray(current) ? [...current] : [];
    const seen = new Set(out.map(fileKey));
    for (const file of Array.from(picked || [])) {
        if (!isProjectMedia(file)) continue;
        const key = fileKey(file);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(file);
    }
    return out;
}

/** A short size label: "820 KB", "1.4 GB". */
export function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
}
