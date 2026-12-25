import React, { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import IDELayout from '../layouts/IDELayout';
import useTimelineStore from '../store/useTimelineStore';
import { getProject } from '../lib/projectsApi.js';
import { ensureMediaSession } from '../utils/mediaSession.js';
import { ensureEditorFonts } from '../lib/editorFonts.js';
import { loadRokaUndoCheckpointAsync } from '../agent/rokaUndoCheckpoint.js';

console.log('[EditorPage] Component Rendered');

/**
 * EditorPage
 *
 * Handles two routes:
 *   /editor            — fresh start (no project loaded from cloud)
 *   /editor/:projectId — load a saved project from Supabase on mount
 *
 * Project loading is intentionally done here, not inside IDELayout, so that
 * the store is fully hydrated before the timeline renders.
 */
const EditorPage = () => {
    const { projectId } = useParams();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const { loadProject, setProjectId, setProjectName } = useTimelineStore();

    // Inject caption-editor fonts on first mount; the catalog is also used by Design Studio.
    useEffect(() => {
        ensureEditorFonts();
    }, []);

    // Show a loading screen while the cloud project hydrates
    const [cloudLoading, setCloudLoading] = useState(!!projectId);
    const loadedRef = useRef(null); // guard against double-load in React StrictMode
    const resumedPlatformRunRef = useRef(null);

    useEffect(() => {
        if (!projectId) return; // no ID → fresh editor, nothing to load
        if (loadedRef.current === projectId) return;
        loadedRef.current = projectId;

        async function fetchAndHydrate() {
            setCloudLoading(true);
            try {
                // Media cookie first: the project's videos are owner-only.
                const [project] = await Promise.all([getProject(projectId), ensureMediaSession()]);

                if (!project) {
                    // Not found or access denied — bounce back to dashboard
                    console.warn('[EditorPage] Project not found, redirecting to dashboard');
                    navigate('/dashboard', { replace: true });
                    return;
                }

                // R170: a design project belongs to the Design Studio. Loading it
                // here would turn it into an empty timeline and the autosave
                // would overwrite the design.
                if (project.timeline_state?.kind === 'design') {
                    navigate(`/design?projectId=${project.id}`, { replace: true });
                    return;
                }

                // Hydrate timeline store
                loadProject(project.timeline_state ?? {});
                setProjectId(project.id);
                setProjectName(project.name);
                const rokaCheckpoint = await loadRokaUndoCheckpointAsync(project.id);
                if (rokaCheckpoint) {
                    // loadProject clears session undo history. Reattach the
                    // durable pre-ROKA baseline so the editor's existing Undo
                    // control can recover the last AI edit after a reload.
                    const hydrated = useTimelineStore.getState();
                    useTimelineStore.setState({
                        past: [...(hydrated.past || []), rokaCheckpoint].slice(-50),
                        future: [],
                    });
                }

                // Mirror into localStorage so the autosave hook reads the right state
                try {
                    localStorage.setItem('vp_autosave', JSON.stringify(project.timeline_state ?? {}));
                    localStorage.setItem('vp_project_id', project.id);
                } catch (_) { /* quota full — skip */ }

                console.log(`[EditorPage] Loaded project "${project.name}" (${project.id})`);

                // If no thumbnail yet, capture one after the store settles
                if (!project.thumbnail_url) {
                    const state = project.timeline_state || {};
                    const hasVideoClip = (state.tracks || []).some(
                        t => t.type === 'video' && t.clips?.length > 0
                    );
                    const hasProxyUrl = (state.assets || []).some(a => a.proxyUrl);

                    if (hasVideoClip && hasProxyUrl) {
                        setTimeout(async () => {
                            try {
                                const { captureProjectThumbnail } = await import('../utils/captureProjectThumbnail.js');
                                const { tracks, assets } = useTimelineStore.getState();
                                await captureProjectThumbnail(project.id, tracks, assets);
                            } catch (err) {
                                console.warn('[EditorPage] Thumbnail capture failed:', err.message);
                            }
                        }, 4000); // give the store + player time to settle
                    }
                }
            } catch (err) {
                console.error('[EditorPage] Failed to load project:', err.message);
                navigate('/dashboard', { replace: true });
            } finally {
                setCloudLoading(false);
            }
        }

        fetchAndHydrate();
    }, [projectId, loadProject, setProjectId, setProjectName, navigate]);

    // A project opened from the desktop editor can have no route id. Restore
    // its local IndexedDB checkpoint asynchronously, while preserving the
    // synchronous localStorage bootstrap used by older sessions.
    useEffect(() => {
        if (projectId) return;
        let current = true;
        let localId = 'local';
        try { localId = localStorage.getItem('vp_project_id') || 'local'; } catch (_) {}
        loadRokaUndoCheckpointAsync(localId).then(checkpoint => {
            if (!current || !checkpoint) return;
            const state = useTimelineStore.getState();
            const alreadyAttached = state.past?.some(item => item?._rokaDurableCheckpoint
                && String(item._rokaCheckpointProjectId || '') === String(localId));
            if (!alreadyAttached) {
                useTimelineStore.setState({ past: [...(state.past || []), checkpoint].slice(-50), future: [] });
            }
        });
        return () => { current = false; };
    }, [projectId]);

    // Cross-surface ROKA tasks can return from Design Studio or Planner to an
    // editor step. Consume the handoff only after the saved timeline is loaded,
    // then remove the URL markers so a later refresh cannot replay that step.
    useEffect(() => {
        const runId = searchParams.get('rokaRunId');
        const stepId = searchParams.get('rokaStepId') || '';
        const handoffKey = `${runId || ''}:${stepId}`;
        if (cloudLoading || !runId || resumedPlatformRunRef.current === handoffKey) return;
        resumedPlatformRunRef.current = handoffKey;
        const next = new URLSearchParams(searchParams);
        next.delete('rokaRunId');
        next.delete('rokaStepId');
        next.delete('rokaDesignAssetId');
        setSearchParams(next, { replace: true });
        import('../agent/WorkflowController.js').then(({ workflowController }) => {
            workflowController.processUserPrompt('Resume saved ROKA task', { resumeProjectOutcomeId: runId });
        }).catch((error) => {
            console.error('[EditorPage] ROKA workflow handoff failed:', error);
        });
    }, [cloudLoading, searchParams, setSearchParams]);

    if (cloudLoading) {
        return (
            <div style={{
                position: 'fixed', inset: 0,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: '#0A0A0B',
                flexDirection: 'column',
                gap: 16,
            }}>
                {/* Subtle aurora */}
                <div style={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' }}>
                    <div style={{
                        position: 'absolute', width: '46vmax', height: '46vmax', borderRadius: '50%',
                        background: '#00E5FF', top: '-16vmax', left: '-8vmax',
                        filter: 'blur(120px)', opacity: 0.18,
                    }} />
                    <div style={{
                        position: 'absolute', width: '46vmax', height: '46vmax', borderRadius: '50%',
                        background: '#8A2BE2', bottom: '-18vmax', right: '-10vmax',
                        filter: 'blur(120px)', opacity: 0.14,
                    }} />
                </div>

                <div style={{
                    width: 32, height: 32, borderRadius: '50%',
                    border: '2px solid rgba(255,255,255,0.08)',
                    borderTop: '2px solid #00E5FF',
                    animation: 'vb-spin 0.8s linear infinite',
                    position: 'relative', zIndex: 1,
                }} />
                <span style={{
                    fontFamily: '"JetBrains Mono", monospace',
                    fontSize: 11, letterSpacing: '0.12em', textTransform: 'uppercase',
                    color: 'rgba(255,255,255,0.45)',
                    position: 'relative', zIndex: 1,
                }}>
                    Opening project…
                </span>
                <style>{`@keyframes vb-spin { to { transform: rotate(360deg); } }`}</style>
            </div>
        );
    }

    return <IDELayout mode="editor" />;
};

export default EditorPage;
