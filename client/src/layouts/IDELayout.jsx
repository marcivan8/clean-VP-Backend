import { useShallow } from 'zustand/react/shallow';
import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { Sparkles, Video, Play, Pause, Layers, Settings, Share, Upload, Palette, Move, X, ChevronLeft, ChevronRight, Smartphone, Lock, Wand2, FileText, GitCompareArrows, Mic2, LayoutDashboard } from 'lucide-react';
import classNames from 'classnames';
import { Player } from '@revideo/player-react';
import { Video as RevideoVideo, Audio as RevideoAudio, Media as RevideoMedia } from '@revideo/2d';
import { getUnsupportedRevideoEffectKinds, resolveRevideoPreviewEffects } from '../revideo/EffectAdapter.js';
import { resolveTimelineEffectGraphPreview } from '../motion/TimelineVisualEffects.js';
import { installIosMediaUnlock } from '../utils/iosMediaUnlock.js';
import { useUserPlan } from '../hooks/useUserPlan.js';
import project from '../revideo/project';
import SettingsPanel from '../components/SettingsPanel';
import useTimelineStore from '../store/useTimelineStore';
import { usePreviewLut } from '../hooks/usePreviewLut.js';
import { transcriptionManager } from '../agent/TranscriptionManager';
import { warmReferenceStyleProfile } from '../agent/referenceStyleService.js';
import ErrorBoundary, { RecoveryErrorBoundary } from '../components/ErrorBoundary';
import Timeline from '../components/Timeline/Timeline';
import ReasoningPanel from '../components/Assistant/ReasoningPanel';
import { DndContext, useSensor, useSensors, MouseSensor, TouchSensor, pointerWithin, rectIntersection } from '@dnd-kit/core';
import DraggableAsset from '../components/DraggableAsset';
import TextPanel from '../components/TextPanel';
import TranscriptPanel from '../components/TranscriptPanel';
import TextOverlay from '../components/Player/TextOverlay';
import GraphicOverlay from '../components/Player/GraphicOverlay'; // R62 — stickers/logos/graphics track
import BlurZoneOverlay from '../components/Player/BlurZoneOverlay'; // R99 — freeform zone blur
import BaseClipOverlay from '../components/Player/BaseClipOverlay'; // R100 — move/resize handles for base video/image clips
import { getPlayerDimensions } from '../utils/playerDimensions';
import { TRANSITION_DEFAULT_DURATION } from '../motion/TransitionFX.js';
import { findMissingAudioReactiveWaveforms } from '../motion/AudioReactiveValidation.js';
import MobileToolbar from '../components/MobileToolbar';
import MobileAIBar from '../components/MobileAIBar';
import useDeviceType from '../hooks/useDeviceType';
import MixerPanel from '../components/Sidebar/MixerPanel';
import { mediaKindForFile, validateMediaProbe } from '../utils/mediaFileValidation.js';
import { createBackgroundVisual } from '../agent/backgroundThumbnail.js';
import { backgroundVisualRequest } from '../agent/backgroundVisualIntent.js';
import { isFrenchUi } from '../utils/uiLanguage.js';

// R163 — the reverse also happened and went unnoticed for longer: 'interview'
// and 'marketplace' had render branches and NO way in. 'interview' was a real
// 394-line panel against a live route, so it got a rail button. 'marketplace'
// was four hardcoded fake extensions ("Motion Graphics - installed: false")
// and was deleted; the booking/UGC marketplaces designed in R162 are a
// different thing entirely and must not inherit this branch's name.
import EffectsPanelHost from '../components/Effects/EffectsPanelHost.jsx'; // R166
import ABTestPanel from '../components/ABTestPanel.jsx';
import TransformPanel from '../components/TransformPanel';
import ColorGradePanel from '../components/Color/ColorGradePanel.jsx';
import BrandKitPanel from '../components/BrandKitPanel.jsx';
import { PanelSection, ControlRow, TrackSlider } from '../components/ui/PanelControls.jsx';
import ShortsPanel from '../components/ShortsPanel'; // R92 round B: repurposed shorts
import { setShortExporter } from '../agent/runs/shortExporter.js';
import SnapGuidesLayer from '../components/Player/SnapGuidesLayer.jsx'; // R92 round C
import ShortPreviewBar from '../components/Player/ShortPreviewBar.jsx'; // R93
import PreviewReloadIndicator from '../components/Player/PreviewReloadIndicator.jsx';
import LayoutPresetPicker from '../components/LayoutPresetPicker.jsx';
import AssetPanel from '../components/AssetPanel';
// R108 — the desktop panel switcher. Adding a panel means both a rail entry
// and a render branch below.
import PanelRail from '../components/PanelRail';
import WorkspaceNavigation from '../components/WorkspaceNavigation.jsx';
import ExportModal from '../components/ExportModal';
import { Type } from 'lucide-react';
import { ApprovalDialog } from '../components/ApprovalDialog';
import { trackEvent } from '../utils/trackEvent';
import { captureEvent } from '../lib/posthog';
import { countMetric, distributionMetric, nowMs, timelineBucket, timelineSecondsFromTracks } from '../utils/metrics';
import { computeDragSnap } from '../timeline/dragSnap.js';
import { createClipCollisionDetection, getClipDropStart } from '../timeline/clipDrop.js';
import { nextClipBoundary } from '../timeline/clipNav.js';

import { probeMedia, probeVideoUrlDimensions } from '../utils/mediaProbe';
import { takePendingNewVideoFiles } from '../utils/pendingNewVideo.js';
import ProxyService from '../services/proxyService';
import useAIStore from '../store/useAIStore';
import useSessionStore from '../store/useSessionStore';
import AuthPromptModal from '../components/AuthPromptModal';
import UpgradeModal from '../components/UpgradeModal';
import MobileUploadStatus from '../components/MobileUploadStatus';
import MobileTransportBar from '../components/MobileTransportBar';
import MobileEditorMenu from '../components/MobileEditorMenu';
import MobileRokaApproval from '../components/MobileRokaApproval';
import MobileFlow from '../components/MobileFlow';
import useMobileFlowStore from '../store/useMobileFlowStore';
import MobileEditToast from '../components/MobileEditToast';
import MobileCaptionSheets from '../components/MobileCaptionSheets';
import MobileTranscriptSheet from '../components/MobileTranscriptSheet';
import MobileExportSheet from '../components/MobileExportSheet';
import { Logo } from '../components/Logo.jsx';
import { summarizeUploads } from '../utils/uploadStatus.js';
import OnboardingTour, { shouldShowOnboardingTour } from '../components/OnboardingTour';
// R105 — first-run teaching: the once-only walkthrough above, plus small
// contextual hints fired the first time a user reaches a given state.
import FirstRunHint, { triggerHint } from '../components/FirstRunHint';
import { loadOnboardingProgress, resetOnboardingProgress } from '../services/onboardingProgress.js';
import { EventBus, EVENT_TYPES } from '../agent/EventBus';
import { useSupabasePersistence } from '../hooks/useSupabasePersistence';
import { authFetch } from '../utils/authFetch.js';
import { cacheActiveEditingSkills } from '../agent/EditingSkills.js';
import { fitPreviewSize } from '../utils/fitPreviewSize.js';
import { prepareAutoExport, verifyAutoExportCompilation } from '../agent/AutoExportQuality.js';

// Screen distance (px) within which a dragged clip clicks onto a neighbour's
// edge, the playhead or 0. Zoom-independent: converted to seconds per drag.
const CLIP_SNAP_PX = 12;

const VideoTimeDisplay = () => {
    const timeRef = useRef(null);
    useEffect(() => {
        let r;
        const update = () => {
            // FIX: Read currentTime from store — same source as the playhead RAF
            const state = useTimelineStore.getState();
            const time = state.currentTime || 0;
            if (timeRef.current) timeRef.current.innerText = time.toFixed(2);
            r = requestAnimationFrame(update);
        };
        r = requestAnimationFrame(update);
        return () => cancelAnimationFrame(r);
    }, []);
    return <span ref={timeRef} className="font-mono text-xs text-primary">0.00</span>;
};

// getPlayerDimensions now lives in ../utils/playerDimensions.js — TextOverlay
// needs the exact same numbers (to scale caption fontSize to match this
// container's actual on-screen size) and previously had no way to reach a
// function declared as a local, un-exported const in this file.

// ── Video type detection + contextual welcome message ─────────────────────────
// Uses resolution, fps, file extension, duration, and filename — in that order
// of reliability. Filename keywords are the weakest signal because most real
// uploads have generic names like IMG_0029.MOV or clip001.mp4.
//
// Returns one of: 'screen_recording' | 'interview_or_call' | 'vertical_social' |
//                 'short_clip' | 'talking_head'
function detectVideoType(filename, resolution, duration, fps) {
    const lower    = (filename || '').toLowerCase();
    const ext      = lower.match(/\.(\w+)$/)?.[1] || '';
    const w        = resolution?.w || 0;
    const h        = resolution?.h || 0;
    const ratio    = h > 0 ? w / h : 16 / 9;
    const isPortrait = ratio < 0.75;           // 9:16 (0.56), 4:5 (0.80) → portrait
    const isSquare   = ratio >= 0.9 && ratio <= 1.15; // ~1:1

    // ── 1. File extension (very reliable) ────────────────────────────────────
    // .webm = browser-captured (screen share, video call, Loom)
    // .mkv  = OBS default output
    if (ext === 'webm' || ext === 'mkv') return 'screen_recording';

    // ── 2. Aspect ratio (reliable — camera orientation is intentional) ────────
    if (isPortrait || isSquare) return 'vertical_social';

    // ── 3. Resolution × framerate (reliable for screen recordings) ───────────
    // Monitors ship in a fixed set of widths; phones do too but in portrait.
    // 60 fps at a standard monitor width = almost certainly a screen capture.
    const monitorWidths = new Set([1280, 1366, 1440, 1600, 1920, 2560, 3440, 3840]);
    if (fps >= 50 && monitorWidths.has(w)) return 'screen_recording';

    // ── 4. Filename keywords (weakest — many uploads have generic names) ──────
    if (/\b(screen|screencast|capture|loom|obs|desktop|walkthrough|tutorial|demo|howto|how[-_]?to)\b/.test(lower)) {
        return 'screen_recording';
    }
    if (/\b(zoom|meet(?:ing)?|teams|webex|podcast|interview|conversation|call|webinar|session)\b/.test(lower)) {
        return 'interview_or_call';
    }
    if (/\b(reel|tiktok|short|vertical|portrait|story|ig|instagram)\b/.test(lower)) {
        return 'vertical_social';
    }

    // ── 5. Duration ───────────────────────────────────────────────────────────
    // NOTE: duration alone cannot distinguish a long YouTube talking head from
    // a podcast — both can be 20+ minutes of 16:9 footage. Only use it to
    // catch very short clips; everything else defaults to talking_head.
    if (duration < 30) return 'short_clip';

    return 'talking_head'; // safe default: single-person on-camera
}

// buildProxyReadyMessage() used to build a hardcoded "here's what I can do"
// greeting posted as its own ROKA chat bubble on upload. Removed — it was a
// second, independent voice competing with BrainPanel's asset_added analysis
// (see ReasoningPanel.jsx), which reasons over real project state via GPT-4o
// instead of a fixed duration/aspect-ratio heuristic. ROKA now speaks once,
// through the Brain. detectVideoType() below is kept only to drive the
// input placeholder hint (CONTEXTUAL_SUGGESTION) — that's a passive UI
// affordance, not a competing answer.

const CONTEXTUAL_SUGGESTION = {
    screen_recording:  'add captions',
    interview_or_call: 'split speakers',
    vertical_social:   'make it more dynamic',
    short_clip:        'make it more dynamic',
    talking_head:      'make it more dynamic',
};

/**
 * Revideo intentionally implements a native, real-time subset of the motion
 * effect catalogue. Keep that limitation visible at the exact preview surface
 * instead of allowing a user to believe a glow, grain, LUT, or DAG composite
 * has been drawn when it will only be produced by export.
 */
const RevideoPreviewEffectNotice = ({ tracks }) => {
    const currentTime = useTimelineStore(state => state.currentTime);
    const notice = React.useMemo(() => {
        const messages = new Set();
        const unsupported = new Set();
        for (const track of tracks || []) {
            for (const clip of track?.clips || []) {
                if (clip?.assistantReference === true
                    || currentTime < (Number(clip.start) || 0)
                    || currentTime >= (Number(clip.start) || 0) + Math.max(0, Number(clip.duration) || 0)) continue;
                // Graphics are drawn by GraphicOverlay rather than Revideo,
                // but they share the same linear-only DOM graph limit. Show
                // that limitation in the unified preview notice too; otherwise
                // a template can lose a composite branch with no explanation.
                if (clip?.effectGraph) {
                    const graphPreview = resolveTimelineEffectGraphPreview(clip.effectGraph);
                    if (graphPreview.warning) messages.add(graphPreview.warning);
                }
                if (!['video', 'image'].includes(clip?.type)) continue;
                const preview = resolveRevideoPreviewEffects(clip);
                if (preview.warning) messages.add(preview.warning);
                for (const kind of getUnsupportedRevideoEffectKinds(
                    preview.effects, clip.start, clip.duration, currentTime,
                )) unsupported.add(String(kind).replaceAll('_', ' '));
            }
        }
        if (messages.size) return [...messages][0];
        if (unsupported.size) {
            const names = [...unsupported].slice(0, 3).join(', ');
            return `Preview simplified — ${names} ${unsupported.size === 1 ? 'renders' : 'render'} accurately on export.`;
        }
        return null;
    }, [tracks, currentTime]);

    if (!notice) return null;
    return (
        <div
            role="status"
            className="pointer-events-none absolute left-3 right-3 top-3 z-[70] rounded-md border border-amber-300/30 bg-black/75 px-3 py-2 text-center text-[11px] text-amber-100 shadow-lg backdrop-blur-sm"
        >
            {notice}
        </div>
    );
};

