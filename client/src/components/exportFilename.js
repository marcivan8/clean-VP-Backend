/** Keep user-edited export names safe and retain the rendered file extension. */
export function exportFilenameStem(filename) {
    const leaf = String(filename || '').split(/[\\/]/).pop() || '';
    return leaf.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}

export function resolveExportFilename(value, originalFilename, format = 'mp4') {
    const originalLeaf = String(originalFilename || '').split(/[\\/]/).pop() || '';
    const extension = originalLeaf.match(/\.([a-z0-9]{2,5})$/i)?.[1] || String(format || 'mp4').replace(/^.*-/, '');
    const fallback = exportFilenameStem(originalLeaf) || 'vibed-export';
    const stem = String(value || '').trim()
        .replace(/\.[a-z0-9]{2,5}$/i, '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/[. ]+$/g, '')
        .slice(0, 120) || fallback;
    return `${stem}.${extension || 'mp4'}`;
}
