import { useShallow } from 'zustand/react/shallow';
import React from 'react';
import { useTranslation } from 'react-i18next';
import Track from './Track';
import useTimelineStore from '../../store/useTimelineStore';
import useDeviceType from '../../hooks/useDeviceType';
import { addAssetAtTimelinePosition, getAssetDropTime } from '../../timeline/assetDropPosition.js';
import { triggerHint } from '../FirstRunHint.jsx';
import { TRANSITION_TYPES, TRANSITION_DEFAULT_DURATION } from '../../motion/TransitionFX.js';
import TransitionBox from './TransitionBox.jsx';
import { Scissors, ZoomIn, ZoomOut, Copy, Type, Palette, Undo2, Redo2, ChevronsRight, Magnet, ChevronLeft, ChevronRight, Wind } from 'lucide-react';

const RULER_H    = 24;   // h-6 = 24px (ruler height)
const CHAPTER_BAND_H = 24;
const LABEL_W         = 128; // w-32 = 128px (track label column) — desktop
// On a 375-430px phone, a 128px label column eats ~30-34% of the width before
// any clip is even visible. Narrower on mobile gives the actual clips (the
// thing being edited) most of the screen. This value is threaded through every
// place that used to assume the fixed 128px (ruler placeholder, playhead math,
// content width, and Track's own header column via a prop) — changing it here
// alone is not enough, see the `labelW` usages below and in Track.jsx.
const LABEL_W_MOBILE  = 36; // icon strip only (Track.jsx TrackStrip); track options open from the icon
const EDGE_ZONE  = 60;   // px from edge that triggers auto-scroll
const SCROLL_SPD = 10;   // base px/frame; scales with proximity to edge

