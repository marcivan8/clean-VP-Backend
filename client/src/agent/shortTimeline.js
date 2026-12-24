/**
 * client/src/agent/shortTimeline.js
 *
 * R92 round B: turn one window of the main edit into a stand-alone short,
 * WITHOUT touching the main edit. Pure: tracks in, new tracks out. The Shorts
 * panel sends the result straight to the normal export (same compositor,
 * caption program and camera motion as any export).
 *
 * What changes for the short:
 *   - every clip is trimmed to the window and moved so the short starts at 0
 *     (source offsets advance by the trimmed head, speed included);
 *   - caption word times move with their clip (they are absolute times);
 *   - video clips get a 9:16 crop centred on the speaker (the same
 *     fillFrameCrop the Reel style uses), unless the user set their own crop;
 *   - captions move into the platform's safe zone (above the bottom UI);
 *   - a transition on the very last clip is dropped (nothing comes after it);
 *   - two people side by side in a wide shot (a duo scene analysis exists
 *     for the asset): the host goes in the top half, the guest in the bottom
 *     half (DuoSplit.js). Existing multicam speaker close-ups stay single;
 *     captions move to the seam only while a split shot is visible.
 */

import { computeReframePlan, fillFrameCrop, sourceAspectOf } from '../motion/LayoutPresets.js';
import { duoAnchorsFromScene, duoSplitFrames } from '../motion/DuoSplit.js';

const EPS = 1e-3;

function isCaptionClip(clip, track) {
    return track?.type === 'text' && ((Array.isArray(clip?.words) && clip.words.length > 0)
        || clip?.style === 'subtitle' || String(clip?.clipId || clip?.id || '').startsWith('caption-'));
}

function speakerKey(value) {
    return value == null ? '' : String(value).trim().toLocaleLowerCase();
}

/** Use cached interview face anchors for clips that do not yet have a crop. */
function cropFromSceneAnalysis(clip, scenes, assets, frameAspect) {
    const scene = scenes?.[clip?.assetId];
    const anchors = (scene?.layout?.anchors || []).filter(row =>
        Number.isFinite(Number(row?.anchor?.cx)) && Number.isFinite(Number(row?.anchor?.cy)));
    if (!anchors.length) return null;
    const sourceStart = Number(clip.offset) || 0;
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    const sourceEnd = sourceStart + (Number(clip.duration) || 0) * speed;
    const speaking = (scene.segments || [])
        .map(segment => ({
            segment,
            overlap: Math.max(0, Math.min(sourceEnd, Number(segment?.end) || 0)
                - Math.max(sourceStart, Number(segment?.start) || 0)),
        }))
        .filter(row => row.overlap > 0)
        .sort((a, b) => b.overlap - a.overlap)[0]?.segment;
    const speaker = clip.virtualCam?.speaker || speaking?.speaker || null;
    const key = speakerKey(speaker);
    // Speaker IDs are local to each diarization run. Match the ID emitted by
    // that asset's scene analysis, ignoring harmless case/whitespace drift.
    // In a multi-person scene, never substitute the other person's anchor:
    // that turns a missing identity match into a confidently wrong crop.
    const row = (key && anchors.find(item => speakerKey(item.speaker) === key))
        || (!key && (scene.mode === 'solo' || anchors.length === 1) ? anchors[0] : null);
    if (!row?.anchor) return null;
    const sourceAspect = sourceAspectOf(clip, assets);
    const crop = fillFrameCrop({
        bboxTrack: [{ t: sourceStart, cx: Number(row.anchor.cx) }],
        sourceStart, duration: sourceEnd - sourceStart, sourceAspect, frameAspect,
    });
    return crop?.crop ? { ...crop.crop, subjectAware: true, faceAware: true, speaker } : null;
}

/** Shift clip-local keyframes when a short trims the head of a clip. */
function shiftKeyframes(keyframes, head, duration) {
    if (!keyframes || typeof keyframes !== 'object') return keyframes;
    const shift = list => Array.isArray(list)
        ? list.map(k => ({ ...k, time: Math.round(((Number(k.time) || 0) - head) * 1000) / 1000 }))
            .filter(k => k.time >= -EPS && k.time <= duration + EPS)
        : list;
    if (Array.isArray(keyframes)) return shift(keyframes);
    return Object.fromEntries(Object.entries(keyframes).map(([prop, list]) => [prop, shift(list)]));
}

/**
 * A compound graphic is stored as one timeline clip, but its children keep
 * independent start times. Trim those children with the parent or a short
 * beginning halfway through a graphic will replay its opening animation.
 */
