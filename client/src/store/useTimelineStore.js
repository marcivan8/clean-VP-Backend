/**
 * useTimelineStore.js
 * Zustand-based hook that wraps TimelineStateManager for React integration.
 * Provides the same API surface as the legacy useEditorStore so UI components
 * can swap imports without changing any call-sites.
 */

import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
    timelineManager,
    TimelineActions,
    ACTION_TYPES,
    TIMELINE_EVENTS,
    timelineEvents,
    LAYER_TYPES,
    ENTITY_TYPES
} from '../timeline/index.js';
// R65 — pure, dependency-free (no React/DOM/store deps of its own), so a
// static import costs nothing meaningful in bundle size, unlike the heavier
// Compositor.js/CaptionCompiler.js which IDELayout.jsx deliberately loads
// dynamically only at export time.
import { buildComponent } from '../motion/ComponentLibrary.js';
import { clipsInGroup, computeGroupMoveUpdates, computeGroupDuplicateSpecs } from '../motion/ClipGrouping.js';
// R94 — PHASE 1 + 6: a designed graphic is a scene, checked before it lands.
import { sceneFromPlacements, flattenScene, normalizeScene, frameForAspect } from '../motion/SceneSchema.js';
import { autoFixScene, safeZoneForAspect, describeIssues } from '../motion/SceneValidator.js';
import { composeSceneFromBrief, subjectFromClips } from '../motion/SceneDirector.js';
import { resolveCaptionArtDirection } from '../motion/CaptionArtDirector.js';
import { planStoryboard, KIND_PLAN } from '../motion/Storyboard.js';
import { placementsFor } from '../motion/StoryboardBridge.js';
import { framingPlan } from '../motion/StoryboardFraming.js';
import { inspect as inspectStoryboard, repair as repairStoryboard, describe as describeQa } from '../motion/StoryboardQA.js';
import { findNode, updateNode, removeNode as removeSceneNodeFrom, listNodes, wrapNodeInComposition } from '../motion/SceneSchema.js';
import { deriveSpeakerCrop, deriveTrackingSegments } from '../motion/ObjectLayers.js';
import { applyActiveSpeakerTracking } from '../motion/CameraMotionCompiler.js';
import { frameForPreset, splitSpeakerCrop, computeReframePlan, LAYOUT_PRESETS } from '../motion/LayoutPresets.js';
import { TEMPLATE_KINDS, TEMPLATE_WIDTH_FRACTION, TEMPLATE_DEFAULTS, templateParams, templateSize } from '../motion/TemplateGraphics.js';
import { applyBrand, normalizeBrand, brandFromProject } from '../motion/BrandKit.js';
import { normalizeMatte } from '../motion/MatteSettings.js'; // R92
import { ledgerEntry } from '../agent/EditRecap.js'; // R92 round B
import useAIStore from './useAIStore.js';
import { serializeConversation } from '../agent/conversationPersistence.js'; // R105
import { getPlayerDimensions } from '../utils/playerDimensions.js';
import { computeRippleDelete, computeGapRipple, remapTimelineWords } from '../timeline/rippleDelete.js';
import { computeMultiMove } from '../timeline/multiMove.js';
import { computeRangeCut } from '../timeline/rangeCut.js';
import { computeCaptionFollow } from '../timeline/captionFollow.js';
import { computeSpeedChange, remapWordsForSpeed } from '../timeline/speedChange.js';
import { mapTranscriptToTimeline } from '../timeline/transcriptMap.js';
import { LEGACY_PACK_MOTION, packWantsKeywords, pickKeywords } from '../motion/CaptionModel.js';
import { retimeWordsForText, splitCaption, mergeCaptions, shiftWords as shiftCaptionWords, findDeletedWords } from '../motion/captionEdits.js';
import { contentEndOf, visualEndOf } from '../timeline/contentEnd.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { clearRokaUndoCheckpoint, loadRokaUndoCheckpoint } from '../agent/rokaUndoCheckpoint.js';
import { captionEntries, isCaptionClip } from '../timeline/captionTrack.js';
import { CONTENT_LABELS } from '../utils/assetLabels.js';

// Same breakpoint as hooks/useDeviceType.js (isMobile = width < 768). Used by
// deleteClipWithMagnet: the main-track magnet is always on for mobile.
const isMobileViewport = () =>
    typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth < 768;

// Module-level debounce timer — lives outside React so it survives re-renders
let _autosaveTimer = null;

// The last user seek. Revideo draws the seeked frame and emits `timeupdate`
// BEFORE it updates its own frame counter, so the first report after a seek
// still carries the old time. setPlaybackTime() drops reports that contradict
// a seek this recent, or that old time would move the playhead back.
const SEEK_GUARD_MS = 750;
let _pendingSeek = null;

// Blob URLs are scoped to the current browser session. Scene templates can
// contain nested image/video URLs, so sanitize them recursively while keeping
// durable asset IDs that can resolve again after a project reload.
function stripEphemeralBlobUrls(value) {
    if (typeof value === 'string') return /^blob:/i.test(value) ? undefined : value;
    if (Array.isArray(value)) {
        return value.map(stripEphemeralBlobUrls).filter(item => item !== undefined);
    }
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
        .map(([key, nested]) => [key, stripEphemeralBlobUrls(nested)])
        .filter(([, nested]) => nested !== undefined));
}

