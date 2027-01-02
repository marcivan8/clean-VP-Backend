/**
 * client/src/pages/DesignStudioPage.jsx
 *
 * VIBED Design Studio — Figma-class AI & manual design workspace.
 * Recreates the complete design system from "Design studio — AI and manual.png"
 * aligned with the landing page design language (Plus Jakarta Sans, Geist, JetBrains Mono).
 *
 * Features:
 * - Collapsible left Creative Tool Shelf (Back to Editor, Projects, Toolbox, Directions).
 * - Interactive direct manipulation canvas (mouse drag, 4 corner resize handles, inline text edit).
 * - Dual save/export: "Save to Timeline" (inserts overlay track to active project) + "Export 2 sizes" (PNG download).
 * - Format switcher (YouTube thumbnail 1280x720, Social graphic 1080x1080, Product 1200x800, etc.).
 * - Full Properties Inspector (X, Y, W, H, Type, Swatches, Opacity).
 * - Layers Stack with visibility, lock, and delete controls.
 * - Conversational AI layer director ("Or just say it") powered by DesignStudioCommandRegistry.
 *
 * Strictly zero emojis.
 */

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import {
    Sparkles, ArrowLeft, ArrowRight, ArrowDown, ChevronsUp, ChevronsDown,
    Undo, Redo, Eye, EyeOff, Lock, Unlock, Check, AlertCircle, Download,
    Type, Square, Circle, Image as ImageIcon, PenTool, AlignLeft, AlignCenter,
    AlignRight, Maximize2, Move, Crop, CheckCircle2, Compass, Layers, Sliders,
    ChevronDown, Video, FileText, Share2, ExternalLink, RefreshCw, Send, Plus,
    ArrowUp, Users, Film, PanelLeftClose, PanelLeftOpen, MousePointer, Trash2,
    Palette, ChevronLeft, ChevronRight, Save, Copy, RotateCw, ArrowUpRight, Star, Upload,
    X, FolderOpen, UploadCloud
} from 'lucide-react';

import { Logo } from '../components/Logo.jsx';
import RokaMark from '../components/Assistant/RokaMark.jsx';
import { useUserPlan } from '../hooks/useUserPlan.js';
import ProFeatureLock from '../components/ProFeatureLock.jsx';
import { createDesignProject, loadDesign, saveDesign, saveDesignVersion, listDesignVersions, loadDesignVersion, designContentCount, isCloudId } from '../lib/designProjects.js';
import { readDraft, writeDraft, deleteDraft, chooseOpeningCopy, migrateLegacyCopies } from '../design-studio/designLocalStore.js';
import { wrapTextLayer, textLayerHeight, TEXT_FLOW_KEYS } from '../design-studio/textWrap.js';
import { nameFromText, isGenericTextName } from '../design-studio/textStyle.js';
import { dataUrlToBlob, blobFromUrl } from '../design-studio/dataUrl.js';
import { useDismiss } from '../design-studio/useDismiss.js';
import { createSaveQueue, contentSignature } from '../design-studio/designSaveQueue.js';
import { updateProject } from '../lib/projectsApi.js';
import { listProjects } from '../lib/projectsApi.js';
import useAIStore from '../store/useAIStore.js';
import { buildLocalVariations, applyVariationPatches } from '../design-studio/designVariations.js';
import { hasCanvasContent } from '../design-studio/designOperations.js';
import { authFetch } from '../utils/authFetch.js';
import SlideStrip from '../design-studio/components/SlideStrip.jsx';
import {
    normalisePages, withActiveLayers, addPage, duplicatePage, movePage,
    buildCarouselPages, carouselLooksComplete, zipSlides, buildSlidesPdf, slideFileName, MAX_PAGES,
} from '../design-studio/carousel.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { ensureEditorFonts } from '../lib/editorFonts.js';
import { executeDesignCommand } from '../agent/DesignStudioCommandRegistry.js';
import CanvasToolbar from '../design-studio/components/CanvasToolbar.jsx';
import InteractiveVectorCanvas from '../design-studio/components/InteractiveVectorCanvas.jsx';
import PropertiesInspector from '../design-studio/components/PropertiesInspector.jsx';
import LayersAndAssetsPanel from '../design-studio/components/LayersAndAssetsPanel.jsx';
import DesignStudioAiDirector from '../design-studio/components/DesignStudioAiDirector.jsx';
import WorkspaceNavigation from '../components/WorkspaceNavigation.jsx';
import { executeBooleanOperation, generateRoundedRectPath } from '../design-studio/vectorMath.js';
import { distributeSmartSelection } from '../design-studio/autoLayout.js';
import { removeBackgroundWithMask } from '../design-studio/imageBackgroundRemoval.js';
import CutoutRefiner from '../design-studio/components/CutoutRefiner.jsx';

const FORMAT_PRESETS = [
    { id: 'thumbnail', label: 'Video thumbnail', res: '1280 × 720 · YouTube', w: 1280, h: 720, aspect: '16/9' },
    { id: 'social', label: 'Social graphic', res: '1080 × 1080 · Instagram', w: 1080, h: 1080, aspect: '1/1' },
    { id: 'carousel', label: 'Carousel slide', res: '1080 × 1350 · 4:5 Instagram / LinkedIn', w: 1080, h: 1350, aspect: '4/5' },
    { id: 'product', label: 'Product design', res: '1200 × 800 · Showcase', w: 1200, h: 800, aspect: '3/2' },
    { id: 'packaging', label: 'Packaging', res: '800 × 1200 · Label', w: 800, h: 1200, aspect: '2/3' },
    { id: 'ad', label: 'Paid ad', res: '1080 × 1350 · 4:5 Feed', w: 1080, h: 1350, aspect: '4:5' },
    { id: 'print', label: 'Print', res: '2480 × 3508 · A4 300DPI', w: 2480, h: 3508, aspect: '1:1.41' },
    { id: 'cover', label: 'Book / album cover', res: '800 × 1200 · 2:3', w: 800, h: 1200, aspect: '2/3' },
    { id: 'banner', label: 'Channel banner', res: '1500 × 500 · 3:1', w: 1500, h: 500, aspect: '3/1' },
    { id: 'logo', label: 'Logo / icon', res: '1024 × 1024 · 1:1', w: 1024, h: 1024, aspect: '1/1' },
    { id: 'illustration', label: 'Vector illustration', res: '1200 × 800 · 3:2', w: 1200, h: 800, aspect: '3/2' },
    { id: 'infographic', label: 'Infographic', res: '1080 × 1350 · 4:5 Feed', w: 1080, h: 1350, aspect: '4:5' },
    { id: 'title-card', label: 'Title / intro card', res: '1280 × 720 · 16:9', w: 1280, h: 720, aspect: '16/9' },
];

const DIRECTIONS = [
    {
        id: 'dir-b',
        title: 'The 94° rule',
        style: 'B — Light, editorial',
        headline: 'THE 94°\nRULE.',
        bg: 'linear-gradient(170deg, #F5EFEB 0%, #D8CFC8 100%)',
        textColor: '#1A1C22',
        accentColor: '#C8622F',
    },
    {
        id: 'dir-c',
        title: '1:16',
        style: 'C — Split, one number',
        headline: '1:16\nRATIO.',
        bg: 'linear-gradient(135deg, #C85A17 0%, #1F140E 100%)',
        textColor: '#FFFFFF',
        accentColor: '#F4EDE2',
    },
    {
        id: 'dir-d',
        title: 'Pour slower than you think',
        style: 'D — Off-kit blue',
        headline: 'POUR SLOWER\nTHAN YOU THINK.',
        bg: 'linear-gradient(160deg, #0B192C 0%, #1E3E62 100%)',
        textColor: '#FFFFFF',
        accentColor: '#00E5FF',
    },
];

/**
 * R170: a small, faithful preview of a variation: the real layers, scaled.
 * Text, shapes, badges and images are drawn as HTML so the card needs no canvas.
 */
function VariationPreview({ layers, format }) {
    const W = format?.w || 1280, H = format?.h || 720;
    const bg = (layers || []).find(l => l.type === 'bg');
    return (
        <span aria-hidden="true" style={{ position: 'relative', display: 'block', width: '100%', aspectRatio: `${W} / ${H}`, maxHeight: 64, borderRadius: 5, overflow: 'hidden', background: bg?.fill || '#0F172A', containerType: 'inline-size' }}>
            {(layers || []).filter(l => l.type !== 'bg' && l.visible !== false).slice(0, 40).map(l => {
                const pct = (v, total) => `${((Number(v) || 0) / total) * 100}%`;
                const base = { position: 'absolute', left: pct(l.x, W), top: pct(l.y, H), width: pct(l.w, W), height: pct(l.h, H), opacity: (Number(l.opacity ?? 100)) / 100, transform: l.rotation ? `rotate(${l.rotation}deg)` : undefined, overflow: 'hidden' };
                if (l.type === 'text') {
                    return <span key={l.id} style={{ ...base, color: l.fill || '#fff', fontFamily: l.fontFamily, fontWeight: l.fontWeight || 700, fontSize: `${((Number(l.fontSize) || 24) / W) * 100}cqw`, lineHeight: l.lineHeight || 1, textAlign: l.textAlign || 'left', textTransform: l.textTransform, whiteSpace: 'pre-line' }}>{l.text}</span>;
                }
                if (l.type === 'image') {
                    return l.src ? <img key={l.id} src={l.src} alt="" style={{ ...base, objectFit: 'cover' }} /> : <span key={l.id} style={{ ...base, background: l.fill || '#334155' }} />;
                }
                const round = l.type === 'ellipse' || l.type === 'circle' ? '50%' : l.type === 'badge' ? 999 : `${((Number(l.cornerRadius) || 0) / W) * 100}cqw`;
                return <span key={l.id} style={{ ...base, background: l.fill && l.fill !== 'transparent' ? l.fill : 'transparent', border: l.stroke && l.stroke !== 'transparent' ? `1px solid ${l.stroke}` : undefined, borderRadius: round }} />;
            })}
        </span>
    );
}

// Design Studio is a Pro feature (R104), also open during the free trial. The
// server refuses its AI routes for everyone else; this only decides what to show. Kept as a wrapper so the editor's
// many hooks never run for a locked account.
export default function DesignStudioPage({ overlay = false, onClose = null } = {}) {
    const { plan, loading, trialActive } = useUserPlan();
    const surface = (content) => overlay
        ? <div data-design-studio-overlay="true" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: '#0B0D12' }}>{content}</div>
        : content;
    if (loading) return surface(<DesignStudioLoading message="Checking your Design Studio access…" />);
    if (plan !== 'pro' && !trialActive) return surface(<ProFeatureLock feature="designStudio" required="pro" />);
    return surface(<DesignProjectGate overlay={overlay} onClose={onClose} />);
}

function DesignStudioLoading({ message = 'Opening Design Studio…' }) {
    return (
        <div role="status" aria-live="polite" aria-busy="true" style={{
            minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 24, background: '#0B0D12', color: '#F4F6FB', fontFamily: 'var(--f-sans, Geist, sans-serif)',
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '16px 20px', borderRadius: 14, background: '#151923', border: '1px solid #303747', boxShadow: '0 12px 32px rgba(0, 0, 0, .3)' }}>
                <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: '50%', background: '#0B9DB2', boxShadow: '0 0 0 5px rgba(11, 157, 178, .12)' }} />
                <span style={{ fontSize: 14, fontWeight: 600 }}>{message}</span>
            </div>
        </div>
    );
}

/**
 * R170: which design is open. Every design is a project in the account, with
 * its own name and id; the studio never borrows the video editor's project.
 *   - no ?projectId   → ask for a name (and a format), create it, open it
 *   - a saved design  → load it from the account, then open the editor
 *   - an old browser-only design (id not a UUID) → move it to the account
 *   - a video project → refuse, never write to it
 */
function DesignProjectGate({ overlay = false, onClose = null }) {
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams] = useSearchParams();
    const projectId = searchParams.get('projectId');
    const rokaPrompt = String(searchParams.get('rokaPrompt') || '').slice(0, 1800);
    const rokaRunId = String(searchParams.get('rokaRunId') || '');
    const rokaStepId = String(searchParams.get('rokaStepId') || '');
    // 'editor' when the request was handed over from the video editor's ROKA chat.
    const rokaSource = searchParams.get('rokaSource') === 'editor' ? 'editor' : '';
    const rokaProjectId = String(searchParams.get('rokaProjectId') || '');
    const [state, setState] = useState({ status: 'loading' });

    useEffect(() => {
        let cancelled = false;
        const done = (next) => { if (!cancelled) setState(next); };
        (async () => {
          try {
            // R194: old localStorage copies move to IndexedDB first (they filled
            // the site's storage and made every later write fail).
            try { await migrateLegacyCopies(); } catch (migrateError) { console.warn('[DesignStudio] local copies not moved:', migrateError?.message || migrateError); }
            if (!projectId) { done({ status: 'new' }); return; }
            if (!isCloudId(projectId)) {
                // Made before designs were saved in the account: move it there.
                let name = 'Design project';
                const local = (await readDraft(projectId))?.design || null;
                try {
                    const index = JSON.parse(localStorage.getItem('vp_design_projects') || '[]');
                    name = index.find(p => p.id === projectId)?.name || name;
                } catch { /* unreadable index: keep the default name */ }
                const created = await createDesignProject(name, local || {});
                if (created.error) { done({ status: 'error', message: created.error }); return; }
                await deleteDraft(projectId);
                try {
                    const index = JSON.parse(localStorage.getItem('vp_design_projects') || '[]');
                    localStorage.setItem('vp_design_projects', JSON.stringify(index.filter(p => p.id !== projectId)));
                } catch { /* the account copy exists either way */ }
                if (!cancelled) navigate(`/design?projectId=${created.id}`, { replace: true, state: location.state });
                return;
            }
            const loaded = await loadDesign(projectId);
            if (loaded.error) { done({ status: 'error', message: loaded.error, notDesign: loaded.notDesign }); return; }
            // The ACCOUNT copy is the reference. The browser copy opens only when
            // it holds unsaved changes made on the very revision the account still
            // has (the page closed before its upload landed). A dirty copy made on
            // an older revision is kept as a version instead, never dropped.
            const draft = await readDraft(projectId);
            const opening = chooseOpeningCopy(draft, loaded.design, loaded.revision);
            if (opening.pending) console.warn('[DesignStudio] this browser holds changes the account never received; keeping them and saving now');
            if (opening.stale && JSON.stringify(opening.stale) !== JSON.stringify(loaded.design)) {
                await saveDesignVersion(projectId, opening.stale, 'browser-copy');
                console.warn('[DesignStudio] an older unsaved browser copy was kept as a version');
            }
            if (!opening.pending && draft) await deleteDraft(projectId);
            done({
                status: 'ready',
                name: loaded.name,
                design: opening.design || {},
                revision: loaded.revision,
                pendingLocal: opening.pending,
            });
          } catch (error) {
            console.error('[DesignStudio] project open failed:', error?.message || error);
            done({ status: 'error', message: 'Design Studio could not open this project. Check your connection and try again.' });
          }
        })();
        return () => { cancelled = true; };
    }, [projectId, navigate, location.state]);

    if (state.status === 'new') return rokaPrompt
        ? <NewDesignDialog initialPrompt={rokaPrompt} rokaRunId={rokaRunId} rokaStepId={rokaStepId} rokaProjectId={rokaProjectId} rokaSource={rokaSource} routeState={location.state} onCancel={onClose} />
        : <DesignStudioHome onClose={onClose} />;
    if (state.status === 'ready') return <DesignStudioEditor key={projectId} projectId={projectId} projectName={state.name} sourceProjectId={rokaProjectId} initialDesign={state.design} initialRevision={state.revision} pendingLocal={!!state.pendingLocal} onClose={onClose} />;
    if (state.status === 'error') {
        return (
            <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg)', color: 'var(--fg)', padding: 16 }}>
                <div style={{ maxWidth: 420, textAlign: 'center' }}>
                    <p style={{ fontSize: 15, marginBottom: 16 }}>{state.message}</p>
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
                        <button type="button" onClick={() => navigate('/design')} className="vl-action-primary">New design</button>
                        <button type="button" onClick={() => onClose ? onClose() : navigate('/dashboard')} className="vl-action-secondary">{onClose ? 'Back to chat' : 'My projects'}</button>
                    </div>
                </div>
            </div>
        );
    }
    return <DesignStudioLoading message="Loading your design…" />;
}

function DesignStudioHome({ onClose }) {
    const navigate = useNavigate();
    const [projects, setProjects] = useState([]);
    const [loading, setLoading] = useState(true);
    const [createFormat, setCreateFormat] = useState(null);
    useEffect(() => {
        let live = true;
        listProjects().then(rows => { if (live) setProjects(rows.filter(row => row.isDesign)); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, []);
    return (
        <div style={{ minHeight: '100vh', padding: '72px clamp(18px, 5vw, 72px) 48px', background: '#0b0d12', color: '#f4f6fb', fontFamily: 'var(--f-sans)' }}>
            <WorkspaceNavigation active="/design" />
            <header style={{ maxWidth: 1180, margin: '0 auto 34px', display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: 20 }}>
                <div><p style={{ margin: '0 0 8px', color: '#aeb8c8', font: '11px var(--f-mono)', letterSpacing: '.14em', textTransform: 'uppercase' }}>ROKA · Design Studio</p><h1 style={{ margin: 0, fontSize: 'clamp(28px, 4vw, 42px)', letterSpacing: '-.04em' }}>Your designs</h1></div>
                <button type="button" className="vl-action-primary" onClick={() => setCreateFormat('thumbnail')} style={{ minHeight: 44, padding: '0 20px' }}>New design</button>
            </header>
            <main style={{ maxWidth: 1180, margin: 'auto', display: 'grid', gap: 34 }}>
                <section aria-labelledby="designs-heading" style={{ padding: 0 }}><h2 id="designs-heading" style={{ fontSize: 15, margin: '0 0 14px' }}>Saved designs</h2>
                    {loading ? <p style={{ color: '#b5bdcb' }}>Loading saved designs…</p> : projects.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 14 }}>{projects.map(item => <button key={item.id} type="button" onClick={() => navigate(`/design?projectId=${encodeURIComponent(item.id)}`)} style={{ textAlign: 'left', overflow: 'hidden', padding: 0, borderRadius: 14, color: '#f4f6fb', background: '#151923', border: '1px solid #303747', cursor: 'pointer' }}><div style={{ aspectRatio: item.aspect_ratio?.replace(':', '/'), background: '#202635' }}>{item.thumbnail_url && <img src={item.thumbnail_url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}</div><span style={{ display: 'block', padding: '12px 14px', fontWeight: 600 }}>{item.name}</span></button>)}</div> : <p style={{ color: '#b5bdcb' }}>Your saved designs will appear here.</p>}
                </section>
                <section aria-labelledby="templates-heading" style={{ padding: 0 }}><h2 id="templates-heading" style={{ fontSize: 15, margin: '0 0 14px' }}>Start from a format</h2><div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 12 }}>{FORMAT_PRESETS.slice(0, 8).map(format => <button key={format.id} type="button" onClick={() => setCreateFormat(format.id)} style={{ minHeight: 112, padding: 16, textAlign: 'left', borderRadius: 14, color: '#f4f6fb', background: 'linear-gradient(145deg,#171c28,#11141c)', border: '1px solid #303747', cursor: 'pointer' }}><span style={{ display: 'block', fontWeight: 650, marginBottom: 8 }}>{format.label}</span><span style={{ color: '#aeb8c8', font: '11px var(--f-mono)' }}>{format.res}</span></button>)}</div></section>
            </main>
            {createFormat && <NewDesignDialog initialFormat={createFormat} modal onCancel={() => setCreateFormat(null)} />}
            {onClose && <button type="button" onClick={onClose} aria-label="Close Design Studio" style={{ position: 'fixed', right: 18, bottom: 18, background: '#191d27', color: '#f4f6fb', border: '1px solid #343b4b', borderRadius: 999, padding: '10px 16px', cursor: 'pointer' }}>Back to editor</button>}
        </div>
    );
}

