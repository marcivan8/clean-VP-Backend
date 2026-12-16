import { authFetch } from '../utils/authFetch.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { captureReviewFrame } from '../motion/captureReviewFrame.js';
import { findNode, updateNode } from '../motion/SceneSchema.js';
import { unresolvedVisualFindings } from './sceneCompositionQuality.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function settlePreview(surface) {
    await new Promise(resolve => {
        const raf = window.requestAnimationFrame || (callback => setTimeout(callback, 16));
        raf(() => raf(resolve));
    });
    const videos = Array.from(surface?.querySelectorAll('video') || [])
        .filter(video => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
    if (!videos.length) {
        await wait(120);
        return;
    }
    await Promise.race([
        Promise.all(videos.map(video => new Promise(resolve => {
            if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(resolve);
            else if (!video.seeking) resolve();
            else video.addEventListener('seeked', resolve, { once: true });
        }))),
        wait(700),
    ]);
}

function boundedEdit(clip, edit, trackType, timelineDuration) {
    if (!clip || !edit || trackType === 'video' || trackType === 'audio') return null;
    const patch = {};
    const position = {};
    for (const key of ['x', 'y']) {
        const proposed = Number(edit.transform?.[key]);
        const current = Number(clip[key]);
        if (!Number.isFinite(proposed) || !Number.isFinite(current)) continue;
        const value = Math.max(5, Math.min(95, proposed));
        if (Math.abs(value - current) <= 18 && Math.abs(value - current) >= 0.5) position[key] = value;
    }
    if (Object.keys(position).length) Object.assign(patch, position);

    if (trackType === 'text' && Number.isFinite(Number(edit.style?.fontSize))) {
        const current = Number(clip.fontSize);
        const proposed = Number(edit.style.fontSize);
        if (current > 0 && proposed >= current * 0.75 && proposed <= current * 1.25 && Math.abs(proposed - current) >= 1) {
            patch.fontSize = Math.round(proposed);
        }
    }

    const currentDuration = Number(clip.duration);
    const proposedDuration = Number(edit.duration);
    if (currentDuration >= 0.4 && Number.isFinite(proposedDuration)) {
        const maxDelta = Math.max(0.1, Math.min(0.45, currentDuration * 0.12));
        const value = Math.max(0.4, Math.min(timelineDuration - Number(clip.start || 0), proposedDuration));
        if (Math.abs(value - currentDuration) <= maxDelta && Math.abs(value - currentDuration) >= 0.05) patch.duration = value;
    }
    return Object.keys(patch).length ? patch : null;
}

export { selectAutoFinishReviewLayers } from './autoFinishVisualReviewSelection.js';
import { selectAutoFinishReviewLayers } from './autoFinishVisualReviewSelection.js';

