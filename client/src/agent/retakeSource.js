/**
 * retakeSource.js — what the retake detector reads, and how its findings are
 * shown before cutting. Pure (no store import) so it can be tested in node.
 *
 * The detector must read the video's transcript in SOURCE time, the same
 * time base _applySegmentsToTimeline() intersects clips with. It used to read
 * `store.captions` (TIMELINE time): inside "clean up", silences were cut
 * first, so the retake cuts landed in the wrong places. It also flattened
 * every video's transcript into one list for multi-video projects.
 */

const basename = (p) => String(p || '').split(/[\\/]/).pop();
const stripStamp = (name) => name.replace(/^\d+-/, '');

function mainVideoTrack(tracks) {
    return (tracks || []).find(t => t.type === 'video') || null;
}

/** The asset the retake pass should work on. */
export function pickRetakeAsset(store, { assetId = null, filePath = null } = {}) {
    const assets = store.assets || [];
    const clips = mainVideoTrack(store.tracks)?.clips || [];
    const timelineAssetIds = new Set(clips.map(c => c.assetId).filter(Boolean));

    // An explicit target is authoritative, even if it is not currently on the
    // timeline. Callers that supply one are asking for that exact source.
    if (assetId) return assets.find(a => a.id === assetId) || null;

    const base = basename(filePath);
    if (base) {
        const hit = assets.find(a => {
            const names = [basename(a.gcsPath), basename(a.name), basename(a.path)].filter(Boolean);
            return names.some(n => n === base || stripStamp(n) === stripStamp(base));
        });
        // After Auto builds a montage, `$uploaded_file` can still resolve to
        // the original upload, while the montage contains clips from other
        // source assets. Applying source-time cuts to an asset absent from the
        // timeline cannot change anything. Keep the filename match only when
        // its asset is actually represented in the main track.
        if (hit && timelineAssetIds.has(hit.id)) return hit;
    }

    // Implicit Auto cleanup follows the source asset used most on the main
    // track, preferring one with its own source-time transcript. This keeps
    // retake detection aligned with clips the montage actually placed and
    // avoids accidentally targeting reference-only or unused Media Bin items.
    const counts = {};
    for (const c of clips) if (c.assetId) counts[c.assetId] = (counts[c.assetId] || 0) + 1;
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const placedAssets = ranked.map(([id]) => assets.find(a => a.id === id)).filter(Boolean);
    return placedAssets.find(a => findTranscript(store, a))
        || placedAssets[0]
        || null;
}

/**
 * The SOURCE-time transcript of one asset (store.transcripts is keyed by file
 * basename, sometimes with an upload timestamp prefix). `firstKeys` are tried
 * before the asset's own names, `lastKeys` after them. Returns the word array,
 * or null.
 */
export function findTranscript(store, asset, firstKeys = [], lastKeys = []) {
    const transcripts = store?.transcripts || {};
    const keys = [...firstKeys, basename(asset?.gcsPath), basename(asset?.name), basename(asset?.path), ...lastKeys].filter(Boolean);
    for (const k of keys) {
        const hit = transcripts[k] || Object.entries(transcripts).find(([name]) => stripStamp(name) === stripStamp(k))?.[1];
        if (Array.isArray(hit) && hit.length) return hit;
    }
    return null;
}

/**
 * @returns {{ assetId, words: [{word,start,end}] } | { error }}
 */
export function resolveRetakeSource(store, opts = {}) {
    const asset = pickRetakeAsset(store, opts);
    const requestedBase = basename(opts.filePath);
    const assetNames = [basename(asset?.gcsPath), basename(asset?.name), basename(asset?.path)].filter(Boolean);
    const requestedAssetMatches = !!requestedBase && assetNames.some(name =>
        name === requestedBase || stripStamp(name) === stripStamp(requestedBase));
    const uploadedBase = basename(store.uploadedFilePath);
    const uploadedAssetMatches = !!uploadedBase && assetNames.some(name =>
        name === uploadedBase || stripStamp(name) === stripStamp(uploadedBase));
    let words = findTranscript(
        store,
        asset,
        requestedAssetMatches ? [requestedBase] : [],
        uploadedAssetMatches ? [uploadedBase] : [],
    );
    if (!words) {
        // Captions are TIMELINE time; they equal source time only while the
        // video is one untouched clip starting at 0.
        const clips = mainVideoTrack(store.tracks)?.clips || [];
        const untouched = clips.length === 1
            && Math.abs(Number(clips[0].start) || 0) < 0.01
            && Math.abs(Number(clips[0].offset) || 0) < 0.01
            && (Number(clips[0].speed) || 1) === 1;
        if (untouched && Array.isArray(store.captions) && store.captions.length) words = store.captions;
    }
    if (!words || !words.length) return { error: 'no_transcript', assetId: asset?.id || null };
    return {
        assetId: asset?.id || null,
        words: words.map(w => ({ word: w.word || w.content || w.text || '', start: w.start, end: w.end }))
            .filter(w => w.word && Number.isFinite(w.start) && Number.isFinite(w.end)),
    };
}