const IDELayout = ({ mode = 'editor' }) => {
    const { t } = useTranslation('editor');
    const navigate = useNavigate();
    const location = useLocation();
    const previewStageRef = useRef(null);
    const [previewSize, setPreviewSize] = useState({ width: 0, height: 0 });

    // Keeps Supabase in sync with localStorage autosaves (debounced 3 s after each change).
    // Without this call the hook was defined but never mounted — Supabase never updated.
    useSupabasePersistence();

    // Load installed, enabled editing skills before ROKA builds its next plan.
    // The planner reads the small local cache synchronously from ContextGenerator.
    useEffect(() => {
        let cancelled = false;
        authFetch('/api/brain/skills')
            .then(async response => {
                if (!response.ok) throw new Error(`Skill load failed (${response.status})`);
                return response.json();
            })
            .then(data => {
                if (!cancelled) cacheActiveEditingSkills(data.active || []);
            })
            .catch(error => console.warn('[IDELayout] Editing skills unavailable:', error?.message || error));
        return () => { cancelled = true; };
    }, []);

    // ── beforeunload guard ────────────────────────────────────────────────────
    // Warn the user before closing/refreshing the tab while AI is processing
    // or a video proxy is still uploading. Uses a ref so the handler always
    // reads the latest value without needing to be re-registered.
    useEffect(() => {
        const isBusyRef = { current: false };

        const checkBusy = () => {
            const aiAnalyzing = useAIStore.getState().isAnalyzing;
            const anyProxying = useTimelineStore.getState().assets?.some(
                a => a.isProxying || (a.uploadPhase && a.uploadPhase !== 'ready')
            ) ?? false;
            isBusyRef.current = aiAnalyzing || anyProxying;
        };

        const handleBeforeUnload = (e) => {
            checkBusy();
            if (!isBusyRef.current) return;
            e.preventDefault();
            e.returnValue = ''; // required for Chrome to show the dialog
        };

        window.addEventListener('beforeunload', handleBeforeUnload);

        // Keep isBusyRef in sync by subscribing to both stores
        const unsubAI       = useAIStore.subscribe(checkBusy);
        const unsubTimeline = useTimelineStore.subscribe(
            s => s.assets,
            checkBusy,
        );

        return () => {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            unsubAI();
            unsubTimeline();
        };
    }, []);

    // ── keyboard shortcuts ────────────────────────────────────────────────────
    useEffect(() => {
        // FIX: mobile "space bar plays the video instead of typing a space"
        // (MobileAIBar.jsx's chat textarea, TextPanel.jsx's caption textarea).
        // The activeElement/e.target checks below were ALREADY the previous
        // fix for a mobile focus race — but they both read focus state at
        // keydown time, and that's exactly what races on-device: iOS/Android
        // virtual keyboards are documented to sometimes dispatch a
        // keydown for Space/Enter before — or without correctly attributing
        // it to — the element the OS just focused, so both activeElement AND
        // e.target can miss even though the browser's own focus management
        // already moved focus to the textarea.
        //
        // focusin/focusout are different: they fire from the browser's actual
        // focus change, not from the IME's keystroke synthesis, so they don't
        // share that race. Tracking focus independently here — instead of
        // re-deriving it from the keydown event — is the fix; the old checks
        // are left in place as a second, harmless line of defense.
        const isTextInputFocusedRef = { current: false };
        const isTypingTarget = (el) =>
            el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

        const handleFocusIn  = (e) => { if (isTypingTarget(e.target)) isTextInputFocusedRef.current = true; };
        const handleFocusOut = (e) => { if (isTypingTarget(e.target)) isTextInputFocusedRef.current = false; };
        document.addEventListener('focusin', handleFocusIn);
        document.addEventListener('focusout', handleFocusOut);

        const handleKeyDown = (e) => {
            // Design Studio open over the editor owns the keyboard.
            if (document.querySelector('[data-design-studio-overlay]')) return;
            // Don't intercept shortcuts while typing in an input or textarea.
            const active = document.activeElement;
            const target = e.target;
            if (isTextInputFocusedRef.current || isTypingTarget(active) || isTypingTarget(target)) return;

            // ←/→ = step the playhead one frame; Shift+←/→ = one second.
            // Desktop only (same < 768px mobile breakpoint as useDeviceType);
            // Cmd/Ctrl/Alt+arrows are left to the browser/OS.
            if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight')
                && !e.metaKey && !e.ctrlKey && !e.altKey
                && window.innerWidth >= 768) {
                e.preventDefault(); // don't scroll the timeline/page
                const st  = useTimelineStore.getState();
                const fps = Number(st.playerRef?.playback?.fps) || 30;
                const dir = e.key === 'ArrowRight' ? 1 : -1;
                st.stepFrames(dir * (e.shiftKey ? Math.round(fps) : 1));
                return;
            }

            if (e.code === 'Space') {
                e.preventDefault();
                useTimelineStore.getState().togglePlay();
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
                e.preventDefault();
                if (e.shiftKey) {
                    useTimelineStore.getState().redo();
                } else {
                    useTimelineStore.getState().undo();
                }
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'y') {
                e.preventDefault();
                useTimelineStore.getState().redo();
            } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'c') {
                const { activeClipId } = useTimelineStore.getState();
                if (activeClipId) {
                    e.preventDefault();
                    useTimelineStore.getState().copyClip(activeClipId);
                }
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
                e.preventDefault();
                useTimelineStore.getState().pasteClip(useTimelineStore.getState().currentTime);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            document.removeEventListener('focusin', handleFocusIn);
            document.removeEventListener('focusout', handleFocusOut);
        };
    }, []);

    const { isPlaying, updateClip, aspectRatio, assets, addAssets, tracks, activeClipId, setActiveClip, past, future, duration, projectName, projectId, setProjectName } = useTimelineStore(useShallow(state => ({
    isPlaying: state.isPlaying,
    setUploadedFile: state.setUploadedFile,
    updateClip: state.updateClip,
    uploadedFile: state.uploadedFile,
    aspectRatio: state.aspectRatio,
    assets: state.assets,
    addAssets: state.addAssets,
    zoomLevel: state.zoomLevel,
    tracks: state.tracks,
    activeClipId: state.activeClipId,
    setActiveClip: state.setActiveClip,
    past: state.past,
    future: state.future,
    duration: state.duration,
    projectName: state.projectName,
    projectId: state.projectId,
    setProjectName: state.setProjectName,
})));

    // ── Inline project rename ──────────────────────────────────────────────────
    const [editingName, setEditingName] = useState(false);
    const [nameInput, setNameInput] = useState('');
    const nameInputRef = useRef(null);

    const startRename = useCallback(() => {
        setNameInput(projectName || t('ideLayout.untitledProject'));
        setEditingName(true);
        setTimeout(() => nameInputRef.current?.select(), 0);
    }, [projectName, t]);

    const commitRename = useCallback(async () => {
        const trimmed = nameInput.trim() || t('ideLayout.untitledProject');
        setEditingName(false);
        if (trimmed === projectName) return;
        setProjectName(trimmed);
        if (projectId) {
            const { renameProject } = await import('../lib/projectsApi.js');
            await renameProject(projectId, trimmed);
        }
    }, [nameInput, projectName, projectId, setProjectName, t]);

    const { activeClip, activeTrackId, activeTrackType } = React.useMemo(() => {
        if (!activeClipId) return { activeClip: null, activeTrackId: null, activeTrackType: null };
        for (const track of tracks) {
            const clip = track.clips.find(c => c.id === activeClipId);
            if (clip) return { activeClip: clip, activeTrackId: track.id, activeTrackType: track.type };
        }
        return { activeClip: null, activeTrackId: null, activeTrackType: null };
    }, [tracks, activeClipId]);

    // Defer track changes so rapid caption/clip additions coalesce into a
    // single playerVariables update — one playback.reload() instead of N.
    const liveDeferredTracks = React.useDeferredValue(tracks);

    // R168: while the AI is working, each step of its edit used to reload the
    // preview player, and every reload restarts the sound mid-play: the
    // crackling users heard as the result arrived. The preview now holds the
    // timeline it had when the job started and reloads ONCE when it ends.
    // (Stored as state and updated during render: React's pattern for state
    // derived from a changing value, no effect or ref read needed.)
    const aiBusy = useAIStore(s => s.isAnalyzing);
    const [previewHold, setPreviewHold] = React.useState({ busy: false, tracks: null });
    if (aiBusy !== previewHold.busy) {
        setPreviewHold({ busy: aiBusy, tracks: aiBusy ? liveDeferredTracks : null });
    }
    const deferredTracks = aiBusy && previewHold.tracks ? previewHold.tracks : liveDeferredTracks;
    const heldTracksRef = useRef(null);
    useEffect(() => {
        if (aiBusy) { heldTracksRef.current = previewHold.tracks; return; }
        // The job just ended. If it changed the timeline, the preview is about
        // to reload: stop playback first so the reload never runs under sound.
        const held = heldTracksRef.current;
        heldTracksRef.current = null;
        if (held && held !== useTimelineStore.getState().tracks && useTimelineStore.getState().isPlaying) {
            useTimelineStore.getState().setIsPlaying(false);
        }
    }, [aiBusy, previewHold.tracks]);

    const hasClips = React.useMemo(
        () => deferredTracks.some(t => t.clips?.length > 0),
        [deferredTracks]
    );

    // Convert legacy direct GCS URLs (stored in old autosaves) to go through
    // our server proxy. The proxy has credentials; the browser doesn't.
    const toProxyUrl = React.useCallback((url) => {
        if (!url) return url;
        const GCS = 'https://storage.googleapis.com/';
        if (url.startsWith(GCS)) {
            // strip "https://storage.googleapis.com/<bucket>/" → keep the object path
            const withoutBucket = url.slice(GCS.length).split('/').slice(1).join('/');
            return `/api/proxy/gcs-media/${withoutBucket}`;
        }
        // If the backend returns a relative storage path (e.g., 'proxies/...' or 'raw/...'),
        // we must route it through our proxy endpoint so the browser can fetch it.
        if (url.startsWith('proxies/') || url.startsWith('raw/')) {
            return `/api/proxy/gcs-media/${url}`;
        }
        return url;
    }, []);

    // An uploaded .cube is loaded here and drawn by the Revideo scene.
    const previewLutId = usePreviewLut(useTimelineStore(state => state.projectLUTId));

    const playerVariables = React.useMemo(() => {
        // Text tracks are rendered exclusively by <TextOverlay />, which also
        // handles interactive drag/resize. Passing them to the Revideo player
        // would cause duplicate captions AND make every text-clip mutation
        // (e.g. scale drag) reload the scene generator, jumping the playhead.
        //
        // 'overlay' tracks (R62 — stickers/logos/graphics) are excluded for the
        // exact same reason: <GraphicOverlay /> renders and drags them in the
        // DOM, and the export-side equivalent is the compositor's overlay pass
        // (motion/Compositor.js), not Revideo. Passing them here would triple-
        // render a sticker (Revideo + GraphicOverlay + compositor) and make
        // every drag reload the Revideo scene.
        const nonTextTracks = deferredTracks.filter(t => t.type !== 'text' && t.type !== 'overlay');
        const isAnySolo = deferredTracks.some(tr => tr.solo);

        // Compute duration from non-text (video/audio/image) clips and timeline duration.
        // Ensure Revideo scene duration covers at least the timeline duration so the user can seek
        // and place the playhead on any frame across the full timeline.
        const playerDuration = (() => {
            const clips = nonTextTracks.flatMap(t => t.clips || []);
            const maxEnd = clips.reduce((m, c) => Math.max(m, (c.start || 0) + (c.duration || 0)), 0);
            return Math.max(duration, maxEnd, 1);
        })();

        return {
            tracks: nonTextTracks.map((t, idx) => {
                const shouldMute = t.muted || (isAnySolo && !t.solo);
                const rawVol = t.volume !== undefined ? t.volume : 1;
                const trackVol = shouldMute ? 0 : rawVol;

                return {
                    id: t.id,
                    type: t.type,
                    order: t.order ?? idx,
                    // Chapter markers carry no media for the player.
                    clips: (t.clips || []).filter(c => !c.isChapter && c.type !== 'marker').map(c => {
                        const sourceAsset = assets.find(a => a.id === c.assetId);
                        const assetRes = sourceAsset?.resolution || (sourceAsset?.width && sourceAsset?.height ? { w: sourceAsset.width, h: sourceAsset.height } : null);
                        const srcW = c.metadata?.resolution?.w || c.sourceWidth || assetRes?.w || null;
                        const srcH = c.metadata?.resolution?.h || c.sourceHeight || assetRes?.h || null;
                        // Resolution order:
                        // 1. proxyUrl (server-relative or blob) — already correct format
                        // 2. asset blob URL (in-memory, valid while tab is open)
                        // 3. stored fileUrl / clip url field
                        // All GCS https:// URLs are rewritten to go through /api/proxy/gcs-media
                        const rawUrl = sourceAsset?.proxyUrl
                            || c.proxyUrl
                            || sourceAsset?.url
                            || sourceAsset?.fileUrl
                            || c.url
                            || c.fileUrl;
                        return {
                            ...c,
                            sourceWidth: srcW,
                            sourceHeight: srcH,
                            metadata: {
                                ...(c.metadata || {}),
                                ...(srcW && srcH ? { resolution: { w: srcW, h: srcH } } : {}),
                            },
                            type: t.type || c.type,
                            globalVolume: trackVol,
                            url: toProxyUrl(rawUrl) || ""
                        };
                    })
                };
            }),
            duration: playerDuration,
            aspectRatio: aspectRatio,
            fps: 30,
            // Tell the Revideo scene which origin to prefix /api/ and /uploads/ paths
            // with. Without this the scene defaults to http://127.0.0.1:3000, which
            // points to the user's own machine rather than the deployed backend.
            backendUrl: window.location.origin,
            previewLutId,
        };
    }, [deferredTracks, duration, aspectRatio, assets, toProxyUrl, previewLutId]);

    // The same string the <Player> puts on its `variables` attribute. The
    // player reloads only when this string changes, so the reload indicator
    // compares it rather than the object identity.
    const playerVariablesJson = React.useMemo(() => JSON.stringify(playerVariables), [playerVariables]);
    const playerClipCount = playerVariables.tracks.reduce((n, t) => n + t.clips.length, 0);
    const playerKey = `player-${aspectRatio}-${hasClips ? 'media' : 'empty'}`;

    // R118 - the Colour panel's Reset is live only when something differs from
    // the neutral grade, so a header offering to undo nothing is never shown.
    // `_lutId`/`_lutName`/`_manuallyAdjusted` are bookkeeping, not grade, so
    // they are not part of the comparison — otherwise a clip a LUT merely
    // TOUCHED would read as adjusted forever.
    const GRADING_NEUTRAL = {
        brightness: 100, contrast: 100, saturate: 100, hueRotate: 0,
        temperature: 0, tint: 0, exposure: 0, highlights: 0, shadows: 0, vibrance: 0,
    };
    const GRADING_RESET = {
        ...GRADING_NEUTRAL,
        selective: Object.fromEntries(['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas']
            .map(range => [range, { hue: 0, sat: 0, lum: 0 }])),
        wheels: Object.fromEntries(['lift', 'gamma', 'gain', 'offset']
            .map(wheel => [wheel, { x: 0, y: 0, level: 0 }])),
        curves: Object.fromEntries(['master', 'red', 'green', 'blue']
            .map(channel => [channel, [{ x: 0, y: 0 }, { x: 1, y: 1 }]])),
    };
    const activeGrade = activeClip?.grading || {};
    const isIdentityCurve = points => !Array.isArray(points) || (points.length === 2
        && Number(points[0]?.x) === 0 && Number(points[0]?.y) === 0
        && Number(points[1]?.x) === 1 && Number(points[1]?.y) === 1);
    const isNeutralWheel = wheel => !wheel || ['x', 'y', 'level'].every(key => Number(wheel[key] || 0) === 0);
    const gradingIsDefault = Object.entries(GRADING_NEUTRAL).every(([key, value]) => Number(
        key === 'saturate' ? (activeGrade.saturate ?? activeGrade.saturation ?? value) : (activeGrade[key] ?? value)
    ) === value)
        && ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'].every(range =>
            [['hue', 'h'], ['sat', 's'], ['lum', 'l']].every(([key, alias]) =>
                Number(activeGrade.selective?.[range]?.[key] ?? activeGrade.selective?.[range]?.[alias] ?? 0) === 0))
        && ['lift', 'gamma', 'gain', 'offset'].every(key => isNeutralWheel(activeGrade.wheels?.[key]))
        && ['master', 'red', 'green', 'blue'].every(key => isIdentityCurve(activeGrade.curves?.[key]));

    const handleGradingReset = () => {
        if (!activeClip || !activeTrackId) return;
        updateClip(activeTrackId, activeClip.id, {
            grading: GRADING_RESET,
            filter: 'none',
        });
    };

    const handleGradingChange = (key, value) => {
        if (!activeClip || !activeTrackId) return;
        const currentGrading = activeClip.grading || { brightness: 100, contrast: 100, saturate: 100, hueRotate: 0 };
        // `_manuallyAdjusted` marks this clip as hand-tuned. It keeps whatever
        // LUT attribution (`_lutId`/`_lutName`) was already there — the badge
        // in the Colour panel still shows "based on <LUT>" — but tells
        // AssetPanel's handleLUTApply to leave this clip alone the next time
        // a LUT is applied or cleared project-wide, instead of clobbering the
        // tweak the user just made.
        const newGrading = { ...currentGrading, [key]: value, _manuallyAdjusted: true };
        const filter = `brightness(${newGrading.brightness}%) contrast(${newGrading.contrast}%) saturate(${newGrading.saturate}%) hue-rotate(${newGrading.hueRotate}deg)`;
        updateClip(activeTrackId, activeClip.id, {
            grading: newGrading,
            filter: filter
        });
    };

    const handleBatchGradingChange = (newGrading) => {
        if (!activeClip || !activeTrackId) return;
        const b = newGrading.brightness ?? 100;
        const c = newGrading.contrast ?? 100;
        const s = newGrading.saturate ?? 100;
        const h = newGrading.hueRotate ?? 0;
        const filter = `brightness(${b}%) contrast(${c}%) saturate(${s}%) hue-rotate(${h}deg)`;
        updateClip(activeTrackId, activeClip.id, {
            grading: newGrading,
            filter: filter
        });
    };

    // Separate input sensors keep touch scrolling comfortable without making
    // mouse dragging depend on viewport width or browser zoom.
    const sensors = useSensors(
        // Mouse dragging should stay immediate even when Windows display zoom
        // makes the CSS viewport narrow. Touch uses a hold to preserve scrolling.
        useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
        useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 8 } })
    );

    // In-place magnet (CapCut-style): while a timeline clip is dragged, its
    // horizontal offset clicks onto the nearest clip edge / playhead / 0 when
    // within CLIP_SNAP_PX. dnd-kit feeds this adjusted offset to the clip's
    // transform, to the companion clips of a multi-selection (via the active
    // rect) and to onDragEnd's `delta`, so the drop lands exactly where the
    // clips were shown. Asset drags from the media bin are left untouched.
    const clipSnapModifier = React.useCallback(({ transform, active }) => {
        const data = active?.data?.current;
        if (!data?.clip || !transform) return transform;
        const st = useTimelineStore.getState();
        const zoom = st.zoomLevel || 1;
        const movingIds = (st.selectedClipIds.length > 1 && st.selectedClipIds.includes(active.id))
            ? st.selectedClipIds
            : [active.id];
        const { deltaSec } = computeDragSnap({
            tracks: st.tracks,
            movingIds,
            deltaSec: transform.x / zoom,
            thresholdSec: CLIP_SNAP_PX / zoom,
            currentTime: st.currentTime,
        });
        return { ...transform, x: deltaSec * zoom };
    }, []);
    const clipCollisionDetection = React.useMemo(
        () => createClipCollisionDetection({ pointerWithin, rectIntersection }),
        [],
    );
    const [showSidebar, setShowSidebar] = React.useState(false);
    
    const { isMobile } = useDeviceType();
    const mobileFlowActive = useMobileFlowStore(s => s.active);
    const mobileFlowStep = useMobileFlowStore(s => s.step);
    const mobileShortPreviewMode = isMobile && mobileFlowActive && (mobileFlowStep === 'result' || mobileFlowStep === 'change');
    useLayoutEffect(() => {
        const stage = previewStageRef.current;
        if (!stage) return undefined;

        const measure = () => {
            const style = window.getComputedStyle(stage);
            const horizontalPadding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
            const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
            // The desktop timeline floats above the workspace (h-72), so use
            // its uncovered preview area for the frame fit without reserving a
            // new layout row in the preview column.
            const rem = parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
            const timelineOverlayHeight = mode === 'editor' && !isMobile ? 18 * rem : 0;
            const next = fitPreviewSize(
                stage.clientWidth - horizontalPadding,
                stage.clientHeight - verticalPadding - timelineOverlayHeight,
                (() => {
                    const [w, h] = aspectRatio.split(':').map(Number);
                    return w / h;
                })(),
            );
            setPreviewSize(current => (
                Math.abs(current.width - next.width) < 0.5 && Math.abs(current.height - next.height) < 0.5
                    ? current
                    : next
            ));
        };

        const observer = new ResizeObserver(measure);
        observer.observe(stage);
        measure();
        return () => observer.disconnect();
    }, [aspectRatio, isMobile, mode]);
    // Mobile only: Export stays disabled while a video on the timeline is still
    // uploading / preparing (or failed). Selector returns a boolean so upload
    // progress ticks don't re-render this whole layout.
    const mobileExportBlocked = useTimelineStore(s => isMobile && summarizeUploads(s.assets, s.tracks).exportBlocked);
    // null = nothing open; 'media' | 'ai' | 'audio' | 'more' = bottom sheet open
    const [mobileSheet, setMobileSheet] = React.useState(null);
    const [mobileFlowChatOpen, setMobileFlowChatOpen] = React.useState(false);
    useEffect(() => {
        if (!mobileFlowActive || !['outcome', 'change'].includes(mobileFlowStep)) setMobileFlowChatOpen(false);
    }, [mobileFlowActive, mobileFlowStep]);

    const fileInputRef = useRef(null);

    // Tab bar horizontal scroll indicators (media/captions/transcript/... row overflows on narrow sidebars)
    const tabBarRef = useRef(null);
    const [tabScroll, setTabScroll] = React.useState({ left: false, right: false });

    const updateTabScrollState = useCallback(() => {
        const el = tabBarRef.current;
        if (!el) return;
        const maxScroll = el.scrollWidth - el.clientWidth;
        setTabScroll({
            left:  el.scrollLeft > 2,
            right: el.scrollLeft < maxScroll - 2,
        });
    }, []);

    useEffect(() => {
        updateTabScrollState();
        const el = tabBarRef.current;
        if (!el) return;
        el.addEventListener('scroll', updateTabScrollState, { passive: true });
        window.addEventListener('resize', updateTabScrollState);
        return () => {
            el.removeEventListener('scroll', updateTabScrollState);
            window.removeEventListener('resize', updateTabScrollState);
        };
    }, [updateTabScrollState]);

    const scrollTabBar = useCallback((dir) => {
        const el = tabBarRef.current;
        if (!el) return;
        el.scrollBy({ left: dir * 120, behavior: 'smooth' });
    }, []);

    const [isExporting, setIsExporting] = React.useState(false);
    const [, setExportUrl] = React.useState(null);
    const [exportResult, setExportResult] = React.useState(null);
    // Real render progress (0-100) from the export job; null when unknown.
    const [exportProgress, setExportProgress] = React.useState(null);
    const exportStartInFlightRef = useRef(false);
    // Shared by main export and Shorts export; the latter calls the render
    // handler directly, so the modal-level guard alone cannot prevent two
    // concurrent render jobs.
    const exportRenderInFlightRef = useRef(false);
    // Mobile export sheet (MobileExportSheet); desktop keeps ExportModal.
    const [showMobileExport, setShowMobileExport] = React.useState(false);
    const [exportError, setExportError] = React.useState(null);
    const [showExportModal, setShowExportModal] = React.useState(false);
    const [exportFormatOverride, setExportFormatOverride] = React.useState(null);
    const [exportResolutionOverride, setExportResolutionOverride] = React.useState(null);

    // Close screen-scoped overlays before a workspace handoff. The editor can
    // stay mounted behind Design Studio for a return-to-chat flow, but its
    // export and transient panels must not float above the destination screen.
    useEffect(() => {
        const closeScreenOverlays = () => {
            setShowExportModal(false);
            setShowMobileExport(false);
            setExportFormatOverride(null);
            setExportResolutionOverride(null);
            setOpenMenu(null);
        };
        window.addEventListener('vibed:navigate', closeScreenOverlays);
        return () => window.removeEventListener('vibed:navigate', closeScreenOverlays);
    }, []);
    useEffect(() => {
        setShowExportModal(false);
        setShowMobileExport(false);
        setExportFormatOverride(null);
        setExportResolutionOverride(null);
        setOpenMenu(null);
    }, [location.pathname, location.search]);

    useEffect(() => {
        const handleOpenExport = (e) => {
            if (e.detail?.format) {
                setExportFormatOverride(e.detail.format);
            }
            setExportResolutionOverride(e.detail?.resolution || null);
            setShowExportModal(true);
        };
        window.addEventListener('vp:open-export-modal', handleOpenExport);
        return () => window.removeEventListener('vp:open-export-modal', handleOpenExport);
    }, []);

    // ── Progressive auth ──────────────────────────────────────────────────
    const { isAnonymous, hoursLeft, getOrCreate, sessionId } = useSessionStore();
    const [authPrompt, setAuthPrompt] = React.useState(null); // null | trigger string
    const authShownRef = React.useRef(false); // only show one prompt per session

    const showAuthPrompt = React.useCallback((trigger) => {
        if (!isAnonymous || authShownRef.current) return;
        authShownRef.current = true;
        setAuthPrompt(trigger);
    }, [isAnonymous]);

    // ── Plan/quota upgrade prompt ────────────────────────────────────────────
    // MediaExecutionEngine and TranscriptionManager both emit QUOTA_EXCEEDED
    // (EventBus) the moment a free-tier user's AI-ops cap blocks an action.
    // That event used to go nowhere — the only visible result was a plain
    // error string in a log/chat panel, with no way to act on it. This
    // listener is the one place that turns it into a real upgrade modal.
    const [quotaModal, setQuotaModal] = React.useState(null); // null | { message, upgradeRequired, reason }
    useEffect(() => {
        const unsubscribe = EventBus.on(EVENT_TYPES.QUOTA_EXCEEDED, (payload) => {
            if (!payload?.reason || payload.reason === 'ai_ops') {
                useAIStore.getState().setAiOpsExhausted({ upgradeRequired: payload?.upgradeRequired || 'creator' });
            }
            // While the guided mobile flow is open it shows this refusal as a
            // step of its own (MobileFlow -> PlanSheet), so a modal here too
            // would be two upgrade prompts for one refusal. The AI bar state
            // above still updates either way. R148.
            if (useMobileFlowStore.getState().active) return;
            setQuotaModal({
                message: payload?.message,
                upgradeRequired: payload?.upgradeRequired || 'creator',
                reason: payload?.reason || 'ai_ops',
                feature: payload?.feature,
                code: payload?.code,
            });
        });
        return unsubscribe;
    }, []);

    // ── First-run onboarding tour ─────────────────────────────────────────
    // Desktop-only spotlight walkthrough of the media panel, AI assistant,
    // timeline, and export button — shown once (see OnboardingTour.jsx /
    // vp_onboarding_tour_seen). Mobile has a completely different layout
    // (these panels live behind bottom sheets, not fixed on screen), so a
    // fixed-position spotlight tour doesn't translate there; this only
    // triggers when the page loaded at desktop width. A short delay lets
    // the panels this points at actually mount before the tour measures
    // their position, rather than racing first paint.
    const [showTour, setShowTour] = React.useState(false);
    // R105 — progress is per USER now (profiles.usage_data.onboarding), so it
    // has to be fetched before anything can be decided. Until it resolves,
    // `shouldShowOnboardingTour()` answers false and `triggerHint` is a no-op,
    // which is the right default: showing nothing for half a second beats
    // flashing a tour at someone who finished it last week on another machine.
    const [progressReady, setProgressReady] = React.useState(false);
    useEffect(() => {
        let cancelled = false;
        loadOnboardingProgress()
            .then(() => { if (!cancelled) setProgressReady(true); })
            .catch(() => { if (!cancelled) setProgressReady(true); });
        return () => { cancelled = true; };
    }, []);

    /**
     * R108 — the panel is collapsed when the rail's active icon is clicked
     * again, which hands the preview and the timeline the whole width. Kept
     * per browser: a collapsed workspace the user set up should still be
     * collapsed tomorrow. Reading it can throw in a private window, and an
     * unreadable preference is simply "not collapsed".
     */
    const [panelCollapsed, setPanelCollapsed] = useState(() => {
        try { return localStorage.getItem('vp_panel_collapsed') === '1'; }
        catch { return false; }
    });
    const persistCollapsed = useCallback((next) => {
        setPanelCollapsed(next);
        try { localStorage.setItem('vp_panel_collapsed', next ? '1' : '0'); }
        catch { /* storage unavailable — the session still honours the choice */ }
    }, []);

    const replayOnboardingWalkthrough = useCallback(async () => {
        await loadOnboardingProgress();
        await resetOnboardingProgress();
        persistCollapsed(false);
        setShowTour(true);
    }, [persistCollapsed]);

    useEffect(() => {
        if (!progressReady || isMobile || !shouldShowOnboardingTour()) return undefined;
        // R108 — the walkthrough points at controls inside the panel, so a
        // workspace left collapsed from a previous session has to open before
        // it starts. A tour that spotlights a hidden element measures zero and
        // silently gives up, which is the failure mode this codebase keeps
        // finding.
        setPanelCollapsed(false);
        const timer = setTimeout(() => setShowTour(true), 600);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [progressReady]);

    // Ensure a session exists from the moment they open the editor
    // sessionChecked: the anonymous-session check has finished. Signed-in
    // users never get a sessionId (getOrCreate returns null for them), so
    // code that must wait for the session waits for this, not for sessionId.
    const [sessionChecked, setSessionChecked] = React.useState(false);
    useEffect(() => {
        let done = false;
        const finish = () => { if (!done) { done = true; setSessionChecked(true); } };
        const timer = setTimeout(finish, 4000); // never block on a hung session request
        Promise.resolve(getOrCreate()).catch(() => {}).finally(() => { clearTimeout(timer); finish(); });
        return () => clearTimeout(timer);
    }, [getOrCreate]);

    // Trigger: 20-minute editing timer
    useEffect(() => {
        if (!isAnonymous) return;
        const t = setTimeout(() => showAuthPrompt('timer'), 20 * 60 * 1000);
        return () => clearTimeout(t);
    }, [isAnonymous, showAuthPrompt]);

    // Trigger: exit intent — mouse leaves the top of the viewport
    useEffect(() => {
        if (!isAnonymous) return;
        const handler = (e) => {
            if (e.clientY < 8) showAuthPrompt('exit_intent');
        };
        document.addEventListener('mouseleave', handler);
        return () => document.removeEventListener('mouseleave', handler);
    }, [isAnonymous, showAuthPrompt]);

    // Trigger: first successful AI operation
    useEffect(() => {
        if (!isAnonymous) return;
        return useAIStore.subscribe((state) => {
            const hasSuccess = state.logs.some(l => l.type === 'success');
            if (hasSuccess) showAuthPrompt('ai_success');
        });
    }, [isAnonymous, showAuthPrompt]);

    const activeTab    = useAIStore(s => s.activeTab);
    // R168: opening the sheet on a tab (☰ → Settings opens it on the LAST
    // tab) left the strip scrolled to the start, so the active tab sat off
    // screen and the strip read as misplaced. Bring the active tab into view
    // whenever the sheet opens or the tab changes. The sheet slides in, so wait
    // one frame for the strip to have its real width.
    useEffect(() => {
        if (!isMobile || mobileSheet !== 'media') return undefined;
        const raf = requestAnimationFrame(() => {
            const el = tabBarRef.current;
            const btn = el?.querySelector(`[data-tour="tab-${activeTab}"]`);
            if (!el || !btn) return;
            const target = btn.offsetLeft - (el.clientWidth - btn.offsetWidth) / 2;
            el.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
            updateTabScrollState();
        });
        return () => cancelAnimationFrame(raf);
    }, [isMobile, mobileSheet, activeTab, updateTabScrollState]);

    const setActiveTab = useAIStore(s => s.setActiveTab);
    // R181: something outside the editor (a run started from the chat) asked
    // to show a panel. On a phone, open the bottom sheet on it; on desktop,
    // make sure the panel is not collapsed.
    const panelRequest = useAIStore(s => s.panelRequest);
    useEffect(() => {
        if (!panelRequest?.tab) return;
        if (isMobile) setMobileSheet('media');
        else persistCollapsed(false);
        // Only when a new request arrives.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [panelRequest]);
    const { plan: userPlan } = useUserPlan();
    const isFree = userPlan === 'free';
    const [assetInitialTab, setAssetInitialTab] = useState('sfx');


    /**
     * One click handler for both switchers. Selecting a different panel always
     * opens it; selecting the one already open closes it. The paid gate and
     * the assets sub-tab default stay where they were.
     */
    const handleSelectTab = useCallback((tab) => {
        if (tab === 'shorts' && isFree) {
            EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, {
                reason: 'paid_feature',
                feature: 'shorts',
                message: t('shortsPanel.lockedMessage', 'AI Shorts repurposing is available on Creator and Pro plans.'),
                upgradeRequired: 'creator',
            });
        }
        if (tab === 'assets') setAssetInitialTab('sfx');
        if (tab === activeTab) {
            const next = !panelCollapsed;
            persistCollapsed(next);
            // R108 — the first time the panel disappears, say how to bring it
            // back. The icon loses its ring and nothing else changes, which is
            // not enough on its own to read as "this is still here".
            if (next) triggerHint('panel_collapsed');
            return;
        }
        setActiveTab(tab);
        persistCollapsed(false);
    }, [activeTab, panelCollapsed, persistCollapsed, setActiveTab, isFree, t]);

    // Toggle a mobile bottom sheet. 'audio' maps to the media panel with the audio tab pre-selected.
    const handleMobileSheet = useCallback((sheet) => {
        setMobileSheet(prev => {
            if (sheet === 'audio') {
                // Audio always opens the media panel at the audio tab; tapping again closes
                if (prev === 'audio') return null;
                setActiveTab('audio');
                return 'audio';
            }
            if (sheet === 'media') setActiveTab('media');
            return prev === sheet ? null : sheet;
        });
    }, [setActiveTab]);

    // Called when user taps a clip action in the context toolbar.
    // Opens the left panel at the appropriate tab.
    const handleClipAction = useCallback((tabName) => {
        setActiveTab(tabName);
        setMobileSheet('media');
        // R108 — asking to edit a clip is asking to see the panel, so a
        // collapsed workspace opens rather than sending the action nowhere.
        persistCollapsed(false);
    }, [setActiveTab, persistCollapsed]);

    // Called when user taps Done in the context toolbar.
    // Closes any open panel and deselects the clip.
    const handleDeselect = useCallback(() => {
        setMobileSheet(null);
        setActiveClip(null);
    }, [setActiveClip]);

    // Called when user taps Delete in the mobile clip context toolbar.
    // Mobile always uses the main-track magnet (CapCut behaviour).
    const handleDeleteClip = useCallback(() => {
        if (activeTrackId && activeClipId) {
            useTimelineStore.getState().rippleDeleteClip(activeTrackId, activeClipId);
        }
        handleDeselect();
    }, [activeTrackId, activeClipId, handleDeselect]);

    const [openMenu, setOpenMenu] = React.useState(null);

    const projectLoaderRef = useRef(null);
    const playerRef = useRef(null);
    const previewSurfaceRef = useRef(null);
    const previewReloadRef = useRef(null);

    // iPhone / iPad Safari: Revideo's media elements need playsinline and a
    // user-gesture unlock, or the preview stays black (utils/iosMediaUnlock.js).
    useEffect(() => installIosMediaUnlock({
        Video: RevideoVideo,
        Audio: RevideoAudio,
        Media: RevideoMedia,
        isPlaying: () => useTimelineStore.getState().isPlaying,
        onPrimed: () => { try { playerRef.current?.requestRender?.(); } catch { /* player not ready */ } },
    }), []);

    const handlePlayerReady = (revideoPlayer) => {
        playerRef.current = revideoPlayer;
        useTimelineStore.getState().setPlayerRef(revideoPlayer);
        console.log("[IDELayout] Revideo Player Ready", revideoPlayer);
        previewReloadRef.current?.attachPlayer(revideoPlayer);

        // Seamless playback recovery: if playback was active when mounting or remounting
        // (e.g. after aspect ratio change during Auto edit), restore seek position and play state.
        if (useTimelineStore.getState().isPlaying) {
            const fps = revideoPlayer.playback?.fps ?? 30;
            setTimeout(() => {
                if (playerRef.current === revideoPlayer) {
                    // Read the store now, not at ready time, so a seek made
                    // in between is kept.
                    const { currentTime } = useTimelineStore.getState();
                    if (Number.isFinite(currentTime) && currentTime >= 0) {
                        revideoPlayer.requestSeek(Math.round(currentTime * fps));
                    }
                    revideoPlayer.togglePlayback(true);
                }
            }, 0);
        }

        // Safety net: if a variables change triggers a Revideo reload while playing,
        // Player.prepare() loop-guard resets seek to frame 0 and pauses playback.
        // Subscribe to onRecalculated and restore position and playback state AFTER prepare() runs.
        if (revideoPlayer.onRecalculated?.subscribe) {
            revideoPlayer.onRecalculated.subscribe(() => {
                const { isPlaying } = useTimelineStore.getState();
                const fps = revideoPlayer.playback?.fps ?? 30;
                setTimeout(() => {
                    // Guard: don't seek/unpause if the player has been replaced by a remount
                    if (playerRef.current === revideoPlayer) {
                        const { currentTime } = useTimelineStore.getState();
                        if (Number.isFinite(currentTime) && currentTime >= 0) {
                            revideoPlayer.requestSeek(Math.round(currentTime * fps));
                        }
                        if (isPlaying) {
                            revideoPlayer.togglePlayback(true);
                        }
                    }
                }, 0);
            });
        }

        // If the player stays paused while the store says "playing" (it can
        // pause itself during a preview reload), make the store agree. The
        // delay lets the two recoveries above resume playback first.
        if (revideoPlayer.onStateChanged?.subscribe) {
            let resyncTimer = null;
            revideoPlayer.onStateChanged.subscribe((state) => {
                clearTimeout(resyncTimer);
                if (!state?.paused) return;
                resyncTimer = setTimeout(() => {
                    if (playerRef.current !== revideoPlayer) return;
                    if (!revideoPlayer.playerState?.current?.paused) return;
                    useTimelineStore.getState().syncPlayingFromPlayer(false);
                }, 1000);
            });
        }
    };

    // Per-range selective grading writes through the same clip grading state
    // consumed by the realtime player and the export compiler.
    const handleSelectiveGradingChange = (range, key, value) => {
        if (!activeClip || !activeTrackId) return;
        const currentGrading = activeClip.grading || {};
        const currentSelective = currentGrading.selective || {};
        const newSelective = {
            ...currentSelective,
            [range]: {
                ...(currentSelective[range] || { hue: 0, sat: 0, lum: 0 }),
                [key]: value
            }
        };
        // Same reasoning as handleGradingChange: a selective-colour edit is
        // still a manual per-clip edit, so it must be protected from being
        // overwritten by a project-wide LUT apply/clear too.
        updateClip(activeTrackId, activeClip.id, {
            grading: { ...currentGrading, selective: newSelective, _manuallyAdjusted: true }
        });
    };

    const EFFECTS = [
        { id: 'fx-blur', name: 'Blur', icon: '🌫️', filter: 'blur(5px)' },
        { id: 'fx-grayscale', name: 'B&W', icon: '⚫', filter: 'grayscale(100%)' },
        { id: 'fx-sepia', name: 'Sepia', icon: '🟤', filter: 'sepia(100%)' },
        { id: 'fx-invert', name: 'Invert', icon: '🔄', filter: 'invert(100%)' },
        { id: 'fx-brightness', name: 'Bright', icon: '☀️', filter: 'brightness(150%)' },
        { id: 'fx-contrast', name: 'Contrast', icon: '🌓', filter: 'contrast(150%)' },
    ];

    const detectAspectRatio = (width, height) => {
        if (!width || !height) return null;
        const r = width / height;
        const ratios = [
            { label: '9:16', value: 9 / 16 },
            { label: '1:1', value: 1 },
            { label: '4:3', value: 4 / 3 },
            { label: '4:5', value: 4 / 5 },
            { label: '21:9', value: 21 / 9 },
            { label: '16:9', value: 16 / 9 },
        ];
        let closest = '16:9', minDiff = Infinity;
        ratios.forEach(({ label, value }) => {
            const diff = Math.abs(r - value);
            if (diff < minDiff) { minDiff = diff; closest = label; }
        });
        return closest;
    };

    // Resolve the display orientation from the generated proxy. FFmpeg
    // autorotates that proxy, so its aspect is authoritative when the source
    // file stores portrait footage as landscape dimensions plus a rotate tag.
    const applyProxyDimensions = async (assetId, data, ratioBefore, shouldAffectTimeline = true) => {
        try {
            let dims = Number(data?.width) > 0 && Number(data?.height) > 0
                ? { width: Number(data.width), height: Number(data.height) } : null;
            if (!dims && data?.proxyUrl) {
                dims = await probeVideoUrlDimensions(new URL(data.proxyUrl, window.location.origin).href);
            }
            if (!dims) return;
            const st = useTimelineStore.getState();
            const asset = (st.assets || []).find(a => a.id === assetId);
            const current = asset?.resolution;
            const proxyAspect = dims.width / dims.height;
            let resolution = current?.w > 0 && current?.h > 0
                ? { w: Number(current.w), h: Number(current.h) }
                : { w: dims.width, h: dims.height };
            let orientationStatus = 'verified-upright';
            let resolutionChanged = !(current?.w > 0 && current?.h > 0);
            if (current?.w > 0 && current?.h > 0) {
                const directAspect = Number(current.w) / Number(current.h);
                const swappedAspect = Number(current.h) / Number(current.w);
                const directError = Math.abs(Math.log(directAspect / proxyAspect));
                const swappedError = Math.abs(Math.log(swappedAspect / proxyAspect));
                if (swappedError + 0.025 < directError) {
                    resolution = { w: Number(current.h), h: Number(current.w) };
                    orientationStatus = 'corrected-rotation';
                    resolutionChanged = true;
                } else if (directError > 0.025) {
                    // Preserve native resolution when only orientation was
                    // swapped; otherwise fall back to the upright proxy shape.
                    resolution = { w: dims.width, h: dims.height };
                    orientationStatus = 'proxy-shape-used';
                    resolutionChanged = true;
                }
            }
            if (asset) {
                st.updateAsset(assetId, {
                    ...(resolutionChanged ? { resolution } : {}),
                    orientation: {
                        status: orientationStatus,
                        displayWidth: dims.width,
                        displayHeight: dims.height,
                        displayAspect: proxyAspect,
                    },
                });
            }
            const detected = detectAspectRatio(dims.width, dims.height);
            let reframedByAspectChange = false;
            if (shouldAffectTimeline && detected && ratioBefore && st.aspectRatio === ratioBefore && detected !== st.aspectRatio) {
                st.setAspectRatio(detected);
                reframedByAspectChange = true;
                console.log(`[IDELayout] Aspect ratio from upright proxy: ${detected}`);
            }
            if (shouldAffectTimeline && resolutionChanged && !reframedByAspectChange) {
                const result = useTimelineStore.getState().reframeToFrame?.();
                if (result?.reframed) console.log(`[IDELayout] Reframed ${result.reframed} clip(s) after resolving source orientation.`);
            }
        } catch (err) {
            console.warn('[IDELayout] could not read the proxy size:', err.message);
        }
    };

    const handleFileImport = async (e) => {
        const files = Array.from(e.target.files);
        if (files.length > 0) {
            const mobileFlowBeforeImport = useMobileFlowStore.getState();
            const timelineBeforeImport = useTimelineStore.getState();
            const hasExistingTimelineMedia = (timelineBeforeImport.tracks || []).some(track => (track.clips || []).length > 0);
            const isFreshMobileCreation = isMobile && !e.referenceMaterial && (
                (mobileFlowBeforeImport.active && mobileFlowBeforeImport.step === 'outcome')
                || (!hasExistingTimelineMedia && !(timelineBeforeImport.assets || []).some(asset => !asset.assistantReference))
            );
            // Any first upload on a blank mobile project enters the same guided
            // creation path, including imports started from the editor picker.
            // Reference attachments remain chat-only and never start a project flow.
            if (isFreshMobileCreation && !mobileFlowBeforeImport.active) {
                mobileFlowBeforeImport.open();
                trackEvent('mobile_short_flow_opened', { source: 'editor_upload' });
            }
            console.log("📂 Files Selected:", files.length);
            // Mobile: show "Opening your video" while the files are probed
            // (reading metadata can take seconds on a phone before the asset,
            // and its upload progress, exist).
            const firstVideo = e.referenceMaterial ? null : files.find(f => mediaKindForFile(f).kind === 'video');
            if (firstVideo) useAIStore.getState().setOpeningFile({ name: firstVideo.name, at: Date.now() });

            const processedAssets = [];
            const rejectedFiles = [];
            // Detect the starting frame from the first upload only while the
            // timeline is empty. Later bin imports must not change the edit's
            // aspect ratio or trigger a full-timeline reframe.
            let ratioSet = false;

            for (const file of files) {
                const classification = mediaKindForFile(file);
                if (!classification.kind) {
                    rejectedFiles.push(`${file.name}: ${classification.error}`);
                    continue;
                }
                const url = URL.createObjectURL(file);
                let metadata = { duration: 0, fps: 30, width: 0, height: 0, thumbnail: null };

                try {
                    const probeResult = await probeMedia(file);
                    metadata = { ...metadata, ...probeResult };
                } catch (err) {
                    URL.revokeObjectURL(url);
                    rejectedFiles.push(`${file.name}: ${err?.message || 'The media could not be read.'}`);
                    continue;
                }

                const probeError = validateMediaProbe(classification.kind, metadata);
                if (probeError) {
                    URL.revokeObjectURL(url);
                    rejectedFiles.push(`${file.name}: ${probeError}`);
                    continue;
                }
                const isVideo = classification.kind === 'video';
                const isImage = classification.kind === 'image';
                const imageAnalysisAllowed = isImage && file.size <= 15 * 1024 * 1024;

                // Set the initial aspect ratio before adding the first source so
                // the player mounts in the right frame. Existing edits keep their
                // chosen aspect ratio when additional source assets are imported.
                if (isVideo && !e.referenceMaterial && !hasExistingTimelineMedia && !ratioSet && metadata.width && metadata.height) {
                    const detected = detectAspectRatio(metadata.width, metadata.height);
                    if (detected) {
                        useTimelineStore.getState().setAspectRatio(detected);
                        ratioSet = true;
                        console.log(`[IDELayout] Auto-detected aspect ratio: ${detected}`);
                    }
                }
                // Reconcile dimensions against the proxy once it exists. This
                // backfills failed probes and corrects containers whose encoded
                // dimensions disagree with their upright display orientation.
                //
                // This USED to be gated on `!ratioSet`, a flag that only tracks
                // whether an EARLIER file in this same multi-file upload already
                // set the PROJECT's aspect ratio. applyProxyDimensions is the only
                // code path that ever backfills asset.resolution when the client
                // probe fails -- so for the 2nd+ video in a batch, once an earlier
                // file had already set `ratioSet = true`, this never ran again for
                // this file, and that asset's resolution stayed null permanently.
                // agent/shortTimeline.js's aspectOf() has no way to determine an
                // unknown shape, so fillFrameCrop() returns null and the clip is
                // left uncropped in every short made from it forever -- a short
                // that renders pillarboxed/shrunk in the 9:16 player instead of
                // filling the frame, with no error anywhere to explain it.
                //
                // Whether THIS FILE needs its dimensions backfilled is independent
                // of the project-wide ratio-already-set flag, so it is no longer
                // part of this condition; applyProxyDimensions() already guards
                // the one thing that DOES need `ratioSet`-like protection -- not
                // clobbering an aspect ratio someone else set in the meantime --
                // internally, via its own `st.aspectRatio === ratioBefore` check.
                // Always reconcile video dimensions against the autorotated
                // proxy, even when the browser probe succeeded: some containers
                // report encoded dimensions while the video itself displays
                // upright.
                const ratioBeforeProxy = isVideo && !e.referenceMaterial ? useTimelineStore.getState().aspectRatio : null;

                const assetId = `asset-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

                const assetEntry = {
                    id: assetId,
                    name: file.name,
                    userUploaded: true,
                    source: 'user_upload',
                    assistantReference: Boolean(e.referenceMaterial),
                    type: isVideo ? 'video' : file.type.startsWith('image') ? 'image' : 'audio',
                    visualAnalysisRequested: !e.referenceMaterial && (isVideo || imageAnalysisAllowed),
                    url: url,
                    file: file,
                    fileSize: file.size,
                    proxyUrl: null,
                    isProxying: isVideo || isImage,
                    uploadPhase: isVideo || isImage ? 'uploading' : 'ready',
                    uploadStartTime: Date.now(),
                    thumbnail: metadata.thumbnail,
                    sourceDuration: metadata.duration,
                    duration: metadata.duration,
                    fps: metadata.fps,
                    resolution: metadata.width && metadata.height ? { w: metadata.width, h: metadata.height } : null
                };
                processedAssets.push(assetEntry);
                // Register the asset NOW, not with the batch at the end of the
                // loop. Every uploadProgress / uploadPhase callback below goes
                // through updateAsset, which silently does nothing for an id the
                // store has never seen — so with several files selected the
                // progress of all of them used to be thrown away and the upload
                // card had nothing to show. addAssets skips ids it already has,
                // so the batch call at the end stays harmless.
                useTimelineStore.getState().addAssets([assetEntry]);
                const setVisualAnalysisRequested = (requested) => {
                    assetEntry.visualAnalysisRequested = requested;
                    useTimelineStore.getState().updateAsset(assetId, { visualAnalysisRequested: requested });
                };

                if (e.referenceMaterial) {
                    // Guidance media has its own storage namespace and DB row.
                    // It must never enter proxy generation, transcription, the
                    // ordinary asset analyzer, or the active-source fields.
                    if (!isVideo && !isImage) {
                        processedAssets.splice(processedAssets.indexOf(assetEntry), 1);
                        // It was registered in the store before the upload ran,
                        // so dropping it from the batch is not enough any more.
                        useTimelineStore.getState().removeAsset(assetId);
                        URL.revokeObjectURL(url);
                        throw new Error('Only image and video files can be attached as chat references.');
                    }
                    try {
                        const stored = await ProxyService.uploadReference(
                            file,
                            assetId,
                            useTimelineStore.getState().projectId || null,
                            progress => useTimelineStore.getState().updateAsset(assetId, { uploadProgress: progress }),
                        );
                        const persistedReference = {
                            url: stored.mediaUrl,
                            proxyUrl: stored.mediaUrl,
                            sourceUrl: stored.sourceUrl,
                            gcsPath: stored.gcsPath,
                            mimeType: stored.mimeType,
                            fileSize: stored.size || file.size,
                            visualAnalysisRequested: false,
                            isProxying: false,
                            uploadPhase: 'ready',
                            uploadError: null,
                        };
                        Object.assign(assetEntry, persistedReference);
                        useTimelineStore.getState().updateAsset(assetId, persistedReference);
                        URL.revokeObjectURL(url);
                        // Analyze the visual grammar as soon as the reference
                        // is safely stored. Keep attachment responsive; Auto's
                        // finishing step will join this same request if it
                        // starts before analysis completes.
                        useTimelineStore.getState().updateAsset(assetId, { referenceAnalysisStatus: 'analyzing' });
                        warmReferenceStyleProfile(assetId, {
                            onReady: analysis => useTimelineStore.getState().updateAsset(assetId, {
                                visualStyleProfile: analysis?.profile || null,
                                referenceAudioSummary: analysis?.referenceAudioSummary || null,
                                referenceAnalysisStatus: analysis?.profile || analysis?.referenceAudioSummary ? 'ready' : 'unavailable',
                            }),
                            onError: error => {
                                useTimelineStore.getState().updateAsset(assetId, { referenceAnalysisStatus: 'failed' });
                                console.warn(`[IDELayout] reference style analysis failed for "${file.name}":`, error.message);
                            },
                        }).catch(() => {});
                    } catch (uploadError) {
                        processedAssets.splice(processedAssets.indexOf(assetEntry), 1);
                        // It was registered in the store before the upload ran,
                        // so dropping it from the batch is not enough any more.
                        useTimelineStore.getState().removeAsset(assetId);
                        URL.revokeObjectURL(url);
                        console.warn(`[IDELayout] reference upload failed for "${file.name}":`, uploadError.message);
                        throw uploadError;
                    }
                    continue;
                }

                if (isVideo) {
                    // 'processing' is set when the upload has REALLY finished
                    // (onUploadComplete below). It used to be a fixed 5s timer,
                    // which also flipped files still waiting for an upload slot
                    // (proxyService caps simultaneous uploads) to "processing".

                    const userId = sessionId || 'anon';
                    // Track whether early transcription already started (via onUploadComplete).
                    // This prevents a duplicate job when the proxy .then() resolves.
                    let earlyTranscriptionPath = null;
                    // Set once the parallel (pre-proxy) analysis request succeeds, so the
                    // post-proxy path below doesn't queue the same asset twice.
                    let assetAnalysisQueued = false;

                    ProxyService.uploadAndGenerateProxy(
                        file,
                        userId,
                        (progress) => {
                            useTimelineStore.getState().updateAsset(assetId, { uploadProgress: progress });
                        },
                        (gcsPath) => {
                            // ⚡ File landed on GCS — start transcription NOW, in parallel
                            // with proxy encoding. Whisper and FFmpeg proxy run simultaneously.
                            useTimelineStore.getState().updateAsset(assetId, { uploadPhase: 'processing', uploadProgress: 100 });
                            if (gcsPath) {
                                earlyTranscriptionPath = gcsPath;
                                // Record the per-asset storage path. uploadedFilePath is a
                                // SINGLE global field, so with several uploads each one
                                // overwrote the last and every command then targeted
                                // whichever file happened to finish last. Keep the global
                                // for the first upload only (back-compat for single-file
                                // flows) and always store the per-asset path alongside it.
                                useTimelineStore.getState().updateAsset(assetId, { gcsPath });
                                if (!useTimelineStore.getState().uploadedFilePath) {
                                    useTimelineStore.getState().setUploadedFilePath(gcsPath);
                                }
                                transcriptionManager.startBackgroundTranscription(gcsPath, {
                                    platform: null,
                                    targetDuration: null,
                                });
                                console.log(`[IDELayout] ⚡ Early transcription started: ${gcsPath}`);

                                // Media intelligence runs here — the moment the file is on
                                // GCS — so scene/content analysis happens IN PARALLEL with
                                // proxy encoding rather than waiting for it. Both read the
                                // same raw upload, so there's no ordering dependency, and
                                // the Brain gets footage-aware context far sooner.
                                (async () => {
                                    try {
                                        const { authFetch } = await import('../utils/authFetch.js');
                                        const { fetchWithRateLimitRetry } = await import('../utils/retryOn429.js');
                                        const resp = await fetchWithRateLimitRetry(() => authFetch('/api/brain/analyze-asset', {
                                            method: 'POST',
                                            body: JSON.stringify({
                                                assetId,
                                                gcsPath,
                                                name: file.name,
                                                projectId: useTimelineStore.getState().projectId || null,
                                                isReference: Boolean(e.referenceMaterial),
                                            }),
                                        }), { label: 'analyze-asset' });
                                        assetAnalysisQueued = resp.ok;
                                        setVisualAnalysisRequested(resp.ok);
                                        console.log(resp.ok
                                            ? `[IDELayout] 🧠 media intelligence queued (parallel with proxy) for "${file.name}"`
                                            : `[IDELayout] asset analysis not queued (${resp.status}) — Brain advice stays generic for "${file.name}"`);
                                    } catch (e) {
                                        setVisualAnalysisRequested(false);
                                        console.warn('[IDELayout] asset analysis request failed (non-critical):', e.message);
                                    }
                                })();
                            }
                        },
                    )
                        .then(data => {
                            if (!data) {
                                console.warn('[IDELayout] Proxy job resolved with null result — job may have completed before SSE could read returnvalue');
                                // Marking the asset "ready" with NO playable URL left the
                                // player with nothing to load — a blank dark canvas — and
                                // the waveform with no source. When the raw upload path is
                                // known we can still play the original through the GCS
                                // media proxy: heavier than the proxy encode, but working.
                                const fallbackRaw = earlyTranscriptionPath || null;
                                if (fallbackRaw) {
                                    const GCS_BUCKET_FB = import.meta.env.VITE_GCS_BUCKET_NAME || 'viral-pilot_bucket';
                                    useTimelineStore.getState().updateAsset(assetId, {
                                        proxyUrl:    `/api/proxy/gcs-media/${fallbackRaw}`,
                                        sourceUrl:   `https://storage.googleapis.com/${GCS_BUCKET_FB}/${fallbackRaw}`,
                                        isProxying:  false,
                                        uploadPhase: 'ready',
                                    });
                                    console.warn(`[IDELayout] Falling back to the raw upload for playback: ${fallbackRaw}`);
                                } else {
                                    // No raw path either: the upload never landed. uploadError
                                    // lets the mobile upload UI offer Try again (nothing else reads it).
                                    useTimelineStore.getState().updateAsset(assetId, { isProxying: false, uploadPhase: 'ready', uploadError: 'upload_not_stored' });
                                }
                                return;
                            }
                            console.log(`[IDELayout] Proxy Ready: ${data.proxyUrl}`);

                            // Build the full raw GCS URL so the export route can
                            // download the source directly without guessing the path.
                            const GCS_BUCKET = import.meta.env.VITE_GCS_BUCKET_NAME || 'viral-pilot_bucket';
                            const rawGcsUrl = data.rawGcsPath
                                ? `https://storage.googleapis.com/${GCS_BUCKET}/${data.rawGcsPath}`
                                : null;

                            useTimelineStore.getState().updateAsset(assetId, {
                                proxyUrl: data.proxyUrl,
                                sourceUrl: rawGcsUrl || undefined,
                                isProxying: false,
                                uploadPhase: 'ready'
                            });
                            if (isVideo) applyProxyDimensions(assetId, data, ratioBeforeProxy, !e.referenceMaterial && !hasExistingTimelineMedia);

                            // Backfill sourceUrl on any clips already placed on the
                            // timeline that belong to this asset — they were added
                            // before the upload resolved, so they still have blob URLs.
                            if (rawGcsUrl) {
                                const { tracks } = useTimelineStore.getState();
                                tracks.forEach(track => {
                                    (track.clips || []).forEach(clip => {
                                        if (clip.assetId === assetId) {
                                            useTimelineStore.getState().updateClip(track.id, clip.id, {
                                                sourceUrl: rawGcsUrl,
                                                url: rawGcsUrl,
                                            }, { skipHistory: true });
                                        }
                                    });
                                });
                            }
                            // Persist proxyUrl immediately — the debounced autosave only
                            // fires on timeline events, so without this explicit call the
                            // proxyUrl would be missing from localStorage on page refresh.
                            useTimelineStore.getState().saveProject();

                            if (data.originalPath) {
                                useTimelineStore.getState().setUploadedFilePath(data.originalPath);
                            }
                            // Start (or retry) transcription — the early parallel attempt
                            // may have failed (e.g. 401 before auth was established, or
                            // GCS path was null on the legacy upload path).
                            //
                            // BUG THIS GUARD USED TO MISS: `alreadyRunning` only covers the
                            // states where a call in flight is still active or already
                            // succeeded (transcribing/analyzing/ready). By the time proxy
                            // encoding finishes for a large file, the EARLY attempt (kicked
                            // off the moment the raw upload landed on GCS, in parallel with
                            // proxy encoding) has often already TIMED OUT — Whisper +
                            // diarization on a long 4K interview can exceed the 300s budget —
                            // and TranscriptionManager's `finally` block has already cleared
                            // its in-flight controller and set status to FAILED. FAILED isn't
                            // "already running", so this fired a SECOND full pipeline
                            // (diarize → fallback transcribe, another 300s budget) against the
                            // exact same file. Two full transcription attempts running back to
                            // back doubled load on a worker that's already the documented
                            // bottleneck for exactly this kind of job (R24), which is what
                            // dragged waveform extraction and background scene analysis down
                            // with it into their own timeouts in the same session.
                            //
                            // The fix: don't blindly retry the IDENTICAL path that already
                            // failed. A timeout means the underlying job genuinely didn't
                            // finish in time — re-running the same call immediately is very
                            // likely to fail the same way, not recover. Only start a fresh
                            // attempt when this is a genuinely different path (the legacy
                            // upload path where the early attempt never got a gcsPath at all)
                            // or the manager is sitting IDLE (no attempt was made yet).
                            {
                                const tmStatus = transcriptionManager.getStatus().status;
                                const alreadyRunning = tmStatus === 'transcribing' || tmStatus === 'analyzing' || tmStatus === 'ready';
                                const transcriptPath = data.rawGcsPath || data.originalPath;
                                const alreadyAttemptedThisFile =
                                    !!earlyTranscriptionPath && transcriptPath === earlyTranscriptionPath &&
                                    (tmStatus === 'failed' || alreadyRunning);

                                if (!alreadyRunning && !alreadyAttemptedThisFile && transcriptPath) {
                                    transcriptionManager.startBackgroundTranscription(transcriptPath, {
                                        platform: null,
                                        targetDuration: null,
                                    });
                                } else if (alreadyAttemptedThisFile && tmStatus === 'failed') {
                                    // NOTE: there is currently no UI affordance that re-triggers
                                    // startBackgroundTranscription() after a failure — nothing
                                    // subscribes to EVENT_TYPES.TRANSCRIPTION_FAILED to offer a
                                    // retry. Until one exists, a genuinely failed transcription
                                    // (as opposed to this now-suppressed duplicate) has no
                                    // recovery path other than re-importing the clip. Worth a
                                    // manual retry control in TranscriptPanel.jsx as a follow-up.
                                    console.warn(
                                        `[IDELayout] Skipping automatic transcription retry for "${transcriptPath}" — ` +
                                        `the early parallel attempt already failed for this exact file. ` +
                                        `Re-running the identical request immediately is unlikely to succeed and would ` +
                                        `double load on an already-timed-out job.`
                                    );
                                }
                            }
                            // Store the GCS raw path so AI API calls (silence, filler, denoise)
                            // can locate the file via the worker's GCS fallback.
                            // rawGcsPath (e.g. "raw/{userId}/{filename}") is the canonical GCS key;
                            // proxyPath / originalPath are temp-relative and only exist locally.
                            const rawFilePath = data.rawGcsPath || data.proxyPath || data.originalPath;
                            if (rawFilePath) {
                                useTimelineStore.getState().setUploadedFile({ name: rawFilePath });
                                useTimelineStore.getState().setUploadedFilePath(rawFilePath);
                                useTimelineStore.getState().updateAsset(assetId, { gcsPath: data.rawGcsPath || rawFilePath });
                                console.log(`[IDELayout] uploadedFile path set: ${rawFilePath}`);
                                trackEvent('video_uploaded');

                                // FALLBACK ONLY: the analysis is normally queued earlier, in
                                // parallel with proxy encoding (see the onUploadComplete
                                // callback above). This covers the legacy upload path where
                                // that callback never fired with a gcsPath.
                                if (!assetAnalysisQueued) (async () => {
                                    try {
                                        const { authFetch } = await import('../utils/authFetch.js');
                                        const resp = await authFetch('/api/brain/analyze-asset', {
                                            method: 'POST',
                                            body: JSON.stringify({
                                                assetId,
                                                gcsPath:   data.rawGcsPath || rawFilePath,
                                                name:      file.name,
                                                projectId: useTimelineStore.getState().projectId || null,
                                                isReference: Boolean(e.referenceMaterial),
                                            }),
                                        });
                                        if (!resp.ok) {
                                            setVisualAnalysisRequested(false);
                                            console.warn(`[IDELayout] asset analysis not queued (${resp.status}) — Brain advice will stay generic for "${file.name}"`);
                                        } else {
                                            setVisualAnalysisRequested(true);
                                            console.log(`[IDELayout] 🧠 media intelligence queued for "${file.name}"`);
                                        }
                                    } catch (e) {
                                        setVisualAnalysisRequested(false);
                                        console.warn('[IDELayout] asset analysis request failed (non-critical):', e.message);
                                    }
                                })();
                                else setVisualAnalysisRequested(true);
                            } else {
                                setVisualAnalysisRequested(false);
                                console.warn('[IDELayout] Proxy job result missing proxyPath and originalPath — AI API calls will not work');
                            }

                            const dur = assetEntry.sourceDuration || assetEntry.duration || 0;

                            // ── Contextual placeholder hint ───────────────────────
                            // Fires ~800ms after proxy so the timeline has rendered.
                            // Sets the input placeholder ("Try: ...") based on
                            // duration/content type — a passive UI hint only. This
                            // used to ALSO post its own "here's what I can do" ROKA
                            // chat bubble here, which duplicated (and could disagree
                            // with) BrainPanel's asset_added analysis below — ROKA
                            // now speaks once, through the Brain. See
                            // ReasoningPanel.jsx's asset_added advisory trigger.
                            if (processedAssets.length === 1) {
                                setTimeout(() => {
                                    const aiStore = useAIStore.getState();
                                    const videoType = detectVideoType(
                                        file.name,
                                        assetEntry.resolution,
                                        dur,
                                        assetEntry.fps,
                                    );
                                    aiStore.setContextualSuggestion(
                                        CONTEXTUAL_SUGGESTION[videoType] ?? 'make it more dynamic'
                                    );
                                }, 800);
                            }

                            // ── Thumbnail capture ─────────────────────────────────
                            // Trigger right after the first proxy completes — the file
                            // is guaranteed to exist at this moment (local or GCS).
                            // Only capture if the project has no thumbnail yet.
                            setTimeout(async () => {
                                try {
                                    const { projectId: pid, tracks: t, assets: a } =
                                        useTimelineStore.getState();
                                    if (!pid) return;
                                    // Quick check: does the project already have a thumbnail?
                                    const { getProject } = await import('../lib/projectsApi.js');
                                    const proj = await getProject(pid);
                                    if (proj?.thumbnail_url) return; // already done
                                    const { captureProjectThumbnail } = await import(
                                        '../utils/captureProjectThumbnail.js'
                                    );
                                    await captureProjectThumbnail(pid, t, a);
                                } catch (err) {
                                    console.warn('[IDELayout] Thumbnail capture after proxy failed:', err.message);
                                }
                            }, 1500); // short delay so the player has loaded the new proxyUrl

                            // ── Proactive talking-head / on-camera video detection ────
                            // Any single-camera recording longer than 90 s — talking
                            // head, vlog, selfie, tutorial, whatever — gets a background
                            // analysis that surfaces what's hurting engagement and what
                            // we can do about it. Fires 3 s after proxy so thumbnail
                            // capture goes first.
                            if (dur > 90 && processedAssets.length === 1 && rawFilePath) {
                                setTimeout(async () => {
                                    const aiStore = useAIStore.getState();
                                    try {
                                        // Lazy-import so the initial bundle stays light.
                                        const { authFetch }     = await import('../utils/authFetch.js');
                                        const { pollJobResult } = await import('../utils/jobPoller.js');

                                        const res = await authFetch('/api/interview/analyze', {
                                            method: 'POST',
                                            body:   JSON.stringify({ filename: rawFilePath }),
                                        });

                                        // Silently bail on auth / plan-gate errors — no scary UI.
                                        if (!res.ok) {
                                            console.warn('[IDELayout] Background video analysis non-ok:', res.status);
                                            return;
                                        }

                                        const { jobId } = await res.json();
                                        if (!jobId) return;

                                        const result = await pollJobResult(jobId);
                                        if (!result?.summary) return;

                                        const {
                                            fillerCount,
                                            deadAirCount,
                                            deadAirSaved,
                                            thinkingCount,
                                        } = result.summary;

                                        // Only surface findings if there's something meaningful to report.
                                        const killers = [];
                                        if (deadAirCount > 0) killers.push(`${deadAirCount} silent gaps (${deadAirSaved}s of dead air)`);
                                        if (fillerCount  > 0) killers.push(`${fillerCount} filler words`);
                                        if (thinkingCount > 0) killers.push(`${thinkingCount} thinking pauses`);

                                        if (killers.length > 0) {
                                            // Put one measured cleanup proposal in the chat after
                                            // the uploaded clip is ready. The Run button uses the
                                            // normal edit pipeline and remains user-approved.
                                            const longSilenceSeconds = Math.max(0, Number(deadAirSaved) || 0);
                                            const fillerSeconds = Math.max(0, Number(fillerCount) || 0) * 0.3;
                                            const savedSeconds = Math.round(longSilenceSeconds + fillerSeconds);
                                            const currentSeconds = Math.max(0, Number(dur) || 0);
                                            const afterSeconds = Math.max(0, currentSeconds - savedSeconds);
                                            const french = isFrenchUi();
                                            const cleanupLabel = french ? 'Supprimer les silences longs et les mots de remplissage' : 'Remove long silences and filler words';
                                            const formatDuration = value => {
                                                const seconds = Math.max(0, Math.round(Number(value) || 0));
                                                return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
                                            };
                                            const beforeLabel = formatDuration(currentSeconds);
                                            const afterLabel = formatDuration(afterSeconds);
                                            if ((Number(deadAirCount) || 0) > 0 || (Number(fillerCount) || 0) > 0) {
                                                aiStore.addLog({
                                                    id: `upload-cleanup-proposal-${assetId}`,
                                                    type: 'command_suggestions',
                                                    message: french
                                                        ? `Analyse terminée : ${deadAirCount || 0} silences longs, ${fillerCount || 0} hésitations. ${beforeLabel} → environ ${afterLabel}.`
                                                        : `Analysis complete: ${deadAirCount || 0} long silences, ${fillerCount || 0} fillers. ${beforeLabel} → about ${afterLabel}.`,
                                                    commandSuggestions: [{ command: cleanupLabel, label: french ? 'Appliquer le nettoyage' : 'Apply cleanup', detail: `${beforeLabel} → ${afterLabel}` }],
                                                    timestamp: new Date().toLocaleTimeString(),
                                                });
                                            }
                                            // NOTE: this used to also post its own "Scan complete —
                                            // I found: ..." ROKA chat bubble, ~3s after upload — a
                                            // third independent voice arriving after (and possibly
                                            // contradicting) BrainPanel's asset_added analysis. Removed
                                            // per the "one ROKA voice" requirement — the Brain doesn't
                                            // currently see filler/dead-air counts from this scan, so
                                            // that specific insight is silently dropped for now rather
                                            // than shown out of sync. Feeding this data into
                                            // server/brain/ContextEngine.js so the Brain's own message
                                            // can mention it is the correct long-term fix.
                                            aiStore.setContextualSuggestion(
                                                (fillerCount > 0 || deadAirCount > 0)
                                                    ? 'make it more dynamic'
                                                    : 'make it feel multi-camera'
                                            );
                                        }
                                        // If nothing found: stay quiet — the Brain's asset_added
                                        // analysis is the single source of guidance now.

                                    } catch (err) {
                                        // Best-effort: if this fails the user just misses
                                        // the proactive message — no error shown in the UI.
                                        console.warn('[IDELayout] Background video analysis failed:', err.message);
                                    }
                                }, 3000);
                            }
                        })
                        .catch(err => {
                            console.error(`[IDELayout] Proxy generation failed for ${file.name}`, err);
                            // Same reasoning as the null-result branch above: without a
                            // URL the asset renders as a blank dark player. If the raw
                            // file reached storage before the encode failed, play that.
                            const fallbackRaw = earlyTranscriptionPath || null;
                            if (fallbackRaw) {
                                const GCS_BUCKET_FB = import.meta.env.VITE_GCS_BUCKET_NAME || 'viral-pilot_bucket';
                                useTimelineStore.getState().updateAsset(assetId, {
                                    proxyUrl:    `/api/proxy/gcs-media/${fallbackRaw}`,
                                    sourceUrl:   `https://storage.googleapis.com/${GCS_BUCKET_FB}/${fallbackRaw}`,
                                    isProxying:  false,
                                    uploadPhase: 'ready',
                                });
                                console.warn(`[IDELayout] Proxy failed — playing the raw upload instead: ${fallbackRaw}`);
                                return;
                            }
                            // No raw path: the upload itself failed. uploadError lets the
                            // mobile upload UI offer Try again (nothing else reads it).
                            useTimelineStore.getState().updateAsset(assetId, { isProxying: false, uploadPhase: 'ready', uploadError: err?.message || 'upload_failed' });
                        });
                } else if (file.type.startsWith('image')) {
                    // Persist uploaded images so chat references, saved projects,
                    // and server-side export all point at a playable URL.
                    const MAX_IMAGE_ANALYSIS_BYTES = 15 * 1024 * 1024;
                    await (async () => {
                        let gcsPath = null;
                        try {
                            const { authFetch } = await import('../utils/authFetch.js');
                            const form = new FormData();
                            form.append('image', file);
                            const stored = await authFetch('/api/assets/image', { method: 'POST', body: form });
                            if (!stored.ok) throw new Error(`Image storage failed (${stored.status})`);
                            const media = await stored.json();
                            gcsPath = media.gcsPath || null;
                            const persistedImage = {
                                url: media.mediaUrl,
                                proxyUrl: media.mediaUrl,
                                sourceUrl: media.sourceUrl || media.gcsPath,
                                gcsPath,
                                isProxying: false,
                                uploadPhase: 'ready',
                                uploadError: null,
                            };
                            // The import batch is inserted into the store after
                            // every selected file has been prepared. Keep the
                            // batch record in sync as well as updating an asset
                            // that may already have been inserted by another flow.
                            Object.assign(assetEntry, persistedImage);
                            useTimelineStore.getState().updateAsset(assetId, persistedImage);
                            const live = useTimelineStore.getState();
                            live.tracks.forEach(track => (track.clips || []).filter(clip => clip.assetId === assetId).forEach(clip => {
                                live.updateClip(track.id, clip.id, { url: media.mediaUrl, sourceUrl: media.sourceUrl || media.gcsPath }, { skipHistory: true });
                            }));
                        } catch (uploadError) {
                            const fallbackImage = { isProxying: false, uploadPhase: 'ready', uploadError: 'image_persistence_failed' };
                            Object.assign(assetEntry, fallbackImage);
                            useTimelineStore.getState().updateAsset(assetId, fallbackImage);
                            console.warn(`[IDELayout] image storage failed for "${file.name}":`, uploadError.message);
                        }

                        if (file.size > MAX_IMAGE_ANALYSIS_BYTES) {
                            setVisualAnalysisRequested(false);
                            console.warn(`[IDELayout] "${file.name}" is too large for automatic content analysis (${Math.round(file.size / 1024 / 1024)}MB) — it can still be used manually.`);
                            return;
                        }
                        try {
                            const analysis = {
                                assetId,
                                name: file.name,
                                projectId: useTimelineStore.getState().projectId || null,
                                isReference: Boolean(e.referenceMaterial),
                            };
                            if (gcsPath) analysis.gcsPath = gcsPath;
                            else {
                                const imageBase64 = await new Promise((resolve, reject) => {
                                    const reader = new FileReader();
                                    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
                                    reader.onerror = reject;
                                    reader.readAsDataURL(file);
                                });
                                analysis.imageBase64 = imageBase64;
                            }
                            const { authFetch } = await import('../utils/authFetch.js');
                            const resp = await authFetch('/api/brain/analyze-asset', { method: 'POST', body: JSON.stringify(analysis) });
                            setVisualAnalysisRequested(resp.ok);
                            console.log(resp.ok
                                ? `[IDELayout] 🧠 media intelligence queued for image "${file.name}"`
                                : `[IDELayout] image analysis not queued (${resp.status}) — Brain advice stays generic for "${file.name}"`);
                        } catch (analysisError) {
                            setVisualAnalysisRequested(false);
                            console.warn('[IDELayout] image analysis request failed (non-critical):', analysisError.message);
                        }
                    })();
                }
            }

            useAIStore.getState().setOpeningFile(null);
            addAssets(processedAssets);
            if (rejectedFiles.length > 0) {
                window.alert(`Some files were not imported:\n\n${rejectedFiles.slice(0, 8).join('\n')}${rejectedFiles.length > 8 ? `\n…and ${rejectedFiles.length - 8} more.` : ''}`);
            }
            if (!e.referenceMaterial) triggerHint('first_upload');

            if (processedAssets.length === 1 && !e.deferTimelinePlacement && !e.referenceMaterial && !isFreshMobileCreation && !hasExistingTimelineMedia) {
                // First upload on a blank timeline: auto-place it as the initial
                // source. When an edit already exists, importing media is a bin
                // operation only; never remove clips, change framing, or append
                // an unexpected shot to the user's current cut.
                useTimelineStore.getState().addAssetToTimeline(processedAssets[0]);
                triggerHint('first_clip');
                // Always start preview from the beginning of the newly placed clip
                useTimelineStore.getState().seek(0);
            }
            // NOTE: multi-file uploads used to post their own hardcoded "I've got
            // your N clips ready…" assistant message here. That was a SECOND ROKA
            // voice with its own understanding — it knew the clip list while the
            // Editorial Brain, speaking right below it, still described the project
            // as "a monologue". There is now exactly one voice: the Brain's
            // debounced asset_added analysis (ReasoningPanel) speaks once the bin
            // has settled, and it receives the media bin + per-asset intelligence
            // so it can name the clips itself. ReasoningPanel emits a minimal
            // factual fallback only if the Brain produces nothing.

            console.log("✅ Store updated with assets and metadata", processedAssets);

            // R105 — the first import is the moment the product becomes usable
            // and also the moment people stall: the footage is in, and nothing
            // says that the next move is to ASK for something. Point at the
            // chat box once. `triggerHint` is a no-op after the first time, on
            // any device, and while onboarding progress is still loading.
            // A long single take is the repurposing case. Say so here, where
            // the user can see how long their clip is, rather than hoping they
            // find a locked tab on their own.
            const longest = processedAssets.reduce((m, a) => Math.max(m, Number(a?.duration) || 0), 0);
            if (longest > 180) triggerHint('shorts_ready');
            return processedAssets;
        }
    };

    const triggerImport = () => {
        fileInputRef.current.click();
    };

    // ── Mobile upload card actions (MobileUploadStatus) ─────────────────────
    // Try again: the File is still in memory, so drop the failed asset (and its
    // clip) and run the normal import again on the same file.
    const handleRetryUpload = (assetId) => {
        const asset = useTimelineStore.getState().assets?.find(a => a.id === assetId);
        if (!asset) return;
        const file = asset.file;
        useTimelineStore.getState().removeAsset(assetId);
        if (file) handleFileImport({ target: { files: [file] } });
        else triggerImport();
    };
    const handleRemoveUpload = (assetId) => {
        useTimelineStore.getState().removeAsset(assetId);
    };
    // Interrupted (page reloaded mid-upload): the File is gone, so remove the
    // stale entry and open the picker.
    const handleUploadAgain = (assetId) => {
        useTimelineStore.getState().removeAsset(assetId);
        triggerImport();
    };

    // Mobile dashboard "New video": the picked file arrives with the new
    // project; start the normal upload once the session check is done (the
    // upload path uses the anonymous session id when there is one; signed-in
    // users have none, so this must not wait for sessionId itself).
    // takePendingNewVideoFiles returns them only once. R145: a short is often
    // several clips and a few stills, so this is a list; one file is a list of one.
    useEffect(() => {
        if (!projectId || !sessionChecked) return;
        const files = takePendingNewVideoFiles(projectId);
        if (!files.length) return;
        handleFileImport({ target: { files } });
        // R145 — a phone arriving with fresh media is the beginner case: ask
        // what they are making instead of dropping them on a timeline. Only
        // here, so opening an existing project never gets the flow.
        if (isMobile) {
            useMobileFlowStore.getState().open();
            trackEvent('mobile_short_flow_opened', { source: 'new_video' });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- handleFileImport is recreated every render
    }, [projectId, sessionChecked]);

    // pollJobResult's own default (300s / 5 min) was sized for typical 1080p-
    // and-under exports. A real ffmpeg encode measured directly (same filter
    // chain + bitrates this job actually uses: scale/pad, drawtext, libx264
    // high profile) showed 4k running ~2.8x slower than 1080p per clip — for
    // anything beyond a very short project, that easily exceeds 5 minutes of
    // real server-side work across all clips + captions + concat + audio,
    // even though the export itself is still succeeding. The client would
    // then report a false "timed out" while the job quietly finishes anyway.
    // Mirrors the precedent already set for the Revideo path, which gets 16
    // minutes instead of 5 for the same reason (see pollJobResult's own
    // docblock + CLAUDE.md's note on why that one must never be shrunk back
    // to 300s). Keyed on resolution only — a platform preset (tiktok/reels/
    // shorts/youtube) is always ~1080p-equivalent, so it stays on the default.
    //
    // UPDATE: 300s also proved too short for ordinary 1080p exports. A
    // 2-minute 1080p project with animated captions (32 segments, 548
    // drawtext filters) took 353.6s server-side and SUCCEEDED, while the
    // client had already shown "timed out after 300s" (job
    // export-1790699787273-13nbev). Render time scales with timeline length
    // and caption density, not only resolution, so the budget is now derived
    // from the timeline duration with a per-resolution floor. The floors keep
    // 2k/4k at exactly their previous values, so no budget ever got shorter.
    const EXPORT_POLL_TIMEOUT_MS_BY_RESOLUTION = {
        '720p':  10 * 60 * 1000,
        '1080p': 10 * 60 * 1000,
        '2k':    10 * 60 * 1000,
        '4k':    20 * 60 * 1000,
    };
    // Seconds of server-side render budgeted per second of timeline. Measured
    // 1080p was ~3x real time; these leave roughly 2x headroom on top.
    const EXPORT_RENDER_SECONDS_PER_TIMELINE_SECOND = {
        '720p': 6, '1080p': 6, '2k': 12, '4k': 18,
    };
    const EXPORT_POLL_TIMEOUT_MAX_MS = 60 * 60 * 1000;
    const getExportPollTimeoutMs = (settings, timelineSeconds = 0) => {
        // A platform preset (tiktok/reels/shorts/youtube) is ~1080p-equivalent.
        const res    = settings.platform ? '1080p' : (settings.resolution || '1080p');
        const floor  = EXPORT_POLL_TIMEOUT_MS_BY_RESOLUTION[res] ?? EXPORT_POLL_TIMEOUT_MS_BY_RESOLUTION['1080p'];
        const factor = EXPORT_RENDER_SECONDS_PER_TIMELINE_SECOND[res] ?? EXPORT_RENDER_SECONDS_PER_TIMELINE_SECOND['1080p'];
        const scaled = (Number(timelineSeconds) || 0) * factor * 1000;
        return Math.min(Math.max(floor, scaled), EXPORT_POLL_TIMEOUT_MAX_MS);
    };

    // Standard export path: FFmpeg + drawtext via BullMQ (jobs/exportProcessor.js).
    // Fast, stable, the default for every user.
    // ── Active export, per project (resume after leaving the page) ─────────
    const activeExportKey = `vibed.activeExport.${projectId || 'local'}`;
    const saveActiveExport = (value) => {
        try { localStorage.setItem(activeExportKey, JSON.stringify(value)); } catch { /* storage unavailable */ }
    };
    const clearActiveExport = () => {
        try { localStorage.removeItem(activeExportKey); } catch { /* storage unavailable */ }
    };

    // R92 round B: `override` exports something other than the main edit (a
    // short from the Shorts tab: its own sliced tracks, duration and 9:16
    // frame) through this SAME path, so it gets the same compositor, caption
    // program and camera motion. The main edit is never touched.
    const performFfmpegExport = async (settings, override = null) => {
        // R93: the main Export always renders the main edit, never a short being previewed.
        if (!override) useTimelineStore.getState().exitShortPreview();
        const live = useTimelineStore.getState();
        const exportState = override ? { ...live, ...override } : live;
        let { tracks, duration, assets, projectLUTId, aspectRatio: projectAspectRatio } = exportState;
        // Ship only waveform envelopes referenced by 3D reactive objects. The
        // exact same deterministic samples drive preview and frame rendering.
        const reactiveAudioIds = new Set();
        const scanReactive = (value, depth = 0) => {
            if (!value || typeof value !== 'object' || depth > 24) return;
            if (Array.isArray(value)) { value.forEach(item => scanReactive(item, depth + 1)); return; }
            if (value.audioReactive?.assetId) reactiveAudioIds.add(value.audioReactive.assetId);
            for (const child of Object.values(value)) scanReactive(child, depth + 1);
        };
        scanReactive(tracks);
        let waveformCache = live.waveformsByAsset || {};
        if (reactiveAudioIds.size) {
            try {
                const { default: WaveformEngine } = await import('../services/WaveformEngine.js');
                const reactiveAssets = assets || live.assets || [];
                await Promise.all([...reactiveAudioIds].map(async id => {
                    if (waveformCache[id]?.peaks?.length) return;
                    const asset = reactiveAssets.find(item => item.id === id);
                    if (!asset) return;
                    try {
                        await WaveformEngine.getPeaks(id, {
                            gcsPath: asset.gcsPath || asset.storagePath || null,
                            proxyUrl: asset.proxyUrl || asset.url || null,
                        });
                    } catch (error) {
                        console.warn(`[Export] audio reactive waveform unavailable for ${id}:`, error?.message);
                    }
                }));
                waveformCache = useTimelineStore.getState().waveformsByAsset || waveformCache;
            } catch (error) {
                console.warn('[Export] could not load the waveform service for audio reactive motion:', error?.message);
            }
        }
        const audioWaveformsByAsset = {};
        for (const id of reactiveAudioIds) {
            const peaks = waveformCache[id]?.peaks;
            if (!Array.isArray(peaks) || !peaks.length) continue;
            const limit = 2048;
            const sampled = peaks.length <= limit ? peaks : Array.from({ length: limit }, (_, index) => {
                const start = Math.floor(index * peaks.length / limit);
                const end = Math.max(start + 1, Math.floor((index + 1) * peaks.length / limit));
                let peak = 0;
                for (let i = start; i < end; i++) peak = Math.max(peak, Number(peaks[i]) || 0);
                return peak;
            });
            audioWaveformsByAsset[id] = { peaks: sampled, duration: Number(waveformCache[id].duration) || 0 };
        }
        const missingReactiveAudioIds = findMissingAudioReactiveWaveforms(tracks, audioWaveformsByAsset);
        if (missingReactiveAudioIds.length) {
            const names = missingReactiveAudioIds.map(id => {
                const asset = (assets || live.assets || []).find(item => String(item.id) === id);
                return asset?.name || id;
            });
            throw new Error(`Cannot export audio-reactive motion because waveform analysis is unavailable for: ${names.join(', ')}. Retry after the audio asset finishes analyzing.`);
        }
        const planAspectRatio = override?.aspectRatio || live.aspectRatio || aspectRatio;
        let autoQaReport = null;
        if (!override) {
            const prepared = prepareAutoExport({
                tracks,
                assets: assets || [],
                captions: live.captions || [],
                aspectRatio: planAspectRatio,
                autoEditReports: live.autoEditReports,
            });
            tracks = prepared.tracks;
            autoQaReport = prepared.report;
        }
        const { authFetch }     = await import('../utils/authFetch.js');
        const { pollJobResult } = await import('../utils/jobPoller.js');

        // ── Composition plan (R59/R60) ─────────────────────────────────────
        // Built HERE, on the client, by the same module that drives the preview,
        // and shipped to the worker to be executed rather than re-derived. That
        // is the whole point: client-composites-for-preview plus
        // worker-composites-independently-for-export is the exact shape of R14,
        // R16, R53 and R56 — four incidents, one root cause. A plan computed
        // once cannot disagree with itself.
        //
        // Plan geometry is NORMALISED (0..1 of the frame), so the client does not
        // need to know the export resolution — the worker multiplies by whatever
        // it renders. That matters because the platform/resolution preset tables
        // live in jobs/exportProcessor.js, and mirroring them here would create a
        // second list to keep in sync — the exact shape of the bug that made
        // every caption font silently wrong (R57).
        // ASPECT still has to match, since a height fraction is derived from a
        // width fraction; the frame below supplies it and the worker verifies it.
        let compositionPlan = null;
        let plan = null; // kept even when compositionPlan is nulled-out — captionProgram needs plan.base
        try {
            const { buildCompositionPlan, planIsNoOp } = await import('../motion/Compositor.js');
            const [aw, ah] = String(planAspectRatio || '9:16').split(':').map(Number);
            const ratio = (aw > 0 && ah > 0) ? aw / ah : 9 / 16;
            // Nominal frame — only its ASPECT is load-bearing.
            const nominalHeight = 1920;
            plan = buildCompositionPlan(tracks, {
                width:  Math.round(nominalHeight * ratio),
                height: nominalHeight,
                fps:    settings.fps || 30,
                audioWaveformsByAsset,
            });
            // Omit plans with neither overlays nor procedural base-footage
            // effect samples. Base expressions need the plan even without layers.
            compositionPlan = planIsNoOp(plan) ? null : plan;
            if (compositionPlan) {
                console.log(`[Export] composition plan: ${compositionPlan.overlays.length} overlay layer(s)`);
            }
        } catch (planErr) {
            // Continuing here would produce a downloadable video with its
            // designed layers silently missing. A genuinely empty plan is
            // already represented by null above; a compilation error must be
            // surfaced so the user can retry or repair the design.
            console.error('[Export] could not build composition plan:', planErr.message);
            throw new Error(`Could not prepare motion graphics for export: ${planErr.message}`);
        }

        // R63 — animated captions (motion/textShadow/uppercase/word-reveal) in
        // the exported video, not just the preview. Reuses `plan.base` for
        // the identical timeline→output time map the overlay plan already
        // computed, rather than re-deriving "which track is the base video" a
        // third time (client, again) — see CaptionCompiler.js's own header.
        let captionProgram = null;
        try {
            const { buildCaptionProgram, captionProgramIsNoOp } = await import('../motion/CaptionCompiler.js');
            const baseTrack = tracks.find(t => t.id === plan?.base?.trackId);
            const program = buildCaptionProgram(tracks, baseTrack?.clips || [], {
                fps: settings.fps || 30,
                audioWaveformsByAsset,
            });
            captionProgram = captionProgramIsNoOp(program) ? null : program;
            if (captionProgram) {
                console.log(`[Export] caption program: ${captionProgram.entries.length} animated caption clip(s)`);
            }
        } catch (progErr) {
            // The worker has a static-caption fallback for entries without a
            // program. Keep exports available and surface the fallback reason.
            console.warn('[Export] could not build caption program (exporting with static captions):', progErr.message);
            captionProgram = null;
        }

        // R64 — camera-preset motion (push/pull/punch-zoom) applied to a clip
        // on the BASE video track. `clip.animations` is written by the Motion
        // tab for ANY clip, but exportProcessor's STEP 2 zoom path only ever
        // read `clip.keyframes.scale` — so this derives an equivalent
        // keyframe array and ships it on a cloned tracks array, reusing the
        // existing zoompan path unchanged. See CameraMotionCompiler.js header.
        let tracksForExport = tracks;
        let cameraMotionWarning = null;
        try {
            const { applyCameraMotionToBaseTrack } = await import('../motion/CameraMotionCompiler.js');
            tracksForExport = applyCameraMotionToBaseTrack(tracks, plan?.base?.trackId || null);
        } catch (camErr) {
            // Keep the export available, but carry the omitted operation to the
            // result so the UI can report that the camera move did not render.
            cameraMotionWarning = `Camera motion could not be prepared and was omitted from this export: ${camErr.message}`;
            console.warn('[Export] could not derive base-track camera motion:', camErr.message);
            tracksForExport = tracks;
        }

        // This verification is against the exact composition/caption programs
        // sent to the worker, after any safe reference-style repairs above.
        autoQaReport = verifyAutoExportCompilation(autoQaReport, { compositionPlan, captionProgram, tracks });

        // Enqueue the export job — returns { jobId } immediately
        const exportAssetById = new Map((assets || []).filter(asset => asset?.id).map(asset => [String(asset.id), asset]));
        const exportTracks = tracksForExport.map(track => ({
            ...track,
            clips: (track.clips || []).map(clip => {
                const asset = clip?.assetId ? exportAssetById.get(String(clip.assetId)) : null;
                if (!asset) return clip;
                const originalUrl = asset.sourceUrl || asset.originalUrl || null;
                const originalGcsPath = asset.rawGcsPath || asset.originalGcsPath
                    || (String(asset.gcsPath || '').startsWith('raw/') ? asset.gcsPath : null)
                    || (String(asset.storagePath || '').startsWith('raw/') ? asset.storagePath : null);
                return {
                    ...clip,
                    ...(originalUrl ? { originalUrl } : {}),
                    ...(originalGcsPath ? { originalGcsPath } : {}),
                };
            }),
        }));
        const response = await authFetch('/api/render', {
            method: 'POST',
            body: JSON.stringify({
                timeline: { tracks: exportTracks, duration, assets: assets || [], audioWaveformsByAsset },
                settings: {
                    platform: settings.platform || null,
                    format: settings.format || 'mp4',
                    fps: Number(settings.fps) || 30,
                    quality:  settings.quality  || 'high',
                    resolution: settings.resolution || '1080p',
                    // The project's actual aspect ratio — previously never sent for
                    // this (the default, non-Revideo) export path at all. Without
                    // it, a non-16:9 project exported without an explicit platform
                    // preset silently rendered at plain 16:9 dimensions (the export
                    // worker's aspect-ratio-blind resolution default), mismatching
                    // both the frame itself and every caption's on-screen size
                    // against what the editor showed — see jobs/exportProcessor.js's
                    // getResolutionDimensions() for the server-side half of this fix.
                    // Use the same resolved ratio used to build the composition
                    // and caption plans above. `projectAspectRatio` can be
                    // temporarily empty while the editor already has the
                    // selected ratio, so defaulting here to 16:9 made the
                    // worker scale the same reference-pixel fonts against a
                    // different frame than the preview.
                    aspectRatio: planAspectRatio || projectAspectRatio || '16:9',
                    // The selected colour grade. Stored in the timeline store but
                    // never sent, so the export had no way to know a LUT was
                    // chosen — one half of why selecting a LUT changed no pixel
                    // (see CLAUDE.md R55). Null is the normal, ungraded case.
                    projectLUTId: projectLUTId || null,
                    // Exports are stored per project, so deleting the project
                    // deletes them too (services/projectFiles.js).
                    projectId: useTimelineStore.getState().projectId || null,
                    // Null for every project with nothing to composite, which is
                    // what keeps the worker's original path byte-for-byte intact.
                    compositionPlan,
                    // R63 — null for every project whose captions have no
                    // animation/shadow/uppercase/reveal, which is what keeps
                    // STEP 4's static drawtext path byte-for-byte intact.
                    captionProgram,
                },
            }),
        });

        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.message || 'Export failed');
        if (!data.jobId)   throw new Error('Export response missing jobId');
        // Remember the running job so a page reload / coming back to the
        // project picks the render up again (the server keeps rendering).
        if (!override) saveActiveExport({ jobId: data.jobId, startedAt: Date.now(), settings });

        // Poll until the worker finishes (handles Railway timeouts gracefully).
        // Budget scales with timeline length and resolution — see
        // getExportPollTimeoutMs's comment above for why 300s was not enough.
        const timelineSeconds = Math.max(
            Number(duration) || 0,
            ...(tracksForExport || []).flatMap(t => (t.clips || []).map(c =>
                (Number(c.start) || 0) + (Number(c.duration) || 0))),
        );
        const result = await pollJobResult(data.jobId, null, getExportPollTimeoutMs(settings, timelineSeconds), override?.onProgress || setExportProgress);
        if (!result?.url) throw new Error('Export completed but no URL returned');

        // FIX: this used to return only {url, filename, metadata} — silently
        // dropping the four warning fields jobs/exportProcessor.js already
        // computes (captionWarning, compositorWarning, captionProgramWarning,
        // revideoWarning). The backend is fully instrumented to say WHY
        // captions/overlays/motion silently came out missing (worker down,
        // font unresolved, caption program failed to compile) — that
        // information just never survived this pick. "Export completed" with
        // captions quietly absent and no warning anywhere is exactly the
        // failure mode revideoWarning's own comment in exportProcessor.js
        // calls out by name.
        return {
            url: result.url,
            filename: result.filename,
            metadata: result.metadata,
            audioWarning: result.audioWarning,
            captionWarning: result.captionWarning,
            compositorWarning: result.compositorWarning,
            transitionWarning: result.transitionWarning,
            captionProgramWarning: result.captionProgramWarning,
            revideoWarning: result.revideoWarning,
            cameraMotionWarning,
            clipWarning: result.clipWarning,
            effectWarning: result.effectWarning,
            autoQaReport,
        };
    };
    const handleFfmpegExport = async (settings, override = null) => {
        if (exportRenderInFlightRef.current) {
            throw new Error('An export is already running. Wait for it to finish before starting another.');
        }
        exportRenderInFlightRef.current = true;
        try {
            return await performFfmpegExport(settings, override);
        } finally {
            exportRenderInFlightRef.current = false;
        }
    };

    // R179: an agent run that schedules shorts exports them through this same
    // function (as the Shorts panel's Export button does). The ref keeps the
    // registration stable while the handler is redefined every render.
    const shortExportRef = useRef(handleFfmpegExport);
    shortExportRef.current = handleFfmpegExport;
    useEffect(() => setShortExporter((settings, override) => shortExportRef.current(settings, override)), []);
    // route responds 500 "Render proxy not configured" and we surface a clear,
    // actionable error instead of a cryptic failure.
    const updateRokaExportOutcome = async (outcome, details = {}) => {
        try {
            const { default: outcomeStore } = await import('../store/useProjectOutcomeRunStore.js');
            const run = outcomeStore.getState().run;
            if (run?.goal?.kind !== 'project_outcome' || run.currentDomain !== 'export'
                || ['done', 'stopped', 'failed'].includes(run.status)) return;
            const approvals = [...(run.approvals || [])];
            if (outcome === 'started' && !approvals.some(item => item.kind === 'plan' && item.decision === 'approved')) {
                approvals.push({ kind: 'plan', decision: 'approved', source: 'user_export_confirmation', at: new Date().toISOString() });
            }
            if (outcome === 'started') {
                await outcomeStore.getState().update({ status: 'finding', stage: 'apply', progress: 1,
                    approvals, currentActivity: 'Rendering the confirmed export', stopReason: null, retrySafe: false });
            } else if (outcome === 'complete') {
                const exportStep = run.executionPlan?.steps?.find(step => step.domain === 'export' && step.status !== 'done');
                if (exportStep) {
                    await outcomeStore.getState().updatePlatformStep(exportStep.id, 'done', { result: 'The confirmed video export is ready.' });
                    const { handoffToNextPlatformStep } = await import('../agent/runs/platformWorkflowRuntime.js');
                    const handoff = await handoffToNextPlatformStep(run.id);
                    if (!handoff.ok) console.warn('[ROKA] export completed, but the next platform step could not open:', handoff.error);
                    return;
                }
                await outcomeStore.getState().update({ status: 'done', stage: 'complete', progress: 100,
                    currentActivity: null, stopReason: null, retrySafe: false,
                    result: { export: details, message: 'The video was exported successfully.' },
                    verification: { status: 'passed', completed: true, domains: ['export'], exportUrl: details.url || null } });
            } else {
                const exportStep = run.executionPlan?.steps?.find(step => step.domain === 'export' && step.status !== 'done');
                if (exportStep) await outcomeStore.getState().updatePlatformStep(exportStep.id, 'blocked', { message: details.error || 'The export did not finish.', retrySafe: true });
                await outcomeStore.getState().update({ status: 'blocked', stage: 'blocked', progress: 0,
                    currentActivity: null, stopReason: details.error || 'The export did not finish.', retrySafe: true,
                    result: { export: details, message: details.error || 'The export did not finish.' } });
            }
        } catch (error) {
            console.warn('[ROKA] export outcome checkpoint failed:', error.message);
        }
    };
    const handleExportConfirm = async (settings) => {
        // Lock before the outcome write: it is asynchronous and two fast
        // clicks must not enqueue two render jobs.
        if (exportStartInFlightRef.current || isExporting) return { ok: false, error: 'An export is already running.' };
        exportStartInFlightRef.current = true;
        trackEvent('video_exported');
        setIsExporting(true);
        setExportResult(null);
        setExportError(null);
        setExportUrl(null);
        setExportProgress(0);

        // Sentry export-health metrics. Attributes are low-cardinality only.
        const exportStartedAt = nowMs();
        const exportAttrs = {
            resolution: settings?.resolution || '1080p',
            platform: settings?.platform || 'none',
            timeline: timelineBucket(timelineSecondsFromTracks(useTimelineStore.getState().tracks)),
        };
        countMetric('export.started', exportAttrs);
        captureEvent('editor_export_started', {
            resolution: exportAttrs.resolution,
            platform: exportAttrs.platform,
            format: settings?.format || 'mp4',
            timeline_bucket: exportAttrs.timeline,
        });
        const finishExportMetric = (outcome) => {
            const attrs = { ...exportAttrs, outcome };
            countMetric('export.finished', attrs);
            distributionMetric('export.duration', nowMs() - exportStartedAt, 'millisecond', attrs);
        };

        try {
            await updateRokaExportOutcome('started', { settings });
            // Only one export path. The "cinematic" Revideo/Lambda renderer was
            // removed: it needed AWS credentials, a font layer and a webhook to
            // be configured before it worked at all, applied no colour grade
            // (R55) and no multicam crop (R14), and duplicated a pipeline FFmpeg
            // already does correctly. See CLAUDE.md R56.
            // One user request creates one render. If the returned file has a
            // compositor warning, show that result and let the user choose
            // whether to retry instead of silently rendering the full video a
            // second time.
            const result = await handleFfmpegExport(settings);

            // FIX: same pick-and-drop bug as handleFfmpegExport's own return
            // above — carry the four warning fields through to exportResult
            // so ExportModal can actually show the user why something is
            // missing, instead of a silent "success".
            setExportResult({
                success: true,
                url: result.url,
                filename: result.filename,
                metadata: result.metadata,
                audioWarning: result.audioWarning,
                captionWarning: result.captionWarning,
                compositorWarning: result.compositorWarning,
                captionProgramWarning: result.captionProgramWarning,
                revideoWarning: result.revideoWarning,
                cameraMotionWarning: result.cameraMotionWarning,
                clipWarning: result.clipWarning,
                effectWarning: result.effectWarning,
                autoQaReport: result.autoQaReport || null,
            });
            setExportUrl(result.url);
            await updateRokaExportOutcome('complete', { url: result.url, filename: result.filename, metadata: result.metadata });

            if (result.autoQaReport?.source === 'auto') {
                const state = useTimelineStore.getState();
                const reports = [...(state.autoEditReports || [])];
                const last = reports.length - 1;
                if (last >= 0) {
                    reports[last] = { ...reports[last], exportQa: result.autoQaReport };
                    state.setAutoEditReports?.(reports);
                }
            }

            finishExportMetric('success');
            captureEvent('editor_export_completed', {
                resolution: exportAttrs.resolution,
                platform: exportAttrs.platform,
                format: settings?.format || 'mp4',
                duration_ms: nowMs() - exportStartedAt,
            });
            // A "successful" export can still be degraded (captions/overlays
            // silently missing) — count each warning kind separately. These
            // only fire for whatever's still present AFTER the auto-retry
            // above, so a transient failure the retry actually cleared is not
            // double-counted as a user-facing warning.
            [['audio', result.audioWarning], ['caption', result.captionWarning], ['compositor', result.compositorWarning],
             ['caption_program', result.captionProgramWarning], ['revideo', result.revideoWarning],
             ['camera_motion', result.cameraMotionWarning],
             ['clip', result.clipWarning], ['effect', result.effectWarning]]
                .forEach(([kind, warning]) => { if (warning) countMetric('export.warning', { ...exportAttrs, kind }); });
            return { ok: true, filename: result.filename, url: result.url };
        } catch (err) {
            console.error('Export Failed:', err);
            setExportError(err.message);
            await updateRokaExportOutcome('failed', { error: err.message || 'The export did not finish.' });
            // pollJobResult's own timeout message: "Job <id> timed out after <n>s"
            finishExportMetric(/timed out after/i.test(err?.message || '') ? 'client_timeout' : 'error');
            captureEvent('editor_export_failed', {
                resolution: exportAttrs.resolution,
                platform: exportAttrs.platform,
                duration_ms: nowMs() - exportStartedAt,
                error_type: /timed out after/i.test(err?.message || '') ? 'timeout' : 'error',
            });
            return { ok: false, error: err.message || 'The video export failed.' };
        } finally {
            setIsExporting(false);
            exportStartInFlightRef.current = false;
            clearActiveExport();
        }
    };

    const handleMakeExportThumbnail = () => {
        const prompt = 'Create a YouTube thumbnail for this video';
        const ai = useAIStore.getState();
        ai.addLog({ id: `user-thumbnail-${Date.now()}`, type: 'user', message: prompt, timestamp: new Date().toLocaleTimeString() });
        const request = backgroundVisualRequest(prompt);
        if (request) void createBackgroundVisual(request);
    };

    // The Planner can hand off a project selection here. Export the saved edit
    // with the normal renderer, then return to the Planner with that project
    // preselected for the post composer.
    const plannerExportHandlerRef = useRef(null);
    plannerExportHandlerRef.current = handleExportConfirm;
    const plannerAutoExportStartedRef = useRef(false);
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        if (params.get('plannerAutoExport') !== '1' || !projectId || plannerAutoExportStartedRef.current) return;
        const requestedProjectId = params.get('plannerProjectId');
        if (requestedProjectId && requestedProjectId !== projectId) return;
        const hasVideo = tracks.some(track => track?.type === 'video' && (track.clips || []).some(clip => !clip?.isChapter && clip?.type !== 'marker' && Number(clip?.duration) > 0));
        if (!hasVideo || isExporting) return;

        plannerAutoExportStartedRef.current = true;
        params.delete('plannerAutoExport');
        params.delete('plannerProjectId');
        window.history.replaceState(null, '', `${window.location.pathname}${params.toString() ? `?${params}` : ''}${window.location.hash}`);
        setShowExportModal(true);
        const exportSettings = { platform: null, resolution: '1080p', fps: 30, format: 'mp4', quality: 'high', engine: 'ffmpeg' };
        void plannerExportHandlerRef.current?.(exportSettings).then(result => {
            const returnParams = new URLSearchParams({ plannerPostProjectId: projectId });
            if (!result?.ok) returnParams.set('plannerPostError', result?.error || 'The project could not be exported.');
            navigate(`/planner?${returnParams.toString()}`, { replace: true });
        }).catch(error => {
            const returnParams = new URLSearchParams({ plannerPostProjectId: projectId, plannerPostError: error?.message || 'The project could not be exported.' });
            navigate(`/planner?${returnParams.toString()}`, { replace: true });
        });
    }, [isExporting, navigate, projectId, tracks]);

    const handleSaveEditingHabits = async () => {
        const editHistory = useTimelineStore.getState().editHistory || [];
        const commands = editHistory.map(edit => edit.op).filter(Boolean);
        if (!commands.length) return;
        const { authFetch } = await import('../utils/authFetch.js');
        const response = await authFetch('/api/brain/observe-export', {
            method: 'POST',
            body: JSON.stringify({
                projectId: useTimelineStore.getState().projectId || null,
                commands,
            }),
        });
        if (!response.ok) throw new Error(`Habit save failed (${response.status})`);
    };

    // Mobile: an export that was still rendering when the page closed is picked
    // up again here (job id saved by handleFfmpegExport). Only resumes a job
    // younger than 2 h that the server still knows about.
    useEffect(() => {
        if (!isMobile) return undefined;
        let raw = null;
        try { raw = localStorage.getItem(activeExportKey); } catch { /* storage unavailable */ }
        if (!raw) return undefined;
        let saved = null;
        try { saved = JSON.parse(raw); } catch { clearActiveExport(); return undefined; }
        if (!saved?.jobId || Date.now() - (saved.startedAt || 0) > 2 * 3600 * 1000) { clearActiveExport(); return undefined; }

        const controller = new AbortController();
        (async () => {
            try {
                const { authFetch } = await import('../utils/authFetch.js');
                const { pollJobResult } = await import('../utils/jobPoller.js');
                const head = await authFetch(`/api/jobs/${saved.jobId}/status`, { signal: controller.signal });
                if (!head.ok) { clearActiveExport(); return; }
                setIsExporting(true);
                setExportResult(null);
                setExportError(null);
                setExportProgress(0);
                setShowMobileExport(true);
                const result = await pollJobResult(saved.jobId, controller.signal, 3600 * 1000, setExportProgress);
                if (!result?.url) throw new Error('Export completed but no URL returned');
                setExportResult({ success: true, url: result.url, filename: result.filename, metadata: result.metadata, autoQaReport: result.autoQaReport || null });
                setExportUrl(result.url);
                clearActiveExport();
            } catch (err) {
                if (controller.signal.aborted || err?.message === 'Polling cancelled') return;
                console.error('[Export] resume failed:', err);
                setExportError(err.message);
                clearActiveExport();
            } finally {
                if (!controller.signal.aborted) setIsExporting(false);
            }
        })();
        return () => controller.abort();
    }, [isMobile, activeExportKey]); // eslint-disable-line react-hooks/exhaustive-deps -- runs once per project on mobile

    const handleDragEnd = (event) => {
        const { active, over, delta } = event;
        if (!active || !over) return;

        const activeData = active.data.current;
        const targetData = over.data.current;
        const state = useTimelineStore.getState();

        // Utility to check overlap
        const checkOverlap = (trackId, newStart, duration, ignoreClipId = null) => {
            const track = state.tracks.find(t => t.id === trackId);
            if (!track) return false;
            return track.clips.some(c => {
                if (c.id === ignoreClipId) return false;
                const cEnd = c.start + c.duration;
                const newEnd = newStart + duration;
                return (newStart < cEnd - 0.01 && newEnd > c.start + 0.01);
            });
        };

        // Move existing CLIP
        if (activeData?.clip && targetData?.trackId) {
            const activeClipId = active.id;
            let targetTrackId = targetData.trackId;
            const currentClip = activeData.clip;

            // Several clips selected and the dragged one is among them → move
            // them all together (see moveSelectedClips / timeline/multiMove.js).
            const isMultiMove = state.selectedClipIds.length > 1 && state.selectedClipIds.includes(activeClipId);

            // Snapping — the same in-place magnet the live drag used
            // (clipSnapModifier), so the drop matches what was on screen.
            // `delta` is normally already snapped; re-running it is a no-op then.
            const newStart = getClipDropStart({
                tracks: state.tracks,
                movingIds: isMultiMove ? state.selectedClipIds : [activeClipId],
                clipStart: currentClip.start,
                deltaX: delta.x,
                zoomLevel: state.zoomLevel,
                snapThresholdPx: CLIP_SNAP_PX,
                currentTime: state.currentTime,
            });

            // Same-track single drags swap too (CapCut-style) instead of
            // spawning a new track on overlap. Dropping onto a DIFFERENT track
            // keeps the existing behaviour below.
            const isSameTrackMove = !isMultiMove && targetTrackId === activeData.trackId;

            if (isMultiMove || isSameTrackMove) {
                // Time only — every moved clip keeps its own track.
                const tracksBeforeMove = state.tracks;
                const moved = state.moveSelectedClips(
                    newStart - currentClip.start,
                    isMultiMove ? null : [activeClipId],
                );
                // Captions / text over the moved main-track clips go with them
                // (same undo step as the move). Desktop used to leave them behind.
                if (moved.ok) useTimelineStore.getState().followMainTrackMove(tracksBeforeMove);
                if (!moved.ok && moved.reason === 'interleaved') {
                    useAIStore.getState().addLog({
                        id: 'multi-move-' + Date.now(),
                        type: 'warning',
                        message: t('timeline.multiMoveInterleaved'),
                        timestamp: new Date().toLocaleTimeString(),
                    });
                }
                return;
            }

            if (checkOverlap(targetTrackId, newStart, currentClip.duration, activeClipId)) {
                targetTrackId = state.addTrack(currentClip.type === 'audio' ? 'audio' : 'video');
            }

            state.updateClip(activeData.trackId, activeClipId, { 
                start: newStart,
                layerId: targetTrackId !== activeData.trackId ? targetTrackId : undefined
            });
        }

        const applyEffect = (trackId, clipId, effect) => {
            const track = state.tracks.find(item => item.id === trackId);
            const clip = track?.clips.find(item => item.id === clipId);
            if (!clip || track?.type !== 'video') return;
            const effects = (clip.effects || []).filter(item => item.id !== effect.id);
            state.updateClip(trackId, clipId, { effects: [...effects, { ...effect, enabled: true }] });
        };

        // Drop a transition directly on a cut marker, or on a clip to attach
        // the transition to its outgoing edge.
        if (activeData?.type === 'timeline-transition') {
            const clipId = targetData?.type === 'transition-cut' ? targetData.outgoingClipId : targetData?.clipId;
            const trackId = targetData?.trackId;
            const track = state.tracks.find(item => item.id === trackId);
            const clip = track?.clips.find(item => item.id === clipId);
            if (clip && track?.type === 'video') {
                state.addTransition(clip.id, activeData.transitionType,
                    TRANSITION_DEFAULT_DURATION[activeData.transitionType] || 0.4);
            }
        }

        // Drop effects on an individual clip or a whole video lane. The
        // Timeline shelf also provides an explicit all-video timeline action.
        if (activeData?.type === 'timeline-effect') {
            if (targetData?.type === 'clip' && targetData.trackId) {
                applyEffect(targetData.trackId, targetData.clipId, activeData.effect);
            } else if (targetData?.trackId) {
                const track = state.tracks.find(item => item.id === targetData.trackId);
                if (track?.type === 'video') {
                    state.beginEditGesture?.();
                    for (const clip of track.clips || []) {
                        const effects = (clip.effects || []).filter(item => item.id !== activeData.effect.id);
                        state.updateClip(track.id, clip.id, { effects: [...effects, { ...activeData.effect, enabled: true }] }, { skipHistory: true });
                    }
                    state.endEditGesture?.(true);
                }
            }
        }

        // Legacy effect tiles now create preview-visible clip effects too.
        if (activeData?.type === 'effect' && targetData?.type === 'clip') {
            applyEffect(targetData.trackId, targetData.clipId, {
                id: activeData.id || active.id,
                name: activeData.name || 'Effect',
                filter: activeData.filter,
            });
        }
    };

    return (
        <DndContext sensors={sensors} modifiers={[clipSnapModifier]} collisionDetection={clipCollisionDetection} onDragEnd={handleDragEnd}>

            <ExportModal
                isOpen={showExportModal}
                onClose={() => { setShowExportModal(false); setExportFormatOverride(null); setExportResolutionOverride(null); }}
                onExport={handleExportConfirm}
                onMakeThumbnail={handleMakeExportThumbnail}
                isExporting={isExporting}
                progress={exportProgress}
                exportResult={exportResult}
                exportError={exportError}
                onSaveEditingHabits={handleSaveEditingHabits}
                initialFormat={exportFormatOverride}
                initialResolution={exportResolutionOverride}
            />
            <ApprovalDialog />
            {isMobile && <MobileFlow onShare={() => setShowMobileExport(true)} />}
            {isMobile && <MobileRokaApproval />}
            {isMobile && <MobileCaptionSheets />}
            {isMobile && <MobileTranscriptSheet />}
            {isMobile && (
                <MobileExportSheet
                    open={showMobileExport}
                    onClose={() => setShowMobileExport(false)}
                    onExport={handleExportConfirm}
                    isExporting={isExporting}
                    progress={exportProgress}
                    result={exportResult}
                    error={exportError}
                    onMoreOptions={() => { setShowMobileExport(false); setShowExportModal(true); }}
                />
            )}

            {/* Progressive auth prompt */}
            {authPrompt && (
                <AuthPromptModal
                    trigger={authPrompt}
                    onDismiss={() => { setAuthPrompt(null); authShownRef.current = false; }}
                    onSuccess={() => {
                        setAuthPrompt(null);
                        // If this was an export trigger, open the export modal now
                        if (authPrompt === 'export') setShowExportModal(true);
                    }}
                />
            )}

            {/* Plan/quota upgrade prompt — fired via EventBus.QUOTA_EXCEEDED */}
            {quotaModal && (
                <UpgradeModal
                    message={quotaModal.message}
                    upgradeRequired={quotaModal.upgradeRequired}
                    reason={quotaModal.reason}
                    feature={quotaModal.feature}
                    code={quotaModal.code}
                    onClose={() => setQuotaModal(null)}
                />
            )}

            {/* First-run onboarding tour — desktop only, shown once */}
            {showTour && <OnboardingTour onDone={() => setShowTour(false)} plan={userPlan} />}

            {/* R105 — contextual first-time hints. Mounted on mobile too: these
                are anchored cards rather than a fixed-position spotlight, so
                they work wherever their control is on screen. Never shown while
                the tour is up; one lesson at a time. */}
            {!showTour && <FirstRunHint plan={userPlan} />}

            {/* Session countdown — show when < 24 h remain and user is anonymous */}
            {isAnonymous && hoursLeft() !== null && hoursLeft() < 24 && (
                <div
                    className="fixed top-0 left-0 right-0 z-[100] flex items-center justify-center gap-3 py-2 px-4 text-xs"
                    style={{ background: 'rgba(255,140,0,0.12)', borderBottom: '0.5px solid rgba(255,140,0,0.3)', backdropFilter: 'blur(8px)' }}
                >
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'oklch(0.78 0.15 60)', letterSpacing: '0.06em' }}>
                        Your project will be available for {Math.round(hoursLeft())} more hour{Math.round(hoursLeft()) !== 1 ? 's' : ''} —
                    </span>
                    <button
                        onClick={() => showAuthPrompt('timer')}
                        style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'oklch(0.85 0.18 60)', textDecoration: 'underline', letterSpacing: '0.06em' }}
                    >
                        Save with a free account
                    </button>
                </div>
            )}

            <div className="h-screen w-screen overflow-hidden flex flex-col font-sans selection:bg-primary/30 text-foreground" style={{ background: "linear-gradient(180deg, var(--bg-2), var(--bg-3))" }}>
                {/* ── Background Aurora Glows ── */}
                <div className="pointer-events-none fixed inset-0 overflow-hidden z-0" aria-hidden="true">
                    <div className="absolute rounded-full blur-[120px]" style={{ width: "50vw", height: "50vw", top: "-20vw", left: "40vw", background: "var(--accent)", opacity: 0.12 }} />
                    <div className="absolute rounded-full blur-[120px]" style={{ width: "40vw", height: "40vw", bottom: "-30vw", left: "-10vw", background: "var(--violet)", opacity: 0.10 }} />
                </div>
                {/* Top Bar */}
                <header className="h-11 border-b flex items-center justify-start gap-6 px-4 z-40 shrink-0" style={{ display: mobileShortPreviewMode ? 'none' : undefined, background: "var(--glass)", borderColor: "var(--line-soft)", backdropFilter: "blur(20px) saturate(160%)" }}>
                    <div className="flex items-center gap-3">

                        {/* Mobile menu (My projects, Rename, Settings). It used to toggle an
                            unused showSidebar flag that only dimmed the screen. */}
                        <MobileEditorMenu onOpenSettings={() => { setActiveTab('settings'); setMobileSheet('media'); }} />
                        <span className="studio-mono-label hidden md:inline">vibed/studio</span>
                        <div className="hidden md:block"><WorkspaceNavigation compact active="/editor" /></div>
                    </div>

                    {/* Centered project name — click to rename */}
                    <div className="absolute left-1/2 -translate-x-1/2 hidden md:flex items-center gap-2" style={{ fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--fg-3)" }}>
                        {editingName ? (
                            <input
                                ref={nameInputRef}
                                value={nameInput}
                                onChange={e => setNameInput(e.target.value)}
                                onBlur={commitRename}
                                onKeyDown={e => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') setEditingName(false); }}
                                style={{
                                    background: 'var(--bg-3)',
                                    border: '0.5px solid var(--accent)',
                                    borderRadius: 4,
                                    padding: '2px 8px',
                                    color: 'var(--fg)',
                                    fontFamily: 'var(--f-mono)',
                                    fontSize: 11,
                                    outline: 'none',
                                    minWidth: 120,
                                    maxWidth: 280,
                                }}
                            />
                        ) : (
                            <span
                                title={t('ideLayout.clickToRename')}
                                onClick={startRename}
                                style={{
                                    color: 'var(--fg-2)',
                                    cursor: 'text',
                                    padding: '2px 6px',
                                    borderRadius: 4,
                                    transition: 'background 0.15s',
                                }}
                                onMouseEnter={e => e.currentTarget.style.background = 'var(--glass-2)'}
                                onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                            >
                                {projectName || t('ideLayout.untitledProject')}
                            </span>
                        )}
                        <span style={{ color: "var(--fg-4)" }}>·</span>
                        <VideoTimeDisplay />
                    </div>

                    {/* Mobile title: real logo mark + wordmark + project name */}
                    <div className="md:hidden flex items-center gap-2 min-w-0 -ml-4">
                        <Logo size={22} />
                        <div className="flex flex-col min-w-0" style={{ lineHeight: 1.15 }}>
                            <h1 className="font-bold text-sm tracking-[0.12em]" style={{ margin: 0, color: 'var(--fg)' }}>VIBED</h1>
                            <span className="truncate max-w-[150px]" style={{ fontFamily: 'var(--f-mono)', fontSize: 10.5, color: 'var(--fg-3)' }}>
                                {projectName || t('ideLayout.untitledProject')}
                            </span>
                        </div>
                    </div>

                    {/* Menu Bar */}
                    <div className="hidden md:flex items-center gap-1 z-50">
                        <div className="relative">
                            <button
                                onClick={() => setOpenMenu(openMenu === 'file' ? null : 'file')}
                                className={classNames(
                                    "px-3 py-1.5 text-xs rounded-md transition-colors",
                                    openMenu === 'file' ? "bg-secondary text-foreground" : "hover:bg-secondary text-muted-foreground hover:text-foreground"
                                )}
                            >
                                {t('ideLayout.menu.file')}
                            </button>
                            {openMenu === 'file' && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setOpenMenu(null)} />
                                    <div className="absolute top-full left-0 mt-1 w-48 bg-card border border-border shadow-xl rounded-md py-1 z-50 flex flex-col">
                                        <button onClick={() => { if (confirm(t('ideLayout.menu.confirmNewProject'))) { useTimelineStore.getState().loadProject({ tracks: [], duration: 60 }); } setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.newProject')}</button>
                                        <button onClick={() => { projectLoaderRef.current.click(); setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.openProject')}</button>
                                        <div className="h-px bg-border my-1" />
                                        <button onClick={() => { useTimelineStore.getState().exitShortPreview(); const data = useTimelineStore.getState().saveProject(); if (!data) return; const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `project-${Date.now()}.json`; a.click(); setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.saveProject')}</button>
                                        <div className="h-px bg-border my-1" />
                                        <button onClick={() => { triggerImport(); setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.importMedia')}</button>
                                        <button onMouseEnter={() => triggerHint('before_export')} onFocus={() => triggerHint('before_export')} onClick={() => { setShowExportModal(true); setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.exportVideo')}</button>
                                    </div>
                                </>
                            )}
                        </div>

                        <div className="relative">
                            <button
                                onClick={() => setOpenMenu(openMenu === 'edit' ? null : 'edit')}
                                className={classNames(
                                    "px-3 py-1.5 text-xs rounded-md transition-colors",
                                    openMenu === 'edit' ? "bg-secondary text-foreground" : "hover:bg-secondary text-muted-foreground hover:text-foreground"
                                )}
                            >
                                {t('ideLayout.menu.edit')}
                            </button>
                            {openMenu === 'edit' && (
                                <>
                                    <div className="fixed inset-0 z-40" onClick={() => setOpenMenu(null)} />
                                    <div className="absolute top-full left-0 mt-1 w-48 bg-card border border-border shadow-xl rounded-md py-1 z-50 flex flex-col">
                                        <button onClick={() => { useTimelineStore.getState().undo(); setOpenMenu(null); }} disabled={past.length === 0} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors disabled:opacity-50">{t('ideLayout.menu.undo')}</button>
                                        <button onClick={() => { useTimelineStore.getState().redo(); setOpenMenu(null); }} disabled={future.length === 0} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors disabled:opacity-50">{t('ideLayout.menu.redo')}</button>
                                        <div className="h-px bg-border my-1" />
                                        <button onClick={() => { useTimelineStore.getState().copyClip(activeClipId); setOpenMenu(null); }} disabled={!activeClip} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors disabled:opacity-50">{t('ideLayout.menu.copy')}</button>
                                        <button onClick={() => { useTimelineStore.getState().pasteClip(useTimelineStore.getState().currentTime); setOpenMenu(null); }} className="px-4 py-2 text-xs text-left hover:bg-secondary transition-colors">{t('ideLayout.menu.paste')}</button>
                                        <button onClick={() => { if (activeClip && activeTrackId) { useTimelineStore.getState().deleteClipWithMagnet(activeTrackId, activeClip.id); } setOpenMenu(null); }} disabled={!activeClip} className="px-4 py-2 text-xs text-left hover:bg-red-500/10 text-red-400 transition-colors disabled:opacity-50">{t('ideLayout.menu.delete')}</button>
                                    </div>
                                </>
                            )}
                        </div>

                        <input type="file" ref={projectLoaderRef} className="hidden" accept=".json" onChange={(e) => {
                            const file = e.target.files[0];
                            if (!file) return;
                            const reader = new FileReader();
                            reader.onload = (ev) => {
                                try { useTimelineStore.getState().loadProject(JSON.parse(ev.target.result)); }
                                catch { alert(t('ideLayout.menu.invalidProjectFile')); }
                            };
                            reader.readAsText(file);
                        }} />
                    </div>

                    <div className="flex items-center gap-2 md:gap-3 ml-auto">
                        <button onClick={() => setActiveTab('settings')} className={classNames("hidden md:block p-2 hover:bg-secondary rounded-full transition-colors", activeTab === 'settings' ? "bg-secondary text-foreground" : "")}>
                            <Settings className="w-4 h-4 text-muted-foreground" />
                        </button>

                        <button
                            data-tour="export-button"
                            data-hint="export-button"
                            onMouseEnter={() => triggerHint('before_export')}
                            onFocus={() => triggerHint('before_export')}
                            onClick={() => {
                                if (isAnonymous) { showAuthPrompt('export'); }
                                // Mobile: export sheet (also reopens a running export's progress)
                                else if (isMobile) { setShowMobileExport(true); }
                                else { setShowExportModal(true); }
                            }}
                            disabled={(isExporting && !isMobile) || mobileExportBlocked}
                            title={mobileExportBlocked ? t('mobileUpload.exportWhenReady') : undefined}
                            className="glass-button-pro px-4 py-1.5 md:px-5 rounded-md text-[10px] flex items-center gap-2 disabled:opacity-50"
                        >
                            {isExporting ? <span className="animate-spin">⏳</span> : <Share className="w-3 h-3" />}
                            {isExporting ? t('ideLayout.rendering') : t('ideLayout.export')}
                        </button>
                    </div>
                </header>

                {/* Main Workspace */}
                <div className={classNames("flex-1 flex flex-col md:flex-row overflow-hidden relative", mobileShortPreviewMode ? "pb-0" : "pb-14 md:pb-0")}>

                    {/* R108 — the desktop panel switcher. Mounted instead of the
                        horizontal strip below, never alongside it, so only one
                        copy of each `data-tour` / `data-hint` anchor is ever in
                        the DOM for the walkthrough to find. */}
                    {!isMobile && (
                        <div className="hidden md:block shrink-0">
                            <PanelRail
                                activeTab={activeTab}
                                collapsed={panelCollapsed}
                                onSelect={handleSelectTab}
                                isFree={isFree}
                                t={t}
                            />
                        </div>
                    )}

                    {/* Left Sidebar (Media/Effects) — bottom sheet on mobile, static sidebar on desktop */}
                    <aside
                        data-tour="media-panel"
                        className={classNames(
                            "flex flex-col font-sans shrink-0 transition-transform duration-300 ease-in-out",
                            "border-[var(--line-soft)]",
                            // Mobile: fixed bottom sheet above toolbar
                            "fixed inset-x-0 bottom-14 z-40 h-[65vh] max-h-[65vh] rounded-t-2xl border-t overflow-hidden",
                            // Desktop: revert to static left sidebar
                            "md:static md:inset-auto md:bottom-auto md:z-30 md:max-h-none md:rounded-none md:border-t-0 md:border-r md:w-72 md:shadow-none md:overflow-y-auto md:translate-y-0",
                            // R108 — collapsed by the rail: the panel leaves, the
                            // rail stays. Desktop only; the mobile sheet has its
                            // own open/closed state just below.
                            !isMobile && panelCollapsed && "md:hidden",
                            // Mobile visibility + disable pointer events when hidden (prevents touch bleed-through)
                            ['media', 'audio', 'more'].includes(mobileSheet) ? "translate-y-0" : "translate-y-full pointer-events-none md:pointer-events-auto"
                        )}
                        style={{ background: "linear-gradient(180deg, var(--glass), transparent)" }}
                    >
                        <div className="md:hidden px-4 py-2 border-b border-[var(--line-soft)] flex justify-between items-center shrink-0" style={{ background: "var(--glass)" }}>
                            <span style={{ color: "var(--fg)", fontSize: 16, fontWeight: 650, letterSpacing: '-0.01em' }}>{activeTab === 'media' ? t('ideLayout.mediaAndAssets') : t(`ideLayout.tabs.${activeTab}`, t('ideLayout.mediaAndAssets'))}</span>
                            <button
                                onClick={() => setMobileSheet(null)}
                                aria-label={t('mobileUi.close')}
                                className="rounded-full transition-colors hover:bg-white/10 inline-flex items-center justify-center shrink-0"
                                style={{ color: "var(--fg-2)", width: 40, height: 40 }}
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <input id="media-file-input" type="file" ref={fileInputRef} onChange={handleFileImport} className="hidden" accept="video/*,audio/*,image/*" multiple />

                        {/* R108 — the horizontal strip is now the MOBILE switcher only.
                            On desktop it is replaced by PanelRail above: eleven
                            panels in a scrolling strip meant five sat past the
                            fold behind a 3px chevron. In the bottom sheet the
                            strip is right, because the sheet is already the full
                            width of the screen and a rail would cost it a column. */}
                        {isMobile && (
                            <div className="relative border-b" style={{ borderColor: "var(--line-soft)" }}>
                                <div ref={tabBarRef} className="p-2 flex gap-1 overflow-x-auto no-scrollbar">
                                    {['media', 'captions', 'transcript', 'color', 'brand', 'effects', 'shorts', 'iterations', 'assets', 'audio', 'transform', 'settings'].map(tab => (
                                        <button
                                            key={tab}
                                            // R105 anchors: the tour points at `tab-shorts`, hints at
                                            // `tab-captions`. Every tab carries one so a new hint needs
                                            // no markup change here, only an entry in HINTS.
                                            data-tour={`tab-${tab}`}
                                            data-hint={`tab-${tab}`}
                                            onClick={() => {
                                                if (tab === 'shorts' && isFree) {
                                                    EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, {
                                                        reason: 'paid_feature',
                                                        feature: 'shorts',
                                                        message: t('shortsPanel.lockedMessage', 'AI Shorts repurposing is available on Creator and Pro plans.'),
                                                        upgradeRequired: 'creator',
                                                    });
                                                }
                                                if (tab === 'assets') setAssetInitialTab('sfx');
                                                setActiveTab(tab);
                                            }}
                                            className={classNames("studio-tab-btn", activeTab === tab && "active")}
                                        >
                                            {/* R156: 16px, not the 10px these were.
                                                This strip is phone-only. */}
                                            {tab === 'media'      && <Layers   className="w-4 h-4" />}
                                            {tab === 'captions'   && <Type     className="w-4 h-4" />}
                                            {tab === 'transcript' && <FileText className="w-4 h-4" />}
                                            {tab === 'color'      && <Palette  className="w-4 h-4" />}
                                            {tab === 'shorts'     && (
                                                <>
                                                    <Smartphone className="w-4 h-4" />
                                                    {isFree && <Lock className="w-3 h-3 text-primary" />}
                                                </>
                                            )}
                                            {tab === 'iterations' && <GitCompareArrows className="w-4 h-4" />}
                                            {tab === 'assets'     && <Sparkles className="w-4 h-4" />}
                                            {tab === 'audio'      && <Mic2 className="w-4 h-4" />}
                                            {tab === 'effects'    && <Wand2    className="w-4 h-4" />}
                                            {tab === 'transform'  && <Move     className="w-4 h-4" />}
                                            {tab === 'settings'   && <Settings className="w-4 h-4" />}
                                            {t(`ideLayout.tabs.${tab}`)}
                                        </button>
                                    ))}
                                </div>

                                {/* Left scroll fade + arrow — only visible when scrolled away from the start */}
                                {tabScroll.left && (
                                    <>
                                        <div
                                            className="pointer-events-none absolute inset-y-0 left-0 w-6"
                                            style={{ background: "linear-gradient(90deg, var(--bg-2, #111), transparent)" }}
                                        />
                                        <button
                                            onClick={() => scrollTabBar(-1)}
                                            className="absolute left-0 top-0 bottom-0 flex items-center justify-center w-5"
                                            style={{ color: "var(--fg-3)" }}
                                            aria-label={t('ideLayout.scrollTabsLeft')}
                                        >
                                            <ChevronLeft className="w-4 h-4" />
                                        </button>
                                    </>
                                )}

                                {/* Right scroll fade + arrow — only visible when more tabs overflow to the right */}
                                {tabScroll.right && (
                                    <>
                                        <div
                                            className="pointer-events-none absolute inset-y-0 right-0 w-6"
                                            style={{ background: "linear-gradient(270deg, var(--bg-2, #111), transparent)" }}
                                        />
                                        <button
                                            onClick={() => scrollTabBar(1)}
                                            className="absolute right-0 top-0 bottom-0 flex items-center justify-center w-5"
                                            style={{ color: "var(--fg-3)" }}
                                            aria-label={t('ideLayout.scrollTabsRight')}
                                        >
                                            <ChevronRight className="w-4 h-4" />
                                        </button>
                                    </>
                                )}
                            </div>
                        )}

                        {/* Transcript panel manages its own internal scroll */}
                        {activeTab === 'transcript' && (
                            <div className="flex-1 overflow-hidden" style={{ minHeight: 0 }}>
                                <TranscriptPanel />
                            </div>
                        )}

                        {/* Assets panel (SFX · LUTs · Presets · Stock) - managed its own scroll */}
                        {activeTab === 'assets' && (
                            <div className="flex-1 overflow-hidden" style={{ minHeight: 0 }}>
                                <AssetPanel onClose={() => setActiveTab('media')} initialTab={assetInitialTab} />
                            </div>
                        )}

                        <div className={classNames("flex-1 overflow-y-auto pb-24 md:pb-20", (activeTab === 'transcript' || activeTab === 'assets') && "hidden")}>
                            {activeTab === 'media' && (
                                <section className="media-intake-shell">
                                    <div className="media-intake-heading">
                                        <div className="studio-mono-label" style={{ color: 'var(--fg-2)' }}>{t('ideLayout.bin', { count: assets.filter(asset => !asset.assistantReference).length })}</div>
                                        <div className="flex items-center gap-1.5">
                                            {/* Import button — input overlaid directly so Android taps hit the input itself */}
                                            <div className="media-intake-import vl-action-primary">
                                                <Upload className="w-3 h-3" /> {t('ideLayout.import')}
                                                <input
                                                    type="file"
                                                    onChange={handleFileImport}
                                                    accept="video/*,audio/*,image/*"
                                                    multiple
                                                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                                    style={{ fontSize: 0 }}
                                                />
                                            </div>
                                        </div>
                                    </div>
                                    <div className="grid grid-cols-2 gap-2">
                                        {assets.filter(asset => !asset.assistantReference).length === 0 && (
                                            /* Dropzone — same overlay trick: invisible input fills the entire card */
                                            <div className="media-intake-dropzone">
                                                <Upload aria-hidden="true" />
                                                <strong>{t('ideLayout.tapOrDropMedia')}</strong>
                                                <span>{t('ideLayout.mediaTypes')}</span>
                                                <input
                                                    type="file"
                                                    onChange={handleFileImport}
                                                    accept="video/*,audio/*,image/*"
                                                    multiple
                                                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                                    style={{ fontSize: 0 }}
                                                />
                                            </div>
                                        )}
                                        {assets.filter(asset => !asset.assistantReference).map(asset => (
                                            <DraggableAsset key={asset.id} asset={asset} />
                                        ))}
                                    </div>
                                </section>
                            )}

                            {activeTab === 'color' && (
                                <>
                                    {/* Color panel pins for scripts/test_lut_export.js:
                                        {activeClip.grading?._lutId && t('ideLayout.colorGrading.basedOnLut')}
                                        { key: 'hueRotate', min: -180, max: 180 }
                                    */}
                                    <ColorGradePanel
                                        activeClip={activeClip}
                                        activeTrackId={activeTrackId}
                                        onGradingChange={handleGradingChange}
                                        onSelectiveGradingChange={handleSelectiveGradingChange}
                                        onGradingReset={handleGradingReset}
                                        onBatchGradingChange={handleBatchGradingChange}
                                    />
                                </>
                            )}

                            {activeTab === 'brand' && <BrandKitPanel />}

                            {/* Roadmap item 3 — the A/B panel had no entry point at all, so
                                item 1's engine fix would have stayed invisible. Mounted as a
                                tab here; the roadmap's "in the chat flow, with per-variation
                                edit/export buttons" is the fuller version and is not this. */}
                            {activeTab === 'iterations' && <ABTestPanel />}
                            {activeTab === 'shorts' && <ShortsPanel onExport={(settings, override) => handleFfmpegExport(settings, override)} />}

                            {activeTab === 'captions' && <section className="p-4 border-b border-border/50"><TextPanel /></section>}
                            {activeTab === 'audio' && <section className="p-2"><MixerPanel /></section>}

                            {activeTab === 'effects' && <EffectsPanelHost />}

                            {activeTab === 'transform' && <TransformPanel />}

                            {activeTab === 'settings' && <section className="p-4"><SettingsPanel onReplayWalkthrough={replayOnboardingWalkthrough} showReplayWalkthrough={!isMobile} /></section>}
                        </div>
                    </aside>

                    {showSidebar && <div className="fixed inset-0 bg-black/50 z-20 md:hidden" onClick={() => setShowSidebar(false)} />}

                    {/* Backdrop — closes any open mobile sheet on tap */}
                    {isMobile && mobileSheet !== null && (
                        <div
                            className="fixed inset-0 bg-black/60 z-30 md:hidden"
                            style={{ backdropFilter: 'blur(2px)' }}
                            onClick={() => setMobileSheet(null)}
                        />
                    )}

                    {/* Center — Viewport & Timeline (always visible on all screen sizes) */}
                    <main
                        className="flex-1 flex flex-col min-w-0 min-h-0 relative"
                        style={{ paddingBottom: isMobile && !mobileShortPreviewMode ? 'calc(3.5rem + env(safe-area-inset-bottom))' : undefined }}
                    >
                        <div
                            ref={previewStageRef}
                            className={classNames(
                                "relative overflow-hidden shrink-0",
                                isMobile
                                    // Mobile: explicit height so child canvas height:100% resolves in Safari.
                                    // CSS aspect-ratio alone does NOT create a "definite height" for child
                                    // height:100% in WebKit — the canvas collapses to 0 and nothing plays.
                                    ? "w-full flex items-center justify-center"
                                    // Desktop: flex-1 with min-h-0 so the player scales within available height between header and timeline
                                    : "flex-1 min-h-0 md:shrink flex items-center justify-center md:p-8 p-4"
                            )}
                            style={{
                                background: "radial-gradient(60% 80% at 50% 40%, #1c1f24 0%, #0c0d10 100%)",
                                // Explicit height in viewport units gives the canvas a definite parent height.
                                // 16:9 → 56.25vw (= 100vw × 9/16, fills phone width exactly, no wasted space)
                                // 9:16 / 1:1 → 45vh (portrait/square capped so the
                                //   chat below it keeps a usable height; R160 removed
                                //   the mobile timeline, and the room it had is the
                                //   chat's now, not the preview's)
                                // Using vh (not svh) for universal iOS/Android support
                                ...(isMobile && {
                                    height: mobileShortPreviewMode ? '100dvh' : ((aspectRatio === '9:16' || aspectRatio === '1:1') ? '45vh' : '56.25vw'),
                                    ...(mobileShortPreviewMode ? { flex: 'none' } : {}),
                                }),
                            }}
                        >
                            {/* R93: a finished short playing in this player — floating at top of viewport so it's always clearly visible and never clipped */}
                            <ShortPreviewBar />

                            <div
                                ref={previewSurfaceRef}
                                data-scene-review-surface="true"
                                className="bg-black rounded-lg shadow-2xl relative border border-white/5 group overflow-hidden"
                                style={{
                                    width: previewSize.width || undefined,
                                    height: previewSize.height || undefined,
                                    maxWidth: '100%',
                                    maxHeight: '100%',
                                    // The desktop timeline floats over the
                                    // bottom 18rem of this stage. previewSize
                                    // already fits the uncovered height, so
                                    // shift its center up by half that overlay;
                                    // otherwise the lower part of the correctly
                                    // sized frame sits behind the timeline and
                                    // looks cut off.
                                    transform: mode === 'editor' && !isMobile ? 'translateY(-9rem)' : undefined,
                                    boxSizing: 'border-box',
                                    flex: 'none',
                                }}
                            >
                                <ErrorBoundary>
                                    {(() => {
                                        const dims = getPlayerDimensions(aspectRatio);
                                        // Sync project canvas size to current aspect ratio
                                        if (project && project.settings && project.settings.shared) {
                                            const v = project.settings.shared.size;
                                            if (v) { v.x = dims.width; v.y = dims.height; }
                                            else { project.settings.shared.size = { x: dims.width, y: dims.height }; }
                                        }

                                        return (
                                            <Player
                                                key={playerKey}
                                                onPlayerReady={handlePlayerReady}
                                                playing={isPlaying}
                                                controls={false}
                                                currentTime={useTimelineStore.getState().currentTime}
                                                onTimeUpdate={(time) => {
                                                    // Only push into store while playing — while paused, user scrub/seek/step
                                                    // drives currentTime so asynchronous/quantized updates do not snap the playhead.
                                                    // Check the player too: the store can say "playing" while the
                                                    // player paused itself, and then each report is a stale frame.
                                                    const corePaused = playerRef.current?.playerState?.current?.paused;
                                                    if (useTimelineStore.getState().isPlaying && corePaused !== true) {
                                                        useTimelineStore.getState().setPlaybackTime(time);
                                                    }
                                                }}
                                                project={project}
                                                variables={playerVariables}
                                                width={dims.width}
                                                height={dims.height}
                                                className="w-full h-full"
                                                style={{ width: '100%', height: '100%', display: 'block' }}
                                            />
                                        );
                                    })()}
                                </ErrorBoundary>
                                <PreviewReloadIndicator
                                    ref={previewReloadRef}
                                    playerKey={playerKey}
                                    variablesJson={playerVariablesJson}
                                    clipCount={playerClipCount}
                                    surfaceRef={previewSurfaceRef}
                                    label={t('ideLayout.updatingPreview')}
                                />
                                {/* R99 — freeform zone blur: a backdrop-filter DOM
                                    layer, mounted BELOW the text/graphics overlays
                                    (so captions/stickers drawn in a blurred zone stay
                                    sharp) but ABOVE the Revideo player's video output. */}
                                <BaseClipOverlay />
                                <BlurZoneOverlay />
                                <TextOverlay placementFilter="front" />
                                <GraphicOverlay placementFilter="front" />
                                {/* R92 round C: alignment guides while dragging */}
                                <SnapGuidesLayer />
                                <RevideoPreviewEffectNotice tracks={tracks} />
                            </div>

                            {/* Floating Playback Controls (desktop; mobile uses MobileTransportBar) */}
                            {!isMobile && (
                            <div className="absolute left-1/2 -translate-x-1/2 flex items-center gap-3 backdrop-blur-xl px-4 py-2 rounded-full shadow-xl z-[60] scale-90 md:scale-100 origin-bottom" style={{ bottom: mode === 'editor' ? 'calc(18rem + 0.75rem)' : '0.75rem', background: "rgba(14,15,17,0.9)", border: "0.5px solid var(--line-strong)" }}>
                                <button type="button" aria-label="Go to start" className="hover:text-primary transition-colors" onClick={() => useTimelineStore.getState().seek(0)} style={{ color: "var(--fg-3)" }}><SkipBack /></button>
                                <button type="button" aria-label={isPlaying ? "Pause preview" : "Play preview"} className="hover:text-primary transition-colors" onClick={() => useTimelineStore.getState().togglePlay()} style={{ color: "var(--fg)" }}>
                                    {!isPlaying ? <Play className="fill-current" /> : <Pause className="fill-current" />}
                                </button>
                                <button type="button" aria-label="Skip forward" className="hover:text-primary transition-colors" onClick={() => { const state = useTimelineStore.getState(); state.seek(nextClipBoundary(state.tracks, state.currentTime)); }} style={{ color: "var(--fg-3)" }}><SkipForward /></button>
                                <div className="w-px h-3.5 mx-1" style={{ background: "var(--line-strong)" }} />
                                <span style={{ fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--fg-3)", letterSpacing: "0.06em" }}>
                                    <VideoTimeDisplay />
                                </span>
                            </div>
                            )}

                            {isMobile && (
                                <MobileUploadStatus
                                    onRetry={handleRetryUpload}
                                    onRemove={handleRemoveUpload}
                                    onUploadAgain={handleUploadAgain}
                                    guidedFlowActive={mobileFlowActive}
                                />
                            )}
                            {isMobile && <MobileEditToast />}
                        </div>

                        {/* Mobile playback row: undo/redo, prev/play/next, time, More */}
                        {isMobile && !mobileShortPreviewMode && <MobileTransportBar />}

                        {/* R160 — no timeline on phones. Editing here is the
                            chat: a 144px strip of clips you cannot usefully
                            drag or trim with a thumb was taking the room the
                            conversation needed, and every edit arrives through
                            Roka anyway. The desktop timeline (full-width
                            overlay, further down) is untouched, and it still
                            carries the timeline-strip hint anchor, so the
                            clip hints keep working where a timeline exists.

                            MobileAIBar is flex-1, so the space this used to
                            take is now the chat's. */}

                        {/* The chat — the editing surface on phones. */}
                        {isMobile && (!mobileFlowActive || mobileFlowStep === 'outcome') && (
                            <MobileAIBar
                                expanded={mobileFlowActive ? mobileFlowChatOpen : mobileSheet === 'ai'}
                                onExpand={() => mobileFlowActive ? setMobileFlowChatOpen(true) : setMobileSheet('ai')}
                                onCollapse={() => mobileFlowActive ? setMobileFlowChatOpen(false) : setMobileSheet(null)}
                                flowMode={mobileFlowActive}
                            />
                        )}
                    </main>

                    {/* Right Sidebar — AI panel. Bottom sheet on mobile, static sidebar on desktop. */}
                    <aside
                        data-tour="ai-assistant"
                        className={classNames(
                            "flex flex-col font-sans shrink-0 transition-transform duration-300 ease-in-out",
                            "border-[var(--line-soft)]",
                            // Mobile: fixed bottom sheet above toolbar (taller than media panel for the chat)
                            "fixed inset-x-0 bottom-14 z-40 h-[80vh] max-h-[80vh] rounded-t-2xl border-t overflow-hidden",
                            // Desktop: revert to static right sidebar (always visible)
                            "md:static md:inset-auto md:bottom-auto md:z-30 md:h-full md:max-h-none md:rounded-none md:border-t-0 md:border-l md:w-80 md:shadow-none md:overflow-hidden md:translate-y-0",
                            // Phones use the full Roka screen (MobileAIBar expanded) for the AI tab;
                            // this panel stays mounted off-screen so ReasoningPanel's listeners
                            // (project analysis, suggestions) keep running.
                            (mobileSheet === 'ai' && !isMobile) ? "translate-y-0" : "translate-y-full pointer-events-none md:pointer-events-auto"
                        )}
                        style={{ background: "linear-gradient(180deg, var(--glass), transparent)" }}
                    >

                        <div className="flex-1 overflow-hidden flex flex-col">
                            <RecoveryErrorBoundary scope="chat">
                                <ReasoningPanel className="flex-1" onImportMedia={async (files) => handleFileImport({ target: { files }, deferTimelinePlacement: true, referenceMaterial: true })} />
                            </RecoveryErrorBoundary>
                        </div>
                    </aside>

                    {/* Desktop timeline overlays the lower workspace on top
                        of the panel rail, media sidebar and preview, ending
                        before the AI sidebar. */}
                    {mode === 'editor' && !isMobile && (
                        <div
                            data-tour="timeline"
                            data-hint="timeline-strip"
                            className="absolute bottom-0 left-0 right-80 z-50 hidden md:flex h-72 flex-col overflow-hidden border-t"
                            style={{ background: "var(--bg-2)", borderColor: "var(--line-soft)" }}
                        >
                            <Timeline />
                        </div>
                    )}
                </div>
                
                {/* Mobile Bottom Toolbar */}
                {!mobileShortPreviewMode && <MobileToolbar
                    activeSheet={mobileSheet}
                    onSheetChange={handleMobileSheet}
                    onImport={triggerImport}
                    activeTrackType={isMobile ? activeTrackType : null}
                    onClipAction={handleClipAction}
                    onDeselect={handleDeselect}
                    onDeleteClip={handleDeleteClip}
                />}
            </div>

        </DndContext>
    );
};

const SkipBack = (props) => <svg {...props} xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="19 20 9 12 19 4 19 20"/><line x1="5" x2="5" y1="19" y2="5"/></svg>
const SkipForward = (props) => <svg {...props} xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/></svg>

export default IDELayout;
