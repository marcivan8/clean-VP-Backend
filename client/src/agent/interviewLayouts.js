import { frameForPreset, sourceAspectOf } from '../motion/LayoutPresets.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function parseAspect(value) {
    const [w, h] = String(value || '16:9').split(':').map(Number);
    return w > 0 && h > 0 ? w / h : 16 / 9;
}

function cropForSpeaker(scene, speaker) {
    const segment = (scene?.segments || []).find(item => item?.speaker === speaker
        && Number(item?.cropW) > 0 && Number(item?.cropH) > 0);
    return segment ? {
        angle: segment.angle || 'speaker', speaker,
        scale: segment.scale || 1, x: segment.x || 0, y: segment.y || 0,
        cropX: segment.cropX, cropY: segment.cropY, cropW: segment.cropW, cropH: segment.cropH,
    } : null;
}

/**
 * Apply the explicit two-person layout to already analyzed single-camera
 * interview clips. Mutates only a cloned track list and returns a new list.
 */
export function buildInterviewLayoutTracks(tracks, layout, { assets = [], scenes = {}, aspectRatio = '16:9', mainSpeaker = 'guest', smallSpeaker = 'interviewer' } = {}) {
    const output = (tracks || []).map(track => ({ ...track, clips: (track.clips || []).map(clip => ({ ...clip })) }));
    const frameAspect = parseAspect(aspectRatio);
    const layoutName = String(layout || '').toLowerCase();
    if (!['split', 'pip'].includes(layoutName)) return { tracks: output, affected: 0, layout: layoutName };

    const baseTracks = output.filter(track => track.type === 'video');
    const overlayClips = [];
    let affected = 0;
    for (const track of baseTracks) {
        for (const clip of track.clips || []) {
            const scene = scenes[clip.assetId];
            const host = scene?.host;
            const guest = scene?.guest;
            if (!host || !guest) continue;
            const interviewerSpeaker = scene?.hostRole === 'guest' ? guest : host;
            const guestSpeaker = interviewerSpeaker === host ? guest : host;
            const interviewerCrop = cropForSpeaker(scene, interviewerSpeaker);
            const guestCrop = cropForSpeaker(scene, guestSpeaker);
            if (!interviewerCrop || !guestCrop) continue;
            const sourceAspect = sourceAspectOf(clip, assets);
            if (layoutName === 'split') {
                // Each person gets one half of the same shot. Keep the guest on
                // the right and interviewer on the left for a stable interview
                // reading order, independent of which camera crop is active.
                clip.name = 'Interviewer · split screen';
                clip.frame = { preset: 'duo', x: 0, y: 0, w: 0.5, h: 1, fit: 'cover', focusX: 0.5, focusY: 0.5 };
                clip.virtualCam = interviewerCrop;
                overlayClips.push({
                    ...clip,
                    id: `${clip.id}-interview-split-guest`,
                    name: 'Guest · split screen',
                    frame: { preset: 'duo', x: 0.5, y: 0, w: 0.5, h: 1, fit: 'cover', focusX: 0.5, focusY: 0.5 },
                    virtualCam: guestCrop,
                    muted: true,
                    volume: 0,
                    keyframes: undefined,
                    animations: [],
                    transition: undefined,
                });
            } else {
                // The guest is the primary image; the interviewer is the small
                // inset. The inset stays clear of the lower caption band.
                const mainIsGuest = mainSpeaker === 'guest';
                const mainCrop = mainIsGuest ? guestCrop : interviewerCrop;
                const smallCrop = smallSpeaker === 'guest' ? guestCrop : interviewerCrop;
                clip.name = `${mainIsGuest ? 'Guest' : 'Interviewer'} · full frame`;
                clip.virtualCam = mainCrop;
                const frame = frameForPreset('pip', {
                    frameAspect,
                    sourceAspect,
                    corner: 'tr',
                });
                if (!frame) continue;
                overlayClips.push({
                    ...clip,
                    id: `${clip.id}-interview-pip-interviewer`,
                    name: `${smallSpeaker === 'guest' ? 'Guest' : 'Interviewer'} · picture in picture`,
                    frame,
                    virtualCam: smallCrop,
                    muted: true,
                    volume: 0,
                    keyframes: undefined,
                    animations: [],
                    transition: undefined,
                });
            }
            affected += 1;
        }
    }
    if (!affected) return { tracks: output, affected: 0, layout: 'pip' };
    output.push({ id: `interview-${layoutName}-${Date.now()}`, type: 'overlay', name: layoutName === 'pip' ? 'Interviewer picture in picture' : 'Guest split-screen crops', order: -1, clips: overlayClips });
    return { tracks: output, affected, layout: layoutName };
}

export default { buildInterviewLayoutTracks };
