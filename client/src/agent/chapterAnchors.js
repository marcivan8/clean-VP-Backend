/**
 * Keeps chapter markers on their moment after an edit, without any AI call.
 *
 * The outline is written by story intelligence only when the user asks for it
 * (it counts as an AI operation). Each marker then remembers the SOURCE moment
 * it points at, so later cuts, trims, moves and speed changes are plain
 * arithmetic on the timeline.
 */

const isMarker = clip => clip?.isChapter === true || clip?.type === 'marker';
const sourceKey = clip => clip?.assetId || clip?.sourceUrl || clip?.url || null;
const speedOf = clip => (Number(clip?.speed) > 0 ? Number(clip.speed) : 1);
const EPS = 0.02;

function footage(tracks) {
    return (Array.isArray(tracks) ? tracks : [])
        .filter(track => track.type === 'video')
        .flatMap(track => track.clips || [])
        .filter(clip => !isMarker(clip) && sourceKey(clip) && Number(clip.duration) > 0)
        .sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
}

/** The source moment shown at `time` on the timeline, or null over a gap. */
export function chapterAnchorAt(tracks, time) {
    const clips = footage(tracks);
    const at = Number(time) || 0;
    const clip = clips.find(c => at >= (Number(c.start) || 0) - EPS
            && at < (Number(c.start) || 0) + Number(c.duration) - EPS)
        || clips.find(c => (Number(c.start) || 0) >= at);
    if (!clip) return null;
    const into = Math.max(0, at - (Number(clip.start) || 0));
    return { source: sourceKey(clip), time: (Number(clip.offset) || 0) + into * speedOf(clip) };
}

/** Where a source moment plays now. A moment that was cut lands on the next kept one. */
function timelineTimeFor(clips, anchor) {
    let kept = null;
    let next = null;
    for (const clip of clips) {
        if (sourceKey(clip) !== anchor.source) continue;
        const from = Number(clip.offset) || 0;
        const to = from + Number(clip.duration) * speedOf(clip);
        const start = Number(clip.start) || 0;
        if (anchor.time >= from - EPS && anchor.time < to - EPS) {
            const time = start + Math.max(0, anchor.time - from) / speedOf(clip);
            if (kept === null || time < kept) kept = time;
        } else if (from >= anchor.time && (!next || from < next.from)) {
            next = { from, time: start };
        }
    }
    return kept ?? next?.time ?? null;
}

/**
 * New positions for the anchored markers. `moves` are markers whose start or
 * length changed; `drops` are markers whose section no longer exists (cut to
 * the end, or collapsed onto the following chapter). Markers without an anchor
 * are left alone.
 */
export function planChapterRemap(tracks) {
    const clips = footage(tracks);
    const end = clips.reduce((max, c) => Math.max(max, (Number(c.start) || 0) + Number(c.duration)), 0);
    const markers = (Array.isArray(tracks) ? tracks : []).flatMap(track => (track.clips || [])
        .filter(clip => isMarker(clip) && clip.metadata?.chapterAnchor)
        .map(clip => ({ trackId: track.id, clip, time: timelineTimeFor(clips, clip.metadata.chapterAnchor) })));
    const moves = [];
    const drops = [];
    const renames = [];
    // With no footage left there is nothing to measure against.
    if (!clips.length) return { moves, drops, renames };

    for (const m of markers.filter(m => m.time === null)) drops.push({ trackId: m.trackId, clipId: m.clip.id });
    const placed = markers.filter(m => m.time !== null)
        .sort((a, b) => (a.time - b.time) || (a.clip.metadata.chapterAnchor.time - b.clip.metadata.chapterAnchor.time));
    const surviving = [];
    placed.forEach((m, i) => {
        const nextTime = i + 1 < placed.length ? placed[i + 1].time : end;
        const duration = nextTime - m.time;
        if (duration < 0.1) {
            drops.push({ trackId: m.trackId, clipId: m.clip.id });
            return;
        }
        surviving.push(m);
        if (Math.abs(m.time - (Number(m.clip.start) || 0)) > EPS
            || Math.abs(duration - (Number(m.clip.duration) || 0)) > EPS) {
            moves.push({ trackId: m.trackId, clipId: m.clip.id, start: m.time, duration });
        }
    });
    let chapterNumber = 0;
    for (const marker of surviving) {
        if (marker.clip.chapterRole !== 'chapter') continue;
        chapterNumber++;
        const oldLabel = String(marker.clip.label || marker.clip.name || '');
        const nextLabel = oldLabel.replace(/^Chapter\s+\d+\b/i, `Chapter ${chapterNumber}`);
        if (nextLabel !== oldLabel || Number(marker.clip.chapterNumber) !== chapterNumber) {
            renames.push({ trackId: marker.trackId, clipId: marker.clip.id, label: nextLabel, chapterNumber });
        }
    }
    return { moves, drops, renames };
}
