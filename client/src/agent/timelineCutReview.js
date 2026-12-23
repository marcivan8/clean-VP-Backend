import { authFetch } from '../utils/authFetch.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { captureReviewFrame } from '../motion/captureReviewFrame.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const num = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;

async function settle(surface) {
    await new Promise(resolve => {
        const raf = window.requestAnimationFrame || (callback => setTimeout(callback, 16));
        raf(() => raf(resolve));
    });
    const videos = Array.from(surface?.querySelectorAll('video') || [])
        .filter(video => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
    if (!videos.length) return wait(100);
    await Promise.race([
        Promise.all(videos.map(video => new Promise(resolve => {
            if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(resolve);
            else if (!video.seeking) resolve();
            else video.addEventListener('seeked', resolve, { once: true });
        }))),
        wait(700),
    ]);
}

function adjacentCuts(tracks = []) {
    const cuts = [];
    for (const track of (tracks || []).filter(item => item.type === 'video')) {
        const clips = [...(track.clips || [])].filter(Boolean).sort((a, b) => num(a.start) - num(b.start));
        for (let i = 1; i < clips.length; i++) {
            const before = clips[i - 1], after = clips[i];
            const end = num(before.start) + num(before.duration);
            const time = num(after.start);
            if (Math.abs(end - time) > 0.1) continue;
            cuts.push({
                id: `${track.id || track.name || 'video'}:${before.id || before.clipId}>${after.id || after.clipId}`,
                time,
                beforeClip: before,
                afterClip: after,
                trackId: track.id,
            });
        }
    }
    return cuts;
}

function wordsAround(captions = [], time, side) {
    const low = time - 2.2, high = time + 2.2;
    const words = (captions || []).filter(word => {
        const start = num(word.start ?? word.startTime, NaN);
        const end = num(word.end ?? word.endTime, start);
        return Number.isFinite(start) && end >= low && start <= high;
    }).sort((a, b) => num(a.start ?? a.startTime) - num(b.start ?? b.startTime));
    return words.filter(word => side === 'before' ? num(word.start ?? word.startTime) < time : num(word.end ?? word.endTime) >= time)
        .slice(-16).map(word => String(word.word ?? word.text ?? '').trim()).filter(Boolean).join(' ').slice(0, 180);
}

/** Review at most two changed adjacent cuts using four rendered frames each.
 * It is advisory: no cut, trim, or transition is changed without a direct edit. */
export async function reviewChangedTimelineCuts({ beforeTracks = [], signal } = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return { status: 'not_reviewed', reason: 'preview_unavailable' };
    const store = useTimelineStore.getState();
    const surface = document.querySelector('[data-scene-review-surface]');
    if (!surface) return { status: 'not_reviewed', reason: 'preview_unavailable' };
    const prior = new Map(adjacentCuts(beforeTracks).map(cut => [cut.id, cut.time]));
    const duration = Math.max(0, num(store.duration));
    const changed = adjacentCuts(store.tracks || []).filter(cut => {
        const oldTime = prior.get(cut.id);
        return oldTime == null || Math.abs(oldTime - cut.time) > 0.08;
    }).filter(cut => cut.time >= 0.45 && cut.time <= duration - 0.45).slice(0, 2);
    if (!changed.length) return { status: 'not_reviewed', reason: 'no_changed_cuts' };

    const initialTime = num(store.currentTime);
    const wasPlaying = Boolean(store.isPlaying);
    const frames = [];
    const reviewController = new AbortController();
    const abortReview = () => reviewController.abort(signal?.reason);
    if (signal?.aborted) abortReview();
    else signal?.addEventListener('abort', abortReview, { once: true });
    const timeoutId = setTimeout(() => reviewController.abort(new Error('Visual cut review timed out.')), 12_000);
    const cutBoundaries = changed.map(cut => ({
        id: cut.id,
        time: cut.time,
        beforeClip: String(cut.beforeClip.name || cut.beforeClip.assetName || 'Previous shot').slice(0, 80),
        afterClip: String(cut.afterClip.name || cut.afterClip.assetName || 'Next shot').slice(0, 80),
        sameSource: Boolean(cut.beforeClip.assetId && cut.beforeClip.assetId === cut.afterClip.assetId),
        transcriptBefore: wordsAround(store.captions, cut.time, 'before'),
        transcriptAfter: wordsAround(store.captions, cut.time, 'after'),
    }));
    try {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        if (wasPlaying) store.setIsPlaying(false);
        for (let index = 0; index < changed.length; index++) {
            const cut = changed[index];
            for (const delta of [-0.38, -0.04, 0.04, 0.38]) {
                if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
                const time = Math.max(0, Math.min(duration, cut.time + delta));
                useTimelineStore.getState().seek(time);
                try { useTimelineStore.getState().playerRef?.requestRender?.(); } catch { /* seek already requested a render */ }
                await settle(surface);
                frames.push({ beat: index + 1, label: `${delta < 0 ? 'Before' : 'After'} cut · ${delta.toFixed(2)}s`, time, image: await captureReviewFrame(surface) });
            }
        }
        const response = await authFetch('/api/motion/scene-review', {
            method: 'POST', signal: reviewController.signal,
            body: JSON.stringify({
                reviewMode: 'timeline_edit', frames,
                scene: { name: 'Recent timeline edit', tone: String(store.editingStyle || 'editorial'), cutBoundaries },
            }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `Cut review failed (${response.status}).`);
        return {
            status: 'reviewed',
            score: Math.max(0, Math.min(100, Number(data.score) || 0)),
            summary: String(data.summary || '').slice(0, 240),
            findings: Array.isArray(data.findings) ? data.findings.slice(0, 5) : [],
            sampledBoundaries: cutBoundaries.length,
            sampledBoundariesData: cutBoundaries.map(({ id, time }) => ({ id, time })),
        };
    } catch (error) {
        if (signal?.aborted) return { status: 'not_reviewed', reason: 'cancelled' };
        console.warn('[timeline-cut-review] rendered cut review unavailable:', error.message);
        return { status: 'unavailable', reason: String(error.message || 'review_failed').slice(0, 180) };
    } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', abortReview);
        useTimelineStore.getState().seek(initialTime);
        if (wasPlaying) useTimelineStore.getState().setIsPlaying(true);
    }
}

export { adjacentCuts };

export function formatTimelineCutReview(review) {
    const findings = Array.isArray(review?.findings) ? review.findings.filter(item => item?.issue) : [];
    if (review?.status === 'not_reviewed') return '';
    if (review?.status === 'unavailable') return `\n\nVisual cut review was unavailable; the edit is still applied. ${String(review.reason || '').slice(0, 140)}`;
    if (!findings.length) {
        const count = Number(review?.sampledBoundaries) || 0;
        return count ? `\n\nVisual cut review checked ${count} changed cut${count === 1 ? '' : 's'} and found no clear issues.` : '';
    }
    const cuts = Array.isArray(review?.sampledBoundariesData) ? review.sampledBoundariesData : [];
    return `\n\nVisual cut review flagged ${findings.length} place${findings.length === 1 ? '' : 's'} to check:\n` +
        findings.map(item => {
            const boundary = cuts.find(cut => cut.id === item.boundaryId);
            const time = Number(boundary?.time);
            const at = Number.isFinite(time) ? `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}` : 'a cut';
            return `• ${at}: ${item.issue}${item.fix ? ` Suggested: ${item.fix}` : ''}`;
        }).join('\n');
}

export default reviewChangedTimelineCuts;
