'use strict';

/** Stock may be proposed or placed only when its playable file is licensed. */
function isLicensedPlayableStock(asset) {
    if (!asset || asset.type !== 'video' || asset.licensedForUse !== true) return false;
    const url = String(asset.url || asset.sourceUrl || '').trim();
    if (!/^https:\/\//i.test(url)) return false;
    if (/preview|watermark|sample/i.test(url)) return false;
    if (asset.watermarked === true || asset.isPreview === true) return false;
    return true;
}

function timelineVideoEnd(state = {}) {
    const ends = (state.tracks || [])
        .filter(track => track.type === 'video')
        .flatMap(track => track.clips || [])
        .map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0))
        .filter(Number.isFinite);
    if (ends.length) return Math.max(...ends);
    return Math.max(0, Number(state.duration) || 0);
}

function clampStockInterval(startValue, durationValue, timelineEnd, targetRange = null) {
    const endLimit = Math.min(
        Number(timelineEnd) || 0,
        Number.isFinite(Number(targetRange?.end)) ? Number(targetRange.end) : Infinity,
    );
    const start = Math.max(0, Number(startValue) || 0, Number(targetRange?.start) || 0);
    const duration = Math.min(Number(durationValue) || 0, endLimit - start);
    return duration > 0.05 ? { start, duration } : null;
}

module.exports = { isLicensedPlayableStock, timelineVideoEnd, clampStockInterval };
