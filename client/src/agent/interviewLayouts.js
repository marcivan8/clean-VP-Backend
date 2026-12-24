import { applyDuoSplit } from './shortTimeline.js';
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
export function buildInterviewLayoutTracks(tracks, layout, { assets = [], scenes = {}, aspectRatio = '16:9' } = {}) {
    const output = (tracks || []).map(track => ({ ...track, clips: (track.clips || []).map(clip => ({ ...clip })) }));
    const frameAspect = parseAspect(aspectRatio);
    const layoutName = String(layout || '').toLowerCase();
    if (layoutName === 'split') {
        const split = applyDuoSplit(output, { frameAspect, assets, scenes });
        return { tracks: output, affected: split, layout: 'split' };
    }
    if (layoutName !== 'pip') return { tracks: output, affected: 0, layout: layoutName };

    const baseTracks = output.filter(track => track.type === 'video');
    const overlayClips = [];
    let affected = 0;
    for (const track of baseTracks) {
        for (const clip of track.clips || []) {
            const scene = scenes[clip.assetId];
            const host = scene?.host;
            const guest = scene?.guest;
            if (!host || !guest) continue;
            const hostCrop = cropForSpeaker(scene, host);
            const guestCrop = cropForSpeaker(scene, guest);
            if (!hostCrop || !guestCrop) continue;
            const frame = frameForPreset('pip', {
                frameAspect,
                sourceAspect: sourceAspectOf(clip, assets),
                corner: 'br',
            });
            if (!frame) continue;
            clip.virtualCam = hostCrop;
            overlayClips.push({
                ...clip,
                id: `${clip.id}-interview-pip-guest`,
                name: 'Guest · picture in picture',
                frame,
                virtualCam: guestCrop,
                muted: true,
                volume: 0,
                keyframes: undefined,
                animations: [],
                transition: undefined,
            });
            affected += 1;
        }
    }
    if (!affected) return { tracks: output, affected: 0, layout: 'pip' };
    output.push({ id: `interview-pip-${Date.now()}`, type: 'overlay', name: 'Guest picture in picture', order: -1, clips: overlayClips });
    return { tracks: output, affected, layout: 'pip' };
}

export default { buildInterviewLayoutTracks };