// Text clips created by a timeline split can share one clip entity. Keep that
// sharing until a user edits one half, then detach just that placement so a
// caption edit cannot rewrite its sibling (video splits still share sources).
function detachSharedTextPlacement(placementId) {
    const entities = timelineManager.getState().entities;
    const placement = entities.placements[placementId];
    if (!placement?.clipId) return null;
    const shared = Object.values(entities.placements).filter(p => p.clipId === placement.clipId).length > 1;
    if (!shared) return placement.clipId;
    const clip = entities.clips[placement.clipId];
    if (!clip) return null;
    const isTextTrack = getLegacyTrackType(placementId) === 'text';
    const isTextClip = ['text', 'caption'].includes(String(clip.type || '').toLowerCase());
    if (!isTextTrack && !isTextClip) return placement.clipId;

    const cloneId = `caption-edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = clip;
    timelineManager.dispatch(TimelineActions.addClip({ ...fields, id: cloneId }));
    timelineManager.dispatch(TimelineActions.updatePlacement(placementId, { clipId: cloneId }));
    return cloneId;
}

function getLegacyTrackType(placementId) {
    const tracks = useTimelineStore?.getState?.().tracks || [];
    return tracks.find(track => (track.clips || []).some(clip => clip.id === placementId))?.type;
}

// ── Synchronous pre-restore ────────────────────────────────────────────────
// Populate timelineManager BEFORE React renders so the Revideo scene
// compiles with the correct tracks on first mount (not empty "NO MEDIA").
// If we waited for a useEffect, the scene would already be stuck in its
// "no clips" branch by the time the restore fired.
let _preRestoredProject = null;
try {
    const _raw = localStorage.getItem('vp_autosave');
    if (_raw) {
        const _saved = JSON.parse(_raw);
        const _age = Date.now() - (_saved.timestamp || 0);
        if (_saved.version === '1.2' && _age < 7 * 24 * 60 * 60 * 1000 && _saved.tracks?.some(t => t.clips?.length > 0)) {
            // ── FIX: Deduplicate empty tracks from corrupted autosaves ─────────────
            // Separate tracks into two buckets. Keep all tracks that have clips.
            // Only keep an empty track if no clip-bearing track of that type exists.
            const tracksWithClips = (_saved.tracks || []).filter(t => t.clips?.length > 0);
            const typesWithClips = new Set(tracksWithClips.map(t => t.type));
            
            const emptyTracksToKeep = [];
            const seenEmptyTypes = new Set();
            
            for (const track of (_saved.tracks || [])) {
                if (!track.clips?.length) {
                    if (!typesWithClips.has(track.type) && !seenEmptyTypes.has(track.type)) {
                        emptyTracksToKeep.push(track);
                        seenEmptyTypes.add(track.type);
                    }
                }
            }
            
            _saved.tracks = [...tracksWithClips, ...emptyTracksToKeep];

            timelineManager.fromLegacyTracks(_saved.tracks);
            _preRestoredProject = _saved;

            // ── FIX: Reset aspect ratio if there are no video clips ───────────────
            // Without this, a 9:16 project that has been cleared still restores its
            // old ratio, leaving the player stuck in portrait mode.
            const hasVideoClips = _saved.tracks.some(t => t.type === 'video' && t.clips?.length > 0);
            if (!hasVideoClips) {
                _preRestoredProject = { ..._preRestoredProject, aspectRatio: '16:9' };
            }
        } else {
            // Wipe corrupted or expired autosave.
            // Also clear the project ID so EditorPage doesn't take the early-return branch
            // and instead reloads fresh data from Supabase.
            localStorage.removeItem('vp_autosave');
            localStorage.removeItem('vp_project_id');
            localStorage.removeItem('vp_project_name');
        }
    }
} catch { /* corrupted autosave: start clean rather than fail to load */ }

function isAssistantReferencePath(value, assets = []) {
    if (typeof value !== 'string' || !value) return false;
    return value.startsWith('references/') || (assets || []).some(asset => isReferenceAsset(asset)
        && [asset.gcsPath, asset.sourceUrl, asset.proxyUrl, asset.name, asset.file?.name]
            .filter(Boolean).some(ref => ref === value || ref.endsWith(`/${value}`) || value.endsWith(`/${ref}`)));
}

function editableUploadPath(value, assets = []) {
    if (!isAssistantReferencePath(value, assets)) return value || null;
    const source = (assets || []).find(asset => asset?.type === 'video' && !isReferenceAsset(asset));
    return source?.gcsPath || source?.sourcePath || null;
}

const _preRestoredUploadPath = editableUploadPath(_preRestoredProject?.uploadedFilePath, _preRestoredProject?.assets || []);
const _preRestoredRokaCheckpoint = loadRokaUndoCheckpoint(
    (typeof localStorage !== 'undefined' && localStorage.getItem('vp_project_id')) || 'local',
);

/**
 * R94: the scenes still referenced by a clip. A graphic that was undone or
 * deleted leaves its scene behind; keeping every one of them would make the
 * save grow for the whole life of the project.
 */
function pruneScenes(scenes, tracks) {
    if (!scenes || typeof scenes !== 'object') return {};
    const live = new Set();
    for (const track of tracks || []) {
        for (const clip of track?.clips || []) {
            if (clip?.sceneId) live.add(clip.sceneId);
        }
    }
    const out = {};
    for (const id of live) if (scenes[id]) out[id] = scenes[id];
    return out;
}

/**
 * Zustand store that syncs with TimelineStateManager
 */
/**
 * A timeline name for a template clip, for every kind rather than the four
 * that were special-cased. Falls back to the kind itself, so a new template
 * is never nameless on the timeline.
 */
function templateClipName(kind, p) {
    const first = (...vals) => {
        for (const v of vals) {
            const s = String(v ?? '').trim();
            if (s) return s.length > 42 ? `${s.slice(0, 40)}…` : s;
        }
        return '';
    };
    if (kind === 'counter') return `${p.label} ${p.value}`;
    const named = first(p.title, p.text, p.label, p.headline, p.quote, p.question, p.stat, p.name, p.query, p.steps, p.items, p.values, p.left);
    return named || kind;
}

const useTimelineStore = create(
    subscribeWithSelector((set, get) => {
        // Subscribe to timeline events to update Zustand state
        timelineEvents.on('*', (event) => {
            const isPlaybackEvent = [
                'timeline:playhead:moved',
                'timeline:playback:started',
                'timeline:playback:stopped',
                'timeline:selection:changed',
                'timeline:active:changed'
            ].includes(event?.type);

            const updates = {
                _timelineState: timelineManager.getState(),
                _lastEvent: event
            };

            // Only rebuild the heavy tracks array and trigger autosaves for structural changes!
            // If we rebuild tracks on PLAYHEAD_MOVED (60fps), it destroys and recreates 
            // the entire Revideo scene 60 times a second, causing massive lag!
            if (!isPlaybackEvent) {
                updates.tracks = timelineManager.toLegacyTracks();

                // Auto-save 1.5 s after structural changes so rapid edits don't spam localStorage
                clearTimeout(_autosaveTimer);
                _autosaveTimer = setTimeout(() => {
                    useTimelineStore.getState().saveProject();
                }, 1500);
            }

            set(updates);
        });

        const legacyTracks = timelineManager.toLegacyTracks();
        const initialContentEnd = contentEndOf(legacyTracks, 0);

        return {
            // ==============================================================
            // STATE — mirrors useEditorStore shape
            // ==============================================================
            _timelineState: timelineManager.getState(),
            _lastEvent: null,

            // Playback
            currentTime: 0,
            duration: initialContentEnd,
            isPlaying: false,

            // Timeline view
            zoomLevel: _preRestoredProject?.zoomLevel || timelineManager.getState().ui?.zoomLevel || 10,
            aspectRatio: _preRestoredProject?.aspectRatio || timelineManager.getState().metadata?.aspectRatio || '16:9',

            // Tracks (legacy shape for UI)
            tracks: legacyTracks,

            // Selection
            activeClipId: null,
            selectedClipIds: [],
            selectedTimelineRange: null,
            targetFindings: [],
            assetTargetFindings: [],

            // ── A/B variations (roadmap item 1) ────────────────────────────
            // This slice existed only on the legacy `useEditorStore`. The
            // engine (agent/IterationEngine.js) was moved to this store, but
            // the slice never came with it and `ABTestPanel.jsx` was never
            // repointed — so the engine published variations into a store
            // that had no `setVariations`, and the panel read them from a
            // store nobody wrote to. Both halves failed silently and the
            // panel sat permanently on its empty state.
            //
            // Deliberately OUTSIDE the undo snapshot: a variation list is
            // workspace state, not timeline content. Loading a variation
            // mutates the timeline and saves its own history entry, so
            // putting the list in history too would make one undo both
            // restore the clips AND forget the variations that produced them.
            variations: [],
            activeVariationId: null,
            // Capped at 3, matching the legacy store and the panel's UI.
            setVariations: (list) => set({ variations: Array.isArray(list) ? list.slice(0, 3) : [] }),
            setActiveVariation: (id) => set({ activeVariationId: id ?? null }),
            clearVariations: () => set({ variations: [], activeVariationId: null }),

            // Cloud project identity (set by EditorPage on load, or by autosave hook on first save)
            projectId:   localStorage.getItem('vp_project_id') || null,
            projectName: localStorage.getItem('vp_project_name') || 'Untitled Project',
            setProjectId:   (id)   => { set({ projectId: id });     try { localStorage.setItem('vp_project_id', id); }   catch { /* private mode: keep the id in memory only */ } },
            setProjectName: (name) => { set({ projectName: name }); try { localStorage.setItem('vp_project_name', name); } catch { /* private mode: keep the name in memory only */ } },

            // Main-track magnet (CapCut-style): deleting a clip on the main video
            // track closes the gap. Always on for mobile; desktop can toggle it
            // from the timeline toolbar. Default ON, persisted per browser.
            mainTrackMagnet: (() => { try { return localStorage.getItem('vp_main_track_magnet') !== '0'; } catch { return true; } })(),
            setMainTrackMagnet: (on) => { set({ mainTrackMagnet: !!on }); try { localStorage.setItem('vp_main_track_magnet', on ? '1' : '0'); } catch { /* private mode: the setting lasts the session */ } },

            // History. Exposed on the store so the UI can derive the
            // undo/redo disabled state without reaching into the manager.
            // A ROKA pre-run checkpoint is restored into the same stack the
            // toolbar Undo already uses, so reload does not strand recovery in
            // a separate versions store.
            past: _preRestoredRokaCheckpoint ? [_preRestoredRokaCheckpoint] : [],
            future: [],

            // Clipboard
            clipboard: null,
            copiedAttributes: null,

            // Assets & uploads — pre-filled from autosave so proxyUrls are available immediately
            assets: _preRestoredProject?.assets || [],
            // R114 - the project's brand kit: colours, fonts, radius, pace.
            // Null until the user sets one; every graphic falls back to the
            // catalogue's own defaults, exactly as before.
            brandKit: _preRestoredProject?.brandKit || null,
            uploadedFile: _preRestoredUploadPath ? { name: _preRestoredUploadPath } : null,
            uploadedFilePath: _preRestoredUploadPath,
            pacingSegments: _preRestoredProject?.pacingSegments || [],
            beatMarkers: _preRestoredProject?.beatMarkers || [],
            captions: _preRestoredProject?.captions || [],
            captionsFilePath: _preRestoredProject?.captionsFilePath || null,
            transcriptionAttempted: _preRestoredProject?.transcriptionAttempted || false,
            // Per-file transcript map: { [basename]: Word[] }
            // Accumulates across all uploaded clips so the AI can understand the full timeline.
            transcripts: _preRestoredProject?.transcripts || {},
            // Asset-id scoped source transcripts avoid filename collisions and
            // keep words attached to the exact media-bin item used by a clip.
            transcriptsByAsset: _preRestoredProject?.transcriptsByAsset || {},
            // basename → true for transcripts KNOWN to be in source time (written
            // by setCaptions with a file path after the timeline-mapping fix).
            // Older entries may hold timeline-time words and are not reused for
            // caption mapping — the next caption run re-transcribes that file.
            transcriptVerified: _preRestoredProject?.transcriptVerified || {},

            // Long-Form Intelligence Engine — stores ContentAnalyzer result
            contentAnalysis: _preRestoredProject?.contentAnalysis || null,

            // R91 — editing style picked under the chat box (agent/EditingStyles.js),
            // saved with the project. Mode is Normal or Auto; it is not saved, so a
            // reload never resumes in Auto by surprise.
            editingStyle: _preRestoredProject?.editingStyle || null,
            // The selected project LUT. An uploaded .cube leaves nothing on the
            // clips, so without this a reload would drop it.
            projectLUTId: _preRestoredProject?.projectLUTId || null,
            editingMode: 'normal',
            // Keep a short, project-scoped record of completed Auto runs so
            // users can inspect how an edit was built after closing/reopening
            // the project. The actual editable result remains in `tracks`.
            autoEditReports: Array.isArray(_preRestoredProject?.autoEditReports)
                ? _preRestoredProject.autoEditReports.slice(-10) : [],
            setAutoEditReports: (reports) => {
                set({ autoEditReports: Array.isArray(reports) ? reports.slice(-10) : [] });
                try { get().saveProject(); } catch (err) { console.error('[setAutoEditReports] save failed:', err); }
            },
            // R92 round B: shorts found in this project (repurposing). Each is a
            // window of the main edit tuned for one platform; the main edit is
            // never changed by them. Saved with the project.
            shorts: Array.isArray(_preRestoredProject?.shorts) ? _preRestoredProject.shorts : [],
            // R93: a finished short playing in the editor's own player. While set,
            // the timeline shows the short and `saved` holds the main edit, which
            // comes back untouched on exit. Never saved with the project.
            shortPreview: null,
            // R94: the design scenes behind the graphics in this project,
            // keyed by scene id (clips carry `sceneId` back to one). This is
            // what makes a generated graphic editable later instead of a bag
            // of clip fields. Saved with the project; pruned on save.
            scenes: _preRestoredProject?.scenes && typeof _preRestoredProject.scenes === 'object' ? _preRestoredProject.scenes : {},

            // Speaker diarization map — populated after split_speakers completes.
            // Shape: { SPEAKER_00: { role: 'interviewer'|'guest'|null, label: string|null, words: [{word, start, end}] } }
            speakerMap: _preRestoredProject?.speakerMap || {},
            diarizationByAsset: _preRestoredProject?.diarizationByAsset || {},   // assetId → { words, speakers } (see setAssetDiarization)
            sceneAnalysisByAsset: _preRestoredProject?.sceneAnalysisByAsset || {}, // assetId → { segments, mode, hostSide, … } (see setSceneAnalysis)

            // Ledger of operations actually applied to this project, newest last.
            // ContextEngine.build() reads projectState.editHistory and feeds it to
            // the Editorial Brain prompt ("Edits applied: …"); before this existed
            // the field was ALWAYS empty, so the Brain could never tell what had
            // already been done and kept repeating the same suggestions.
            // Entry: { op, at, summary, params }
            editHistory: _preRestoredProject?.editHistory || [],

            // Preview
            previewQuality: 'high',

            // Video native dimensions (set by PlaybackEngine.onMetadata)
            videoWidth: 1920,
            videoHeight: 1080,

            // Audio
            audioLevels: {},
            // Track-keyed peaks (canvas waveform, written by addWaveform).
            waveforms: _preRestoredProject?.waveforms || {},
            // Asset-keyed peaks, owned by services/WaveformEngine.js.
            // Separate from `waveforms` above because peaks belong to a SOURCE
            // FILE, not to a track: one asset re-segmented into 20 clips across
            // 2 tracks has exactly one waveform, and keying it by track meant
            // re-deriving it per track. Persisted (R29) so a reload is a cache
            // hit instead of an ffmpeg round-trip.
            waveformsByAsset: _preRestoredProject?.waveformsByAsset || {},

            // Manager access
            manager: timelineManager,

            playerRef: null,
            setPlayerRef: (ref) => set({ playerRef: ref }),

            // ==============================================================
            // PLAYBACK ACTIONS
            // ==============================================================
            togglePlay: () => {
                // Pressing play with the playhead at the end does nothing at
                // all, which reads as a broken player: there is no time left to
                // play. Every other player restarts, and the mobile flow
                // already does (timeline/previewPlayback.js togglePreview).
                const state = get();
                if (!state.isPlaying) {
                    const end = contentEndOf(state.tracks, state.duration);
                    if (end > 0 && state.currentTime >= end - 0.08) get().seek(0);
                }
                const newIsPlaying = !get().isPlaying;
                set({ isPlaying: newIsPlaying });
                // Drive the Revideo core Player directly — the React prop chain
                // (playing prop → useEffect → setPlaying → attribute change) adds
                // two render cycles of latency and can miss under concurrent rendering.
                // playerRef is the core Player instance from the 'playerready' event.
                // togglePlayback(true)  = unpause (start)  when paused  = true
                // togglePlayback(false) = pause   (stop)   when playing = false
                const { playerRef } = get();
                if (playerRef && typeof playerRef.togglePlayback === 'function') {
                    playerRef.togglePlayback(newIsPlaying);
                }
            },
            /**
             * Move the playhead by a whole number of frames (desktop ←/→ keys).
             * Pauses playback first, like any editor's frame step, and lands on
             * an exact frame boundary so repeated steps never drift.
             */
            stepFrames: (frames) => {
                const { currentTime, playerRef, isPlaying } = get();
                const fps = Number(playerRef?.playback?.fps) || 30;
                if (isPlaying) get().togglePlay();
                const frame = Math.round((Number(currentTime) || 0) * fps) + Math.round(Number(frames) || 0);
                get().seek(Math.max(0, frame / fps));
            },

            setIsPlaying: (isPlaying) => {
                // R169: code may not START playback while the AI is editing.
                // A user's own tap goes through togglePlay(), not here, so this
                // only stops automated starts (see _applySegmentsToTimeline).
                if (isPlaying && useAIStore.getState().isAnalyzing) {
                    console.warn('[useTimelineStore] ignored a programmatic play while the AI is editing');
                    return;
                }
                set({ isPlaying });
                const { playerRef } = get();
                if (playerRef && typeof playerRef.togglePlayback === 'function') {
                    playerRef.togglePlayback(isPlaying);
                }
            },

            seek: (time) => {
                const { duration, playerRef } = get();
                const clamped = Math.max(0, Math.min(time, duration));
                _pendingSeek = { time: clamped, at: Date.now() };
                set({ currentTime: clamped });
                timelineManager.dispatch(
                    TimelineActions.setPlayhead(clamped),
                    { skipHistory: true }
                );
                // playerRef is the Revideo Player instance (event.detail from 'playerready').
                // The custom element (<revideo-player>) handles 'seekto' events, but we
                // have direct access to the Player instance which exposes requestSeek(frame).
                if (playerRef && typeof playerRef.requestSeek === 'function') {
                    const fps = playerRef.playback?.fps ?? 30;
                    playerRef.requestSeek(clamped * fps);
                }
            },

            // Playback clock updates are observations from the running player,
            // not seek commands. Calling `seek()` here feeds each clock tick
            // back into requestSeek(), which repeatedly interrupts decoding
            // and makes the video and playhead stutter against one another.
            setPlaybackTime: (time) => {
                const value = Number(time);
                if (!Number.isFinite(value)) return;
                if (_pendingSeek) {
                    const elapsed = (Date.now() - _pendingSeek.at) / 1000;
                    if (elapsed * 1000 < SEEK_GUARD_MS && Math.abs(value - _pendingSeek.time) > 0.1 + elapsed) return;
                    _pendingSeek = null;
                }
                const { duration } = get();
                set({ currentTime: Math.max(0, Math.min(value, Number(duration) || value)) });
            },

            // Mirror the Revideo player's real play state without sending a
            // command back to it. The player can pause itself (a preview
            // reload, an empty range), and a store that still says "playing"
            // makes onTimeUpdate overwrite every seek with the paused frame.
            syncPlayingFromPlayer: (playing) => {
                if (get().isPlaying !== playing) set({ isPlaying: playing });
            },

            // ==============================================================
            // ZOOM / VIEW
            // ==============================================================
            setZoomLevel: (zoomLevel) => {
                const clamped = Math.max(1, zoomLevel);
                set({ zoomLevel: clamped });
                timelineManager.dispatch(
                    TimelineActions.setZoom(clamped),
                    { skipHistory: true }
                );
            },

            setAspectRatio: (newRatio) => {
                const prevRatio = get().aspectRatio;
                set({ aspectRatio: newRatio });
                timelineManager.dispatch(TimelineActions.setAspectRatio(newRatio));
                // R100: the smart subject-aware crop now runs automatically on
                // EVERY aspect-ratio switch, from every entry point (AI command,
                // settings panel, timeline dropdown, mobile sheet) — not just when an
                // explicit AI command asked for a tracked-subject reframe. reframeToFrame()
                // is self-skipping: fillFrameCrop() returns null (nothing to do) once
                // the new frame is wide enough to not need a crop, and in that case
                // reframeToFrame() also drops any crop IT previously applied, so
                // switching back to a wide frame correctly removes the crop again.
                if (newRatio !== prevRatio && typeof get().reframeToFrame === 'function') {
                    try {
                        get().reframeToFrame();
                    } catch (err) {
                        console.error('[setAspectRatio] auto-reframe failed:', err);
                    }
                }
            },

            setDuration: (duration) => {
                const next = Math.max(0, Number(duration) || 0);
                set({ duration: next });
                timelineManager.dispatch(TimelineActions.setDuration(next));

                // An edit that SHORTENS the timeline used to leave the playhead
                // where it was. VideoPlayer picks the clip whose range contains
                // currentTime, so with the playhead past the new end there is no
                // active clip, no media URL resolves, and the canvas stays black
                // while the controls still look alive: the editor appears to
                // break the moment an edit succeeds. Every shrinking path (trim,
                // ripple delete, extract short, auto mode) ends up here, so this
                // is the one place that has to hold the invariant.
                // Aim at the end of the VIDEO, not of the timeline. A cut
                // shrinks the footage while a remapped caption can still run
                // past it, and parking the playhead over caption-only time is
                // just as black as leaving it past the end.
                const { currentTime, tracks } = get();
                const visual = visualEndOf(tracks, next);
                const target = visual > 0 ? Math.min(next, visual) : next;
                if (target > 0 && currentTime > target) get().seek(target);
            },

            setPreviewQuality: (quality) => set({ previewQuality: quality }),

            // ==============================================================
            // SELECTION ACTIONS
            // ==============================================================
            setActiveClip: (clipId) => {
                set({ activeClipId: clipId, selectedClipIds: [clipId], selectedTimelineRange: null });
                timelineManager.dispatch(
                    TimelineActions.setActive(clipId),
                    { skipHistory: true }
                );
            },

            toggleClipSelection: (clipId) => set((state) => {
                const isSelected = state.selectedClipIds.includes(clipId);
                let newSelection;
                if (isSelected) {
                    newSelection = state.selectedClipIds.filter(id => id !== clipId);
                } else {
                    newSelection = [...state.selectedClipIds, clipId];
                }
                const newActive = state.activeClipId === clipId
                    ? (newSelection.length > 0 ? newSelection[newSelection.length - 1] : null)
                    : state.activeClipId;
                const finalActive = !isSelected ? clipId : newActive;
                return { selectedClipIds: newSelection, activeClipId: finalActive, selectedTimelineRange: null };
            }),

            clearSelection: () => {
                set({ selectedClipIds: [], activeClipId: null, selectedTimelineRange: null });
                timelineManager.dispatch(
                    TimelineActions.select([]),
                    { skipHistory: true }
                );
            },

            setSelectedTimelineRange: (range) => {
                const start = Number(range?.start);
                const end = Number(range?.end);
                if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
                    set({ selectedTimelineRange: null });
                    return;
                }
                set({ selectedTimelineRange: {
                    start: Math.max(0, start), end,
                    text: String(range?.text || '').slice(0, 500),
                    wordCount: Math.max(0, Number(range?.wordCount) || 0),
                    sourceKeys: Array.isArray(range?.sourceKeys) ? [...new Set(range.sourceKeys.filter(Boolean))] : [],
                } });
            },

            setTargetFindings: (findings) => set({
                targetFindings: (Array.isArray(findings) ? findings : [])
                    .filter(item => Number.isFinite(Number(item?.timelineStart)) && Number.isFinite(Number(item?.timelineEnd)) && Number(item.timelineEnd) > Number(item.timelineStart))
                    .map((item, index) => ({ ...item, id: item.id || `target-${index + 1}` })),
            }),
            setAssetTargetFindings: (findings) => set({
                assetTargetFindings: (Array.isArray(findings) ? findings : [])
                    .filter(item => item?.assetId && Number.isFinite(Number(item?.sourceStart)) && Number.isFinite(Number(item?.sourceEnd)) && Number(item.sourceEnd) > Number(item.sourceStart))
                    .map((item, index) => ({ ...item, id: item.id || `asset-target-${index + 1}` })),
            }),

            /**
             * Split the main video placements at a selected timeline range and
             * detach the selected pieces from shared clip entities. A split
             * normally shares its clip entity; detaching here lets a later
             * effect or visual update affect only the chosen segment.
             * Returns the isolated legacy placement clips.
             */
            isolateTimelineRange: (start, end) => {
                const a = Math.max(0, Number(start) || 0);
                const b = Number(end);
                if (!Number.isFinite(b) || b - a < 0.1) return [];
                const state = get();
                const main = state.tracks.find(t => t.type === 'video');
                if (!main?.clips?.length) return [];
                const originals = main.clips.filter(c =>
                    (Number(c.start) || 0) < b - 0.001
                    && (Number(c.start) || 0) + (Number(c.duration) || 0) > a + 0.001
                ).map(c => ({ ...c }));
                if (!originals.length) return [];

                get()._saveHistory();
                timelineManager.beginTransaction();
                const wantedPieces = [];
                try {
                    for (const original of originals) {
                        const clipStart = Number(original.start) || 0;
                        const clipEnd = clipStart + (Number(original.duration) || 0);
                        const selectedStart = Math.max(a, clipStart);
                        const selectedEnd = Math.min(b, clipEnd);
                        // Cut the right boundary first, then the left boundary
                        // on the original left piece. The wanted placement is
                        // always the piece that begins at max(rangeStart, clipStart).
                        if (b > clipStart + 0.1 && b < clipEnd - 0.1) {
                            timelineManager.dispatch(TimelineActions.splitPlacement(original.id, b));
                        }
                        if (a > clipStart + 0.1 && a < Math.min(b, clipEnd) - 0.1) {
                            timelineManager.dispatch(TimelineActions.splitPlacement(original.id, a));
                        }
                        wantedPieces.push({
                            layerId: main.id,
                            sourceClipId: original.clipId,
                            start: selectedStart,
                            duration: Math.max(0, selectedEnd - selectedStart),
                        });
                    }
                    timelineManager.commitTransaction('Select Timeline Segment');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[isolateTimelineRange] failed; timeline left unchanged:', err);
                    return [];
                }

                // The transaction applies splits as a batch, so resolve the
                // resulting placements only after commit. Then fork shared
                // entities in a second transaction while keeping one store
                // history snapshot for the whole operation.
                const placements = Object.values(timelineManager.getState().entities.placements);
                const isolatedIds = wantedPieces.map(wanted => placements.find(p =>
                    p.layerId === wanted.layerId && p.clipId === wanted.sourceClipId
                    && Math.abs((Number(p.startTime) || 0) - wanted.start) < 0.01
                    && Math.abs((Number(p.duration) || 0) - wanted.duration) < 0.02
                )?.id).filter(Boolean);
                timelineManager.beginTransaction();
                try {
                    for (const placementId of isolatedIds) {
                        const placement = timelineManager.getState().entities.placements[placementId];
                        const usage = placements.filter(p => p.clipId === placement.clipId).length;
                        if (usage <= 1) continue;
                        const entity = timelineManager.getState().entities.clips[placement.clipId];
                        if (!entity) continue;
                        const newEntityId = `clip-segment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                        timelineManager.dispatch(TimelineActions.addClip({ ...entity, id: newEntityId }));
                        timelineManager.dispatch(TimelineActions.updatePlacement(placementId, { clipId: newEntityId }));
                    }
                    timelineManager.commitTransaction('Detach Timeline Segment');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[isolateTimelineRange] could not detach selected clip entities:', err);
                    return [];
                }
                const tracks = timelineManager.toLegacyTracks();
                const selectedClipIds = isolatedIds.filter(id => tracks.some(t => t.clips.some(c => c.id === id)));
                set({ tracks, selectedClipIds, activeClipId: selectedClipIds[0] || null });
                return tracks.flatMap(t => t.clips || []).filter(c => selectedClipIds.includes(c.id));
            },

            // ==============================================================
            // ASSETS (UI-only state, not in timeline engine)
            // ==============================================================
            /**
             * Insert assets, skipping any id already in the store.
             *
             * The import loop registers each asset as soon as it is created so
             * that uploadProgress / uploadPhase updates have somewhere to land,
             * then calls this once more with the whole batch. A blind concat
             * would duplicate every file on that second call, and overwriting
             * would undo the progress the async upload callbacks have written
             * in the meantime — the store copy is the live one, so it wins.
             */
            addAssets: (newAssets) => set((state) => {
                const incoming = (Array.isArray(newAssets) ? newAssets : []).filter(Boolean);
                const known = new Set(state.assets.map(a => a?.id));
                const fresh = incoming.filter(a => a.id && !known.has(a.id));
                return {
                    assets: fresh.length ? [...state.assets, ...fresh] : state.assets,
                    // A reference video is never the active source video for the
                    // project. Preserve the real source when a chat reference arrives.
                    uploadedFile: incoming.find(a => a.type === 'video' && !isReferenceAsset(a))?.file || state.uploadedFile
                };
            }),
            // ── FIX: Cascade-remove clips that reference the deleted asset ────────
            // Previously only removed the asset entry; clips remained on the timeline
            // so the asset would reappear from the autosave on the next page load.
            removeAsset: (assetId) => {
                // 1. Remove any timeline placements that belong to this asset
                const currentTracks = get().tracks;
                currentTracks.forEach(track => {
                    (track.clips || []).forEach(clip => {
                        if (clip.assetId === assetId) {
                            timelineManager.dispatch(TimelineActions.removePlacement(clip.id));
                        }
                    });
                });

                // 2. Remove from the asset list and sync updated track state
                set((state) => ({
                    assets: state.assets.filter(a => a.id !== assetId),
                    tracks: timelineManager.toLegacyTracks(),
                    activeClipId: null,
                    selectedClipIds: [],
                }));

                // 3. Persist immediately so the deletion survives a refresh
                get().saveProject();
            },
            updateAsset: (assetId, updates) => set((state) => ({
                assets: state.assets.map(a => a.id === assetId ? { ...a, ...updates } : a)
            })),
            // The user's own label for an asset (talking clip, b-roll, photo,
            // voiceover, music, graphic). Marked 'user' so the planner treats it
            // as certain (agent/AssetManifest.js), and saved with the project.
            // Pass null to go back to the automatic guess.
            setAssetContentLabel: (assetId, label) => {
                const valid = label == null || CONTENT_LABELS.includes(label);
                if (!assetId || !valid) return false;
                if (!get().assets.some(a => a.id === assetId)) return false;
                set((state) => ({
                    assets: state.assets.map(a => (a.id === assetId
                        ? { ...a, contentLabel: label ?? null, contentLabelSource: label ? 'user' : null }
                        : a)),
                }));
                try { get().saveProject(); } catch (err) { console.error('[setAssetContentLabel] save failed:', err); }
                return true;
            },
            setUploadedFile: (file) => {
                if (isAssistantReferencePath(file?.name, get().assets)) return;
                set({ uploadedFile: file });
            },
            setUploadedFilePath: (path) => {
                if (isAssistantReferencePath(path, get().assets)) {
                    console.warn('[Timeline] Ignored attempt to set an assistant reference as the editable source.');
                    return;
                }
                set({ uploadedFilePath: path || null });
            },
            
            // Add asset to timeline (used primarily by mobile tap-to-add interface)
            addAssetToTimeline: (asset) => {
                // Assistant reference assets are context for the edit only. Keep
                // them in project state for style analysis, but never create a clip.
                if (!asset || isReferenceAsset(asset)) return false;
                const tracks = timelineManager.toLegacyTracks();
                
                // Find target track (first video track for video/image, first audio for audio)
                let targetTrack = tracks.find(t => t.type === asset.type);
                
                // Or fallback to first track if type matches roughly
                if (!targetTrack && (asset.type === 'video' || asset.type === 'image')) {
                    targetTrack = tracks.find(t => t.type === 'video');
                }
                
                // If no track exists, create one
                let trackId = targetTrack?.id;
                if (!trackId) {
                    const newType = asset.type === 'audio' ? 'audio' : 'video';
                    trackId = get().addTrack(newType);
                }
                
                // Find end of current clips on this track.
                // Ignore ghost clips (empty URLs from a stale autosave) — they have
                // no playable content, so a freshly uploaded video should start at 0
                // rather than being pushed to the end of the ghost segments.
                const finalTrack = get().tracks.find(t => t.id === trackId);
                const currentEnd = finalTrack?.clips?.reduce((max, clip) => {
                    const hasValidUrl = clip.url || clip.sourceUrl || clip.proxyUrl;
                    if (!hasValidUrl) return max;
                    return Math.max(max, clip.start + clip.duration);
                }, 0) || 0;
                
                // Add the clip at the end
                const res = asset.resolution || (asset.width && asset.height ? { w: asset.width, h: asset.height } : null);
                get().addClip(trackId, {
                    assetId: asset.id,
                    start: currentEnd,
                    duration: asset.duration || 5,
                    name: asset.name,
                    color: asset.type === 'audio' ? 'bg-orange-500' : 'bg-blue-500',
                    url: asset.url,
                    sourceUrl: asset.sourceUrl || asset.url,
                    type: asset.type,
                    sourceWidth: res?.w || null,
                    sourceHeight: res?.h || null,
                    metadata: res ? { resolution: { w: res.w, h: res.h } } : {},
                });
                
                // Seek to the new clip
                get().seek(currentEnd);
            },

            // Audio
            setAudioLevels: (levels) => set({ audioLevels: levels }),
            addWaveform: (id, peaks, duration) => set((state) => ({
                waveforms: { ...state.waveforms, [id]: { peaks, duration } }
            })),

            // ── Caption edit scope ────────────────────────────────────────────
            // 'global'     — a style/position change applies to EVERY caption
            // 'individual' — it applies only to the caption being edited
            //
            // This lives in the store, not in TextPanel's local useState, because
            // captions are editable from two places: the Text panel AND directly
            // on the playback canvas (drag / pinch / resize in TextOverlay).
            // While the toggle was component state, the canvas had no way to read
            // it, so canvas edits were ALWAYS single-segment — the user would set
            // "Global", drag a caption, and watch one segment move while the rest
            // stayed put. Same control, two different behaviours depending on
            // where you touched it.
            captionEditScope: 'global',
            setCaptionEditScope: (scope) => set({
                captionEditScope: scope === 'individual' ? 'individual' : 'global',
            }),

            /**
             * THE single path for every caption style/position change.
             *
             * Both the Text panel and the playback-canvas overlay must call this
             * rather than updateClip() directly — that is what keeps the scope
             * toggle meaningful no matter where the edit originates.
             *
             * @param {object} updates        Style/position fields. `content` is
             *                                handled specially — see below.
             * @param {object} opts
             * @param {string} opts.clipId    The caption being edited. Required
             *                                for individual scope; in global
             *                                scope it only decides which clip
             *                                receives a `content` change.
             * @param {string} opts.scope     Override the store scope (rare).
             * @param {boolean} opts.skipHistory  True during a live drag, so a
             *                                gesture produces ONE undo entry
             *                                rather than one per pointer move.
             * @param {boolean} opts.liveOnly True to touch only the edited clip
             *                                even in global scope — used mid-drag
             *                                so a 200-caption project doesn't fan
             *                                out N writes per pointer event. The
             *                                caller commits the real fan-out on
             *                                pointer-up.
             * @returns {number} how many clips were actually updated
             */
            applyCaptionUpdate: (updates, opts = {}) => {
                const { clipId = null, scope = null, skipHistory = false, liveOnly = false } = opts;
                const state = get();
                const effectiveScope = scope || state.captionEditScope || 'global';

                // `content` is the caption's TEXT. It is per-segment by
                // definition — fanning it out would overwrite every caption in
                // the project with the same words — so it is always applied to
                // the edited clip alone, regardless of scope.
                // `emphasis` (R88 keyword emphasis) holds word INDICES into this
                // caption's own text, so it is per-segment for the same reason.
                const { content, emphasis, ...styleOnly } = updates || {};
                const hasStyle = Object.keys(styleOnly).length > 0;
                const hasEmphasis = emphasis !== undefined;

                const textTracks = (state.tracks || []).filter(t => t.type === 'text' || /captions?|subtitles?/i.test(String(t.name || '')));

                // An authored text clip (a title, not a generated caption) is
                // edited on its own. The caption-only filter below exists so a
                // GLOBAL caption change never rewrites titles; it must not also
                // swallow edits made directly to a title. Before this branch,
                // every style change on a title (background, colour, font,
                // position) returned 0 without writing anything, so the panel
                // looked edited but the project and the export never saw it.
                if (clipId) {
                    const titleTrack = textTracks.find(t => (t.clips || []).some(c => c.id === clipId));
                    const titleClip = titleTrack?.clips.find(c => c.id === clipId);
                    if (titleClip && !isCaptionClip(titleClip, titleTrack)) {
                        const fields = { ...(updates || {}) };
                        if (Object.keys(fields).length === 0) return 0;
                        if (!skipHistory) get()._saveHistory();
                        get().updateClip(titleTrack.id, clipId, fields, { skipHistory: true });
                        return 1;
                    }
                }

                const captionClips = textTracks.flatMap(track => (track.clips || [])
                    .filter(clip => isCaptionClip(clip, track)).map(clip => ({ track, clip })));
                if (captionClips.length === 0) return 0;

                const ownerTrack = clipId
                    ? textTracks.find(t => t.clips.some(c => c.id === clipId && isCaptionClip(c, t)))
                    : null;

                if (!skipHistory) get()._saveHistory();

                let updated = 0;

                if (hasStyle) {
                    if (effectiveScope === 'global' && !liveOnly) {
                        // Fan out across EVERY text track, not just the edited
                        // one — a project can have more than one caption track
                        // and "global" has to mean global.
                        // R173: same key-word seeding as applyCaptionStyleToAll.
                        const seedKeywords = packWantsKeywords(styleOnly.captionStyle?.packId);
                        for (const { track, clip } of captionClips) {
                            let fields = styleOnly;
                            if (seedKeywords && !(clip.emphasis?.indices?.length > 0)) {
                                const { indices } = pickKeywords(String(clip.content || clip.name || ''));
                                if (indices.length > 0) fields = { ...styleOnly, emphasis: { indices, source: 'auto' } };
                            }
                            get().updateClip(track.id, clip.id, fields, { skipHistory: true });
                            updated++;
                        }
                    } else if (clipId && ownerTrack) {
                        get().updateClip(ownerTrack.id, clipId, styleOnly, { skipHistory: true });
                        updated++;
                    }
                }

                if ((content !== undefined || hasEmphasis) && clipId && ownerTrack) {
                    const perClip = {};
                    if (content !== undefined) perClip.content = content;
                    if (hasEmphasis) perClip.emphasis = emphasis;
                    get().updateClip(ownerTrack.id, clipId, perClip, { skipHistory: true });
                    if (!hasStyle) updated++;
                }

                return updated;
            },

            // Asset-keyed peak cache — written ONLY by services/WaveformEngine.js.
            // Do not call this from a component: the engine is the single owner
            // of extraction so that rendering a clip can never trigger a network
            // request (see the header comment in WaveformEngine.js).
            setAssetWaveform: (assetId, data) => set((state) => (
                assetId && data?.peaks?.length
                    ? { waveformsByAsset: { ...state.waveformsByAsset, [assetId]: data } }
                    : {}
            )),

            // Captions / beats / pacing
            setCaptions: (captions, filePath, assetId = null) => {
                const basename = filePath ? filePath.split(/[\\/]/).pop() : null;
                const newTranscripts = { ...get().transcripts };
                const newVerified = { ...(get().transcriptVerified || {}) };
                const newTranscriptsByAsset = { ...(get().transcriptsByAsset || {}) };
                if (basename && captions?.length > 0) {
                    newTranscripts[basename] = captions;
                    newVerified[basename] = true; // every setCaptions(words, file) caller passes SOURCE-time words
                }
                if (assetId != null && captions?.length > 0) newTranscriptsByAsset[String(assetId)] = captions;
                set({ captions, captionsFilePath: filePath ?? null, transcriptionAttempted: true, transcripts: newTranscripts, transcriptsByAsset: newTranscriptsByAsset, transcriptVerified: newVerified });
            },
            // Store timeline-derived words without touching the per-file transcripts index.
            // Use this after segment operations so store.transcripts[file] keeps original
            // Whisper timestamps (needed for offset-based filtering) while store.captions
            // reflects the current edited timeline.
            setTimelineTranscript: (words) => set({ captions: words }),
            setBeatMarkers: (markers) => set({ beatMarkers: markers }),
            setPacingSegments: (segments) => set({ pacingSegments: segments }),

            // Long-Form Intelligence Engine
            setContentAnalysis: (analysis) => set({ contentAnalysis: analysis }),
            setEditingStyle: (styleId) => {
                set({ editingStyle: styleId || null });
                try { get().saveProject(); } catch (err) { console.error('[setEditingStyle] save failed:', err); }
            },
            setEditingMode: (mode) => set({ editingMode: mode === 'auto' ? 'auto' : 'normal' }),
            /** R92: replace the shorts list (from "repurpose into shorts"). Saved. */
            setShorts: (list) => {
                set({ shorts: Array.isArray(list) ? list.slice(0, 10) : [] });
                try { get().saveProject(); } catch (err) { console.error('[setShorts] save failed:', err); }
            },
            /** R92: change one short (platform, export state, title). Saved. */
            updateShort: (id, patch = {}) => {
                set(state => ({ shorts: (state.shorts || []).map(x => (x.id === id ? { ...x, ...patch } : x)) }));
                try { get().saveProject(); } catch (err) { console.error('[updateShort] save failed:', err); }
            },
            removeShort: (id) => {
                set(state => ({ shorts: (state.shorts || []).filter(x => x.id !== id) }));
                try { get().saveProject(); } catch (err) { console.error('[removeShort] save failed:', err); }
            },
            /**
             * R93: play a finished short (agent/shortFinisher.js output) in the
             * editor's player. The main edit and its undo history are put aside,
             * nothing is saved while previewing (saveProject returns null), and
             * exitShortPreview puts everything back exactly.
             */
            startShortPreview: (short, built, info = {}) => {
                if (!short || !built || !Array.isArray(built.tracks)) return false;
                const st = get();
                // Previewing another short: keep the ORIGINAL main edit, not the previous short.
                const saved = st.shortPreview?.saved || {
                    tracks: st.tracks, duration: st.duration, aspectRatio: st.aspectRatio, captions: st.captions,
                    past: st.past, future: st.future, currentTime: st.currentTime,
                    activeClipId: st.activeClipId, selectedClipIds: st.selectedClipIds,
                };
                try {
                    timelineManager.fromLegacyTracks(built.tracks);
                    timelineManager.dispatch(TimelineActions.setAspectRatio(built.aspectRatio || '9:16'), { skipHistory: true });
                    timelineManager.dispatch(TimelineActions.setDuration(built.duration), { skipHistory: true });
                } catch (err) {
                    console.error('[startShortPreview] could not load the short:', err);
                    timelineManager.fromLegacyTracks(saved.tracks);
                    return false;
                }
                // R109 — the preview has to START the picture, not just say it is
                // playing.
                //
                // This used to set `currentTime: 0, isPlaying: true` straight into
                // the store. Neither reaches the playback engine:
                //
                //   · `seek()` is what tells the engine (and the Revideo player)
                //     to move. A raw `set({ currentTime: 0 })` moves the number
                //     and nothing else, so `PlaybackEngine.play()` began decoding
                //     from `clock.getCurrentTime()` — wherever the MAIN edit was.
                //   · `PlaybackEngine.play()` returns immediately when it is
                //     already PLAYING. Clicking preview while the main edit (or
                //     another short) was playing therefore did nothing at all:
                //     the short's timeline loaded, the button flipped, and the
                //     picture carried on with the old buffers.
                //
                // So: land paused and at zero first, let the engine seek there,
                // then start. The timeout is the sequencing — React commits this
                // state and VideoPlayer's effect runs `engine.seek(0)` before the
                // task below flips playback on, which is what makes `play()`
                // start from the top instead of returning early.
                set({
                    shortPreview: { shortId: short.id, platform: short.platform, label: info.label || short.platform, saved },
                    tracks: timelineManager.toLegacyTracks(),
                    duration: built.duration,
                    aspectRatio: built.aspectRatio || '9:16',
                    captions: Array.isArray(built.words) ? built.words : [],
                    past: [], future: [],
                    currentTime: 0, activeClipId: null, selectedClipIds: [],
                    isPlaying: false,
                });
                get().seek(0);
                setTimeout(() => {
                    const now = get();
                    // Still this short? A fast second click must not start a
                    // preview the user has already moved on from.
                    if (now.shortPreview?.shortId === short.id && !now.isPlaying) now.setIsPlaying(true);
                }, 0);
                return true;
            },
            exitShortPreview: () => {
                const p = get().shortPreview;
                if (!p) return false;
                const s = p.saved;
                get().playerRef?.togglePlayback?.(false);
                timelineManager.fromLegacyTracks(s.tracks);
                timelineManager.dispatch(TimelineActions.setAspectRatio(s.aspectRatio), { skipHistory: true });
                timelineManager.dispatch(TimelineActions.setDuration(s.duration), { skipHistory: true });
                set({
                    shortPreview: null,
                    tracks: timelineManager.toLegacyTracks(),
                    duration: s.duration, aspectRatio: s.aspectRatio, captions: s.captions,
                    past: s.past || [], future: s.future || [],
                    currentTime: s.currentTime || 0, activeClipId: s.activeClipId || null, selectedClipIds: s.selectedClipIds || [],
                    isPlaying: false,
                });
                // R109 — and the same on the way out: the engine is still sitting
                // wherever the short left it, so without this the main edit comes
                // back showing a frame from somewhere else entirely.
                get().seek(s.currentTime || 0);
                return true;
            },
            /**
             * R94: the design scene behind a graphic. `clip.sceneId` is the
             * way back from any clip of it.
             */
            getScene: (sceneId) => (sceneId ? (get().scenes || {})[sceneId] || null : null),
            /** R94: store or replace a scene. Normalised so a bad write cannot poison a save. */
            setScene: (scene) => {
                const normalized = normalizeScene(scene);
                if (!normalized?.id) return null;
                set(state => ({ scenes: { ...state.scenes, [normalized.id]: normalized } }));
                return normalized;
            },
            removeScene: (sceneId) => {
                if (!sceneId) return;
                set(state => {
                    if (!state.scenes?.[sceneId]) return {};
                    const next = { ...state.scenes };
                    delete next[sceneId];
                    return { scenes: next };
                });
            },

            clearContentAnalysis: () => set({ contentAnalysis: null }),

            // Speaker diarization
            setSpeakerMap: (speakerMap) => set({ speakerMap }),

            // Per-asset diarization cache: { [assetId]: { words, speakers } }.
            // Diarization runs on ONE file at a time, so a timeline built from
            // several uploads needs one result per asset. Cached here so a second
            // "interview angles" run doesn't re-pay for jobs already completed
            // (each diarization is a 1–5 min queued job).
            setAssetDiarization: (assetId, data) => set(state => ({
                diarizationByAsset: { ...state.diarizationByAsset, [assetId]: data },
            })),

            // Per-asset camera-angle analysis: { segments, mode, hostSide, host, guest }.
            // Written by the `detect_scene` command and consumed by `apply_angle`.
            // This split is what makes multicam ATOMIC (R23): the expensive part
            // (diarization + GPT-4o Vision) runs once as its own inspectable step,
            // and applying angles afterwards is instant and re-runnable — instead
            // of one opaque command that redid everything on every attempt.
            setSceneAnalysis: (assetId, data) => set(state => ({
                sceneAnalysisByAsset: { ...state.sceneAnalysisByAsset, [assetId]: data },
            })),
            clearSceneAnalysis: () => set({ sceneAnalysisByAsset: {} }),

            /**
             * Append an applied operation to the edit ledger.
             * Called from WorkflowController when a job completes successfully.
             * Capped at 60 entries — enough for the Brain's context window while
             * keeping the saved project payload small.
             */
            recordEdit: (op, { summary = null, params = null, reasons = null, description = null, before = null, after = null } = {}) => set(state => {
                if (!op) return {};
                // R92: what / why / impact (agent/EditRecap.js). Params are kept
                // only when small: the ledger is saved with the project.
                const built = ledgerEntry({ op, message: summary, reasons: reasons || [], description, before, after, style: state.editingStyle || null });
                let small = null;
                try { small = params && JSON.stringify(params).length <= 2000 ? params : null; } catch { small = null; }
                const entry = { ...built, params: small };
                const next  = [...state.editHistory, entry];
                return { editHistory: next.length > 60 ? next.slice(-60) : next };
            }),
            clearEditHistory: () => set({ editHistory: [] }),
            setSpeakerRole: (speakerId, role, label = null) => set(state => ({
                speakerMap: {
                    ...state.speakerMap,
                    [speakerId]: { ...(state.speakerMap[speakerId] || {}), role, label },
                }
            })),
            // Only names saved through this explicit user-facing identity path
            // are eligible for generated on-video speaker cards. Diarization
            // labels and AI role guesses must never be treated as names.
            setSpeakerIdentity: (speakerId, { name, jobTitle = '', role = null } = {}) => {
                const confirmedName = String(name || '').trim();
                if (!speakerId || !confirmedName) return false;
                set(state => ({
                    speakerMap: {
                        ...state.speakerMap,
                        [speakerId]: {
                            ...(state.speakerMap[speakerId] || {}),
                            name: confirmedName,
                            confirmedName,
                            nameConfirmed: true,
                            identitySource: 'user',
                            ...(String(jobTitle || '').trim() ? { jobTitle: String(jobTitle).trim(), jobTitleConfirmed: true } : {}),
                            ...(role ? { role } : {}),
                        },
                    },
                }));
                return true;
            },

            /**
             * Move a clip to the front of its track (position 0).
             * Ripple-shifts all other clips to make room.
             * Used by LongFormEditPlanner to promote hook segments.
             */
            moveSegmentToFront: (trackId, clipId) => {
                get()._saveHistory();
                const state = get();
                const track = state.tracks.find(t => t.id === trackId);
                if (!track) return;
                const clip = track.clips.find(c => c.id === clipId);
                if (!clip) return;

                const shiftAmount = clip.duration;

                // Move target clip to 0
                get().updateClip(trackId, clipId, { start: 0 }, { skipHistory: true });

                // Ripple shift all other clips
                const others = track.clips
                    .filter(c => c.id !== clipId)
                    .sort((a, b) => a.start - b.start);

                others.forEach(c => {
                    get().updateClip(trackId, c.id, { start: c.start + shiftAmount }, { skipHistory: true });
                });

                set({ tracks: timelineManager.toLegacyTracks() });
            },

            // ==============================================================
            // CLIP MANAGEMENT (legacy-compatible API)
            // ==============================================================

            setTrackVolume: (trackId, volume) => {
                timelineManager.dispatch({ type: ACTION_TYPES.LAYER_UPDATE, payload: { layerId: trackId, updates: { volume } } });
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            addClip: (trackId, clip, options = {}) => {
                // Central guard covers direct UI actions and AI execution paths.
                // References may inform an edit, but can never become timeline media.
                if (clip?.assetId && get().assets.some(asset => asset.id === clip.assetId && isReferenceAsset(asset))) {
                    console.warn('[Timeline] Rejected placement of assistant reference asset:', clip.assetId);
                    return false;
                }
                if (!options.skipHistory) get()._saveHistory();

                const clipId = clip.id || `clip-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

                timelineManager.beginTransaction();
                try {
                    // Add clip entity — spread full clip so text/transform/overlay
                    // properties (content, fontSize, color, x, y, …) are stored.
                    timelineManager.dispatch(TimelineActions.addClip({
                        ...clip,
                        id: clipId,
                        sourceUrl: clip.url || clip.sourceUrl,
                        sourceDuration: clip.sourceDuration || clip.duration,
                        metadata: clip.metadata || {},
                    }));

                    // Add placement on the specified layer
                    timelineManager.dispatch(TimelineActions.addPlacement({
                        clipId,
                        layerId: trackId,
                        startTime: clip.start || 0,
                        duration: clip.duration || clip.sourceDuration || (clip.type === 'image' ? 5 : 10),
                        offset: clip.offset || 0,
                        speed: clip.speed || 1.0,
                        volume: clip.volume || 1.0
                    }));

                    timelineManager.commitTransaction('Add Clip');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    throw err;
                }

                // Sync timeline duration if clip extends beyond current duration
                const currentDuration = get().duration;
                const clipEnd = (clip.start || 0) + (clip.duration || clip.sourceDuration || (clip.type === 'image' ? 5 : 10));
                if (clipEnd > currentDuration) {
                    get().setDuration(clipEnd);
                }

                set({ tracks: timelineManager.toLegacyTracks() });
            },

            updateClip: (trackId, clipId, updates, options = { skipHistory: false }) => {
                if (!options.skipHistory) get()._saveHistory();

                // clipId in legacy API is usually a placement ID; also support entity clipId
                const placement = timelineManager.getState().entities.placements[clipId]
                    || Object.values(timelineManager.getState().entities.placements).find(p => p.clipId === clipId);
                if (!placement) {
                    console.warn(`[useTimelineStore] updateClip: placement ${clipId} not found`);
                    return;
                }

                // Map legacy field names to placement fields
                const placementUpdates = {};
                if (updates.start !== undefined) placementUpdates.startTime = updates.start;
                if (updates.duration !== undefined) placementUpdates.duration = updates.duration;
                if (updates.offset !== undefined) placementUpdates.offset = updates.offset;
                if (updates.speed !== undefined) placementUpdates.speed = updates.speed;
                if (updates.volume !== undefined) placementUpdates.volume = updates.volume;
                if (updates.muted !== undefined) placementUpdates.volume = updates.muted ? 0 : (updates.volume ?? placement.volume ?? 1);
                if (updates.layerId !== undefined) placementUpdates.layerId = updates.layerId;

                if (Object.keys(placementUpdates).length > 0) {
                    timelineManager.dispatch(
                        TimelineActions.updatePlacement(clipId, placementUpdates)
                    );
                }

                // Map clip-level fields
                const clipUpdates = {};
                if (updates.name !== undefined) clipUpdates.name = updates.name;
                if (updates.label !== undefined) clipUpdates.label = updates.label;
                // A processed source can override the media URL for one
                // placement. Legacy timeline clips read `url` from the
                // clip entity's sourceUrl, so passing only `url` used to be a
                // silent no-op that reported audio processing as successful.
                if (updates.sourceUrl !== undefined) clipUpdates.sourceUrl = updates.sourceUrl;
                else if (updates.url !== undefined) clipUpdates.sourceUrl = updates.url;
                if (updates.grading !== undefined) clipUpdates.grading = updates.grading;
                if (updates.filter !== undefined) clipUpdates.filter = updates.filter;
                if (updates.filterIntensity !== undefined) clipUpdates.filterIntensity = updates.filterIntensity;
                if (updates.effects !== undefined) clipUpdates.effects = Array.isArray(updates.effects) ? updates.effects : [];
                if (updates.transition !== undefined) clipUpdates.transition = updates.transition;
                // Text / visual properties
                if (updates.content !== undefined) clipUpdates.content = updates.content;
                // Caption translation metadata keeps the source wording and
                // language variants attached to the caption entity so users
                // can switch languages or restore the source without touching
                // clip timing or style.
                if (updates.captionTranslation !== undefined) clipUpdates.captionTranslation = updates.captionTranslation;
                if (updates.words !== undefined) clipUpdates.words = updates.words;
                if (updates.fontSize !== undefined) clipUpdates.fontSize = updates.fontSize;
                if (updates.fontFamily !== undefined) clipUpdates.fontFamily = updates.fontFamily;
                if (updates.fontWeight !== undefined) clipUpdates.fontWeight = updates.fontWeight;
                if (updates.fontStyle !== undefined) clipUpdates.fontStyle = updates.fontStyle;
                if (updates.textDecoration !== undefined) clipUpdates.textDecoration = updates.textDecoration;
                if (updates.textShadow !== undefined) clipUpdates.textShadow = updates.textShadow;
                if (updates.stroke !== undefined) clipUpdates.stroke = updates.stroke;
                if (updates.color !== undefined) clipUpdates.color = updates.color;
                if (updates.textAlign !== undefined) clipUpdates.textAlign = updates.textAlign;
                if (updates.backgroundColor !== undefined) clipUpdates.backgroundColor = updates.backgroundColor;
                if (updates.backgroundOpacity !== undefined) clipUpdates.backgroundOpacity = updates.backgroundOpacity;
                if (updates.backgroundPadding !== undefined) clipUpdates.backgroundPadding = updates.backgroundPadding;
                if (updates.backgroundPaddingX !== undefined) clipUpdates.backgroundPaddingX = updates.backgroundPaddingX;
                if (updates.backgroundPaddingY !== undefined) clipUpdates.backgroundPaddingY = updates.backgroundPaddingY;
                if (updates.backgroundRadius !== undefined) clipUpdates.backgroundRadius = updates.backgroundRadius;
                // Preview side handles resize caption wrapping by updating the
                // clip's percentage width. Keep this in the clip entity so the
                // live preview and project serialization see the new width.
                if (updates.textWidth !== undefined) clipUpdates.textWidth = updates.textWidth;
                if (updates.position !== undefined) clipUpdates.position = updates.position;
                if (updates.style !== undefined) clipUpdates.style = updates.style;
                if (updates.x !== undefined) clipUpdates.x = updates.x;
                if (updates.y !== undefined) clipUpdates.y = updates.y;
                if (updates.scale !== undefined) clipUpdates.scale = updates.scale;
                if (updates.scaleX !== undefined) clipUpdates.scaleX = updates.scaleX;
                if (updates.scaleY !== undefined) clipUpdates.scaleY = updates.scaleY;
                if (updates.rotation !== undefined) clipUpdates.rotation = updates.rotation;
                if (updates.opacity !== undefined) clipUpdates.opacity = updates.opacity;
                if (updates.keyframes !== undefined) clipUpdates.keyframes = updates.keyframes;
                if (updates.animation !== undefined) clipUpdates.animation = updates.animation;
                // Caption style pack motion: uppercase, animation preset and the
                // spoken-word highlight (motion/CaptionModel.js legacyPackToCaptionStyle),
                // read by TextOverlay. Was missing here, so the desktop Roka style
                // card only ever changed fonts and colours.
                if (updates.captionStyle !== undefined) clipUpdates.captionStyle = updates.captionStyle;
                // R88 keyword emphasis: word indices into this caption's text.
                if (updates.emphasis !== undefined) clipUpdates.emphasis = updates.emphasis;
                // R88 layout presets: an overlay's cover box, and the speaker
                // reframe the split layout puts on the base clip under it.
                if (updates.frame !== undefined) clipUpdates.frame = updates.frame;
                // R89 template components (counter, price pop, logo card, code window).
                if (updates.template !== undefined) clipUpdates.template = updates.template;
                if (updates.metadata !== undefined && updates.template !== undefined) clipUpdates.metadata = updates.metadata;
                if (updates.layoutBase !== undefined) clipUpdates.layoutBase = updates.layoutBase;
                // Motion presets (MotionPanel, "animate automatically", style
                // packs clearing a clip's own animation). Was missing here, so
                // every preset applied through updateClip stored nothing.
                if (updates.animations !== undefined) clipUpdates.animations = updates.animations;
                // R66 — clip grouping. `null` is a legitimate value (ungroup),
                // so this checks `!== undefined`, same as every field above —
                // an explicit `updateClip(..., { groupId: null })` must go
                // through, not be silently skipped the way `if (updates.groupId)` would.
                if (updates.groupId !== undefined) clipUpdates.groupId = updates.groupId;
                // Virtual multicam crop metadata
                if (updates.virtualCam !== undefined) clipUpdates.virtualCam = updates.virtualCam;
                // Manual crop bounds mask the original-size clip in place;
                // keep them separate from the virtual-camera reframe.
                if (updates.frameCrop !== undefined) clipUpdates.frameCrop = updates.frameCrop;
                // R67 — Object Intelligence (SAM2). `null` is legitimate for both
                // (clearing a separation / a target), same `!== undefined` rule
                // as groupId above.
                if (updates.layerMask !== undefined) clipUpdates.layerMask = updates.layerMask;
                if (updates.layerTarget !== undefined) clipUpdates.layerTarget = updates.layerTarget;
                // R98 — generic drop shadow for stickers/icons/shapes/
                // templates on the overlay track (GraphicOverlay.jsx /
                // TemplateCanvas.jsx). `null` is legitimate (removing a
                // shadow), same `!== undefined` rule as groupId/layerMask
                // above — `if (updates.shadow)` would silently drop a
                // remove_shadow call.
                if (updates.shadow !== undefined) clipUpdates.shadow = updates.shadow;
                // R99 — freeform zone blur (stickers R97, shadows R98). Same
                // persistence-contract rule: `null` is legitimate (removing
                // a blur zone), so `!== undefined` not a truthiness check.
                if (updates.blurZone !== undefined) clipUpdates.blurZone = updates.blurZone;
                // After Effects engine capabilities
                if (updates.expressions !== undefined) clipUpdates.expressions = updates.expressions;
                if (updates.trackMatte !== undefined) clipUpdates.trackMatte = updates.trackMatte;
                if (updates.parentId !== undefined) clipUpdates.parentId = updates.parentId;
                if (updates.trim !== undefined) clipUpdates.trim = updates.trim;
                if (updates.blendMode !== undefined) clipUpdates.blendMode = updates.blendMode;
                if (updates.accentColor !== undefined) clipUpdates.accentColor = updates.accentColor;

                if (Object.keys(clipUpdates).length > 0 && placement.clipId) {
                    const targetClipId = getLegacyTrackType(placement.id) === 'text'
                        ? (detachSharedTextPlacement(placement.id) || placement.clipId)
                        : placement.clipId;
                    timelineManager.dispatch(
                        TimelineActions.updateClip(targetClipId, clipUpdates)
                    );
                }

                // Sync timeline duration with the newly updated timeline
                const maxEnd = Object.values(timelineManager.getState().entities.placements)
                    .reduce((max, p) => Math.max(max, p.startTime + p.duration), 0);
                if (maxEnd > get().duration) {
                    get().setDuration(maxEnd);
                }

                set({ tracks: timelineManager.toLegacyTracks() });

                // R95 PHASE 5 — a clip that belongs to a design scene keeps the
                // scene in step. Without this, dragging a generated title on
                // the player would be undone the moment anything re-flattened
                // the scene, which is exactly the "I refined it and it jumped
                // back" bug a scene editor invites.
                // `duration` lives in placementUpdates, not clipUpdates, so it
                // has to be passed in explicitly or trimming a scene clip would
                // be silently reverted by the next scene edit.
                const mirrored = { ...clipUpdates, ...(updates.duration !== undefined ? { duration: updates.duration } : {}) };
                if (placement && Object.keys(mirrored).length > 0) {
                    const edited = get().tracks.flatMap(t => t.clips || []).find(c => c.id === clipId);
                    if (edited?.sceneId && edited?.sceneNodeId) get()._mirrorClipToScene(edited, mirrored);
                }

                // Force the player to redraw the current frame if paused so edits
                // (grading, virtualCam crop) are visible immediately.
                // CSS-transform-only updates (x, y, scale, rotation, opacity) are applied
                // as canvas element style — the engine never needs to re-decode a frame for
                // them. Calling seek() for those changes causes quality degradation and the
                // "cursor jumps to end of clip" bug where onTick fires during renderOnce().
                const CSS_ONLY_KEYS = new Set(['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity']);
                const isCssOnly = Object.keys(updates).every(k => CSS_ONLY_KEYS.has(k));
                if (!options.skipHistory && !get().isPlaying && !isCssOnly) {
                    const updatedTrack = timelineManager.toLegacyTracks().find(t =>
                        t.id === trackId && t.type !== 'text'
                    );
                    if (updatedTrack) {
                        setTimeout(() => { get().seek(get().currentTime); }, 10);
                    }
                }
            },

            // Move a clip (by its placement ID) from one track to another.
            // In the legacy track format clip.id === placement.id, so callers pass the legacy clip id.
            moveClipToTrack: (fromTrackId, clipId, toTrackId) => {
                get()._saveHistory();
                const placement = timelineManager.getEntity(ENTITY_TYPES.PLACEMENT, clipId);
                if (!placement) {
                    console.warn('[moveClipToTrack] Placement not found:', clipId);
                    return;
                }
                timelineManager.dispatch(TimelineActions.movePlacement(clipId, placement.startTime, toTrackId));
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            removeClip: (trackId, clipId, options = {}) => {
                if (!options.skipHistory) get()._saveHistory();

                const state = get();
                // `only` removes EXACTLY this clip. Without it, deleting a clip
                // that happens to be part of the current selection deletes the
                // whole selection — right for the Delete key, silent data loss
                // for anything acting on one clip it chose itself (R95: hiding
                // one layer of a design also removed whatever else the user
                // had shift-selected).
                const targets = (!options.only && state.selectedClipIds.includes(clipId))
                    ? state.selectedClipIds
                    : [clipId];

                targets.forEach(id => {
                    timelineManager.dispatch(TimelineActions.removePlacement(id));
                });

                // Clean up empty tracks (except defaults)
                const currentPlacements = Object.values(timelineManager.getState().entities.placements);
                const currentLayers = Object.values(timelineManager.getState().entities.layers);
                
                currentLayers.forEach(layer => {
                    // Never auto-delete the default tracks (by ID) or any primary
                    // media container (by type).  Deleting an empty video/audio track
                    // causes subsequent addClip calls to silently orphan their placements.
                    if (layer.id === 'track-default-video' || layer.id === 'track-default-audio') return;
                    if (layer.type === 'video' || layer.type === 'audio') return;
                    const hasClips = currentPlacements.some(p => p.layerId === layer.id);
                    if (!hasClips) {
                        timelineManager.dispatch(TimelineActions.removeLayer(layer.id));
                    }
                });

                set({
                    tracks: timelineManager.toLegacyTracks(),
                    activeClipId: null,
                    selectedClipIds: []
                });
            },

            /**
             * Main-track magnet delete (CapCut-style ripple delete).
             *
             * Deletes the clip (or the whole selection, if the clip is part of
             * it — same targeting as removeClip). If any deleted clip was on the
             * MAIN video track, the gap closes: later main-track clips and
             * text/caption clips slide left, and the word-level `captions`
             * array is remapped so preview captions stay in sync. Audio and
             * overlay tracks never move. Deleting from any other track behaves
             * exactly like removeClip. One undo step restores everything.
             *
             * Deliberately a separate action: removeClip keeps its plain
             * behaviour because the AI tools (cutSegment, speaker removal,
             * silence removal) call it in loops using precomputed positions,
             * and must not have clips shifting underneath them.
             * The planning logic is pure and lives in timeline/rippleDelete.js.
             */
            rippleDeleteClip: (trackId, clipId) => {
                const state = get();
                const targetIds = state.selectedClipIds.includes(clipId)
                    ? state.selectedClipIds
                    : [clipId];
                const plan = computeRippleDelete(state.tracks, targetIds);

                // Nothing deleted from the main track → plain delete, nothing moves.
                if (plan.removedRanges.length === 0) {
                    get().removeClip(trackId, clipId);
                    return;
                }

                const maxEnd = (tracks) => tracks.reduce((m, t) =>
                    Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                const oldMaxEnd = maxEnd(state.tracks);

                get()._saveHistory();
                // Opt-in: this snapshot also carries the store fields this action
                // changes outside the timeline engine (word-level captions and
                // the store's duration). undo/redo restore `_extraState` only for
                // snapshots that have it, so every other history step behaves
                // exactly as before.
                set(s => {
                    const past = s.past.slice();
                    const last = past[past.length - 1];
                    if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration } };
                    return { past };
                });

                timelineManager.beginTransaction();
                try {
                    plan.removeIds.forEach(({ clipId: id }) => {
                        timelineManager.dispatch(TimelineActions.removePlacement(id));
                    });
                    plan.moves.forEach(({ clipId: id, start }) => {
                        timelineManager.dispatch(TimelineActions.updatePlacement(id, { startTime: start }));
                    });
                    timelineManager.commitTransaction('Ripple Delete');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    // Drop the history snapshot taken above — nothing changed.
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[rippleDeleteClip] failed, timeline left unchanged:', err);
                    return;
                }

                // Same empty-track cleanup as removeClip.
                const currentPlacements = Object.values(timelineManager.getState().entities.placements);
                const currentLayers = Object.values(timelineManager.getState().entities.layers);
                currentLayers.forEach(layer => {
                    if (layer.id === 'track-default-video' || layer.id === 'track-default-audio') return;
                    if (layer.type === 'video' || layer.type === 'audio') return;
                    const hasClips = currentPlacements.some(p => p.layerId === layer.id);
                    if (!hasClips) {
                        timelineManager.dispatch(TimelineActions.removeLayer(layer.id));
                    }
                });

                const tracks = timelineManager.toLegacyTracks();
                set({
                    tracks,
                    activeClipId: null,
                    selectedClipIds: [],
                    captions: remapTimelineWords(state.captions, plan.removedRanges),
                });

                // Shrink the timeline end with the content, but only when the
                // duration was tracking the content end (a manually longer
                // duration is left alone).
                const newMaxEnd = maxEnd(tracks);
                if (newMaxEnd > 0 && Math.abs((Number(state.duration) || 0) - oldMaxEnd) < 0.05) {
                    get().setDuration(newMaxEnd);
                }
            },

            /**
             * Ripple-delete an empty GAP (right-click on empty timeline space →
             * Ripple Delete): the clips after the gap slide left to close it.
             * On the main video track captions/text follow and the word-level
             * captions are remapped, exactly like rippleDeleteClip; on any other
             * track only that track moves. One undo step. Planning is pure:
             * timeline/rippleDelete.js computeGapRipple.
             * @returns {boolean} true when a gap was closed
             */
            rippleDeleteGap: (trackId, time, opts = {}) => {
                const state = get();
                const plan = computeGapRipple(state.tracks, trackId, time);
                if (!plan.gap || plan.moves.length === 0) return false;

                const maxEnd = (tracks) => tracks.reduce((m, t) =>
                    Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                const oldMaxEnd = maxEnd(state.tracks);

                // opts.skipHistory: part of a gesture that already took its
                // snapshot (mobile trim, beginEditGesture).
                if (!opts.skipHistory) {
                    get()._saveHistory();
                    // Same opt-in snapshot as rippleDeleteClip: undo also restores
                    // the word-level captions and the store duration.
                    set(s => {
                        const past = s.past.slice();
                        const last = past[past.length - 1];
                        if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration } };
                        return { past };
                    });
                }

                timelineManager.beginTransaction();
                try {
                    plan.moves.forEach(({ clipId: id, start }) => {
                        timelineManager.dispatch(TimelineActions.updatePlacement(id, { startTime: start }));
                    });
                    timelineManager.commitTransaction('Ripple Delete Gap');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    if (!opts.skipHistory) set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[rippleDeleteGap] failed, timeline left unchanged:', err);
                    return false;
                }

                const tracks = timelineManager.toLegacyTracks();
                set({
                    tracks,
                    ...(plan.removedRanges.length > 0
                        ? { captions: remapTimelineWords(state.captions, plan.removedRanges) }
                        : {}),
                });
                const newMaxEnd = maxEnd(tracks);
                if (newMaxEnd > 0 && Math.abs((Number(state.duration) || 0) - oldMaxEnd) < 0.05) {
                    get().setDuration(newMaxEnd);
                }
                return true;
            },

            /**
             * Cut a TIMELINE range [start, end) out of the edit (transcript panel
             * "cut selected words"). The range comes from words already mapped
             * onto the timeline, so only the clip(s) that actually play those
             * words are cut, whatever file they come from; everything after
             * slides left, captions lose the cut words and stay in sync, b-roll
             * and audio are left alone (same rules as rippleDeleteClip).
             * One undo step, restoring word-level captions and duration too.
             * Planning is pure: timeline/rangeCut.js computeRangeCut.
             * @returns {boolean} true when something was cut
             */
            cutTimelineRange: (start, end, opts = {}) => {
                const state = get();
                const a = Math.max(0, Number(start) || 0);
                const b = Number(end);
                const plan = computeRangeCut(state.tracks, a, b);
                if (!plan.changed) return false;

                const maxEnd = (tracks) => tracks.reduce((m, t) =>
                    Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                const oldMaxEnd = maxEnd(state.tracks);
                // Placements as they were before the cut: the right-hand piece of
                // a split clip is a copy of its original placement, and caption
                // words are stored minus the placement's wordShift.
                const before = timelineManager.getState().entities.placements || {};

                // opts.skipHistory: the caller (cutTimelineRanges) already took
                // ONE snapshot for a batch of cuts.
                if (!opts.skipHistory) {
                    get()._saveHistory();
                    set(s => {
                        const past = s.past.slice();
                        const last = past[past.length - 1];
                        if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration } };
                        return { past };
                    });
                }

                timelineManager.beginTransaction();
                try {
                    plan.removeIds.forEach(id => {
                        timelineManager.dispatch(TimelineActions.removePlacement(id));
                    });
                    plan.updates.forEach(({ id, updates }) => {
                        timelineManager.dispatch(TimelineActions.updatePlacement(id, updates));
                    });
                    plan.adds.forEach(({ fromId, overrides }) => {
                        const src = before[fromId];
                        if (!src) return;
                        const { id: _id, createdAt: _c, ...rest } = src;
                        timelineManager.dispatch(TimelineActions.addPlacement({ ...rest, ...overrides }));
                    });
                    plan.wordEdits.forEach(({ id, words, content }) => {
                        const p = before[id];
                        if (!p?.clipId) return;
                        const shift = Number(p.wordShift) || 0;
                        const stored = words.map(w => ({
                            ...w,
                            start: Number.isFinite(w?.start) ? w.start - shift : w?.start,
                            end: Number.isFinite(w?.end) ? w.end - shift : w?.end,
                        }));
                        timelineManager.dispatch(TimelineActions.updateClip(p.clipId,
                            content !== undefined ? { words: stored, content, name: content } : { words: stored }));
                    });
                    timelineManager.commitTransaction('Cut From Transcript');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    if (!opts.skipHistory) set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[cutTimelineRange] failed, timeline left unchanged:', err);
                    return false;
                }

                // Same empty-track cleanup as rippleDeleteClip (a caption track
                // whose captions were all cut).
                const currentPlacements = Object.values(timelineManager.getState().entities.placements);
                const currentLayers = Object.values(timelineManager.getState().entities.layers);
                currentLayers.forEach(layer => {
                    if (layer.id === 'track-default-video' || layer.id === 'track-default-audio') return;
                    if (layer.type === 'video' || layer.type === 'audio') return;
                    if (!currentPlacements.some(p => p.layerId === layer.id)) {
                        timelineManager.dispatch(TimelineActions.removeLayer(layer.id));
                    }
                });

                const tracks = timelineManager.toLegacyTracks();

                // Word-level transcript on the timeline clock: re-derive from the
                // source-time transcripts when we have them (exact), otherwise
                // shift the existing words through the cut.
                let captions = remapTimelineWords(state.captions, [[a, b]]);
                const verified = {};
                for (const [k, v] of Object.entries(state.transcripts || {})) {
                    if (state.transcriptVerified?.[k]) verified[k] = v;
                }
                if (Object.keys(verified).length > 0) {
                    const mapped = mapTranscriptToTimeline({ tracks, assets: state.assets, transcripts: verified, transcriptsByAsset: state.transcriptsByAsset });
                    if (mapped.length > 0) captions = mapped;
                }

                set({ tracks, activeClipId: null, selectedClipIds: [], selectedTimelineRange: null, captions });

                const newMaxEnd = maxEnd(tracks);
                if (newMaxEnd > 0 && Math.abs((Number(state.duration) || 0) - oldMaxEnd) < 0.05) {
                    get().setDuration(newMaxEnd);
                }
                // Keep the playhead on the same moment of the edit.
                const ct = Number(get().currentTime) || 0;
                if (ct > a) get().seek?.(ct >= b ? ct - (b - a) : a);
                return true;
            },

            /**
             * Cut several TIMELINE ranges as ONE undo step (mobile transcript:
             * "Remove all" filler words). Ranges are cut from the last to the
             * first so earlier cuts never move the ranges still to come.
             * @param {Array<[number, number]>} ranges
             * @returns {number} how many ranges were cut
             */
            cutTimelineRanges: (ranges) => {
                const list = (Array.isArray(ranges) ? ranges : [])
                    .map(([a, b]) => [Math.max(0, Number(a) || 0), Number(b)])
                    .filter(([a, b]) => Number.isFinite(b) && b - a > 1e-3)
                    .sort((x, y) => y[0] - x[0]);
                if (list.length === 0) return 0;
                const state = get();
                get()._saveHistory();
                set(s => {
                    const past = s.past.slice();
                    const last = past[past.length - 1];
                    if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration } };
                    return { past };
                });
                let cut = 0;
                for (const [a, b] of list) {
                    if (get().cutTimelineRange(a, b, { skipHistory: true })) cut++;
                }
                // Nothing changed: drop the snapshot so Undo doesn't do nothing.
                if (cut === 0) set(s => ({ past: s.past.slice(0, -1) }));
                return cut;
            },

            // ── Caption editing (mobile caption sheets, phase 4) ─────────────────
            // These write straight to the caption ENTITY through TimelineActions
            // because the legacy updateClip() does not map `words` or `animations`. Each is one undo step. Word arrays come in as
            // DISPLAYED timeline times and are stored minus the placement's
            // wordShift (see TimelineStateManager withWordShift). A caption whose
            // entity is shared by several placements is left alone for word edits.

            /** Style every caption / text clip (all text tracks). @returns {boolean} */
            applyCaptionStyleToAll: (fields) => {
                const entries = captionEntries(get().tracks);
                if (entries.length === 0 || !fields) return false;
                const placements = timelineManager.getState().entities.placements;
                const entityIds = [...new Set(entries.map(({ clip }) => placements[clip.id]?.clipId).filter(Boolean))];
                // R173: a pack whose look IS the key words ('big-words') renders
                // as plain text without them, so captions that have none get
                // the rule pick (free, instant), in the same undo step. Words
                // the user or an earlier pick chose are kept.
                const seedKeywords = packWantsKeywords(fields.captionStyle?.packId);
                const entityMap = timelineManager.getState().entities.clips;
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    entityIds.forEach(id => {
                        let clipFields = fields;
                        const entity = entityMap[id];
                        if (seedKeywords && !(entity?.emphasis?.indices?.length > 0)) {
                            const { indices } = pickKeywords(String(entity?.content || entity?.name || ''));
                            if (indices.length > 0) clipFields = { ...fields, emphasis: { indices, source: 'auto' } };
                        }
                        timelineManager.dispatch(TimelineActions.updateClip(id, clipFields));
                    });
                    timelineManager.commitTransaction('Caption Style');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[applyCaptionStyleToAll] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            /** Apply only explicit color/position fields to every caption as one undoable edit. */
            applyCaptionTrackFormat: (format = {}) => {
                const entries = captionEntries(get().tracks);
                const updates = {};
                if (typeof format.color === 'string' && /^#[\da-f]{3,8}$/i.test(format.color)) updates.color = format.color;
                const position = String(format.position || '').toLowerCase();
                if (position === 'top') Object.assign(updates, { position: 'top', x: 50, y: 12 });
                else if (position === 'center') Object.assign(updates, { position: 'center', x: 50, y: 50 });
                else if (position === 'bottom') Object.assign(updates, { position: 'bottom', x: 50, y: 85 });
                if (!entries.length || !Object.keys(updates).length) return { updated: 0 };
                const placements = timelineManager.getState().entities.placements;
                const entityIds = [...new Set(entries.map(({ clip }) => placements[clip.id]?.clipId).filter(Boolean))];
                if (!entityIds.length) return { updated: 0 };
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    entityIds.forEach(id => timelineManager.dispatch(TimelineActions.updateClip(id, updates)));
                    timelineManager.commitTransaction('Format Caption Track');
                } catch (error) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    return { updated: 0, error: error.message };
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return { updated: entityIds.length };
            },

            /** Apply translated caption text as one undoable timeline edit. */
            applyCaptionTranslations: (updates) => {
                if (!Array.isArray(updates) || updates.length === 0) return false;
                const placements = timelineManager.getState().entities.placements;
                const entityUpdates = new Map();
                for (const item of updates) {
                    if (!item?.clipId || !item?.fields || typeof item.fields !== 'object') continue;
                    const placement = placements[item.clipId]
                        || Object.values(placements).find(p => p.clipId === item.clipId);
                    if (!placement?.clipId) continue;
                    const shift = Number(placement.wordShift) || 0;
                    const fields = { ...item.fields };
                    // The panel receives word times projected into timeline
                    // time. Keep entity-owned word arrays in source time by
                    // undoing the placement shift before writing them back.
                    if (Array.isArray(fields.words)) fields.words = shiftCaptionWords(fields.words, -shift);
                    if (Array.isArray(fields.captionTranslation?.source?.words)) {
                        fields.captionTranslation = {
                            ...fields.captionTranslation,
                            source: {
                                ...fields.captionTranslation.source,
                                words: shiftCaptionWords(fields.captionTranslation.source.words, -shift),
                            },
                        };
                    }
                    entityUpdates.set(placement.id, fields);
                }
                if (entityUpdates.size === 0) return false;

                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    // Split captions can share one entity; translating one
                    // half must not rewrite the other.
                    for (const [placementId, fields] of entityUpdates) {
                        const targetClipId = detachSharedTextPlacement(placementId);
                        if (!targetClipId) throw new Error('caption clip is unavailable');
                        timelineManager.dispatch(TimelineActions.updateClip(targetClipId, fields));
                    }
                    timelineManager.commitTransaction('Translate Captions');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[applyCaptionTranslations] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            /** Turn the spoken-word highlight on (each clip's pack default) or off. */
            setCaptionWordHighlight: (on) => {
                const textClips = get().tracks.filter(t => t.type === 'text').flatMap(t => t.clips || []);
                const placements = timelineManager.getState().entities.placements;
                const entities = timelineManager.getState().entities.clips;
                const seen = new Set();
                const updates = [];
                for (const c of textClips) {
                    const id = placements[c.id]?.clipId;
                    if (!id || seen.has(id)) continue;
                    seen.add(id);
                    const cs = entities[id]?.captionStyle || {};
                    const packDefault = LEGACY_PACK_MOTION[cs.packId]?.wordHighlight;
                    const wordHighlight = on
                        ? (packDefault && packDefault.mode !== 'none' ? packDefault : { mode: 'color', color: '#FACC15', scale: 1.08 })
                        : { mode: 'none', scale: 1 };
                    updates.push([id, { captionStyle: { ...cs, wordHighlight } }]);
                }
                if (updates.length === 0) return false;
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    updates.forEach(([id, u]) => timelineManager.dispatch(TimelineActions.updateClip(id, u)));
                    timelineManager.commitTransaction('Caption Highlight');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[setCaptionWordHighlight] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            /** Change one caption's text; its word timings follow (motion/captionEdits.js). */
            editCaptionText: (placementId, newText) => {
                const text = String(newText ?? '').replace(/\s+/g, ' ').trim();
                if (!text) return false;
                const st = timelineManager.getState().entities;
                const p = st.placements[placementId];
                if (!p?.clipId) return false;
                const legacy = get().tracks.flatMap(t => t.clips || []).find(c => c.id === placementId);
                if (!legacy) return false;
                const words = retimeWordsForText(legacy.words, text);
                const updates = { content: text, name: text };
                if (words) updates.words = shiftCaptionWords(words, -(Number(p.wordShift) || 0));
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    const targetClipId = detachSharedTextPlacement(placementId);
                    if (!targetClipId) throw new Error('caption clip is unavailable');
                    timelineManager.dispatch(TimelineActions.updateClip(targetClipId, updates));
                    timelineManager.commitTransaction('Edit Caption Text');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[editCaptionText] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            /**
             * R105: change a caption's text AND cut the video where the words
             * the user deleted were spoken. One undo step for both.
             * `oldText`/`words` are the caption as it was before the edit (the
             * desktop textarea writes as you type, so the caller keeps them).
             * @returns {{ ok: boolean, cut?: number, seconds?: number, error?: string }}
             */
            cutDeletedCaptionWords: (placementId, newText, before = null) => {
                const text = String(newText ?? '').replace(/\s+/g, ' ').trim();
                const st = timelineManager.getState().entities;
                const p = st.placements[placementId];
                const legacy = get().tracks.flatMap(t => t.clips || []).find(c => c.id === placementId);
                if (!p?.clipId || !legacy) return { ok: false, error: 'caption not found' };
                const oldText = before?.content ?? legacy.content;
                const words = before?.words ?? legacy.words;
                const plan = findDeletedWords(words, oldText, text);
                if (!plan.ranges.length) return { ok: false, error: 'no spoken words were deleted' };
                get().beginHistoryGroup();
                try {
                    const shift = Number(p.wordShift) || 0;
                    const updates = { content: text || legacy.content, name: text || legacy.name };
                    // The words left keep their REAL timing (not spread evenly), so
                    // the cut below moves them exactly with the speech.
                    if (text) updates.words = shiftCaptionWords(plan.kept, -shift);
                    const targetClipId = detachSharedTextPlacement(placementId);
                    if (!targetClipId) throw new Error('caption clip is unavailable');
                    timelineManager.dispatch(TimelineActions.updateClip(targetClipId, updates));
                    set({ tracks: timelineManager.toLegacyTracks() });
                    const cut = get().cutTimelineRanges(plan.ranges);
                    if (!cut) return { ok: false, error: 'nothing could be cut there' };
                    return { ok: true, cut, seconds: plan.seconds };
                } catch (err) {
                    console.error('[cutDeletedCaptionWords] failed:', err);
                    return { ok: false, error: err.message };
                } finally {
                    get().endHistoryGroup();
                }
            },

            /** Split a caption into two before word `index`. @returns {boolean} */
            splitCaptionAt: (placementId, index) => {
                const st = timelineManager.getState().entities;
                const p = st.placements[placementId];
                const entity = p?.clipId ? st.clips[p.clipId] : null;
                if (!p || !entity) return false;
                if (Object.values(st.placements).filter(x => x.clipId === p.clipId).length > 1) return false;
                const legacy = get().tracks.flatMap(t => t.clips || []).find(c => c.id === placementId);
                const parts = legacy ? splitCaption(legacy.words, legacy.content, index) : null;
                if (!parts) return false;
                const s0 = Number(p.startTime) || 0;
                const e0 = s0 + (Number(p.duration) || 0);
                if (!(parts.splitTime > s0 + 0.05 && parts.splitTime < e0 - 0.05)) return false;

                const shift = Number(p.wordShift) || 0;
                const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const newEntityId = `caption-${stamp}-r`;
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    timelineManager.dispatch(TimelineActions.updatePlacement(placementId, { duration: parts.splitTime - s0 }));
                    timelineManager.dispatch(TimelineActions.updateClip(p.clipId, {
                        content: parts.left.content, name: parts.left.content,
                        words: shiftCaptionWords(parts.left.words, -shift),
                    }));
                    const { id: _oldId, createdAt: _c, updatedAt: _u, ...entityRest } = entity;
                    timelineManager.dispatch(TimelineActions.addClip({
                        ...entityRest,
                        id: newEntityId,
                        content: parts.right.content,
                        name: parts.right.content,
                        words: parts.right.words, // new placement has no wordShift
                    }));
                    timelineManager.dispatch(TimelineActions.addPlacement({
                        id: `caption-${stamp}-p`,
                        clipId: newEntityId,
                        layerId: p.layerId,
                        startTime: parts.splitTime,
                        duration: e0 - parts.splitTime,
                        offset: 0,
                        speed: p.speed ?? 1,
                        volume: p.volume ?? 1,
                    }));
                    timelineManager.commitTransaction('Split Caption');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[splitCaptionAt] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            /** Merge a caption with the next one on its track. @returns {boolean} */
            mergeCaptionWithNext: (placementId) => {
                const track = get().tracks.find(t => t.type === 'text' && (t.clips || []).some(c => c.id === placementId));
                if (!track) return false;
                const sorted = (track.clips || []).slice().sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
                const i = sorted.findIndex(c => c.id === placementId);
                const a = sorted[i];
                const b = sorted[i + 1];
                if (!a || !b) return false;
                const st = timelineManager.getState().entities;
                const pa = st.placements[a.id];
                const pb = st.placements[b.id];
                if (!pa?.clipId || !pb) return false;
                const count = (cid) => Object.values(st.placements).filter(x => x.clipId === cid).length;
                if (count(pa.clipId) > 1 || count(pb.clipId) > 1) return false;
                const merged = mergeCaptions(a, b);
                const newDuration = (Number(b.start) || 0) + (Number(b.duration) || 0) - (Number(a.start) || 0);
                if (!(newDuration > 0)) return false;
                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    timelineManager.dispatch(TimelineActions.removePlacement(b.id));
                    timelineManager.dispatch(TimelineActions.updatePlacement(a.id, { duration: newDuration }));
                    timelineManager.dispatch(TimelineActions.updateClip(pa.clipId, {
                        content: merged.content, name: merged.content,
                        words: shiftCaptionWords(merged.words, -(Number(pa.wordShift) || 0)),
                    }));
                    timelineManager.commitTransaction('Merge Captions');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[mergeCaptionWithNext] failed:', err);
                    return false;
                }
                set({ tracks: timelineManager.toLegacyTracks() });
                return true;
            },

            // ── Touch gestures (mobile trim) ──────────────────────────────────
            // A trim drag updates the clip live with skipHistory, so a snapshot
            // taken when the finger LIFTS already holds the trimmed clip and
            // Undo would change nothing. Take it when the gesture STARTS
            // instead (with captions + duration, like ripple delete), and drop
            // it again if nothing changed.
            beginEditGesture: () => {
                const state = get();
                const futureBefore = state.future;
                get()._saveHistory();
                set(s => {
                    const past = s.past.slice();
                    const last = past[past.length - 1];
                    // _futureBefore: _saveHistory empties the redo stack; a gesture
                    // that ends up changing nothing (a click on a handle) gives it back.
                    if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration }, _gesture: true, _futureBefore: futureBefore };
                    return { past };
                });
            },
            endEditGesture: (changed) => {
                if (changed) return;
                set(s => {
                    const last = s.past[s.past.length - 1];
                    return last?._gesture
                        ? { past: s.past.slice(0, -1), future: last._futureBefore || s.future }
                        : {};
                });
            },

            /**
             * After a same-track move of main-track clips (mobile long-press
             * reorder), move the captions / text that sat over each moved clip
             * by the same amount (timeline/captionFollow.js). Part of the
             * move's undo step: it adds no history of its own.
             * @param {Array} prevTracks legacy tracks from before the move
             * @returns {number} text clips moved
             */
            followMainTrackMove: (prevTracks) => {
                const moves = computeCaptionFollow(prevTracks, get().tracks);
                if (moves.length === 0) return 0;
                timelineManager.beginTransaction();
                try {
                    // startTime only → withWordShift moves the word timings too
                    moves.forEach(({ clipId, start }) => timelineManager.dispatch(TimelineActions.updatePlacement(clipId, { startTime: start })));
                    timelineManager.commitTransaction('Captions Follow Move');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    console.error('[followMainTrackMove] failed:', err);
                    return 0;
                }
                const tracks = timelineManager.toLegacyTracks();
                const state = get();
                const verified = {};
                for (const [k, v] of Object.entries(state.transcripts || {})) {
                    if (state.transcriptVerified?.[k]) verified[k] = v;
                }
                const mapped = Object.keys(verified).length > 0
                    ? mapTranscriptToTimeline({ tracks, assets: state.assets, transcripts: verified, transcriptsByAsset: state.transcriptsByAsset })
                    : [];
                set({ tracks, ...(mapped.length > 0 ? { captions: mapped } : {}) });
                return moves.length;
            },

            /**
             * Entry point for deletes the USER triggers by hand (Delete key,
             * clip ✕ button, Edit menu, context menu, mobile Delete button).
             * Ripples when the magnet is on — always on mobile, toggle on
             * desktop — otherwise a plain removeClip.
             */
            deleteClipWithMagnet: (trackId, clipId) => {
                if (get().mainTrackMagnet || isMobileViewport()) {
                    get().rippleDeleteClip(trackId, clipId);
                } else {
                    get().removeClip(trackId, clipId);
                }
            },

            /**
             * Move every selected clip (or the given clipIds) by the same time
             * delta — desktop multi-drag, and single-clip drags within a track.
             * Time only: clips keep their tracks. When the moved
             * clips land on other clips, those slide into the space the
             * selection left (CapCut-style swap). Planning is pure and lives in
             * timeline/multiMove.js. One undo step. Selection is kept.
             *
             * @returns {{ok: boolean, reason?: string}} ok:false with
             *   reason 'interleaved' when an unselected clip sits between
             *   selected clips on a track — nothing is changed in that case.
             */
            moveSelectedClips: (delta, clipIds = null) => {
                const { selectedClipIds, tracks } = get();
                // clipIds lets a single-clip drag reuse the same swap logic
                // without touching (or depending on) the current selection.
                const ids = Array.isArray(clipIds) ? clipIds : selectedClipIds;
                const result = computeMultiMove(tracks, ids, delta);
                if (!result.ok || result.updates.length === 0) return result;

                get()._saveHistory();
                timelineManager.beginTransaction();
                try {
                    result.updates.forEach(u => {
                        timelineManager.dispatch(TimelineActions.updatePlacement(u.clipId, { startTime: u.start }));
                    });
                    timelineManager.commitTransaction('Move Clips');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(st => ({ past: st.past.slice(0, -1) }));
                    console.error('[moveSelectedClips] failed, timeline left unchanged:', err);
                    return { ok: false, reason: 'error' };
                }

                const newTracks = timelineManager.toLegacyTracks();
                set({ tracks: newTracks });
                const newEnd = newTracks.reduce((m, t) =>
                    Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                if (newEnd > (Number(get().duration) || 0)) get().setDuration(newEnd);
                return result;
            },

            /**
             * Paste the copied clip at a given time, preferring the given
             * track when its type fits the clip (video/image → video, audio →
             * audio, text → text, sticker/overlay → overlay), otherwise the
             * first track that fits. If the spot is occupied, a new track of
             * the right type is created instead — same rule as dragging a
             * clip onto another. The older pasteClip(time) is unchanged.
             */
            pasteClipAt: (trackId, time) => {
                const { clipboard, tracks } = get();
                if (!clipboard) return;
                const wantType = clipboard.type === 'audio' ? 'audio'
                    : clipboard.type === 'text' ? 'text'
                    : (clipboard.type === 'sticker' || clipboard.type === 'overlay') ? 'overlay'
                    : 'video';
                const fits = (t) => !!t && (t.type === wantType || (wantType === 'video' && t.type === 'image'));
                let target = tracks.find(t => t.id === trackId);
                if (!fits(target)) target = tracks.find(fits);

                const start = Math.max(0, Number(time) || 0);
                const dur = Number(clipboard.duration) || 5;
                const collides = !!target && target.clips.some(c =>
                    start < c.start + c.duration - 1e-3 && start + dur > c.start + 1e-3);

                // Caption word timings are absolute: carry them to the paste spot.
                const wordDelta = start - (Number(clipboard.start) || 0);
                const words = Array.isArray(clipboard.words)
                    ? clipboard.words.map(w => ({ ...w, start: (Number(w.start) || 0) + wordDelta, end: (Number(w.end) || 0) + wordDelta }))
                    : clipboard.words;
                const clip = { ...clipboard, id: `clip-paste-${Date.now()}`, start, words };
                if (!target || collides) {
                    const newTrackId = get().addTrack(wantType); // saves the history step
                    get().addClip(newTrackId, clip, { skipHistory: true });
                } else {
                    get().addClip(target.id, clip);
                }
            },

            // ==============================================================
            // SPLIT / TRIM / DUPLICATE / SPEED
            // ==============================================================

            splitClip: (trackId, clipId, splitTime) => {
                get()._saveHistory();

                const sTime = parseFloat(splitTime);
                const placement = timelineManager.getState().entities.placements[clipId];
                if (!placement) return;

                if (sTime <= placement.startTime + 0.1 ||
                    sTime >= (placement.startTime + placement.duration) - 0.1) {
                    console.warn(`Split time ${sTime} is too close to boundaries`);
                    return;
                }

                timelineManager.dispatch(
                    TimelineActions.splitPlacement(clipId, sTime)
                );

                const newTracks = timelineManager.toLegacyTracks();
                set({ tracks: newTracks });
            },

            trimClip: (trackId, clipId, trimFrom, amount) => {
                get()._saveHistory();

                if (trimFrom === 'start') {
                    timelineManager.dispatch(
                        TimelineActions.trimPlacement(clipId, amount, undefined)
                    );
                } else {
                    timelineManager.dispatch(
                        TimelineActions.trimPlacement(clipId, undefined, amount)
                    );
                }

                set({ tracks: timelineManager.toLegacyTracks() });
            },

            duplicateClip: (trackId, clipId) => {
                get()._saveHistory();

                const placement = timelineManager.getState().entities.placements[clipId];
                if (!placement) return;
                const clip = timelineManager.getState().entities.clips[placement.clipId];
                if (!clip) return;

                const newStart = placement.startTime + placement.duration;

                timelineManager.beginTransaction();
                try {
                    const newClipId = `clip-dup-${Date.now()}`;
                    timelineManager.dispatch(TimelineActions.addClip({
                        id: newClipId,
                        name: `${clip.name} (Copy)`,
                        type: clip.type,
                        sourceUrl: clip.sourceUrl,
                        sourceDuration: clip.sourceDuration
                    }));
                    const newPlacementId = `placement-dup-${Date.now()}`;
                    timelineManager.dispatch(TimelineActions.addPlacement({
                        id: newPlacementId,
                        clipId: newClipId,
                        layerId: placement.layerId,
                        startTime: newStart,
                        duration: placement.duration,
                        offset: placement.offset,
                        speed: placement.speed,
                        volume: placement.volume
                    }));
                    timelineManager.commitTransaction('Duplicate Clip');
                    set({
                        tracks: timelineManager.toLegacyTracks(),
                        activeClipId: newPlacementId
                    });
                } catch (err) {
                    // The rollback is the recovery, but swallowing the reason
                    // left a duplicate that silently did nothing.
                    console.error('[useTimelineStore] Duplicate Clip failed, rolled back:', err?.message || err);
                    timelineManager.rollbackTransaction();
                }
            },

            // The clip keeps the same piece of source and gets longer/shorter;
            // later clips on its track (and, on the main track, the captions)
            // move with it. Planning is pure: timeline/speedChange.js.
            setClipSpeed: (trackId, clipId, speed) => {
                const state = get();
                const plan = computeSpeedChange(state.tracks, trackId, clipId, speed);
                if (!plan) return;

                const maxEnd = (tracks) => tracks.reduce((m, t) =>
                    Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                const oldMaxEnd = maxEnd(state.tracks);

                get()._saveHistory();
                // Word-level captions and duration live outside the timeline
                // engine; carry them on this snapshot so undo restores them
                // (same opt-in as rippleDeleteClip).
                set(s => {
                    const past = s.past.slice();
                    const last = past[past.length - 1];
                    if (last) past[past.length - 1] = { ...last, _extraState: { captions: state.captions, duration: state.duration } };
                    return { past };
                });

                timelineManager.beginTransaction();
                try {
                    timelineManager.dispatch(TimelineActions.setPlacementSpeed(clipId, plan.newSpeed));
                    plan.moves.forEach(({ clipId: id, start, duration }) => {
                        timelineManager.dispatch(TimelineActions.updatePlacement(id,
                            duration !== undefined ? { startTime: start, duration } : { startTime: start }));
                    });
                    timelineManager.commitTransaction('Clip Speed');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    set(s => ({ past: s.past.slice(0, -1) }));
                    console.error('[setClipSpeed] failed, timeline left unchanged:', err);
                    return;
                }

                const tracks = timelineManager.toLegacyTracks();
                set({ tracks, captions: remapWordsForSpeed(state.captions, plan) });

                // Follow the content end when the duration was tracking it.
                const newMaxEnd = maxEnd(tracks);
                if (newMaxEnd > 0 && Math.abs((Number(state.duration) || 0) - oldMaxEnd) < 0.05) {
                    get().setDuration(newMaxEnd);
                }
            },

            // ==============================================================
            // TRACK MANAGEMENT
            // ==============================================================

            addTrack: (type, options = {}) => {
                // R94: `skipHistory` for a track created as part of a bigger
                // operation. Without it, a graphic that needs both a text and
                // an overlay track pushed three history entries, so ONE undo
                // left half the graphic on the timeline.
                if (!options.skipHistory) get()._saveHistory();
                const layers = timelineManager.getEntitiesArray(ENTITY_TYPES.LAYER);
                const count = layers.filter(l => l.type === type).length;
                const id = `track-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const name = `${type.charAt(0).toUpperCase() + type.slice(1)} Track ${count + 1}`;

                // Video tracks stack upward  → new track gets a lower order (floats above existing)
                // Audio tracks stack downward → new track gets a higher order (sinks below existing)
                const sameType = layers.filter(l => l.type === type);
                let order;
                if (type === 'audio') {
                    const maxOrder = sameType.length > 0 ? Math.max(...sameType.map(l => l.order ?? 0)) : -1;
                    order = maxOrder + 1;
                } else {
                    const minOrder = sameType.length > 0 ? Math.min(...sameType.map(l => l.order ?? 0)) : 1;
                    order = minOrder - 1;
                }

                timelineManager.dispatch(TimelineActions.addLayer({
                    id, name, type, order
                }));
                set({ tracks: timelineManager.toLegacyTracks() });
                return id;
            },

            renameTrack: (trackId, name) => {
                timelineManager.dispatch(TimelineActions.updateLayer(trackId, { name }));
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            addTextTrack: () => {
                get()._saveHistory();
                const layers = timelineManager.getEntitiesArray(ENTITY_TYPES.LAYER);
                const count = layers.filter(l => l.type === 'text').length;
                const id = `track-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                timelineManager.dispatch(TimelineActions.addLayer({
                    id,
                    name: `Text Layer ${count + 1}`,
                    type: 'text',
                    order: 0 // text tracks go on top
                }));
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            /**
             * R62 — Graphics/Overlay track.
             *
             * Adds a sticker/logo/shape clip to the (single) 'overlay' track,
             * creating that track on first use. Reuses `addTrack`/`addClip`
             * as-is rather than a bespoke code path, so overlay clips get the
             * exact same persistence, undo history, and duration-sync
             * behaviour every other clip type already has for free.
             *
             * `asset` is whatever the media library already produces for an
             * image (id, url/sourceUrl, name, resolution) — the same shape
             * `addAssetToTimeline` accepts. `kind` selects the clip.type,
             * which `ClipAdapter.inferKind()` maps onto a LAYER_KINDS value
             * (defaults to 'sticker' — a small, positioned graphic, as
             * opposed to 'image' which the adapter treats as a full-bleed
             * background layer).
             */
            addOverlayClip: (asset, opts = {}) => {
                if (!asset) return null;

                // Deliberately NOT calling _saveHistory() here: addTrack() already
                // saves one when it creates a fresh track, and addClip() saves one
                // of its own below. Adding a third save-point here (matching the
                // addAssetToTimeline pattern above, which has the same two-step
                // find-or-create shape) would cost the user two undos to remove
                // one overlay instead of one.
                let track = get().tracks.find(t => t.type === 'overlay');
                const trackId = track ? track.id : get().addTrack('overlay', opts.skipHistory ? { skipHistory: true } : undefined);

                const start = Number.isFinite(opts.start) ? opts.start : get().currentTime;
                const duration = Number.isFinite(opts.duration) ? opts.duration : (asset.duration || 5);

                get().addClip(trackId, {
                    type: opts.kind || 'sticker',
                    assetId: asset.id,
                    name: asset.name || 'Overlay',
                    url: asset.url || asset.sourceUrl,
                    sourceUrl: asset.url || asset.sourceUrl,
                    thumbnail: asset.thumbnail,
                    metadata: asset.resolution ? { resolution: asset.resolution } : {},
                    start,
                    duration,
                    // Centred-ish default (upper-right third) so a freshly added
                    // sticker/logo is visible immediately rather than dead
                    // centre, covering the subject — matches how most editors
                    // default a newly dropped watermark/logo.
                    x: Number.isFinite(opts.x) ? opts.x : 78,
                    y: Number.isFinite(opts.y) ? opts.y : 18,
                    scale: Number.isFinite(opts.scale) ? opts.scale : 1,
                    rotation: 0,
                    opacity: 1,
                    // Stock suggestions may intentionally be composited behind
                    // a segmented speaker. Keep that semantic on the clip so
                    // GraphicOverlay's sandwich pass can actually see it.
                    ...(opts.placement ? { placement: opts.placement } : {}),
                    ...(opts.behindSubject ? { placement: 'behind_subject' } : {}),
                });

                return trackId;
            },

            /**
             * R95 PHASE 5 — write a clip's own edit back into its scene node,
             * so the scene stays the source of truth for the design.
             *
             * Only the fields a user can actually change by hand are mirrored.
             * `start` is NOT: a clip dragged along the timeline is a timeline
             * decision, and `applySceneToTimeline` deliberately leaves clip
             * timing alone for the same reason.
             */
            _mirrorClipToScene: (clip, updates) => {
                const scene = (get().scenes || {})[clip.sceneId];
                if (!scene) return;
                const entry = findNode(scene, clip.sceneNodeId);
                if (!entry) return;
                const node = entry.node;

                const transform = { ...node.transform };
                let movedOrStyled = false;
                // x/y on a clip are absolute percent; a node inside a group
                // carries an offset, so the delta is what transfers.
                if (updates.x !== undefined || updates.y !== undefined) {
                    const abs = { x: Number(clip.x), y: Number(clip.y) };
                    const prevAbs = get()._sceneAbsOf(scene, node.id);
                    if (prevAbs) {
                        if (updates.x !== undefined && Number.isFinite(abs.x)) transform.x = Math.round((Number(node.transform.x) + (abs.x - prevAbs.x)) * 1000) / 1000;
                        if (updates.y !== undefined && Number.isFinite(abs.y)) transform.y = Math.round((Number(node.transform.y) + (abs.y - prevAbs.y)) * 1000) / 1000;
                        movedOrStyled = true;
                    }
                }
                if (updates.rotation !== undefined && Number.isFinite(Number(clip.rotation))) { transform.rotation = Number(clip.rotation); movedOrStyled = true; }
                if (updates.opacity !== undefined && Number.isFinite(Number(clip.opacity))) { transform.opacity = Number(clip.opacity); movedOrStyled = true; }
                // A text clip is sized by its font, so its scale stays 1.
                if (updates.scale !== undefined && Number.isFinite(Number(clip.scale)) && clip.type !== 'text') { transform.scale = Number(clip.scale); movedOrStyled = true; }

                const style = { ...node.style };
                for (const key of ['fontSize', 'fontFamily', 'fontWeight', 'color', 'textAlign', 'stroke', 'textShadow', 'captionStyle', 'emphasis', 'backgroundColor', 'backgroundOpacity', 'backgroundPadding', 'backgroundPaddingX', 'backgroundPaddingY', 'backgroundRadius']) {
                    if (updates[key] !== undefined) { style[key] = clip[key]; movedOrStyled = true; }
                }
                const patch = { transform, style };
                if (updates.content !== undefined) { patch.content = clip.content ?? ''; movedOrStyled = true; }
                if (updates.template !== undefined && clip.template) { patch.template = clip.template; movedOrStyled = true; }
                if (updates.duration !== undefined && Number(clip.duration) > 0) { patch.duration = Number(clip.duration); movedOrStyled = true; }
                if (updates.animations !== undefined) { patch.animations = Array.isArray(clip.animations) ? clip.animations : []; movedOrStyled = true; }
                if (!movedOrStyled) return;

                const next = updateNode(scene, node.id, patch);
                set(state => ({ scenes: { ...state.scenes, [scene.id]: next } }));
            },

            /** The absolute transform of a scene node, for mapping a clip edit back. */
            _sceneAbsOf: (scene, nodeId) => {
                const entry = listNodes(scene).find(e => e.node.id === nodeId);
                if (!entry) return null;
                // Walk up through the ancestors the same way flattening does.
                let x = 0;
                let y = 0;
                let scale = 1;
                const path = entry.path;
                let list = scene.nodes;
                for (const i of path) {
                    const n = list[i];
                    if (!n) break;
                    x += Number(n.transform.x) * scale;
                    y += Number(n.transform.y) * scale;
                    scale *= Number(n.transform.scale) || 1;
                    list = n.children || [];
                }
                return { x, y, scale };
            },

            /**
             * R95 PHASE 5 — push a scene's current state back onto the
             * timeline.
             *
             * A DIFF, not a rebuild: clips that already exist get only the
             * fields that actually changed, so a clip the user dragged along
             * the timeline keeps its start, and React keys stay stable. Nodes
             * that are new get a clip; clips whose node has gone are removed.
             * One undo for the whole update.
             *
             * @param {string} sceneId
             * @param {{skipHistory?:boolean}} [opts]
             */
            applySceneToTimeline: (sceneId, opts = {}) => {
                const scene = (get().scenes || {})[sceneId];
                if (!scene) return { success: false, error: 'that design is not in this project' };
                const placedAt = Math.max(0, Number(scene.meta?.placedAt) || 0);
                const flat = flattenScene(scene, { startOffset: placedAt });

                const existing = [];
                for (const track of get().tracks || []) {
                    for (const clip of track.clips || []) {
                        if (clip.sceneId === sceneId) existing.push({ trackId: track.id, clip });
                    }
                }
                const byNode = new Map(existing.filter(e => e.clip.sceneNodeId).map(e => [e.clip.sceneNodeId, e]));

                if (!opts.skipHistory) get()._saveHistory();

                const FIELDS = ['content', 'fontSize', 'fontFamily', 'fontWeight', 'color', 'textAlign', 'stroke',
                    'textShadow', 'captionStyle', 'emphasis', 'backgroundColor', 'backgroundOpacity', 'backgroundPadding', 'backgroundPaddingX', 'backgroundPaddingY', 'backgroundRadius', 'x', 'y', 'scale', 'rotation', 'opacity',
                    'template', 'metadata', 'animations', 'animation', 'duration', 'name'];
                let changed = 0;
                let added = 0;
                const seen = new Set();

                for (const placement of flat.placements) {
                    const nodeId = placement.clip.sceneNodeId;
                    seen.add(nodeId);
                    const hit = byNode.get(nodeId);
                    if (!hit) {
                        // A node added since this scene was placed.
                        const type = placement.trackType === 'text' ? 'text' : 'overlay';
                        const existingTrack = get().tracks.find(t => t.type === type);
                        const trackId = existingTrack ? existingTrack.id : get().addTrack(type, { skipHistory: true });
                        if (trackId) { get().addClip(trackId, placement.clip, { skipHistory: true }); added++; }
                        continue;
                    }
                    const patch = {};
                    for (const key of FIELDS) {
                        if (placement.clip[key] === undefined) continue;
                        if (JSON.stringify(placement.clip[key]) !== JSON.stringify(hit.clip[key])) patch[key] = placement.clip[key];
                    }
                    if (Object.keys(patch).length) { get().updateClip(hit.trackId, hit.clip.id, patch, { skipHistory: true }); changed++; }
                }

                // A node that was deleted or hidden takes its clip with it.
                let removed = 0;
                for (const { trackId, clip } of existing) {
                    // `only`: this clip and nothing else, whatever is selected.
                    if (clip.sceneNodeId && !seen.has(clip.sceneNodeId)) { get().removeClip(trackId, clip.id, { skipHistory: true, only: true }); removed++; }
                }
                return { success: true, changed, added, removed };
            },

            /**
             * R95 PHASE 5 — change one node of a design and show the result.
             *
             * This is what the scene editor calls: the words, the size, the
             * colour, where it sits, how long it lasts. The scene is checked
             * again (so an edit cannot push text off the frame unnoticed) and
             * the clips follow, as ONE undo.
             *
             * @param {string} sceneId
             * @param {string} nodeId
             * @param {object} patch node fields: content, style, transform, duration, hidden, path, motion
             * @returns {{success:boolean, issues?:Array, fixes?:Array, error?:string}}
             */
            editSceneNode: (sceneId, nodeId, patch = {}) => {
                const scene = (get().scenes || {})[sceneId];
                if (!scene) return { success: false, error: 'that design is not in this project' };
                const entry = findNode(scene, nodeId);
                if (!entry) return { success: false, error: 'that layer is not part of the design' };

                const node = entry.node;
                const next = updateNode(scene, nodeId, {
                    ...patch,
                    ...(patch.style ? { style: { ...node.style, ...patch.style } } : {}),
                    ...(patch.transform ? { transform: { ...node.transform, ...patch.transform } } : {}),
                });

                let checked = { scene: next, fixes: [], issues: [] };
                try {
                    const aspectRatio = get().aspectRatio || '16:9';
                    checked = autoFixScene(next, { safeZone: safeZoneForAspect(aspectRatio), assets: get().assets });
                } catch (err) {
                    console.error('[editSceneNode] validation failed:', err);
                }
                const saved = checked.scene || next;
                get()._saveHistory();
                set(state => ({ scenes: { ...state.scenes, [sceneId]: saved } }));
                const applied = get().applySceneToTimeline(sceneId, { skipHistory: true });
                return { success: true, ...applied, fixes: checked.fixes || [], issues: checked.issues || [] };
            },

            /** R95 PHASE 5 — hide or show one layer of a design. */
            setSceneNodeHidden: (sceneId, nodeId, hidden) => get().editSceneNode(sceneId, nodeId, { hidden: !!hidden }),

            /** Wrap a designed layer in an editable same-frame nested composition. */
            precomposeSceneNode: (sceneId, nodeId) => {
                const scene = (get().scenes || {})[sceneId];
                if (!scene) return { success: false, error: 'that design is not in this project' };
                const next = wrapNodeInComposition(scene, nodeId);
                if (next === scene) return { success: false, error: 'select a layer to precompose' };
                let checked = { scene: next };
                try {
                    checked = autoFixScene(next, { safeZone: safeZoneForAspect(get().aspectRatio || '16:9'), assets: get().assets });
                } catch (err) {
                    console.error('[precomposeSceneNode] validation failed:', err);
                }
                const saved = checked.scene || next;
                get()._saveHistory();
                set(state => ({ scenes: { ...state.scenes, [sceneId]: saved } }));
                return { success: true, ...get().applySceneToTimeline(sceneId, { skipHistory: true }) };
            },

            /** R95 PHASE 5 — delete one layer of a design, and its clip. */
            deleteSceneNode: (sceneId, nodeId) => {
                const scene = (get().scenes || {})[sceneId];
                if (!scene) return { success: false, error: 'that design is not in this project' };
                if (!findNode(scene, nodeId)) return { success: false, error: 'that layer is not part of the design' };
                const next = removeSceneNodeFrom(scene, nodeId);
                get()._saveHistory();
                set(state => ({ scenes: { ...state.scenes, [sceneId]: next } }));
                return { success: true, ...get().applySceneToTimeline(sceneId, { skipHistory: true }) };
            },

            /**
             * R95 — put a design scene on the timeline.
             *
             * The one path every designed graphic takes, whether it came from
             * a component (`addMotionComponent`) or from a brief
             * (`designScene`): validate and repair the scene, flatten it to
             * clips, create the tracks it needs, add every clip as ONE undo,
             * and keep the scene so it can be edited again later.
             *
             * Validation is pure, so it runs BEFORE `_saveHistory()` — a
             * graphic that cannot be placed leaves no history entry behind.
             * A scene that still has hard errors, or whose validation fails,
             * must never be flattened into timeline clips. Warnings are kept
             * with the successful result so callers can surface them.
             *
             * @param {object} scene a Scene (SceneSchema)
             * @param {{start?:number, label?:string, skipHistory?:boolean}} [opts]
             *        `skipHistory` is for a caller placing SEVERAL scenes that
             *        must undo together (applyStoryboard); it takes the one
             *        snapshot itself before the first call.
             * @returns {{success:boolean, clipCount?:number, groupId?:string, sceneId?:string, fixes?:Array, issues?:Array, error?:string}}
             */
            _placeScene: (rawScene, opts = {}) => {
                const aspectRatio = get().aspectRatio || '16:9';
                const start = Math.max(0, Number.isFinite(Number(opts.start)) ? Number(opts.start) : get().currentTime);
                const label = opts.label || 'graphic';
                let scene = rawScene;
                let fixes = [];
                let issues = [];
                try {
                    const checked = autoFixScene(scene, { safeZone: safeZoneForAspect(aspectRatio), assets: get().assets });
                    if (checked.scene) scene = checked.scene;
                    fixes = checked.fixes || [];
                    issues = checked.issues || [];
                    const blocking = issues.filter(issue => issue?.severity === 'error');
                    if (!checked.scene || checked.ok === false || blocking.length > 0) {
                        const reason = describeIssues(blocking, 3) || 'The graphic did not pass its layout and render checks.';
                        return { success: false, error: `Could not place "${label}": ${reason}`, fixes, issues };
                    }
                } catch (err) {
                    console.error(`[_placeScene] ${label}: validation failed:`, err);
                    return { success: false, error: `Could not place "${label}" because its preflight check failed. Please try a shorter title or simpler graphic.` };
                }
                let flat;
                try {
                    flat = flattenScene(scene, { startOffset: start });
                } catch (err) {
                    console.error(`[_placeScene] ${label}: scene could not be compiled:`, err);
                    return { success: false, error: `Could not place "${label}" because its layers could not be compiled.` };
                }
                if (flat.placements.length === 0) {
                    return { success: false, error: `"${label}" produced nothing that can be shown`, issues };
                }
                const invalidPlacements = flat.placements.filter(({ clip }) => {
                    const clipStart = Number(clip?.start);
                    const clipDuration = Number(clip?.duration);
                    return !Number.isFinite(clipStart) || clipStart < 0 || !Number.isFinite(clipDuration) || clipDuration <= 0;
                });
                if (invalidPlacements.length > 0) {
                    return { success: false, error: `Could not place "${label}": ${invalidPlacements.length} layer(s) have invalid timing.`, issues };
                }

                if (!opts.skipHistory) get()._saveHistory();

                // skipHistory on every track and clip: the whole graphic is one undo.
                let textTrackId = null;
                let overlayTrackId = null;
                const ensureTrack = (type) => {
                    if (type === 'text') {
                        if (textTrackId) return textTrackId;
                        const existing = get().tracks.find(t => t.type === 'text');
                        textTrackId = existing ? existing.id : get().addTrack('text', { skipHistory: true });
                        return textTrackId;
                    }
                    if (overlayTrackId) return overlayTrackId;
                    const existing = get().tracks.find(t => t.type === 'overlay');
                    overlayTrackId = existing ? existing.id : get().addTrack('overlay', { skipHistory: true });
                    return overlayTrackId;
                };

                // Compound clip placement: bundle multi-layer graphics into a single draggable, unified clip
                if (opts.asCompound) {
                    const overlayTrackId = ensureTrack('overlay');
                    const maxEnd = flat.placements.reduce((max, p) => {
                        const c = p.clip || {};
                        return Math.max(max, (Number(c.start) || 0) + (Number(c.duration) || 0));
                    }, start);
                    const totalDuration = Math.max(0.5, maxEnd - start);

                    const compoundClip = {
                        id: `compound-${scene.id || Date.now()}`,
                        type: 'template',
                        isCompound: true,
                        name: opts.label ? `Graphic: ${opts.label}` : (scene.name || 'Motion Graphic'),
                        start,
                        duration: totalDuration,
                        x: 50,
                        y: 50,
                        scale: 1,
                        rotation: 0,
                        opacity: 1,
                        sceneId: scene.id,
                        scene,
                        compoundLayers: flat.placements.map(p => ({
                            ...p.clip,
                            asset: p.asset,
                            trackType: p.trackType,
                            relativeStart: Math.max(0, (Number(p.clip?.start) || 0) - start),
                        })),
                        template: {
                            kind: 'rich-text',
                            params: {
                                isCompound: true,
                                name: scene.name || opts.label || 'Motion Graphic',
                            },
                        },
                    };
                    get().addClip(overlayTrackId, compoundClip, { skipHistory: true });
                    const stored = { ...scene, meta: { ...scene.meta, placedAt: start, compoundClipId: compoundClip.id } };
                    set(state => ({ scenes: { ...state.scenes, [stored.id]: stored } }));
                    return { success: true, clipCount: 1, compoundClipId: compoundClip.id, groupId: flat.placements[0]?.clip?.groupId ?? null, sceneId: stored.id, fixes, issues };
                }

                let clipCount = 0;
                for (const placement of flat.placements) {
                    const trackId = ensureTrack(placement.trackType === 'text' ? 'text' : 'overlay');
                    if (!trackId) continue;
                    const a = placement.asset || {};
                    get().addClip(trackId, placement.trackType === 'text' ? placement.clip : {
                        ...(a.id ? { assetId: a.id } : {}),
                        ...(a.url ? { url: a.url, sourceUrl: a.url } : {}),
                        name: placement.clip?.name || a.name || label,
                        ...placement.clip,
                    }, { skipHistory: true });
                    clipCount++;
                }

                // Where it was placed, so a later edit can re-flatten to the
                // same times instead of snapping the whole design back to 0.
                const stored = { ...scene, meta: { ...scene.meta, placedAt: start } };
                set(state => ({ scenes: { ...state.scenes, [stored.id]: stored } }));
                return { success: true, clipCount, groupId: flat.placements[0]?.clip?.groupId ?? null, sceneId: stored.id, fixes, issues };
            },

            /**
             * R95 — PHASE 4: a designed graphic sequence from a brief.
             *
             * "Make this feel like a premium technology launch. Introduce the
             * product, highlight three benefits, finish with a call to
             * action." The director reads the tone and the beats, picks the
             * look, places the graphics where the subject of the shot is not,
             * and composes one scene whose beats run in sequence.
             *
             * `opts.plan` carries AI-written words when there are any; without
             * them the beats get editable placeholders, which come back in
             * `placeholders` so the caller can say so rather than inventing
             * claims the user never approved.
             */
            designScene: (brief, opts = {}) => {
                const st = get();
                const aspectRatio = st.aspectRatio || '16:9';
                const at = Math.max(0, Number.isFinite(Number(opts.start)) ? Number(opts.start) : st.currentTime);
                // ROKA may return a fully authored SceneSchema composition.
                // Normalize it into the editor's canonical model and route it
                // through the same validator, flattening, history and renderer
                // path as every hand-built scene. No parallel renderer or
                // unvalidated timeline mutation is introduced.
                const authored = opts.plan?.authoredScene;
                if (authored && typeof authored === 'object') {
                    let scene;
                    try {
                        scene = normalizeScene({ ...authored, frame: frameForAspect(aspectRatio) });
                    } catch (err) {
                        return { success: false, error: `The authored scene could not be normalized: ${err.message}` };
                    }
                    if (!scene || !Array.isArray(scene.nodes) || scene.nodes.length === 0) {
                        return { success: false, error: 'The authored scene has no editable layers.' };
                    }
                    const placed = get()._placeScene(scene, { start: at, label: scene.name || 'ROKA scene', asCompound: !!opts.asCompound });
                    if (!placed.success) return placed;
                    const sceneNodes = listNodes(scene).map(({ node }) => node).filter(node => node.type !== 'group' && node.type !== 'composition');
                    return {
                        ...placed,
                        plan: {
                            tone: String(opts.plan?.tone || 'original'),
                            pacing: 'authored',
                            beats: sceneNodes.slice(0, 12).map(node => String(node.name || node.content || node.type || 'graphic').slice(0, 80)),
                            rationale: Array.isArray(scene.meta?.rationale) ? scene.meta.rationale : (scene.meta?.rationale ? [String(scene.meta.rationale)] : []),
                        },
                        scenePlan: opts.plan,
                        placeholders: [],
                    };
                }
                const timelineVideos = (st.tracks || [])
                    .filter(t => t.type === 'video')
                    .flatMap(t => t.clips || []);
                // Only the clips actually under this point in the edit decide
                // where the subject is, so a graphic is placed against the
                // shot it will sit on.
                const here = timelineVideos
                    .filter(c => at >= (Number(c.start) || 0) - 0.01 && at < (Number(c.start) || 0) + (Number(c.duration) || 0));
                let composed;
                try {
                    composed = composeSceneFromBrief(brief, {
                        aspectRatio,
                        safeZone: safeZoneForAspect(aspectRatio),
                        clips: opts.wholeVideo ? timelineVideos : (here.length ? here : timelineVideos),
                        start: at,
                        duration: Number(opts.duration) > 0 ? Number(opts.duration) : 0,
                        timelineAnchored: opts.timelineAnchored === true,
                        plan: opts.plan || null,
                        referenceStyle: opts.referenceStyle || null,
                        brandKit: opts.brandKit === null ? null : (opts.brandKit || st.brandKit || null),
                        title: opts.title || null,
                        items: Array.isArray(opts.items) ? opts.items : null,
                        tone: opts.tone || null,
                        palette: opts.palette || null,
                        // R101 PHASE 2/3 — when the caller already read a
                        // palette/subject off the actual footage (client/src/
                        // vision/FootageAnalyzer.js), it wins over this
                        // tone's static palette and over whatever a
                        // MatteBaker bboxTrack among `clips` would say.
                        subject: opts.subject || null,
                    });
                } catch (err) {
                    console.error('[designScene] could not compose the sequence:', err);
                    return { success: false, error: err.message };
                }
                if (!composed?.scene) return { success: false, error: 'That brief did not describe anything that could be designed.' };
                const placed = get()._placeScene(composed.scene, { start: at, label: 'sequence', asCompound: !!opts.asCompound });
                return {
                    ...placed,
                    plan: { tone: composed.plan.tone.label, pacing: composed.plan.pacing, beats: composed.plan.beats.map(b => b.kind), rationale: composed.scene.meta.rationale },
                    scenePlan: composed.plan,
                    placeholders: composed.placeholders,
                };
            },

            /**
             * R112 round B — plan the whole video, then place it.
             *
             * `designScene` (R95) takes a BRIEF and builds one sequence
             * wherever the playhead happens to be. This takes the project's
             * own TRANSCRIPT and plans the whole timeline: which seconds get
             * a graphic, which graphic, carrying which of the speaker's
             * words, and which seconds stay clean.
             *
             * Round A built the planner and wired it to nothing — stated as
             * such in its own doc. This is the wire.
             *
             * THE WHOLE STORYBOARD IS ONE UNDO. The snapshot is taken here,
             * once, and every placement runs with `skipHistory`. Without that
             * a person undoing a storyboard they disliked would press ⌘Z
             * eight times and watch it come apart a card at a time.
             *
             * Nothing is written for the user: every string on screen is a
             * slice of what they said (MomentAnalyzer), and a beat whose
             * graphic cannot be filled from those words is skipped with a
             * reason rather than placed empty.
             *
             * @param {{ words?:Array, cuts?:number[], duration?:number,
             *           start?:number, opts?:object, dryRun?:boolean }} [input]
             * @returns {{success:boolean, placed?:number, skipped?:Array,
             *           beats?:Array, reasoning?:string[], error?:string}}
             */
            /**
             * R114 - set (or clear) the project's brand kit.
             *
             * Changing it does NOT restyle graphics already on the timeline:
             * their colours were baked in when they were placed, which is the
             * deliberate choice made in `addTemplateClip`. New graphics take
             * the new kit.
             */
            setBrandKit: (kit) => {
                const next = kit === null ? null : normalizeBrand(kit);
                get()._saveHistory();
                set({ brandKit: next });
                return { success: true, brandKit: next };
            },

            /**
             * R114 - a kit from whatever the project knows: the user's own
             * fields first, then a palette read off the footage, then the
             * catalogue defaults. Does not SET anything.
             */
            suggestBrandKit: (palette = null) => brandFromProject({ brand: get().brandKit, palette }),

            applyStoryboard: (input = {}) => {
                const st = get();
                const aspectRatio = st.aspectRatio || '16:9';
                const words = Array.isArray(input.words) && input.words.length ? input.words : (st.captions || []);
                if (!Array.isArray(words) || words.length === 0) {
                    return { success: false, error: 'There is no transcript to plan from yet — transcribe the video first.' };
                }
                const duration = Number(input.duration) > 0 ? Number(input.duration) : Number(st.duration) || 0;
                if (!(duration > 0)) return { success: false, error: 'The project has no duration to plan over.' };

                let plan;
                try {
                    plan = planStoryboard({
                        words,
                        cuts: Array.isArray(input.cuts) ? input.cuts : (st.shotCuts || []),
                        duration,
                        opts: input.opts || {},
                    });
                } catch (err) {
                    console.error('[applyStoryboard] planning failed:', err);
                    return { success: false, error: `The storyboard could not be planned: ${err.message}` };
                }
                if (!plan.beats.length) {
                    return { success: false, error: plan.reasoning[0] || 'Nothing in this video reads as a moment worth a graphic.', reasoning: plan.reasoning };
                }

                let bridged;
                try {
                    // The project's own images: when the speaker names a
                    // thing and an asset is called that, the card shows the
                    // real picture instead of its placeholder.
                    bridged = placementsFor(plan.beats, {
                        kindPlan: KIND_PLAN,
                        assets: st.assets || [],
                        techniques: Array.isArray(input.techniques) ? input.techniques : [],
                    });
                } catch (err) {
                    console.error('[applyStoryboard] could not build the placements:', err);
                    return { success: false, error: `The beats could not be turned into graphics: ${err.message}` };
                }
                if (bridged.placements.length === 0) {
                    return { success: false, error: 'None of the moments carried words a graphic could show.', reasoning: plan.reasoning, skipped: bridged.skipped };
                }

                // R112 round C — inspect, then repair ONLY what is wrong.
                //
                // Every graphic here is individually valid; what nothing
                // checked is the plan as a whole — two cards on screen at
                // once, a card over the speaker's face, one that flashes past.
                // Those are properties of the storyboard, not of any one
                // graphic, which is why they survived SceneValidator.
                //
                // A placement with no finding against it comes back
                // unchanged. A repair pass that rewrote everything would be
                // the whole-video regeneration this is meant to replace.
                const qaOpts = {
                    frame: getPlayerDimensions(aspectRatio),
                    safeZone: safeZoneForAspect(aspectRatio),
                    subject: input.subject || null,
                    // The density check measures against the VIDEO; without
                    // this it cannot run at all (and must not guess a span).
                    duration,
                    maxPerMinute: Number(input.opts?.maxPerMinute) || undefined,
                };
                let qa = { placements: bridged.placements, repairs: [], unresolved: [] };
                let foundBefore = [];
                try {
                    foundBefore = inspectStoryboard(bridged.placements, qaOpts).findings;
                    if (foundBefore.length > 0) qa = repairStoryboard(bridged.placements, qaOpts);
                } catch (err) {
                    // A QA pass that throws must not cost the user their
                    // storyboard: the unrepaired placements are still valid.
                    console.error('[applyStoryboard] the quality pass failed, placing unrepaired:', err);
                }
                const finalPlacements = qa.placements;

                // A review pass is a real use of this: show the plan without
                // touching the timeline.
                if (input.dryRun) {
                    const baseForReview = (st.tracks || [])
                        .filter(t => t.type === 'video')
                        .flatMap(t => (t.clips || []).map(c => ({ ...c, _trackId: t.id })));
                    let reviewFraming = { applied: 0, refused: [] };
                    try { reviewFraming = framingPlan(plan.beats, baseForReview); } catch { /* reported as 0 */ }
                    return {
                        success: true, placed: 0, dryRun: true, beats: plan.beats, reasoning: plan.reasoning,
                        techniques: [...new Set(bridged.placements.map(p => p.technique).filter(Boolean))],
                        skipped: bridged.skipped, placements: finalPlacements,
                        framing: { applied: reviewFraming.applied, refused: reviewFraming.refused },
                        qa: { found: foundBefore.length, repaired: qa.repairs, unresolved: qa.unresolved, notes: describeQa(foundBefore) },
                    };
                }

                const offset = Math.max(0, Number(input.start) || 0);

                // R112 round C — the camera, planned before anything is
                // touched so a refusal costs no history entry. `punch` beats
                // push in on the speaker using the same `keyframes.scale`
                // field rhythm_zoom writes; a clip that already has one is
                // left alone rather than quietly overwritten.
                const baseClips = (st.tracks || [])
                    .filter(t => t.type === 'video')
                    .flatMap(t => (t.clips || []).map(c => ({ ...c, _trackId: t.id })));
                let framing = { work: [], applied: 0, refused: [] };
                try {
                    framing = framingPlan(plan.beats, baseClips);
                } catch (err) {
                    console.error('[applyStoryboard] the framing could not be planned:', err);
                }

                get()._saveHistory();

                for (const w of framing.work) {
                    try {
                        const clip = baseClips.find(c => c.id === w.clipId);
                        get().updateClip(w.trackId, w.clipId, {
                            keyframes: { ...(clip?.keyframes || {}), scale: w.keyframes },
                        }, { skipHistory: true });
                    } catch (err) {
                        console.error(`[applyStoryboard] could not reframe ${w.clipId}:`, err);
                    }
                }

                let placed = 0;
                const failed = [...bridged.skipped];
                for (const p of finalPlacements) {
                    try {
                        const at = offset + p.start;
                        const r = p.source === 'component'
                            ? get().addMotionComponent(p.id, p.preset, { ...p.params, start: at, duration: p.duration }, { skipHistory: true })
                            : get().addTemplateClip(p.id, p.params, { start: at, duration: p.duration, x: p.x, y: p.y, select: false, skipHistory: true });
                        if (r?.success) placed++;
                        else failed.push({ beatId: p.beatId, reason: r?.error || `"${p.graphic}" could not be placed` });
                    } catch (err) {
                        // One graphic that throws must not abandon the rest of
                        // the storyboard half-placed and unreported.
                        console.error(`[applyStoryboard] ${p.graphic} at ${p.start}s threw:`, err);
                        failed.push({ beatId: p.beatId, reason: `"${p.graphic}" threw: ${err.message}` });
                    }
                }

                if (placed === 0) {
                    // Nothing landed, so the snapshot taken above is the state
                    // we are already in; undoing it would surprise the user.
                    return { success: false, error: 'The storyboard was planned but nothing could be placed.', reasoning: plan.reasoning, skipped: failed };
                }
                return {
                    success: true, placed, beats: plan.beats, reasoning: plan.reasoning, skipped: failed,
                    techniques: [...new Set(finalPlacements.map(p => p.technique).filter(Boolean))],
                    framing: { applied: framing.applied, refused: framing.refused },
                    qa: { found: foundBefore.length, repaired: qa.repairs, unresolved: qa.unresolved },
                };
            },

            /**
             * R65 — Motion Graphics Components.
             *
             * The store-side half of `client/src/motion/ComponentLibrary.js`.
             * `buildComponent()` is pure — it never touches the store — and
             * returns PLACEMENT DESCRIPTORS; this turns each one into a real
             * `addClip` call on the appropriate track (finding-or-creating it,
             * same as `addOverlayClip`/`addTextOverlay` already do). This is
             * also the function `MediaExecutionEngine.executeStoreAction`'s
             * new `addMotionComponent` case calls — the AI-tool entry point:
             * `{ component: "CTAWidget", preset: "subscribe" }` arrives here
             * as `(componentId, presetId, params)`.
             *
             * ONE history entry for the whole component in the common case
             * (its track(s) already exist) — `_saveHistory()` once up front,
             * every `addClip` call below passes `skipHistory: true`, same
             * fan-out pattern `updateClip`'s `$ALL_CLIPS` and `applyColorGrade`
             * already use. `addTrack()` has no skip-history option and always
             * saves one of its own, so a component whose track(s) don't exist
             * yet costs 2 undo steps instead of 1 the first time — the exact
             * same accepted tradeoff `addOverlayClip`'s own comment documents,
             * not a new compromise introduced here.
             *
             * @param {string} componentId one of ComponentLibrary.COMPONENT_IDS
             * @param {string} presetId a preset key for that component
             * @param {object} [params] component-specific content (text/url/emoji/...)
             * @returns {{success:boolean, error?:string, clipCount?:number}}
             */
            addMotionComponent: (componentId, presetId, params = {}, opts = {}) => {
                let result;
                try {
                    // R95: the frame is what lets a designed component lay
                    // itself out for THIS project rather than for 16:9.
                    result = buildComponent(componentId, presetId, params, { aspectRatio: get().aspectRatio || '16:9' });
                } catch (err) {
                    return { success: false, error: `could not build component: ${err.message}` };
                }
                if (!result || !Array.isArray(result.placements) || result.placements.length === 0) {
                    return { success: false, error: result?.error || `component "${componentId}" produced nothing` };
                }

                // ── R94 — PHASE 1 + 6 ────────────────────────────────────────
                // The graphic becomes a SCENE before it becomes clips. Two
                // things follow from that. It is structured and editable: one
                // group holding text with a real box, shapes with their own
                // size, each node carrying its own motion. And it is CHECKED
                // before it reaches the timeline — text that does not fit is
                // shrunk, a shape too big for the frame is scaled down,
                // anything reaching into the area a phone covers with its own
                // buttons is moved back, animation timing is clamped inside
                // its layer. Flattening then yields the same clips the
                // timeline has always rendered, so preview, export, undo,
                // dragging and persistence are untouched.
                const start = Number.isFinite(Number(params.start)) ? Number(params.start) : get().currentTime;
                // R95: a composed component already IS a scene, with its roles,
                // measures and constraints intact. Only the hand-built ones
                // have to be lifted from their flat placements.
                const scene = result.scene || sceneFromPlacements(result.placements, {
                    componentId, presetId, aspectRatio: get().aspectRatio || '16:9', name: params.name || componentId,
                });
                return get()._placeScene(scene, {
                    start,
                    label: componentId,
                    skipHistory: !!opts.skipHistory,
                    asCompound: !!(opts.asCompound ?? params?.asCompound ?? params?.as_compound),
                });
            },

            /**
             * R66 — Clip grouping. Three group-aware operations built on the
             * pure `client/src/motion/ClipGrouping.js`, mirroring exactly how
             * `addMotionComponent` above wraps `ComponentLibrary`: the pure
             * module computes WHAT changes, this dispatches it.
             *
             * Every member moves/is-removed/is-duplicated as ONE undo step —
             * `_saveHistory()` once up front, every underlying call passes
             * `{ skipHistory: true }`, the same fan-out shape `updateClip`'s
             * `$ALL_CLIPS` case already uses.
             */
            moveClipGroup: (groupId, delta = {}) => {
                const updates = computeGroupMoveUpdates(get().tracks, groupId, delta);
                if (updates.length === 0) return { success: false, error: `no clips found for group "${groupId}"` };

                get()._saveHistory();
                for (const u of updates) {
                    get().updateClip(u.trackId, u.clipId, u.updates, { skipHistory: true });
                }
                return { success: true, moved: updates.length };
            },

            duplicateClipGroup: (groupId, opts = {}) => {
                const specs = computeGroupDuplicateSpecs(get().tracks, groupId, opts);
                if (specs.length === 0) return { success: false, error: `no clips found for group "${groupId}"` };

                get()._saveHistory();
                let newGroupId = null;
                for (const { trackId, clip } of specs) {
                    newGroupId = clip.groupId;
                    get().addClip(trackId, clip, { skipHistory: true });
                }
                return { success: true, duplicated: specs.length, groupId: newGroupId };
            },

            /**
             * Deletes every clip in a group as one action. Deliberately does
             * NOT call the store's own `removeClip` — that method has a
             * "delete every currently multi-selected clip, not just the one
             * passed" fan-out of its own (see its own body), and looping it
             * per group member could accidentally sweep in whatever else the
             * user has selected at the time. Dispatches the same primitive
             * `removeClip` uses internally instead, and replicates its
             * "clean up now-empty tracks" step so a group delete behaves
             * exactly like an ordinary delete, just for N clips at once.
             */
            removeClipGroup: (groupId) => {
                const members = clipsInGroup(get().tracks, groupId);
                if (members.length === 0) return { success: false, error: `no clips found for group "${groupId}"` };

                get()._saveHistory();
                members.forEach(({ clip }) => {
                    timelineManager.dispatch(TimelineActions.removePlacement(clip.id));
                });

                const currentPlacements = Object.values(timelineManager.getState().entities.placements);
                const currentLayers = Object.values(timelineManager.getState().entities.layers);
                currentLayers.forEach(layer => {
                    if (layer.id === 'track-default-video' || layer.id === 'track-default-audio') return;
                    if (layer.type === 'video' || layer.type === 'audio') return;
                    const hasClips = currentPlacements.some(p => p.layerId === layer.id);
                    if (!hasClips) {
                        timelineManager.dispatch(TimelineActions.removeLayer(layer.id));
                    }
                });

                set({
                    tracks: timelineManager.toLegacyTracks(),
                    activeClipId: null,
                    selectedClipIds: [],
                });
                return { success: true, removed: members.length };
            },

            /**
             * R67 — Object Intelligence Integration. Four actions built on the
             * pure `client/src/motion/ObjectLayers.js`, mirroring how
             * `addMotionComponent`/`moveClipGroup` above wrap their own pure
             * modules: ObjectLayers computes WHAT the crop/segments should be,
             * these dispatch it. The actual SAM2 API call + job polling lives
             * in `MediaExecutionEngine.js`'s `separate_speaker` case (it
             * already owns `resolveAssetServerPath`/`authFetch`/`pollJobResult`
             * for exactly this shape of work — see its `detect_scene` case)
             * and calls `applyLayerSeparation` once the mask/bboxTrack come back.
             */

            /** Store the SAM2 result on a clip. One history step. */
            applyLayerSeparation: (trackId, clipId, result = {}) => {
                // R92: the SAM2 job returned `maskSignedUrl` while this read
                // `maskAssetUrl`, so applying always failed. Both spellings are
                // accepted now, plus the stored path (links expire, paths do
                // not) and the source range the R92 browser matte covers.
                const maskAssetUrl = result.maskAssetUrl || result.maskSignedUrl || null;
                const maskAssetPath = result.maskAssetPath || null;
                if (!maskAssetUrl && !maskAssetPath) {
                    return { success: false, error: 'applyLayerSeparation: a mask (maskAssetUrl or maskAssetPath) is required' };
                }
                const prev = get().tracks.find(t => t.id === trackId)?.clips?.find(c => c.id === clipId)?.layerMask;
                get().updateClip(trackId, clipId, {
                    layerMask: {
                        maskAssetUrl,
                        maskAssetPath,
                        bboxTrack: Array.isArray(result.bboxTrack) ? result.bboxTrack : [],
                        sourceWidth: result.sourceWidth ?? null,
                        sourceHeight: result.sourceHeight ?? null,
                        sourceStart: Number.isFinite(Number(result.sourceStart)) ? Number(result.sourceStart) : 0,
                        sourceDuration: Number.isFinite(Number(result.sourceDuration)) ? Number(result.sourceDuration) : null,
                        fps: Number(result.fps) || null,
                        settings: normalizeMatte(result.settings || prev?.settings),
                        status: 'ready',
                    },
                }, result.skipHistory ? { skipHistory: true } : undefined);
                return { success: true };
            },

            /** R92: change how the background behind the person looks. One history step. */
            setMatteSettings: (trackId, clipId, patch = {}) => {
                const clip = get().tracks.find(t => t.id === trackId)?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found on track "${trackId}"` };
                if (!clip.layerMask) return { success: false, error: 'Remove the background first, then adjust it.' };
                const settings = normalizeMatte({ ...(clip.layerMask.settings || {}), ...patch });
                get().updateClip(trackId, clipId, { layerMask: { ...clip.layerMask, settings } });
                return { success: true, settings };
            },

            /**
             * "Zoom speaker" / "animate speaker": ONE static crop for the whole
             * clip, reusing the existing virtualCam pipeline unchanged (see
             * ObjectLayers.js's header for why this needs no new render code
             * in either preview or export). `clip.offset` is the source-in
             * point SAM2's bboxTrack timestamps are relative to.
             */
            zoomToSpeaker: (trackId, clipId) => {
                const track = get().tracks.find(t => t.id === trackId);
                const clip = track?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found on track "${trackId}"` };
                if (!clip.layerMask?.bboxTrack?.length) {
                    return { success: false, error: 'No SAM2 separation on this clip yet — run "separate speaker" first.' };
                }

                const crop = deriveSpeakerCrop(clip.layerMask.bboxTrack, {
                    sourceStart: Number(clip.offset) || 0,
                    duration: Number(clip.duration) || Infinity,
                });
                if (!crop) return { success: false, error: 'Could not derive a crop — no mask samples cover this clip\'s trimmed range.' };

                get().updateClip(trackId, clipId, { virtualCam: crop, layerTarget: 'speaker' });
                return { success: true, crop };
            },

            /**
             * Track speaker smoothly by default: retain the original clip and
             * animate its camera crop from the analyzed subject bounds. Use
             * mode:'segments' when editorial recenter cuts are preferred.
             */
            trackSpeaker: (trackId, clipId, opts = {}) => {
                const track = get().tracks.find(t => t.id === trackId);
                const clip = track?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found on track "${trackId}"` };
                if (!clip.layerMask?.bboxTrack?.length) {
                    return { success: false, error: 'No SAM2 separation on this clip yet — run "separate speaker" first.' };
                }

                if (opts.mode !== 'segments') {
                    const sourceOffset = Number(clip.offset) || 0;
                    const duration = Number(clip.duration) || 0;
                    const crop = deriveSpeakerCrop(clip.layerMask.bboxTrack, {
                        sourceStart: sourceOffset,
                        duration: duration * (Number(clip.speed) > 0 ? Number(clip.speed) : 1),
                        padding: opts.padding,
                    });
                    if (!crop) return { success: false, error: 'Could not derive tracking — no mask samples cover this clip\'s trimmed range.' };
                    const framedClip = { ...clip, virtualCam: { ...crop, tracking: 'active-speaker' } };
                    const trackedClip = applyActiveSpeakerTracking(framedClip, clip.layerMask.bboxTrack, opts);
                    if (!trackedClip?.keyframes?.panX?.length) {
                        return { success: false, error: 'Could not derive speaker motion from the available mask samples.' };
                    }
                    get().updateClip(trackId, clipId, {
                        virtualCam: trackedClip.virtualCam,
                        keyframes: trackedClip.keyframes,
                        layerTarget: 'speaker',
                    });
                    return { success: true, mode: 'smooth', keyframes: trackedClip.keyframes.panX.length };
                }

                const sourceOffset = Number(clip.offset) || 0;
                const timelineStart = Number(clip.start) || 0;
                const duration = Number(clip.duration) || 0;
                const segments = deriveTrackingSegments(clip.layerMask.bboxTrack, {
                    sourceStart: sourceOffset,
                    duration,
                    ...opts,
                });
                if (segments.length === 0) {
                    return { success: false, error: 'Could not derive tracking segments — no mask samples cover this clip\'s trimmed range.' };
                }
                if (segments.length === 1) {
                    // Nothing to split — the subject never drifted past threshold.
                    // Falls back to the single-crop path so the caller still gets a result.
                    return get().zoomToSpeaker(trackId, clipId);
                }

                get()._saveHistory();
                get().removeClip(trackId, clipId, { skipHistory: true });

                let pieceCursor = timelineStart;
                let created = 0;
                for (const seg of segments) {
                    const pieceDuration = seg.end - seg.start;
                    if (!(pieceDuration > 0)) continue;
                    get().addClip(trackId, {
                        ...clip,
                        id: `${clipId}-track-${Math.round(seg.start * 1000)}`,
                        start: pieceCursor,
                        duration: pieceDuration,
                        offset: seg.start,
                        virtualCam: seg.crop,
                        layerTarget: 'speaker',
                        groupId: null, // a tracking split is not a Motion Graphics component group
                    }, { skipHistory: true });
                    pieceCursor += pieceDuration;
                    created++;
                }

                return { success: true, segments: created };
            },

            /**
             * R89 (to-do A5) — drop an animated template (flip counter, price
             * pop, logo card, code window) on the overlay track at the playhead.
             * It is an ordinary overlay clip (`type: 'template'`), so moving,
             * scaling, rotating and motion presets work exactly as for stickers;
             * `template = {kind, params}` is what both renderers draw
             * (motion/TemplateGraphics.js). `metadata.resolution` carries the
             * template's natural shape so the export box has the right aspect.
             */
            addTemplateClip: (kind, params = {}, opts = {}) => {
                if (!TEMPLATE_KINDS.includes(kind)) return { success: false, error: `unknown template "${kind}"` };
                // R114 - the brand is BAKED IN here, not applied at draw time.
                //
                // Two reasons, both load-bearing. It reaches the preview and
                // the export with no change to either, because the params
                // travel with the clip — passing a live brand into two
                // renderers is two places to forget it and a silent parity
                // break. And a graphic keeps the look it had when it was
                // placed: changing the brand later must not repaint work the
                // user already approved without being asked.
                const kit = opts.brand === null ? null : (opts.brand || get().brandKit);
                const p = templateParams(kind, kit ? applyBrand(kind, params, kit, TEMPLATE_DEFAULTS[kind]) : params);
                const size = templateSize(kind, p);
                const ratioParts = String(get().aspectRatio || '16:9').match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
                const frameAspect = ratioParts ? Number(ratioParts[1]) / Number(ratioParts[2]) : 16 / 9;
                const targetWidthFraction = TEMPLATE_WIDTH_FRACTION[kind] || 0.5;
                // Keep the entire graphic inside the current frame. The old
                // width-only scale pushed tall cards outside 9:16 even when
                // their center was nominally at the edge.
                const widthFraction = Math.min(targetWidthFraction, 0.84 * frameAspect * (size.w / Math.max(1, size.h)));
                const halfWidthPercent = widthFraction * 50;
                const halfHeightPercent = widthFraction * (size.h / Math.max(1, size.w)) / frameAspect * 50;
                let track = get().tracks.find(t => t.type === 'overlay');
                const trackId = track ? track.id : get().addTrack('overlay', opts.skipHistory ? { skipHistory: true } : undefined);
                const start = Number.isFinite(Number(opts.start)) ? Number(opts.start) : get().currentTime;
                const duration = Number(opts.duration) > 0 ? Number(opts.duration) : (kind === 'code-window' ? 5 : 3);
                const defaultY = { 'counter': 20, 'price-pop': 42, 'logo-card': 78, 'code-window': 50, 'glass-notification': 32, 'framed-headline': 34, 'phrase-chips': 68, 'editorial-title': 32, 'halftone-title': 28, 'kinetic-word-cards': 42 }[kind];
                const id = `tpl-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const requestedX = Number.isFinite(Number(opts.x)) ? Number(opts.x) : 50;
                const requestedY = Number.isFinite(Number(opts.y)) ? Number(opts.y) : defaultY ?? 50;
                const safeX = Math.max(halfWidthPercent + 2, Math.min(98 - halfWidthPercent, requestedX));
                const safeY = Math.max(halfHeightPercent + 2, Math.min(98 - halfHeightPercent, requestedY));
                get().addClip(trackId, {
                    id,
                    type: 'template',
                    // Every kind needs a name, not just the four that had one:
                    // a clip reading "undefined" on the timeline is how a
                    // template nobody named looks to the person editing it.
                    name: templateClipName(kind, p),
                    template: { kind, params: p },
                    metadata: { resolution: { w: size.w, h: size.h } },
                    start,
                    duration,
                    x: safeX,
                    y: safeY,
                    // GraphicOverlay/Compositor draw an overlay at 25% of the
                    // frame width × scale; this lands each template at its own width.
                    scale: widthFraction / 0.25,
                    rotation: 0,
                    opacity: 1,
                }, opts.skipHistory ? { skipHistory: true } : undefined);
                const placed = get().tracks.find(t => t.id === trackId)?.clips?.find(c => c.clipId === id || c.id === id) || null;
                if (placed && opts.select !== false) get().setActiveClip?.(placed.id);
                return { success: true, trackId, clipId: placed?.id || id };
            },

            /** Change a template's parameters (keeps its kind; refreshes its natural shape). */
            updateTemplateParams: (trackId, clipId, patch = {}) => {
                const clip = get().tracks.find(t => t.id === trackId)?.clips?.find(c => c.id === clipId);
                if (!clip?.template) return { success: false, error: 'not a template clip' };
                const kind = clip.template.kind;
                const params = templateParams(kind, { ...clip.template.params, ...patch });
                const size = templateSize(kind, params);
                get().updateClip(trackId, clipId, {
                    template: { kind, params },
                    metadata: { ...(clip.metadata || {}), resolution: { w: size.w, h: size.h } },
                });
                return { success: true };
            },

            /**
             * R88 (to-do A1) — layout presets for a visual on the overlay track:
             * 'split' (speaker top, this clip bottom), 'fullscreen' (cutaway)
             * or 'pip' (small, in a corner). Geometry and the subject-aware speaker
             * crop come from the pure motion/LayoutPresets.js.
             *
             * Split reframes the speaker ONLY under the overlay: each base clip
             * overlapping it is cut into before / during / after pieces (new
             * clip entities, like trackSpeaker — a split placement shares its
             * entity, so per-piece virtualCam needs real pieces), and the
             * "during" piece gets the split crop. The during/after pieces drop
             * their own zoom keyframes and camera presets: those are timed from
             * the original clip start and would replay at the wrong moment.
             * One undo step for the whole operation.
             *
             * @returns {{success:boolean, error?:string, subjectAware?:boolean, reframed?:number}}
             */
            /**
             * R91 — fill a narrower frame (9:16 reel from a 16:9 talk) with a
             * crop centred on the speaker instead of bars. Each base video clip
             * without its own crop gets a full-height crop (motion/LayoutPresets.js
             * fillFrameCrop), centred on the tracked person's horizontal
             * midpoint when subject samples are available. Clips whose source
             * shape is unknown, or that already carry
             * a crop (multicam angle, split layout), are left as they are.
             * One undo step.
             * @returns {{reframed:number, subjectAware:number, skipped:number}}
             */
            reframeToFrame: () => {
                // R100: the per-clip crop maths is shared with the shorts/
                // repurposing pipeline's buildShortTimeline() (agent/
                // shortTimeline.js) via computeReframePlan() -- ONE
                // implementation instead of two that drift apart. This
                // function is just computeReframePlan() + the store's own
                // apply step (history + updateClip).
                const state = get();
                const dims = getPlayerDimensions(state.aspectRatio);
                const frameAspect = dims.width / dims.height;
                const { work, subjectAwareCount, skippedCount } = computeReframePlan(state.tracks, {
                    frameAspect, assets: state.assets, aspectRatio: state.aspectRatio,
                });
                const result = { reframed: 0, subjectAware: subjectAwareCount, skipped: skippedCount };
                if (work.length === 0) return result;
                get()._saveHistory();
                for (const w of work) {
                    get().updateClip(w.trackId, w.clipId, { virtualCam: w.crop }, { skipHistory: true });
                    if (w.crop) result.reframed++;
                }
                return result;
            },

            applyLayout: (trackId, clipId, preset, opts = {}) => {
                if (!LAYOUT_PRESETS.includes(preset)) return { success: false, error: `unknown layout "${preset}"` };
                const state = get();
                const track = state.tracks.find(t => t.id === trackId);
                const clip = track?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found` };
                if (track.type !== 'overlay') return { success: false, error: 'Layouts apply to a clip on the overlay track (b-roll, screen recording, image).' };

                const dims = getPlayerDimensions(state.aspectRatio);
                const frameAspect = dims.width / dims.height;
                const assetOf = (c) => (state.assets || []).find(a => a.id === c?.assetId) || null;
                const resOf = (c) => {
                    const r = c?.metadata?.resolution || assetOf(c)?.resolution || null;
                    if (r && r.w > 0 && r.h > 0) return r.w / r.h;
                    const lm = c?.layerMask;
                    if (lm && lm.sourceWidth > 0 && lm.sourceHeight > 0) return lm.sourceWidth / lm.sourceHeight;
                    return null;
                };

                get()._saveHistory();
                // Undo any split reframe this overlay made before (switching preset).
                get()._restoreLayoutBase(clip.id);

                const frame = frameForPreset(preset, { frameAspect, sourceAspect: resOf(clip), corner: opts.corner || 'tr' });
                get().updateClip(trackId, clipId, { frame }, { skipHistory: true });

                if (preset !== 'split') return { success: true, preset };

                // ── Reframe the speaker under the overlay ──────────────────
                const s0 = Number(clip.start) || 0;
                const s1 = s0 + (Number(clip.duration) || 0);
                const fresh = get();
                const baseTrack = fresh.tracks.find(t => t.type === 'video' && (t.clips || []).length > 0);
                if (!baseTrack) return { success: true, preset, reframed: 0, subjectAware: false };

                let reframed = 0;
                let subjectAware = false;
                const overlapping = baseTrack.clips.filter(b => b.start < s1 - 0.01 && b.start + b.duration > s0 + 0.01);
                for (const b of overlapping) {
                    const bStart = Number(b.start) || 0;
                    const bEnd = bStart + (Number(b.duration) || 0);
                    const speed = Number(b.speed) > 0 ? Number(b.speed) : 1;
                    const offset = Number(b.offset) || 0;
                    const pieces = [];
                    const dStart = Math.max(bStart, s0);
                    const dEnd = Math.min(bEnd, s1);
                    if (dStart - bStart > 0.05) pieces.push({ kind: 'before', start: bStart, end: dStart });
                    pieces.push({ kind: 'during', start: dStart, end: dEnd });
                    if (bEnd - dEnd > 0.05) pieces.push({ kind: 'after', start: dEnd, end: bEnd });

                    const { crop, subjectAware: trackedSubject } = splitSpeakerCrop({
                        bboxTrack: b.layerMask?.bboxTrack || null,
                        sourceStart: offset + (dStart - bStart) * speed,
                        duration: (dEnd - dStart) * speed,
                        sourceAspect: resOf(b) || frameAspect,
                        frameAspect,
                    });
                    subjectAware = subjectAware || trackedSubject;
                    const layoutBase = { preset: 'split', overlayClipId: clip.id, previousVirtualCam: b.virtualCam ?? null };

                    if (pieces.length === 1) {
                        // The base clip lies entirely under the overlay: no cut needed.
                        get().updateClip(baseTrack.id, b.id, { virtualCam: crop, layoutBase }, { skipHistory: true });
                        reframed++;
                        continue;
                    }
                    get().removeClip(baseTrack.id, b.id, { skipHistory: true });
                    for (const pc of pieces) {
                        const isFirst = pc.start === bStart;
                        const piece = {
                            ...b,
                            id: isFirst ? b.id : `${b.id}-lay-${Math.round(pc.start * 1000)}`,
                            start: pc.start,
                            duration: pc.end - pc.start,
                            offset: offset + (pc.start - bStart) * speed,
                        };
                        if (!isFirst) { piece.keyframes = null; piece.animations = undefined; }
                        if (pc.kind === 'during') {
                            piece.virtualCam = crop;
                            piece.layoutBase = layoutBase;
                            piece.keyframes = null;
                            piece.animations = undefined;
                        }
                        get().addClip(baseTrack.id, piece, { skipHistory: true });
                    }
                    reframed++;
                }
                return { success: true, preset, reframed, subjectAware };
            },

            /** Remove an overlay's layout: back to a free sticker, speaker framing restored. */
            clearLayout: (trackId, clipId) => {
                const track = get().tracks.find(t => t.id === trackId);
                const clip = track?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found` };
                if (!clip.frame) return { success: false, error: 'This clip has no layout.' };
                get()._saveHistory();
                get()._restoreLayoutBase(clip.id);
                get().updateClip(trackId, clipId, { frame: null }, { skipHistory: true });
                return { success: true };
            },

            /** Internal: put back the speaker framing a split layout replaced. No history. */
            _restoreLayoutBase: (overlayClipId) => {
                for (const t of (get().tracks || [])) {
                    if (t.type !== 'video') continue;
                    for (const c of (t.clips || [])) {
                        if (c.layoutBase?.overlayClipId !== overlayClipId) continue;
                        get().updateClip(t.id, c.id, {
                            virtualCam: c.layoutBase.previousVirtualCam ?? null,
                            layoutBase: null,
                        }, { skipHistory: true });
                    }
                }
            },

            /**
             * "Blur background": no crop math — this only flags WHICH side of
             * the mask an effect should apply to. The actual blur compositing
             * is a genuinely new render primitive (see
             * client/src/components/Player/ObjectLayerOverlay.jsx for preview,
             * jobs/exportProcessor.js's buildBackgroundBlurFilter for export) —
             * this action just makes `clip.layerTarget` the thing both of
             * those read.
             */
            setLayerTarget: (trackId, clipId, target, opts = {}) => {
                if (target !== null && target !== 'speaker' && target !== 'background') {
                    return { success: false, error: `invalid layerTarget "${target}"` };
                }
                const track = get().tracks.find(t => t.id === trackId);
                const clip = track?.clips?.find(c => c.id === clipId);
                if (!clip) return { success: false, error: `clip "${clipId}" not found on track "${trackId}"` };
                if (target && !(clip.layerMask?.maskAssetPath || clip.layerMask?.maskAssetUrl || clip.layerMask?.bboxTrack?.length)) {
                    return { success: false, error: 'This clip has no background mask yet. Say "remove the background" first.' };
                }
                get().updateClip(trackId, clipId, { layerTarget: target }, opts?.skipHistory ? { skipHistory: true } : undefined);
                return { success: true };
            },

            removeTrack: (trackId) => {
                get()._saveHistory();
                timelineManager.dispatch(TimelineActions.removeLayer(trackId));
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            // Mixer
            updateTrackVolume: (trackId, volume) => {
                timelineManager.dispatch(
                    TimelineActions.updateLayer(trackId, { volume })
                );
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            toggleTrackMute: (trackId) => {
                const layer = timelineManager.getEntity(ENTITY_TYPES.LAYER, trackId);
                if (layer) {
                    timelineManager.dispatch(
                        TimelineActions.muteLayer(trackId, !layer.muted)
                    );
                    set({ tracks: timelineManager.toLegacyTracks() });
                }
            },

            toggleTrackSolo: (trackId) => {
                const layer = timelineManager.getEntity(ENTITY_TYPES.LAYER, trackId);
                if (layer) {
                    timelineManager.dispatch(
                        TimelineActions.soloLayer(trackId, !layer.solo)
                    );
                    set({ tracks: timelineManager.toLegacyTracks() });
                }
            },

            // ==============================================================
            // TRANSITIONS / FILTERS / TEXT / COLOR
            // ==============================================================

            addTransition: (clipId, type, duration) => {
                get()._saveHistory();
                const placement = timelineManager.getState().entities.placements[clipId];
                if (!placement) return;
                timelineManager.dispatch(
                    TimelineActions.updateClip(placement.clipId, {
                        transition: { type, duration }
                    })
                );
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            addFilter: (clipId, filterType, intensity) => {
                get()._saveHistory();
                const placement = timelineManager.getState().entities.placements[clipId];
                if (!placement) return;
                timelineManager.dispatch(
                    TimelineActions.updateClip(placement.clipId, {
                        filter: filterType,
                        filterIntensity: intensity
                    })
                );
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            /**
             * Stamp a keyframe on a clip's transform property at `time` (local clip time).
             * property: 'x' | 'y' | 'scale' | 'scaleX' | 'scaleY' | 'rotation' | 'opacity'
             */
            addTransformKeyframe: (clipId, property, time, value, easing = 'linear') => {
                get()._saveHistory();
                const { tracks } = get();
                const track = tracks.find(t => t.clips.find(c => c.id === clipId));
                if (!track) return;
                const clip = track.clips.find(c => c.id === clipId);
                if (!clip) return;

                const existingKf = clip.keyframes || {};
                const propKf = [...(existingKf[property] || [])].filter(k => k.time !== time);
                propKf.push({ time, value, easing });
                propKf.sort((a, b) => a.time - b.time);

                const placementEntry = timelineManager.getState().entities.placements[clipId];
                if (placementEntry) {
                    timelineManager.dispatch(
                        TimelineActions.updateClip(placementEntry.clipId, {
                            keyframes: { ...existingKf, [property]: propKf }
                        })
                    );
                } else {
                    // Fallback: update via legacy updateClip which patches placement metadata
                    useTimelineStore.getState().updateClip(track.id, clipId, {
                        keyframes: { ...existingKf, [property]: propKf }
                    });
                }
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            /**
             * Remove a keyframe at `time` for the given property.
             */
            removeTransformKeyframe: (clipId, property, time) => {
                get()._saveHistory();
                const { tracks } = get();
                const track = tracks.find(t => t.clips.find(c => c.id === clipId));
                if (!track) return;
                const clip = track.clips.find(c => c.id === clipId);
                if (!clip) return;

                const existingKf = clip.keyframes || {};
                const propKf = (existingKf[property] || []).filter(k => k.time !== time);
                const placementEntry = timelineManager.getState().entities.placements[clipId];
                if (placementEntry) {
                    timelineManager.dispatch(
                        TimelineActions.updateClip(placementEntry.clipId, {
                            keyframes: { ...existingKf, [property]: propKf }
                        })
                    );
                } else {
                    useTimelineStore.getState().updateClip(track.id, clipId, {
                        keyframes: { ...existingKf, [property]: propKf }
                    });
                }
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            applyColorGrade: (clipId, adjustments) => {
                get()._saveHistory();
                const placement = timelineManager.getState().entities.placements[clipId];
                if (!placement) return;
                const clip = timelineManager.getState().entities.clips[placement.clipId];
                timelineManager.dispatch(
                    TimelineActions.updateClip(placement.clipId, {
                        grading: { ...(clip?.grading || {}), ...adjustments }
                    })
                );
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            addTextOverlay: (text, position, duration, style, clipId = null, start = null, color = null) => {
                let tracks = timelineManager.toLegacyTracks();
                let textTrack = tracks.find(t => t.type === 'text');
                if (!textTrack) {
                    get().addTextTrack();
                    textTrack = timelineManager.toLegacyTracks().find(t => t.type === 'text');
                }
                if (textTrack) {
                    get().addClip(textTrack.id, {
                        id: clipId || `text-${Date.now()}`,
                        start: Number.isFinite(Number(start)) && Number(start) >= 0 ? Number(start) : get().currentTime,
                        duration: duration || 5,
                        name: text,
                        content: text,
                        position,
                        ...(style && typeof style === 'object' && !Array.isArray(style) ? style : {}),
                        ...(typeof color === 'string' && color.trim() ? { color: color.trim() } : {}),
                        style,
                        type: 'text'
                    });
                }
            },

            addCaptionClips: (captions, { skipHistory = false, replaceRange = null } = {}) => {
                if (!captions || captions.length === 0) return;

                // Save history once (before any mutations). Callers that are
                // themselves one step of a larger undo (e.g. polish_short
                // transcribing a never-captioned video before building its
                // other layers) pass skipHistory so this doesn't open a
                // second undo step on top of the caller's own.
                if (!skipHistory) get()._saveHistory();

                // Ensure a text track exists — dispatch directly to timelineManager
                // so we don't trigger addTextTrack()'s own _saveHistory() call.
                let textTrack = timelineManager.toLegacyTracks().find(t => t.type === 'text');
                if (!textTrack) {
                    const layers = timelineManager.getEntitiesArray(ENTITY_TYPES.LAYER);
                    const count = layers.filter(l => l.type === 'text').length;
                    const id = `track-text-${Date.now()}`;
                    timelineManager.dispatch(TimelineActions.addLayer({
                        id,
                        name: `Captions ${count + 1}`,
                        type: 'text',
                        order: 0,
                    }), { skipHistory: true });
                    textTrack = timelineManager.toLegacyTracks().find(t => t.type === 'text');
                }
                if (!textTrack) {
                    console.error('[addCaptionClips] Could not find or create text track');
                    return;
                }

                const trackId = textTrack.id;
                let maxEnd = get().duration;

                // Regenerating captions (re-running "Generate captions", the
                // short-circuit re-derive path, or any retry) used to be purely
                // ADDITIVE: nothing here ever removed the PREVIOUS auto-generated
                // batch, so every re-run stacked a second full set of caption
                // clips on top of the first, overlapping in time — the exact
                // "captions come out double" symptom. Manually-added text
                // overlays (`addTextOverlay`, id prefix `text-`) and any other
                // text-track content are untouched; only clips this function
                // itself created (id prefix `caption-`) are cleared before the
                // new batch goes in, so regeneration REPLACES its own prior
                // output instead of piling onto it.
                //
                // The style-inheritance snapshot below is taken from the OLD
                // batch BEFORE it's removed — this is also what fixes the
                // accompanying "wrong font" symptom: previously each duplicate
                // run re-read `textTrack.clips[0]` from a stale pre-transaction
                // snapshot, which after several regenerations could resolve to
                // whichever old clip happened to sit first rather than the
                // clip carrying the user's actual current font choice. Captured
                // once, up front, it unambiguously reflects the batch that was
                // on the timeline the moment this call started.
                // A legacy clip's `id` is its PLACEMENT id ("placement-…"); the
                // "caption-" prefix is on the clip entity (`clipId`). Matching
                // `id` found nothing, so regenerating never removed the old
                // batch and captions stacked up.
                const rangeStart = Number(replaceRange?.[0]);
                const rangeEnd = Number(replaceRange?.[1]);
                const hasRange = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart;
                const allPriorCaptionClips = (textTrack.clips || []).filter(c => String(c.clipId || c.id).startsWith('caption-'));
                const priorCaptionClips = hasRange
                    ? allPriorCaptionClips.filter(c => (Number(c.start) || 0) < rangeEnd && (Number(c.start) || 0) + (Number(c.duration) || 0) > rangeStart)
                    : allPriorCaptionClips;
                const existingTextClip = priorCaptionClips[0] || allPriorCaptionClips[0] || textTrack?.clips?.[0];

                // A scoped regeneration replaces only the selected interval.
                // Preserve the words of any old caption that straddles one of
                // its boundaries by regrouping the words outside that interval.
                const captionBatch = [...captions];
                if (hasRange) {
                    const regroup = (input) => {
                        const result = [];
                        let group = [];
                        const flush = () => {
                            if (!group.length) return;
                            result.push({
                                text: group.map(w => w.word ?? w.text ?? '').join(' ').trim(),
                                start: Number(group[0].start), end: Number(group[group.length - 1].end),
                                words: group,
                            });
                            group = [];
                        };
                        for (const word of input) {
                            if (group.length >= 6 || (group.length && Number(word.start) - Number(group[group.length - 1].end) >= 0.4)) flush();
                            group.push(word);
                        }
                        flush();
                        return result.filter(x => x.text && x.end > x.start);
                    };
                    for (const old of priorCaptionClips) {
                        const outside = (Array.isArray(old.words) ? old.words : []).filter(w => {
                            const start = Number(w?.start), end = Number(w?.end);
                            return Number.isFinite(start) && Number.isFinite(end) && (end <= rangeStart || start >= rangeEnd);
                        }).sort((a, b) => Number(a.start) - Number(b.start));
                        captionBatch.push(...regroup(outside));
                    }
                    captionBatch.sort((a, b) => Number(a.start) - Number(b.start));
                }

                // ── ONE transaction → ONE timeline event → ONE React render ──
                timelineManager.beginTransaction();
                try {
                    for (const old of priorCaptionClips) {
                        timelineManager.dispatch(TimelineActions.removePlacement(old.id));
                    }

                    captionBatch.forEach((cap, i) => {
                        const clipId = `caption-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`;
                        // Clamp end to the next caption's start so ASR timing jitter never
                        // causes two clips to be active at the same time (overlap bug).
                        const nextStart = captionBatch[i + 1]?.start;
                        const clampedEnd = nextStart != null
                            ? Math.min(cap.end || 0, nextStart)
                            : (cap.end || 0);
                        const duration = Math.max(0.3, clampedEnd - (cap.start || 0));
                        const currentStyle = existingTextClip || {};
                        const isAutoDirected = Boolean(currentStyle.captionStyle?.contextFamily);
                        const hasCustomStyle = Boolean(currentStyle.captionStyle?.packId)
                            || (!isAutoDirected && Boolean(currentStyle.fontFamily && currentStyle.fontFamily !== 'Anton'))
                            || (!isAutoDirected && Boolean(currentStyle.color && currentStyle.color !== '#FACC15'))
                            || (!isAutoDirected && Number(currentStyle.fontSize) > 0 && Number(currentStyle.fontSize) !== 48)
                            || (!isAutoDirected && Number(currentStyle.fontWeight) > 0 && Number(currentStyle.fontWeight) !== 900)
                            || (!isAutoDirected && (Number.isFinite(Number(currentStyle.x)) || Number.isFinite(Number(currentStyle.y))));
                        const shotClips = (get().tracks || []).filter(t => t.type === 'video').flatMap(t => t.clips || [])
                            .filter(c => Number(cap.start) >= (Number(c.start) || 0)
                                && Number(cap.start) < (Number(c.start) || 0) + (Number(c.duration) || 0));
                        const projectAssets = get().assets || [];
                        const visualTone = shotClips.map(c => projectAssets.find(a => a.id === c.assetId))
                            .map(a => a?.emotionalTone || a?.emotional_tone || a?.analysis?.emotionalTone)
                            .find(Boolean) || null;
                        const art = hasCustomStyle ? null : resolveCaptionArtDirection(cap, {
                            editingStyle: get().editingStyle,
                            aspectRatio: get().aspectRatio,
                            index: i,
                            seed: get().projectId,
                            subject: subjectFromClips(shotClips),
                            visualTone,
                            duration,
                        });

                        // Add the clip entity (metadata / visual properties)
                        // Preserve any existing global style from the text track (so style
                        // card picks survive re-captioning), otherwise use Vibed defaults.
                        timelineManager.dispatch(TimelineActions.addClip({
                            id: clipId,
                            name: cap.text,
                            content: cap.text,
                            type: 'text',
                            position: art?.position || existingTextClip?.position || 'bottom',
                            ...((art || (hasCustomStyle && Number.isFinite(Number(existingTextClip?.x)))) ? { x: art?.x ?? existingTextClip.x } : {}),
                            ...((art || (hasCustomStyle && Number.isFinite(Number(existingTextClip?.y)))) ? { y: art?.y ?? existingTextClip.y } : {}),
                            style: 'subtitle',
                            // Vibed caption defaults — inherit existing style if already set
                            fontFamily:    art?.fontFamily || existingTextClip?.fontFamily  || 'Anton',
                            fontWeight:    art?.fontWeight || existingTextClip?.fontWeight  || 900,
                            fontSize:      art?.fontSize || existingTextClip?.fontSize    || 48,
                            fontStyle:     existingTextClip?.fontStyle   || 'normal',
                            color:         art?.color || existingTextClip?.color       || '#FACC15',
                            textShadow:    art?.textShadow || (existingTextClip?.textShadow  !== undefined
                                               ? existingTextClip.textShadow
                                               : '2px 2px 0 #000, -2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 0 3px 6px rgba(0,0,0,0.6)'),
                            stroke:        art?.stroke || (existingTextClip?.stroke      !== undefined
                                               ? existingTextClip.stroke
                                               : { width: 2, color: '#000000' }),
                            textAlign:     art?.textAlign || existingTextClip?.textAlign   || 'center',
                            animation:     existingTextClip?.animation   || 'none',
                            // Motion Graphics engine (R58). `cap.words` now arrives
                            // populated from groupWordsIntoCaptions → the caption
                            // model's groupWordsIntoSegments; before R58 the word
                            // array was discarded during grouping and captions were
                            // line-level only. Carried onto the clip so per-word
                            // highlighting can resolve without re-reading the
                            // transcript (which may have been dropped from storage
                            // under size pressure — see DROP_ORDER).
                            // Times are ABSOLUTE, same clock as start/duration.
                            words:         Array.isArray(cap.words) ? cap.words : undefined,
                            captionStyle:  art?.captionStyle || existingTextClip?.captionStyle,
                            captionTranslation: cap.captionTranslation || undefined,
                            ...(art?.emphasis ? { emphasis: art.emphasis } : {}),
                            // Style inheritance only: never copy the "animate"
                            // command's per-moment animations onto every caption.
                            animations:    art?.animations?.length
                                ? [...(Array.isArray(existingTextClip?.animations)
                                    ? existingTextClip.animations.filter(a => !['auto-animate', 'caption-intelligence'].includes(a?.source))
                                    : []), ...art.animations]
                                : Array.isArray(existingTextClip?.animations)
                                ? existingTextClip.animations.filter(a => !['auto-animate', 'caption-intelligence'].includes(a?.source))
                                : existingTextClip?.animations,
                            sourceUrl: null,
                            sourceDuration: duration,
                            metadata: existingTextClip?.metadata || {},
                        }));

                        // Add the placement (when/where on the timeline)
                        timelineManager.dispatch(TimelineActions.addPlacement({
                            clipId,
                            layerId: trackId,
                            startTime: cap.start || 0,
                            duration,
                            offset: 0,
                            speed: 1.0,
                            volume: 1.0,
                        }));

                        const clipEnd = (cap.start || 0) + duration;
                        if (clipEnd > maxEnd) maxEnd = clipEnd;
                    });

                    timelineManager.commitTransaction('Add Captions');
                } catch (err) {
                    timelineManager.rollbackTransaction();
                    console.error('[addCaptionClips] Transaction failed:', err);
                    return;
                }

                // Extend timeline duration if captions run past it
                if (maxEnd > get().duration) {
                    get().setDuration(maxEnd);
                }

                // Single sync to Zustand / React
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            // ==============================================================
            // CLIPBOARD
            // ==============================================================
            copyClip: (clipId) => {
                const tracks = timelineManager.toLegacyTracks();
                for (const track of tracks) {
                    const clip = track.clips.find(c => c.id === clipId);
                    if (clip) {
                        set({ clipboard: { ...clip, id: null } });
                        return;
                    }
                }
            },

            pasteClip: (currentTime) => {
                get()._saveHistory();
                const { clipboard, tracks } = get();
                if (!clipboard || !tracks[0]) return;
                get().addClip(tracks[0].id, {
                    ...clipboard,
                    id: `clip-paste-${Date.now()}`,
                    start: currentTime
                });
            },

            copyAttributes: (clipId) => {
                const tracks = timelineManager.toLegacyTracks();
                for (const track of tracks) {
                    const clip = track.clips.find(c => c.id === clipId);
                    if (clip) {
                        const ATTR_KEYS = ['scale', 'x', 'y', 'rotation', 'opacity', 'grading', 'filter', 'volume', 'speed', 'transition', 'denoise', 'enhance'];
                        const attrs = {};
                        for (const k of ATTR_KEYS) {
                            if (clip[k] !== undefined) attrs[k] = clip[k];
                        }
                        set({ copiedAttributes: attrs });
                        return;
                    }
                }
            },

            pasteAttributes: (trackId, clipId) => {
                const { copiedAttributes } = get();
                if (!copiedAttributes) return;
                get()._saveHistory();
                get().updateClip(trackId, clipId, { ...copiedAttributes });
            },

            // ==============================================================
            // HISTORY (undo / redo)
            // ==============================================================

            _saveHistory: () => {
                const state = get();
                // Once a manual edit starts, the durable ROKA checkpoint is
                // no longer the next Undo step. Keep session history intact,
                // but don't let a reload jump over those newer edits.
                if (!(state._historyGroupDepth > 0)) {
                    clearRokaUndoCheckpoint(state.projectId || 'local');
                }
                const snapshot = {
                    _timelineState: timelineManager.getState(),
                    currentTime: state.currentTime,
                    activeClipId: state.activeClipId,
                    selectedClipIds: [...state.selectedClipIds],
                    aspectRatio: state.aspectRatio,
                    // R95: the designs too. Without them undo put the CLIPS
                    // back but left the scene holding the undone change, and
                    // the next edit re-applied it from the scene.
                    scenes: state.scenes,
                    editHistory: [...(state.editHistory || [])],
                };
                const newPast = [...state.past, snapshot].slice(-50);
                set({ past: newPast, future: [] });
            },

            // Public alias used by TextOverlay and other UI components
            saveToHistory: () => get()._saveHistory(),

            /**
             * R90/R91 — group several actions into ONE undo step (style
             * recipes, synced cutaways, Auto mode). Always pair them in
             * try/finally.
             *
             * Actions inside the group record history as usual, so the ones
             * that patch or drop their own snapshot (ripple deletes, range
             * cuts) keep working. When the outermost group closes, everything
             * recorded inside is replaced by ONE snapshot of the state before
             * the group, carrying the word-level captions and duration too,
             * so undo restores the timeline and the captions together. Nested
             * jobs keep their own boundary so cancelling one failed job rolls
             * back that job without cancelling its enclosing Auto run.
             */
            _historyGroupDepth: 0,
            _historyGroupBase: null,
            _historyGroupPast: null,
            _historyGroupStack: [],
            beginHistoryGroup: (options = {}) => {
                const st = get();
                const snapshot = {
                    _timelineState: timelineManager.getState(),
                    currentTime: st.currentTime,
                    activeClipId: st.activeClipId,
                    selectedClipIds: [...(st.selectedClipIds || [])],
                    aspectRatio: st.aspectRatio,
                    scenes: st.scenes,
                    editHistory: [...(st.editHistory || [])],
                    _extraState: { captions: st.captions, duration: st.duration },
                };
                if (options?.durableCheckpointProjectId) {
                    snapshot._rokaDurableCheckpoint = true;
                    snapshot._rokaCheckpointProjectId = options.durableCheckpointProjectId;
                }
                const stack = [...(st._historyGroupStack || []), { snapshot, past: st.past }];
                set({
                    _historyGroupDepth: stack.length,
                    _historyGroupStack: stack,
                    // Legacy fields continue to expose the outer group boundary.
                    _historyGroupBase: stack[0].snapshot,
                    _historyGroupPast: stack[0].past,
                });
            },
            endHistoryGroup: () => {
                const st = get();
                const stack = st._historyGroupStack || [];
                if (!stack.length) {
                    set({ _historyGroupDepth: 0, _historyGroupBase: null, _historyGroupPast: null, _historyGroupStack: [] });
                    return;
                }
                const frame = stack[stack.length - 1];
                const remaining = stack.slice(0, -1);
                if (remaining.length > 0) {
                    set({
                        _historyGroupDepth: remaining.length,
                        _historyGroupStack: remaining,
                        _historyGroupBase: remaining[0].snapshot,
                        _historyGroupPast: remaining[0].past,
                    });
                    return;
                }
                const base = frame.snapshot;
                const before = frame.past;
                const changed = !!base && (
                    st.past !== before
                    || timelineManager.getState() !== base._timelineState
                    || st.captions !== base._extraState?.captions
                    || st.duration !== base._extraState?.duration
                    || st.aspectRatio !== base.aspectRatio
                    || st.scenes !== base.scenes);
                if (base && changed) {
                    set({ _historyGroupDepth: 0, _historyGroupBase: null, _historyGroupPast: null, _historyGroupStack: [],
                        past: [...(before || []), base].slice(-50), future: [] });
                } else {
                    set({ _historyGroupDepth: 0, _historyGroupBase: null, _historyGroupPast: null, _historyGroupStack: [] });
                }
            },
            cancelHistoryGroup: () => {
                const st = get();
                const stack = st._historyGroupStack || [];
                const frame = stack[stack.length - 1] || (st._historyGroupBase ? { snapshot: st._historyGroupBase, past: st._historyGroupPast } : null);
                const base = frame?.snapshot;
                const before = frame?.past;
                const remaining = stack.slice(0, -1);
                if (base) {
                    if (base._timelineState) {
                        try {
                            timelineManager.dispatch(
                                { type: ACTION_TYPES.LOAD_STATE, payload: { state: base._timelineState } },
                                { skipHistory: true }
                            );
                        } catch (_) {}
                    }
                    set({
                        currentTime: base.currentTime,
                        activeClipId: base.activeClipId,
                        selectedClipIds: base.selectedClipIds || [],
                        tracks: timelineManager.toLegacyTracks(),
                        aspectRatio: base.aspectRatio || st.aspectRatio,
                        scenes: base.scenes ?? st.scenes,
                        editHistory: base.editHistory || [],
                        past: before || st.past,
                        future: [],
                        _historyGroupDepth: remaining.length,
                        _historyGroupStack: remaining,
                        _historyGroupBase: remaining[0]?.snapshot || null,
                        _historyGroupPast: remaining[0]?.past || null,
                        ...(base._extraState || {}),
                    });
                } else {
                    set({ _historyGroupDepth: 0, _historyGroupBase: null, _historyGroupPast: null, _historyGroupStack: [] });
                }
            },

            undo: () => set((state) => {
                if (state.past.length === 0) return state;

                const previous = state.past[state.past.length - 1];
                const newPast = state.past.slice(0, -1);
                if (previous?._rokaDurableCheckpoint) {
                    clearRokaUndoCheckpoint(previous._rokaCheckpointProjectId || state.projectId || 'local');
                }

                // Save current for redo
                const currentSnapshot = {
                    _timelineState: timelineManager.getState(),
                    currentTime: state.currentTime,
                    activeClipId: state.activeClipId,
                    selectedClipIds: [...state.selectedClipIds],
                    aspectRatio: state.aspectRatio,
                    scenes: state.scenes,
                    editHistory: [...(state.editHistory || [])],
                };

                // Only snapshots that opted in (rippleDeleteClip) carry _extraState.
                if (previous._extraState) {
                    currentSnapshot._extraState = { captions: state.captions, duration: state.duration };
                }

                // Restore timeline engine state
                if (previous._timelineState) {
                    timelineManager.dispatch(
                        { type: ACTION_TYPES.LOAD_STATE, payload: { state: previous._timelineState } },
                        { skipHistory: true }
                    );
                }

                return {
                    currentTime: previous.currentTime,
                    activeClipId: previous.activeClipId,
                    selectedClipIds: previous.selectedClipIds,
                    tracks: timelineManager.toLegacyTracks(),
                    // R91: snapshots carry the frame shape (9:16 for a reel), so
                    // undo puts the player back too. Older snapshots have none.
                    aspectRatio: previous.aspectRatio || state.aspectRatio,
                    // `??`: an older snapshot has no scenes, and blanking the
                    // designs would be worse than leaving them alone.
                    scenes: previous.scenes ?? state.scenes,
                    editHistory: previous.editHistory || state.editHistory,
                    past: newPast,
                    future: [currentSnapshot, ...state.future],
                    ...(previous._extraState || {}),
                };
            }),

            redo: () => set((state) => {
                if (state.future.length === 0) return state;

                const next = state.future[0];
                const newFuture = state.future.slice(1);

                const currentSnapshot = {
                    _timelineState: timelineManager.getState(),
                    currentTime: state.currentTime,
                    activeClipId: state.activeClipId,
                    selectedClipIds: [...state.selectedClipIds],
                    aspectRatio: state.aspectRatio,
                    scenes: state.scenes,
                    editHistory: [...(state.editHistory || [])],
                };

                if (next._extraState) {
                    currentSnapshot._extraState = { captions: state.captions, duration: state.duration };
                }

                if (next._timelineState) {
                    timelineManager.dispatch(
                        { type: ACTION_TYPES.LOAD_STATE, payload: { state: next._timelineState } },
                        { skipHistory: true }
                    );
                }

                return {
                    currentTime: next.currentTime,
                    activeClipId: next.activeClipId,
                    selectedClipIds: next.selectedClipIds,
                    tracks: timelineManager.toLegacyTracks(),
                    aspectRatio: next.aspectRatio || state.aspectRatio,
                    scenes: next.scenes ?? state.scenes,
                    editHistory: next.editHistory || state.editHistory,
                    past: [...state.past, currentSnapshot],
                    future: newFuture,
                    ...(next._extraState || {}),
                };
            }),

            // ==============================================================
            // PERSISTENCE
            // ==============================================================
            saveProject: () => {
                // R93: never save the short being previewed as the project.
                if (get().shortPreview) return null;
                const state = get();
                // Strip blob URLs and File objects — they die on page reload.
                // Keep proxyUrl / fileUrl which point to server-side files that survive.
                const sanitizedAssets = (state.assets || []).map(({ file: _f, url: _u, ...rest }) => rest);
                const sanitizedTracks = (state.tracks || []).map(track => ({
                    ...track,
                    clips: track.clips.map(clip => ({
                        ...stripEphemeralBlobUrls(clip),
                        url: /^blob:/i.test(clip.url || '') ? '' : clip.url,
                        sourceUrl: /^blob:/i.test(clip.sourceUrl || '') ? '' : clip.sourceUrl
                    }))
                }));
                const projectData = {
                    version: '1.2',
                    timestamp: Date.now(),
                    tracks: sanitizedTracks,
                    duration: state.duration,
                    aspectRatio: state.aspectRatio,
                    zoomLevel: state.zoomLevel,
                    pacingSegments: state.pacingSegments,
                    beatMarkers: state.beatMarkers,
                    captions: state.captions,
                    transcriptionAttempted: state.transcriptionAttempted,
                    assets: sanitizedAssets,
                    uploadedFilePath: state.uploadedFilePath || null,

                    // ── Expensive AI results ──────────────────────────────────
                    // Every field below is the output of a slow and/or paid
                    // operation. None of them used to be persisted, so each one
                    // was silently recomputed on every reload:
                    //   transcripts          — Whisper (paid, slow)
                    //   diarizationByAsset   — 1–5 min diarize job PER ASSET
                    //   sceneAnalysisByAsset — GPT-4o Vision call per asset
                    //   speakerMap           — split_speakers output
                    //   contentAnalysis      — ContentAnalyzer / GPT-4o
                    //   editHistory          — the Editorial Brain's memory (R19)
                    //   waveforms            — ffmpeg peak extraction
                    // That single omission is what produced "the transcript
                    // disappeared", "it re-ran diarization", "the Brain forgot
                    // what I did" and "the waveform vanished after a refresh"
                    // as four separate-looking bugs. They are one bug.
                    captionsFilePath:     state.captionsFilePath || null,
                    transcripts:          state.transcripts || {},
                    transcriptsByAsset:   state.transcriptsByAsset || {},
                    transcriptVerified:   state.transcriptVerified || {},
                    contentAnalysis:      state.contentAnalysis || null,
                    editingStyle:         state.editingStyle || null,
                    projectLUTId:         state.projectLUTId || null,
                    autoEditReports:      Array.isArray(state.autoEditReports) ? state.autoEditReports.slice(-10) : [],
                    // R114: the brand kit belongs in the save for exactly the
                    // reason the note above gives. Omitted, it would reset on
                    // every refresh and read as "it forgot my colours" — one
                    // more instance of the single bug described there.
                    brandKit:             state.brandKit || null,
                    shorts:               Array.isArray(state.shorts) ? state.shorts : [],
                    // R94: only the scenes a clip still points at. Without the
                    // prune, every undone or deleted graphic would stay in the
                    // save forever and the payload would only ever grow.
                    scenes:               pruneScenes(state.scenes, state.tracks),
                    speakerMap:           state.speakerMap || {},
                    diarizationByAsset:   state.diarizationByAsset || {},
                    sceneAnalysisByAsset: state.sceneAnalysisByAsset || {},
                    editHistory:          state.editHistory || [],
                    waveforms:            state.waveforms || {},
                    waveformsByAsset:     state.waveformsByAsset || {},
                    // R105: the assistant conversation, so a refresh mid-edit
                    // does not empty the chat. Last 200 items, JSON-safe.
                    conversation:         serializeConversation(useAIStore.getState()),
                };

                // ── Tiered write ──────────────────────────────────────────────
                // The AI blobs above are large — word-level transcripts and
                // waveform peak arrays for a long interview can run to several
                // MB, and localStorage caps at ~5 MB per origin. The previous
                // `catch (_) {}` swallowed QuotaExceededError silently, which
                // would now mean a quota overflow loses the TIMELINE too — a
                // strictly worse failure than the one being fixed.
                //
                // So: try the full payload, and on overflow progressively drop
                // the heaviest recomputable fields rather than the edit itself.
                // Order is cheapest-to-lose first — waveforms regenerate from a
                // local ffmpeg call, transcripts cost real money.
                const DROP_ORDER = ['waveforms', 'waveformsByAsset', 'conversation', 'sceneAnalysisByAsset', 'diarizationByAsset', 'transcriptsByAsset', 'transcripts'];
                let payload = projectData;
                for (let attempt = 0; attempt <= DROP_ORDER.length; attempt++) {
                    try {
                        localStorage.setItem('vp_autosave', JSON.stringify(payload));
                        if (attempt > 0) {
                            console.warn(
                                `[useTimelineStore] autosave over quota — persisted without: ` +
                                `${DROP_ORDER.slice(0, attempt).join(', ')}. The timeline itself is saved.`
                            );
                        }
                        break;
                    } catch (err) {
                        if (attempt === DROP_ORDER.length) {
                            // Even the stripped payload doesn't fit. Say so —
                            // this is the one case where the user genuinely can
                            // lose work, and it must not fail silently.
                            console.error('[useTimelineStore] autosave FAILED — localStorage is full:', err?.message);
                            break;
                        }
                        payload = { ...payload, [DROP_ORDER[attempt]]: Array.isArray(payload[DROP_ORDER[attempt]]) ? [] : {} };
                    }
                }

                // Always return the COMPLETE payload, not the stripped one — the
                // Supabase mirror (useSupabasePersistence) has no 5 MB ceiling,
                // so a localStorage overflow must not degrade the cloud copy.
                return projectData;
            },

            loadProject: (projectData) => {
                if (!projectData) return;
                if (projectData.tracks) {
                    timelineManager.fromLegacyTracks(projectData.tracks);
                }
                const loadedTracks = timelineManager.toLegacyTracks();
                const loadedContentEnd = contentEndOf(loadedTracks, 0);
                const updates = {
                    tracks: loadedTracks,
                    // Track placements are the source of truth. Persisted
                    // duration can be stale after a short clip was first added
                    // to the old 60-second blank-project default.
                    duration: loadedContentEnd,
                    aspectRatio: projectData.aspectRatio || '16:9',
                    zoomLevel: projectData.zoomLevel || 10,
                    pacingSegments: projectData.pacingSegments || [],
                    beatMarkers: projectData.beatMarkers || [],
                    captions: projectData.captions || [],
                    transcriptionAttempted: projectData.transcriptionAttempted || false,

                    // Mirror of the AI-result fields added to saveProject above.
                    // This is the path Supabase-loaded projects take (EditorPage
                    // → loadProject), as distinct from the synchronous
                    // localStorage pre-restore at the top of this file. BOTH
                    // must carry these fields or a cloud-loaded project silently
                    // starts with no transcript while a locally-restored one has
                    // it — the kind of split-brain that reads as "sometimes it
                    // remembers, sometimes it doesn't".
                    //
                    // Each falls back to the CURRENT in-memory value rather than
                    // a hard empty: an older project saved before this change has
                    // no such keys, and blanking a transcript the user just
                    // generated would reintroduce the exact bug being fixed.
                    captionsFilePath:     projectData.captionsFilePath     ?? get().captionsFilePath,
                    transcripts:          projectData.transcripts          ?? get().transcripts,
                    // This field did not exist in older projects. Start empty
                    // for those loads so another open project's asset map can
                    // never leak words into this project's clips.
                    transcriptsByAsset:   projectData.transcriptsByAsset   ?? {},
                    transcriptVerified:   projectData.transcriptVerified   ?? get().transcriptVerified,
                    contentAnalysis:      projectData.contentAnalysis      ?? get().contentAnalysis,
                    // Per project: a project saved without one opens with none.
                    editingStyle:         projectData.editingStyle || null,
                    projectLUTId:         projectData.projectLUTId || null,
                    brandKit:             projectData.brandKit || null,
                    editingMode:          'normal',
                    autoEditReports:      Array.isArray(projectData.autoEditReports) ? projectData.autoEditReports.slice(-10) : [],
                    shorts:               Array.isArray(projectData.shorts) ? projectData.shorts : [],
                    // R94: the design scenes behind this project's graphics.
                    scenes:               projectData.scenes && typeof projectData.scenes === 'object' ? projectData.scenes : {},
                    // R93: a preview belongs to the project that was open; never restore it into this one.
                    shortPreview:         null,
                    speakerMap:           projectData.speakerMap           ?? get().speakerMap,
                    diarizationByAsset:   projectData.diarizationByAsset   ?? get().diarizationByAsset,
                    sceneAnalysisByAsset: projectData.sceneAnalysisByAsset ?? get().sceneAnalysisByAsset,
                    editHistory:          projectData.editHistory          ?? get().editHistory,
                    targetFindings: [],
                    assetTargetFindings: [],
                    waveforms:            projectData.waveforms            ?? get().waveforms,
                    waveformsByAsset:     projectData.waveformsByAsset     ?? get().waveformsByAsset,

                    activeClipId: null,
                    currentTime: 0,
                    past: [],
                    future: [],
                };
                // FIX: was `if (projectData.assets?.length) updates.assets = ...` —
                // an EMPTY array still has `.length === 0`, which is falsy, so
                // `updates.assets` was never set for a brand-new or genuinely
                // empty project. Zustand's `set()` shallow-merges, so the
                // previous project's `assets` array survived untouched in the
                // store — "New Project" (and any saved project with zero
                // assets) opened showing the last project's media bin. Unlike
                // the transcript/caption fields above (which fall back to the
                // in-memory value on purpose, for older projects saved before
                // those keys existed), a project's asset list is foundational
                // and always has a definite value — there's no case where
                // "assets missing from the payload" should mean "keep
                // whatever was already loaded". Always set it, defaulting to
                // empty, exactly like tracks/duration/captions above.
                updates.assets = projectData.assets || [];
                if (projectData.uploadedFilePath) {
                    const sourcePath = editableUploadPath(projectData.uploadedFilePath, updates.assets);
                    updates.uploadedFilePath = sourcePath;
                    updates.uploadedFile = sourcePath ? { name: sourcePath } : null;
                }
                set(updates);
                // R105: this project's conversation, or none. Never the
                // previous project's chat carried into this one.
                try { useAIStore.getState().restoreConversation(projectData.conversation); } catch (err) { console.error('[loadProject] conversation restore failed:', err); }
                console.log('📂 Project Loaded');
            },

            // ==============================================================
            // AI / SYNC
            // ==============================================================

            performAction: (action) => {
                get()._saveHistory();
                const { tracks } = get();
                console.log('⚡ Executing Action:', action);

                if (action.action === 'trimStart') {
                    const videoTrack = tracks.find(t => t.type === 'video');
                    if (videoTrack && videoTrack.clips.length > 0) {
                        const clip = videoTrack.clips[0];
                        const trimAmount = action.params.duration || 2;
                        get().updateClip(videoTrack.id, clip.id, {
                            offset: (clip.offset || 0) + trimAmount,
                            duration: Math.max(1, clip.duration - trimAmount),
                            name: `${clip.name} (Trimmed)`
                        });
                        return true;
                    }
                }
                return false;
            },

            rippleDelete: (atTime) => {
                if (atTime === undefined || atTime === null) return;
                get()._saveHistory();

                const placements = Object.values(timelineManager.getState().entities.placements);
                for (const { id, startTime, duration } of placements) {
                    const endTime = startTime + duration;
                    if (startTime >= atTime) {
                        // Entirely at or after cut point — remove
                        timelineManager.dispatch(TimelineActions.removePlacement(id));
                    } else if (endTime > atTime) {
                        // Spans the cut point — trim end to atTime
                        timelineManager.dispatch(
                            TimelineActions.updatePlacement(id, { duration: atTime - startTime })
                        );
                    }
                }

                set({
                    tracks: timelineManager.toLegacyTracks(),
                    activeClipId: null,
                    selectedClipIds: [],
                    duration: Math.max(atTime, 1),
                });
            },

            syncClipsToBeats: () => {
                get()._saveHistory();
                const { tracks, beatMarkers } = get();
                if (!beatMarkers || beatMarkers.length === 0) return;
                const videoTrack = tracks.find(t => t.type === 'video');
                if (!videoTrack) return;

                const sortedBeats = [...beatMarkers].sort((a, b) => a - b);
                const resultantClips = [];

                videoTrack.clips.forEach(clip => {
                    const clipStart = clip.start;
                    const clipEnd = clip.start + clip.duration;
                    const internalBeats = sortedBeats.filter(b => b > clipStart + 0.1 && b < clipEnd - 0.1);

                    if (internalBeats.length === 0) {
                        resultantClips.push(clip);
                    } else {
                        let cuts = [clipStart, ...internalBeats, clipEnd];
                        for (let i = 0; i < cuts.length - 1; i++) {
                            const startT = cuts[i];
                            const endT = cuts[i + 1];
                            resultantClips.push({
                                ...clip,
                                id: `beat-cut-${Math.random().toString(36).substr(2, 9)}`,
                                start: startT,
                                duration: endT - startT,
                                offset: (clip.offset || 0) + (startT - clipStart),
                                name: `${clip.name} (Beat)`
                            });
                        }
                    }
                });

                // Re-import into timeline engine
                const allTracks = tracks.map(t =>
                    t.id === videoTrack.id ? { ...t, clips: resultantClips } : t
                );
                timelineManager.fromLegacyTracks(allTracks);
                set({ tracks: timelineManager.toLegacyTracks() });
            },

            /**
             * cutSourceRange — removes a span of source-file time from all video clips.
             * Used by TranscriptPanel when the user selects a word range and clicks Cut.
             * @param {number} srcStart  - start time in source file (seconds)
             * @param {number} srcEnd    - end time in source file (seconds)
             */
            cutSourceRange: (srcStart, srcEnd) => {
                if (srcEnd <= srcStart) return;
                const { tracks } = get();
                get()._saveHistory();

                const videoTrack = tracks.find(t => t.type === 'video');
                if (!videoTrack) return;

                const newClips = [];
                for (const clip of videoTrack.clips) {
                    const cSrcStart = clip.offset ?? 0;
                    const cSrcEnd   = cSrcStart + (clip.duration ?? 0);

                    // No overlap → keep as-is
                    if (srcEnd <= cSrcStart || srcStart >= cSrcEnd) {
                        newClips.push(clip);
                        continue;
                    }
                    // Fully consumed → drop
                    if (srcStart <= cSrcStart && srcEnd >= cSrcEnd) continue;

                    // Left remnant
                    if (srcStart > cSrcStart) {
                        newClips.push({ ...clip, id: `${clip.id}-L`, duration: srcStart - cSrcStart });
                    }
                    // Right remnant
                    if (srcEnd < cSrcEnd) {
                        newClips.push({
                            ...clip,
                            id:       `${clip.id}-R`,
                            offset:   srcEnd,
                            duration: cSrcEnd - srcEnd,
                        });
                    }
                }

                // Re-layout: pack clips left-to-right with no gaps
                let cursor = 0;
                const reordered = newClips.map(c => {
                    const laid = { ...c, start: cursor };
                    cursor += c.duration;
                    return laid;
                });

                const allTracks = tracks.map(t =>
                    t.type === 'video' ? { ...t, clips: reordered } : t
                );
                timelineManager.fromLegacyTracks(allTracks);

                // Drop captions that fall inside the removed range so the
                // TranscriptPanel stays in sync with the timeline.
                const { captions } = get();
                const newCaptions = captions?.length
                    ? captions.filter(w => w.end <= srcStart || w.start >= srcEnd)
                    : captions;

                set({ tracks: timelineManager.toLegacyTracks(), captions: newCaptions });
            },

            /**
             * alignClipsByAudio — aligns targetClip to refClip using acoustic waveform cross-correlation.
             * Synchronizes dual-system sound and multi-camera interview angles.
             * @param {string} refClipId
             * @param {string} targetClipId
             * @param {object} [options]
             * @returns {Promise<{ offsetSeconds: number, confidence: number, method: string }>}
             */
            alignClipsByAudio: async (refClipId, targetClipId, options = {}) => {
                const { tracks, updateClip, _saveHistory } = get();
                const allClips = [];
                (tracks || []).forEach(t => (t.clips || []).forEach(c => allClips.push({ ...c, trackId: t.id })));

                const refClip = allClips.find(c => c.id === refClipId);
                const targetClip = allClips.find(c => c.id === targetClipId);

                if (!refClip || !targetClip) {
                    throw new Error('Both reference and target clips must exist on timeline for audio alignment.');
                }

                const { alignAudioClips } = await import('../utils/audioCrossCorrelation.js');
                const result = await alignAudioClips(refClip, targetClip, options);

                if (result && typeof result.offsetSeconds === 'number') {
                    if (_saveHistory) _saveHistory();
                    const newStart = Math.max(0, (refClip.start || 0) + result.offsetSeconds);
                    const targetTrack = tracks.find(t => (t.clips || []).some(c => c.id === targetClip.id));
                    const trackId = targetTrack ? targetTrack.id : (targetClip.trackId || tracks[0]?.id);
                    updateClip(trackId, targetClip.id, { start: Number(newStart.toFixed(4)) });
                }

                return result;
            },
        };
    })
);

// R105: the conversation comes back with the locally autosaved project (the
// path a refresh takes), and a new message schedules a save exactly like an
// edit does. Without the subscription, a chat message alone would never be
// saved, since only timeline changes trigger the autosave.
try { if (_preRestoredProject?.conversation) useAIStore.getState().restoreConversation(_preRestoredProject.conversation); }
catch (err) { console.error('[useTimelineStore] conversation pre-restore failed:', err); }
useAIStore.subscribe((s, prev) => {
    if (s.logs === prev.logs && s.suggestions === prev.suggestions) return;
    clearTimeout(_autosaveTimer);
    _autosaveTimer = setTimeout(() => { useTimelineStore.getState().saveProject(); }, 1500);
});

// Expose globally for debugging
if (typeof window !== 'undefined') {
    window.useTimelineStore = useTimelineStore;
    window.timelineManager = timelineManager;
}

export default useTimelineStore;