const Timeline = () => {
    const { t } = useTranslation('editor');
    const { isMobile } = useDeviceType();
    const labelW = isMobile ? LABEL_W_MOBILE : LABEL_W;
    const { tracks, duration, zoomLevel, seek, setZoomLevel, undo, redo, past, future, removeClip, mainTrackMagnet, setMainTrackMagnet, selectedTimelineRange, targetFindings } = useTimelineStore(useShallow(state => ({
        mainTrackMagnet:    state.mainTrackMagnet,
        setMainTrackMagnet: state.setMainTrackMagnet,
        tracks:      state.tracks,
        duration:    state.duration,
        zoomLevel:   state.zoomLevel,
        seek:        state.seek,
        removeClip:  state.removeClip,
        setZoomLevel: state.setZoomLevel,
        undo:        state.undo,
        redo:        state.redo,
        past:        state.past,
        future:      state.future,
        selectedTimelineRange: state.selectedTimelineRange,
        targetFindings: state.targetFindings,
    })));
    const chapterMarkers = React.useMemo(() => (tracks || []).flatMap(track =>
        (track.clips || [])
            .filter(clip => clip?.isChapter === true || clip?.type === 'marker')
            .map(clip => ({ ...clip, trackId: track.id, trackName: track.name }))
    ).sort((a, b) => a.start - b.start), [tracks]);
    const visibleTracks = React.useMemo(() => (tracks || []).flatMap(track => {
        const clips = (track.clips || []).filter(clip => !(clip?.isChapter === true || clip?.type === 'marker'));
        return clips.length || !(track.clips || []).some(clip => clip?.isChapter === true || clip?.type === 'marker')
            ? [{ ...track, clips }]
            : [];
    }), [tracks]);
    const hasChapterBand = chapterMarkers.length > 0;
    const timelineHeaderHeight = RULER_H + (hasChapterBand ? CHAPTER_BAND_H : 0);

    // Hoisted out of the toolbar JSX: that row is not rendered on mobile, and a
    // hook inside conditionally-rendered JSX would change the hook order.
    const aspectRatio = useTimelineStore(state => state.aspectRatio);
    const timeDisplayRef = React.useRef(null);
    const playheadLineRef = React.useRef(null);
    const playheadHandleRef = React.useRef(null);
    const transitionsToggleRef = React.useRef(null);
    // A seek gesture owns the horizontal coordinate while the pointer is down.
    // Auto-following during that gesture scrolls the ruler underneath a stationary
    // pointer, so the next pointer event maps to a different time and the playhead
    // appears to jump or run away from the cursor.
    const isScrubbingRef = React.useRef(false);

    // Rubber-band multi-select
    const tracksAreaRef = React.useRef(null);
    const selDragRef = React.useRef(null);
    const [selBox, setSelBox] = React.useState(null);
    const [assetDropPreview, setAssetDropPreview] = React.useState(null);

    // Scroll hint: show briefly when horizontal content overflows
    const [showScrollHint, setShowScrollHint] = React.useState(false);
    const [showTransitionsBox, setShowTransitionsBox] = React.useState(false);
    React.useEffect(() => {
        const el = tracksAreaRef.current;
        if (!el) return;
        const timer = setTimeout(() => {
            const canScroll = el.scrollWidth > el.clientWidth + 4;
            if (canScroll) {
                setShowScrollHint(true);
                setTimeout(() => setShowScrollHint(false), 3000);
            }
        }, 800);
        return () => clearTimeout(timer);
    }, [tracks.length]);

    const getContentPos = React.useCallback((clientX, clientY) => {
        const area = tracksAreaRef.current;
        if (!area) return { x: 0, y: 0 };
        const rect = area.getBoundingClientRect();
        return {
            x: clientX - rect.left + area.scrollLeft,
            y: clientY - rect.top + area.scrollTop - timelineHeaderHeight,
        };
    }, [timelineHeaderHeight]);

    const getAssetDropPreview = (event) => {
        const area = tracksAreaRef.current;
        if (!area) return null;
        const rect = area.getBoundingClientRect();
        const state = useTimelineStore.getState();
        return {
            time: getAssetDropTime({
                clientX: event.clientX,
                laneLeft: rect.left + labelW - area.scrollLeft,
                zoomLevel: state.zoomLevel,
                currentTime: state.currentTime,
            }),
        };
    };

    const handleAssetDragOver = (event) => {
        const types = Array.from(event.dataTransfer?.types || []);
        if (!types.includes('application/x-vibed-asset-id') && !types.includes('text/plain')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setAssetDropPreview(getAssetDropPreview(event));
    };

    const handleAssetDragLeave = (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setAssetDropPreview(null);
    };

    const handleAssetDrop = (event) => {
        const assetId = event.dataTransfer?.getData('application/x-vibed-asset-id')
            || event.dataTransfer?.getData('text/plain');
        if (!assetId) return;
        event.preventDefault();
        const state = useTimelineStore.getState();
        const asset = state.assets.find(item => item.id === assetId);
        const position = getAssetDropPreview(event);
        setAssetDropPreview(null);
        if (!asset || !position) return;
        const targetTrackId = event.target.closest?.('[data-timeline-track]')?.dataset.timelineTrack || null;
        addAssetAtTimelinePosition(state, asset, targetTrackId, position.time);
        triggerHint('first_clip');
    };

    const handleTracksMouseDown = React.useCallback((e) => {
        if (e.button !== 0) return;
        if (e.target.closest('[data-clip-id], button, input, select')) return;
        const area = tracksAreaRef.current;
        if (!area) return;
        const rect = area.getBoundingClientRect();
        const localX = e.clientX - rect.left + area.scrollLeft;
        if (localX < labelW) return; // in label column
        isScrubbingRef.current = true;

        const start = getContentPos(e.clientX, e.clientY);
        selDragRef.current = { ...start, moved: false, rangeMode: e.shiftKey };

        // Track cursor position so the scroll RAF can access it without closure issues
        let cursorX = e.clientX;
        let cursorY = e.clientY;
        let scrollRafId = null;

        // Recompute and paint the selection box from the latest cursor + scroll position
        const refreshSelBox = () => {
            const cur = getContentPos(cursorX, cursorY);
            const dx = cur.x - selDragRef.current.x;
            const dy = cur.y - selDragRef.current.y;
            setSelBox({
                left:   Math.min(selDragRef.current.x, cur.x),
                top:    Math.min(selDragRef.current.y, cur.y),
                width:  Math.abs(dx),
                height: Math.abs(dy),
                rangeMode: selDragRef.current.rangeMode,
            });
            const zl = useTimelineStore.getState().zoomLevel;
            if (!selDragRef.current.rangeMode) {
                useTimelineStore.getState().seek(Math.max(0, (cur.x - labelW) / zl));
            }
        };

        // Edge-scroll loop: runs every animation frame while cursor is in the edge zone
        const scrollTick = () => {
            const areaRect = area.getBoundingClientRect();
            const relX     = cursorX - areaRect.left;
            let   delta    = 0;

            if (relX < labelW + EDGE_ZONE) {
                // Left edge — the closer to the label column, the faster
                const proximity = Math.max(0, relX - labelW) / EDGE_ZONE; // 0 = very left, 1 = edge zone boundary
                delta = -SCROLL_SPD * (1 + (1 - proximity) * 2);
            } else if (relX > areaRect.width - EDGE_ZONE) {
                // Right edge — the closer to the right wall, the faster
                const proximity = (areaRect.width - relX) / EDGE_ZONE; // 0 = very right, 1 = edge zone boundary
                delta = SCROLL_SPD * (1 + (1 - proximity) * 2);
            }

            if (delta !== 0) {
                area.scrollLeft = Math.max(0, area.scrollLeft + delta);
                refreshSelBox();
                scrollRafId = requestAnimationFrame(scrollTick);
            } else {
                scrollRafId = null;
            }
        };

        const onMove = (me) => {
            cursorX = me.clientX;
            cursorY = me.clientY;

            const cur = getContentPos(me.clientX, me.clientY);
            const dx  = cur.x - selDragRef.current.x;
            const dy  = cur.y - selDragRef.current.y;
            if (!selDragRef.current.moved && Math.hypot(dx, dy) < 5) return;
            selDragRef.current.moved = true;

            refreshSelBox();

            // Kick off the scroll loop only if it is not already running
            if (scrollRafId === null) scrollTick();
        };

        const onUp = (me) => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            isScrubbingRef.current = false;
            if (scrollRafId !== null) { cancelAnimationFrame(scrollRafId); scrollRafId = null; }

            if (selDragRef.current?.moved) {
                const cur = getContentPos(me.clientX, me.clientY);
                const x1  = Math.min(selDragRef.current.x, cur.x);
                const x2  = Math.max(selDragRef.current.x, cur.x);
                const zl  = useTimelineStore.getState().zoomLevel;
                const tStart = Math.max(0, (x1 - labelW) / zl);
                const tEnd   = (x2 - labelW) / zl;

                if (selDragRef.current.rangeMode) {
                    if (tEnd - tStart >= 0.1) {
                        useTimelineStore.getState().setSelectedTimelineRange({ start: tStart, end: tEnd });
                        useTimelineStore.getState().seek(tStart);
                    }
                    selDragRef.current = null;
                    setSelBox(null);
                    return;
                }

                const ids = [];
                for (const track of useTimelineStore.getState().tracks) {
                    for (const clip of track.clips || []) {
                        if (clip?.isChapter === true || clip?.type === 'marker') continue;
                        if ((clip.start + clip.duration) > tStart && clip.start < tEnd) {
                            ids.push(clip.id);
                        }
                    }
                }
                if (ids.length > 0) {
                    useTimelineStore.setState({ selectedClipIds: ids, activeClipId: ids[0] });
                } else {
                    useTimelineStore.getState().clearSelection();
                }
            } else {
                // A click on empty track space seeks directly. Keep this in the
                // same coordinate system as the ruler, including horizontal
                // scrolling and the track label column.
                const area = tracksAreaRef.current;
                if (area) {
                    const rect = area.getBoundingClientRect();
                    const x = me.clientX - rect.left + area.scrollLeft - labelW;
                    const { zoomLevel, duration, playerRef } = useTimelineStore.getState();
                    const fps = Number(playerRef?.playback?.fps) || 30;
                    const time = Math.max(0, Math.min(duration, x / (zoomLevel || 1)));
                    useTimelineStore.getState().seek(Math.round(time * fps) / fps);
                }
                useTimelineStore.getState().clearSelection();
            }

            selDragRef.current = null;
            setSelBox(null);
        };

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    }, [getContentPos, labelW]);

    // ── Mobile pinch-to-zoom ─────────────────────────────────────────────────────
    // Without this, the browser intercepts 2-finger pinches anywhere on the page
    // and zooms the entire viewport instead of the timeline.
    // We attach non-passive listeners so we can call preventDefault() on pinch
    // starts, then drive zoomLevel ourselves from the finger distance ratio.
    React.useEffect(() => {
        const el = tracksAreaRef.current;
        if (!el) return;

        let pinchStartDist = null;
        let pinchStartZoom = null;

        const dist = (touches) => {
            const dx = touches[0].clientX - touches[1].clientX;
            const dy = touches[0].clientY - touches[1].clientY;
            return Math.hypot(dx, dy);
        };

        const onTouchStart = (e) => {
            if (e.touches.length === 2) {
                // Prevent the browser from stealing this as a page-zoom gesture
                e.preventDefault();
                pinchStartDist = dist(e.touches);
                pinchStartZoom = useTimelineStore.getState().zoomLevel;
            }
        };

        const onTouchMove = (e) => {
            if (e.touches.length === 2 && pinchStartDist !== null) {
                e.preventDefault();
                const scale   = dist(e.touches) / pinchStartDist;
                const newZoom = Math.max(2, Math.min(300, pinchStartZoom * scale));
                useTimelineStore.getState().setZoomLevel(newZoom);
            }
        };

        const onTouchEnd = (e) => {
            if (e.touches.length < 2) {
                pinchStartDist = null;
                pinchStartZoom = null;
            }
        };

        // { passive: false } is required — passive listeners cannot call preventDefault()
        el.addEventListener('touchstart', onTouchStart, { passive: false });
        el.addEventListener('touchmove',  onTouchMove,  { passive: false });
        el.addEventListener('touchend',   onTouchEnd);
        el.addEventListener('touchcancel', onTouchEnd);

        return () => {
            el.removeEventListener('touchstart', onTouchStart);
            el.removeEventListener('touchmove',  onTouchMove);
            el.removeEventListener('touchend',   onTouchEnd);
            el.removeEventListener('touchcancel', onTouchEnd);
        };
    }, []);
    // ─────────────────────────────────────────────────────────────────────────────

    // Kept in sync every render so the RAF loop below (which mounts once with an
    // empty dependency array) always reads the CURRENT label width — without
    // this, resizing across the mobile/desktop breakpoint after mount would
    // leave the playhead line offset by a stale value until a full remount.
    const labelWRef = React.useRef(labelW);
    React.useEffect(() => { labelWRef.current = labelW; }, [labelW]);

    // The playhead's horizontal position is written imperatively here (not
    // through React state) so it can move at 60fps without re-rendering the
    // whole timeline. That only works if React never ALSO manages `left` on
    // these same two elements: previously both playhead divs' JSX also
    // carried a `style={{ left: ... }}`, and any unrelated re-render of this
    // component (zoom change, a track mutating e.g. from a live waveform
    // update during playback, selection, scrolling) made React reconcile
    // that inline style back to its stale render-time value, snapping the
    // playhead back toward the timeline start for one frame before this
    // loop corrected it back on the next -- the intermittent "flicker".
    // Fix: `left` is no longer part of either element's React-managed style
    // (see the JSX below) -- this effect is now the ONLY writer of it, ever.
    // useLayoutEffect (not useEffect) so the first position is painted
    // synchronously, with no one-frame flash at mount while waiting for the
    // first requestAnimationFrame callback.
    // R108 — the last time this loop drew, so the view only follows the
    // playhead when the playhead actually MOVED. Without that test, every
    // frame would rewrite scrollLeft and the user could never scroll away
    // from the playhead to look at another part of the timeline.
    const lastDrawnTimeRef = React.useRef(null);

    React.useLayoutEffect(() => {
        let rafId;
        const updatePlayhead = () => {
            const state = useTimelineStore.getState();

            // FIX: Read currentTime directly from store instead of trying to read
            // from player.playback.time (a Revideo internal ref that is often
            // undefined during playback). The Revideo <Player onTimeUpdate={...}>
            // already keeps state.currentTime in sync at every frame.
            const time = state.currentTime || 0;

            if (timeDisplayRef.current) timeDisplayRef.current.innerText = `${time.toFixed(2)}s`;

            const renderZoom = Number(state.zoomLevel) || 10;
            const px = time * renderZoom;

            if (playheadLineRef.current && !isNaN(px)) {
                playheadLineRef.current.style.left = `${labelWRef.current + px}px`;
            }
            if (playheadHandleRef.current && !isNaN(px)) {
                playheadHandleRef.current.style.left = `${px}px`;
            }

            // R108 — keep the playhead in view.
            //
            // The position above is written in CONTENT coordinates, inside a
            // container that scrolls. Nothing ever scrolled it, so once the
            // playhead passed the right edge it simply left the screen: during
            // playback it vanished, and stepping frame by frame past that point
            // moved a playhead nobody could see. The frame-step shortcut was
            // not broken — the view just never followed it.
            //
            // Only on a real move, so a user who scrolls away while paused is
            // left alone. No smooth scrolling: this runs every frame during
            // playback, and an animated scroll would lag a frame behind itself.
            const area = tracksAreaRef.current;
            const moved = lastDrawnTimeRef.current === null || Math.abs(time - lastDrawnTimeRef.current) > 1e-6;
            if (area && moved && !isScrubbingRef.current && !isNaN(px)) {
                const contentX = labelWRef.current + px;
                const view = area.clientWidth;
                // A margin, so the playhead is never pinned to the very edge
                // with no sight of what it is about to reach.
                const margin = Math.min(140, Math.max(48, view * 0.12));
                if (contentX < area.scrollLeft + margin) {
                    area.scrollLeft = Math.max(0, contentX - margin);
                } else if (contentX > area.scrollLeft + view - margin) {
                    area.scrollLeft = contentX - view + margin;
                }
            }
            lastDrawnTimeRef.current = time;

            rafId = requestAnimationFrame(updatePlayhead);
        };
        updatePlayhead();
        return () => cancelAnimationFrame(rafId);
    }, []);

    // Keyboard Shortcuts
    const handleKeyDown = React.useCallback((e) => {
        // Design Studio open over the editor owns the keyboard: Delete and
        // Cmd+Z there must not also delete or undo on the video timeline.
        if (document.querySelector('[data-design-studio-overlay]')) return;
        // Check both focus and the event target. In Windows browsers, focus can
        // briefly report body while a React-managed chat textarea is handling
        // Ctrl+C/V; timeline shortcuts must never steal chat editing commands.
        const typingTarget = (node) => node && (
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName) || node.isContentEditable
        );
        if (typingTarget(document.activeElement) || typingTarget(e.target)) return;

        const { activeClipId, tracks, deleteClipWithMagnet, splitClip, copyClip, pasteClip, currentTime } = useTimelineStore.getState();

        // Delete — closes the gap on the main video track when the magnet is on
        if (e.key === 'Backspace' || e.key === 'Delete') {
            if (activeClipId) {
                const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                if (track) deleteClipWithMagnet(track.id, activeClipId);
            }
        }

        // Undo (Cmd+Z)
        if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey) {
            e.preventDefault();
            useTimelineStore.getState().undo();
        }

        // Redo (Cmd+Shift+Z)
        if ((e.metaKey || e.ctrlKey) && e.key === 'z' && e.shiftKey) {
            e.preventDefault();
            useTimelineStore.getState().redo();
        }

        // Split (Cmd+B)
        if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
            e.preventDefault();
            if (activeClipId) {
                const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                if (track) splitClip(track.id, activeClipId, currentTime);
            }
        }

        // Copy (Cmd+C)
        if ((e.metaKey || e.ctrlKey) && e.key === 'c') {
            if (activeClipId) {
                copyClip(activeClipId);
            }
        }

        // Paste (Cmd+V)
        if ((e.metaKey || e.ctrlKey) && e.key === 'v') {
            pasteClip(currentTime);
        }
    }, []);

    React.useEffect(() => {
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [handleKeyDown]);

    const formatTime = (seconds) => {
        const mins = Math.floor(seconds / 60);
        const secs = Math.floor(seconds % 60);
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    };

    // Frame-accurate seek calculation from ruler element and clientX
    const seekFromRulerX = React.useCallback((rulerEl, clientX) => {
        if (!rulerEl) return;
        const rect = rulerEl.getBoundingClientRect();
        const x = clientX - rect.left;
        const zl = useTimelineStore.getState().zoomLevel;
        const dur = useTimelineStore.getState().duration;
        const fps = Number(useTimelineStore.getState().playerRef?.playback?.fps) || 30;
        const t = Math.max(0, Math.min(dur, x / zl));
        seek(Math.round(t * fps) / fps);
    }, [seek]);

    const handleRulerMouseDown = React.useCallback((e) => {
        if (e.button !== 0) return;
        // The ruler is inside the tracks-area mouse handler. Stop bubbling so a
        // single drag cannot start both ruler scrubbing and track selection,
        // which used two coordinate systems and issued competing seeks.
        e.stopPropagation();
        isScrubbingRef.current = true;
        const rulerEl = e.currentTarget;
        seekFromRulerX(rulerEl, e.clientX);

        const onMouseMove = (me) => {
            seekFromRulerX(rulerEl, me.clientX);
        };

        const onMouseUp = () => {
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
            isScrubbingRef.current = false;
        };

        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
    }, [seekFromRulerX]);

    // Touch-seek: tap or drag a single finger on the ruler to scrub
    const handleRulerTouchStart = React.useCallback((e) => {
        if (e.touches.length !== 1) return;
        e.preventDefault(); // prevent scroll while scrubbing ruler
        isScrubbingRef.current = true;
        seekFromRulerX(e.currentTarget, e.touches[0].clientX);
    }, [seekFromRulerX]);

    const handleRulerTouchMove = React.useCallback((e) => {
        if (e.touches.length !== 1) return;
        e.preventDefault();
        seekFromRulerX(e.currentTarget, e.touches[0].clientX);
    }, [seekFromRulerX]);

    const handleRulerTouchEnd = React.useCallback(() => {
        isScrubbingRef.current = false;
    }, []);


    return (
        <div className="flex-1 bg-transparent flex flex-col relative h-full select-none" onKeyDown={handleKeyDown} tabIndex={0}>
            {/* Toolbar — horizontally scrollable so nothing is silently clipped.
                This row (undo/redo, split, duplicate, text overlay, transition/
                filter/aspect-ratio/speed selects, zoom controls) is rendered
                identically on mobile and desktop, but on mobile the timeline's
                parent wrapper has overflow-hidden (IDELayout's h-36 container) —
                without its own scroll, every control past a phone's ~375-430px
                width was invisible and unreachable with no indication anything
                was missing. On desktop this scrolls only if the window is
                genuinely narrower than the content, so nothing changes there. */}
            {/* Mobile: this row is replaced by MobileTransportBar (undo/redo,
                time, More: aspect ratio, zoom, text, transition, filter) and the
                clip toolbar (split, duplicate, speed) — see IDELayout. */}
            {!isMobile && (
            <div
                className="h-10 border-b flex items-center px-4 justify-between z-20 shrink-0 overflow-x-auto custom-scrollbar"
                style={{ background: "var(--glass)", borderColor: "var(--line-soft)", WebkitOverflowScrolling: 'touch' }}
            >
                <div className="flex items-center gap-4 shrink-0">
                    <span ref={timeDisplayRef} className="text-xs w-16 text-center studio-mono-label shrink-0" style={{ color: "var(--accent)" }}>0.00s</span>

                    {/* R108 — frame step. The ←/→ shortcut existed and nothing
                        on screen said so, which is the same reason the panel
                        tabs went unnoticed: a feature nobody can see is a
                        feature nobody has. The tooltip names the key. */}
                    <div className="flex items-center shrink-0">
                        <button
                            className="p-1 rounded group transition-colors hover:bg-white/5"
                            title={t('timeline.stepBack')}
                            aria-label={t('timeline.stepBack')}
                            onClick={() => useTimelineStore.getState().stepFrames(-1)}
                        >
                            <ChevronLeft className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                        </button>
                        <button
                            className="p-1 rounded group transition-colors hover:bg-white/5"
                            title={t('timeline.stepForward')}
                            aria-label={t('timeline.stepForward')}
                            onClick={() => useTimelineStore.getState().stepFrames(1)}
                        >
                            <ChevronRight className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                        </button>
                    </div>

                    <div className="h-4 w-px mx-2" style={{ background: "var(--line-soft)" }}></div>
                    {/* Undo / Redo */}
                    <button
                        className="p-1 rounded group transition-colors hover:bg-white/5 disabled:opacity-30 disabled:cursor-not-allowed"
                        title={t('timeline.undo')}
                        disabled={!past?.length}
                        onClick={() => undo()}
                    >
                        <Undo2 className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>
                    <button
                        className="p-1 rounded group transition-colors hover:bg-white/5 disabled:opacity-30 disabled:cursor-not-allowed"
                        title={t('timeline.redo')}
                        disabled={!future?.length}
                        onClick={() => redo()}
                    >
                        <Redo2 className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>
                    {/* Main-track magnet — desktop only (always on for mobile) */}
                    {!isMobile && (
                        <button
                            className={`p-1 rounded group transition-colors hover:bg-white/5 ${mainTrackMagnet ? 'bg-primary/10' : ''}`}
                            title={mainTrackMagnet ? t('timeline.mainTrackMagnetOn') : t('timeline.mainTrackMagnetOff')}
                            aria-pressed={mainTrackMagnet}
                            onClick={() => setMainTrackMagnet(!mainTrackMagnet)}
                        >
                            <Magnet className={`w-3 h-3 ${mainTrackMagnet ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground'}`} />
                        </button>
                    )}
                    <div className="h-4 w-px mx-2" style={{ background: "var(--line-soft)" }}></div>
                    <button
                        className="p-1 rounded relative group transition-colors hover:bg-white/5"
                        title={t('timeline.splitClipShortcut')}
                        onClick={() => {
                            const { activeClipId, tracks, splitClip, currentTime } = useTimelineStore.getState();
                            if (activeClipId) {
                                const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                                if (track) splitClip(track.id, activeClipId, currentTime);
                            }
                        }}
                    >
                        <Scissors className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>

                    <button
                        className="p-1 rounded relative group transition-colors hover:bg-white/5"
                        title={t('timeline.duplicateClipShortcut')}
                        onClick={() => {
                            const { activeClipId, tracks, duplicateClip } = useTimelineStore.getState();
                            if (activeClipId) {
                                const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                                if (track) duplicateClip(track.id, activeClipId);
                            }
                        }}
                    >
                        <Copy className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>

                    <div className="h-4 w-px mx-2" style={{ background: "var(--line-soft)" }}></div>

                    <button
                        className="p-1 rounded relative group transition-colors hover:bg-white/5"
                        title={t('timeline.addTextOverlay')}
                        onClick={() => {
                            useTimelineStore.getState().addTextOverlay(t('timeline.newTextDefault'), 'center', 5, 'default');
                        }}
                    >
                        <Type className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>

                    <div className="relative">
                        <button
                            type="button"
                            ref={transitionsToggleRef}
                            data-transition-toggle="true"
                            onClick={() => setShowTransitionsBox(prev => !prev)}
                            aria-expanded={showTransitionsBox}
                            aria-haspopup="dialog"
                            className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] cursor-pointer transition-colors ${
                                showTransitionsBox
                                    ? 'bg-primary/25 text-primary border border-primary/50'
                                    : 'text-muted-foreground hover:text-foreground hover:bg-white/10'
                            }`}
                            style={{ background: showTransitionsBox ? undefined : "var(--glass-2)", fontFamily: "var(--f-mono)" }}
                            title={t('timeline.transitionBox', 'Toggle Transitions & Effects Box')}
                        >
                            <Wind size={11} className={showTransitionsBox ? 'text-primary' : 'text-muted-foreground'} />
                            <span>{t('timeline.transitions', 'Transitions')}</span>
                        </button>

                        <TransitionBox
                            isOpen={showTransitionsBox}
                            anchorRef={transitionsToggleRef}
                            onClose={() => setShowTransitionsBox(false)}
                        />
                    </div>

                    <button
                        className="p-1 rounded relative group transition-colors hover:bg-white/5"
                        title={t('timeline.addFilterCinematic')}
                        onClick={() => {
                            const { activeClipId, addFilter } = useTimelineStore.getState();
                            if (activeClipId) addFilter(activeClipId, 'cinematic', 0.8);
                        }}
                    >
                        <Palette className="w-3 h-3 text-muted-foreground group-hover:text-primary" />
                    </button>

                    {/* Aspect Ratio Control */}
                    <div className="h-4 w-px mx-2" style={{ background: "var(--line-soft)" }}></div>
                    <select
                        className="text-[10px] text-muted-foreground rounded px-1 py-0.5 border-none outline-none cursor-pointer hover:bg-white/10"
                        style={{ background: "var(--glass-2)", fontFamily: "var(--f-mono)" }}
                        title={t('timeline.aspectRatio')}
                        value={aspectRatio}
                        onChange={(e) => useTimelineStore.getState().setAspectRatio(e.target.value)}
                    >
                        <option value="16:9">16:9</option>
                        <option value="9:16">9:16</option>
                        <option value="1:1">1:1</option>
                        <option value="4:3">4:3</option>
                        <option value="4:5">4:5</option>
                        <option value="21:9">21:9</option>
                    </select>

                    {/* Speed Control */}
                    <div className="h-4 w-px mx-2" style={{ background: "var(--line-soft)" }}></div>
                    <select
                        className="text-[10px] text-muted-foreground rounded px-1 py-0.5 border-none outline-none cursor-pointer hover:bg-white/10"
                        style={{ background: "var(--glass-2)", fontFamily: "var(--f-mono)" }}
                        title={t('timeline.playbackSpeed')}
                        value={(() => {
                            const { activeClipId, tracks } = useTimelineStore.getState();
                            const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                            const clip = track?.clips.find(c => c.id === activeClipId);
                            return clip?.speed || 1.0;
                        })()}
                        onChange={(e) => {
                            const speed = parseFloat(e.target.value);
                            const { activeClipId, tracks, setClipSpeed } = useTimelineStore.getState();
                            if (activeClipId) {
                                const track = tracks.find(t => t.clips.find(c => c.id === activeClipId));
                                if (track) setClipSpeed(track.id, activeClipId, speed);
                            }
                        }}
                    >
                        <option value="0.25">0.25x</option>
                        <option value="0.5">0.5x</option>
                        <option value="1.0">1.0x</option>
                        <option value="1.5">1.5x</option>
                        <option value="2.0">2.0x</option>
                        <option value="4.0">4.0x</option>
                    </select>
                </div>
                <div className="flex items-center gap-2 shrink-0 ml-4">
                    <button onClick={() => setZoomLevel(zoomLevel * 0.8)} className="group"><ZoomOut className="w-3 h-3 text-muted-foreground group-hover:text-foreground" /></button>
                    <div className="w-20 h-1 rounded-full overflow-hidden relative" style={{ background: "var(--glass-2)" }}>
                        <div className="absolute inset-y-0 left-0 bg-primary/50 w-full" style={{ width: '50%' }}></div>
                    </div>
                    <button onClick={() => setZoomLevel(zoomLevel * 1.2)} className="group"><ZoomIn className="w-3 h-3 text-muted-foreground group-hover:text-foreground" /></button>
                </div>
            </div>

            )}


            {/* Tracks Area */}
            <div
                ref={tracksAreaRef}
                className="flex-1 overflow-auto relative custom-scrollbar flex flex-col"
                style={{ WebkitOverflowScrolling: 'touch', touchAction: 'pan-x pan-y' }}
                onMouseDown={handleTracksMouseDown}
                onDragOver={handleAssetDragOver}
                onDragLeave={handleAssetDragLeave}
                onDrop={handleAssetDrop}
                onScroll={() => setShowScrollHint(false)}
                title="Shift-drag on an empty track row to select a time range for a localized edit or captions"
            >
                {/* Scroll hint — fades in briefly when horizontal content overflows */}
                {showScrollHint && (
                    <div
                        className="pointer-events-none absolute right-0 top-6 bottom-0 z-30 flex items-center pr-2"
                        style={{ top: `${timelineHeaderHeight}px`, width: 64, background: 'linear-gradient(to right, transparent, rgba(0,0,0,0.55))' }}
                    >
                        <ChevronsRight
                            className="w-4 h-4 ml-auto animate-pulse"
                            style={{ color: 'var(--accent)', opacity: 0.7 }}
                        />
                    </div>
                )}
                {/* Chapter structure lives above the ruler as timeline metadata,
                    never as a media track or exportable clip. */}
                {hasChapterBand && (
                    <div className="flex shrink-0 sticky top-0 z-20 border-b border-white/10" style={{ height: `${CHAPTER_BAND_H}px`, background: 'var(--bg-2)' }}>
                        <div
                            className="shrink-0 flex items-center px-2 border-r text-[9px] uppercase tracking-[0.12em] font-semibold"
                            style={{ width: `${labelW}px`, color: 'var(--fg-3)', borderColor: 'var(--line-soft)', background: 'var(--bg-2)' }}
                        >
                            Chapters
                        </div>
                        <div className="relative shrink-0 overflow-hidden" style={{ width: `${duration * zoomLevel}px`, minWidth: '100%', height: `${CHAPTER_BAND_H}px` }}>
                            {chapterMarkers.map((marker, index) => {
                                const color = marker.markerColor || '#3B82F6';
                                const start = Math.max(0, Number(marker.start) || 0);
                                const end = Math.min(duration, start + Math.max(0, Number(marker.duration) || 0));
                                const width = Math.max(0, (end - start) * zoomLevel);
                                if (width <= 0) return null;
                                const label = marker.label || marker.name || `Chapter ${index + 1}`;
                                return (
                                    <div
                                        key={marker.id || `chapter-${index}`}
                                        className="group absolute inset-y-0 overflow-hidden border-r border-black/25"
                                        style={{ left: `${start * zoomLevel}px`, width: `${width}px`, backgroundColor: color }}
                                        onMouseDown={event => event.stopPropagation()}
                                    >
                                        <button
                                            type="button"
                                            className="flex h-full w-full items-center px-2 text-[9px] font-semibold uppercase tracking-wide text-white/95 hover:brightness-110 focus-visible:outline focus-visible:outline-1 focus-visible:outline-white"
                                            title={`${label} · ${formatTime(start)}–${formatTime(end)} · Click to jump to chapter`}
                                            aria-label={`Chapter ${label}, ${formatTime(start)} to ${formatTime(end)}. Click to jump to chapter.`}
                                            onClick={() => seek(start)}
                                        >
                                            <span className="truncate">{label}</span>
                                        </button>
                                        {width >= 32 && (
                                            <button
                                                type="button"
                                                className={`absolute right-0.5 top-1/2 -translate-y-1/2 flex h-4 w-4 items-center justify-center rounded-full bg-black/40 text-[11px] leading-none text-white hover:bg-black/70 focus:opacity-100 ${isMobile ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
                                                title={`Delete chapter ${label}`}
                                                aria-label={`Delete chapter ${label}`}
                                                onClick={() => removeClip(marker.trackId, marker.id, { only: true })}
                                            >
                                                ×
                                            </button>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}

                {/* Ruler */}
                <div
                    className="flex h-6 border-b border-white/5 bg-black/20 sticky z-10 shrink-0"
                    style={{ top: hasChapterBand ? `${CHAPTER_BAND_H}px` : '0px' }}
                >
                    <div className="border-r shrink-0" style={{ width: `${labelW}px`, borderColor: "var(--line-soft)", background: "var(--bg-2)" }}></div>
                    <div
                        className="flex-1 relative cursor-pointer"
                        style={{ width: `${duration * zoomLevel}px`, minWidth: '100%', touchAction: 'none' }}
                        onMouseDown={handleRulerMouseDown}
                        onTouchStart={handleRulerTouchStart}
                        onTouchMove={handleRulerTouchMove}
                        onTouchEnd={handleRulerTouchEnd}
                        onTouchCancel={handleRulerTouchEnd}
                    >
                        {/* Ruler ticks */}
                        {Array.from({ length: Math.ceil(duration / 5) }).map((_, i) => (
                            <div key={i} className="absolute top-0 bottom-0 border-l border-white/20 text-[9px] text-muted-foreground pl-1 pt-1 pointer-events-none select-none" style={{ left: `${i * 5 * zoomLevel}px` }}>
                                {formatTime(i * 5)}
                            </div>
                        ))}

                        {/* Beat Markers */}
                        {useTimelineStore.getState().beatMarkers && useTimelineStore.getState().beatMarkers.map((beatTime, idx) => (
                            <div
                                key={`beat-${idx}`}
                                className="absolute bottom-0 h-2 w-px bg-purple-500/80 pointer-events-none"
                                style={{ left: `${beatTime * zoomLevel}px` }}
                                title={t('timeline.beatN', { n: idx + 1 })}
                            />
                        ))}
                    </div>
                </div>

                {/* Vertical Playhead Line — full height, offset by the (responsive) label column width */}
                <div
                    ref={playheadLineRef}
                    className="absolute bottom-0 w-px bg-red-500 z-50 pointer-events-none"
                    style={{ top: `${timelineHeaderHeight}px` }}
                    // No `left` here -- the useLayoutEffect above is the only
                    // writer of this element's position (see its comment).
                />

                <div className="relative min-w-full" style={{ width: `calc(${labelW}px + ${duration * zoomLevel}px)` }}>
                    {(targetFindings || []).map((finding, index) => (
                        <button
                            key={finding.id || `target-${index}`}
                            type="button"
                            className="absolute top-0 bottom-0 z-20 border-x border-amber-300/80 bg-amber-400/10 hover:bg-amber-300/25 cursor-pointer"
                            style={{
                                left: `${labelW + finding.timelineStart * zoomLevel}px`,
                                width: `${Math.max(4, (finding.timelineEnd - finding.timelineStart) * zoomLevel)}px`,
                            }}
                            title={`Review ${finding.label || finding.query || 'visual match'} · ${finding.timelineStart.toFixed(2)}–${finding.timelineEnd.toFixed(2)}s · ${Math.round((Number(finding.confidence) || 0) * 100)}% confidence`}
                            aria-label={`Select visual match ${index + 1}`}
                            onMouseDown={e => e.stopPropagation()}
                            onClick={e => {
                                e.stopPropagation();
                                useTimelineStore.getState().setSelectedTimelineRange({
                                    start: finding.timelineStart,
                                    end: finding.timelineEnd,
                                    text: finding.evidence || finding.query || '',
                                });
                                useTimelineStore.getState().seek(finding.timelineStart);
                            }}
                        />
                    ))}
                    {selectedTimelineRange?.end > selectedTimelineRange?.start && (
                        <div
                            className="absolute top-0 bottom-0 z-30 pointer-events-none border-x border-violet-300/60 bg-violet-400/10"
                            style={{
                                left: `${labelW + selectedTimelineRange.start * zoomLevel}px`,
                                width: `${(selectedTimelineRange.end - selectedTimelineRange.start) * zoomLevel}px`,
                            }}
                            title={`Selected edit range: ${selectedTimelineRange.start.toFixed(2)}s–${selectedTimelineRange.end.toFixed(2)}s`}
                        />
                    )}
                    {/* Playhead handle (diamond) inside track area */}
                    <div
                        ref={playheadHandleRef}
                        className="absolute top-0 bottom-0 w-px bg-red-500 z-50 pointer-events-none"
                        // `left` is NOT set here -- the useLayoutEffect above is
                        // the only writer of it (see its comment). `marginLeft`
                        // stays React-managed: it only changes with the
                        // responsive label width, not every frame, so there is
                        // nothing for the playback loop to race against.
                        style={{ marginLeft: `${labelW}px` }}
                    >
                        <div className="absolute -top-1 -left-1.5 w-3 h-3 bg-red-500 rotate-45 transform shadow-sm"></div>
                    </div>

                    {visibleTracks.map(track => <Track key={track.id} track={track} labelWidth={labelW} compact={isMobile} />)}

                    {/* Rubber-band selection box */}
                    {selBox && (
                        <div
                            className={`absolute z-40 pointer-events-none rounded-sm ${selBox.rangeMode ? 'border border-violet-300/90 bg-violet-400/15' : 'border border-blue-400/80 bg-blue-400/10'}`}
                            style={{
                                left: `${selBox.left}px`,
                                top: `${selBox.top}px`,
                                width: `${selBox.width}px`,
                                height: `${selBox.height}px`,
                            }}
                        />
                    )}
                </div>
                {tracks.length === 0 && (
                    <div className="pointer-events-none absolute left-0 right-0 flex justify-center" style={{ top: `${timelineHeaderHeight + 24}px` }}>
                        <span className="rounded-full border border-white/10 bg-black/30 px-3 py-1.5 text-xs text-white/45">
                            Drop media here to create a timeline track
                        </span>
                    </div>
                )}
                {assetDropPreview !== null && (
                    <div
                        data-testid="asset-drop-indicator"
                        className="pointer-events-none absolute bottom-0 z-[60] w-0.5 bg-cyan-300 shadow-[0_0_8px_rgba(103,232,249,0.9)]"
                        style={{ top: `${timelineHeaderHeight}px`, left: `${labelW + assetDropPreview.time * zoomLevel}px` }}
                    >
                        <span className="absolute -top-1 -left-[3px] h-2 w-2 rounded-full bg-cyan-200 shadow-[0_0_8px_rgba(103,232,249,0.9)]" />
                    </div>
                )}
            </div>
        </div>
    );
};

export default Timeline;