/** "Name your design" — shown whenever the studio is opened without a design. */
function NewDesignDialog({ initialPrompt = '', initialFormat = 'thumbnail', rokaRunId = '', rokaStepId = '', rokaProjectId = '', rokaSource = '', routeState = null, onCancel = null, modal = false }) {
    const navigate = useNavigate();
    const [name, setName] = useState(() => initialPrompt ? 'ROKA design' : '');
    const [format, setFormat] = useState(initialFormat);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const submit = async (e) => {
        e.preventDefault();
        const clean = name.trim();
        if (!clean) { setError('Give your design a name.'); return; }
        setBusy(true); setError('');
        const created = await createDesignProject(clean, { selectedFormat: format });
        if (created.error) { setBusy(false); setError(created.error); return; }
        if (rokaRunId && rokaStepId) {
            try {
                const store = (await import('../store/useProjectOutcomeRunStore.js')).default;
                const loaded = await store.getState().loadById(rokaRunId);
                if (loaded.ok) await store.getState().update({ platformContext: { ...(loaded.run.platformContext || {}), designProjectId: created.id } });
            } catch (saveError) {
                console.warn('[Design Studio] ROKA design project link could not be saved:', saveError.message);
            }
        }
        const params = new URLSearchParams({ projectId: created.id });
        if (initialPrompt) params.set('rokaPrompt', initialPrompt.slice(0, 1800));
        if (rokaSource) params.set('rokaSource', rokaSource);
        if (rokaRunId) params.set('rokaRunId', rokaRunId);
        if (rokaStepId) params.set('rokaStepId', rokaStepId);
        if (rokaProjectId) params.set('rokaProjectId', rokaProjectId);
        navigate(`/design?${params.toString()}`, { replace: true, state: routeState });
    };
    return (
        <div style={{ position: modal ? 'fixed' : 'relative', inset: modal ? 0 : undefined, zIndex: modal ? 300 : undefined, minHeight: modal ? '100vh' : '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: modal ? 'rgba(5,7,11,.78)' : 'var(--bg)', color: 'var(--fg)', fontFamily: 'var(--f-sans)', backdropFilter: modal ? 'blur(10px)' : undefined }}>
            <form onSubmit={submit} aria-labelledby="new-design-title" style={{ width: '100%', maxWidth: 440, padding: '28px 24px', borderRadius: 18, background: 'var(--ds-surface-marketing)', border: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 14 }}>
                <h1 id="new-design-title" style={{ fontFamily: 'var(--f-display)', fontSize: 24, margin: 0 }}>New design</h1>
                {initialPrompt && <p style={{ display: 'flex', alignItems: 'flex-start', gap: 9, margin: 0, color: 'var(--fg-2)', fontSize: 13, lineHeight: 1.5 }}><RokaMark state="reading" size={18} /><span>ROKA has your brief and will start as soon as this project is created.</span></p>}
                <label htmlFor="new-design-name" style={{ fontSize: 13, color: 'var(--fg-2)' }}>Project name</label>
                <input id="new-design-name" autoFocus value={name} maxLength={120} onChange={e => setName(e.target.value)} placeholder="e.g. Launch thumbnail"
                    style={{ height: 44, padding: '0 12px', borderRadius: 10, border: '1px solid var(--line-strong)', background: 'var(--bg-2)', color: 'var(--fg)', fontSize: 15 }} />
                <label htmlFor="new-design-format" style={{ fontSize: 13, color: 'var(--fg-2)' }}>Format</label>
                <select id="new-design-format" value={format} onChange={e => setFormat(e.target.value)}
                    style={{ height: 44, padding: '0 10px', borderRadius: 10, border: '1px solid var(--line-strong)', background: 'var(--bg-2)', color: 'var(--fg)', fontSize: 14 }}>
                    {FORMAT_PRESETS.map(f => <option key={f.id} value={f.id}>{f.label} · {f.res}</option>)}
                </select>
                {error && <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--coral, #F87171)' }}>{error}</p>}
                <div style={{ display: 'flex', gap: 10, marginTop: 6 }}>
                    <button type="submit" disabled={busy} className="vl-action-primary" style={{ flex: 1, minHeight: 52, fontSize: 15 }}>
                        {busy ? 'Creating…' : 'Create design'}
                    </button>
                    <button type="button" onClick={() => onCancel ? onCancel() : navigate('/dashboard')} className="vl-action-secondary" style={{ minHeight: 52, fontSize: 15 }}>
                        {onCancel ? 'Back to chat' : 'Cancel'}
                    </button>
                </div>
            </form>
        </div>
    );
}

function DesignStudioEditor({ projectId, projectName, sourceProjectId = '', initialDesign = null, initialRevision = null, pendingLocal = false, onClose = null }) {
    // R194: the design as loaded, handed over in memory. It used to be read
    // back from localStorage, so a copy the full storage refused to write
    // opened as an empty design (and was then saved over the account copy).
    const opened = initialDesign && typeof initialDesign === 'object' ? initialDesign : {};
    const handleDesignResult = async ({ message, preview }) => {
        let previewUrl = null;
        try {
            if (preview) {
                const blob = await blobFromUrl(preview);
                const body = new FormData();
                body.append('image', blob, `design-preview-${Date.now()}.png`);
                const response = await authFetch('/api/assets/image', { method: 'POST', body });
                const uploaded = await response.json().catch(() => null);
                if (response.ok && uploaded?.mediaUrl) previewUrl = uploaded.mediaUrl;
            }
        } catch (error) {
            console.warn('[Design Studio] chat preview upload failed:', error.message);
        }
        useAIStore.getState().addLog({
            id: `design-result-${Date.now()}`,
            type: previewUrl ? 'design_result' : 'assistant',
            message: previewUrl ? `${message} Preview is attached to this chat. The design is saved in Design Studio.` : `${message} The design is saved in Design Studio.`,
            timestamp: new Date().toLocaleTimeString(),
            data: previewUrl ? { designPreviewUrl: previewUrl, designProjectId: projectId } : undefined,
        });
    };
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const rokaPrompt = String(searchParams.get('rokaPrompt') || '').slice(0, 1800);
    const rokaRunId = String(searchParams.get('rokaRunId') || '');
    const rokaStepId = String(searchParams.get('rokaStepId') || '');
    // 'editor' when the request was handed over from the video editor's ROKA chat.
    const rokaSource = searchParams.get('rokaSource') === 'editor' ? 'editor' : '';
    const consumeRokaPrompt = () => {
        const next = new URLSearchParams(searchParams);
        next.delete('rokaPrompt');
        next.delete('rokaRunId');
        next.delete('rokaStepId');
        next.delete('rokaProjectId');
        next.delete('rokaSource');
        setSearchParams(next, { replace: true });
    };
    const { addOverlayClip, addAssets, brandKit: editorBrandKit } = useTimelineStore();

    useEffect(() => {
        ensureEditorFonts();
    }, []);

    // Format Dropdown & Variations Tray State
    const [formatDropdownOpen, setFormatDropdownOpen] = useState(false);
    const [showVariationsTray, setShowVariationsTray] = useState(false);

    // Work Mode: 'generate' | 'edit'
    const [editMode, setEditMode] = useState('edit');
    const [kitOn, setKitOn] = useState(true);

    // Format & Brief
    const [selectedFormat, setSelectedFormat] = useState(() => {
        try {
            const parsed = opened;
            if (parsed.selectedFormat) return parsed.selectedFormat;
        } catch { }
        return 'thumbnail';
    });
    const [customFormat] = useState(() => {
        try {
            const parsed = opened;
            const format = parsed?.customFormat;
            if (parsed?.selectedFormat === 'custom' && Number(format?.w) >= 256 && Number(format?.h) >= 256) return format;
        } catch { /* start with a standard canvas when no custom size is cached */ }
        return null;
    });
    const currentFormat = (selectedFormat === 'custom' && customFormat)
        || FORMAT_PRESETS.find(f => f.id === selectedFormat)
        || FORMAT_PRESETS[0];

    const [briefText, setBriefText] = useState(() => {
        try {
            const parsed = opened;
            if (parsed.briefText) return parsed.briefText;
        } catch { }
        return '';
    });
    const [videoFrame, setVideoFrame] = useState('Frame 0:11');

    // Creative Directions State
    const [directions, setDirections] = useState(DIRECTIONS);
    // Right panel: ROKA and Properties share it as two tabs. Opens on ROKA
    // (nothing is selected when a design opens); clicking a layer or an edit
    // ROKA makes never switches tabs on its own.
    const [rightTab, setRightTab] = useState('roka');
    const [rokaUnread, setRokaUnread] = useState(false);
    const rightTabRef = useRef(rightTab);
    rightTabRef.current = rightTab;
    const openRightTab = (tab) => {
        setRightTab(tab);
        if (tab === 'roka') setRokaUnread(false);
    };
    // A ROKA prompt handed to the page always shows the chat that runs it.
    useEffect(() => {
        if (rokaPrompt) openRightTab('roka');
    }, [rokaPrompt]);
    const handleRokaReply = () => {
        if (rightTabRef.current !== 'roka') setRokaUnread(true);
    };

    // Context Menu State (Figma-class canvas right-click menu)
    const [contextMenu, setContextMenu] = useState(null); // { x: number, y: number, layerId: string|null }

    // Asset & Media Drawer State
    const [assetDrawerOpen, setAssetDrawerOpen] = useState(false);
    const [assetDrawerTab, setAssetDrawerTab] = useState('upload'); // 'upload' | 'studio'

    // Visual Brand Kit Panel State
    const [brandKitModalOpen, setBrandKitModalOpen] = useState(false);
    const [brandKit, setBrandKit] = useState(() => {
        try {
            const parsed = opened;
            if (parsed.brandKit) return parsed.brandKit;
        } catch { }
        if (editorBrandKit) return editorBrandKit;
        return {
            name: 'VIBED Studio Kit',
            accent: '#00E5FF',
            accent2: '#C85A17',
            surface: '#1F140E',
            text: '#F4EDE2',
            display: 'Plus Jakarta Sans',
            body: 'Geist',
            mono: 'JetBrains Mono',
            logoUrl: '',
        };
    });

    // File Input Refs
    const exportCanvasRef = useRef(null);
    const canvasContainerRef = useRef(null);
    const cutoutInputRef = useRef(null);
    const assetInputRef = useRef(null);
    const brandKitInputRef = useRef(null);
    const logoInputRef = useRef(null);

    // Canvas Layers State
    // R170: a new design starts blank (a background only). The sample layers
    // that used to appear here ("22 G IN. THREE CIRCLES.") were a demo, and a
    // design saved with no layers came back as that demo.
    const [layers, setLayers] = useState(() => {
        const blank = [{ id: 'background', name: 'Background', type: 'bg', fill: '#0F172A', visible: true, locked: false }];
        try {
            const parsed = opened;
            if (Array.isArray(parsed?.layers) && parsed.layers.length > 0) return parsed.layers;
        } catch { /* unreadable cache: start blank */ }
        return blank;
    });

    const [selectedLayerId, setSelectedLayerId] = useState(null);
    const [selectedLayerIds, setSelectedLayerIds] = useState([]);

    // R190: carousel slides. `layers` is ALWAYS the active slide (every editing
    // tool keeps working on it unchanged); `pages` holds the other slides, and
    // the active slide's entry is refreshed from `layers` whenever it is read.
    const [pages, setPages] = useState(() => {
        try {
            const parsed = opened;
            return normalisePages(parsed?.pages, layers);
        } catch { return normalisePages(null, layers); }
    });
    const [activePageId, setActivePageId] = useState(() => {
        try {
            const parsed = opened;
            if (parsed?.activePageId && pages.some(p => p.id === parsed.activePageId)) return parsed.activePageId;
        } catch { /* fall through */ }
        return pages[0].id;
    });
    const [, setCarouselBusy] = useState(false);
    const [slideExport, setSlideExport] = useState(null); // 'zip' | 'pdf' | null
    const [layerClipboard, setLayerClipboard] = useState(null);
    const [showGuides, setShowGuides] = useState(false);
    const [zoom, setZoom] = useState(0.45);
    // R170: a design with nothing on it yet opens on the component library.
    const [leftRailTab, setLeftRailTab] = useState(() => (layers.every(l => l.type === 'bg') ? 'components' : 'layers'));
    const [customComponents, setCustomComponents] = useState(() => {
        try {
            const parsed = opened;
            if (Array.isArray(parsed.customComponents)) return parsed.customComponents;
            const fallback = localStorage.getItem('vp_custom_components');
            return fallback ? JSON.parse(fallback) : [];
        } catch {
            return [];
        }
    });
    const [studioMediaAssets, setStudioMediaAssets] = useState(() => {
        try {
            const parsed = opened;
            return Array.isArray(parsed?.mediaAssets) ? parsed.mediaAssets : [];
        } catch {
            return [];
        }
    });

    // R170: ONE save path. The design lives in the account (designProjects.js);
    // localStorage is only a cache the loader fills before this editor mounts.
    // The two copies of the old sync/autosave/online blocks wrote
    // `{ metadata: { design_studio } }` as a project's whole timeline_state,
    // which wiped the video project the studio had borrowed an id from.
    // The save queue (design-studio/designSaveQueue.js): one upload at a time,
    // the newest design always wins, nothing is sent when only the open slide
    // changed, failures retry, and the header says "Unsaved changes" the moment
    // something changes. The browser copy is written on every change (and on
    // leaving), so a reload mid-save keeps the work (see pickOpeningCopy).
    const [saveState, setSaveState] = useState(pendingLocal ? 'unsaved' : 'saved'); // 'saved' | 'unsaved' | 'saving' | 'error'
    const latestPayloadRef = useRef(null);
    const saveQueueRef = useRef(null);
    // The gallery preview: a small JPEG of the open slide, uploaded after a
    // save at most every 20 s (designs used to have no preview at all).
    const scheduleThumbnailRef = useRef(null);
    const captureRef = useRef(null);
    const lastThumbAtRef = useRef(0);
    const thumbTimerRef = useRef(null);
    scheduleThumbnailRef.current = () => {
        clearTimeout(thumbTimerRef.current);
        const wait = Math.max(0, 20000 - (Date.now() - lastThumbAtRef.current));
        thumbTimerRef.current = setTimeout(async () => {
            lastThumbAtRef.current = Date.now();
            try {
                const shot = await (captureRef.current || (() => null))({ maxWidth: 480, mime: 'image/jpeg', quality: 0.78 });
                if (!shot) return;
                const blob = dataUrlToBlob(shot);
                const body = new FormData();
                body.append('thumbnail', blob, 'thumbnail.jpg');
                const res = await authFetch(`/api/projects/${projectId}/thumbnail`, { method: 'POST', body });
                if (!res.ok) { console.warn('[DesignStudio] gallery preview upload failed:', res.status); return; }
                // R195: the preview write moves the row's revision; adopt it so the
                // next save is not read as a save from another tab.
                const out = await res.json().catch(() => null);
                const next = out?.updatedAt;
                if (next && (!revisionRef.current || Date.parse(next) >= Date.parse(revisionRef.current))) revisionRef.current = next;
            } catch (err) {
                console.warn('[DesignStudio] gallery preview skipped:', err?.message || err);
            }
        }, wait);
    };
    useEffect(() => () => clearTimeout(thumbTimerRef.current), []);
    // R194: the browser copy is a crash backup in IndexedDB, tagged with the
    // account revision it was made on (never localStorage, which filled up and
    // then refused every write while the header said "Saved").
    const revisionRef = useRef(initialRevision);
    const lastSavedDesignRef = useRef(opened);
    const lastVersionAtRef = useRef(0);
    const sessionHadContentRef = useRef(false);
    const [saveBlocked, setSaveBlocked] = useState(false);
    const writeLocalCopy = (payload) => {
        writeDraft(projectId, { design: payload, baseRevision: revisionRef.current, dirty: true })
            .then(ok => { if (!ok) console.warn('[DesignStudio] browser backup not written; the account save still runs'); });
    };
    const saveToAccount = async (p) => {
        const count = designContentCount(p);
        if (count > 0) sessionHadContentRef.current = true;
        // Never save an empty design over one that had content unless this
        // session actually held that content (the user deleted it). An editor
        // that opened empty over a full account copy is a load failure, and
        // saving it is exactly how the account copy was wiped.
        if (count === 0 && designContentCount(opened) > 0 && !sessionHadContentRef.current) {
            console.error('[DesignStudio] refusing to save an empty design over the account copy (the design did not open correctly)');
            setSaveBlocked(true);
            return false;
        }
        // Keep the account's copy as a version before overwriting it: on the
        // first save of the session, every 10 minutes, and before a save that
        // removes most of the design.
        const previous = lastSavedDesignRef.current;
        const previousCount = designContentCount(previous);
        const shrink = previousCount >= 4 && count < previousCount / 2;
        const due = !lastVersionAtRef.current || Date.now() - lastVersionAtRef.current > 10 * 60 * 1000;
        if (previous && previousCount > 0 && (due || shrink)) {
            await saveDesignVersion(projectId, previous, shrink ? 'before-shrink' : 'autosave');
            lastVersionAtRef.current = Date.now();
        }
        const result = await saveDesign(projectId, p, undefined, { expectedRevision: revisionRef.current });
        if (!result.ok) return false;
        revisionRef.current = result.revision || revisionRef.current;
        lastSavedDesignRef.current = p;
        if (result.conflict) lastVersionAtRef.current = Date.now();
        // The account now holds this: the backup is only needed for newer changes.
        if (latestPayloadRef.current && latestPayloadRef.current !== p && contentSignature(latestPayloadRef.current) !== contentSignature(p)) {
            writeLocalCopy(latestPayloadRef.current);
        } else {
            deleteDraft(projectId);
        }
        scheduleThumbnailRef.current?.();
        return true;
    };
    const saveToAccountRef = useRef(saveToAccount);
    saveToAccountRef.current = saveToAccount;
    useEffect(() => {
        const payload = { layers, pages: withActiveLayers(pages, activePageId, layers), activePageId, selectedFormat, customFormat, brandKit, briefText, customComponents, mediaAssets: studioMediaAssets };
        if (designContentCount(payload) > 0) sessionHadContentRef.current = true;
        if (!saveQueueRef.current) {
            // The design as opened is what the account holds, unless the browser
            // kept unsaved changes made on this same revision: then upload them now.
            const stamped = { ...payload, updatedAt: Number(opened?.updatedAt) || Date.now() };
            saveQueueRef.current = createSaveQueue({
                save: (p) => saveToAccountRef.current(p),
                onState: setSaveState,
                initialSignature: pendingLocal ? null : contentSignature(payload),
            });
            latestPayloadRef.current = stamped;
            saveQueueRef.current.update(stamped);
            if (pendingLocal) saveQueueRef.current.flush();
            return undefined;
        }
        const queue = saveQueueRef.current;
        const changed = queue.update({ ...payload, updatedAt: latestPayloadRef.current?.updatedAt });
        if (!changed) {
            // Same content as the account (only the open slide changed, or an
            // edit was undone): upload nothing, and settle the header on "Saved".
            latestPayloadRef.current = { ...(latestPayloadRef.current || payload), activePageId };
            queue.flush();
            return undefined;
        }
        const stamped = { ...payload, updatedAt: Date.now() };
        latestPayloadRef.current = stamped;
        queue.update(stamped);
        const timer = setTimeout(() => {
            writeLocalCopy(stamped);
            queue.flush();
        }, 1200);
        return () => clearTimeout(timer);
    }, [layers, pages, activePageId, selectedFormat, customFormat, brandKit, briefText, customComponents, studioMediaAssets, projectId]); // eslint-disable-line react-hooks/exhaustive-deps

    // Leaving with changes the account has not received: keep them in this
    // browser (the next open uploads them) and ask before closing.
    useEffect(() => {
        const keepLocal = () => {
            if (saveQueueRef.current?.isDirty() && latestPayloadRef.current) writeLocalCopy(latestPayloadRef.current);
        };
        const handleBeforeUnload = (event) => {
            keepLocal();
            if (!saveQueueRef.current?.isDirty()) return undefined;
            event.preventDefault();
            event.returnValue = '';
            return '';
        };
        const handleOnline = () => { if (saveQueueRef.current?.isDirty()) saveQueueRef.current.flush(); };
        window.addEventListener('beforeunload', handleBeforeUnload);
        window.addEventListener('pagehide', keepLocal);
        window.addEventListener('online', handleOnline);
        return () => {
            keepLocal();
            window.removeEventListener('beforeunload', handleBeforeUnload);
            window.removeEventListener('pagehide', keepLocal);
            window.removeEventListener('online', handleOnline);
            saveQueueRef.current?.dispose();
        };
    }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

    // R170: Variations are the CURRENT design restyled. `aiVariations` holds
    // the last AI set; until Regenerate is pressed (or after the tray closes)
    // the tray shows instant variations computed from the layers as they are.
    const [aiVariations, setAiVariations] = useState(null);
    const [variationRound, setVariationRound] = useState(0);
    const [variationsBusy, setVariationsBusy] = useState(false);
    const [variationsNote, setVariationsNote] = useState('');
    const trayVariations = aiVariations || buildLocalVariations(layers, { format: currentFormat, brandKit, round: variationRound });

    const toggleVariations = () => {
        setShowVariationsTray(open => {
            if (open) { setAiVariations(null); setVariationsNote(''); }
            return !open;
        });
    };

    const regenerateVariations = async () => {
        if (variationsBusy) return;
        setVariationsBusy(true);
        setVariationsNote('');
        const nextRound = variationRound + 1;
        try {
            const res = await authFetch('/api/ai/design-variations', {
                method: 'POST',
                body: JSON.stringify({ layers, format: { w: currentFormat.w, h: currentFormat.h }, brandKit, brief: briefText }),
            });
            const data = await res.json().catch(() => null);
            const ai = res.ok && data?.success ? applyVariationPatches(layers, data.variations) : [];
            if (ai.length) {
                // Fewer than four usable AI directions: fill the row with instant ones.
                const fill = buildLocalVariations(layers, { format: currentFormat, brandKit, round: nextRound }).slice(0, 4 - ai.length);
                setAiVariations([...ai, ...fill]);
                setVariationsNote(ai.length < 4 ? `${ai.length} AI direction${ai.length === 1 ? '' : 's'} plus instant ones.` : '');
            } else {
                setAiVariations(null);
                setVariationRound(nextRound);
                setVariationsNote(res.status === 402
                    ? (data?.message || 'No AI operations left this month. Showing new instant variations.')
                    : 'The AI could not propose directions right now. Showing new instant variations.');
            }
        } catch (err) {
            console.warn('[DesignStudio] variations request failed:', err.message);
            setAiVariations(null);
            setVariationRound(nextRound);
            setVariationsNote('The AI could not be reached. Showing new instant variations.');
        } finally {
            setVariationsBusy(false);
        }
    };

    const handleCreateMasterComponent = (layer) => {
        const selected = layers.filter(l => selectedLayerIds.includes(l.id));
        const targets = selected.length > 0 ? selected : (layer ? [layer] : []);
        if (targets.length === 0) {
            showToast('Select a layer or shape on canvas first');
            return;
        }

        const minX = Math.min(...targets.map(l => l.x || 0));
        const minY = Math.min(...targets.map(l => l.y || 0));
        const maxX = Math.max(...targets.map(l => (l.x || 0) + (l.w || 100)));
        const maxY = Math.max(...targets.map(l => (l.y || 0) + (l.h || 40)));

        const normalizedLayers = targets.map(l => ({
            ...l,
            x: (l.x || 0) - minX,
            y: (l.y || 0) - minY,
        }));

        const compName = targets.length === 1
            ? `${targets[0].name || 'Layer'} Component`
            : `${targets[0].name || 'Element'} Composite`;

        const newComp = {
            id: `custom_${Date.now()}`,
            name: compName,
            category: 'Custom',
            w: Math.round(maxX - minX) || 200,
            h: Math.round(maxY - minY) || 80,
            layers: normalizedLayers,
            createdAt: Date.now(),
        };

        setCustomComponents(prev => {
            const updated = [newComp, ...prev];
            try { localStorage.setItem('vp_custom_components', JSON.stringify(updated)); } catch { }
            return updated;
        });

        setLeftRailTab('components');
        showToast(`Master component "${compName}" saved to library`);
    };

    const handleDeleteCustomComponent = (id) => {
        setCustomComponents(prev => {
            const updated = prev.filter(c => c.id !== id);
            try { localStorage.setItem('vp_custom_components', JSON.stringify(updated)); } catch { }
            return updated;
        });
        showToast('Component removed from library');
    };

    const handleToggleBackgroundRemoval = async (layerId, intensityOverride = null, forceRefine = false) => {
        const targetId = layerId || selectedLayerId;
        const target = layers.find(l => l.id === targetId && (l.type === 'image' || l.src || l.url || l.sourceUrl || l.id === 'subject'))
            || layers.find(l => l.type === 'image' || l.src || l.url || l.sourceUrl || l.id === 'subject');

        if (!target) {
            showToast('No image or photo layer found to isolate');
            return false;
        }

        const imgSrc = target.src || target.url || target.sourceUrl;
        if (!imgSrc) {
            showToast('Target layer has no image source');
            return false;
        }

        if (target.backgroundRemoved && !forceRefine) {
            setLayers(prev => prev.map(l => {
                if (l.id === target.id) {
                    return {
                        ...l,
                        src: l.originalSrc || l.src || l.url,
                        url: l.originalSrc || l.url || l.src,
                        backgroundRemoved: false,
                    };
                }
                return l;
            }));
            showToast(`Restored original background for "${target.name || 'image'}"`);
            return true;
        }

        showToast('Removing background with semantic AI...');
        try {
            const intensity = Math.max(0, Math.min(100, Number(intensityOverride ?? target.backgroundRemovalIntensity ?? 55)));
            const source = target.backgroundRemoved ? (target.originalSrc || imgSrc) : imgSrc;
            const cut = await removeBackgroundWithMask(source, { intensity });
            const transparentDataUrl = cut?.dataUrl;
            if (!transparentDataUrl || transparentDataUrl === source) throw new Error('The image processor returned no cutout.');
            pushUndo();
            setLayers(prev => prev.map(l => {
                if (l.id === target.id) {
                    return {
                        ...l,
                        originalSrc: l.originalSrc || source,
                        src: transparentDataUrl,
                        url: transparentDataUrl,
                        sourceUrl: transparentDataUrl,
                        // R191: the mask is kept so the Erase / Restore brush can edit it.
                        cutoutMask: cut.maskDataUrl,
                        cutoutSize: { w: cut.width, h: cut.height },
                        backgroundRemoved: true,
                        backgroundRemovalIntensity: intensity,
                        opacity: 100,
                    };
                }
                return l;
            }));
            showToast(`Removed the background from "${target.name || 'image'}". Use Erase / restore to touch up the edges.`);
            return true;
        } catch (err) {
            showToast(`Background removal failed: ${err?.message || 'could not create a cutout'}`);
            return false;
        }
    };

    // R191: Erase / Restore brush on a cutout.
    const [cutoutRefiner, setCutoutRefiner] = useState(null); // { layerId, originalSrc, maskSrc, w, h }
    const handleOpenCutoutRefiner = async (layerId) => {
        const target = layers.find(l => l.id === (layerId || selectedLayerId));
        if (!target?.backgroundRemoved) { showToast('Remove the background first, then touch it up.'); return; }
        const original = target.originalSrc || target.src;
        let maskSrc = target.cutoutMask, w = target.cutoutSize?.w, h = target.cutoutSize?.h;
        if (!maskSrc) {
            // A cutout made before masks were saved: recreate its mask once.
            showToast('Preparing the cutout for editing…');
            try {
                const cut = await removeBackgroundWithMask(original, { intensity: target.backgroundRemovalIntensity ?? 55 });
                maskSrc = cut.maskDataUrl; w = cut.width; h = cut.height;
            } catch (err) {
                showToast(`The cutout could not be opened: ${err?.message || 'unknown error'}`);
                return;
            }
        }
        setCutoutRefiner({ layerId: target.id, originalSrc: original, maskSrc, w, h });
    };
    const handleApplyCutoutRefiner = ({ dataUrl, maskDataUrl, width, height }) => {
        const id = cutoutRefiner?.layerId;
        setCutoutRefiner(null);
        if (!id) return;
        pushUndo();
        setLayers(prev => prev.map(l => (l.id === id
            ? { ...l, src: dataUrl, url: dataUrl, sourceUrl: dataUrl, cutoutMask: maskDataUrl, cutoutSize: { w: width, h: height }, backgroundRemoved: true }
            : l)));
        showToast('Cutout updated.');
    };

    const handleExecuteBoolean = (op) => {
        const selLayers = layers.filter(l => selectedLayerIds.includes(l.id));
        if (selLayers.length < 2) return;
        const paths = selLayers.map(l => l.pathD || generateRoundedRectPath(l.x, l.y, l.w || 100, l.h || 100, l.cornerRadius || 0));
        const { pathD, fillRule } = executeBooleanOperation(op, paths);
        const compoundId = `compound_${Date.now()}`;
        const compound = {
            id: compoundId,
            name: `Compound (${op})`,
            type: 'vector',
            pathD,
            fillRule,
            x: Math.min(...selLayers.map(l => l.x)),
            y: Math.min(...selLayers.map(l => l.y)),
            w: Math.max(...selLayers.map(l => l.x + (l.w || 100))) - Math.min(...selLayers.map(l => l.x)),
            h: Math.max(...selLayers.map(l => l.y + (l.h || 100))) - Math.min(...selLayers.map(l => l.y)),
            fill: selLayers[0].fill || '#00E5FF',
            stroke: 'transparent',
            strokeWidth: 0,
            opacity: 100,
            visible: true,
            locked: false,
        };
        pushUndo();
        setLayers(prev => [...prev.filter(l => !selectedLayerIds.includes(l.id)), compound]);
        setSelectedLayerIds([compoundId]);
        setSelectedLayerId(compoundId);
    };

    const handleGroupSelected = () => {
        if (selectedLayerIds.length < 2) return;
        const groupId = `group_${Date.now()}`;
        pushUndo();
        setLayers(prev => prev.map(layer => selectedLayerIds.includes(layer.id) ? { ...layer, groupId } : layer));
    };

    const handleUngroupSelected = () => {
        const groupIds = new Set(layers.filter(layer => selectedLayerIds.includes(layer.id) && layer.groupId).map(layer => layer.groupId));
        if (!groupIds.size) return;
        pushUndo();
        setLayers(prev => prev.map(layer => groupIds.has(layer.groupId) ? (({ groupId, ...rest }) => rest)(layer) : layer));
    };

    const canUngroupSelected = layers.some(layer => selectedLayerIds.includes(layer.id) && layer.groupId);

    const handleAlignLayers = (type) => {
        const ids = selectedLayerIds.length > 0 ? selectedLayerIds : (selectedLayerId ? [selectedLayerId] : []);
        if (ids.length === 0) return;
        pushUndo();
        setLayers(prev => {
            const sel = prev.filter(l => ids.includes(l.id));
            if (sel.length === 0) return prev;
            let targetX = 0;
            let targetY = 0;
            if (type === 'centerH') type = 'center_h';
            if (type === 'centerV') type = 'center_v';
            if (type === 'left') targetX = Math.min(...sel.map(l => l.x));
            else if (type === 'right') targetX = Math.max(...sel.map(l => l.x + (l.w || 100)));
            else if (type === 'center_h' || type === 'center') targetX = Math.round((currentFormat.w - (sel[0].w || 100)) / 2);
            else if (type === 'top') targetY = Math.min(...sel.map(l => l.y));
            else if (type === 'bottom') targetY = Math.max(...sel.map(l => l.y + (l.h || 100)));
            else if (type === 'center_v' || type === 'middle') targetY = Math.round((currentFormat.h - (sel[0].h || 40)) / 2);

            return prev.map(l => {
                if (!ids.includes(l.id)) return l;
                if (type === 'left') return { ...l, x: targetX };
                if (type === 'right') return { ...l, x: targetX - (l.w || 100) };
                if (type === 'center_h' || type === 'center') return { ...l, x: targetX };
                if (type === 'top') return { ...l, y: targetY };
                if (type === 'bottom') return { ...l, y: targetY - (l.h || 40) };
                if (type === 'center_v' || type === 'middle') return { ...l, y: targetY };
                return l;
            });
        });
    };

    const handleDistributeLayers = (axis = 'horizontal') => {
        const sel = layers.filter(l => selectedLayerIds.includes(l.id));
        if (sel.length < 2) return;
        const updated = distributeSmartSelection(sel, axis);
        const map = {};
        updated.forEach(u => { map[u.id] = { x: u.x, y: u.y }; });
        pushUndo();
        setLayers(prev => prev.map(l => map[l.id] ? { ...l, ...map[l.id] } : l));
    };

    const handleInsertComponent = (cmp) => {
        const instanceId = `${cmp.id}_${Date.now()}`;
        const newLayers = (cmp.layers || []).map(child => ({
            ...child,
            id: `${instanceId}_${child.id}`,
            x: child.x + 80,
            y: child.y + 80,
        }));
        if (!newLayers.length) return;
        pushUndo();
        setLayers(prev => [...prev, ...newLayers]);
        setSelectedLayerIds(newLayers.map(l => l.id));
        setSelectedLayerId(newLayers[0]?.id || null);
    };

    const handleApplyTheme = (tm) => {
        pushUndo();
        setLayers(prev => prev.map(l => {
            if (l.id === 'background' || l.type === 'frame') return { ...l, fill: tm.colors.surface };
            if (l.type === 'text') return { ...l, fill: tm.colors.text };
            if (l.type === 'badge' || l.id === 'duration') return { ...l, fill: tm.colors.brand };
            return l;
        }));
    };

    const handleApplyTypographyStyle = (style) => {
        pushUndo();
        setLayers(prev => prev.map(l => {
            if (selectedLayerIds.includes(l.id) && (l.type === 'text' || l.type === 'badge')) {
                return {
                    ...l,
                    fontFamily: style.fontFamily,
                    fontSize: style.fontSize,
                    fontWeight: style.fontWeight,
                    lineHeight: style.lineHeight,
                    letterSpacing: style.letterSpacing,
                };
            }
            return l;
        }));
    };

    const handleUpdateLayer = (layerId, updates) => {
        const current = layers.find(layer => layer.id === layerId);
        if (!current || !Object.entries(updates).some(([key, value]) => current[key] !== value)) return;
        pushUndo();
        // Text wraps to its box width; grow the box so every line stays inside it.
        let patch = updates;
        // A text named by its words follows them when they change.
        if (current.type === 'text' && typeof updates.text === 'string' && !('name' in updates) && isGenericTextName(current, current.text)) {
            patch = { ...patch, name: nameFromText(updates.text) };
        }
        if (current.type === 'text' && TEXT_FLOW_KEYS.some(key => key in updates) && !('h' in updates)) {
            const needed = textLayerHeight({ ...current, ...updates });
            if (needed > (Number(current.h) || 0)) patch = { ...patch, h: needed };
        }
        setLayers(prev => prev.map(l => l.id === layerId ? { ...l, ...patch } : l));
    };

    const handleAddLayer = (newLayer) => {
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerIds([newLayer.id]);
        setSelectedLayerId(newLayer.id);
    };
    const selectedLayer = layers.find(l => l.id === selectedLayerId) || layers[0] || {};

    // Interactive Drag & Resize State
    const [dragState, setDragState] = useState(null);
    const [resizeState, setResizeState] = useState(null);
    const [editingTextId, setEditingTextId] = useState(null);

    // Canvas settings
    const [activeTool, setActiveTool] = useState('select');
    const [snapEnabled, setSnapEnabled] = useState(true);
    const [safeAreasEnabled, setSafeAreasEnabled] = useState(true);
    const [zoomLevel, setZoomLevel] = useState(100);

    // AI Director Prompt
    const [aiPrompt, setAiPrompt] = useState('Make the hand larger, push type left');
    const [aiStatusMessage, setAiStatusMessage] = useState('');
    const [toastMessage, setToastMessage] = useState('');

    // Undo / Redo History Stacks
    const [undoStack, setUndoStack] = useState([]);
    const [redoStack, setRedoStack] = useState([]);

    // A toast can carry one action (Undo after deleting slides). It stays up
    // longer then, so there is time to press it.
    const [toastAction, setToastAction] = useState(null);
    const toastTimerRef = useRef(null);
    const showToast = (msg, { action = null } = {}) => {
        clearTimeout(toastTimerRef.current);
        setToastMessage(msg);
        setToastAction(action);
        toastTimerRef.current = setTimeout(() => { setToastMessage(''); setToastAction(null); }, action ? 8000 : 3500);
    };

    // Close context menu & modals on escape or click outside
    useEffect(() => {
        const handleCloseMenu = () => {
            if (contextMenu) setContextMenu(null);
        };
        const handleKeyDown = (e) => {
            if (e.key === 'Escape') {
                setContextMenu(null);
                setAssetDrawerOpen(false);
                setBrandKitModalOpen(false);
            }
        };
        window.addEventListener('click', handleCloseMenu);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('click', handleCloseMenu);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, [contextMenu]);

    const pushUndo = () => {
        setUndoStack(prev => [...prev.slice(-25), layers]);
        setRedoStack([]);
    };

    // R195: an undo entry is either this slide's layers (an array) or a
    // slide-level snapshot { slides, activeId } (deleting slides, a carousel,
    // a ROKA edit on every slide), so the Undo button covers those too: it was
    // only in the toast, and the button stayed grey.
    const currentSlidesEntry = () => ({ slides: livePages(), activeId: activePageId });
    const restoreSlides = (entry) => {
        const target = entry.slides.find(p => p.id === entry.activeId) || entry.slides[0];
        setPages(entry.slides);
        setLayers(target.layers);
        setActivePageId(target.id);
        setSelectedLayerId(null);
        setSelectedLayerIds([]);
        setSelectedPageIds([]);
    };
    const handleUndo = () => {
        if (undoStack.length === 0) return;
        const prev = undoStack[undoStack.length - 1];
        setUndoStack(u => u.slice(0, -1));
        if (prev && prev.slides) { setRedoStack(r => [...r, currentSlidesEntry()]); restoreSlides(prev); return; }
        setRedoStack(r => [...r, layers]);
        setLayers(prev);
    };

    const handleRedo = () => {
        if (redoStack.length === 0) return;
        const next = redoStack[redoStack.length - 1];
        setRedoStack(r => r.slice(0, -1));
        if (next && next.slides) { setUndoStack(u => [...u, currentSlidesEntry()]); restoreSlides(next); return; }
        setUndoStack(u => [...u, layers]);
        setLayers(next);
    };

    // Update active layer property
    const updateActiveLayer = (prop, value) => {
        pushUndo();
        setLayers(prev => prev.map(l => l.id === selectedLayerId ? { ...l, [prop]: value } : l));
    };

    // Direction swap handler (supports both static directions and AI-synthesized directions)
    const applyDirection = async (dir) => {
        pushUndo();
        const d = typeof dir === 'string'
            ? (directions.find(item => item.id === dir) || DIRECTIONS.find(item => item.id === dir) || DIRECTIONS[0])
            : dir;

        if (d.layers && Array.isArray(d.layers)) {
            setLayers(d.layers);
            showToast(`Loaded ${d.title || d.name || 'Direction'}`);
            if (d.source === 'ai') {
                setVariationsNote('Reviewing the selected AI direction…');
                try {
                    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                    const preview = await captureDesignPreview();
                    if (!preview) {
                        setVariationsNote('Direction applied. Visual review could not capture the artboard.');
                        return;
                    }
                    const response = await authFetch('/api/ai/design-review', {
                        method: 'POST',
                        body: JSON.stringify({
                            preview,
                            brief: briefText,
                            format: currentFormat,
                            designType: currentFormat?.id,
                            layers: d.layers,
                        }),
                    });
                    const review = await response.json().catch(() => null);
                    if (response.ok && review?.success) {
                        const firstFix = review.findings?.[0]?.fix;
                        setVariationsNote(`Visual check ${review.score}/100.${firstFix ? ` ${firstFix}` : ' No material visual issues found.'}`);
                    } else {
                        setVariationsNote('Direction applied. The visual critic was unavailable.');
                    }
                } catch (error) {
                    console.warn('[DesignStudio] selected AI variation review failed:', error.message);
                    setVariationsNote('Direction applied. The visual critic was unavailable.');
                }
            }
            return;
        }

        setLayers(prev => prev.map(l => {
            if (l.id === 'headline') {
                return {
                    ...l,
                    text: d.headline || l.text,
                    fill: d.textColor || d.textFill || l.fill,
                    fontFamily: d.fontFamily || l.fontFamily,
                };
            }
            if (l.id === 'duration') {
                return {
                    ...l,
                    fill: d.badgeColor || d.badgeFill || l.fill,
                    text: d.badgeText || l.text,
                };
            }
            if (l.id === 'background') {
                return {
                    ...l,
                    fill: d.canvasBg || d.bg || l.fill,
                };
            }
            return l;
        }));
        showToast(`Applied direction: ${d.title || d.name}`);
    };

    // Right-Click Context Menu Trigger
    const handleContextMenu = (e, layerId = null) => {
        e.preventDefault();
        e.stopPropagation();
        if (layerId) {
            setSelectedLayerId(layerId);
        }
        setContextMenu({
            x: Math.min(window.innerWidth - 240, e.clientX),
            y: Math.min(window.innerHeight - 380, e.clientY),
            layerId,
        });
    };

    // Direct Canvas Drag & Drop Image Handler
    const handleCanvasDrop = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            const file = e.dataTransfer.files[0];
            if (file.type.startsWith('image/')) {
                const reader = new FileReader();
                reader.onload = (uploadEvent) => {
                    const dataUrl = uploadEvent.target.result;
                    const mediaAsset = {
                        id: `studio_media_${Date.now()}`,
                        name: file.name.replace(/\.[^.]+$/, ''),
                        type: 'image',
                        url: dataUrl,
                        thumbnailUrl: dataUrl,
                        mimeType: file.type,
                        origin: 'design-studio',
                    };
                    setStudioMediaAssets(prev => [mediaAsset, ...prev]);
                    const rect = canvasContainerRef.current?.getBoundingClientRect();
                    const dropX = rect ? Math.round(((e.clientX - rect.left) / rect.width) * currentFormat.w) : 400;
                    const dropY = rect ? Math.round(((e.clientY - rect.top) / rect.height) * currentFormat.h) : 250;

                    const newLayer = {
                        id: `img_${Date.now()}`,
                        name: file.name.replace(/\.[^.]+$/, ''),
                        type: 'image',
                        src: dataUrl,
                        x: Math.max(0, dropX - 160),
                        y: Math.max(0, dropY - 160),
                        w: 320,
                        h: 320,
                        opacity: 100,
                        rotation: 0,
                        visible: true,
                        locked: false,
                    };
                    pushUndo();
                    setLayers(prev => [...prev, newLayer]);
                    setSelectedLayerId(newLayer.id);
                    showToast(`Imported ${newLayer.name} to canvas`);
                };
                reader.readAsDataURL(file);
            }
        }
    };

    // Add Asset to Canvas (from local upload or timeline media bin)
    const handleAddAssetToCanvas = (assetOrUrl, name = 'Asset') => {
        const url = typeof assetOrUrl === 'string' ? assetOrUrl : (assetOrUrl.url || assetOrUrl.thumbnailUrl || assetOrUrl.path);
        const id = `asset_${Date.now()}`;
        const newLayer = {
            id,
            name: (typeof assetOrUrl === 'object' && assetOrUrl.name) ? assetOrUrl.name : name,
            type: 'image',
            src: url,
            // A picture from Media fills the slide (cover crop, centred) and sits
            // just above the background, so the slide's text stays on top. It
            // used to arrive as a 360 px square with a drop shadow.
            x: 0,
            y: 0,
            w: currentFormat.w,
            h: currentFormat.h,
            imageFit: 'cover',
            imageAlign: 'xMidYMid',
            opacity: 100,
            rotation: 0,
            visible: true,
            locked: false,
        };
        pushUndo();
        setLayers(prev => {
            const bgIndex = prev.findIndex(l => l.type === 'bg' || l.id === 'background');
            const next = [...prev];
            next.splice(bgIndex >= 0 ? bgIndex + 1 : 0, 0, newLayer);
            return next;
        });
        setSelectedLayerId(id);
        setSelectedLayerIds([id]);
        setAssetDrawerOpen(false);
        showToast(`Added ${newLayer.name} to canvas`);
    };

    const handleUploadStudioMedia = (file) => {
        if (!file || !file.type.startsWith('image/')) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            const dataUrl = event.target?.result;
            if (typeof dataUrl !== 'string') return;
            const mediaAsset = {
                id: `studio_media_${Date.now()}`,
                name: file.name.replace(/\.[^.]+$/, ''),
                type: 'image',
                url: dataUrl,
                thumbnailUrl: dataUrl,
                mimeType: file.type,
                origin: 'design-studio',
            };
            setStudioMediaAssets(prev => [mediaAsset, ...prev]);
            handleAddAssetToCanvas(mediaAsset, mediaAsset.name);
        };
        reader.onerror = () => showToast(`Could not read ${file.name}`);
        reader.readAsDataURL(file);
    };

    const handleDeleteStudioMediaAsset = (assetId) => {
        setStudioMediaAssets(prev => prev.filter(asset => asset.id !== assetId));
    };

    // Toggle Brand Kit Styling on/off
    const toggleBrandKit = () => {
        const nextState = !kitOn;
        setKitOn(nextState);
        if (nextState) {
            pushUndo();
            setLayers(prev => prev.map(l => {
                if (l.id === 'background') {
                    return { ...l, fill: brandKit.surface };
                }
                if (l.id === 'headline' || l.type === 'text') {
                    return { ...l, fill: brandKit.text, fontFamily: brandKit.display };
                }
                if (l.id === 'duration' || l.type === 'badge') {
                    return { ...l, fill: brandKit.accent2, textFill: '#FFFFFF' };
                }
                if (l.type === 'line' || l.type === 'star') {
                    return { ...l, fill: brandKit.accent };
                }
                return l;
            }));
            showToast('Applied brand kit colors & typography to canvas.');
        } else {
            showToast('Brand kit styling toggled off.');
        }
    };

    // Apply Brand Kit explicitly from modal
    const handleApplyBrandKit = () => {
        setKitOn(true);
        pushUndo();
        setLayers(prev => prev.map(l => {
            if (l.id === 'background') {
                return { ...l, fill: brandKit.surface };
            }
            if (l.id === 'headline' || l.type === 'text') {
                return { ...l, fill: brandKit.text, fontFamily: brandKit.display };
            }
            if (l.id === 'duration' || l.type === 'badge') {
                return { ...l, fill: brandKit.accent2, textFill: '#FFFFFF' };
            }
            if (l.type === 'line' || l.type === 'star') {
                return { ...l, fill: brandKit.accent };
            }
            return l;
        }));
        showToast('Brand kit applied to active composition.');
        setBrandKitModalOpen(false);
    };

    // Brand Kit JSON Export
    const handleExportBrandKit = () => {
        const blob = new Blob([JSON.stringify(brandKit, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${(brandKit.name || 'brand-kit').toLowerCase().replace(/\s+/g, '-')}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast('Brand kit exported.');
    };

    // Brand Kit JSON Import
    const handleImportBrandKit = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (evt) => {
            try {
                const parsed = JSON.parse(evt.target.result);
                setBrandKit(prev => ({
                    ...prev,
                    ...parsed,
                }));
                showToast(`Imported brand kit: ${parsed.name || file.name}`);
            } catch (err) {
                showToast('Invalid brand kit JSON file');
            }
        };
        reader.readAsText(file);
    };

    // Add elements to canvas
    const handleAddText = () => {
        pushUndo();
        const newLayer = {
            id: `text-${Date.now()}`,
            name: `Text ${layers.length + 1}`,
            type: 'text',
            text: 'NEW HEADLINE',
            x: Math.round(currentFormat.w * 0.1),
            y: Math.round(currentFormat.h * 0.4),
            w: 480,
            h: 120,
            fontSize: 64,
            fontFamily: 'Plus Jakarta Sans',
            fill: '#FFFFFF',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Text layer added to canvas');
    };

    const handleAddRect = () => {
        pushUndo();
        const newLayer = {
            id: `rect-${Date.now()}`,
            name: `Rectangle ${layers.length + 1}`,
            type: 'rect',
            x: Math.round(currentFormat.w * 0.2),
            y: Math.round(currentFormat.h * 0.25),
            w: 340,
            h: 220,
            fill: '#0B7C91',
            radius: 12,
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Rectangle shape added');
    };

    const handleAddCircle = () => {
        pushUndo();
        const newLayer = {
            id: `circle-${Date.now()}`,
            name: `Circle ${layers.length + 1}`,
            type: 'circle',
            x: Math.round(currentFormat.w * 0.3),
            y: Math.round(currentFormat.h * 0.25),
            w: 240,
            h: 240,
            fill: '#C85A17',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Circle shape added');
    };

    const handleAddBadge = () => {
        pushUndo();
        const newLayer = {
            id: `badge-${Date.now()}`,
            name: `Badge ${layers.length + 1}`,
            type: 'badge',
            text: 'NEW SCENE',
            x: Math.round(currentFormat.w * 0.08),
            y: Math.round(currentFormat.h * 0.08),
            w: 120,
            h: 36,
            fill: '#0B7C91',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Badge pill added');
    };

    const handleAddLine = () => {
        pushUndo();
        const newLayer = {
            id: `line-${Date.now()}`,
            name: `Line ${layers.length + 1}`,
            type: 'line',
            x: Math.round(currentFormat.w * 0.15),
            y: Math.round(currentFormat.h * 0.5),
            w: 280,
            h: 4,
            fill: '#00E5FF',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Line added to canvas');
    };

    const handleAddStar = () => {
        pushUndo();
        const newLayer = {
            id: `star-${Date.now()}`,
            name: `Star ${layers.length + 1}`,
            type: 'star',
            x: Math.round(currentFormat.w * 0.25),
            y: Math.round(currentFormat.h * 0.35),
            w: 140,
            h: 140,
            fill: '#F4EDE2',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [...prev, newLayer]);
        setSelectedLayerId(newLayer.id);
        showToast('Star polygon added');
    };

    const handleImageUpload = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            const dataUrl = event.target?.result;
            if (!dataUrl) return;
            pushUndo();
            if (selectedLayerId && selectedLayer.type === 'image') {
                setLayers(prev => prev.map(l => l.id === selectedLayerId ? { ...l, src: dataUrl } : l));
                showToast('Cutout image replaced');
            } else {
                const newLayer = {
                    id: `image-${Date.now()}`,
                    name: file.name.replace(/\.[^/.]+$/, ''),
                    type: 'image',
                    src: dataUrl,
                    x: Math.round(currentFormat.w * 0.4),
                    y: Math.round(currentFormat.h * 0.2),
                    w: 360,
                    h: 480,
                    visible: true,
                    locked: false,
                };
                setLayers(prev => [...prev, newLayer]);
                setSelectedLayerId(newLayer.id);
                showToast('Custom cutout uploaded');
            }
        };
        reader.readAsDataURL(file);
    };

    // Alignment operations
    const handleAlign = (alignment) => {
        if (!selectedLayerId || selectedLayerId === 'background') return;
        pushUndo();
        const lw = selectedLayer.w || 200;
        const lh = selectedLayer.h || 100;
        setLayers(prev => prev.map(l => {
            if (l.id !== selectedLayerId) return l;
            if (alignment === 'left') return { ...l, x: 48 };
            if (alignment === 'center') return { ...l, x: Math.max(0, Math.round((currentFormat.w - lw) / 2)) };
            if (alignment === 'right') return { ...l, x: Math.max(0, currentFormat.w - lw - 48) };
            if (alignment === 'top') return { ...l, y: 48 };
            if (alignment === 'middle') return { ...l, y: Math.max(0, Math.round((currentFormat.h - lh) / 2)) };
            if (alignment === 'bottom') return { ...l, y: Math.max(0, currentFormat.h - lh - 48) };
            return l;
        }));
        showToast(`Aligned layer: ${alignment}`);
    };

    // Layer Hierarchy operations
    const handleBringToFront = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background') return;
        if (layers.find(layer => layer.id === targetId)?.type === 'bg') return;
        pushUndo();
        setLayers(prev => {
            const idx = prev.findIndex(l => l.id === targetId);
            if (idx === -1) return prev;
            const copy = [...prev];
            const [item] = copy.splice(idx, 1);
            copy.push(item);
            return copy;
        });
        showToast('Brought to front');
    };

    const handleBringForward = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background') return;
        const currentIndex = layers.findIndex(layer => layer.id === targetId);
        if (currentIndex < 0 || layers[currentIndex].type === 'bg' || currentIndex >= layers.length - 1) return;
        pushUndo();
        setLayers(prev => {
            const idx = prev.findIndex(l => l.id === targetId);
            if (idx === -1 || prev[idx].type === 'bg' || idx >= prev.length - 1) return prev;
            const copy = [...prev];
            const [item] = copy.splice(idx, 1);
            copy.splice(idx + 1, 0, item);
            return copy;
        });
        showToast('Brought forward');
    };

    const handleSendBackward = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background') return;
        const currentIndex = layers.findIndex(layer => layer.id === targetId);
        const currentBackgroundIndex = layers.findIndex(l => l.id === 'background' || l.type === 'bg');
        if (currentIndex < 0 || layers[currentIndex].type === 'bg' || currentIndex <= Math.max(0, currentBackgroundIndex)) return;
        pushUndo();
        setLayers(prev => {
            const idx = prev.findIndex(l => l.id === targetId);
            const backgroundIndex = prev.findIndex(l => l.id === 'background' || l.type === 'bg');
            if (idx < 0 || prev[idx].type === 'bg' || idx <= Math.max(0, backgroundIndex)) return prev;
            const copy = [...prev];
            const [item] = copy.splice(idx, 1);
            copy.splice(idx - 1, 0, item);
            return copy;
        });
        showToast('Sent backward');
    };

    const handleSendToBack = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background') return;
        if (layers.find(layer => layer.id === targetId)?.type === 'bg') return;
        pushUndo();
        setLayers(prev => {
            const idx = prev.findIndex(l => l.id === targetId);
            if (idx === -1 || prev[idx].type === 'bg') return prev;
            const copy = [...prev];
            const [item] = copy.splice(idx, 1);
            // Place right above background
            const bgIdx = copy.findIndex(l => l.id === 'background' || l.type === 'bg');
            if (bgIdx !== -1) {
                copy.splice(bgIdx + 1, 0, item);
            } else {
                copy.push(item);
            }
            return copy;
        });
        showToast('Sent to back');
    };

    const handleReorderLayers = (fromId, toId) => {
        const fromIndex = layers.findIndex(layer => layer.id === fromId);
        const toIndex = layers.findIndex(layer => layer.id === toId);
        if (fromIndex < 0 || toIndex < 0 || fromId === 'background' || layers[toIndex].id === 'background' || layers[fromIndex].type === 'bg' || layers[toIndex].type === 'bg') return;
        pushUndo();
        setLayers(prev => {
            const topFirst = [...prev].reverse();
            const source = topFirst.findIndex(layer => layer.id === fromId);
            const target = topFirst.findIndex(layer => layer.id === toId);
            if (source < 0 || target < 0) return prev;
            const reordered = [...topFirst];
            const [item] = reordered.splice(source, 1);
            reordered.splice(target, 0, item);
            return reordered.reverse();
        });
    };

    const handleDuplicateLayer = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background' || layers.find(layer => layer.id === targetId)?.type === 'bg') return;
        const idx = layers.findIndex(l => l.id === targetId);
        if (idx === -1) return;
        pushUndo();
        const target = layers[idx];
        let nextId = `${target.id}-copy-${Date.now()}`;
        let suffix = 2;
        while (layers.some(layer => layer.id === nextId)) nextId = `${target.id}-copy-${Date.now()}-${suffix++}`;
        const newLayer = {
            ...target,
            id: nextId,
            name: `${target.name} (Copy)`,
            x: (target.x || 0) + 24,
            y: (target.y || 0) + 24,
        };
        const copy = [...layers];
        // Layers are stored back-to-front, so appending puts the copy on top.
        copy.push(newLayer);
        setLayers(copy);
        setSelectedLayerIds([newLayer.id]);
        setSelectedLayerId(newLayer.id);
        showToast(`Duplicated ${target.name}`);
    };

    const handleCopyLayer = (targetId = selectedLayerId) => {
        if (!targetId || targetId === 'background') return;
        const target = layers.find(layer => layer.id === targetId);
        if (!target || target.type === 'bg') return;
        setLayerClipboard({ ...target });
        showToast(`Copied ${target.name}`);
    };

    const handlePasteLayer = () => {
        if (!layerClipboard) return;
        pushUndo();
        const baseId = layerClipboard.id || 'layer';
        let nextId = `${baseId}-paste-${Date.now()}`;
        let suffix = 2;
        while (layers.some(layer => layer.id === nextId)) nextId = `${baseId}-paste-${Date.now()}-${suffix++}`;
        const pasted = {
            ...layerClipboard,
            id: nextId,
            name: `${layerClipboard.name || 'Layer'} (Copy)`,
            x: (Number(layerClipboard.x) || 0) + 24,
            y: (Number(layerClipboard.y) || 0) + 24,
        };
        setLayers(prev => [...prev, pasted]);
        setSelectedLayerIds([pasted.id]);
        setSelectedLayerId(pasted.id);
        showToast(`Pasted ${pasted.name.replace(/ \(Copy\)$/, '')}`);
    };

    const handleDeleteSelectedLayer = () => {
        if (!selectedLayerId) return;
        pushUndo();
        const isBg = selectedLayerId === 'background';
        setLayers(prev => prev.filter(l => l.id !== selectedLayerId));
        setSelectedLayerIds(prev => prev.filter(id => id !== selectedLayerId));
        setSelectedLayerId(null);
        showToast(isBg ? 'Deleted background layer. Canvas is now transparent.' : 'Layer deleted');
    };

    const handleAddBackground = (fill = '#FFFFFF') => {
        pushUndo();
        const hasBg = layers.some(l => l.id === 'background' || l.type === 'bg');
        if (hasBg) {
            showToast('Canvas already has a background layer');
            setSelectedLayerIds(['background']);
            setSelectedLayerId('background');
            return;
        }
        const newBg = {
            id: 'background',
            name: 'Background',
            type: 'bg',
            fill: typeof fill === 'string' ? fill : '#FFFFFF',
            opacity: 100,
            visible: true,
            locked: false,
        };
        setLayers(prev => [newBg, ...prev]);
        setSelectedLayerIds(['background']);
        setSelectedLayerId('background');
        showToast('Added background layer');
    };

    // Canvas Drag and Resize Listeners
    const startDrag = (e, layerId) => {
        const layer = layers.find(l => l.id === layerId);
        if (!layer || layer.locked) return;
        e.stopPropagation();
        setSelectedLayerId(layerId);
        setDragState({
            layerId,
            startX: e.clientX,
            startY: e.clientY,
            layerX: layer.x || 0,
            layerY: layer.y || 0,
        });
    };

    const startResize = (e, layerId, handle) => {
        const layer = layers.find(l => l.id === layerId);
        if (!layer || layer.locked) return;
        e.stopPropagation();
        setResizeState({
            layerId,
            handle,
            startX: e.clientX,
            startY: e.clientY,
            layerX: layer.x || 0,
            layerY: layer.y || 0,
            layerW: layer.w || 100,
            layerH: layer.h || 50,
        });
    };

    useEffect(() => {
        const handleMouseMove = (e) => {
            const canvasEl = canvasContainerRef.current;
            if (!canvasEl) return;
            const rect = canvasEl.getBoundingClientRect();
            const scaleX = currentFormat.w / rect.width;
            const scaleY = currentFormat.h / rect.height;

            if (dragState) {
                const dx = (e.clientX - dragState.startX) * scaleX;
                const dy = (e.clientY - dragState.startY) * scaleY;

                setLayers(prev => prev.map(l => {
                    if (l.id !== dragState.layerId) return l;
                    return {
                        ...l,
                        x: Math.round(dragState.layerX + dx),
                        y: Math.round(dragState.layerY + dy),
                    };
                }));
            } else if (resizeState) {
                const dx = (e.clientX - resizeState.startX) * scaleX;
                const dy = (e.clientY - resizeState.startY) * scaleY;

                setLayers(prev => prev.map(l => {
                    if (l.id !== resizeState.layerId) return l;
                    let newX = resizeState.layerX;
                    let newY = resizeState.layerY;
                    let newW = resizeState.layerW;
                    let newH = resizeState.layerH;

                    if (resizeState.handle.includes('e')) newW = Math.max(30, Math.round(resizeState.layerW + dx));
                    if (resizeState.handle.includes('s')) newH = Math.max(20, Math.round(resizeState.layerH + dy));
                    if (resizeState.handle.includes('w')) {
                        const potW = Math.max(30, Math.round(resizeState.layerW - dx));
                        newX = Math.round(resizeState.layerX + (resizeState.layerW - potW));
                        newW = potW;
                    }
                    if (resizeState.handle.includes('n')) {
                        const potH = Math.max(20, Math.round(resizeState.layerH - dy));
                        newY = Math.round(resizeState.layerY + (resizeState.layerH - potH));
                        newH = potH;
                    }

                    return { ...l, x: newX, y: newY, w: newW, h: newH };
                }));
            }
        };

        const handleMouseUp = () => {
            if (dragState || resizeState) {
                pushUndo();
                setDragState(null);
                setResizeState(null);
            }
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
        return () => {
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };
    }, [dragState, resizeState, currentFormat]);

    // Keyboard shortcuts listener (Delete, Copy, Paste, Duplicate, Group)
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (editingTextId) return;
            const tag = document.activeElement?.tagName?.toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
            const command = e.metaKey || e.ctrlKey;

            if ((e.key === 'Delete' || e.key === 'Backspace') && selectedLayerId) {
                e.preventDefault();
                handleDeleteSelectedLayer();
            } else if (command && e.key.toLowerCase() === 'c' && selectedLayerId) {
                e.preventDefault();
                handleCopyLayer();
            } else if (command && e.key.toLowerCase() === 'v' && layerClipboard) {
                e.preventDefault();
                handlePasteLayer();
            } else if (command && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                if (canUngroupSelected) handleUngroupSelected();
                else handleGroupSelected();
            } else if (command && e.key.toLowerCase() === 'd' && selectedLayerId) {
                e.preventDefault();
                handleDuplicateLayer();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [selectedLayerId, selectedLayerIds, layers, canUngroupSelected, editingTextId, layerClipboard]);

    // AI Director tweak submission

    // Render Canvas to Image DataURL
    const renderCanvasToImage = (targetW, targetH) => {
        const canvas = exportCanvasRef.current;
        if (!canvas) return null;
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        const sx = targetW / currentFormat.w;
        const sy = targetH / currentFormat.h;

        // 1. Draw Background
        const bgLayer = layers.find(l => (l.type === 'bg' || l.id === 'background') && l.visible !== false);
        if (bgLayer && bgLayer.fill) {
            if (bgLayer.fill.includes('gradient')) {
                const grad = ctx.createLinearGradient(0, 0, targetW, targetH);
                grad.addColorStop(0, '#1C1109');
                grad.addColorStop(1, '#2D1A10');
                ctx.fillStyle = grad;
            } else {
                ctx.fillStyle = bgLayer.fill;
            }
            ctx.fillRect(0, 0, targetW, targetH);
        } else {
            // Truly transparent canvas!
            ctx.clearRect(0, 0, targetW, targetH);
        }

        // 2. Draw all other visible layers in order
        layers.filter(l => l.visible && l.type !== 'bg' && l.id !== 'background').forEach(l => {
            const lx = (l.x || 0) * sx;
            const ly = (l.y || 0) * sy;
            const lw = (l.w || 100) * sx;
            const lh = (l.h || 50) * sy;

            ctx.save();
            ctx.globalAlpha = (l.opacity ?? 100) / 100;

            // Rotation around center
            if (l.rotation) {
                ctx.translate(lx + lw / 2, ly + lh / 2);
                ctx.rotate((l.rotation * Math.PI) / 180);
                ctx.translate(-(lx + lw / 2), -(ly + lh / 2));
            }

            // Drop shadow
            if (l.dropShadow) {
                ctx.shadowColor = l.shadowColor || 'rgba(0, 0, 0, 0.4)';
                ctx.shadowBlur = (l.shadowBlur || 20) * sx;
                ctx.shadowOffsetY = (l.shadowOffsetY || 8) * sy;
            }

            const radius = (l.borderRadius || l.radius || 0) * sx;

            if ((l.type === 'vector' || l.type === 'compound') && l.pathD && typeof Path2D !== 'undefined') {
                ctx.fillStyle = l.fill || 'transparent';
                const p2d = new Path2D(l.pathD);
                if (l.fill && l.fill !== 'transparent') ctx.fill(p2d, l.fillRule || 'nonzero');
                if (l.strokeWidth) {
                    ctx.strokeStyle = l.stroke || '#00E5FF';
                    ctx.lineWidth = (l.strokeWidth || 1) * sx;
                    ctx.stroke(p2d);
                }
            } else if (l.type === 'rect' || l.type === 'frame') {
                ctx.fillStyle = l.fill || '#0B7C91';
                ctx.beginPath();
                if (ctx.roundRect && radius > 0) {
                    ctx.roundRect(lx, ly, lw, lh, radius);
                } else {
                    ctx.rect(lx, ly, lw, lh);
                }
                ctx.fill();
            } else if (l.type === 'circle' || l.type === 'ellipse') {
                ctx.fillStyle = l.fill || '#C85A17';
                ctx.beginPath();
                ctx.ellipse(lx + lw / 2, ly + lh / 2, lw / 2, lh / 2, 0, 0, Math.PI * 2);
                ctx.fill();
            } else if (l.type === 'polygon') {
                ctx.fillStyle = l.fill || '#0B7C91';
                ctx.beginPath();
                const cx = lx + lw / 2;
                const cy = ly + lh / 2;
                const r = Math.min(lw, lh) / 2;
                const sides = l.sides || 6;
                for (let i = 0; i < sides; i++) {
                    const angle = (i * 2 * Math.PI) / sides - Math.PI / 2;
                    const px = cx + r * Math.cos(angle);
                    const py = cy + r * Math.sin(angle);
                    if (i === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                }
                ctx.closePath();
                ctx.fill();
            } else if (l.type === 'line') {
                ctx.fillStyle = l.fill || '#00E5FF';
                ctx.fillRect(lx, ly, lw, Math.max(2, lh));
            } else if (l.type === 'star') {
                ctx.fillStyle = l.fill || '#F4EDE2';
                ctx.beginPath();
                const cx = lx + lw / 2;
                const cy = ly + lh / 2;
                const spikes = 5;
                const outerRadius = lw / 2;
                const innerRadius = outerRadius * 0.45;
                let rot = (Math.PI / 2) * 3;
                let step = Math.PI / spikes;
                ctx.moveTo(cx, cy - outerRadius);
                for (let i = 0; i < spikes; i++) {
                    ctx.lineTo(cx + Math.cos(rot) * outerRadius, cy + Math.sin(rot) * outerRadius);
                    rot += step;
                    ctx.lineTo(cx + Math.cos(rot) * innerRadius, cy + Math.sin(rot) * innerRadius);
                    rot += step;
                }
                ctx.closePath();
                ctx.fill();
            } else if (l.type === 'badge') {
                ctx.fillStyle = l.fill || '#C85A17';
                ctx.beginPath();
                if (ctx.roundRect) {
                    ctx.roundRect(lx, ly, lw, lh, (l.borderRadius || 8) * sx);
                } else {
                    ctx.rect(lx, ly, lw, lh);
                }
                ctx.fill();
                ctx.fillStyle = '#FFFFFF';
                ctx.font = `bold ${Math.round(13 * sx)}px "JetBrains Mono", monospace`;
                ctx.textBaseline = 'middle';
                ctx.fillText(l.text || '', lx + 10 * sx, ly + lh / 2);
            } else if (l.type === 'image') {
                ctx.fillStyle = l.fill || 'rgba(66, 41, 26, 0.9)';
                ctx.beginPath();
                if (ctx.roundRect) {
                    ctx.roundRect(lx, ly, lw, lh, (l.borderRadius || 40) * sx);
                } else {
                    ctx.rect(lx, ly, lw, lh);
                }
                ctx.fill();
            } else if (l.type === 'text') {
                ctx.fillStyle = l.fill || '#FFFFFF';
                const fontSize = Math.round((l.fontSize || 64) * sx);
                ctx.font = `800 ${fontSize}px "${l.fontFamily || 'Plus Jakarta Sans'}", sans-serif`;
                ctx.textBaseline = 'top';
                ctx.textAlign = l.textAlign || 'left';
                const textX = l.textAlign === 'center' ? (lx + lw / 2) : l.textAlign === 'right' ? (lx + lw) : lx;
                const lines = wrapTextLayer(l);
                lines.forEach((line, idx) => {
                    ctx.fillText(line, textX, ly + (idx * fontSize * (Number(l.lineHeight) || 1.15)));
                });
            }

            // Stroke outline if defined
            if (l.strokeWidth) {
                ctx.strokeStyle = l.strokeColor || '#00E5FF';
                ctx.lineWidth = l.strokeWidth * sx;
                ctx.stroke();
            }

            ctx.restore();
        });

        return canvas.toDataURL('image/png');
    };

    const captureDesignPreview = async ({ maxWidth = 1280, mime = 'image/jpeg', quality = 0.86 } = {}) => {
        // SVG-to-image rasterization otherwise races `font-display: swap` and
        // can send a Times fallback to chat/review even though the canvas shows
        // the intended display font a moment later.
        if (document.fonts?.ready) await document.fonts.ready;
        // The canvas hands this ref its artboard <svg> itself; querySelector only
        // searches descendants, so it found nothing and every capture (ROKA's
        // visual review, slide exports) came back empty.
        const refNode = canvasContainerRef.current;
        const source = refNode?.matches?.('svg[data-design-artboard="true"]') ? refNode : refNode?.querySelector?.('svg[data-design-artboard="true"]');
        if (!source) return null;
        const fontLoads = Array.from(source.querySelectorAll('text')).map(node => {
            const family = node.getAttribute('font-family') || 'Plus Jakarta Sans';
            const size = Number(node.getAttribute('font-size')) || 48;
            const weight = Number(node.getAttribute('font-weight')) || 400;
            const primary = String(family).split(',')[0].trim().replace(/^['"]|['"]$/g, '');
            return document.fonts?.load?.(`${weight} ${size}px "${primary}"`);
        }).filter(Boolean);
        if (fontLoads.length) await Promise.allSettled(fontLoads);
        const svg = source.cloneNode(true);
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        svg.setAttribute('width', String(currentFormat.w));
        svg.setAttribute('height', String(currentFormat.h));
        svg.style.background = 'transparent';
        svg.style.boxShadow = 'none';
        svg.style.borderRadius = '0';
        svg.style.overflow = 'hidden';
        // Keep only the actual design layers and artboard background. The editor
        // selection handles, layout guides and active drawing previews are UI.
        Array.from(svg.children).forEach((child) => {
            if (child.tagName.toLowerCase() === 'defs'
                || child.hasAttribute('data-layer-id')
                || child.hasAttribute('data-design-background')) return;
            child.remove();
        });
        // An SVG drawn through <img> may not load ANY external resource, so a
        // photo referenced by URL comes out blank. Embed each one as a data URL
        // first (R190: exported carousel slides must keep their photos).
        await Promise.all(Array.from(svg.querySelectorAll('image')).map(async (image) => {
            for (const attr of ['href', 'xlink:href']) {
                const href = image.getAttribute(attr);
                if (!href || href.startsWith('data:')) continue;
                try {
                    const absolute = new URL(href, window.location.href).href;
                    image.setAttribute(attr, absolute);
                    // Our own media needs the signed media cookie (R87); other sites get none.
                    const sameSite = new URL(absolute).origin === window.location.origin;
                    const response = await fetch(absolute, { mode: 'cors', credentials: sameSite ? 'include' : 'omit' });
                    if (!response.ok) continue;
                    const blob = await response.blob();
                    const dataUrl = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(reader.result);
                        reader.onerror = reject;
                        reader.readAsDataURL(blob);
                    });
                    if (typeof dataUrl === 'string') image.setAttribute(attr, dataUrl);
                } catch { /* unreachable image: left as a URL, as before */ }
            }
        }));
        const markup = new XMLSerializer().serializeToString(svg);
        const blobUrl = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
        try {
            const image = new Image();
            await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('Preview rendering timed out.')), 10000);
                image.onload = () => { clearTimeout(timeout); resolve(); };
                image.onerror = () => { clearTimeout(timeout); reject(new Error('Preview rendering failed.')); };
                image.src = blobUrl;
            });
            const scale = Math.min(1, maxWidth / currentFormat.w);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(currentFormat.w * scale));
            canvas.height = Math.max(1, Math.round(currentFormat.h * scale));
            const context = canvas.getContext('2d');
            if (!context) return null;
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            if (mime === 'image/jpeg') {
                // JPEG has no transparency: paint the empty areas white rather than black.
                context.globalCompositeOperation = 'destination-over';
                context.fillStyle = '#FFFFFF';
                context.fillRect(0, 0, canvas.width, canvas.height);
            }
            return canvas.toDataURL(mime, quality);
        } catch (error) {
            console.warn('[DesignStudioPage] rendered artboard capture failed:', error.message);
            return null;
        } finally {
            URL.revokeObjectURL(blobUrl);
        }
    };

    // Keep chat and dashboard previews attached to the live design, including
    // direct canvas edits made after ROKA's first draft.
    useEffect(() => {
        if (!layers.some(layer => layer?.type !== 'bg')) return undefined;
        let cancelled = false;
        const timer = setTimeout(async () => {
            const resultLog = [...useAIStore.getState().logs].reverse().find(log => log.type === 'design_result' && log.data?.designProjectId === projectId);
            if (!resultLog) return;
            const preview = await captureDesignPreview();
            if (cancelled || !preview) return;
            useAIStore.getState().updateLog(resultLog.id, { data: { designPreviewUrl: preview } });
            // R194: no picture goes into localStorage (a full-size PNG per design
            // filled it); the gallery preview is uploaded after each save.
        }, 500);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [layers, projectId, currentFormat.w, currentFormat.h]);

    // Save to active project timeline as overlay track
    const handleSaveToTimeline = async () => {
        const dataUrl = renderCanvasToImage(currentFormat.w, currentFormat.h);
        if (!dataUrl) return false;

        const assetId = `design-asset-${Date.now()}`;
        const imageBlob = dataUrlToBlob(dataUrl);
        const uploadBody = new FormData();
        uploadBody.append('image', imageBlob, `design-${assetId}.png`);
        const uploadResponse = await authFetch('/api/assets/image', { method: 'POST', body: uploadBody });
        const uploaded = await uploadResponse.json().catch(() => null);
        if (!uploadResponse.ok || !uploaded?.mediaUrl) {
            showToast(uploaded?.error || 'The design could not be uploaded to the video project.');
            return false;
        }
        const asset = {
            id: assetId,
            name: `${projectName || 'Design'} Overlay`,
            type: 'image',
            sourceUrl: uploaded.mediaUrl,
            url: uploaded.mediaUrl,
            thumbnail: uploaded.mediaUrl,
            gcsPath: uploaded.gcsPath || uploaded.path || null,
            resolution: `${currentFormat.w}x${currentFormat.h}`,
            duration: 5,
        };

        if (typeof addAssets === 'function') {
            addAssets([asset]);
        }

        if (typeof addOverlayClip === 'function') {
            addOverlayClip(asset, { kind: 'sticker', duration: 5 });
        }

        // A ROKA workflow may hand the finished composition back to the editor
        // as a real timeline asset. Persist it to the source video project
        // before navigating away from Design Studio.
        const timeline = useTimelineStore.getState();
        const targetProjectId = sourceProjectId || timeline.projectId;
        const timelinePayload = timeline.saveProject?.();
        if (rokaRunId && (!targetProjectId || !timelinePayload)) {
            useTimelineStore.getState().removeAsset(assetId);
            showToast('The source video project is not ready to receive this design yet.');
            return false;
        }
        // The payload is whatever timeline is in memory. Only write it to the
        // project it belongs to, never to another one named in the address.
        if (targetProjectId && timeline.projectId !== targetProjectId) {
            useTimelineStore.getState().removeAsset(assetId);
            showToast('Open the video project in the editor first, then save the design to it.');
            return false;
        }
        if (targetProjectId && timelinePayload) {
            let saved = false;
            try { saved = await updateProject(targetProjectId, timelinePayload); }
            catch (saveError) { console.warn('[Design Studio] source project save failed:', saveError.message); }
            if (!saved) {
                useTimelineStore.getState().removeAsset(assetId);
                showToast('The graphic was added locally, but could not be saved to the video project.');
                return false;
            }
        }

        // Also persist as a design project for the Dashboard
        try {
            const raw = localStorage.getItem('vp_design_projects');
            const list = raw ? JSON.parse(raw) : [];
            const designItem = {
                // Use the real saved Design Studio project id so opening this
                // library item loads its editable document instead of trying
                // to migrate a synthetic, non-existent local project.
                id: projectId,
                name: briefText ? `${briefText.slice(0, 36)} · Design` : `${currentFormat.label} Design`,
                isDesign: true,
                source_project_id: targetProjectId || null,
                aspect_ratio: currentFormat.id === 'portrait' ? '9:16' : '16:9',
                updated_at: new Date().toISOString(),
                thumbnail_url: uploaded?.mediaUrl || null,
            };
            const updated = [designItem, ...list.filter(p => p.id !== designItem.id)];
            localStorage.setItem('vp_design_projects', JSON.stringify(updated.slice(0, 30)));
        } catch (e) {
            console.warn('[DesignStudioPage] Error saving to vp_design_projects:', e);
        }

        showToast('Design saved to the video project and added to its timeline.');
        return { success: true, assetId };
    };

    // Save to active project timeline as a live After Effects motion scene
    const handleSaveAsMotionScene = async () => {
        try {
            const { createNode, createScene, NODE_TYPES } = await import('../motion/SceneSchema.js');
            const state = useTimelineStore.getState();

            const frameW = currentFormat.w || 1280;
            const frameH = currentFormat.h || 720;
            const isPortrait = currentFormat.id === 'portrait' || currentFormat.aspect === '9/16';

            // Convert Design Studio layers into the actual scene schema. The
            // old bridge used legacy `text`/`box`/`x` fields that SceneSchema
            // silently discarded, so the timeline could receive an empty or
            // static-looking scene while the UI still reported success.
            // A sampled source frame is an art-direction reference for the
            // thumbnail/design. Placing it as a full-frame image in the video
            // scene would freeze and cover the live footage for the scene's
            // duration. Keep the scene transparent and animate authored text
            // and vector layers over the source video instead.
            const visibleLayers = layers.filter(l => l.visible !== false && l.origin !== 'design-studio-source-frame');
            const nodes = [];
            let staggerDelay = 0;
            const entrance = (duration = 0.6, fromScale = 0.96) => ({
                startTime: 0,
                duration,
                anchor: 'in',
                easing: 'easeOutCubic',
                keyframes: [
                    { time: 0, properties: { opacity: 0, scale: fromScale, y: 8 } },
                    { time: duration, properties: { opacity: 1, scale: 1, y: 0 } },
                ],
            });
            const pushText = (layer, x, y, w, h, start, name = 'Headline') => {
                nodes.push(createNode(NODE_TYPES.TEXT, {
                    id: `scene_text_${layer.id || Math.random().toString(36).slice(2, 9)}_${nodes.length}`,
                    name: layer.name || name,
                    start,
                    duration: 3.5,
                    transform: { x, y },
                    size: { w, h },
                    content: String(layer.text || 'I\'M READY'),
                    style: {
                        fontSize: Number(layer.fontSize) || 72,
                        fontFamily: layer.fontFamily || 'Plus Jakarta Sans',
                        color: layer.fill || '#FFFFFF',
                        fill: layer.fill || '#FFFFFF',
                        fontWeight: 700,
                        align: layer.textAlign || 'left',
                    },
                    animations: [entrance()],
                }));
            };

            for (const layer of visibleLayers) {
                const pctX = Math.max(0, Math.min(100, ((Number(layer.x) || 0) / frameW) * 100));
                const pctY = Math.max(0, Math.min(100, ((Number(layer.y) || 0) / frameH) * 100));
                const boxW = Math.max(1, Number(layer.w) || 300);
                const boxH = Math.max(1, Number(layer.h) || 100);
                const nodeStart = staggerDelay;

                if (layer.type === 'text') {
                    pushText(layer, pctX, pctY, boxW, boxH, nodeStart);
                    staggerDelay += 0.15;
                } else if (layer.type === 'badge') {
                    nodes.push(createNode(NODE_TYPES.SHAPE, {
                        id: `scene_badge_${layer.id || Math.random().toString(36).slice(2, 9)}`,
                        name: layer.name || 'Badge background',
                        start: nodeStart,
                        duration: 3.5,
                        transform: { x: pctX, y: pctY },
                        size: { w: boxW, h: boxH },
                        template: { kind: 'highlight-box', params: { color: layer.fill || '#00E5FF' } },
                        animations: [entrance(0.45, 0.88)],
                    }));
                    if (layer.text) pushText(layer, pctX, pctY, boxW, boxH, nodeStart, 'Badge label');
                    staggerDelay += 0.12;
                } else if (layer.type === 'image') {
                    const url = layer.src || layer.url || layer.sourceUrl;
                    if (!url) continue;
                    nodes.push(createNode(NODE_TYPES.IMAGE, {
                        id: `scene_img_${layer.id || Math.random().toString(36).slice(2, 9)}`,
                        name: layer.name || 'Subject Cutout',
                        start: nodeStart,
                        duration: 3.5,
                        transform: { x: pctX, y: pctY },
                        size: { w: boxW, h: boxH },
                        source: { url },
                        animations: [entrance(0.8, 0.92)],
                    }));
                    staggerDelay += 0.1;
                } else if (layer.type === 'line' || layer.type === 'shape' || layer.type === 'circle' || layer.type === 'star') {
                    const kind = layer.type === 'circle' ? 'circle-callout'
                        : layer.type === 'line' ? 'underline'
                            : layer.type === 'star' ? 'burst' : 'highlight-box';
                    nodes.push(createNode(NODE_TYPES.SHAPE, {
                        id: `scene_shape_${layer.id || Math.random().toString(36).slice(2, 9)}`,
                        name: layer.name || 'Graphic Shape',
                        start: nodeStart,
                        duration: 3.5,
                        transform: { x: pctX, y: pctY },
                        size: { w: boxW, h: boxH },
                        template: { kind, params: { color: layer.fill || '#00E5FF' } },
                        style: { fill: layer.fill || '#00E5FF', color: layer.fill || '#00E5FF' },
                        animations: [entrance(0.5)],
                    }));
                    staggerDelay += 0.1;
                }
            }

            if (!nodes.length) return { success: false, message: 'There are no visible text, image, or graphic layers to animate.' };

            const rawScene = createScene({
                name: `${projectName || 'Design'} Animated Scene`,
                aspectRatio: isPortrait ? '9:16' : '16:9',
                duration: 5.0,
                frame: { w: frameW, h: frameH, aspectRatio: isPortrait ? '9:16' : '16:9' },
                nodes,
            });

            if (typeof state._placeScene === 'function') {
                const res = state._placeScene(rawScene, {
                    label: `${projectName || 'Design'} Motion Scene`,
                    start: state.currentTime || 0,
                    asCompound: true,
                });
                if (!res?.success) return { success: false, message: res?.error || 'The animated scene could not be added to the timeline.' };
                if (typeof state.addAssets === 'function') {
                    state.addAssets([{
                        id: res.compoundClipId,
                        name: `${projectName || 'Design'} Motion Scene`,
                        type: 'motion',
                        isMotionScene: true,
                        scene: rawScene,
                        createdAt: Date.now(),
                    }]);
                }

                // A cross-surface ROKA run must not leave the Design Studio
                // until the editable scene is durable in the source video
                // project. A flat canvas PNG loses the layer timings and
                // motion that the next editor step is meant to use.
                const targetProjectId = sourceProjectId || state.projectId;
                const timelinePayload = state.saveProject?.();
                if (rokaRunId && (!targetProjectId || !timelinePayload)) {
                    state.undo?.();
                    state.removeAsset?.(res.compoundClipId);
                    showToast('The source video project is not ready to receive this motion scene yet.');
                    return { success: false, message: 'The source video project is not ready to receive this motion scene yet.' };
                }
                // Same rule as the flat save: the payload belongs to the project in memory.
                if (targetProjectId && state.projectId !== targetProjectId) {
                    state.undo?.();
                    state.removeAsset?.(res.compoundClipId);
                    showToast('Open the video project in the editor first, then save the scene to it.');
                    return { success: false, message: 'The video project is not open in the editor, so the scene was not saved to it. Open it and try again.' };
                }
                if (targetProjectId && timelinePayload) {
                    let saved = false;
                    try { saved = await updateProject(targetProjectId, timelinePayload); }
                    catch (saveError) { console.warn('[Design Studio] motion scene save failed:', saveError.message); }
                    if (!saved) {
                        state.undo?.();
                        state.removeAsset?.(res.compoundClipId);
                        showToast('The motion scene was placed locally, but could not be saved to the video project.');
                        return { success: false, message: 'The motion scene could not be saved to the source video project.' };
                    }
                }

                showToast('Placed the animated motion scene as one compound clip on the video timeline.');
                return {
                    success: true,
                    assetId: res.compoundClipId,
                    message: 'Placed the editable animated scene as one compound clip on the video timeline.',
                    details: { sceneId: res.sceneId, clipId: res.compoundClipId, clipCount: res.clipCount },
                };
            }

            return { success: false, message: 'The timeline scene placement action is unavailable.' };
        } catch (err) {
            console.error('[DesignStudioPage] handleSaveAsMotionScene error:', err);
            showToast('Could not place the animated scene on the timeline.');
            return { success: false, message: err?.message || 'Could not place the animated scene on the timeline.' };
        }
    };

    captureRef.current = captureDesignPreview;

    // ── R190: carousel slides ────────────────────────────────────────────
    const livePages = () => withActiveLayers(pages, activePageId, layers);

    const showPage = (list, id) => {
        const target = list.find(p => p.id === id) || list[0];
        setPages(list);
        setLayers(target.layers);
        setActivePageId(target.id);
        setSelectedLayerId(null);
        setSelectedLayerIds([]);
        setEditingTextId(null);
        // Undo history belongs to one slide: undoing on slide 3 must never
        // restore slide 2's layers onto it.
        setUndoStack([]);
        setRedoStack([]);
    };

    // R194: previous versions (kept in the account, see saveToAccount).
    const [versionsOpen, setVersionsOpen] = useState(false);
    const versionsRef = useRef(null);
    const closeVersions = useCallback(() => setVersionsOpen(false), []);
    useDismiss(versionsOpen, closeVersions, versionsRef);
    const [versions, setVersions] = useState(null); // null = loading
    const openVersions = async () => {
        setVersionsOpen(open => !open);
        setVersions(null);
        setVersions(await listDesignVersions(projectId));
    };
    const restoreVersion = async (version) => {
        const design = await loadDesignVersion(projectId, version.id);
        if (!design) { showToast('That version could not be opened.'); return; }
        // The screen as it is now becomes a version first, so restoring is undoable.
        const current = { layers, pages: livePages(), activePageId, selectedFormat, customFormat, brandKit, briefText, customComponents, mediaAssets: studioMediaAssets };
        await saveDesignVersion(projectId, current, 'before-restore');
        const list = normalisePages(design.pages, Array.isArray(design.layers) && design.layers.length ? design.layers : layers);
        showPage(list, design.activePageId && list.some(p => p.id === design.activePageId) ? design.activePageId : list[0].id);
        if (design.selectedFormat) setSelectedFormat(design.selectedFormat);
        if (design.brandKit) setBrandKit(design.brandKit);
        if (typeof design.briefText === 'string') setBriefText(design.briefText);
        if (Array.isArray(design.customComponents)) setCustomComponents(design.customComponents);
        if (Array.isArray(design.mediaAssets)) setStudioMediaAssets(design.mediaAssets);
        setVersionsOpen(false);
        showToast('Version restored. Your previous screen was kept as a version.');
    };

    // Several slides can be selected (Shift or Cmd/Ctrl-click) to delete them
    // together. The open slide is always part of the selection.
    const [selectedPageIds, setSelectedPageIds] = useState([]);
    const handleSelectPage = (id, event = null) => {
        if (event && (event.shiftKey || event.metaKey || event.ctrlKey)) {
            setSelectedPageIds(prev => {
                const base = prev.length ? prev : [activePageId];
                if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
                    const order = livePages().map(p => p.id);
                    const a = order.indexOf(activePageId), b = order.indexOf(id);
                    return order.slice(Math.min(a, b), Math.max(a, b) + 1);
                }
                return base.includes(id) ? base.filter(x => x !== id) : [...base, id];
            });
            return;
        }
        setSelectedPageIds([]);
        if (id === activePageId) return;
        showPage(livePages(), id);
    };
    // Slide-level changes (deleting slides, one ROKA edit on every slide) are
    // undone as a whole: the per-slide undo stack cannot hold them.
    const offerSlidesUndo = (message, snapshot, snapshotActiveId) => {
        // Called right after showPage (which empties the per-slide stacks): the
        // slide-level snapshot becomes the one undo step, for the button too.
        const entry = { slides: snapshot, activeId: snapshotActiveId };
        setUndoStack([entry]);
        setRedoStack([]);
        showToast(message, { action: { label: 'Undo', onClick: () => {
            setUndoStack(u => (u[u.length - 1] === entry ? u.slice(0, -1) : u));
            setRedoStack(r => [...r, currentSlidesEntry()]);
            restoreSlides(entry);
        } } });
    };
    const handleAddPage = () => {
        const bg = layers.find(l => l.type === 'bg');
        const { pages: next, id } = addPage(livePages(), activePageId, { background: bg });
        if (id) showPage(next, id); else showToast(`A design can have up to ${MAX_PAGES} slides.`);
    };
    const handleDuplicatePage = () => {
        const { pages: next, id } = duplicatePage(livePages(), activePageId);
        if (id) showPage(next, id); else showToast(`A design can have up to ${MAX_PAGES} slides.`);
    };
    // Delete at once, with Undo in the toast (no confirm box).
    const handleRemovePage = () => {
        const current = livePages();
        if (current.length <= 1) return;
        const ids = new Set(selectedPageIds.length ? selectedPageIds : [activePageId]);
        if (ids.size >= current.length) { showToast('A design keeps at least one slide. Unselect one to keep it.'); return; }
        const next = current.filter(p => !ids.has(p.id));
        const firstRemoved = current.findIndex(p => ids.has(p.id));
        const openId = ids.has(activePageId) ? next[Math.min(firstRemoved, next.length - 1)].id : activePageId;
        setSelectedPageIds([]);
        showPage(next, openId);
        offerSlidesUndo(ids.size === 1 ? 'Slide deleted.' : `${ids.size} slides deleted.`, current, activePageId);
    };
    // `base`: the slides the edit started from (ROKA shows candidates while it
    // checks each slide, so the live slides are not the starting point);
    // `undoTo`: what one undo returns to (before a carousel, the slides before it).
    const handleEditAllSlides = (layersById, { base = null, undoTo = null, activeId = null, quiet = false } = {}) => {
        const current = Array.isArray(base) ? base : livePages();
        const next = current.map(p => (layersById[p.id] ? { ...p, layers: layersById[p.id] } : p));
        const open = activeId && next.some(p => p.id === activeId) ? activeId : (next.some(p => p.id === activePageId) ? activePageId : next[0]?.id);
        showPage(next, open);
        // `quiet`: only put the slides back as they were (nothing changed, no undo).
        if (!quiet && Object.keys(layersById).length) offerSlidesUndo(`ROKA changed ${Object.keys(layersById).length} slides.`, Array.isArray(undoTo) ? undoTo : current, activePageId);
    };
    // R196 step 4: the vision check sees any slide, rendered by the same
    // capture as the canvas (and the slide export): the slide is opened with
    // the given layers, then captured.
    const captureSlide = async (pageId, slideLayers, opts = {}) => {
        const all = livePages();
        if (!all.some(p => p.id === pageId)) return null;
        showPage(all.map(p => (p.id === pageId ? { ...p, layers: slideLayers } : p)), pageId);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return captureDesignPreview(opts);
    };
    const handleMovePage = (delta) => {
        setPages(movePage(livePages(), activePageId, delta));
    };

    // `images`: pictures offered to the AI ({ id, name, kind, thumb?, analysis? });
    // `media`: the same pictures with their full URL, so slides can place them.
    // Returns { ok, message, usedImageIds } on success (truthy), false otherwise.
    const handleGenerateCarousel = async ({ topic, slideCount, images = [], media = [], placement = 'replace', headers = null }) => {
        // A carousel is square or 4:5. Any other format switches to the
        // carousel slide size, so the set is posted the way it was designed.
        const fits = currentFormat.w > 0 && [1, 0.8].some(r => Math.abs(currentFormat.w / currentFormat.h - r) < 0.01);
        const preset = FORMAT_PRESETS.find(f => f.id === 'carousel');
        const format = fits ? currentFormat : preset;
        setCarouselBusy(true);
        try {
            const res = await authFetch('/api/ai/design-carousel', {
                method: 'POST',
                // R196: the carousel and the checks of its slides are one AI operation.
                ...(headers ? { headers } : {}),
                body: JSON.stringify({
                    prompt: topic,
                    slideCount,
                    format: { w: format.w, h: format.h, id: format.id },
                    brandKit: kitOn ? brandKit : null,
                    language: String(document.documentElement.lang || navigator.language || 'en').toLowerCase().startsWith('fr') ? 'fr' : 'en',
                    images,
                }),
            });
            const data = await res.json().catch(() => null);
            if (res.status === 402) { showToast(data?.message || 'You have used your AI operations for this month.'); return false; }
            if (!res.ok || !data?.success) { showToast(data?.error || 'The carousel could not be created. Try again.'); return false; }
            const bg = layers.find(l => l.type === 'bg');
            const offered = (Array.isArray(media) ? media : []).filter(m => m?.id && m.url);
            const { pages: built } = buildCarouselPages(data, { format, background: bg, media: [...studioMediaAssets, ...offered] });
            if (!carouselLooksComplete(built)) { showToast('The AI returned slides without text. Nothing was changed. Try again.'); return false; }
            if (!fits) setSelectedFormat('carousel');
            const current = livePages();
            const onlyBlank = current.length === 1 && current[0].layers.every(l => l.type === 'bg');
            // ROKA asks first when slides already exist: replace them, or add after.
            const append = placement === 'append' && !onlyBlank;
            const next = append ? [...current, ...built].slice(0, MAX_PAGES) : built;
            showPage(next, built[0].id);
            if (!onlyBlank) offerSlidesUndo(append ? `Added ${built.length} slides.` : `Replaced your ${current.length} slides.`, current, activePageId);
            if (topic && !briefText) setBriefText(topic);
            // Remember what the AI saw in each picture so it is not analysed
            // again, and keep the editor photos and video frames that were used
            // in this design's media (their source may not outlive the session).
            const analyses = data.analyses && typeof data.analyses === 'object' ? data.analyses : {};
            const usedImageIds = [...new Set((data.slides || []).map(sl => sl.imageId).filter(Boolean))];
            setStudioMediaAssets(prev => {
                const withAnalysis = prev.map(item => (analyses[item.id] ? { ...item, analysis: analyses[item.id] } : item));
                const present = new Set(withAnalysis.map(item => item.id));
                const added = offered
                    .filter(item => usedImageIds.includes(item.id) && !present.has(item.id))
                    .map(item => ({ id: item.id, name: item.name || 'Image', type: 'image', url: item.url, thumbnailUrl: item.url, mimeType: 'image/jpeg',
                        origin: item.kind === 'frame' ? 'design-studio-source-frame' : 'video-editor-media-bin',
                        analysis: analyses[item.id] || item.analysis || null, ...(item.sourceTime != null ? { sourceTime: item.sourceTime } : {}) }));
                return [...added, ...withAnalysis];
            });
            showToast(`${data.message || `Built ${built.length} slides.`}${!fits ? ' Switched to the 1080 × 1350 carousel size.' : ''}`);
            return { ok: true, message: data.message || `Built ${built.length} slides.`, slides: built.length, usedImageIds, switchedFormat: !fits,
                pages: next, previous: current, builtIds: built.map(p => p.id) };
        } catch (err) {
            console.error('[DesignStudioPage] carousel generation failed:', err);
            showToast('The carousel could not be created. Check your connection and try again.');
            return false;
        } finally {
            setCarouselBusy(false);
        }
    };

    const dataUrlBytes = (dataUrl) => {
        const b64 = String(dataUrl).split(',')[1] || '';
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    };
    const downloadBytes = (bytes, name, type) => {
        const url = URL.createObjectURL(new Blob([bytes], { type }));
        const a = document.createElement('a');
        a.href = url; a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
    };

    // Every slide is rendered by the SAME capture as the on-screen canvas (not
    // the hand-drawn export renderer), so the files match what was designed.
    const handleExportSlides = async (kind) => {
        if (slideExport) return;
        const all = livePages();
        const startId = activePageId;
        const mime = kind === 'pdf' ? 'image/jpeg' : 'image/png';
        setSlideExport(kind);
        const captured = [];
        try {
            for (const page of all) {
                showPage(all, page.id);
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const shot = await captureDesignPreview({ maxWidth: currentFormat.w, mime, quality: 0.92 });
                if (!shot) throw new Error(`Slide ${captured.length + 1} could not be rendered.`);
                captured.push(dataUrlBytes(shot));
            }
            const base = `vibed-carousel-${Date.now()}`;
            if (kind === 'pdf') {
                downloadBytes(buildSlidesPdf(captured.map(bytes => ({ bytes, width: currentFormat.w, height: currentFormat.h }))), `${base}.pdf`, 'application/pdf');
            } else {
                const files = captured.map((bytes, i) => ({ name: slideFileName(base, i, captured.length, 'png'), bytes }));
                downloadBytes(zipSlides(files), `${base}.zip`, 'application/zip');
            }
            showToast(kind === 'pdf' ? `Exported ${captured.length} slides as one PDF.` : `Exported ${captured.length} slides as PNG images (ZIP).`);
        } catch (err) {
            console.error('[DesignStudioPage] slide export failed:', err);
            showToast(`Export stopped: ${err.message || 'a slide could not be rendered.'} Nothing was downloaded.`);
        } finally {
            showPage(all, startId);
            setSlideExport(null);
        }
    };

    // The top-right download button opens a menu: this slide as PNG or JPG
    // (from the same capture as the canvas), or every slide as a ZIP or PDF.
    const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
    const downloadMenuRef = useRef(null);
    const closeDownloadMenu = useCallback(() => setDownloadMenuOpen(false), []);
    useDismiss(downloadMenuOpen, closeDownloadMenu, downloadMenuRef);
    const handleExportCurrent = async (mime) => {
        setDownloadMenuOpen(false);
        const ext = mime === 'image/jpeg' ? 'jpg' : 'png';
        let dataUrl = await captureDesignPreview({ maxWidth: currentFormat.w, mime, quality: 0.92 });
        if (!dataUrl) dataUrl = renderCanvasToImage(currentFormat.w, currentFormat.h);
        if (!dataUrl) { showToast('This slide could not be rendered. Nothing was downloaded.'); return; }
        const link = document.createElement('a');
        link.download = `vibed-design-${currentFormat.w}x${currentFormat.h}-${Date.now()}.${ext}`;
        link.href = dataUrl;
        link.click();
        showToast(`Downloaded this slide as ${ext.toUpperCase()}.`);
    };

    // Export 2 sizes as downloadable PNGs (the Properties panel export button)
    const handleExportSizes = () => {
        const primaryDataUrl = renderCanvasToImage(currentFormat.w, currentFormat.h);
        if (primaryDataUrl) {
            const link = document.createElement('a');
            link.download = `vibed-design-${currentFormat.w}x${currentFormat.h}-${Date.now()}.png`;
            link.href = primaryDataUrl;
            link.click();
        }

        setTimeout(() => {
            const socialDataUrl = renderCanvasToImage(1080, 1080);
            if (socialDataUrl) {
                const link2 = document.createElement('a');
                link2.download = `vibed-design-1080x1080-${Date.now()}.png`;
                link2.href = socialDataUrl;
                link2.click();
            }
            showToast('Exported 2 sizes (PNG) successfully!');
        }, 350);
    };

    return (
        <div style={{
            height: '100vh',
            width: '100vw',
            boxSizing: 'border-box',
            // The app shell already owns the global navigation row. Keeping a
            // second 62 px spacer here created the empty black band above the
            // artboard on Design Studio.
            paddingTop: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            background: '#0B0D12',
            color: '#F4F6FB',
            fontFamily: 'var(--f-sans, "Geist", -apple-system, sans-serif)',
            position: 'relative',
        }}>
            {/* Hidden export canvas */}
            <canvas ref={exportCanvasRef} style={{ display: 'none' }} />

            {/* Toast Notification */}
            {toastMessage && (
                <div style={{
                    position: 'fixed',
                    bottom: 24,
                    right: 24,
                    zIndex: 999,
                    background: '#10151D',
                    color: '#FFFFFF',
                    padding: '12px 20px',
                    borderRadius: 12,
                    boxShadow: '0 12px 36px rgba(0,0,0,0.3)',
                    fontFamily: 'var(--f-sans, "Geist", sans-serif)',
                    fontSize: 13,
                    fontWeight: 500,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                }}>
                    <CheckCircle2 size={16} color="#00E5FF" />
                    <span>{toastMessage}</span>
                    {toastAction && (
                        <button
                            type="button"
                            onClick={() => { const run = toastAction.onClick; setToastAction(null); setToastMessage(''); run?.(); }}
                            style={{ marginLeft: 6, background: 'transparent', border: '1px solid rgba(0,229,255,0.5)', color: '#00E5FF', borderRadius: 6, padding: '3px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                        >
                            {toastAction.label}
                        </button>
                    )}
                </div>
            )}

            {/* Top Unified Navigation & Action Bar (Height 52px) */}
            <header style={{
                height: 52,
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 16px',
                borderBottom: '1px solid #252B36',
                background: '#11151D',
                zIndex: 40,
                userSelect: 'none',
            }}>
                {/* One shared workspace header, with the current design attached. */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 1, minWidth: 0, whiteSpace: 'nowrap' }}>
                    <WorkspaceNavigation compact active="/design" />
                    <span style={{ color: '#596273', fontSize: 14 }}>/</span>

                    <div style={{
                        padding: '3px 8px',
                        borderRadius: 6,
                        background: '#172530',
                        color: '#70D5E4',
                        fontSize: 11.5,
                        fontWeight: 600,
                        fontFamily: 'var(--f-mono, monospace)',
                        maxWidth: 160,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                    }}>
                        {projectName || 'Untitled design'}
                    </div>
                    <span role="status" style={{ fontSize: 11, marginLeft: 8, whiteSpace: 'nowrap', color: saveBlocked || saveState === 'error' ? '#FF8F8F' : saveState === 'unsaved' ? '#F2C76B' : '#AEB8C8' }}>
                        {saveBlocked ? 'Not saved: reload the page' : saveState === 'saving' ? 'Saving…' : saveState === 'error' ? 'Not saved, retrying' : saveState === 'unsaved' ? 'Unsaved changes' : 'Saved'}
                    </span>
                    <div ref={versionsRef} style={{ position: 'relative' }}>
                        <button type="button" onClick={openVersions} aria-expanded={versionsOpen} title="Earlier versions of this design"
                            style={{ fontSize: 11, color: '#AEB8C8', background: 'transparent', border: '1px solid #303747', borderRadius: 6, padding: '2px 8px', cursor: 'pointer' }}>
                            Versions
                        </button>
                        {versionsOpen && (
                            <div role="dialog" aria-label="Earlier versions" style={{ position: 'absolute', top: '100%', left: 0, marginTop: 6, zIndex: 60, width: 260, maxHeight: 320, overflowY: 'auto', background: '#151A24', border: '1px solid #303747', borderRadius: 10, padding: 8, boxShadow: '0 12px 32px rgba(0,0,0,.45)', whiteSpace: 'normal' }}>
                                {versions === null && <p style={{ margin: 6, fontSize: 11, color: '#AEB8C8' }}>Loading…</p>}
                                {versions && versions.length === 0 && <p style={{ margin: 6, fontSize: 11, color: '#AEB8C8' }}>No earlier versions yet. One is kept each time this design is saved over, at most every 10 minutes.</p>}
                                {versions && versions.map(version => (
                                    <button key={version.id} type="button" onClick={() => restoreVersion(version)}
                                        style={{ display: 'flex', width: '100%', justifyContent: 'space-between', gap: 8, padding: '7px 8px', border: 0, borderRadius: 6, background: 'transparent', color: '#E6EAF2', fontSize: 11.5, cursor: 'pointer', textAlign: 'left' }}>
                                        <span>{new Date(version.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                                        <span style={{ color: '#8A94A6' }}>{version.slide_count > 1 ? `${version.slide_count} slides · ` : ''}{version.layer_count} layers</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                </div>

                {/* Center: Format Dropdown */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, width: 210, minWidth: 0, whiteSpace: 'nowrap' }}>
                    <div style={{ position: 'relative', width: '100%', minWidth: 0 }}>
                        <button
                            type="button"
                            onClick={() => setFormatDropdownOpen(o => !o)}
                            style={{
                                display: 'flex',
                                width: '100%',
                                minWidth: 0,
                                maxWidth: '100%',
                                alignItems: 'center',
                                gap: 7,
                                padding: '6px 8px',
                                borderRadius: 8,
                                border: '1px solid #E2E8F0',
                                background: '#F8FAFC',
                                color: '#0F172A',
                                fontSize: 12.5,
                                fontWeight: 600,
                                cursor: 'pointer',
                                transition: 'all 0.15s ease',
                            }}
                        >
                            <Crop size={14} color="#0B7C91" />
                            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentFormat.label}</span>
                            <ChevronDown size={13} color="#64748B" />
                        </button>

                        {formatDropdownOpen && (
                            <div style={{
                                position: 'absolute',
                                top: 'calc(100% + 6px)',
                                left: '50%',
                                transform: 'translateX(-50%)',
                                zIndex: 120,
                                width: 300,
                                maxWidth: 'calc(100vw - 24px)',
                                maxHeight: 'min(70vh, 520px)',
                                overflowY: 'auto',
                                boxSizing: 'border-box',
                                background: '#FFFFFF',
                                borderRadius: 10,
                                border: '1px solid #E2E8F0',
                                boxShadow: '0 12px 32px rgba(15, 23, 42, 0.12)',
                                padding: 6,
                            }}>
                                <div style={{ padding: '4px 8px 6px', fontSize: 10, fontFamily: 'var(--f-mono, monospace)', color: '#64748B', textTransform: 'uppercase', letterSpacing: '0.1em' }}>
                                    Preset Formats
                                </div>
                                {FORMAT_PRESETS.map(fmt => (
                                    <div
                                        key={fmt.id}
                                        onClick={() => {
                                            setSelectedFormat(fmt.id);
                                            setFormatDropdownOpen(false);
                                        }}
                                        style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'space-between',
                                            gap: 8,
                                            minWidth: 0,
                                            padding: '7px 10px',
                                            borderRadius: 6,
                                            cursor: 'pointer',
                                            background: selectedFormat === fmt.id ? '#F0F9FB' : 'transparent',
                                            color: selectedFormat === fmt.id ? '#0B7C91' : '#0F172A',
                                            fontWeight: selectedFormat === fmt.id ? 600 : 500,
                                            fontSize: 12,
                                        }}
                                    >
                                        <span title={fmt.label} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fmt.label}</span>
                                        <span style={{ flex: 'none', marginLeft: 10, fontSize: 10.5, color: '#64748B', fontFamily: 'var(--f-mono, monospace)', whiteSpace: 'nowrap' }}>
                                            {fmt.res}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </div>

                {/* Right: Actions (Undo, Redo, Variations, Project Export, Export Sizes) */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', gap: 2 }}>
                        <button
                            type="button"
                            onClick={handleUndo}
                            disabled={undoStack.length === 0}
                            style={{
                                width: 30,
                                height: 30,
                                borderRadius: 6,
                                background: '#FFFFFF',
                                border: '1px solid #E2E8F0',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: undoStack.length > 0 ? '#0F172A' : '#CBD5E1',
                                cursor: undoStack.length > 0 ? 'pointer' : 'default',
                            }}
                            title="Undo"
                        >
                            <Undo size={13} />
                        </button>
                        <button
                            type="button"
                            onClick={handleRedo}
                            disabled={redoStack.length === 0}
                            style={{
                                width: 30,
                                height: 30,
                                borderRadius: 6,
                                background: '#FFFFFF',
                                border: '1px solid #E2E8F0',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: redoStack.length > 0 ? '#0F172A' : '#CBD5E1',
                                cursor: redoStack.length > 0 ? 'pointer' : 'default',
                            }}
                            title="Redo"
                        >
                            <Redo size={13} />
                        </button>
                    </div>

                    <button
                        type="button"
                        onClick={toggleVariations}
                        title="Show creative variations"
                        aria-label="Creative variations"
                        style={{
                            height: 32,
                            padding: '0 12px',
                            borderRadius: 6,
                            background: showVariationsTray ? '#F0F9FB' : '#FFFFFF',
                            border: showVariationsTray ? '1px solid #0B7C91' : '1px solid #E2E8F0',
                            color: showVariationsTray ? '#0B7C91' : '#475569',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                        }}
                    >
                        <Sparkles size={13} color="#0B7C91" />
                        <span>4</span>
                    </button>

                    <button
                        type="button"
                        onClick={handleSaveToTimeline}
                        title="Export this design to the project timeline"
                        aria-label="Export design to project"
                        style={{
                            height: 32,
                            padding: '0 12px',
                            borderRadius: 6,
                            background: '#0F172A',
                            color: '#FFFFFF',
                            border: 'none',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                        }}
                    >
                        <Save size={13} />
                        <span>Export to project</span>
                    </button>

                    <button
                        type="button"
                        onClick={handleSaveAsMotionScene}
                        style={{
                            height: 32,
                            padding: '0 12px',
                            borderRadius: 6,
                            background: '#0F172A',
                            color: '#00E5FF',
                            border: '1px solid rgba(0,229,255,0.3)',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                        }}
                        title="Save as animated scene · Converts layers into a motion composition"
                        aria-label="Save as animated scene"
                    >
                        <Film size={13} color="#00E5FF" />
                    </button>

                    <div ref={downloadMenuRef} style={{ position: 'relative', flexShrink: 0 }}>
                    <button
                        type="button"
                        onClick={() => setDownloadMenuOpen(open => !open)}
                        title="Download"
                        aria-label="Download"
                        aria-haspopup="menu"
                        aria-expanded={downloadMenuOpen}
                        style={{
                            height: 32,
                            padding: '0 14px',
                            borderRadius: 6,
                            background: '#0B7C91',
                            color: '#FFFFFF',
                            border: 'none',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                        }}
                    >
                        <Download size={13} />
                    </button>
                    {downloadMenuOpen && (
                        <div role="menu" aria-label="Download"
                            style={{ position: 'absolute', right: 0, top: 38, zIndex: 60, minWidth: 220, background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: 10, boxShadow: '0 12px 32px rgba(15,23,42,0.18)', padding: 6 }}>
                            {[
                                { id: 'png', label: 'This slide · PNG', run: () => handleExportCurrent('image/png') },
                                { id: 'jpg', label: 'This slide · JPG', run: () => handleExportCurrent('image/jpeg') },
                                ...(pages.length > 1 ? [
                                    { id: 'zip', label: `All ${pages.length} slides · PNG (ZIP)`, run: () => { setDownloadMenuOpen(false); handleExportSlides('zip'); } },
                                    { id: 'pdf', label: `All ${pages.length} slides · PDF`, run: () => { setDownloadMenuOpen(false); handleExportSlides('pdf'); } },
                                ] : []),
                            ].map(item => (
                                <button key={item.id} type="button" role="menuitem" onClick={item.run} disabled={!!slideExport}
                                    style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', border: 'none', background: 'transparent', borderRadius: 6, color: '#0F172A', fontSize: 12, cursor: 'pointer' }}>
                                    {item.label}
                                </button>
                            ))}
                        </div>
                    )}
                    </div>
                </div>
            </header>

            {/* Core Studio Workspace: Grid 3-Columns (Height fills remainder of 100vh) */}
            <div style={{
                flex: 1,
                minHeight: 0,
                display: 'grid',
                gridTemplateColumns: 'auto 1fr 320px',
                overflow: 'hidden',
                background: '#0E121A',
            }}>
                {/* 1. Left Panel: 2-Tier Slim Rail + Expandable Layers/Assets Drawer */}
                <LayersAndAssetsPanel
                    layers={layers}
                    setLayers={setLayers}
                    onReorderLayers={handleReorderLayers}
                    onBeforeLayerChange={pushUndo}
                    onDuplicateLayer={handleDuplicateLayer}
                    onCopyLayer={handleCopyLayer}
                    onPasteLayer={handlePasteLayer}
                    canPasteLayer={!!layerClipboard}
                    onMoveLayerUp={handleBringForward}
                    onMoveLayerDown={handleSendBackward}
                    selectedLayerIds={selectedLayerIds}
                    setSelectedLayerIds={(ids) => {
                        setSelectedLayerIds(ids);
                        setSelectedLayerId(ids[0] || null);
                    }}
                    onInsertComponent={handleInsertComponent}
                    mediaAssets={studioMediaAssets}
                    onAddAssetToCanvas={handleAddAssetToCanvas}
                    onDeleteMediaAsset={handleDeleteStudioMediaAsset}
                    brandKit={brandKit}
                    setBrandKit={setBrandKit}
                    onApplyBrandKit={handleApplyBrandKit}
                    onUploadAssetClick={() => assetInputRef.current?.click()}
                    customComponents={customComponents}
                    onDeleteCustomComponent={handleDeleteCustomComponent}
                    onAddBackground={handleAddBackground}
                    activeTab={leftRailTab}
                    setActiveTab={setLeftRailTab}
                />

                {/* 2. Center Stage: Toolbar, Infinite Artboard Canvas, Breadcrumbs, Floating Copilot */}
                <div style={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: '100%',
                    minHeight: 0,
                    minWidth: 0,
                    position: 'relative',
                    overflow: 'hidden',
                    boxSizing: 'border-box',
                    borderLeft: '1px solid #E2E8F0',
                    borderRight: '1px solid #E2E8F0',
                }} className="ds-center-stage">
                    {/* Top Canvas Toolbar */}
                    <CanvasToolbar
                        activeTool={activeTool}
                        setActiveTool={setActiveTool}
                        selectedLayersCount={selectedLayerIds.length}
                        onExecuteBoolean={handleExecuteBoolean}
                        onGroupSelected={handleGroupSelected}
                        onUngroupSelected={handleUngroupSelected}
                        canUngroupSelected={canUngroupSelected}
                        snapToGrid={snapEnabled}
                        setSnapToGrid={setSnapEnabled}
                        showGuides={showGuides}
                        setShowGuides={setShowGuides}
                        zoom={zoom}
                        setZoom={setZoom}
                        onUploadImageClick={() => cutoutInputRef.current?.click()}
                    />

                    {/* Interactive Vector Canvas */}
                    <InteractiveVectorCanvas
                        layers={layers}
                        setLayers={setLayers}
                        selectedLayerIds={selectedLayerIds}
                        setSelectedLayerIds={(ids) => {
                            setSelectedLayerIds(ids);
                            setSelectedLayerId(ids[0] || null);
                        }}
                        activeTool={activeTool}
                        setActiveTool={setActiveTool}
                        canvasWidth={currentFormat.w}
                        canvasHeight={currentFormat.h}
                        zoom={zoom}
                        setZoom={setZoom}
                        snapToGrid={snapEnabled}
                        showGuides={showGuides}
                        onContextMenu={(ctx) => setContextMenu(ctx)}
                        onUpdateLayer={handleUpdateLayer}
                        onAddLayer={handleAddLayer}
                        canvasRef={canvasContainerRef}
                    />

                    {cutoutRefiner && (
                        <CutoutRefiner
                            originalSrc={cutoutRefiner.originalSrc}
                            maskSrc={cutoutRefiner.maskSrc}
                            width={cutoutRefiner.w}
                            height={cutoutRefiner.h}
                            onApply={handleApplyCutoutRefiner}
                            onClose={() => setCutoutRefiner(null)}
                        />
                    )}
                    <SlideStrip
                        pages={withActiveLayers(pages, activePageId, layers)}
                        activeId={activePageId}
                        onSelect={handleSelectPage}
                        onAdd={handleAddPage}
                        onDuplicate={handleDuplicatePage}
                        onRemove={handleRemovePage}
                        selectedIds={selectedPageIds}
                        onMove={handleMovePage}
                        renderThumb={(page) => <VariationPreview layers={page.layers} format={currentFormat} />}
                        onExport={handleExportSlides}
                        exporting={slideExport}
                        maxPages={MAX_PAGES}
                    />

                    {/* Bottom Breadcrumb Bar (Image 5 Inspiration) */}
                    <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '6px 14px',
                        background: '#FFFFFF',
                        borderTop: '1px solid #E2E8F0',
                        fontSize: '11px',
                        color: '#64748B',
                        flexShrink: 0,
                        zIndex: 20,
                    }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontWeight: 600, color: '#0F172A' }}>Artboard</span>
                            <span>/</span>
                            <span>{currentFormat.label}</span>
                            {selectedLayerId && (
                                <>
                                    <span>/</span>
                                    <span style={{ color: '#0B7C91', fontWeight: 600 }}>
                                        {selectedLayer.name || selectedLayerId}
                                    </span>
                                </>
                            )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            <span>{currentFormat.w} × {currentFormat.h}</span>
                            <span>{Math.round(zoom * 100)}%</span>
                        </div>
                    </div>


                    {/* Slide-Up Creative Directions Variations Tray */}
                    {showVariationsTray && (
                        <div style={{
                            position: 'absolute',
                            bottom: 31,
                            left: 0,
                            right: 0,
                            height: 146,
                            background: 'rgba(255, 255, 255, 0.96)',
                            backdropFilter: 'blur(12px)',
                            borderTop: '1px solid #CBD5E1',
                            boxShadow: '0 -8px 24px rgba(15, 23, 42, 0.08)',
                            padding: '10px 16px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                            zIndex: 55,
                        }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <Sparkles size={14} color="#0B7C91" />
                                    <span style={{ fontWeight: 700, fontSize: 12.5, color: '#0F172A' }}>
                                        Creative Directions
                                    </span>
                                    <span style={{ fontSize: 11, color: '#64748B' }}>
                                        {aiVariations ? 'AI directions of your design' : 'Instant variations of your design'} · click to apply, one undo
                                    </span>
                                    {variationsNote && <span role="status" style={{ fontSize: 11, color: '#B45309' }}>{variationsNote}</span>}
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                    <button
                                        type="button"
                                        onClick={regenerateVariations}
                                        disabled={variationsBusy}
                                        title="Ask the AI for four new art directions of this design"
                                        style={{ background: 'none', border: 'none', color: '#0B7C91', fontSize: 11.5, fontWeight: 600, cursor: variationsBusy ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 4, opacity: variationsBusy ? 0.6 : 1 }}
                                    >
                                        <RefreshCw size={12} style={variationsBusy ? { animation: 'spin 1s linear infinite' } : undefined} />
                                        {variationsBusy ? 'Generating…' : 'Regenerate'}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setShowVariationsTray(false)}
                                        style={{ background: 'none', border: 'none', color: '#64748B', cursor: 'pointer', padding: 2 }}
                                    >
                                        <X size={15} />
                                    </button>
                                </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, flex: 1, minHeight: 0 }}>
                                {trayVariations.length === 0 && (
                                    <div style={{ gridColumn: '1 / -1', fontSize: 12, color: '#64748B', alignSelf: 'center' }}>Add something to the canvas first: variations restyle what is there.</div>
                                )}
                                {trayVariations.map((dir, idx) => (
                                    <button
                                        type="button"
                                        key={dir.id || idx}
                                        onClick={() => applyDirection(dir)}
                                        title={`Apply ${dir.title}`}
                                        style={{
                                            border: '1px solid #E2E8F0', borderRadius: 8, padding: 6, background: '#FFFFFF', cursor: 'pointer',
                                            display: 'flex', flexDirection: 'column', gap: 4, minHeight: 0, textAlign: 'left',
                                        }}
                                        onMouseEnter={(e) => e.currentTarget.style.borderColor = '#0B7C91'}
                                        onMouseLeave={(e) => e.currentTarget.style.borderColor = '#E2E8F0'}
                                    >
                                        <VariationPreview layers={dir.layers} format={currentFormat} />
                                        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                            <span style={{ fontSize: 11, fontWeight: 600, color: '#0F172A', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir.title}</span>
                                            <span style={{ fontSize: 9.5, color: '#64748B', flexShrink: 0 }}>{dir.source === 'ai' ? 'AI' : dir.style}</span>
                                        </span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                {/* 3. Right Panel: ROKA | Properties. Both stay mounted so a running
                    ROKA request and the chat history survive switching tabs. */}
                <aside style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, overflow: 'hidden', background: '#FFFFFF' }}>
                    <div role="tablist" aria-label="Right panel" style={{ display: 'flex', flexShrink: 0, borderLeft: '1px solid #E2E8F0', borderBottom: '1px solid #E2E8F0', background: '#FFFFFF' }}>
                        {[
                            { id: 'roka', label: 'ROKA', dot: rokaUnread, dotLabel: 'New reply from ROKA' },
                            { id: 'properties', label: 'Properties', dot: rightTab === 'roka' && selectedLayerIds.length > 0, dotLabel: 'A layer is selected' },
                        ].map(tab => (
                            <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                id={`ds-right-tab-${tab.id}`}
                                aria-selected={rightTab === tab.id}
                                aria-controls={`ds-right-panel-${tab.id}`}
                                onClick={() => openRightTab(tab.id)}
                                style={{
                                    flex: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                                    height: 40, padding: '0 10px', border: 0, background: 'transparent', cursor: 'pointer',
                                    fontSize: 12.5, fontWeight: rightTab === tab.id ? 700 : 500,
                                    color: rightTab === tab.id ? '#0B7C91' : '#64748B',
                                    boxShadow: rightTab === tab.id ? 'inset 0 -2px 0 #0B7C91' : 'none',
                                }}
                            >
                                {tab.id === 'roka' && <RokaMark state="listening" size={16} />}
                                {tab.label}
                                {tab.dot && <span role="img" aria-label={tab.dotLabel} title={tab.dotLabel} style={{ width: 7, height: 7, borderRadius: '50%', background: '#08BDD1' }} />}
                            </button>
                        ))}
                    </div>
                    <div id="ds-right-panel-roka" role="tabpanel" aria-labelledby="ds-right-tab-roka" hidden={rightTab !== 'roka'} style={{ flex: 1, minHeight: 0, display: rightTab === 'roka' ? 'flex' : 'none', flexDirection: 'column' }}>
                        <DesignStudioAiDirector
                            initialPrompt={rokaPrompt}
                            platformRunId={rokaRunId}
                            platformStepId={rokaStepId}
                            onInitialPromptConsumed={consumeRokaPrompt}
                            projectId={projectId}
                            layers={layers}
                            setLayers={setLayers}
                            selectedLayerIds={selectedLayerIds}
                            setSelectedLayerIds={setSelectedLayerIds}
                            onDirectionApply={applyDirection}
                            onRemoveBackground={handleToggleBackgroundRemoval}
                            onSaveAsMotionScene={handleSaveAsMotionScene}
                            setDirections={setDirections}
                            directions={directions}
                            selectedFormat={selectedFormat}
                            setSelectedFormat={setSelectedFormat}
                            setShowVariationsTray={setShowVariationsTray}
                            setBriefText={setBriefText}
                            showToast={showToast}
                            onSaveToTimeline={handleSaveToTimeline}
                            onDesignResult={handleDesignResult}
                            pushUndo={pushUndo}
                            format={currentFormat}
                            brandKit={brandKit}
                            mediaAssets={studioMediaAssets}
                            onAddMediaAsset={(asset) => setStudioMediaAssets(prev => prev.some(item => item.id === asset.id) ? prev : [...prev, asset])}
                            capturePreview={captureDesignPreview}
                            captureSlide={captureSlide}
                            customComponents={customComponents}
                            docked
                            onAssistantReply={handleRokaReply}
                            initialPromptFromEditor={rokaSource === 'editor'}
                            onGenerateCarousel={handleGenerateCarousel}
                            existingSlides={pages.length}
                            designHasContent={withActiveLayers(pages, activePageId, layers).some(p => hasCanvasContent(p.layers))}
                            getSlides={livePages}
                            onEditAllSlides={handleEditAllSlides}
                        />
                    </div>
                    <div id="ds-right-panel-properties" role="tabpanel" aria-labelledby="ds-right-tab-properties" hidden={rightTab !== 'properties'} style={{ flex: 1, minHeight: 0, display: rightTab === 'properties' ? 'block' : 'none' }}>
                        <PropertiesInspector
                            selectedLayers={layers.filter(l => selectedLayerIds.includes(l.id))}
                            canvasBackground={layers.find(l => l.type === 'bg' || l.id === 'background') || null}
                            onAddBackground={handleAddBackground}
                            onUpdateLayer={handleUpdateLayer}
                            onAlign={handleAlignLayers}
                            onDistribute={handleDistributeLayers}
                            onCreateComponent={handleCreateMasterComponent}
                            onToggleBackgroundRemoval={handleToggleBackgroundRemoval}
                            onRefineCutout={handleOpenCutoutRefiner}
                            currentFormat={currentFormat}
                            selectedFormat={selectedFormat}
                            setSelectedFormat={setSelectedFormat}
                            formatPresets={FORMAT_PRESETS}
                            onExportSizes={handleExportSizes}
                        />
                    </div>
                </aside>
            </div>


            {/* Right-Click Figma-Style Canvas Context Menu */}
            {contextMenu && (
                <div
                    style={{
                        position: 'fixed',
                        left: contextMenu.x,
                        top: contextMenu.y,
                        zIndex: 9999,
                        minWidth: 220,
                        background: '#FFFFFF',
                        borderRadius: 10,
                        border: '1px solid rgba(16, 21, 29, 0.12)',
                        boxShadow: '0 12px 32px rgba(16, 21, 29, 0.16), 0 2px 6px rgba(16, 21, 29, 0.08)',
                        padding: 6,
                        fontFamily: 'var(--f-sans, "Geist", sans-serif)',
                        fontSize: 12.5,
                        color: '#10151D',
                        userSelect: 'none',
                    }}
                    onClick={(e) => e.stopPropagation()}
                >
                    {contextMenu.layerId && contextMenu.layerId !== 'background' ? (
                        <>
                            <div style={{
                                padding: '4px 8px 6px',
                                fontSize: 10,
                                fontFamily: 'var(--f-mono, "JetBrains Mono", monospace)',
                                color: '#5F6876',
                                letterSpacing: '0.12em',
                                textTransform: 'uppercase',
                                borderBottom: '1px solid rgba(16, 21, 29, 0.08)',
                                marginBottom: 4,
                            }}>
                                Layer · {(layers.find(l => l.id === contextMenu.layerId)?.name || 'Element').toUpperCase()}
                            </div>

                            <div
                                onClick={() => { handleDuplicateLayer(contextMenu.layerId); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Copy size={13} /> Duplicate</span>
                                <span style={{ fontSize: 10, color: '#5F6876', fontFamily: 'var(--f-mono, monospace)' }}>Cmd+D</span>
                            </div>

                            <div
                                onClick={() => { handleBringForward(contextMenu.layerId); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ArrowUp size={13} /> Bring Forward</span>
                                <span style={{ fontSize: 10, color: '#5F6876', fontFamily: 'var(--f-mono, monospace)' }}>Cmd+]</span>
                            </div>

                            <div
                                onClick={() => { handleBringToFront(contextMenu.layerId); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ChevronsUp size={13} /> Bring to Front</span>
                            </div>

                            <div
                                onClick={() => { handleSendBackward(contextMenu.layerId); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ArrowDown size={13} /> Send Backward</span>
                                <span style={{ fontSize: 10, color: '#5F6876', fontFamily: 'var(--f-mono, monospace)' }}>Cmd+[</span>
                            </div>

                            <div
                                onClick={() => { handleSendToBack(contextMenu.layerId); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><ChevronsDown size={13} /> Send to Back</span>
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            <div
                                onClick={() => {
                                    pushUndo();
                                    setLayers(prev => prev.map(l => l.id === contextMenu.layerId ? { ...l, locked: !l.locked } : l));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                {layers.find(l => l.id === contextMenu.layerId)?.locked ? <Unlock size={13} /> : <Lock size={13} />}
                                {layers.find(l => l.id === contextMenu.layerId)?.locked ? 'Unlock Layer' : 'Lock Layer'}
                            </div>

                            <div
                                onClick={() => {
                                    pushUndo();
                                    setLayers(prev => prev.map(l => l.id === contextMenu.layerId ? { ...l, visible: !l.visible } : l));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                {layers.find(l => l.id === contextMenu.layerId)?.visible ? <EyeOff size={13} /> : <Eye size={13} />}
                                {layers.find(l => l.id === contextMenu.layerId)?.visible ? 'Hide Layer' : 'Show Layer'}
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            {(() => {
                                const layer = layers.find(l => l.id === contextMenu.layerId);
                                if (layer && (layer.type === 'image' || layer.src || layer.id === 'subject')) {
                                    return (
                                        <div
                                            onClick={() => {
                                                handleToggleBackgroundRemoval(contextMenu.layerId);
                                                setContextMenu(null);
                                            }}
                                            style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                            onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                            onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                                        >
                                            <Sparkles size={13} color="#0B7C91" />
                                            <span>{layer.backgroundRemoved ? 'Restore Background' : 'Remove Background'}</span>
                                        </div>
                                    );
                                }
                                return null;
                            })()}

                            <div
                                onClick={() => {
                                    handleCreateMasterComponent(layers.find(l => l.id === contextMenu.layerId));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Layers size={13} color="#0B7C91" />
                                <span>Create Master Component</span>
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            <div
                                onClick={() => {
                                    pushUndo();
                                    setLayers(prev => prev.filter(l => l.id !== contextMenu.layerId));
                                    setSelectedLayerIds(prev => prev.filter(id => id !== contextMenu.layerId));
                                    if (selectedLayerId === contextMenu.layerId) setSelectedLayerId(null);
                                    setContextMenu(null);
                                    showToast('Layer deleted');
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', color: '#D9383A' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#FDF2F2'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Trash2 size={13} /> Delete Layer</span>
                                <span style={{ fontSize: 10, color: '#D9383A', fontFamily: 'var(--f-mono, monospace)' }}>Del</span>
                            </div>
                        </>
                    ) : (
                        <>
                            <div style={{
                                padding: '4px 8px 6px',
                                fontSize: 10,
                                fontFamily: 'var(--f-mono, "JetBrains Mono", monospace)',
                                color: '#5F6876',
                                letterSpacing: '0.12em',
                                textTransform: 'uppercase',
                                borderBottom: '1px solid rgba(16, 21, 29, 0.08)',
                                marginBottom: 4,
                            }}>
                                Canvas Actions
                            </div>

                            {!layers.some(l => l.id === 'background' || l.type === 'bg') && (
                                <div
                                    onClick={() => { handleAddBackground(); setContextMenu(null); }}
                                    style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                    onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                                >
                                    <Square size={13} color="#00E5FF" /> Add Background Layer
                                </div>
                            )}

                            {!layers.some(l => l.id === 'background' || l.type === 'bg') && (
                                <div
                                    onClick={() => { handleAddBackground(); setContextMenu(null); }}
                                    style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                    onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                    onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                                >
                                    <Square size={13} color="#00E5FF" /> Add Background Layer
                                </div>
                            )}

                            <div
                                onClick={() => { handleAddText(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Type size={13} color="#0B7C91" /> Add Text Layer
                            </div>

                            <div
                                onClick={() => { handleAddRect(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Square size={13} color="#5F6876" /> Add Rectangle
                            </div>

                            <div
                                onClick={() => { handleAddCircle(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Circle size={13} color="#5F6876" /> Add Circle
                            </div>

                            <div
                                onClick={() => { handleAddStar(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Star size={13} color="#5F6876" /> Add Star
                            </div>

                            <div
                                onClick={() => { handleAddLine(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <PenTool size={13} color="#5F6876" /> Add Line Divider
                            </div>

                            <div
                                onClick={() => { handleAddBadge(); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Sliders size={13} color="#5F6876" /> Add Badge Pill
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            <div
                                onClick={() => {
                                    pushUndo();
                                    setLayers(prev => prev.map(l => l.id === contextMenu.layerId ? { ...l, locked: !l.locked } : l));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                {layers.find(l => l.id === contextMenu.layerId)?.locked ? <Unlock size={13} /> : <Lock size={13} />}
                                {layers.find(l => l.id === contextMenu.layerId)?.locked ? 'Unlock Layer' : 'Lock Layer'}
                            </div>

                            <div
                                onClick={() => {
                                    pushUndo();
                                    setLayers(prev => prev.map(l => l.id === contextMenu.layerId ? { ...l, visible: !l.visible } : l));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                {layers.find(l => l.id === contextMenu.layerId)?.visible ? <EyeOff size={13} /> : <Eye size={13} />}
                                {layers.find(l => l.id === contextMenu.layerId)?.visible ? 'Hide Layer' : 'Show Layer'}
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            {(() => {
                                const layer = layers.find(l => l.id === contextMenu.layerId);
                                if (layer && (layer.type === 'image' || layer.src || layer.id === 'subject')) {
                                    return (
                                        <div
                                            onClick={() => {
                                                handleToggleBackgroundRemoval(contextMenu.layerId);
                                                setContextMenu(null);
                                            }}
                                            style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                            onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                            onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                                        >
                                            <Sparkles size={13} color="#0B7C91" />
                                            <span>{layer.backgroundRemoved ? 'Restore Background' : 'Remove Background'}</span>
                                        </div>
                                    );
                                }
                                return null;
                            })()}

                            <div
                                onClick={() => {
                                    handleCreateMasterComponent(layers.find(l => l.id === contextMenu.layerId));
                                    setContextMenu(null);
                                }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Layers size={13} color="#0B7C91" />
                                <span>Create Master Component</span>
                            </div>

                            <div style={{ height: 1, background: 'rgba(16, 21, 29, 0.08)', margin: '4px 0' }} />

                            <div
                                onClick={() => { setAssetDrawerOpen(true); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <FolderOpen size={13} color="#0B7C91" /> Import Asset / Image...
                            </div>

                            <div
                                onClick={() => { setBrandKitModalOpen(true); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Palette size={13} color="#0B7C91" /> Brand Kit Settings...
                            </div>

                            <div
                                onClick={() => { setSafeAreasEnabled(s => !s); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <CheckCircle2 size={13} color={safeAreasEnabled ? '#0F7A52' : '#5F6876'} />
                                {safeAreasEnabled ? 'Disable Safe Areas' : 'Enable Safe Areas'}
                            </div>

                            <div
                                onClick={() => { setZoomLevel(100); setContextMenu(null); }}
                                style={{ padding: '6px 10px', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
                                onMouseEnter={(e) => e.currentTarget.style.background = '#F0F4F8'}
                                onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}
                            >
                                <Maximize2 size={13} /> Reset Zoom (100%)
                            </div>
                        </>
                    )}
                </div>
            )}

            {/* Asset & Media Import Drawer Modal */}
            {assetDrawerOpen && (
                <div
                    style={{
                        position: 'fixed',
                        inset: 0,
                        zIndex: 9998,
                        background: 'rgba(16, 21, 29, 0.45)',
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}
                    onClick={() => setAssetDrawerOpen(false)}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            width: 660,
                            maxWidth: '92vw',
                            maxHeight: '85vh',
                            background: '#FFFFFF',
                            borderRadius: 16,
                            padding: 24,
                            boxShadow: '0 24px 64px rgba(16, 21, 29, 0.25)',
                            display: 'flex',
                            flexDirection: 'column',
                            overflow: 'hidden',
                        }}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
                            <div>
                                <h2 style={{
                                    margin: 0,
                                    fontFamily: 'var(--f-display, "Plus Jakarta Sans", sans-serif)',
                                    fontWeight: 700,
                                    fontSize: 18,
                                    color: '#10151D',
                                }}>
                                    Assets & Media Bin
                                </h2>
                                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#5F6876' }}>
                                    Import images into this design project. Studio media stays separate from Video Editor media.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setAssetDrawerOpen(false)}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#5F6876', padding: 4 }}
                            >
                                <X size={20} />
                            </button>
                        </div>

                        {/* Tab switch: Upload vs Studio Media */}
                        <div style={{ display: 'flex', gap: 8, borderBottom: '1px solid rgba(16, 21, 29, 0.08)', paddingBottom: 10, marginBottom: 16 }}>
                            <button
                                type="button"
                                onClick={() => setAssetDrawerTab('upload')}
                                style={{
                                    padding: '6px 14px',
                                    borderRadius: 8,
                                    border: 'none',
                                    background: assetDrawerTab === 'upload' ? '#F0F9FB' : 'transparent',
                                    color: assetDrawerTab === 'upload' ? '#0B7C91' : '#5F6876',
                                    fontSize: 13,
                                    fontWeight: assetDrawerTab === 'upload' ? 600 : 500,
                                    cursor: 'pointer',
                                }}
                            >
                                Upload Image
                            </button>
                            <button
                                type="button"
                                onClick={() => setAssetDrawerTab('studio')}
                                style={{
                                    padding: '6px 14px',
                                    borderRadius: 8,
                                    border: 'none',
                                    background: assetDrawerTab === 'studio' ? '#F0F9FB' : 'transparent',
                                    color: assetDrawerTab === 'studio' ? '#0B7C91' : '#5F6876',
                                    fontSize: 13,
                                    fontWeight: assetDrawerTab === 'studio' ? 600 : 500,
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                }}
                            >
                                Studio Media ({studioMediaAssets.length})
                            </button>
                        </div>

                        {/* Tab 1: Upload */}
                        {assetDrawerTab === 'upload' && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                                <div
                                    onClick={() => assetInputRef.current?.click()}
                                    style={{
                                        border: '2px dashed rgba(11, 124, 145, 0.35)',
                                        borderRadius: 12,
                                        padding: '40px 20px',
                                        background: '#F9FAFB',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        cursor: 'pointer',
                                        textAlign: 'center',
                                        gap: 10,
                                    }}
                                >
                                    <UploadCloud size={38} color="#0B7C91" />
                                    <div>
                                        <div style={{ fontWeight: 600, fontSize: 14, color: '#10151D' }}>
                                            Click to browse, or drag & drop files here
                                        </div>
                                        <div style={{ fontSize: 12, color: '#5F6876', marginTop: 4 }}>
                                            Supports PNG, JPG, SVG, WebP with transparency
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}

                        {/* Tab 2: This design project's media */}
                        {assetDrawerTab === 'studio' && (
                            <div style={{ overflowY: 'auto', maxHeight: 380, display: 'flex', flexDirection: 'column', gap: 10 }}>
                                {studioMediaAssets.length === 0 ? (
                                    <div style={{ textAlign: 'center', padding: '40px 20px', color: '#5F6876' }}>
                                        <Film size={32} color="#5F6876" style={{ margin: '0 auto 10px' }} />
                                        <div style={{ fontSize: 13, fontWeight: 500 }}>No images in this Studio project yet</div>
                                        <div style={{ fontSize: 12, marginTop: 4 }}>Upload images here. This media bin is separate from the Video Editor.</div>
                                    </div>
                                ) : (
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
                                        {studioMediaAssets.map((asset, idx) => (
                                            <div
                                                key={asset.id || idx}
                                                style={{
                                                    border: '1px solid rgba(16, 21, 29, 0.1)',
                                                    borderRadius: 10,
                                                    overflow: 'hidden',
                                                    background: '#FFFFFF',
                                                    display: 'flex',
                                                    flexDirection: 'column',
                                                }}
                                            >
                                                <div style={{
                                                    height: 96,
                                                    background: '#10151D',
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                    position: 'relative',
                                                    overflow: 'hidden',
                                                }}>
                                                    {asset.thumbnailUrl || asset.url ? (
                                                        <img
                                                            src={asset.thumbnailUrl || asset.url}
                                                            alt={asset.name}
                                                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                                                        />
                                                    ) : (
                                                        <Film size={26} color="#FFFFFF" />
                                                    )}
                                                    <span style={{
                                                        position: 'absolute',
                                                        bottom: 4,
                                                        left: 4,
                                                        padding: '2px 5px',
                                                        borderRadius: 4,
                                                        background: 'rgba(0,0,0,0.6)',
                                                        color: '#FFFFFF',
                                                        fontSize: 9,
                                                        fontFamily: 'var(--f-mono, monospace)',
                                                    }}>
                                                        {asset.type || 'VIDEO'}
                                                    </span>
                                                </div>
                                                <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                                                    <div style={{ fontSize: 12, fontWeight: 600, color: '#10151D', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                        {asset.name || `Asset ${idx + 1}`}
                                                    </div>
                                                    <div style={{ display: 'flex', gap: 6 }}>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleAddAssetToCanvas(asset, asset.name)}
                                                            style={{ flex: 1, padding: '6px 8px', borderRadius: 6, background: '#0B7C91', color: '#FFFFFF', border: 'none', fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}
                                                        >
                                                            Add to Canvas
                                                        </button>
                                                        <button
                                                            type="button"
                                                            aria-label={`Remove ${asset.name || 'image'} from Studio media`}
                                                            title="Remove from Studio media"
                                                            onClick={() => handleDeleteStudioMediaAsset(asset.id)}
                                                            style={{ padding: '6px 8px', borderRadius: 6, background: '#FEF2F2', color: '#B91C1C', border: 'none', cursor: 'pointer' }}
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Visual Brand Kit Panel Modal */}
            {brandKitModalOpen && (
                <div
                    style={{
                        position: 'fixed',
                        inset: 0,
                        zIndex: 9998,
                        background: 'rgba(16, 21, 29, 0.45)',
                        backdropFilter: 'blur(4px)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                    }}
                    onClick={() => setBrandKitModalOpen(false)}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            width: 600,
                            maxWidth: '92vw',
                            maxHeight: '90vh',
                            background: '#FFFFFF',
                            borderRadius: 16,
                            padding: 24,
                            boxShadow: '0 24px 64px rgba(16, 21, 29, 0.25)',
                            display: 'flex',
                            flexDirection: 'column',
                            overflowY: 'auto',
                            gap: 18,
                        }}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <div>
                                <h2 style={{
                                    margin: 0,
                                    fontFamily: 'var(--f-display, "Plus Jakarta Sans", sans-serif)',
                                    fontWeight: 700,
                                    fontSize: 18,
                                    color: '#10151D',
                                }}>
                                    Brand Kit Manager
                                </h2>
                                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#5F6876' }}>
                                    Configure brand colors, typography, and logos for one-click styling.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setBrandKitModalOpen(false)}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#5F6876', padding: 4 }}
                            >
                                <X size={20} />
                            </button>
                        </div>

                        {/* Presets */}
                        <div>
                            <div style={{ fontFamily: 'var(--f-mono, monospace)', fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#5F6876', marginBottom: 8 }}>
                                Brand Presets
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                                {[
                                    { name: 'Minimalist Studio', accent: '#C85A17', accent2: '#1F140E', surface: '#1F140E', text: '#F4EDE2', display: 'Plus Jakarta Sans' },
                                    { name: 'Electric Cyber', accent: '#00E5FF', accent2: '#0B7C91', surface: '#0A0E17', text: '#00E5FF', display: 'Plus Jakarta Sans' },
                                    { name: 'Warm Editorial', accent: '#C85A17', accent2: '#10151D', surface: '#F4EDE2', text: '#10151D', display: 'Instrument Serif' },
                                    { name: 'Monochrome Pro', accent: '#10151D', accent2: '#5F6876', surface: '#10151D', text: '#FFFFFF', display: 'Geist' },
                                ].map(preset => (
                                    <button
                                        key={preset.name}
                                        type="button"
                                        onClick={() => {
                                            setBrandKit(prev => ({ ...prev, ...preset }));
                                            showToast(`Loaded ${preset.name} preset`);
                                        }}
                                        style={{
                                            padding: '8px 10px',
                                            borderRadius: 8,
                                            border: '1px solid rgba(16, 21, 29, 0.12)',
                                            background: '#FFFFFF',
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: 8,
                                            cursor: 'pointer',
                                            textAlign: 'left',
                                        }}
                                    >
                                        <span style={{ width: 14, height: 14, borderRadius: 4, background: preset.accent }} />
                                        <span style={{ fontSize: 12, fontWeight: 500, color: '#10151D' }}>{preset.name}</span>
                                    </button>
                                ))}
                            </div>
                        </div>

                        {/* Color Palette */}
                        <div>
                            <div style={{ fontFamily: 'var(--f-mono, monospace)', fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#5F6876', marginBottom: 8 }}>
                                Color Palette
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                                <div style={{ border: '1px solid #DFE6ED', borderRadius: 8, padding: '6px 10px' }}>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Primary Accent</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <input
                                            type="color"
                                            value={brandKit.accent}
                                            onChange={e => setBrandKit(b => ({ ...b, accent: e.target.value }))}
                                            style={{ width: 26, height: 26, border: 'none', background: 'none', cursor: 'pointer' }}
                                        />
                                        <input
                                            type="text"
                                            value={brandKit.accent}
                                            onChange={e => setBrandKit(b => ({ ...b, accent: e.target.value }))}
                                            style={{ flex: 1, border: 'none', outline: 'none', fontSize: 12, fontFamily: 'var(--f-mono, monospace)' }}
                                        />
                                    </div>
                                </div>

                                <div style={{ border: '1px solid #DFE6ED', borderRadius: 8, padding: '6px 10px' }}>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Secondary Accent</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <input
                                            type="color"
                                            value={brandKit.accent2}
                                            onChange={e => setBrandKit(b => ({ ...b, accent2: e.target.value }))}
                                            style={{ width: 26, height: 26, border: 'none', background: 'none', cursor: 'pointer' }}
                                        />
                                        <input
                                            type="text"
                                            value={brandKit.accent2}
                                            onChange={e => setBrandKit(b => ({ ...b, accent2: e.target.value }))}
                                            style={{ flex: 1, border: 'none', outline: 'none', fontSize: 12, fontFamily: 'var(--f-mono, monospace)' }}
                                        />
                                    </div>
                                </div>

                                <div style={{ border: '1px solid #DFE6ED', borderRadius: 8, padding: '6px 10px' }}>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Surface Background</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <input
                                            type="color"
                                            value={brandKit.surface}
                                            onChange={e => setBrandKit(b => ({ ...b, surface: e.target.value }))}
                                            style={{ width: 26, height: 26, border: 'none', background: 'none', cursor: 'pointer' }}
                                        />
                                        <input
                                            type="text"
                                            value={brandKit.surface}
                                            onChange={e => setBrandKit(b => ({ ...b, surface: e.target.value }))}
                                            style={{ flex: 1, border: 'none', outline: 'none', fontSize: 12, fontFamily: 'var(--f-mono, monospace)' }}
                                        />
                                    </div>
                                </div>

                                <div style={{ border: '1px solid #DFE6ED', borderRadius: 8, padding: '6px 10px' }}>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Text Primary</div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <input
                                            type="color"
                                            value={brandKit.text}
                                            onChange={e => setBrandKit(b => ({ ...b, text: e.target.value }))}
                                            style={{ width: 26, height: 26, border: 'none', background: 'none', cursor: 'pointer' }}
                                        />
                                        <input
                                            type="text"
                                            value={brandKit.text}
                                            onChange={e => setBrandKit(b => ({ ...b, text: e.target.value }))}
                                            style={{ flex: 1, border: 'none', outline: 'none', fontSize: 12, fontFamily: 'var(--f-mono, monospace)' }}
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Typography */}
                        <div>
                            <div style={{ fontFamily: 'var(--f-mono, monospace)', fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#5F6876', marginBottom: 8 }}>
                                Brand Typography
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                                <div>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Display Headline</div>
                                    <select
                                        value={brandKit.display}
                                        onChange={e => setBrandKit(b => ({ ...b, display: e.target.value }))}
                                        style={{ width: '100%', padding: '6px 8px', borderRadius: 6, border: '1px solid #DFE6ED', fontSize: 12 }}
                                    >
                                        <option value="Plus Jakarta Sans">Plus Jakarta Sans</option>
                                        <option value="Instrument Serif">Instrument Serif</option>
                                        <option value="Geist">Geist</option>
                                        <option value="JetBrains Mono">JetBrains Mono</option>
                                        <option value="Inter">Inter</option>
                                    </select>
                                </div>

                                <div>
                                    <div style={{ fontSize: 11, color: '#5F6876', marginBottom: 4 }}>Body Text</div>
                                    <select
                                        value={brandKit.body}
                                        onChange={e => setBrandKit(b => ({ ...b, body: e.target.value }))}
                                        style={{ width: '100%', padding: '6px 8px', borderRadius: 6, border: '1px solid #DFE6ED', fontSize: 12 }}
                                    >
                                        <option value="Geist">Geist</option>
                                        <option value="Plus Jakarta Sans">Plus Jakarta Sans</option>
                                        <option value="Inter">Inter</option>
                                        <option value="JetBrains Mono">JetBrains Mono</option>
                                    </select>
                                </div>
                            </div>
                        </div>

                        {/* Actions */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderTop: '1px solid rgba(16, 21, 29, 0.08)', paddingTop: 16 }}>
                            <div style={{ display: 'flex', gap: 8 }}>
                                <button
                                    type="button"
                                    onClick={() => brandKitInputRef.current?.click()}
                                    style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #DFE6ED', background: '#FFFFFF', fontSize: 12, cursor: 'pointer', color: '#10151D' }}
                                >
                                    Import JSON
                                </button>
                                <button
                                    type="button"
                                    onClick={handleExportBrandKit}
                                    style={{ padding: '6px 12px', borderRadius: 6, border: '1px solid #DFE6ED', background: '#FFFFFF', fontSize: 12, cursor: 'pointer', color: '#10151D' }}
                                >
                                    Export JSON
                                </button>
                            </div>

                            <button
                                type="button"
                                onClick={handleApplyBrandKit}
                                style={{
                                    padding: '8px 18px',
                                    borderRadius: 8,
                                    background: '#0B7C91',
                                    color: '#FFFFFF',
                                    border: 'none',
                                    fontSize: 13,
                                    fontWeight: 600,
                                    cursor: 'pointer',
                                }}
                            >
                                Apply to Canvas
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Hidden File Inputs */}
            <input
                type="file"
                ref={assetInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleUploadStudioMedia(file);
                    e.target.value = '';
                }}
            />
            <input
                type="file"
                ref={brandKitInputRef}
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={handleImportBrandKit}
            />
            <input
                type="file"
                ref={logoInputRef}
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) {
                        const reader = new FileReader();
                        reader.onload = ev => {
                            setBrandKit(b => ({ ...b, logoUrl: ev.target.result }));
                            showToast('Logo loaded into brand kit');
                        };
                        reader.readAsDataURL(file);
                    }
                }}
            />
        </div>
    );
}
