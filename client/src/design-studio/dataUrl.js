/**
 * dataUrl.js — turn a data: URL into a Blob WITHOUT fetch().
 *
 * R194: the site's Content-Security-Policy connect-src does not list data:,
 * so `await fetch('data:…')` is refused by the browser. Every place that did
 * it (ROKA's video frame, the gallery preview, Save to timeline, the design
 * result preview) failed, and ROKA's whole design job stopped with
 * "The AI could not be reached". Decoding by hand needs no network access.
 */

/** @returns {Blob} throws on anything that is not a data: URL */
export function dataUrlToBlob(dataUrl) {
    const text = String(dataUrl || '');
    const comma = text.indexOf(',');
    const head = comma > 0 ? text.slice(0, comma) : '';
    if (!/^data:/i.test(head)) throw new Error('Not a data URL.');
    const meta = head.slice(5).split(';');
    const mime = meta[0] || 'application/octet-stream';
    const body = text.slice(comma + 1);
    if (meta.some(part => part.toLowerCase() === 'base64')) {
        const bytes = atob(body.replace(/\s+/g, ''));
        const buffer = new Uint8Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
        return new Blob([buffer], { type: mime });
    }
    return new Blob([decodeURIComponent(body)], { type: mime });
}

/** A Blob from a data: URL (decoded locally) or any other URL (fetched). */
export async function blobFromUrl(url, init) {
    if (/^data:/i.test(String(url || ''))) return dataUrlToBlob(url);
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`Could not read the picture (${response.status}).`);
    return response.blob();
}
