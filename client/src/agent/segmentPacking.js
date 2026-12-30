/**
 * segmentPacking.js (R91): where the kept parts of a cut land on the timeline.
 * Pure, no imports. Used by MediaExecutionEngine._applySegmentsToTimeline.
 *
 * The server's silence / filler segments cover the WHOLE source file. The
 * clips being re-cut may already be cut (an earlier silence pass, a short
 * extracted for a reel), so only the parts of a segment that the clips still
 * show may take timeline space. Packing whole segments gave every range an
 * earlier cut removed its length back, as a black gap.
 */

/** Merged source ranges [from, to] shown by these clips (source seconds). */
export function sourceCoverage(clips) {
    const ranges = (Array.isArray(clips) ? clips : [])
        .map(c => {
            const from = Number(c?.offset) || 0;
            const speed = Number(c?.speed) > 0 ? Number(c.speed) : 1;
            return [from, from + (Number(c?.duration) || 0) * speed];
        })
        .filter(([a, b]) => b - a > 1e-3)
        .sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const r of ranges) {
        const last = out[out.length - 1];
        if (last && r[0] <= last[1] + 0.02) last[1] = Math.max(last[1], r[1]);
        else out.push([r[0], r[1]]);
    }
    return out;
}

/**
 * @param {Array<{start:number, duration:number}>} segments kept source ranges
 * @param {Array} baseClips the clips being replaced (offset, duration, speed)
 * @param {number} startAt timeline second where the first piece goes
 * @returns {{pieces: Array<{start,duration,srcEnd,outStart,speed}>, end: number}}
 */
export function packSegments(segments, baseClips, startAt = 0) {
    const clips = Array.isArray(baseClips) ? baseClips : [];
    const speedAtSource = (t) => {
        const c = clips.find(bc => {
            const from = Number(bc.offset) || 0;
            return t >= from - 0.01 && t < from + (Number(bc.duration) || 0) * (Number(bc.speed) || 1);
        });
        return (c && Number(c.speed) > 0) ? Number(c.speed) : 1;
    };
    const covered = sourceCoverage(clips);
    const ordered = (Array.isArray(segments) ? segments : []).slice().sort((a, b) => a.start - b.start);
    let acc = startAt;
    const pieces = [];
    for (const seg of ordered) {
        const segEnd = seg.start + seg.duration;
        for (const [cFrom, cTo] of covered) {
            const from = Math.max(seg.start, cFrom);
            const to = Math.min(segEnd, cTo);
            if (to - from < 0.05) continue;
            const speed = speedAtSource(from);
            pieces.push({ ...seg, start: from, duration: to - from, srcEnd: to, outStart: acc, speed });
            acc += (to - from) / speed;
        }
    }
    return { pieces, end: acc };
}

/**
 * True when the clips sit back to back on the timeline AND show the source in
 * order. Only then can every kept piece be packed in one run from the first
 * clip; otherwise (other clips cut in between, or pieces reordered) the run
 * lands on top of the clips in between.
 */
export function clipsAreOneRun(baseClips, tolerance = 0.05) {
    const sorted = (Array.isArray(baseClips) ? baseClips : []).slice().sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const cur = sorted[i];
        const prevEnd = (Number(prev.start) || 0) + (Number(prev.duration) || 0);
        if (Math.abs((Number(cur.start) || 0) - prevEnd) > tolerance) return false;
        if ((Number(cur.offset) || 0) < (Number(prev.offset) || 0) - tolerance) return false;
    }
    return true;
}

/**
 * Re-cut each clip where it stands. Each clip keeps the parts of its own
 * source that survive, packed from its own (shifted) start; everything after
 * a clip moves left by what that clip lost.
 *
 * @returns {{ perClip: Array<{clip, pieces, startAt, kept, removed}>, shiftAt: (t:number)=>number }}
 *   shiftAt(t) = how far left a clip that started at timeline t must move.
 */
export function packSegmentsPerClip(segments, baseClips) {
    const sorted = (Array.isArray(baseClips) ? baseClips : []).slice().sort((a, b) => a.start - b.start);
    const removedBefore = []; // [{ end, removed }]
    let shift = 0;
    const perClip = sorted.map(clip => {
        const startAt = (Number(clip.start) || 0) - shift;
        const { pieces, end } = packSegments(segments, [clip], startAt);
        const kept = end - startAt;
        const removed = Math.max(0, (Number(clip.duration) || 0) - kept);
        shift += removed;
        removedBefore.push({ end: (Number(clip.start) || 0) + (Number(clip.duration) || 0), removed });
        return { clip, pieces, startAt, kept, removed };
    });
    const shiftAt = (t) => removedBefore.reduce((sum, r) => (r.end <= t + 0.01 ? sum + r.removed : sum), 0);
    return { perClip, shiftAt };
}

export default { sourceCoverage, packSegments, clipsAreOneRun, packSegmentsPerClip };
