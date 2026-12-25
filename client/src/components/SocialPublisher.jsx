import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CalendarClock, Check, Copy, Loader2, Sparkles, X } from 'lucide-react';
import { authFetch } from '../utils/authFetch';
import { connectDestination, fetchDestinations, takeConnectOutcome } from '../lib/socialDestinations';
import { postFormat } from '../lib/socialFormat.js';
import RokaMark from './Assistant/RokaMark.jsx';

const PROVIDERS = [
    { id: 'youtube', label: 'YouTube Shorts' },
    { id: 'instagram', label: 'Instagram Reels' },
];
let socialSnapshot = null;
let socialSnapshotAt = 0;
let socialSnapshotPromise = null;
async function fetchSocialSnapshot() {
    if (socialSnapshot && Date.now() - socialSnapshotAt < 45_000) return socialSnapshot;
    if (socialSnapshotPromise) return socialSnapshotPromise;
    socialSnapshotPromise = Promise.all([fetchDestinations(), authFetch('/api/social/publications')])
        .then(async ([available, response]) => {
            const body = response.ok ? await response.json().catch(() => ({})) : {};
            socialSnapshot = {
                destinations: available || [],
                posts: Array.isArray(body.publications) ? body.publications : [],
            };
            socialSnapshotAt = Date.now();
            return socialSnapshot;
        })
        .finally(() => { socialSnapshotPromise = null; });
    return socialSnapshotPromise;
}
const localInputValue = (date) => {
    const offset = date.getTimezoneOffset() * 60_000;
    return new Date(date.getTime() - offset).toISOString().slice(0, 16);
};

async function captureSocialFrames(src, duration) {
    if (!src || typeof document === 'undefined') return [];
    const element = document.createElement('video');
    element.muted = true;
    element.playsInline = true;
    element.preload = 'metadata';
    element.crossOrigin = 'anonymous';
    element.src = src;
    const waitFor = (eventName, timeoutMs = 12_000) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error('Video frame capture timed out.')); }, timeoutMs);
        const cleanup = () => {
            clearTimeout(timer);
            element.removeEventListener(eventName, done);
            element.removeEventListener('error', failed);
        };
        const done = () => { cleanup(); resolve(); };
        const failed = () => { cleanup(); reject(new Error('Video frames could not be decoded.')); };
        element.addEventListener(eventName, done, { once: true });
        element.addEventListener('error', failed, { once: true });
    });
    try {
        if (element.readyState < 1) await waitFor('loadedmetadata');
        const seconds = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : element.duration;
        if (!(seconds > 0) || !Number.isFinite(seconds)) return [];
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 512 / Math.max(element.videoWidth || 1, element.videoHeight || 1));
        canvas.width = Math.max(1, Math.round((element.videoWidth || 512) * scale));
        canvas.height = Math.max(1, Math.round((element.videoHeight || 512) * scale));
        const context2d = canvas.getContext('2d');
        if (!context2d) return [];
        const frames = [];
        for (const fraction of [0.18, 0.5, 0.82]) {
            const time = Math.min(Math.max(0, seconds - 0.1), Math.max(0.1, seconds * fraction));
            if (Math.abs(element.currentTime - time) > 0.05) {
                const seeked = waitFor('seeked');
                element.currentTime = time;
                await seeked;
            }
            context2d.drawImage(element, 0, 0, canvas.width, canvas.height);
            const image = canvas.toDataURL('image/jpeg', 0.62);
            if (image.length <= 700_000) frames.push({ time, image });
        }
        return frames;
    } finally {
        element.pause();
        element.removeAttribute('src');
        element.load();
    }
}

/**
 * Publish or schedule one video. Used for a short (Shorts panel), a finished
 * export (Export screen, mobile export sheet) and any past export (Planner).
 *   sourceId      what the post belongs to (defaults to the short's id); the
 *                 list under the form shows that source's posts
 *   defaultTitle  starting title when there is no short
 *   video         { width, height, duration } for the format note (R175)
 *   onScheduled   called with the new post
 */
