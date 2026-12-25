import { normalizeColorGradeAdjustments } from './colorGradeUtils.js';
import { MAX_COLOR_GRADE_SAMPLES, selectColorGradeSamples } from './colorGradeSampling.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function closestGradeSample(target, samples) {
    const sameAsset = samples.filter(sample => target.clip.assetId && sample.clip.assetId === target.clip.assetId);
    const pool = sameAsset.length ? sameAsset : samples;
    const sourceTime = Number(target.clip.offset || 0) + Number(target.clip.duration || 0) / 2;
    return pool.reduce((best, sample) => {
        const sampleTime = Number(sample.clip.offset || 0) + Number(sample.clip.duration || 0) / 2;
        const distance = sameAsset.length ? Math.abs(sourceTime - sampleTime) : Math.abs(Number(target.clip.start || 0) - Number(sample.clip.start || 0));
        return !best || distance < best.distance ? { item: sample, distance } : best;
    }, null)?.item || samples[0];
}

async function settleGradePreview(surface) {
    await new Promise(resolve => {
        const raf = window.requestAnimationFrame || (callback => setTimeout(callback, 16));
        raf(() => raf(resolve));
    });
    const videos = Array.from(surface?.querySelectorAll('video') || [])
        .filter(video => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
    if (!videos.length) { await wait(100); return; }
    await Promise.race([
        Promise.all(videos.map(video => new Promise(resolve => {
            if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(resolve);
            else if (!video.seeking) resolve();
            else video.addEventListener('seeked', resolve, { once: true });
        }))),
        wait(500),
    ]);
}

function fallbackGradeForDirection(direction = '') {
    const text = String(direction || '').toLowerCase();
    if (/\b(?:black\s*(?:and|&)\s*white|monochrome|noir et blanc|n&b)\b/.test(text)) {
        return { label: 'black and white', adjustments: { saturate: 0 } };
    }
    if (/\b(?:warm|warmer|golden|chaud|chaleureux)\b/.test(text)) {
        return { label: 'warm', adjustments: { temperature: 12, tint: 1 } };
    }
    if (/\b(?:cool|cooler|cold|blue|froid|bleuté)\b/.test(text)) {
        return { label: 'cool', adjustments: { temperature: -12, tint: -1 } };
    }
    if (/\b(?:vibrant|vivid|punchy|colorful|saturated|éclatant|saturé)\b/.test(text)) {
        return { label: 'vibrant', adjustments: { contrast: 106, saturate: 112, vibrance: 10 } };
    }
    if (/\b(?:cinematic|film|cinéma|cinématographique)\b/.test(text)) {
        return { label: 'cinematic', adjustments: { contrast: 108, saturate: 96, temperature: 2, highlights: -8, shadows: 5 } };
    }
    return { label: 'natural', adjustments: { contrast: 104, saturate: 102, highlights: -4, shadows: 4 } };
}

/** Inspect rendered footage frames, ask vision for per-scene corrections, then apply those grades to timeline clips. */
export async function reviewAndApplyColorGrade({ direction = '', style = 'talking_head', signal, dependencies = {} } = {}) {
    const storeModule = dependencies.getStore ? null : await import('../store/useTimelineStore.js');
    const getStore = dependencies.getStore || (() => storeModule.default.getState());
    const store = getStore();
    const tracks = (Array.isArray(store.tracks) ? store.tracks : []).filter(track => track?.type === 'video');
    const targets = tracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
        .filter(item => item.clip.type === 'video' && !item.clip.grading?._manuallyAdjusted);
    if (!targets.length) return { success: false, message: 'No ungraded video clips are available to review.' };

    const samples = selectColorGradeSamples(targets, MAX_COLOR_GRADE_SAMPLES);
    const surface = dependencies.surface || (typeof document !== 'undefined' ? document.querySelector('[data-scene-review-surface]') : null);
    const capture = dependencies.captureFrame || (await import('../motion/captureReviewFrame.js')).captureReviewFrame;
    const initialTime = Number(store.currentTime) || 0;
    const wasPlaying = Boolean(store.isPlaying);
    const frames = [];
    let captureUnavailable = !surface;
    const tool = dependencies.tool || new (await import('./VideoEditorTools.js')).VideoEditorTools();
    const applyFallback = () => {
        const fallback = fallbackGradeForDirection(direction);
        let changed = 0;
        for (const target of targets) {
            try {
                const result = tool.colorGradeClip({
                    clipId: target.clip.id,
                    trackId: target.track.id,
                    adjustments: fallback.adjustments,
                    markManual: false,
                });
                if (result?.success) changed += 1;
            } catch (error) {
                console.warn('[ColorGrade] Could not apply the fallback look to a clip.', error);
            }
        }
        return changed
            ? { success: true, changed, reviewed: 0, visuallyChecked: false, message: `Applied a ${fallback.label} color look to ${changed} of ${targets.length} clip(s). The preview frame could not be checked, so please review the result.` }
            : { success: false, changed: 0, reviewed: 0, visuallyChecked: false, message: 'The preview frame could not be checked, and the color look could not be applied.' };
    };
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('Visual color review timed out.')), 25_000);

    try {
        if (signal?.aborted) return { success: false, message: 'Color review was cancelled.' };
        if (!surface) return applyFallback();
        if (wasPlaying) store.setIsPlaying(false);
        for (const [index, item] of samples.entries()) {
            if (controller.signal.aborted) throw controller.signal.reason || new Error('Visual color review was cancelled.');
            const time = Math.max(0, Number(item.clip.start || 0) + Number(item.clip.duration || 0) * 0.5);
            const live = getStore();
            live.seek(time);
            try { live.playerRef?.requestRender?.(); } catch { /* seek already requested a render */ }
            try {
                await settleGradePreview(surface);
                frames.push({
                    beat: index + 1,
                    label: String(item.clip.name || item.clip.assetName || item.clip.sourceName || `Video clip ${index + 1}`).slice(0, 80),
                    time,
                    image: await capture(surface),
                });
            } catch (error) {
                captureUnavailable = true;
                throw error;
            }
        }
        const fetcher = dependencies.fetch || (await import('../utils/authFetch.js')).authFetch;
        const response = await fetcher('/api/motion/scene-review', {
            method: 'POST',
            signal: controller.signal,
            body: JSON.stringify({
                reviewMode: 'color_grade',
                frames,
                scene: {
                    name: 'Timeline color grade',
                    tone: String(style || 'talking_head'),
                    colorGradeDirection: String(direction || '').slice(0, 600),
                    storyCoverage: { durationSec: Number(store.duration) || 0, sampleCount: frames.length, sampleTimes: frames.map(frame => frame.time) },
                },
            }),
        });
        const review = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(review.error || `Visual color review failed (${response.status}).`);
        const grades = new Map((Array.isArray(review.grades) ? review.grades : []).map(grade => [Number(grade.beat), grade]));
        const sampleGrades = samples.map((item, index) => ({ item, grade: grades.get(index + 1) }))
            .filter(({ grade }) => grade && Number(grade.confidence) >= 0.5 && grade.adjustments && Object.keys(grade.adjustments).length);
        if (!sampleGrades.length) {
            return { success: true, changed: 0, reviewed: frames.length, message: `Reviewed ${frames.length} video frame(s). The footage looks balanced, so no additional correction was needed.${review.summary ? ` ${String(review.summary).slice(0, 180)}` : ''}` };
        }

        const applied = new Map();
        for (const target of targets) {
            const sampled = closestGradeSample(target, sampleGrades.map(({ item }) => item));
            const grade = sampleGrades.find(entry => entry.item.clip.id === sampled.clip.id)?.grade;
            if (!grade) continue;
            let adjustments;
            try { adjustments = normalizeColorGradeAdjustments(grade.adjustments); }
            catch { continue; }
            const result = tool.colorGradeClip({ clipId: target.clip.id, trackId: target.track.id, adjustments, markManual: false });
            if (!result?.success) throw new Error(result?.message || `Could not apply the grade to ${target.clip.name || 'a video clip'}.`);
            applied.set(target.clip.id, { observation: grade.observation, adjustments });
        }
        if (!applied.size) return { success: true, changed: 0, reviewed: frames.length, message: `Reviewed ${frames.length} frame(s), but the footage did not need a visible correction.` };
        const summary = String(review.summary || sampleGrades[0]?.grade?.observation || 'Applied a restrained grade based on the visible footage.').slice(0, 180);
        return { success: true, changed: applied.size, reviewed: frames.length, message: `Reviewed ${frames.length} representative frame(s) and applied content-aware color correction to ${applied.size} clip(s). ${summary}` };
    } catch (error) {
        if (signal?.aborted) return { success: false, message: 'Color review was cancelled.' };
        if (captureUnavailable) {
            console.warn('[ColorGrade] Visual review was unavailable; applying a restrained fallback look.', error);
            return applyFallback();
        }
        return { success: false, message: 'The visual review could not finish, so no color look was applied. Try again.' };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const live = getStore();
        live.seek(initialTime);
        if (wasPlaying) live.setIsPlaying(true);
    }
}