/** Review actual Auto Reel preview frames and apply only bounded edits to generated graphics. */
export async function reviewAutoFinishVisuals({ generatedLayers = [], scenePlan = null, storyCoverage = null, referenceStyleProfile = null, signal } = {}) {
    const layers = selectAutoFinishReviewLayers(generatedLayers, 4);
    if (!layers.length || typeof window === 'undefined' || typeof document === 'undefined') {
        return { status: 'not_reviewed', reason: 'no_generated_graphics' };
    }

    const store = useTimelineStore.getState();
    const initialTime = Number(store.currentTime) || 0;
    const wasPlaying = Boolean(store.isPlaying);
    const surface = document.querySelector('[data-scene-review-surface]');
    if (!surface) return { status: 'not_reviewed', reason: 'preview_unavailable' };

    try {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        if (wasPlaying) store.setIsPlaying(false);
        const frames = [];
        for (const [index, item] of layers.entries()) {
            if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
            const clip = item.clip;
            const start = Math.max(0, Number(clip.start) || 0);
            const duration = Math.max(0.2, Number(clip.duration) || 0.2);
            const time = Math.min(Math.max(0, Number(useTimelineStore.getState().duration) || start + duration), start + duration * 0.52);
            useTimelineStore.getState().seek(time);
            try { useTimelineStore.getState().playerRef?.requestRender?.(); } catch { /* seek already requested a render */ }
            await settlePreview(surface);
            frames.push({ beat: index + 1, label: clip.name || clip.content || item.track.name || 'Generated graphic', time, image: await captureReviewFrame(surface) });
        }

        const directions = (Array.isArray(scenePlan?.beats) ? scenePlan.beats : []).slice(0, 12).map((beat, index) => ({
            beat: index + 1,
            kind: String(beat?.kind || 'graphic'),
            component: String(beat?.visual?.component || beat?.component || ''),
            preset: String(beat?.visual?.preset || beat?.preset || ''),
            direction: String(beat?.direction || beat?.visualDirection || '').slice(0, 240),
        }));
        const sceneLayers = layers.slice(0, 24).map(({ track, clip }) => ({
            id: clip.id,
            type: track.type === 'text' ? 'text' : 'shape',
            name: clip.name || track.name || 'Generated graphic',
            text: clip.content || clip.text || '',
            x: clip.x,
            y: clip.y,
            duration: clip.duration,
        }));
        const response = await authFetch('/api/motion/scene-review', {
            method: 'POST',
            signal,
            body: JSON.stringify({
                reviewMode: 'auto_finish',
                frames,
                scene: {
                    name: 'Auto Reel finish', tone: scenePlan?.tone || 'punchy', directions, layers: sceneLayers,
                    storyCoverage: {
                        ...(storyCoverage && typeof storyCoverage === 'object' ? storyCoverage : {}),
                        durationSec: Number(storyCoverage?.durationSec) || Number(useTimelineStore.getState().duration) || 0,
                        sampleCount: frames.length,
                        bodySceneCount: Number(storyCoverage?.bodySceneCount) || layers.filter(item => /short-storyboard-|short-timed-|short-moment-/.test(String(item.clip.id))).length,
                        sampleTimes: frames.map(frame => Math.round(frame.time * 100) / 100),
                    },
                    referenceStyle: referenceStyleProfile ? {
                        confidence: referenceStyleProfile.confidence,
                        visualTone: referenceStyleProfile.visualTone,
                        motionEnergy: referenceStyleProfile.motionEnergy,
                        captionTreatment: referenceStyleProfile.captionTreatment,
                        graphicsDensity: referenceStyleProfile.graphicsDensity,
                        transitionPacing: referenceStyleProfile.transitionPacing,
                        durationSec: referenceStyleProfile.durationSec,
                        colorPalette: (referenceStyleProfile.colorPalette || []).slice(0, 5),
                        motifs: (referenceStyleProfile.motifs || []).slice(0, 5),
                        titleTreatment: referenceStyleProfile.titleTreatment || null,
                        titleComponent: referenceStyleProfile.titleComponent || null,
                        titlePreset: referenceStyleProfile.titlePreset || null,
                        titleStyle: referenceStyleProfile.titleStyle || null,
                        captionStyle: referenceStyleProfile.captionStyle || null,
                        transitionTypes: (referenceStyleProfile.transitionTypes || []).slice(0, 5),
                        sceneDirections: (referenceStyleProfile.sceneDirections || []).slice(0, 12),
                        motionCues: (referenceStyleProfile.motionCues || []).slice(0, 8),
                    } : null,
                },
            }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Visual review failed (${response.status}).`);

        const byId = new Map(layers.map(item => [String(item.clip.id), item]));
        const applied = [];
        for (const finding of Array.isArray(result.findings) ? result.findings : []) {
            const edit = finding?.edit;
            const target = byId.get(String(edit?.nodeId || ''));
            if (!target) continue;
            const patch = boundedEdit(target.clip, edit, target.track.type, Number(useTimelineStore.getState().duration) || Infinity);
            if (!patch) continue;
            const updated = useTimelineStore.getState().updateClip(target.track.id, target.clip.id, patch, { skipHistory: true });
            if (updated !== false) applied.push({ layerId: target.clip.id, code: finding.issue, fields: Object.keys(patch) });
        }
        const allFindings = Array.isArray(result.findings) ? result.findings : [];
        const unresolvedFindings = unresolvedVisualFindings(allFindings, applied);
        return {
            status: 'reviewed',
            score: Math.max(0, Math.min(100, Number(result.score) || 0)),
            summary: String(result.summary || '').slice(0, 240),
            sampledLayers: layers.map(({ clip }) => String(clip.id)),
            sampledTimes: frames.map(frame => Math.round(frame.time * 100) / 100),
            findings: unresolvedFindings,
            unresolvedFindings,
            repairedFindings: Math.max(0, allFindings.slice(0, 5).length - unresolvedFindings.length),
            applied,
        };
    } catch (error) {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        console.warn('[auto-finish] rendered motion review unavailable:', error.message);
        return { status: 'unavailable', reason: String(error.message || 'review_failed').slice(0, 180) };
    } finally {
        useTimelineStore.getState().seek(initialTime);
        if (wasPlaying) useTimelineStore.getState().setIsPlaying(true);
    }
}

/** Review a newly placed editable scene compound against its authored direction. */
export async function reviewDesignedScene({ compoundClipId, scenePlan = null, tone = '', referenceStyleProfile = null, signal } = {}) {
    if (!compoundClipId || typeof window === 'undefined' || typeof document === 'undefined') {
        return { status: 'not_reviewed', reason: 'preview_unavailable' };
    }
    const locate = () => {
        const state = useTimelineStore.getState();
        for (const track of state.tracks || []) {
            const clip = (track.clips || []).find(item => [item.id, item.clipId].some(id => String(id) === String(compoundClipId)));
            if (clip?.isCompound && Array.isArray(clip.compoundLayers)) return { state, track, clip };
        }
        return { state, track: null, clip: null };
    };
    const first = locate();
    if (!first.clip || !first.clip.compoundLayers.length) return { status: 'not_reviewed', reason: 'compound_clip_missing' };
    const surface = document.querySelector('[data-scene-review-surface]');
    if (!surface) return { status: 'not_reviewed', reason: 'preview_unavailable' };

    const initialTime = Number(first.state.currentTime) || 0;
    const wasPlaying = Boolean(first.state.isPlaying);
    const childLayers = first.clip.compoundLayers
        .filter(layer => layer && Number(layer.duration) > 0)
        .sort((a, b) => Number(a.relativeStart || 0) - Number(b.relativeStart || 0));
    // Sample the opening, middle, and ending visual beats; no more than four
    // frames are sent to the vision critic to keep the request bounded.
    const chosen = childLayers.length <= 4 ? childLayers : [
        childLayers[0], childLayers[Math.floor((childLayers.length - 1) / 3)],
        childLayers[Math.floor(2 * (childLayers.length - 1) / 3)], childLayers[childLayers.length - 1],
    ].filter((layer, index, list) => list.findIndex(item => item.id === layer.id) === index);
    if (!chosen.length) return { status: 'not_reviewed', reason: 'no_visible_layers' };

    const toSceneLayer = layer => ({
        id: String(layer.id || layer.nodeId || ''),
        type: layer.trackType === 'text' || layer.content != null || layer.text != null ? 'text' : 'shape',
        name: String(layer.name || layer.content || layer.text || 'Scene layer').slice(0, 80),
        text: String(layer.content || layer.text || '').slice(0, 180),
        x: Number.isFinite(Number(layer.x)) ? Number(layer.x) : undefined,
        y: Number.isFinite(Number(layer.y)) ? Number(layer.y) : undefined,
        duration: Number.isFinite(Number(layer.duration)) ? Number(layer.duration) : undefined,
    });
    const directions = (Array.isArray(scenePlan?.beats) ? scenePlan.beats : []).slice(0, 12).map((beat, index) => ({
        beat: index + 1,
        kind: String(beat?.kind || 'graphic'),
        component: String(beat?.visual?.component || beat?.component || ''),
        preset: String(beat?.visual?.preset || beat?.preset || ''),
        direction: String(beat?.direction || beat?.visualDirection || '').slice(0, 240),
    }));
    const sceneLayers = childLayers.slice(0, 24).map(toSceneLayer);

    try {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        if (wasPlaying) first.state.setIsPlaying(false);
        const frames = [];
        for (const [index, layer] of chosen.entries()) {
            if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
            const latest = locate();
            if (!latest.clip) return { status: 'not_reviewed', reason: 'compound_clip_missing' };
            const start = (Number(latest.clip.start) || 0) + (Number(layer.relativeStart) || 0);
            const time = Math.max(0, start + Math.max(0.08, Number(layer.duration) * 0.52));
            latest.state.seek(time);
            try { latest.state.playerRef?.requestRender?.(); } catch { /* seek already requested a render */ }
            await settlePreview(surface);
            frames.push({ beat: index + 1, label: String(layer.name || layer.content || layer.text || 'Designed scene'), time, image: await captureReviewFrame(surface) });
        }

        const response = await authFetch('/api/motion/scene-review', {
            method: 'POST', signal,
            body: JSON.stringify({
                reviewMode: 'designed_scene', frames,
                scene: {
                    name: String(first.clip.name || 'Designed motion graphics').slice(0, 100),
                    tone: String(tone || scenePlan?.tone || 'editorial').slice(0, 80),
                    directions, layers: sceneLayers,
                    referenceStyle: referenceStyleProfile ? {
                        confidence: referenceStyleProfile.confidence,
                        visualTone: referenceStyleProfile.visualTone,
                        motionEnergy: referenceStyleProfile.motionEnergy,
                        captionTreatment: referenceStyleProfile.captionTreatment,
                        graphicsDensity: referenceStyleProfile.graphicsDensity,
                        transitionPacing: referenceStyleProfile.transitionPacing,
                        durationSec: referenceStyleProfile.durationSec,
                        colorPalette: (referenceStyleProfile.colorPalette || []).slice(0, 5),
                        motifs: (referenceStyleProfile.motifs || []).slice(0, 5),
                        titleTreatment: referenceStyleProfile.titleTreatment || null,
                        titleComponent: referenceStyleProfile.titleComponent || null,
                        titlePreset: referenceStyleProfile.titlePreset || null,
                        titleStyle: referenceStyleProfile.titleStyle || null,
                        captionStyle: referenceStyleProfile.captionStyle || null,
                        transitionTypes: (referenceStyleProfile.transitionTypes || []).slice(0, 5),
                        sceneDirections: (referenceStyleProfile.sceneDirections || []).slice(0, 12),
                        motionCues: (referenceStyleProfile.motionCues || []).slice(0, 8),
                    } : null,
                },
            }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `Visual review failed (${response.status}).`);

        const latest = locate();
        const byId = new Map((latest.clip?.compoundLayers || []).map((layer, index) => [String(layer.id || layer.nodeId || ''), { layer, index }]));
        const nextLayers = [...(latest.clip?.compoundLayers || [])];
        const applied = [];
        const scenePatches = new Map();
        for (const finding of Array.isArray(result.findings) ? result.findings : []) {
            const edit = finding?.edit;
            const target = byId.get(String(edit?.nodeId || ''));
            if (!target) continue;
            const trackType = target.layer.trackType || (target.layer.content != null ? 'text' : 'overlay');
            const patch = boundedEdit(target.layer, edit, trackType, Number(latest.state.duration) || Infinity);
            if (!patch) continue;
            nextLayers[target.index] = { ...target.layer, ...patch };
            if (target.layer.sceneNodeId && latest.clip.sceneId) {
                const sceneId = String(latest.clip.sceneId);
                const sourceScene = scenePatches.get(sceneId) || latest.state.scenes?.[sceneId] || latest.clip.scene;
                const sceneEntry = findNode(sourceScene, target.layer.sceneNodeId);
                if (sceneEntry?.node) {
                    const transform = {};
                    const currentAbs = latest.state._sceneAbsOf?.(sourceScene, target.layer.sceneNodeId);
                    for (const key of ['x', 'y']) {
                        if (patch[key] === undefined || !Number.isFinite(Number(currentAbs?.[key]))) continue;
                        // Scene nodes nested in a group store an offset; preserve
                        // that relationship by applying the review delta to the
                        // authored transform instead of replacing it with the
                        // flattened absolute clip coordinate.
                        const authored = Number(sceneEntry.node.transform?.[key]);
                        if (Number.isFinite(authored) && Number.isFinite(Number(currentAbs?.[key]))) {
                            transform[key] = authored + Number(patch[key]) - Number(currentAbs[key]);
                        }
                    }
                    const nodePatch = {
                        ...(Object.keys(transform).length ? { transform } : {}),
                        ...(patch.fontSize !== undefined ? { style: { ...(sceneEntry.node.style || {}), fontSize: patch.fontSize } } : {}),
                        ...(patch.duration !== undefined ? { duration: patch.duration } : {}),
                    };
                    if (Object.keys(nodePatch).length) scenePatches.set(sceneId, updateNode(sourceScene, target.layer.sceneNodeId, nodePatch));
                }
            }
            applied.push({ layerId: String(edit.nodeId), code: finding.issue, fields: Object.keys(patch) });
        }
        if (applied.length && latest.track && latest.clip) {
            const sceneId = String(latest.clip.sceneId || '');
            const updatedScene = scenePatches.get(sceneId);
            latest.state.updateClip(latest.track.id, latest.clip.id, {
                compoundLayers: nextLayers,
                ...(updatedScene ? { scene: updatedScene } : {}),
            }, { skipHistory: true });
            if (updatedScene) {
                useTimelineStore.setState(state => ({ scenes: { ...state.scenes, [sceneId]: updatedScene } }));
            }
        }
        const allFindings = Array.isArray(result.findings) ? result.findings : [];
        const unresolvedFindings = unresolvedVisualFindings(allFindings, applied);
        return {
            status: 'reviewed',
            score: Math.max(0, Math.min(100, Number(result.score) || 0)),
            summary: String(result.summary || '').slice(0, 240),
            findings: unresolvedFindings,
            unresolvedFindings,
            repairedFindings: Math.max(0, allFindings.slice(0, 5).length - unresolvedFindings.length),
            applied,
        };
    } catch (error) {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        console.warn('[design_scene] rendered composition review unavailable:', error.message);
        return { status: 'unavailable', reason: String(error.message || 'review_failed').slice(0, 180) };
    } finally {
        useTimelineStore.getState().seek(initialTime);
        if (wasPlaying) useTimelineStore.getState().setIsPlaying(true);
    }
}

export default reviewAutoFinishVisuals;