function formatNote(provider, format, t) {
    if (provider === 'youtube') {
        if (format.youtube === 'short') return t('socialPublisher.formatShort', 'Goes out as a YouTube Short.');
        if (format.youtube === 'video') return t('socialPublisher.formatVideo', 'Goes out as a regular YouTube video (a Short has to be vertical or square and 3 minutes or less).');
        return null;
    }
    if (format.instagram === 'bars') return t('socialPublisher.reelBars', 'Instagram posts it as a Reel; a landscape video shows with bars above and below.');
    if (format.instagram === 'tooLong') return t('socialPublisher.reelTooLong', 'Instagram Reels are limited to 15 minutes, so this video cannot be posted there.');
    if (provider === 'tiktok') return t('socialPublisher.tiktokManual', 'TikTok is not connected for direct publishing here. Export the video and upload it in TikTok.');
    return null;
}

export default function SocialPublisher({ short, mediaUrl, editContext, sourceId, defaultTitle, video, contextProjectId, onScheduled,
    rokaSourceId, rokaDraft = null, initialRokaRequest = '', initialProvider = '', onRokaStarted, onRokaPrepared, beforeSubmit, onGoalScheduled, onGoalFailure, allowPublishNow = true }) {
    const { t } = useTranslation('editor');
    const sourceKey = sourceId || short?.id || null;
    const format = useMemo(() => postFormat(video), [video]);
    const [destinations, setDestinations] = useState([]);
    const [posts, setPosts] = useState([]);
    const [provider, setProvider] = useState(() => {
        const requested = String(initialProvider || '').toLowerCase();
        return ['instagram', 'youtube', 'tiktok', 'facebook'].includes(requested)
            ? requested : (short?.platform === 'reels' ? 'instagram' : 'youtube');
    });
    const [title, setTitle] = useState(short?.title || defaultTitle || '');
    const [caption, setCaption] = useState(short?.description || '');
    const [context, setContext] = useState(short?.description || short?.title || defaultTitle || '');
    const [rokaRequest, setRokaRequest] = useState(() => String(initialRokaRequest || '').slice(0, 500));
    const [rokaGoalActive, setRokaGoalActive] = useState(false);
    const [scheduledAt, setScheduledAt] = useState(() => localInputValue(new Date(Date.now() + 60 * 60_000)));
    const [busy, setBusy] = useState('');
    const [message, setMessage] = useState(null);

    const destination = useMemo(() => destinations.find(item => item.id === provider), [destinations, provider]);
    // Instagram refuses Reels over 15 minutes, so do not offer to send one.
    const blocked = provider === 'instagram' && format.instagram === 'tooLong';
    const connected = !!destination?.connection && !destination.connection.needsReconnect;

    const load = useCallback(async () => {
        const snapshot = await fetchSocialSnapshot();
        setDestinations(snapshot.destinations);
        setPosts(snapshot.posts);
    }, []);

    useEffect(() => {
        let active = true;
        (async () => {
            try {
                const outcome = takeConnectOutcome();
                const snapshot = await fetchSocialSnapshot();
                if (!active) return;
                setDestinations(snapshot.destinations);
                setPosts(snapshot.posts);
                if (outcome?.connected) setMessage({ type: 'ok', text: t('socialPublisher.connectedNotice', '{{provider}} connected.', { provider: outcome.connected }) });
                if (outcome?.error) setMessage({ type: 'error', text: t('socialPublisher.connectionError', 'Connection did not complete. Try again.') });
            } catch (err) {
                console.warn('[SocialPublisher] initial load failed:', err.message);
            }
        })();
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (!rokaDraft) return;
        setRokaGoalActive(rokaDraft.status === 'awaiting_schedule_approval' || rokaDraft.status === 'posting'
            || (['blocked', 'interrupted'].includes(rokaDraft.status) && rokaDraft.resumeFrom === 'post'));
        setProvider(rokaDraft.provider || 'youtube');
        setTitle(rokaDraft.title || '');
        setCaption(rokaDraft.caption || '');
        if (rokaDraft.scheduledAt && Number.isFinite(Date.parse(rokaDraft.scheduledAt))) setScheduledAt(localInputValue(new Date(rokaDraft.scheduledAt)));
        setRokaRequest(rokaDraft.request || '');
        setMessage(rokaDraft.stopReason ? { type: 'error', text: rokaDraft.stopReason } : { type: 'ok', text: rokaDraft.status === 'awaiting_schedule_approval'
            ? t('socialPublisher.rokaResumeReview', 'Saved ROKA draft restored. Review the copy and schedule; nothing is sent until you approve.')
            : rokaDraft.resumeFrom === 'prepare_posts'
                ? t('socialPublisher.rokaResumePreparation', 'ROKA restored the interrupted preparation. Resume it to draft the post again.')
                : t('socialPublisher.rokaResumePost', 'ROKA restored this blocked schedule. Retry only after the original approved details are still correct.') });
    }, [rokaDraft]);

    useEffect(() => {
        if (initialRokaRequest && !rokaDraft) setRokaRequest(String(initialRokaRequest).slice(0, 500));
    }, [initialRokaRequest, rokaDraft]);

    useEffect(() => {
        const timer = setInterval(() => { load().catch(err => console.warn('[SocialPublisher] refresh failed:', err.message)); }, 60_000);
        return () => clearInterval(timer);
    }, [load]);

    const [copied, setCopied] = useState(false);
    const copyText = async () => {
        const text = [provider === 'youtube' ? title.trim() : '', caption.trim()].filter(Boolean).join('\n\n');
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch (err) {
            console.warn('[social] copy to clipboard failed:', err?.message);
            setMessage({ type: 'error', text: t('socialPublisher.copyFailed', 'Could not copy. Select the text and copy it by hand.') });
        }
    };

    const generate = async ({ goalRequest = '' } = {}) => {
        setBusy(goalRequest ? 'roka' : 'generate'); setMessage(null);
        try {
            const requestedContext = [context.trim(), goalRequest.trim() ? `ROKA post direction: ${goalRequest.trim()}` : ''].filter(Boolean).join('\n\n');
            let videoFrames = [];
            try { videoFrames = await captureSocialFrames(mediaUrl, video?.duration); }
            catch (frameError) { console.warn('[SocialPublisher] frame context unavailable:', frameError.message); }
            const response = await authFetch('/api/social/copy/generate', {
                method: 'POST', body: JSON.stringify({ provider, title, context: requestedContext, language: navigator.language || 'English', projectId: contextProjectId, mediaDuration: video?.duration, videoFrames }),
            });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(body.error || 'COPY_GENERATION_FAILED');
            const nextTitle = body.title || title;
            const nextCaption = body.caption || '';
            setTitle(nextTitle); setCaption(nextCaption);
            const hasTranscript = body.contextSource?.includes('transcript');
            const hasFrames = body.contextSource?.includes('video_frames');
            const hasSavedVisual = body.contextSource?.includes('saved_visual_analysis');
            const hasChapterStructure = body.contextSource?.includes('chapter_structure');
            const hasVisuals = hasFrames || hasSavedVisual;
            const sourceNotice = body.needsMoreContext
                ? t('socialPublisher.copyBriefOnly', 'Drafted from your brief only. Add the video topic, key points, or audience for more specific copy.')
                : hasTranscript && hasVisuals
                    ? hasChapterStructure
                        ? t('socialPublisher.copyGroundedAll', 'Drafted using the edited video transcript, chapter structure, and visual context. Review names and details before scheduling.')
                        : t('socialPublisher.copyGroundedBoth', 'Drafted using the edited video transcript and visual context. Review names and details before scheduling.')
                    : hasTranscript
                        ? hasChapterStructure
                            ? t('socialPublisher.copyGroundedStructure', 'Drafted using the edited video transcript and chapter structure. Review names and details before scheduling.')
                            : t('socialPublisher.copyGroundedTranscript', 'Drafted using the edited video transcript. Review names and details before scheduling.')
                        : hasFrames
                            ? t('socialPublisher.copyGroundedVisual', 'Drafted using sampled video frames. Add a brief for more specific spoken-message details.')
                            : hasSavedVisual
                                ? t('socialPublisher.copyGroundedSavedVisual', 'Drafted using saved scene analysis. Add the key spoken points for more specific copy.')
                            : hasChapterStructure
                                ? t('socialPublisher.copyGroundedStructureOnly', 'Drafted using the edited video chapter structure. Add key spoken points for more specific copy.')
                                : t('socialPublisher.copyBriefOnly', 'Drafted from your brief only. Add the video topic, key points, or audience for more specific copy.');
            if (goalRequest) {
                const result = await onRokaPrepared?.({ provider, sourceId: rokaSourceId || sourceKey, title: nextTitle, caption: nextCaption, scheduledAt, request: goalRequest });
                if (result && !result.ok) throw new Error(result.error || 'The ROKA draft could not be saved for review.');
                setMessage({ type: 'ok', text: `${t('socialPublisher.rokaDraftReady', 'ROKA drafted the post. Review the copy and schedule below; nothing is sent until you approve it.')} ${sourceNotice}` });
            } else setMessage({ type: 'ok', text: sourceNotice });
        } catch (err) {
            if (goalRequest) { setRokaGoalActive(false); await onGoalFailure?.(err.message); }
            setMessage({ type: 'error', text: err.message });
        }
        finally { setBusy(''); }
    };

    const prepareWithRoka = async () => {
        if (!rokaRequest.trim()) {
            setMessage({ type: 'error', text: t('socialPublisher.rokaRequestRequired', 'Tell ROKA how you want this post prepared first.') });
            return;
        }
        setBusy('roka'); setMessage(null);
        try {
            const started = await onRokaStarted?.({ sourceId: rokaSourceId || sourceKey, provider, request: rokaRequest.trim() });
            if (!started?.ok) throw new Error(started?.error || t('socialPublisher.rokaStartFailed', 'ROKA could not save this posting task.'));
            setRokaGoalActive(true);
            await generate({ goalRequest: rokaRequest });
        } catch (err) {
            setRokaGoalActive(false);
            if (rokaGoalActive) await onGoalFailure?.(err.message);
            setMessage({ type: 'error', text: err.message });
            setBusy('');
        }
    };

    const submit = async (publishNow) => {
        if (provider === 'youtube' && !title.trim()) {
            setMessage({ type: 'error', text: t('socialPublisher.titleRequired', 'Add a YouTube title first.') });
            return;
        }
        setBusy(publishNow ? 'now' : 'schedule'); setMessage(null);
        try {
            if (rokaGoalActive && publishNow) throw new Error(t('socialPublisher.rokaScheduleOnly', 'ROKA needs you to review a scheduled time. Choose a time and press Schedule.'));
            const gate = await beforeSubmit?.({ provider, title, caption, scheduledAt, publishNow, sourceId: rokaSourceId || sourceKey });
            if (gate && !gate.ok) throw new Error(gate.error || 'Review and approve the exact post before scheduling.');
            const response = await authFetch('/api/social/publications', {
                method: 'POST',
                body: JSON.stringify({
                    provider, shortId: sourceKey, mediaUrl, title, caption, editContext,
                    ...(publishNow ? { publishNow: true } : { scheduledAt: new Date(scheduledAt).toISOString() }),
                }),
            });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(body.message || body.error || 'SCHEDULE_FAILED');
            setMessage({ type: 'ok', text: publishNow
                ? t('socialPublisher.publishing', 'Publishing now. It appears in the Planner.')
                : t('socialPublisher.scheduled', 'Publication scheduled.') });
            socialSnapshotAt = 0;
            await load();
            if (rokaGoalActive) await onGoalScheduled?.(body.publication);
            onScheduled?.(body.publication);
            setRokaGoalActive(false);
        } catch (err) {
            if (rokaGoalActive) await onGoalFailure?.(err.message);
            setMessage({ type: 'error', text: err.message });
        }
        finally { setBusy(''); }
    };
    const schedule = (event) => { event.preventDefault(); submit(false); };

    const connect = async () => {
        setBusy('connect'); setMessage(null);
        const error = await connectDestination(provider, window.location.pathname);
        if (error) { setMessage({ type: 'error', text: error }); setBusy(''); }
    };

    const dismissReminder = async (postId) => {
        await authFetch(`/api/social/publications/${encodeURIComponent(postId)}/reminder-seen`, { method: 'POST' });
        setPosts(list => list.map(post => post.id === postId ? { ...post, reminderDue: false } : post));
    };

    const cancel = async (postId) => {
        const response = await authFetch(`/api/social/publications/${encodeURIComponent(postId)}`, { method: 'DELETE' });
        if (response.ok) setPosts(list => list.map(post => post.id === postId ? { ...post, status: 'cancelled' } : post));
        else setMessage({ type: 'error', text: t('socialPublisher.cancelError', 'Could not cancel this scheduled publication.') });
    };

    return (
        <div className="mt-2 rounded-md border border-border bg-background/70 p-2.5 space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                <CalendarClock className="w-3.5 h-3.5 text-primary" /> {t('socialPublisher.title', 'Publish or schedule')}
            </div>
            <div className="flex gap-1.5">
                <select value={provider} disabled={rokaGoalActive} onChange={event => setProvider(event.target.value)} className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-[11px] text-foreground">
                    {PROVIDERS.map(item => <option key={item.id} value={item.id}>
                        {item.id === 'youtube' && format.youtube === 'video' ? t('socialPublisher.youtubeVideo', 'YouTube') : t(`socialPublisher.${item.id}`, item.label)}
                    </option>)}
                </select>
                {!connected ? (
                    <button type="button" onClick={connect} disabled={!destination?.configured || !!busy} className="rounded bg-primary/15 px-2 py-1 text-[10px] text-primary disabled:opacity-50">
                        {busy === 'connect' ? <Loader2 className="h-3 w-3 animate-spin" /> : destination?.configured ? t('socialPublisher.connect', 'Connect') : t('socialPublisher.setUp', 'Set up account')}
                    </button>
                ) : <span className="flex items-center gap-1 text-[10px] text-emerald-400"><Check className="h-3 w-3" /> {t('socialPublisher.connected', 'Connected')}</span>}
            </div>
            <p className="m-0 text-[11px] leading-relaxed text-foreground/75">
                {t('socialPublisher.tiktokManual', 'TikTok is not connected for direct publishing here. Export the video and upload it in TikTok.')}
            </p>
            {formatNote(provider, format, t) && (
                <p className={`text-[10px] leading-snug ${format.instagram === 'tooLong' && provider === 'instagram' ? 'text-amber-400' : 'text-muted-foreground'}`}>
                    {formatNote(provider, format, t)}
                </p>
            )}
            {/* R181: the copy can be written (and copied for a manual post) before
                any account is connected; only scheduling needs the connection. */}
            <form onSubmit={schedule} className="space-y-2">
                {provider === 'youtube' && <input value={title} onChange={event => setTitle(event.target.value)} maxLength={100} placeholder={t('socialPublisher.youtubeTitle', 'YouTube title')} className="w-full rounded border border-border bg-background px-2 py-1.5 text-[11px] text-foreground" required />}
                <textarea value={caption} onChange={event => setCaption(event.target.value)} maxLength={5000} rows={3} placeholder={provider === 'youtube' ? t('socialPublisher.description', 'Description') : t('socialPublisher.reelCaption', 'Reel caption')} className="w-full resize-y rounded border border-border bg-background px-2 py-1.5 text-[11px] text-foreground" />
                <textarea value={context} onChange={event => setContext(event.target.value)} maxLength={5000} rows={2} placeholder={t('socialPublisher.context', 'What is this video about? Add key points, audience, or a call to action.')} className="w-full resize-y rounded border border-border bg-background px-2 py-1.5 text-[11px] text-foreground" />
                <div aria-label={t('socialPublisher.postPreview', 'Post preview')} className="rounded-lg border border-border bg-background p-2.5 space-y-1">
                <div className="text-[9px] font-semibold uppercase tracking-[.12em] text-muted-foreground">{t('socialPublisher.postPreview', 'Post preview')} · {provider === 'youtube' ? (format.youtube === 'short' ? t('socialPublisher.youtubeShort', 'YouTube Short') : t('socialPublisher.youtubeVideo', 'YouTube video')) : provider === 'tiktok' ? t('socialPublisher.tiktok', 'TikTok') : t('socialPublisher.instagram', 'Instagram Reel')}</div>
                    {provider === 'youtube' && <div className="text-[12px] font-semibold text-foreground">{title.trim() || t('socialPublisher.youtubeTitle', 'YouTube title')}</div>}
                    <p className="m-0 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">{caption.trim() || (provider === 'youtube' ? t('socialPublisher.description', 'Description') : t('socialPublisher.reelCaption', 'Reel caption'))}</p>
                </div>
                {onRokaStarted && <div className="rounded-lg border border-primary/25 bg-primary/5 p-2 space-y-1.5">
                    <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[.12em] text-primary"><RokaMark state={busy === 'roka' ? 'reading' : 'listening'} size={15} /> ROKA · {t('socialPublisher.rokaGoal', 'Post goal')}</div>
                    {!rokaGoalActive && <><textarea value={rokaRequest} onChange={event => setRokaRequest(event.target.value)} maxLength={500} rows={2} placeholder={t('socialPublisher.rokaPlaceholder', 'Describe the post you want ROKA to prepare…')} className="w-full resize-y rounded border border-border bg-background px-2 py-1.5 text-[11px] text-foreground" />
                    <button type="button" onClick={prepareWithRoka} disabled={!!busy || !mediaUrl} className="flex items-center gap-1 rounded bg-primary/15 px-2 py-1.5 text-[10px] font-semibold text-primary disabled:opacity-50">
                        <RokaMark state={busy === 'roka' ? 'reading' : 'listening'} size={15} /> {t('socialPublisher.rokaPrepare', 'Prepare with ROKA')}
                    </button></>}
                </div>}
                <div className="flex gap-1.5">
                    <button type="button" onClick={generate} disabled={!!busy} className="flex items-center gap-1 rounded border border-primary/40 px-2 py-1.5 text-[10px] text-primary disabled:opacity-50">
                        {busy === 'generate' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />} {t('socialPublisher.generate', 'Generate copy')}
                    </button>
                    <button type="button" onClick={copyText} disabled={!title.trim() && !caption.trim()} className="flex items-center gap-1 rounded border border-border px-2 py-1.5 text-[10px] text-foreground disabled:opacity-50">
                        {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />} {copied ? t('socialPublisher.copied', 'Copied') : t('socialPublisher.copy', 'Copy')}
                    </button>
                </div>
                {!connected && <p className="text-[11px] leading-relaxed text-foreground/75">{provider === 'tiktok' ? t('socialPublisher.tiktokManual', 'TikTok is not connected for direct publishing here. Export the video and upload it in TikTok.') : t('socialPublisher.connectToSchedule', 'Connect the account above to schedule or publish. You can already write the copy and paste it when you post by hand.')}</p>}
                {connected && <><div className="flex gap-1.5">
                    <input type="datetime-local" value={scheduledAt} onChange={event => setScheduledAt(event.target.value)} min={localInputValue(new Date(Date.now() + 60_000))} className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-[10px] text-foreground" required />
                    <button type="submit" disabled={!!busy || !mediaUrl || blocked} className="vl-action-primary" style={{ minHeight: 32, padding: '0 10px', fontSize: 10 }}>
                        {busy === 'schedule' ? <Loader2 className="h-3 w-3 animate-spin" /> : t('socialPublisher.schedule', 'Schedule')}
                    </button>
                </div>
                {allowPublishNow && !rokaGoalActive && <button type="button" onClick={() => submit(true)} disabled={!!busy || !mediaUrl || blocked} className="w-full rounded border border-primary/40 px-2.5 py-1.5 text-[10px] font-semibold text-primary disabled:opacity-50">
                    {busy === 'now' ? <Loader2 className="mx-auto h-3 w-3 animate-spin" /> : t('socialPublisher.publishNow', 'Publish now')}
                </button>}</>}
            </form>
            {message && <p role={message.type === 'error' ? 'alert' : 'status'} className={`flex items-start gap-1 text-[10px] ${message.type === 'error' ? 'text-amber-400' : 'text-emerald-400'}`}>
                {message.type === 'error' ? <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" /> : <Check className="mt-0.5 h-3 w-3 shrink-0" />}{message.text}
            </p>}
            {posts.filter(post => post.shortId === sourceKey && ['scheduled', 'manual_reminder', 'failed'].includes(post.status)).length > 0 && <div className="border-t border-border pt-2 space-y-1.5">
                {posts.filter(post => post.shortId === sourceKey && ['scheduled', 'manual_reminder', 'failed'].includes(post.status)).slice(0, 4).map(post => (
                    <div key={post.id} className="flex items-start gap-2 text-[10px] text-muted-foreground">
                        <span className="min-w-0 flex-1">{t(`socialPublisher.${post.provider}`, post.provider)}: {new Date(post.scheduledAt).toLocaleString()} · {post.status === 'manual_reminder' ? t('socialPublisher.manual', 'Publish manually') : t(`socialPublisher.status_${post.status}`, post.status)}</span>
                        {post.reminderDue && <button type="button" onClick={() => dismissReminder(post.id)} title={t('socialPublisher.dismiss', 'Dismiss reminder')} className="text-primary"><Check className="h-3 w-3" /></button>}
                        {post.status === 'scheduled' && <button type="button" onClick={() => cancel(post.id)} title={t('socialPublisher.cancel', 'Cancel schedule')} className="text-muted-foreground hover:text-destructive"><X className="h-3 w-3" /></button>}
                    </div>
                ))}
            </div>}
        </div>
    );
}