const clip = (s, n = 70) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * Lines for the review card: one per group.
 * @param {Array} groups detector groups ({ takes, keptTake, kept:{text}, removed:[{start,end}] })
 * @param {(key, opts) => string} t translator (editor namespace)
 */
export function retakeReviewLines(groups, t) {
    return (groups || []).map(g => {
        const secs = (g.removed || []).reduce((s, r) => s + (r.end - r.start), 0);
        return t('retakes.groupLine', {
            defaultValue: '{{takes}} takes of “{{text}}”: keeping take {{kept}}, removing {{secs}} s',
            takes: g.takes, kept: g.keptTake, text: clip(g.kept?.text), secs: secs.toFixed(1),
        });
    });
}

/**
 * Translator for the retake strings: i18next when it is initialised (the
 * app), else the English default with {{vars}} filled in (tests, early boot).
 */
export function makeRetakeT(i18n) {
    return (key, opts = {}) => {
        let v;
        try { v = i18n?.isInitialized ? i18n.t(`editor:${key}`, opts) : undefined; } catch { v = undefined; }
        if (typeof v === 'string' && v && v !== key && v !== `editor:${key}`) return v;
        return String(opts.defaultValue || key).replace(/{{(\w+)}}/g, (_, x) => (opts[x] ?? ''));
    };
}

/**
 * Audio level of one asset for the retake tie-break, from the peaks the
 * WaveformEngine already extracted (50 per second, source time). Sent at
 * 10 per second (max of each window, 3 decimals) to keep the request small:
 * ~29 k numbers for a 48-minute recording. Null when no peaks are cached yet,
 * in which case the server breaks ties on pauses and fillers alone.
 */
export function retakeLoudness(store, assetId, { rate = 10 } = {}) {
    const data = assetId ? store?.waveformsByAsset?.[assetId] : null;
    const peaks = Array.isArray(data?.peaks) ? data.peaks : null;
    const duration = Number(data?.duration);
    if (!peaks?.length || !(duration > 0)) return null;
    const srcRate = peaks.length / duration;
    const step = srcRate / rate;
    if (!(step >= 1)) return null;
    const values = [];
    for (let i = 0; i * step < peaks.length; i++) {
        let m = 0;
        for (let j = Math.floor(i * step); j < Math.min(peaks.length, Math.floor((i + 1) * step)); j++) {
            const v = Math.abs(Number(peaks[j]) || 0);
            if (v > m) m = v;
        }
        values.push(Math.round(m * 1000) / 1000);
    }
    return { rate, values };
}

const EDGE_PAD = 0.04; // same as services/retakeDetector.js

/**
 * Kept segments when only some retake groups were approved: the inverse of
 * the ticked groups' cuts over [0, duration], with the server's edge pad, so
 * an all-ticked approval reproduces the server's own activeSegments.
 */
export function activeSegmentsForGroups(groups, selectedIds, duration) {
    const pick = new Set(selectedIds || []);
    const cuts = (groups || []).filter(g => pick.has(g.id)).flatMap(g => g.removed || [])
        .map(c => ({ start: Number(c.start), end: Number(c.end) }))
        .filter(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
        .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const c of cuts) {
        const last = merged[merged.length - 1];
        if (last && c.start <= last.end + 0.01) last.end = Math.max(last.end, c.end);
        else merged.push({ ...c });
    }
    const total = Number(duration) > 0 ? Number(duration) : (merged.at(-1)?.end || 0);
    const segs = [];
    let cursor = 0;
    for (const c of merged) {
        if (c.start > cursor + 0.01) {
            const s = Math.max(0, cursor === 0 ? 0 : cursor - EDGE_PAD);
            const e = Math.min(total, c.start + EDGE_PAD);
            segs.push({ start: s, end: e, duration: e - s });
        }
        cursor = Math.max(cursor, c.end);
    }
    if (cursor < total - 0.01) {
        const s = Math.max(0, cursor - EDGE_PAD);
        segs.push({ start: s, end: total, duration: total - s });
    }
    return { activeSegments: segs, removedRanges: merged };
}

/**
 * One checkbox per retake group for the review card (planSteps shape used by
 * the chat approval card). `source` labels the recording on a timeline built
 * from several files. Step ids are `${key}:${group.id}`.
 */
export function retakeReviewSteps(groups, t, { key = 'a', source = null } = {}) {
    const lines = retakeReviewLines(groups, t);
    return (groups || []).map((g, i) => ({
        id: `${key}:${g.id}`,
        label: lines[i],
        ...(source || g.deliveryPick ? {
            detail: [source, g.deliveryPick ? t('retakes.deliveryPick', { defaultValue: 'picked on delivery' }) : null].filter(Boolean).join(' · '),
        } : {}),
    }));
}

/** User-facing note when part of the video was only checked for exact repeats. */
export function retakeDegradedNote(degraded, t) {
    if (!degraded?.fellBack) return '';
    return degraded.fellBack >= degraded.pieces
        ? t('retakes.degradedAll', { defaultValue: 'The AI did not answer, so only word-for-word repeats were checked.' })
        : t('retakes.degradedSome', { count: degraded.fellBack, total: degraded.pieces, defaultValue: 'The AI did not answer for {{count}} of {{total}} parts of the video; those were only checked for word-for-word repeats.' });
}
