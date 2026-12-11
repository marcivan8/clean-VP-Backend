import React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import useTimelineStore from '../../store/useTimelineStore';
import { getPlayerDimensions } from '../../utils/playerDimensions.js';
import { baseClipScreenBox, screenDeltaToCanvasDelta } from '../../motion/BaseClipGeometry.js';
import ResizeHandle from './ResizeHandle.jsx';

/**
 * R100 — move/resize handles for a BASE video/image clip (the main track),
 * directly on the player screen. Until now only overlay-track clips
 * (GraphicOverlay.jsx) could be dragged or pinch-scaled in the preview; a
 * base clip's `x`/`y`/`scale` were already read by the live renderer
 * (client/src/revideo/project.tsx) but nothing in the UI ever wrote them.
 *
 * Mounted as a DOM sibling positioned `inset-0` over the exact same box as
 * the Revideo <Player> (see IDELayout.jsx), BELOW BlurZoneOverlay/TextOverlay/
 * GraphicOverlay in DOM order so overlay-track clips keep first claim on
 * pointer events — a base clip's drag surface only catches clicks that land
 * outside every overlay clip's own (smaller) box.
 *
 * IMPORTANT unit note (see BaseClipGeometry.js's header): base clips use
 * canvas-PIXEL x/y (centre-anchored), not the 0-100 PERCENT convention
 * overlay clips use — so the drag gesture here converts screen-pixel deltas
 * into canvas-pixel deltas before writing `clip.x`/`clip.y`. The resize
 * handle is unitless (`clip.scale`, same field and same meaning as overlay
 * clips) and needs no conversion — it is the exact same <ResizeHandle/>.
 *
 * R119: resize is now ONLY the four corner handles — the two-finger pinch
 * path that used to also write `clip.scale` here was removed, so a second
 * finger touching the clip no longer does anything. `state.primaryPointerId`
 * pins the drag gesture to whichever pointer started it, so a stray second
 * finger can't yank the drag's start reference out from under it.
 */