function sliceCompoundLayers(clip, originalStart, visibleStart, visibleEnd) {
    if (!clip?.isCompound || !Array.isArray(clip.compoundLayers)) return clip?.compoundLayers;
    return clip.compoundLayers.flatMap(layer => {
        if (!layer || typeof layer !== 'object') return [];
        const relativeStart = Number.isFinite(Number(layer.relativeStart))
            ? Number(layer.relativeStart)
            : (Number(layer.start) || 0);
        const childStart = originalStart + relativeStart;
        const childDuration = Number(layer.duration) > 0 ? Number(layer.duration) : (Number(clip.duration) || 0);
        const childEnd = childStart + childDuration;
        const start = Math.max(childStart, visibleStart);
        const end = Math.min(childEnd, visibleEnd);
        if (end <= start + EPS) return [];
        const childHead = start - childStart;
        const duration = Math.round((end - start) * 1000) / 1000;
        const next = {
            ...layer,
            relativeStart: Math.round((start - visibleStart) * 1000) / 1000,
            duration,
        };
        if (Number.isFinite(Number(layer.offset))) {
            const speed = Number(layer.speed) > 0 ? Number(layer.speed) : 1;
            next.offset = Math.round(((Number(layer.offset) || 0) + childHead * speed) * 1000) / 1000;
        }
        if (Array.isArray(layer.words)) {
            next.words = layer.words
                .filter(w => Number(w?.end) > start && Number(w?.start) < end)
                .map(w => ({ ...w, start: Math.max(0, Number(w.start) - visibleStart), end: Math.max(0, Number(w.end) - visibleStart) }));
        }
        if (layer.keyframes && typeof layer.keyframes === 'object') {
            next.keyframes = shiftKeyframes(layer.keyframes, childHead, duration);
        }
        return [next];
    });
}

/**
 * Cut every track down to [start, end] and shift it to start at 0.
 * @returns {{tracks:Array, duration:number}}
 */
export function sliceTimeline(tracks, start, end) {
    const a = Math.max(0, Number(start) || 0);
    const b = Math.max(a, Number(end) || 0);
    const out = [];
    for (const track of tracks || []) {
        const clips = [];
        for (const c of track.clips || []) {
            const cs = Number(c.start) || 0;
            const ce = cs + (Number(c.duration) || 0);
            if (ce <= a + EPS || cs >= b - EPS) continue;
            const ns = Math.max(cs, a);
            const ne = Math.min(ce, b);
            const head = ns - cs;
            const speed = Number(c.speed) > 0 ? Number(c.speed) : 1;
            const clip = {
                ...c,
                start: Math.round((ns - a) * 1000) / 1000,
                duration: Math.round((ne - ns) * 1000) / 1000,
            };
            if (Number.isFinite(Number(c.offset))) clip.offset = Math.round(((Number(c.offset) || 0) + head * speed) * 1000) / 1000;
            if (c.keyframes && typeof c.keyframes === 'object') {
                clip.keyframes = shiftKeyframes(c.keyframes, head, ne - ns);
            }
            if (c.isCompound && Array.isArray(c.compoundLayers)) {
                clip.compoundLayers = sliceCompoundLayers(c, cs, ns, ne);
            }
            if (Array.isArray(c.words)) {
                clip.words = c.words
                    .filter(w => Number(w?.end) > ns && Number(w?.start) < ne)
                    .map(w => ({ ...w, start: Math.max(0, Number(w.start) - a), end: Math.max(0, Number(w.end) - a) }));
            }
            // A trimmed head means keyframes/animations authored at clip time 0
            // would now start late; shift what we can, drop what fell off.
            clips.push(clip);
        }
        out.push({ ...track, clips });
    }
    return { tracks: out, duration: Math.round((b - a) * 1000) / 1000 };
}

/**
 * Build the export-ready short.
 * @param {Array} tracks main-edit tracks
 * @param {{start:number, end:number}} short
 * @param {{assets?:Array, profile?:object, frameAspect?:number, pad?:{before:number, after:number}}} opts
 * @returns {{tracks:Array, duration:number, aspectRatio:string, reframed:number}}
 */
