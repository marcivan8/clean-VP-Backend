import { authFetch } from '../utils/authFetch.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { captureReviewFrame } from '../motion/captureReviewFrame.js';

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

/** Review actual Auto Reel preview frames and apply only bounded edits to generated graphics. */
export async function reviewAutoFinishVisuals({ generatedLayers = [], scenePlan = null, referenceStyleProfile = null, signal } = {}) {
    const layers = generatedLayers
        .filter(item => item?.clip?.id && String(item.clip.id).startsWith('short-') && !/caption/i.test(String(item.clip.id)))
        .slice(0, 4);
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
                    referenceStyle: referenceStyleProfile ? {
                        confidence: referenceStyleProfile.confidence,
                        visualTone: referenceStyleProfile.visualTone,
                        colorPalette: (referenceStyleProfile.colorPalette || []).slice(0, 5),
                        motifs: (referenceStyleProfile.motifs || []).slice(0, 5),
                        titleStyle: referenceStyleProfile.titleStyle || null,
                        captionStyle: referenceStyleProfile.captionStyle || null,
                        transitionTypes: (referenceStyleProfile.transitionTypes || []).slice(0, 5),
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
        return {
            status: 'reviewed',
            score: Math.max(0, Math.min(100, Number(result.score) || 0)),
            summary: String(result.summary || '').slice(0, 240),
            findings: (Array.isArray(result.findings) ? result.findings : []).slice(0, 5).map(item => ({
                severity: item.severity, beat: item.beat, issue: String(item.issue || '').slice(0, 180), fix: String(item.fix || '').slice(0, 180),
            })),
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

export default reviewAutoFinishVisuals;