const BaseClipOverlay = () => {
    const { t } = useTranslation('editor');
    const containerRef = React.useRef(null);
    const gestureRef = React.useRef({});
    const cropGestureRef = React.useRef({});
    const clipElRefs = React.useRef({});

    const { currentTime, tracks, activeClipId, updateClip, setActiveClip, saveToHistory, aspectRatio } = useTimelineStore(useShallow(state => ({
        currentTime:   state.currentTime,
        tracks:        state.tracks,
        activeClipId:  state.activeClipId,
        updateClip:    state.updateClip,
        setActiveClip: state.setActiveClip,
        saveToHistory: state.saveToHistory,
        aspectRatio:   state.aspectRatio,
    })));

    const dims = getPlayerDimensions(aspectRatio);
    const videoTracks = tracks.filter(t => t.type === 'video');

    const activeClips = videoTracks.flatMap(track =>
        (track.clips || [])
            .filter(clip => (clip.type === 'video' || clip.type === 'image')
                && currentTime >= clip.start && currentTime < clip.start + clip.duration)
            .map(clip => ({ clip, trackId: track.id }))
    );

    // Older versions stored manual side-handle crops in virtualCam, which
    // reframes by zooming. Migrate those custom crops into the new in-place
    // crop mask once so they stop behaving like the scale/zoom tool.
    React.useEffect(() => {
        videoTracks.forEach(track => (track.clips || []).forEach(clip => {
            const legacy = clip.virtualCam;
            if (legacy?.angle !== 'custom' || clip.frameCrop) return;
            const x = Math.max(0, Math.min(1, Number(legacy.cropX) || 0));
            const y = Math.max(0, Math.min(1, Number(legacy.cropY) || 0));
            const width = Math.max(0.05, Math.min(1 - x, Number(legacy.cropW) || 1));
            const height = Math.max(0.05, Math.min(1 - y, Number(legacy.cropH) || 1));
            updateClip(track.id, clip.id, {
                frameCrop: { left: x, right: 1 - x - width, top: y, bottom: 1 - y - height },
                virtualCam: null,
            }, { skipHistory: true });
        }));
    }, [tracks, updateClip]);

    // Hooks above must run on every render; only bail out after them.
    if (videoTracks.length === 0 || activeClips.length === 0) return null;

    const handlePointerDown = (e, clip, trackId) => {
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        setActiveClip(clip.id);

        const gs = gestureRef.current;
        if (!gs[clip.id]) gs[clip.id] = { pointers: {} };
        const state = gs[clip.id];
        state.pointers[e.pointerId] = { clientX: e.clientX, clientY: e.clientY };
        const pointerCount = Object.keys(state.pointers).length;

        if (pointerCount === 1) {
            saveToHistory();
            state.primaryPointerId = e.pointerId;
            state.dragStartX   = e.clientX;
            state.dragStartY   = e.clientY;
            state.initialClipX = Number(clip.x) || 0;
            state.initialClipY = Number(clip.y) || 0;
            state.mode          = 'drag';
            state.trackId       = trackId;
            state.containerRect = containerRef.current?.getBoundingClientRect() || null;
        }
        // A second finger landing on the clip is tracked (so pointerUp's
        // bookkeeping stays correct) but intentionally does nothing else —
        // resize only happens via the corner handles now.
    };

    const handlePointerMove = (e, clip) => {
        e.stopPropagation();
        const gs = gestureRef.current;
        const state = gs[clip.id];
        if (!state || !state.pointers[e.pointerId]) return;
        state.pointers[e.pointerId] = { clientX: e.clientX, clientY: e.clientY };
        // Only the pointer that started the drag drives it — a second
        // finger resting on the clip must not hijack dragStartX/Y.
        if (e.pointerId !== state.primaryPointerId) return;

        if (state.mode === 'drag' && state.containerRect) {
            const { dx, dy } = screenDeltaToCanvasDelta({
                deltaScreenX: e.clientX - state.dragStartX,
                deltaScreenY: e.clientY - state.dragStartY,
                containerRect: state.containerRect,
                canvasWidth: dims.width,
                canvasHeight: dims.height,
            });
            updateClip(state.trackId, clip.id, { x: state.initialClipX + dx, y: state.initialClipY + dy }, { skipHistory: true });
        }
    };

    const handlePointerUp = (e, clip) => {
        e.stopPropagation();
        const gs = gestureRef.current;
        const state = gs[clip.id];
        if (!state) return;
        delete state.pointers[e.pointerId];
        if (Object.keys(state.pointers).length === 0) delete gs[clip.id];
    };

    const handleCropPointerDown = (e, clip, trackId, side, box) => {
        e.stopPropagation();
        e.preventDefault();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer capture is best-effort */ }
        saveToHistory();

        const crop = clip.frameCrop || {};
        const left = Math.max(0, Math.min(0.95, Number(crop.left) || 0));
        const top = Math.max(0, Math.min(0.95, Number(crop.top) || 0));
        const initial = {
            left,
            right: Math.min(Math.max(0, Number(crop.right) || 0), 0.95 - left),
            top,
            bottom: Math.min(Math.max(0, Number(crop.bottom) || 0), 0.95 - top),
        };
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect?.width || !rect?.height) return;
        cropGestureRef.current[clip.id] = {
            pointerId: e.pointerId,
            trackId,
            side,
            startX: e.clientX,
            startY: e.clientY,
            initial,
            rotation: (Number(clip.rotation) || 0) * Math.PI / 180,
            directionX: Number(clip.scaleX ?? clip.scale ?? 1) < 0 ? -1 : 1,
            directionY: Number(clip.scaleY ?? clip.scale ?? 1) < 0 ? -1 : 1,
            baseWidth: Math.max(1, (box.widthPct / 100) * rect.width),
            baseHeight: Math.max(1, (box.heightPct / 100) * rect.height),
        };
    };

    const handleCropPointerMove = (e, clip) => {
        const state = cropGestureRef.current[clip.id];
        if (!state || state.pointerId !== e.pointerId) return;
        e.stopPropagation();

        const screenX = e.clientX - state.startX;
        const screenY = e.clientY - state.startY;
        const localX = (screenX * Math.cos(state.rotation) + screenY * Math.sin(state.rotation)) * state.directionX;
        const localY = (-screenX * Math.sin(state.rotation) + screenY * Math.cos(state.rotation)) * state.directionY;
        const { initial, side, baseWidth, baseHeight } = state;
        const next = { ...initial };
        const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
        const minVisible = 0.05;
        if (side === 'left') next.left = clamp(initial.left + (localX / baseWidth), 0, 1 - initial.right - minVisible);
        else if (side === 'right') next.right = clamp(initial.right - (localX / baseWidth), 0, 1 - initial.left - minVisible);
        else if (side === 'top') next.top = clamp(initial.top + (localY / baseHeight), 0, 1 - initial.bottom - minVisible);
        else if (side === 'bottom') next.bottom = clamp(initial.bottom - (localY / baseHeight), 0, 1 - initial.top - minVisible);

        updateClip(state.trackId, clip.id, {
            frameCrop: next,
        }, { skipHistory: true });
    };

    const handleCropPointerUp = (e, clip) => {
        const state = cropGestureRef.current[clip.id];
        if (!state || state.pointerId !== e.pointerId) return;
        e.stopPropagation();
        delete cropGestureRef.current[clip.id];
    };

    return (
        <div ref={containerRef} className="absolute inset-0 pointer-events-none overflow-hidden z-[1]">
            {activeClips.map(({ clip, trackId }) => {
                const isActive = clip.id === activeClipId;
                const srcW = clip.metadata?.resolution?.w || clip.sourceWidth || dims.width;
                const srcH = clip.metadata?.resolution?.h || clip.sourceHeight || dims.height;
                const baseBox = baseClipScreenBox({
                    clipX: clip.x, clipY: clip.y, scale: clip.scale,
                    scaleX: clip.scaleX, scaleY: clip.scaleY,
                    srcW, srcH, canvasWidth: dims.width, canvasHeight: dims.height,
                });
                const frameCrop = clip.frameCrop || {};
                const cropLeft = Math.max(0, Math.min(0.95, Number(frameCrop.left) || 0));
                const cropRight = Math.min(Math.max(0, Number(frameCrop.right) || 0), 0.95 - cropLeft);
                const cropTop = Math.max(0, Math.min(0.95, Number(frameCrop.top) || 0));
                const cropBottom = Math.min(Math.max(0, Number(frameCrop.bottom) || 0), 0.95 - cropTop);
                const box = {
                    ...baseBox,
                    leftPct: baseBox.leftPct + cropLeft * baseBox.widthPct,
                    topPct: baseBox.topPct + cropTop * baseBox.heightPct,
                    widthPct: baseBox.widthPct * (1 - cropLeft - cropRight),
                    heightPct: baseBox.heightPct * (1 - cropTop - cropBottom),
                };
                const rotation = Number(clip.rotation) || 0;
                const transform = ['translate(-50%, -50%)', rotation ? `rotate(${rotation}deg)` : ''].filter(Boolean).join(' ');
                const setRef = (el) => { if (el) clipElRefs.current[clip.id] = el; else delete clipElRefs.current[clip.id]; };
                const cropSides = [
                    { side: 'left', style: { left: 0, top: '50%', width: 44, height: 44, transform: 'translate(-50%, -50%)', cursor: 'ew-resize' } },
                    { side: 'right', style: { right: 0, top: '50%', width: 44, height: 44, transform: 'translate(50%, -50%)', cursor: 'ew-resize' } },
                    { side: 'top', style: { left: '50%', top: 0, width: 44, height: 44, transform: 'translate(-50%, -50%)', cursor: 'ns-resize' } },
                    { side: 'bottom', style: { left: '50%', bottom: 0, width: 44, height: 44, transform: 'translate(-50%, 50%)', cursor: 'ns-resize' } },
                ];

                return (
                    <div
                        key={clip.id}
                        ref={setRef}
                        onPointerDown={(e) => handlePointerDown(e, clip, trackId)}
                        onPointerMove={(e) => handlePointerMove(e, clip)}
                        onPointerUp={(e) => handlePointerUp(e, clip)}
                        onPointerCancel={(e) => handlePointerUp(e, clip)}
                        className={`absolute select-none origin-center ${isActive ? 'ring-1 ring-primary ring-offset-1 ring-offset-transparent' : ''}`}
                        style={{
                            left: `${box.leftPct}%`,
                            top: `${box.topPct}%`,
                            width: `${box.widthPct}%`,
                            // Explicit axis dimensions keep the interaction
                            // surface aligned with a non-uniformly scaled or
                            // mirrored base clip. There is nothing drawn here:
                            // this is purely the transparent surface over the
                            // Revideo media node underneath.
                            height: `${box.heightPct}%`,
                            transform,
                            pointerEvents: 'auto',
                            touchAction: 'none',
                            cursor: 'move',
                        }}
                    >
                        {isActive && (
                            <>
                                <ResizeHandle
                                    getElement={() => clipElRefs.current[clip.id]}
                                    scale={Number(clip.scale) || 1}
                                    onStart={() => saveToHistory()}
                                    onLive={(s) => updateClip(trackId, clip.id, { scale: s }, { skipHistory: true })}
                                    onCommit={(s) => updateClip(trackId, clip.id, { scale: s }, { skipHistory: true })}
                                />
                                {cropSides.map(({ side, style }) => (
                                    <div
                                        key={`crop-${side}`}
                                        role="slider"
                                        aria-label={t(`player.crop${side[0].toUpperCase()}${side.slice(1)}`, `Crop ${side} edge`)}
                                        aria-valuenow={Math.round((side === 'left' || side === 'right'
                                            ? 1 - cropLeft - cropRight
                                            : 1 - cropTop - cropBottom) * 100)}
                                        aria-valuemin={5}
                                        aria-valuemax={100}
                                        title={t('player.cropHint', `Drag to crop ${side} edge`)}
                                        onPointerDown={(e) => handleCropPointerDown(e, clip, trackId, side, baseBox)}
                                        onPointerMove={(e) => handleCropPointerMove(e, clip)}
                                        onPointerUp={(e) => handleCropPointerUp(e, clip)}
                                        onPointerCancel={(e) => handleCropPointerUp(e, clip)}
                                        style={{
                                            position: 'absolute',
                                            ...style,
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            touchAction: 'none',
                                            pointerEvents: 'auto',
                                            zIndex: 2,
                                        }}
                                    >
                                        <span aria-hidden="true" style={{
                                            width: side === 'left' || side === 'right' ? 5 : 22,
                                            height: side === 'left' || side === 'right' ? 22 : 5,
                                            borderRadius: 999,
                                            background: 'var(--accent, #00E5FF)',
                                            border: '1px solid rgba(255,255,255,0.95)',
                                            boxShadow: '0 1px 5px rgba(0,0,0,0.55)',
                                        }} />
                                    </div>
                                ))}
                            </>
                        )}
                    </div>
                );
            })}
        </div>
    );
};

export default BaseClipOverlay;
