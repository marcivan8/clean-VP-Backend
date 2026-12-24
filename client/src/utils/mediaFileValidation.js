const EXTENSION_KIND = new Map([
    ...['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'mpeg', 'mpg'].map(ext => [ext, 'video']),
    ...['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'].map(ext => [ext, 'audio']),
    ...['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic', 'tif', 'tiff'].map(ext => [ext, 'image']),
]);

export function mediaKindForFile(file) {
    const mimeKind = String(file?.type || '').split('/')[0].toLowerCase();
    const extension = String(file?.name || '').split('.').pop()?.toLowerCase();
    const extensionKind = EXTENSION_KIND.get(extension) || null;
    if (['video', 'audio', 'image'].includes(mimeKind) && extensionKind && mimeKind !== extensionKind) {
        return { kind: null, error: 'The file extension and media type do not match.' };
    }
    const kind = ['video', 'audio', 'image'].includes(mimeKind) ? mimeKind : extensionKind;
    if (!kind) return { kind: null, error: 'Unsupported file type. Choose a video, audio, or image file.' };
    return { kind, error: null };
}

export function validateMediaProbe(kind, metadata = {}) {
    const duration = Number(metadata.duration);
    const width = Number(metadata.width);
    const height = Number(metadata.height);
    if (kind === 'video' && (!(duration > 0) || !(width > 0) || !(height > 0))) {
        return 'The video could not be read. Check that it plays and try another copy.';
    }
    if (kind === 'audio' && !(duration > 0)) {
        return 'The audio could not be read. Check that it plays and try another copy.';
    }
    if (kind === 'image' && (!(width > 0) || !(height > 0))) {
        return 'The image could not be read. Check that it opens and try another copy.';
    }
    return null;
}
