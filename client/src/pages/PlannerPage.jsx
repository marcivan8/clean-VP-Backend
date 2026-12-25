/**
 * client/src/pages/PlannerPage.jsx — the posting planner at /planner (R172).
 *
 * One calendar for every scheduled, to-post-by-hand and published post across
 * all projects. Posts are created from the Shorts panel (SocialPublisher); here
 * they are seen, moved, cancelled and, when the automatic publish fell back to
 * a reminder, marked as posted by hand.
 *
 *   GET    /api/social/calendar?from&to     the month's posts (+ metrics on Pro)
 *   PATCH  /api/social/publications/:id     reschedule (Pro, re-signs the media)
 *   DELETE /api/social/publications/:id     cancel a scheduled post
 *   POST   /api/social/publications/:id/posted   "I posted it myself"
 *
 * Below Pro the page still opens when the user has posts, so someone who left
 * the plan can see and cancel what is queued (the server keeps those routes
 * open for the same reason). With nothing to manage it shows the Pro lock.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, BarChart3, CalendarDays, Check, ChevronLeft, ChevronRight, Film, FolderOpen, List, Loader2, Plus, Upload, X } from 'lucide-react';
import SocialPublisher from '../components/SocialPublisher.jsx';
import useAgentRunStore from '../store/useAgentRunStore.js';
import { probeVideo } from '../lib/socialFormat.js';
import { authFetch } from '../utils/authFetch.js';
import { listProjects } from '../lib/projectsApi.js';
import { useUserPlan } from '../hooks/useUserPlan.js';
import useDeviceType from '../hooks/useDeviceType';
import ProFeatureLock from '../components/ProFeatureLock.jsx';
import PerformanceDashboard from '../components/planner/PerformanceDashboard.jsx';
import RokaMark from '../components/Assistant/RokaMark.jsx';
import WorkspaceNavigation from '../components/WorkspaceNavigation.jsx';
import { groupPlannerAttentionRuns, plannerAttentionSummary } from '../lib/plannerAttention.js';
import './workspace-pages.css';
import {
    canScheduleAt, dayKey, gridRange, groupByDay, localInputValue, monthGrid, moveToDay, postActions, postTime,
} from '../lib/socialCalendar.js';

const PROVIDER_COLOR = { youtube: '#c52222', instagram: '#a51b78', tiktok: '#007c91' };
const STATUS_COLOR = {
    scheduled: 'var(--accent)', publishing: 'var(--accent)', published: 'var(--mint, #08764f)',
    manual_reminder: 'var(--warning, #925000)', failed: 'var(--coral, #b42318)',
};
const PROVIDER_LABEL = { youtube: 'YouTube', instagram: 'Instagram', tiktok: 'TikTok' };

const surface = { background: '#ffffff', border: '1px solid var(--line)', borderRadius: 18, boxShadow: '0 12px 30px rgba(20,31,48,.07)' };
const ghostBtn = {
    background: '#ffffff', color: '#111827', border: '1px solid rgba(17,24,39,.14)', borderRadius: 999,
    minHeight: 44, padding: '0 16px', fontFamily: 'var(--f-sans)', fontSize: 14, fontWeight: 600,
    cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
};
const primaryBtn = {
    ...ghostBtn,
    minHeight: 52,
    padding: '0 24px',
    border: '1px solid transparent',
    background: 'var(--ds-action-primary-bg)',
    color: 'var(--ds-action-primary-fg)',
    fontSize: 15,
    fontWeight: 700,
    boxShadow: '0 12px 30px -12px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.95)',
};
const filterLabel = {
    display: 'inline-flex', alignItems: 'center', gap: 8, minHeight: 42, padding: '0 12px',
    border: '1px solid var(--line)', borderRadius: 999, background: 'rgba(255,255,255,.025)',
    color: 'var(--fg-3)', fontSize: 12,
};
const filterSelect = {
    maxWidth: 142, border: 0, outline: 0, color: 'var(--fg)', background: 'transparent',
    font: '600 12px var(--f-sans)', cursor: 'pointer', colorScheme: 'light',
};

function SummaryCard({ label, value, detail, color, icon }) {
    return (
        <div className="workspace-card planner-summary-card" style={{ ...surface, padding: '16px 18px', minHeight: 86, boxSizing: 'border-box' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ color: 'var(--fg-3)', fontSize: 11 }}>{label}</span>
                <span style={{ color, display: 'inline-flex', alignItems: 'center' }}>{icon}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 7 }}>
                <strong style={{ fontFamily: 'var(--f-display)', fontSize: 24, lineHeight: 1, letterSpacing: '-.04em' }}>{value}</strong>
                <span style={{ color: 'var(--fg-4)', fontSize: 10 }}>{detail}</span>
            </div>
        </div>
    );
}

async function readError(response, fallback) {
    const body = await response.json().catch(() => ({}));
    return body?.message || body?.error || fallback;
}

export default function PlannerPage() {
    const { t, i18n } = useTranslation('dashboard');
    const navigate = useNavigate();
    const { plan, loading: planLoading } = useUserPlan();
    const { isMobile } = useDeviceType();
    const isPro = plan === 'pro';
    const lang = i18n.language || 'en';

    const today = new Date();
    const [cursor, setCursor] = useState({ year: today.getFullYear(), month: today.getMonth() });
    const [posts, setPosts] = useState([]);
    const [agentRuns, setAgentRuns] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);
    const [selectedDay, setSelectedDay] = useState(dayKey(today));
    const [busy, setBusy] = useState(null); // post id being changed
    const [notice, setNotice] = useState(null); // { type, text }
    const [dragId, setDragId] = useState(null);
    const [hasAnyPosts, setHasAnyPosts] = useState(null);
    const [newPostOpen, setNewPostOpen] = useState(false);
    const [returnProject, setReturnProject] = useState(null);
    const [newPostSourceId, setNewPostSourceId] = useState(null);
    const [newPostRequest, setNewPostRequest] = useState('');
    const [newPostPlatform, setNewPostPlatform] = useState('');
    const [newPostProjectId, setNewPostProjectId] = useState(null);
    const [platformRunId, setPlatformRunId] = useState('');
    const [platformStepId, setPlatformStepId] = useState('');
    const [platformFilter, setPlatformFilter] = useState('all');
    const [statusFilter, setStatusFilter] = useState('all');
    // R178: the Planner has two views; ?view=performance opens the second.
    const [view, setView] = useState(() => {
        try {
            const requestedView = new URLSearchParams(window.location.search).get('view');
            return ['calendar', 'list', 'performance'].includes(requestedView) ? requestedView : 'calendar';
        } catch { return 'calendar'; }
    });
    // ROKA can hand a publish request from the editor into the existing safe
    // Planner flow. Consume the URL once and prefill the post brief; never
    // publish or schedule as a side effect of opening this page.
    useEffect(() => {
        try {
            const url = new URL(window.location.href);
            const returnProjectId = url.searchParams.get('returnProjectId');
            const returnProjectName = url.searchParams.get('returnProjectName');
            if (returnProjectId) {
                setReturnProject({ id: returnProjectId, name: returnProjectName || 'video project' });
                url.searchParams.delete('returnProjectId');
                url.searchParams.delete('returnProjectName');
                window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
            }
            const plannerPostProjectId = url.searchParams.get('plannerPostProjectId');
            const plannerPostError = url.searchParams.get('plannerPostError');
            if (plannerPostProjectId) {
                setNewPostProjectId(plannerPostProjectId);
                setNewPostOpen(true);
                setNewPostSourceId(null);
                if (plannerPostError) setNotice({ type: 'error', text: plannerPostError });
                url.searchParams.delete('plannerPostProjectId');
                url.searchParams.delete('plannerPostError');
                window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
                return;
            }
            if (url.searchParams.get('rokaCompose') !== '1') return;
            setNewPostRequest(String(url.searchParams.get('rokaRequest') || '').slice(0, 500));
            setNewPostPlatform(String(url.searchParams.get('rokaPlatform') || '').toLowerCase());
            setNewPostSourceId(null);
            setNewPostOpen(true);
            setNewPostProjectId(url.searchParams.get('rokaProjectId'));
            setPlatformRunId(url.searchParams.get('rokaRunId') || '');
            setPlatformStepId(url.searchParams.get('rokaStepId') || '');
            url.searchParams.delete('rokaProjectId');
            url.searchParams.delete('rokaCompose');
            url.searchParams.delete('rokaRequest');
            url.searchParams.delete('rokaPlatform');
            url.searchParams.delete('rokaRunId');
            url.searchParams.delete('rokaStepId');
            window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
        } catch (error) {
            console.warn('[Planner] ROKA handoff could not be restored:', error.message);
        }
    }, []);
    const switchView = (next) => {
        setView(next);
        try {
            const url = new URL(window.location.href);
            if (next === 'calendar') url.searchParams.delete('view'); else url.searchParams.set('view', next);
            window.history.replaceState(null, '', url.toString());
        } catch { /* the view still switches without the URL */ }
    };

    const grid = useMemo(() => monthGrid(cursor.year, cursor.month), [cursor]);
    const filteredPosts = useMemo(() => posts.filter(post =>
        (platformFilter === 'all' || post.provider === platformFilter)
        && (statusFilter === 'all' || post.status === statusFilter)
    ), [posts, platformFilter, statusFilter]);

    // The global run feed also includes background work already visible in the
    // editor. The Planner is only useful for items that need a decision or a
    // recovery action. Collapse repeated identical attempts so old retries do
    // not turn this into a wall of duplicate cards.
    const plannerAttentionRuns = useMemo(() => groupPlannerAttentionRuns(agentRuns), [agentRuns]);
    const byDay = useMemo(() => groupByDay(filteredPosts), [filteredPosts]);

    const load = useCallback(async () => {
        setLoading(true); setLoadError(null);
        try {
            const { from, to } = gridRange(cursor.year, cursor.month);
            const response = await authFetch(`/api/social/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
            if (!response.ok) throw new Error(await readError(response, 'CALENDAR_UNAVAILABLE'));
            const body = await response.json();
            setPosts(Array.isArray(body.publications) ? body.publications : []);
        } catch (err) {
            console.error('[Planner] load failed:', err.message);
            setLoadError(t('planner.loadError', 'The planner could not load. Try again in a moment.'));
        } finally {
            setLoading(false);
        }
    }, [cursor, t]);

    useEffect(() => { load(); }, [load]);

    useEffect(() => {
        let cancelled = false;
        const refreshRuns = async () => {
            try {
                const response = await authFetch('/api/agent-runs/active');
                if (!response.ok) return;
                const body = await response.json();
                if (!cancelled) setAgentRuns(Array.isArray(body.runs) ? body.runs : []);
            } catch (error) {
                console.warn('[Planner] active ROKA tasks could not be refreshed:', error.message);
            }
        };
        refreshRuns();
        const timer = setInterval(refreshRuns, 15_000);
        return () => { cancelled = true; clearInterval(timer); };
    }, []);

    // Below Pro, only open the planner when there is something to manage.
    useEffect(() => {
        if (planLoading || isPro) return undefined;
        let cancelled = false;
        authFetch('/api/social/publications')
            .then(r => (r.ok ? r.json() : { publications: [] }))
            .then(body => { if (!cancelled) setHasAnyPosts((body.publications || []).some(p => p.status !== 'cancelled')); })
            .catch(() => { if (!cancelled) setHasAnyPosts(false); });
        return () => { cancelled = true; };
    }, [planLoading, isPro]);

    const replacePost = (updated) => setPosts(list => list.map(p => (p.id === updated.id ? { ...p, ...updated } : p)));

    const reschedule = async (post, isoTime) => {
        if (!canScheduleAt(isoTime)) {
            setNotice({ type: 'error', text: t('planner.outOfRange', 'Pick a time between one minute and six and a half days from now.') });
            return false;
        }
        setBusy(post.id); setNotice(null);
        try {
            const response = await authFetch(`/api/social/publications/${encodeURIComponent(post.id)}`, {
                method: 'PATCH', body: JSON.stringify({ scheduledAt: isoTime }),
            });
            if (!response.ok) throw new Error(await readError(response, t('planner.rescheduleError', 'Could not move this post.')));
            const body = await response.json();
            replacePost(body.publication);
            setSelectedDay(dayKey(body.publication.scheduledAt));
            setNotice({ type: 'ok', text: t('planner.rescheduled', 'Post moved.') });
            return true;
        } catch (err) {
            setNotice({ type: 'error', text: err.message });
            return false;
        } finally {
            setBusy(null);
        }
    };

    const cancel = async (post) => {
        setBusy(post.id); setNotice(null);
        try {
            const response = await authFetch(`/api/social/publications/${encodeURIComponent(post.id)}`, { method: 'DELETE' });
            if (!response.ok) throw new Error(await readError(response, t('planner.cancelError', 'Could not cancel this post.')));
            setPosts(list => list.filter(p => p.id !== post.id));
            setNotice({ type: 'ok', text: t('planner.cancelled', 'Post cancelled.') });
        } catch (err) {
            setNotice({ type: 'error', text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const markPosted = async (post) => {
        setBusy(post.id); setNotice(null);
        try {
            const response = await authFetch(`/api/social/publications/${encodeURIComponent(post.id)}/posted`, { method: 'POST', body: '{}' });
            if (!response.ok) throw new Error(await readError(response, t('planner.markError', 'Could not mark this post as done.')));
            const body = await response.json();
            replacePost(body.publication);
            setNotice({ type: 'ok', text: t('planner.marked', 'Marked as posted.') });
        } catch (err) {
            setNotice({ type: 'error', text: err.message });
        } finally {
            setBusy(null);
        }
    };

    const onDropDay = (key) => {
        const post = posts.find(p => p.id === dragId);
        setDragId(null);
        if (!post || !postActions(post, { isPro }).reschedule) return;
        const target = moveToDay(post.scheduledAt, key);
        if (target && dayKey(target) !== dayKey(post.scheduledAt)) reschedule(post, target);
    };

    const shiftMonth = (delta) => {
        const d = new Date(cursor.year, cursor.month + delta, 1);
        setCursor({ year: d.getFullYear(), month: d.getMonth() });
        setSelectedDay(dayKey(d));
    };

    if (!planLoading && !isPro && hasAnyPosts === false) {
        return <ProFeatureLock feature="planner" required="pro" />;
    }

    const monthLabel = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(new Date(cursor.year, cursor.month, 1));
    const weekdays = Array.from({ length: 7 }, (_, i) => new Intl.DateTimeFormat(lang, { weekday: isMobile ? 'narrow' : 'short' }).format(new Date(2024, 0, 1 + i)));
    const timeFmt = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' });
    const dayFmt = new Intl.DateTimeFormat(lang, { weekday: 'long', day: 'numeric', month: 'long' });
    const selectedPosts = byDay.get(selectedDay) || [];
    const todayKey = dayKey(today);
    const counts = posts.reduce((acc, p) => { acc[p.status] = (acc[p.status] || 0) + 1; return acc; }, {});
    const monthPosts = posts.filter(post => {
        const date = new Date(postTime(post));
        return date.getFullYear() === cursor.year && date.getMonth() === cursor.month;
    });
    const scheduledCount = monthPosts.filter(post => ['scheduled', 'publishing'].includes(post.status)).length;
    const publishedCount = monthPosts.filter(post => post.status === 'published').length;
    const attentionCount = monthPosts.filter(post => ['manual_reminder', 'failed'].includes(post.status)).length;
    const visibleMonthPosts = filteredPosts.filter(post => {
        const date = new Date(postTime(post));
        return date.getFullYear() === cursor.year && date.getMonth() === cursor.month;
    });
    const orderedPosts = [...visibleMonthPosts].sort((a, b) => new Date(postTime(a)) - new Date(postTime(b)));

    return (
        <>
        {newPostOpen && (
            <NewPostDialog
                t={t}
                isMobile={isMobile}
                initialExportId={newPostSourceId}
                initialRequest={newPostRequest}
                initialProjectId={newPostProjectId}
                initialPlatform={newPostPlatform}
                platformRunId={platformRunId}
                platformStepId={platformStepId}
                onClose={() => { setNewPostOpen(false); setNewPostSourceId(null); setNewPostRequest(''); setNewPostProjectId(null); setNewPostPlatform(''); setPlatformRunId(''); setPlatformStepId(''); }}
                onScheduled={async (post) => {
                    if (platformRunId && platformStepId && post) {
                        const { completePlatformWorkflowStep, blockPlatformWorkflowStep } = await import('../agent/runs/platformWorkflowRuntime.js');
                        const completed = await completePlatformWorkflowStep(platformRunId, platformStepId, { message: 'Post scheduled in Planner after your approval.' });
                        if (!completed.ok) {
                            await blockPlatformWorkflowStep(platformRunId, platformStepId, completed.error || 'The post was scheduled, but ROKA could not checkpoint this task.');
                            setNotice({ type: 'error', text: 'The post was scheduled, but ROKA could not save the final task status.' });
                        }
                    }
                    setNewPostOpen(false);
                    setNewPostSourceId(null);
                    setNewPostRequest('');
                    setNewPostProjectId(null);
                    setPlatformRunId('');
                    setPlatformStepId('');
                    setHasAnyPosts(true);
                    if (post?.scheduledAt) {
                        const d = new Date(post.scheduledAt);
                        setCursor({ year: d.getFullYear(), month: d.getMonth() });
                        setSelectedDay(dayKey(d));
                    }
                    setNotice({ type: 'ok', text: t('planner.postCreated', 'Post added to the planner.') });
                    load();
                }}
            />
        )}
        <div className="vibed-planner-page" style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--fg)', fontFamily: 'var(--f-sans)', padding: isMobile ? '62px 16px 64px' : '82px 24px 80px', boxSizing: 'border-box' }}>
            <WorkspaceNavigation active="/planner" />
            <div style={{ maxWidth: 1240, margin: '0 auto' }}>
                <div style={{ height: 1, background: 'linear-gradient(90deg, var(--accent), var(--violet), transparent)', marginBottom: 22, borderRadius: 1 }} />

                <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 22 }}>
                    <div>
                        <p style={{ margin: '0 0 8px', fontFamily: 'var(--f-mono)', fontSize: 10, letterSpacing: '.16em', color: 'var(--accent)', textTransform: 'uppercase' }}>{t('planner.eyebrow', 'PUBLISHING WORKSPACE')}</p>
                        <h1 style={{ fontFamily: 'var(--f-display)', fontSize: isMobile ? 28 : 36, lineHeight: 1.08, fontWeight: 700, letterSpacing: '-.04em', margin: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
                            {t('planner.title', 'Planner')}
                        </h1>
                        <p style={{ margin: '8px 0 0', fontSize: 14, color: 'var(--fg-3)' }}>
                            {t('planner.subtitle', 'Every scheduled and published post, across all your projects.')}
                        </p>
                        <p style={{ margin: '8px 0 0', color: 'var(--fg-2)', fontSize: 12, lineHeight: 1.5 }}>
                            {t('planner.tiktokNote', 'TikTok can be selected as a calendar filter, but direct publishing is not connected. Export your video and upload it in TikTok.')}
                        </p>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {returnProject && <button type="button" onClick={() => navigate(`/editor/${encodeURIComponent(returnProject.id)}`)} style={{ ...ghostBtn, minHeight: 44 }}>
                            <ArrowLeft size={14} /> {`Back to ${returnProject.name}`}
                        </button>}
                        {view !== 'performance' && <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: 4, border: '1px solid var(--line)', borderRadius: 999, background: 'rgba(255,255,255,.025)' }}>
                            <button type="button" aria-label={t('planner.prev', 'Previous month')} onClick={() => shiftMonth(-1)} style={{ ...ghostBtn, minHeight: 36, width: 36, justifyContent: 'center', padding: 0, border: 'none', background: 'transparent' }}><ChevronLeft size={16} /></button>
                            <span style={{ minWidth: isMobile ? 124 : 150, textAlign: 'center', fontWeight: 650, textTransform: 'capitalize', fontSize: 14 }}>{monthLabel}</span>
                            <button type="button" aria-label={t('planner.next', 'Next month')} onClick={() => shiftMonth(1)} style={{ ...ghostBtn, minHeight: 36, width: 36, justifyContent: 'center', padding: 0, border: 'none', background: 'transparent' }}><ChevronRight size={16} /></button>
                        </div>}
                        {view !== 'performance' && <button type="button" onClick={() => { setCursor({ year: today.getFullYear(), month: today.getMonth() }); setSelectedDay(todayKey); }} style={{ ...ghostBtn, minHeight: 44 }}>
                            {t('planner.today', 'Today')}
                        </button>}
                        {isPro && <button type="button" onClick={() => setNewPostOpen(true)} style={primaryBtn}>
                            <Plus size={15} /> {t('planner.newPost', 'New post')}
                        </button>}
                    </div>
                </div>

                {plannerAttentionRuns.length > 0 && <section aria-label={t('planner.rokaAttentionTitle', 'ROKA tasks needing attention')} data-testid="planner-agent-runs" style={{ ...surface, boxSizing: 'border-box', width: '100%', minWidth: 0, padding: isMobile ? 13 : 18, marginBottom: 18, background: 'linear-gradient(135deg, #ffffff 0%, #f6f8fc 100%)', borderColor: 'rgba(21,31,48,.12)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
                        <div><div style={{ display: 'flex', alignItems: 'center', gap: 7, color: '#566274', font: '600 10px var(--f-mono)', letterSpacing: '.14em' }}><RokaMark state="needs-you" size={16} />{t('planner.rokaAttentionEyebrow', 'ROKA · NEEDS YOUR ATTENTION')}</div><div style={{ marginTop: 4, color: '#566274', fontSize: 12 }}>{t('planner.rokaAttentionDescription', 'Approvals and tasks that need a retry appear here.')}</div></div>
                        <span aria-label={`${plannerAttentionRuns.length} tasks`} style={{ minWidth: 26, height: 26, display: 'grid', placeItems: 'center', padding: '0 6px', borderRadius: 999, color: '#151b27', background: '#edf1f6', font: '600 11px var(--f-mono)' }}>{plannerAttentionRuns.length}</span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                        {plannerAttentionRuns.map(run => {
                            const isBlocked = ['blocked', 'interrupted'].includes(run.status);
                            const needsUser = isBlocked || ['awaiting_schedule_approval', 'awaiting_short_review', 'awaiting_plan_approval'].includes(run.status);
                            const title = run.displayTitle;
                            const attentionSummary = plannerAttentionSummary(run);
                            const status = run.status === 'awaiting_schedule_approval' ? 'Waiting for schedule approval'
                                : run.status === 'awaiting_short_review' ? 'Shorts ready for review'
                                    : run.status === 'blocked' ? 'Needs attention' : run.status === 'interrupted' ? 'Paused after interruption'
                                        : run.currentActivity || run.stage || 'Working';
                            return <article key={run.id} className="planner-attention-item" style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'start', gap: 12, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box', padding: '12px 13px', border: '1px solid rgba(21,31,48,.12)', borderRadius: 14, background: '#f4f6fa' }}>
                                <span style={{ paddingTop: 2 }}><RokaMark state={needsUser ? 'needs-you' : run.status === 'done' ? 'done' : 'reading'} size={19} /></span>
                                <div style={{ minWidth: 0, width: '100%', overflow: 'hidden' }}>
                                    <div title={title} style={{ color: '#151b27', fontSize: 13, fontWeight: 650, lineHeight: 1.4, overflowWrap: 'anywhere', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' }}>{title}</div>
                                    <div style={{ color: isBlocked ? '#925000' : '#566274', fontSize: 11, lineHeight: 1.45, marginTop: 3, overflowWrap: 'anywhere' }}>{status}{run.currentDomain ? ` · ${run.currentDomain}` : ''}{run.progress > 0 && run.progress < 100 ? ` · ${run.progress}%` : ''}{run.duplicateCount > 1 ? ` · ${run.duplicateCount} ${t('planner.similarAttempts', 'similar attempts')}` : ''}</div>
                                    {attentionSummary && <div style={{ color: '#566274', fontSize: 11, lineHeight: 1.45, marginTop: 5 }}>{attentionSummary}</div>}
                                    {run.stopReason && <details style={{ marginTop: 5, minWidth: 0, color: '#566274', fontSize: 11 }}>
                                        <summary style={{ cursor: 'pointer', width: 'fit-content', color: '#566274', fontWeight: 600 }}>Task details</summary>
                                        <p style={{ margin: '6px 0 0', lineHeight: 1.5, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{run.stopReason}</p>
                                    </details>}
                                </div>
                                <div className="planner-attention-actions" style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 6, maxWidth: '100%' }}>
                                    {run.goal?.kind === 'post_export' && <button type="button" onClick={() => { setNewPostSourceId(run.goal?.params?.sourceId || null); setNewPostOpen(true); }} style={{ ...ghostBtn, minHeight: 34, fontSize: 11, padding: '0 12px' }}>Resume post</button>}
                                    {run.projectId && run.goal?.kind !== 'post_export' && <button type="button" onClick={() => navigate(`/editor/${run.projectId}`)} style={{ ...ghostBtn, minHeight: 34, fontSize: 11, padding: '0 12px' }}>Open in editor</button>}
                                </div>
                            </article>;
                        })}
                    </div>
                </section>}

                {view !== 'performance' && <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'repeat(2,minmax(0,1fr))' : 'repeat(4,minmax(0,1fr))', gap: 10, marginBottom: 18 }}>
                    <SummaryCard label={t('planner.monthScheduled', 'Scheduled')} value={scheduledCount} detail={t('planner.thisMonth', 'this month')} color="var(--accent)" icon={<CalendarDays size={16} />} />
                    <SummaryCard label={t('planner.monthPublished', 'Published')} value={publishedCount} detail={t('planner.thisMonth', 'this month')} color="var(--mint, #34d399)" icon={<Check size={16} />} />
                    <SummaryCard label={t('planner.needsAttention', 'Needs attention')} value={attentionCount} detail={t('planner.manualFallback', 'manual or failed')} color="var(--warning, #f5a524)" icon={<BarChart3 size={16} />} />
                    <div className="workspace-card" style={{ ...surface, padding: '16px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, gridColumn: isMobile ? '1 / -1' : 'auto' }}>
                        <div><div style={{ color: 'var(--fg-3)', fontSize: 11 }}>{t('planner.queueHealth', 'Queue health')}</div><div style={{ marginTop: 5, fontWeight: 650, fontSize: 14 }}>{attentionCount ? t('planner.reviewQueue', 'Review your queue') : t('planner.queueReady', 'Looking good')}</div></div>
                        <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 99, background: attentionCount ? 'var(--warning, #f5a524)' : 'var(--mint, #34d399)', boxShadow: `0 0 16px ${attentionCount ? 'var(--warning, #f5a524)' : 'var(--mint, #34d399)'}` }} />
                    </div>
                </div>}

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
                <div role="tablist" aria-label={t('planner.views', 'Planner views')} style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 999, border: '1px solid var(--line)', background: 'rgba(255,255,255,0.025)' }}>
                    {[
                        ['calendar', <CalendarDays key="i" size={14} />, t('planner.tabCalendar', 'Calendar')],
                        ['list', <List key="i" size={14} />, t('planner.tabList', 'List')],
                        ['performance', <BarChart3 key="i" size={14} />, t('planner.tabPerformance', 'Performance')],
                    ].map(([id, icon, label]) => (
                        <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => switchView(id)}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minHeight: 36, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'var(--f-sans)', fontSize: 13,
                                background: view === id ? 'var(--ds-surface-marketing-raised)' : 'transparent',
                                color: view === id ? 'var(--fg)' : 'var(--fg-3)', fontWeight: view === id ? 650 : 500, boxShadow: view === id ? 'inset 0 0 0 1px var(--line)' : 'none' }}>
                            {icon} {label}
                        </button>
                    ))}
                </div>
                {view !== 'performance' && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <label style={filterLabel}><span>{t('planner.platform', 'Platform')}</span><select value={platformFilter} onChange={e => setPlatformFilter(e.target.value)} style={filterSelect}>
                        <option value="all">{t('planner.allPlatforms', 'All platforms')}</option>
                        {Object.entries(PROVIDER_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                    </select></label>
                    <label style={filterLabel}><span>{t('planner.statusFilter', 'Status')}</span><select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={filterSelect}>
                        <option value="all">{t('planner.allStatuses', 'All statuses')}</option>
                        {['scheduled', 'publishing', 'published', 'manual_reminder', 'failed'].map(status => <option key={status} value={status}>{t(`planner.status.${status}`, status)}</option>)}
                    </select></label>
                </div>}
                </div>

                {view === 'performance' ? (
                    planLoading ? null : isPro
                        ? <PerformanceDashboard t={t} isMobile={isMobile} />
                        : <ProFeatureLock feature="social" required="pro" variant="inline" />
                ) : view === 'list' ? (<>
                    {!isPro && !planLoading && <div style={{ marginBottom: 14 }}><ProFeatureLock feature="planner" required="pro" variant="inline" /></div>}
                    {notice && <div role={notice.type === 'error' ? 'alert' : 'status'} style={{ ...surface, padding: '12px 14px', marginBottom: 12, fontSize: 13, color: notice.type === 'error' ? 'var(--coral, #ff6b6b)' : 'var(--fg-2)' }}>{notice.text}</div>}
                    {loadError && <div role="alert" style={{ ...surface, padding: 14, color: 'var(--coral, #ff6b6b)' }}>{loadError} <button type="button" onClick={load} style={ghostBtn}>{t('planner.retry', 'Retry')}</button></div>}
                    <section aria-label={t('planner.scheduledPosts', 'Scheduled posts')} style={{ ...surface, padding: isMobile ? 12 : 18 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 14 }}><h2 style={{ margin: 0, fontFamily: 'var(--f-display)', fontSize: 18, textTransform: 'capitalize' }}>{monthLabel}</h2><span style={{ color: 'var(--fg-3)', fontSize: 12 }}>{orderedPosts.length} {t('planner.postsLabel', 'posts')}</span></div>
                        {loading && <p style={{ color: 'var(--fg-3)', fontSize: 13 }}><Loader2 size={14} className="animate-spin" /> {t('planner.loadingPosts', 'Loading posts…')}</p>}
                        {!loading && orderedPosts.length === 0 && <p style={{ color: 'var(--fg-3)', fontSize: 13 }}>{posts.length ? t('planner.filtersEmpty', 'No posts match these filters for this month.') : t('planner.empty', 'Nothing planned this month. Schedule a post from the Shorts panel of a project.')}</p>}
                        <div style={{ display: 'grid', gap: 10 }}>{orderedPosts.map(post => <PostCard key={post.id} post={post} isPro={isPro} busy={busy === post.id} timeFmt={timeFmt} t={t} onReschedule={iso => reschedule(post, iso)} onCancel={() => cancel(post)} onMarkPosted={() => markPosted(post)} />)}</div>
                    </section>
                </>) : (<>

                {!isPro && !planLoading && <div style={{ marginBottom: 14 }}><ProFeatureLock feature="planner" required="pro" variant="inline" /></div>}

                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12, color: 'var(--fg-3)', marginBottom: 12 }}>
                    {['scheduled', 'manual_reminder', 'published'].map(s => (
                        <span key={s} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ width: 8, height: 8, borderRadius: 999, background: STATUS_COLOR[s] }} />
                            {t(`planner.status.${s}`)} {counts[s] ? `· ${counts[s]}` : ''}
                        </span>
                    ))}
                    {!isMobile && isPro && <span style={{ color: 'var(--fg-4)' }}>{t('planner.dragHint', 'Drag a scheduled post onto another day to move it.')}</span>}
                </div>

                {notice && (
                    <div role={notice.type === 'error' ? 'alert' : 'status'} style={{ ...surface, padding: '10px 14px', marginBottom: 12, fontSize: 13, color: notice.type === 'error' ? 'var(--coral, #ff6b6b)' : 'var(--fg-2)', display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                        <span>{notice.text}</span>
                        <button type="button" onClick={() => setNotice(null)} aria-label={t('planner.dismiss', 'Dismiss')} style={{ background: 'none', border: 'none', color: 'var(--fg-3)', cursor: 'pointer' }}><X size={14} /></button>
                    </div>
                )}
                {loadError && <div role="alert" style={{ ...surface, padding: '10px 14px', marginBottom: 12, fontSize: 13, color: 'var(--coral, #ff6b6b)' }}>{loadError} <button type="button" onClick={load} style={{ ...ghostBtn, marginLeft: 8, padding: '3px 10px' }}>{t('planner.retry', 'Retry')}</button></div>}

                <div style={{ display: isMobile ? 'block' : 'grid', gridTemplateColumns: 'minmax(0, 1fr) 320px', gap: 16, alignItems: 'start' }}>
                    {/* ── Month grid ── */}
                    <div className="workspace-card planner-calendar-card" style={{ ...surface, padding: isMobile ? 8 : 12, position: 'relative' }}>
                        {loading && <Loader2 size={16} className="animate-spin" style={{ position: 'absolute', top: 10, right: 10, color: 'var(--fg-3)' }} />}
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: isMobile ? 2 : 4 }}>
                            {weekdays.map((w, i) => (
                                <div key={i} style={{ fontFamily: 'var(--f-mono)', fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--fg-3)', textAlign: 'center', padding: '4px 0' }}>{w}</div>
                            ))}
                            {grid.map(day => {
                                const list = byDay.get(day.key) || [];
                                const selected = day.key === selectedDay;
                                return (
                                    <div
                                        key={day.key}
                                        className={`planner-day-cell${selected ? ' is-selected' : ''}${day.key === todayKey ? ' is-today' : ''}`}
                                        role="button"
                                        tabIndex={0}
                                        aria-pressed={selected}
                                        aria-label={`${dayFmt.format(day.date)}, ${t('planner.postCount', { count: list.length })}`}
                                        onClick={() => setSelectedDay(day.key)}
                                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedDay(day.key); } }}
                                        onDragOver={e => { if (dragId) e.preventDefault(); }}
                                        onDrop={e => { e.preventDefault(); onDropDay(day.key); }}
                                        style={{
                                            minHeight: isMobile ? 52 : 112, padding: isMobile ? 5 : 8, borderRadius: 12, cursor: 'pointer',
                                            opacity: day.inMonth ? 1 : 0.4,
                                            background: selected ? 'color-mix(in oklch, var(--accent) 9%, var(--ds-surface-marketing))' : 'rgba(255,255,255,0.018)',
                                            border: selected ? '1px solid color-mix(in oklch, var(--accent) 42%, transparent)' : '1px solid rgba(255,255,255,0.035)',
                                            display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0,
                                        }}
                                    >
                                            <span style={{ width: 24, height: 24, display: 'grid', placeItems: 'center', borderRadius: 99, fontSize: 12, fontWeight: day.key === todayKey ? 700 : 500, color: day.key === todayKey ? 'var(--ds-action-primary-fg)' : 'var(--fg-2)', background: day.key === todayKey ? 'var(--ds-action-primary-bg)' : 'transparent' }}>{day.date.getDate()}</span>
                                        {isMobile ? (
                                            <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
                                                {list.slice(0, 4).map(p => <span key={p.id} style={{ width: 6, height: 6, borderRadius: 999, background: STATUS_COLOR[p.status] || 'var(--fg-3)' }} />)}
                                            </div>
                                        ) : (
                                            <>
                                                {list.slice(0, 3).map(p => {
                                                    const movable = postActions(p, { isPro }).reschedule;
                                                    return (
                                                        <div
                                                            key={p.id}
                                                            draggable={movable}
                                                            onDragStart={e => { setDragId(p.id); e.dataTransfer.effectAllowed = 'move'; }}
                                                            onDragEnd={() => setDragId(null)}
                                                            title={p.title || PROVIDER_LABEL[p.provider]}
                                                            style={{
                                                                fontSize: 11, lineHeight: 1.35, padding: '4px 6px', borderRadius: 7, cursor: movable ? 'grab' : 'pointer',
                                                                background: 'rgba(255,255,255,0.05)', borderLeft: `2px solid ${STATUS_COLOR[p.status] || 'var(--fg-3)'}`,
                                                                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--fg-2)',
                                                                opacity: busy === p.id ? 0.5 : 1,
                                                            }}
                                                        >
                                                            <span style={{ color: PROVIDER_COLOR[p.provider] || 'var(--fg-3)' }}>●</span> {timeFmt.format(new Date(postTime(p)))} {p.title}
                                                        </div>
                                                    );
                                                })}
                                                {list.length > 3 && <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>{t('planner.more', { count: list.length - 3 })}</span>}
                                            </>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        {!loading && !loadError && visibleMonthPosts.length === 0 && (
                            <div style={{ margin: '14px 6px 6px', padding: '18px 12px', textAlign: 'center', borderRadius: 14, background: 'rgba(255,255,255,.02)' }}>
                                <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--fg-3)' }}>
                                    {posts.length ? t('planner.filtersEmpty', 'No posts match these filters for this month.') : t('planner.empty', 'Nothing planned this month. Schedule a post from the Shorts panel of a project.')}
                                </p>
                                {isPro && <button type="button" onClick={() => setNewPostOpen(true)} style={{ ...primaryBtn, minHeight: 42, fontSize: 13 }}><Plus size={14} /> {t('planner.newPost', 'New post')}</button>}
                            </div>
                        )}
                    </div>

                    {/* ── The selected day ── */}
                    <div className="workspace-card" style={{ ...surface, padding: 18, marginTop: isMobile ? 16 : 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 12 }}>
                            <h2 style={{ fontFamily: 'var(--f-display)', fontSize: 16, fontWeight: 650, margin: 0, textTransform: 'capitalize' }}>{dayFmt.format(new Date(`${selectedDay}T12:00:00`))}</h2>
                            <span style={{ minWidth: 24, height: 24, padding: '0 6px', display: 'grid', placeItems: 'center', borderRadius: 99, background: 'rgba(255,255,255,.07)', color: 'var(--fg-2)', font: '11px var(--f-mono)' }}>{selectedPosts.length}</span>
                        </div>
                        {selectedPosts.length === 0 && <p style={{ fontSize: 13, color: 'var(--fg-3)', margin: 0, lineHeight: 1.6 }}>{t('planner.dayEmpty', 'No posts on this day.')}</p>}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            {selectedPosts.map(post => (
                                <PostCard
                                    key={post.id} post={post} isPro={isPro} busy={busy === post.id} timeFmt={timeFmt} t={t}
                                    onReschedule={iso => reschedule(post, iso)} onCancel={() => cancel(post)} onMarkPosted={() => markPosted(post)}
                                />
                            ))}
                        </div>
                    </div>
                </div>
                </>)}
            </div>
        </div>
        </>
    );
}

function PostCard({ post, isPro, busy, timeFmt, t, onReschedule, onCancel, onMarkPosted }) {
    const actions = postActions(post, { isPro });
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(localInputValue(post.scheduledAt));
    const m = post.metrics || null;
    const metric = (v) => (Number.isFinite(Number(v)) ? new Intl.NumberFormat().format(Number(v)) : null);

    const save = async () => {
        const iso = new Date(value).toISOString();
        if (await onReschedule(iso)) setEditing(false);
    };

    return (
        <div className="workspace-card planner-post-card" style={{ ...surface, padding: 14, borderLeft: `2px solid ${STATUS_COLOR[post.status] || 'var(--fg-3)'}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12, color: 'var(--fg-3)' }}>
                <span><span style={{ color: PROVIDER_COLOR[post.provider] }}>●</span> {PROVIDER_LABEL[post.provider] || post.provider} · {timeFmt.format(new Date(postTime(post)))}</span>
                <span style={{ color: STATUS_COLOR[post.status] }}>{post.postedManually ? t('planner.status.postedManually', 'Posted by you') : t(`planner.status.${post.status}`, post.status)}</span>
            </div>
            {post.title && <div style={{ fontSize: 14, fontWeight: 600, marginTop: 6, overflowWrap: 'anywhere' }}>{post.title}</div>}
            {post.caption && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: 4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{post.caption}</div>}

            {(post.status === 'manual_reminder' || post.status === 'failed') && (
                <p style={{ fontSize: 12.5, color: 'var(--warning, #f5a524)', margin: '8px 0 0', lineHeight: 1.5 }}>
                    {t('planner.manualNote', "Automatic publishing didn't go through. Post it yourself from the app, then mark it as posted.")}
                </p>
            )}
            {m && (
                <div style={{ display: 'flex', gap: 14, marginTop: 8, fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--fg-2)' }}>
                    {metric(m.views) && <span>{metric(m.views)} {t('planner.views', 'views')}</span>}
                    {metric(m.likes) && <span>{metric(m.likes)} {t('planner.likes', 'likes')}</span>}
                    {metric(m.comments) && <span>{metric(m.comments)} {t('planner.comments', 'comments')}</span>}
                </div>
            )}
            {post.status === 'published' && !m && !post.postedManually && isPro && (
                <p style={{ fontSize: 12, color: 'var(--fg-4)', margin: '8px 0 0' }}>{t('planner.metricsPending', 'Stats appear a day or two after publishing.')}</p>
            )}

            {editing && (
                <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                    <input type="datetime-local" value={value} onChange={e => setValue(e.target.value)}
                        style={{ flex: 1, minWidth: 0, minHeight: 36, background: 'var(--bg-2)', color: 'var(--fg)', border: '0.5px solid var(--line-strong)', borderRadius: 8, padding: '4px 8px', fontSize: 13 }} />
                    <button type="button" onClick={save} disabled={busy || !value} style={primaryBtn}>
                        {busy ? <Loader2 size={14} className="animate-spin" /> : t('planner.save', 'Save')}
                    </button>
                    <button type="button" onClick={() => setEditing(false)} style={ghostBtn}>{t('planner.close', 'Close')}</button>
                </div>
            )}

            {(actions.reschedule || actions.cancel || actions.markPosted) && !editing && (
                <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                    {actions.reschedule && <button type="button" onClick={() => { setValue(localInputValue(post.scheduledAt)); setEditing(true); }} disabled={busy} style={ghostBtn}>{t('planner.reschedule', 'Change time')}</button>}
                    {actions.markPosted && (
                        <button type="button" onClick={onMarkPosted} disabled={busy} style={{ ...ghostBtn, color: 'var(--mint, #34d399)' }}>
                            {busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />} {t('planner.markPosted', 'I posted it')}
                        </button>
                    )}
                    {actions.cancel && <button type="button" onClick={onCancel} disabled={busy} style={{ ...ghostBtn, color: 'var(--coral, #ff6b6b)' }}>{t('planner.cancel', 'Cancel post')}</button>}
                </div>
            )}
        </div>
    );
}

/**
 * R175: pick one of the user's recent exports (any project), then the same
 * publisher the Shorts panel and Export screen use.
 */
function NewPostDialog({ t, isMobile, onClose, onScheduled, initialExportId = null, initialProjectId = null, initialRequest = '', initialPlatform = '', platformRunId = '', platformStepId = '' }) {
    const navigate = useNavigate();
    const [state, setState] = useState({ loading: true, exports: [], error: null, storageUnavailable: false });
    const [exportReloadKey, setExportReloadKey] = useState(0);
    const [picked, setPicked] = useState(null);
    const [video, setVideo] = useState(null);
    const [rokaDraft, setRokaDraft] = useState(null);
    const [sourceMode, setSourceMode] = useState('');
    const [projects, setProjects] = useState([]);
    const [projectsLoading, setProjectsLoading] = useState(false);
    const [sourceBusy, setSourceBusy] = useState(false);
    const [sourceError, setSourceError] = useState(null);
    const deviceFileInputRef = React.useRef(null);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const response = await authFetch('/api/social/exports');
                const body = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(body.message || body.error || 'EXPORTS_UNAVAILABLE');
                if (!cancelled) setState({ loading: false, exports: body.exports || [], error: null, storageUnavailable: !!body.storageUnavailable });
            } catch (err) {
                console.error('[Planner] exports load failed:', err.message);
                if (!cancelled) setState({ loading: false, exports: [], error: t('planner.exportsError', 'Your exports could not load. Try again in a moment.'), storageUnavailable: false });
            }
        })();
        return () => { cancelled = true; };
    }, [t, exportReloadKey]);

    useEffect(() => {
        if (picked || state.loading) return;
        const item = (initialExportId && state.exports.find(entry => entry.id === initialExportId))
            || (initialProjectId && state.exports.find(entry => entry.projectId === initialProjectId || entry.project_id === initialProjectId));
        if (item) setPicked(item);
    }, [initialExportId, initialProjectId, picked, state.exports, state.loading]);

    useEffect(() => {
        if (sourceMode !== 'project') return undefined;
        let cancelled = false;
        setProjectsLoading(true);
        listProjects().then(rows => {
            if (!cancelled) setProjects((rows || []).filter(project => !project.isDesign));
        }).catch(error => {
            if (!cancelled) setSourceError(error?.message || 'Projects could not be loaded.');
        }).finally(() => { if (!cancelled) setProjectsLoading(false); });
        return () => { cancelled = true; };
    }, [sourceMode]);

    const importDeviceVideo = async file => {
        if (!file) return;
        setSourceBusy(true);
        setSourceError(null);
        try {
            const initResponse = await authFetch('/api/social/uploads/init', {
                method: 'POST',
                body: JSON.stringify({ name: file.name, contentType: file.type || 'application/octet-stream', size: file.size }),
            });
            const initBody = await initResponse.json().catch(() => ({}));
            if (!initResponse.ok || !initBody.sessionUrl || !initBody.destPath) throw new Error(initBody.error || 'The video upload could not start.');
            const uploadResponse = await fetch(initBody.sessionUrl, {
                method: 'PUT',
                headers: { 'Content-Type': file.type || 'application/octet-stream' },
                body: file,
            });
            if (!uploadResponse.ok) throw new Error('The video upload did not finish. Check your connection and try again.');
            const completeResponse = await authFetch('/api/social/uploads/complete', {
                method: 'POST',
                body: JSON.stringify({ destPath: initBody.destPath, name: file.name }),
            });
            const completeBody = await completeResponse.json().catch(() => ({}));
            if (!completeResponse.ok || !completeBody.export?.mediaUrl) throw new Error(completeBody.error || 'The uploaded video could not be prepared for posting.');
            setPicked(completeBody.export);
            setSourceMode('');
        } catch (error) {
            setSourceError(error?.message || 'The video could not be imported.');
        } finally {
            setSourceBusy(false);
            if (deviceFileInputRef.current) deviceFileInputRef.current.value = '';
        }
    };

    useEffect(() => {
        if (!picked) return undefined;
        let cancelled = false;
        setVideo(null);
        probeVideo(picked.mediaUrl).then(v => { if (!cancelled) setVideo(v); });
        return () => { cancelled = true; };
    }, [picked]);

    useEffect(() => {
        if (!picked?.id) { setRokaDraft(null); return undefined; }
        let cancelled = false;
        (async () => {
            try {
                const response = await authFetch('/api/agent-runs/active');
                if (!response.ok) return;
                const body = await response.json();
                const candidate = (body.runs || []).find(run => run.goal?.kind === 'post_export' && run.goal?.params?.sourceId === picked.id);
                if (!candidate) return;
                const loaded = await useAgentRunStore.getState().loadRunById(candidate.id);
                if (!cancelled || loaded.ok) {
                    const run = loaded.run || useAgentRunStore.getState().run;
                    if (run?.goal?.kind === 'post_export' && run.goal?.params?.sourceId === picked.id && !cancelled) {
                        setRokaDraft({
                            status: run.status, resumeFrom: run.resumeFrom, stopReason: run.stopReason,
                            request: run.goal.request || '', provider: run.goal.params.provider,
                            ...(run.posts?.[0] || {}),
                        });
                    }
                }
            } catch (error) { console.warn('[Planner] ROKA post task could not be restored:', error.message); }
        })();
        return () => { cancelled = true; };
    }, [picked]);

    const startRoka = async ({ sourceId, provider, request }) => {
        const store = useAgentRunStore.getState();
        const existing = store.run;
        if (existing?.goal?.kind === 'post_export' && existing.goal.params?.sourceId === sourceId && existing.goal.params?.provider === provider) {
            if (existing.status === 'awaiting_plan_approval') {
                const approved = await store.approvePlan({}, 'User resumed the saved Planner post request.');
                return approved.ok ? { ok: true, run: useAgentRunStore.getState().run } : approved;
            }
            if (['blocked', 'interrupted'].includes(existing.status)) {
                if (existing.resumeFrom === 'prepare_posts') return store.resume();
                return { ok: true, run: existing };
            }
            if (existing.status === 'preparing_posts') return { ok: true, run: existing };
            return { ok: false, error: 'This ROKA post task is already waiting for your schedule approval.' };
        }
        if (existing && !['done', 'stopped', 'failed'].includes(existing.status)) return { ok: false, error: 'Finish or stop the other active ROKA task before starting this post.' };
        const result = await store.startExportPost({ sourceId, projectId: picked.projectId, provider, request });
        if (result.ok) setRokaDraft(null);
        return result;
    };

    const approveRokaSchedule = async ({ provider, title, caption, scheduledAt, publishNow, sourceId }) => {
        const store = useAgentRunStore.getState();
        let run = store.run;
        // The same component also serves ordinary, user-authored Planner posts.
        // Only an explicitly started task for this exact export is governed here.
        if (run?.goal?.kind !== 'post_export' || run.goal.params?.sourceId !== sourceId) return { ok: true };
        if (publishNow) return { ok: false, error: 'ROKA requires approval of a scheduled time. Choose a time and press Schedule.' };
        if (run.goal.params?.provider !== provider) return { ok: false, error: 'The saved ROKA task does not match this destination.' };
        if (['blocked', 'interrupted'].includes(run.status)) {
            if (run.resumeFrom !== 'post') return { ok: false, error: 'Resume post preparation with ROKA before scheduling.' };
            const resumed = await store.resume();
            if (!resumed.ok) return resumed;
            run = useAgentRunStore.getState().run;
        }
        if (run.status === 'awaiting_schedule_approval') {
            const approved = await store.approveSchedule([{
                ...(run.posts || []).find(post => post.key === 'export-post'),
                key: 'export-post', provider, title, caption,
                scheduledAt: new Date(scheduledAt).toISOString(), skip: false,
            }], 'User approved this exact post and schedule in the Planner.');
            if (!approved.ok || !useAgentRunStore.getState().saved) return { ok: false, error: approved.error || useAgentRunStore.getState().saveError || 'The approval could not be saved. Nothing was scheduled.' };
            run = useAgentRunStore.getState().run;
        }
        if (run.status !== 'posting') return { ok: false, error: 'ROKA is not ready to schedule this post yet.' };
        const approved = run.approvals?.find(item => item.kind === 'schedule' && item.decision === 'approved')?.posts?.find(post => post.key === 'export-post');
        const proposedTime = new Date(scheduledAt).toISOString();
        if (!approved || approved.provider !== provider || approved.title !== title || approved.caption !== caption || approved.scheduledAt !== proposedTime) return { ok: false, error: 'This post differs from the saved approval. Start a new ROKA post task to change it.' };
        return { ok: true };
    };

    useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const sizeLabel = (n) => (Number(n) > 0 ? `${(Number(n) / 1024 / 1024).toFixed(1)} MB` : '');
    const scopedExports = platformRunId && initialProjectId
        ? state.exports.filter(item => (item.projectId || item.project_id) === initialProjectId)
        : state.exports;

    return (
        <div role="dialog" aria-modal="true" aria-label={t('planner.newPost', 'New post')}
            onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
            style={{ position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.7)', display: 'flex', alignItems: isMobile ? 'flex-end' : 'center', justifyContent: 'center', padding: isMobile ? 0 : 16 }}>
            <div style={{ ...surface, background: '#f7f9fc', color: '#151b27', width: '100%', maxWidth: 520, maxHeight: isMobile ? '88vh' : '85vh', overflowY: 'auto', padding: 18, boxSizing: 'border-box', borderRadius: isMobile ? '18px 18px 0 0' : 18, border: '1px solid rgba(21,31,48,.14)', boxShadow: '0 24px 80px rgba(0,0,0,.32)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                    <div><h2 style={{ margin: 0, color: '#151b27', fontSize: 17, fontWeight: 700 }}>{picked ? (picked.projectName || picked.name) : t('planner.pickExport', 'Choose a video to post')}</h2>{!picked && state.exports.length > 0 && <div style={{ marginTop: 4, color: '#566274', fontSize: 12 }}>{state.exports.length} {t('planner.availableExports', 'available exports')}</div>}</div>
                    <button type="button" onClick={onClose} aria-label={t('planner.close', 'Close')} style={{ width: 34, height: 34, display: 'grid', placeItems: 'center', background: '#ffffff', border: '1px solid rgba(21,31,48,.12)', borderRadius: 999, color: '#566274', cursor: 'pointer' }}><X size={18} /></button>
                </div>

                {!picked && state.loading && <p style={{ fontSize: 13, color: '#566274' }}><Loader2 size={14} className="animate-spin" style={{ verticalAlign: 'middle' }} /> {t('planner.loadingExports', 'Loading your exports…')}</p>}
                {!picked && state.error && <p role="alert" style={{ fontSize: 13, color: '#b42318' }}>{state.error}</p>}
                {!picked && !platformRunId && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 9, margin: '14px 0' }}>
                        <button type="button" onClick={() => { setSourceMode(sourceMode === 'project' ? '' : 'project'); setSourceError(null); }}
                            style={{ minHeight: 82, display: 'flex', alignItems: 'center', gap: 11, padding: '12px 13px', textAlign: 'left', color: '#15263a', background: sourceMode === 'project' ? '#eaf8fa' : '#fff', border: `1px solid ${sourceMode === 'project' ? '#67c8d3' : 'rgba(21,31,48,.13)'}`, borderRadius: 14, cursor: 'pointer' }}>
                            <span style={{ width: 36, height: 36, flex: '0 0 auto', display: 'grid', placeItems: 'center', color: '#087c91', background: '#e6f5f7', borderRadius: 11 }}><FolderOpen size={18} /></span>
                            <span><strong style={{ display: 'block', fontSize: 13 }}>Project</strong><small style={{ display: 'block', marginTop: 3, color: '#64748b', fontSize: 11, lineHeight: 1.35 }}>Export the edited video</small></span>
                        </button>
                        <button type="button" onClick={() => { setSourceMode('import'); setSourceError(null); deviceFileInputRef.current?.click(); }} disabled={sourceBusy}
                            style={{ minHeight: 82, display: 'flex', alignItems: 'center', gap: 11, padding: '12px 13px', textAlign: 'left', color: '#15263a', background: sourceMode === 'import' ? '#eaf8fa' : '#fff', border: `1px solid ${sourceMode === 'import' ? '#67c8d3' : 'rgba(21,31,48,.13)'}`, borderRadius: 14, cursor: sourceBusy ? 'wait' : 'pointer', opacity: sourceBusy ? .7 : 1 }}>
                            <span style={{ width: 36, height: 36, flex: '0 0 auto', display: 'grid', placeItems: 'center', color: '#087c91', background: '#e6f5f7', borderRadius: 11 }}>{sourceBusy ? <Loader2 size={18} className="animate-spin" /> : <Upload size={18} />}</span>
                            <span><strong style={{ display: 'block', fontSize: 13 }}>{sourceBusy ? 'Uploading…' : 'Import'}</strong><small style={{ display: 'block', marginTop: 3, color: '#64748b', fontSize: 11, lineHeight: 1.35 }}>Choose a video from device</small></span>
                        </button>
                        <input ref={deviceFileInputRef} type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm" hidden onChange={event => importDeviceVideo(event.target.files?.[0])} />
                    </div>
                )}
                {!picked && sourceMode === 'project' && !platformRunId && (
                    <div style={{ display: 'grid', gap: 7, margin: '0 0 12px', maxHeight: '34vh', overflowY: 'auto' }}>
                        {projectsLoading && <p style={{ margin: 0, fontSize: 12, color: '#566274' }}><Loader2 size={13} className="animate-spin" style={{ verticalAlign: 'middle' }} /> Loading projects…</p>}
                        {!projectsLoading && projects.length === 0 && <p style={{ margin: 0, color: '#64748b', fontSize: 12 }}>No editable video projects found.</p>}
                        {projects.map(project => (
                            <button key={project.id} type="button" onClick={() => navigate(`/editor/${encodeURIComponent(project.id)}?plannerAutoExport=1&plannerProjectId=${encodeURIComponent(project.id)}`)}
                                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', textAlign: 'left', color: '#15263a', background: '#fff', border: '1px solid rgba(21,31,48,.12)', borderRadius: 12, cursor: 'pointer' }}>
                                <span style={{ width: 34, height: 34, flex: '0 0 auto', display: 'grid', placeItems: 'center', color: '#087c91', background: '#e6f5f7', borderRadius: 10 }}><Film size={16} /></span>
                                <span style={{ flex: 1, minWidth: 0 }}><strong style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5 }}>{project.name || 'Untitled project'}</strong><small style={{ display: 'block', marginTop: 2, color: '#64748b', fontSize: 10.5 }}>Open, export, then return to Planner</small></span>
                                <ChevronRight size={15} color="#667386" />
                            </button>
                        ))}
                    </div>
                )}
                {!picked && sourceError && <p role="alert" style={{ margin: '0 0 10px', padding: '9px 11px', color: '#a33b2f', background: '#fff4f1', border: '1px solid #f0d0c8', borderRadius: 10, fontSize: 12 }}>{sourceError}</p>}
                {!picked && !state.loading && !state.error && state.exports.length === 0 && !sourceMode && !platformRunId && (
                    <p style={{ margin: '0 0 8px', fontSize: 12, color: '#566274', lineHeight: 1.5 }}>Choose a project to export its edit, import a video from your device, or select a recent export when one is available.</p>
                )}
                {!picked && !state.loading && !state.error && platformRunId && (state.exports.length === 0 || scopedExports.length === 0) && (
                    <p style={{ fontSize: 13, color: '#566274', lineHeight: 1.5 }}>
                        {initialProjectId && state.exports.length > 0
                            ? 'I can only schedule an export from this edited project. Its export is not available yet. Return to the editor, finish exporting, then resume this ROKA task.'
                            : state.storageUnavailable
                            ? t('planner.noCloud', 'Exports are not stored in the cloud on this server, so they cannot be posted from here.')
                            : t('planner.noExports', 'No exports yet. Export a video from a project first, then come back to post it.')}
                        {platformRunId && <button type="button" onClick={() => { setState(current => ({ ...current, loading: true, error: null })); setExportReloadKey(key => key + 1); }} style={{ ...ghostBtn, marginLeft: 8, minHeight: 32, fontSize: 12 }}>Check again</button>}
                    </p>
                )}
                {!picked && scopedExports.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '58vh', overflowY: 'auto', padding: '2px 3px 4px 1px' }}>
                        {!platformRunId && <div style={{ padding: '2px 3px', color: '#64748b', fontSize: 10, fontWeight: 700, letterSpacing: '.12em' }}>RECENT EXPORTS</div>}
                        {scopedExports.map(item => (
                            <button key={item.id} type="button" onClick={() => setPicked(item)}
                                style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 13px', textAlign: 'left', cursor: 'pointer', color: '#151b27', background: '#ffffff', border: '1px solid rgba(21,31,48,.12)', borderRadius: 14, boxShadow: '0 3px 10px rgba(20,31,48,.04)' }}>
                                <span aria-hidden="true" style={{ width: 36, height: 36, flex: '0 0 auto', display: 'grid', placeItems: 'center', color: '#00798c', background: '#e8f5f7', border: '1px solid rgba(0,121,140,.12)', borderRadius: 11 }}><Film size={17} /></span>
                                <span style={{ flex: 1, minWidth: 0 }}>
                                    <span style={{ display: 'block', fontSize: 13.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {item.projectName || t('planner.exportNoProject', 'Export')}
                                    </span>
                                    <span style={{ display: 'block', fontSize: 11.5, color: '#566274', marginTop: 3 }}>
                                        {[item.createdAt ? dateFmt.format(new Date(item.createdAt)) : null, sizeLabel(item.size)].filter(Boolean).join(' · ')}
                                    </span>
                                </span>
                                <ChevronRight size={16} color="#667386" aria-hidden="true" />
                            </button>
                        ))}
                    </div>
                )}

                {picked && (
                    <>
                        <button type="button" onClick={() => setPicked(null)} style={{ ...ghostBtn, border: 'none', padding: '2px 0', marginBottom: 4 }}>
                            <ArrowLeft size={14} /> {t('planner.otherVideo', 'Choose another video')}
                        </button>
                        <video src={picked.mediaUrl} controls muted playsInline preload="metadata"
                            style={{ width: '100%', maxHeight: 260, borderRadius: 10, background: '#000', display: 'block' }} />
                        <SocialPublisher
                            mediaUrl={picked.mediaUrl}
                            sourceId={`export:${picked.name}`}
                            rokaSourceId={picked.id}
                            rokaDraft={rokaDraft}
                            initialRokaRequest={initialRequest}
                            initialProvider={initialPlatform}
                            contextProjectId={picked.projectId || null}
                            defaultTitle={picked.projectName || ''}
                            video={video}
                            onScheduled={onScheduled}
                            onRokaStarted={startRoka}
                            onRokaPrepared={(draft) => {
                                const result = useAgentRunStore.getState().recordExportPostDraft({ ...draft, sourceId: picked.id });
                                return Promise.resolve(result).then(saved => {
                                    if (saved.ok) setRokaDraft({ status: 'awaiting_schedule_approval', request: draft.request, ...draft });
                                    return saved;
                                });
                            }}
                            beforeSubmit={approveRokaSchedule}
                            onGoalScheduled={(publication) => {
                                const run = useAgentRunStore.getState().run;
                                return run?.goal?.kind === 'post_export' && run.goal.params?.sourceId === picked.id
                                    ? useAgentRunStore.getState().finishExportPost(publication) : undefined;
                            }}
                            onGoalFailure={(error) => {
                                const run = useAgentRunStore.getState().run;
                                return run?.goal?.kind === 'post_export' && run.goal.params?.sourceId === picked.id
                                    ? useAgentRunStore.getState().failExportPost(error) : undefined;
                            }}
                        />
                    </>
                )}
            </div>
        </div>
    );
}