export function buildShortTimeline(tracks, short, opts = {}) {
    const profile = opts.profile || null;
    const pad = opts.pad || { before: 0.15, after: 0.3 };
    const total = (tracks || []).reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
    const start = Math.max(0, (Number(short?.start) || 0) - pad.before);
    const end = Math.min(total || Infinity, (Number(short?.end) || 0) + pad.after);
    const { tracks: sliced, duration } = sliceTimeline(tracks, start, end);

    const aspectRatio = profile?.aspectRatio || '9:16';
    const [aw, ah] = aspectRatio.split(':').map(Number);
    const frameAspect = Number(opts.frameAspect) > 0 ? Number(opts.frameAspect) : aw / ah;

    // R100: the per-clip crop maths (fillFrameCrop + the aspectOf/assetOf
    // lookups) is shared with the live editor's reframeToFrame()
    // (useTimelineStore.js) via computeReframePlan() -- the short/repurposing
    // pipeline gets the SAME intelligent, subject-aware reframe instead of a
    // second, separately-maintained copy of the same logic.
    const { work } = computeReframePlan(sliced, { frameAspect, assets: opts.assets, aspectRatio });
    const cropByKey = new Map(work.map(w => [`${w.trackId}::${w.clipId}`, w.crop]));

    let reframed = 0;
    let lastVideoEnd = -1;
    let lastVideo = null;
    for (const track of sliced) {
        for (const c of track.clips) {
            if (track.type === 'video' && (!c.type || c.type === 'video')) {
                const ce = c.start + c.duration;
                if (ce > lastVideoEnd) { lastVideoEnd = ce; lastVideo = c; }
                const key = `${track.id}::${c.id}`;
                if (cropByKey.has(key)) {
                    let crop = cropByKey.get(key);
                    // The shared crop planner returns a centred fallback when
                    // no bbox track exists. Prefer a cached face/speaker
                    // anchor before accepting that non-subject-aware crop.
                    if (!crop?.subjectAware) {
                        const sceneCrop = cropFromSceneAnalysis(c, opts.sceneAnalysisByAsset, opts.assets, frameAspect);
                        if (sceneCrop) crop = { ...sceneCrop, reframe: aspectRatio };
                    }
                    if (crop) { c.virtualCam = { ...(c.virtualCam || {}), ...crop }; reframed += 1; }
                    else delete c.virtualCam;
                } else {
                    // Reframe around the person who speaks in this source
                    // interval when a scene pass already found their face.
                    // This covers wide camera shots as well as multicam crops;
                    // without an anchor, keep the safe full-height fallback.
                    const sceneCrop = cropFromSceneAnalysis(c, opts.sceneAnalysisByAsset, opts.assets, frameAspect);
                    if (sceneCrop) {
                        c.virtualCam = { ...(c.virtualCam || {}), ...sceneCrop, reframe: aspectRatio };
                        reframed += 1;
                    }
                }
                // Multicam crops were authored for the main project's frame
                // shape (often 16:9). Keep their speaker choice, but rebuild
                // the crop for the short's target aspect around that speaker
                // instead of squeezing the landscape crop into a portrait frame.
                const angle = String(c.virtualCam?.angle || '').toLowerCase();
                const speakerFocused = /^(?:speakera|speakerb|reactiona|reactionb|mid|close)$/.test(angle);
                if (speakerFocused) {
                    const sourceAspect = sourceAspectOf(c, opts.assets);
                    const cam = c.virtualCam;
                    const cropW = Number(cam.cropW);
                    const cropX = Number(cam.cropX);
                    const centerX = Number.isFinite(cropW) && cropW > 0 && cropW < 1
                        && Number.isFinite(cropX) ? cropX + cropW / 2
                        : Number.isFinite(Number(cam.x)) ? 0.5 + Number(cam.x) : 0.5;
                    const cameraCrop = fillFrameCrop({
                        bboxTrack: [{ t: Number(c.offset) || 0, cx: centerX }],
                        sourceStart: Number(c.offset) || 0,
                        duration: (Number(c.duration) || 0) * (Number(c.speed) > 0 ? Number(c.speed) : 1),
                        sourceAspect,
                        frameAspect,
                    });
                    if (cameraCrop?.crop) {
                        c.virtualCam = {
                            ...cam,
                            ...cameraCrop.crop,
                            reframe: aspectRatio,
                            subjectAware: true,
                        };
                        reframed += 1;
                    }
                }
            }
            if (profile && isCaptionClip(c, track)) {
                c.y = profile.captionY;
                c.x = 50;
                c.position = undefined;
            }
        }
    }
    if (lastVideo?.transition) delete lastVideo.transition;

    const duoSplit = opts.duo === false ? 0 : applyDuoSplit(sliced, {
        frameAspect, assets: opts.assets, scenes: opts.sceneAnalysisByAsset,
    });
    positionDuoCaptions(sliced, { splitY: DUO_CAPTION_Y, soloY: profile?.captionY });

    return { tracks: sliced, duration, aspectRatio, reframed, duoSplit };
}

