'use strict';

function durationClose(actual, expected) {
    const a = Number(actual);
    const e = Number(expected);
    if (!Number.isFinite(a) || !Number.isFinite(e) || a <= 0 || e <= 0) return false;
    return Math.abs(a - e) <= Math.max(0.75, e * 0.01);
}

function validateEnhancedMediaResult({ result, clip, asset } = {}) {
    if (!result || !clip || !asset) return { ok: false, reason: 'The source clip or asset could not be verified.' };
    if (!result.sourceClipId || String(result.sourceClipId) !== String(clip.id)) {
        return { ok: false, reason: 'The processed file does not identify this timeline clip.' };
    }
    if (!result.sourceAssetId || String(result.sourceAssetId) !== String(clip.assetId)) {
        return { ok: false, reason: 'The processed file came from a different media asset.' };
    }
    const expectedDuration = Number(asset.sourceDuration || asset.duration);
    if (!durationClose(result.sourceDuration, expectedDuration)) {
        return { ok: false, reason: 'The measured source length does not match the selected clip.' };
    }
    if (!durationClose(result.duration, expectedDuration)) {
        return { ok: false, reason: 'The processed file length does not match the selected clip, so it was not applied.' };
    }
    return { ok: true, expectedDuration };
}

function selectVoiceEnhancementTargetClipIds(clips, { clipScopeOnly = false, sourceClipId = null, assetIds = [] } = {}) {
    const list = Array.isArray(clips) ? clips : [];
    if (clipScopeOnly) {
        return sourceClipId && list.some(clip => String(clip?.id) === String(sourceClipId))
            ? [String(sourceClipId)] : [];
    }
    const ids = new Set((Array.isArray(assetIds) ? assetIds : []).filter(Boolean).map(String));
    return list.filter(clip => ids.has(String(clip?.assetId))).map(clip => String(clip.id));
}

module.exports = { durationClose, validateEnhancedMediaResult, selectVoiceEnhancementTargetClipIds };
