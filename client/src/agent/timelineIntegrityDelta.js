import { getMainVideoTrackId } from '../timeline/rippleDelete.js';

const DEFAULT_TOLERANCE_SECONDS = 0.05;

function timelineFacts(state, toleranceSeconds) {
    const tracks = Array.isArray(state?.tracks) ? state.tracks : [];
    const mainTrackId = getMainVideoTrackId(tracks);
    const assets = new Set((state?.assets || []).map(asset => String(asset?.id)).filter(Boolean));
    const issues = new Map();

    const add = (key, issue) => issues.set(key, issue);
    for (const track of tracks) {
        const clips = (track?.clips || []).filter(clip => clip?.isChapter !== true && clip?.type !== 'marker');
        if (clips.length === 0) continue;

        // Only the base picture track has to be contiguous. B-roll, split
        // speakers, overlays, captions and audio can intentionally be sparse.
        if (track.id !== mainTrackId) continue;
        const sorted = [...clips].sort((a, b) => Number(a?.start) - Number(b?.start));

        for (const clip of sorted) {
            const start = Number(clip?.start);
            const duration = Number(clip?.duration);
            const id = String(clip?.id ?? '(unnamed clip)');
            if (!Number.isFinite(start) || start < -toleranceSeconds) {
                add(`invalid-start:${track.id}:${id}`, {
                    type: 'invalid_start', trackId: track.id, clipId: clip?.id,
                    message: `Clip ${id} has an invalid timeline start.`,
                });
            }
            if (!Number.isFinite(duration) || duration <= 0) {
                add(`invalid-duration:${track.id}:${id}`, {
                    type: 'invalid_duration', trackId: track.id, clipId: clip?.id,
                    message: `Clip ${id} has no playable duration.`,
                });
            }

            const referencesMedia = clip?.type === 'video' || clip?.assetId || clip?.sourceUrl || clip?.url || clip?.mediaPath;
            const hasInlineSource = Boolean(clip?.sourceUrl || clip?.url || clip?.mediaPath || clip?.gcsPath || clip?.sceneId || clip?.template || clip?.vector);
            const hasResolvableAsset = clip?.assetId && assets.has(String(clip.assetId));
            if (referencesMedia && !hasInlineSource && !hasResolvableAsset) {
                add(`missing-source:${track.id}:${id}`, {
                    type: 'missing_clip_source', trackId: track.id, clipId: clip?.id,
                    message: `Clip ${id} does not resolve to a media asset.`,
                });
            }
        }

        // Leading and interior gaps are errors on the main picture track.
        // Trailing empty space is normal and is not considered a hole.
        let previous = null;
        for (const clip of sorted) {
            const start = Number(clip?.start);
            const duration = Number(clip?.duration);
            if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
            const end = start + duration;
            if (previous === null) {
                if (start > toleranceSeconds) {
                    add(`gap:${track.id}:timeline-start:${clip.id}`, {
                        type: 'timeline_gap', trackId: track.id, clipId: clip?.id,
                        start: 0, end: start, duration: start,
                        message: `The main video track starts with a ${start.toFixed(2)}s blank gap.`,
                    });
                }
            } else {
                const gap = start - previous.end;
                if (gap > toleranceSeconds) {
                    add(`gap:${track.id}:${previous.clipId}:${clip.id}`, {
                        type: 'timeline_gap', trackId: track.id,
                        previousClipId: previous.clipId, clipId: clip?.id,
                        start: previous.end, end: start, duration: gap,
                        message: `A ${gap.toFixed(2)}s blank gap was introduced between video clips.`,
                    });
                } else if (gap < -toleranceSeconds) {
                    const hasTransition = Boolean(clip?.transition || previous.transition);
                    // A declared transition may overlap its neighboring clips.
                    if (!hasTransition) {
                        add(`overlap:${track.id}:${previous.clipId}:${clip.id}`, {
                            type: 'timeline_overlap', trackId: track.id,
                            previousClipId: previous.clipId, clipId: clip?.id,
                            start, end: previous.end, duration: -gap,
                            message: `Video clips overlap by ${(-gap).toFixed(2)}s without a transition.`,
                        });
                    }
                }
            }
            previous = { clipId: clip?.id, end, transition: clip?.transition };
        }
    }
    return issues;
}

export function snapshotTimelineIntegrityState(state) {
    return {
        assets: (state?.assets || []).map(asset => ({ id: asset?.id })),
        tracks: (state?.tracks || []).map(track => ({
            id: track?.id,
            name: track?.name,
            type: track?.type,
            order: track?.order,
            clips: (track?.clips || []).map(clip => ({ ...clip })),
        })),
    };
}

/**
 * Reports only integrity problems newly introduced by an edit. Existing user
 * gaps/overlaps do not block unrelated work. Compare the same adjacency pair
 * so a valid ripple edit that closes a gap is naturally accepted.
 */
export function findIntroducedTimelineIntegrityIssues(before, after, { toleranceSeconds = DEFAULT_TOLERANCE_SECONDS } = {}) {
    const oldIssues = timelineFacts(before, toleranceSeconds);
    const newIssues = timelineFacts(after, toleranceSeconds);
    return [...newIssues.entries()]
        .filter(([key, issue]) => {
            const oldIssue = oldIssues.get(key);
            if (!oldIssue) return true;
            // An existing hole/overlap may be preserved by an unrelated edit;
            // reject only if the edit makes that same defect materially worse.
            const oldMagnitude = Number(oldIssue.duration) || 0;
            const newMagnitude = Number(issue.duration) || 0;
            return newMagnitude > oldMagnitude + toleranceSeconds;
        })
        .map(([, issue]) => issue);
}

export { DEFAULT_TOLERANCE_SECONDS };
