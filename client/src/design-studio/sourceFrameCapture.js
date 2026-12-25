/**
 * Extracts a small set of stills from a user's active video project for use as
 * authentic Design Studio source material. Frames remain local until the user
 * asks ROKA to build from them; the chosen still is then stored as a normal
 * Design Studio image asset.
 */

const FRAME_POINTS = [0.16, 0.34, 0.52, 0.70, 0.86];
// Keep enough detail for a 1280 px thumbnail. The old 640 px sample was
// enlarged to fill the artboard and made faces visibly soft.
const MAX_FRAME_WIDTH = 1280;

function waitFor(target, eventName, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            target.removeEventListener(eventName, onReady);
            target.removeEventListener('error', onError);
            error ? reject(error) : resolve();
        };
        const onReady = () => finish();
        const onError = () => finish(new Error('The source video could not be decoded.'));
        const timer = setTimeout(() => finish(new Error('Timed out while reading the source video.')), timeoutMs);
        target.addEventListener(eventName, onReady, { once: true });
        target.addEventListener('error', onError, { once: true });
    });
}

function clarityScore(imageData) {
    const { data, width, height } = imageData;
    if (!width || !height) return 0;
    let edgeTotal = 0;
    let exposureTotal = 0;
    let count = 0;
    const grayAt = (x, y) => {
        const i = (y * width + x) * 4;
        return data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    };
    for (let y = 1; y < height; y += 3) {
        for (let x = 1; x < width; x += 3) {
            const gray = grayAt(x, y);
            edgeTotal += Math.abs(gray - grayAt(x - 1, y)) + Math.abs(gray - grayAt(x, y - 1));
            exposureTotal += Math.max(0, 80 - gray) + Math.max(0, gray - 210);
            count++;
        }
    }
    if (!count) return 0;
    return Math.max(0, Math.min(100, edgeTotal / count * 0.55 - exposureTotal / count * 0.18));
}

/**
 * Capture five evenly distributed frames from a video URL.
 * @returns {Promise<Array<{time:number,image:string,clarity:number}>>}
 */
export async function captureSourceFrameCandidates(videoUrl, { start = 0, duration = 0 } = {}) {
    if (typeof document === 'undefined' || !videoUrl) return [];
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.preload = 'auto';
    video.playsInline = true;

    try {
        const metadataReady = waitFor(video, 'loadedmetadata');
        video.src = videoUrl;
        video.load();
        await metadataReady;
        const fullDuration = Number(video.duration);
        if (!Number.isFinite(fullDuration) || fullDuration <= 0) return [];
        const segmentDuration = Number.isFinite(Number(duration)) && Number(duration) > 0
            ? Math.min(Number(duration), Math.max(0, fullDuration - Number(start || 0)))
            : Math.max(0, fullDuration - Number(start || 0));
        if (segmentDuration <= 0) return [];

        const frames = [];
        const canvas = document.createElement('canvas');
        const scale = Math.min(MAX_FRAME_WIDTH / (video.videoWidth || MAX_FRAME_WIDTH), 1);
        canvas.width = Math.max(2, Math.round((video.videoWidth || MAX_FRAME_WIDTH) * scale));
        canvas.height = Math.max(2, Math.round((video.videoHeight || Math.round(MAX_FRAME_WIDTH * 9 / 16)) * scale));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return [];

        for (const point of FRAME_POINTS) {
            const time = Math.min(fullDuration - 0.04, Math.max(0, Number(start || 0) + segmentDuration * point));
            if (Math.abs(video.currentTime - time) > 0.01) {
                const seeked = waitFor(video, 'seeked');
                video.currentTime = time;
                await seeked;
            }
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            frames.push({ time, image: canvas.toDataURL('image/jpeg', 0.84), clarity: clarityScore(context.getImageData(0, 0, canvas.width, canvas.height)) });
        }
        return frames;
    } catch (error) {
        console.warn('[DesignStudio] source frame extraction failed:', error.message);
        return [];
    } finally {
        video.pause();
        video.removeAttribute('src');
        video.load();
    }
}

export default captureSourceFrameCandidates;