/** Caption height for the stacked split: on the seam between the halves. */
export const DUO_CAPTION_Y = 50;
export const DUO_TRACK_ID = 'track-short-duo';

/** Keep caption placement in sync with the framing underneath each caption. */
export function positionDuoCaptions(tracks, { splitY = DUO_CAPTION_Y, soloY = 72 } = {}) {
    const splitRanges = (tracks || []).flatMap(track => track.type === 'overlay'
        ? (track.clips || []).filter(clip => clip.duoSplit === 'top').map(clip => ({
            start: Number(clip.start) || 0,
            end: (Number(clip.start) || 0) + (Number(clip.duration) || 0),
        }))
        : []);
    for (const track of tracks || []) {
        if (track.type !== 'text') continue;
        for (const clip of track.clips || []) {
            if (!isCaptionClip(clip, track)) continue;
            const wordStart = Array.isArray(clip.words) && clip.words.length
                ? Math.min(...clip.words.map(word => Number(word?.start)).filter(Number.isFinite)) : NaN;
            const wordEnd = Array.isArray(clip.words) && clip.words.length
                ? Math.max(...clip.words.map(word => Number(word?.end)).filter(Number.isFinite)) : NaN;
            const start = Number.isFinite(wordStart) ? wordStart : Number(clip.start) || 0;
            const end = Number.isFinite(wordEnd) ? wordEnd : start + (Number(clip.duration) || 0);
            // Only captions over a split shot move. The others keep the place
            // polish chose (safe zone, clear of the hook, reference video).
            if (splitRanges.some(range => end > range.start + EPS && start < range.end - EPS)) {
                clip.y = splitY;
                clip.x = Number.isFinite(Number(clip.x)) ? clip.x : 50;
                clip.position = undefined;
            } else if (!Number.isFinite(Number(clip.y))) {
                clip.y = Number.isFinite(Number(soloY)) ? Number(soloY) : 72;
            }
        }
    }
    return splitRanges.length;
}

/**
 * Stack the two speakers. For every base-track video clip whose asset has a
 * usable duo analysis, adds two muted, framed copies of it (host on top,
 * guest below) on an overlay track drawn under the short's other graphics.
 * The base clip stays underneath, fully covered; it keeps the audio.
 * Mutates `tracks`. Returns how many clips were split.
 */
export function applyDuoSplit(tracks, { frameAspect, assets = [], scenes = null } = {}) {
    if (!scenes || typeof scenes !== 'object') return 0;
    const base = (tracks || []).find(t => t.type === 'video');
    if (!base) return 0;
    const halves = [];
    let split = 0;
    for (const c of base.clips || []) {
        if (c.type && c.type !== 'video') continue;
        // Virtual multicam already chose a single-speaker close-up for these
        // shots. Keep it intact; the wide master shot is where the two-person
        // split adds information. Untagged footage still gets the duo layout.
        const cameraAngle = String(c.virtualCam?.angle || '').toLowerCase();
        if (cameraAngle && cameraAngle !== 'wide') continue;
        const anchors = duoAnchorsFromScene(scenes[c.assetId]);
        if (!anchors) continue;
        const frames = duoSplitFrames({ ...anchors, sourceAspect: sourceAspectOf(c, assets), frameAspect });
        if (!frames) continue;
        // The base is fully covered by the two halves: a background matte on it
        // would be rendered for nothing. shortPolish skips camera moves on it.
        c.duoSplit = true;
        delete c.layerMask;
        delete c.layerTarget;
        const half = (frame, role) => ({
            ...c,
            id: `${c.id}-duo-${role}`,
            type: 'video',
            name: role === 'top' ? 'Host' : 'Guest',
            frame,
            fit: 'cover',
            muted: true,
            volume: 0,
            animations: [],
            keyframes: undefined,
            virtualCam: undefined,
            transition: undefined,
            duoSplit: role,
        });
        halves.push(half(frames.top, 'top'), half(frames.bottom, 'bottom'));
        split += 1;
    }
    if (split === 0) return 0;
    const minOrder = Math.min(0, ...(tracks || []).filter(t => t.type === 'overlay' && Number.isFinite(Number(t.order))).map(t => Number(t.order)));
    const firstOverlay = tracks.findIndex(t => t.type === 'overlay');
    const track = { id: DUO_TRACK_ID, type: 'overlay', name: 'Split speakers', order: minOrder - 1, clips: halves };
    if (firstOverlay >= 0) tracks.splice(firstOverlay, 0, track);
    else tracks.push(track);
    return split;
}

export default { sliceTimeline, buildShortTimeline, applyDuoSplit, positionDuoCaptions };
