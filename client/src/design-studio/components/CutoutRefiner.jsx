/**
 * CutoutRefiner — R191 Erase / Restore brush for a background-removal cutout.
 *
 * Edits the saved mask (layer.cutoutMask) over the ORIGINAL photo
 * (layer.originalSrc), so a restore stroke can always bring pixels back. The
 * original can be shown faintly underneath to see what to restore. "Auto-fix
 * edges" re-runs the soft-edge pass on the current mask. Apply rebuilds the
 * cutout with the colour fix (maskRefine.decontaminate) and hands back both
 * the new image and the new mask.
 */
import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Eraser, Paintbrush, Undo2, Wand2, X, Loader2, Eye, EyeOff } from 'lucide-react';
import { paintStroke, decontaminate, composeCutout, refineEdges } from '../maskRefine.js';
import { loadPixels, maskToDataUrl, rgbaToDataUrl } from '../imageBackgroundRemoval.js';

const ink = '#0F172A', muted = '#64748B', line = '#E2E8F0', accent = '#0B7C91';
const MAX_UNDO = 8;

export default function CutoutRefiner({ originalSrc, maskSrc, width, height, onApply, onClose }) {
    const canvasRef = useRef(null);
    const photoRef = useRef(null);   // Uint8ClampedArray RGBA
    const alphaRef = useRef(null);   // Float32Array 0..1
    const undoRef = useRef([]);
    const strokeRef = useRef(null);
    const [size, setSize] = useState({ w: width || 0, h: height || 0 });
    const [mode, setMode] = useState('erase');
    const [brush, setBrush] = useState(40);
    const [softness, setSoftness] = useState(40);
    const [ghost, setGhost] = useState(true);
    const [status, setStatus] = useState('loading'); // loading | ready | applying | error
    const [error, setError] = useState('');
    const [canUndo, setCanUndo] = useState(false);

    const draw = useCallback((box = null) => {
        const canvas = canvasRef.current, photo = photoRef.current, alpha = alphaRef.current;
        if (!canvas || !photo || !alpha) return;
        const { w, h } = size;
        const ctx = canvas.getContext('2d');
        const x0 = box ? box.x : 0, y0 = box ? box.y : 0, bw = box ? box.w : w, bh = box ? box.h : h;
        const img = ctx.createImageData(bw, bh);
        const d = img.data;
        for (let y = 0; y < bh; y++) {
            for (let x = 0; x < bw; x++) {
                const gx = x0 + x, gy = y0 + y, i = gy * w + gx, p = i * 4, o = (y * bw + x) * 4;
                // Checkerboard shows what is transparent; the faint original shows what can be restored.
                const check = ((gx >> 4) + (gy >> 4)) & 1 ? 236 : 252;
                const a = alpha[i];
                const under = ghost ? 0.35 : 0;
                for (let c = 0; c < 3; c++) {
                    const bg = check * (1 - under) + photo[p + c] * under;
                    d[o + c] = photo[p + c] * a + bg * (1 - a);
                }
                d[o + 3] = 255;
            }
        }
        ctx.putImageData(img, x0, y0);
    }, [size, ghost]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const probe = await new Promise((resolve, reject) => {
                    const im = new Image(); im.crossOrigin = 'anonymous';
                    im.onload = () => resolve(im); im.onerror = () => reject(new Error('The saved cutout mask could not be loaded.'));
                    im.src = maskSrc;
                });
                const w = width || probe.naturalWidth, h = height || probe.naturalHeight;
                const [photo, maskPx] = await Promise.all([loadPixels(originalSrc, w, h), loadPixels(maskSrc, w, h)]);
                if (cancelled) return;
                const alpha = new Float32Array(w * h);
                for (let i = 0; i < alpha.length; i++) alpha[i] = maskPx[i * 4 + 3] / 255;
                photoRef.current = new Uint8ClampedArray(photo);
                alphaRef.current = alpha;
                setSize({ w, h });
                setStatus('ready');
            } catch (err) {
                if (!cancelled) { setError(err.message || 'The cutout could not be opened.'); setStatus('error'); }
            }
        })();
        return () => { cancelled = true; };
    }, [originalSrc, maskSrc, width, height]);

    useEffect(() => { if (status === 'ready') draw(); }, [status, draw]);

    const pushUndo = () => {
        undoRef.current = [...undoRef.current.slice(-(MAX_UNDO - 1)), Float32Array.from(alphaRef.current)];
        setCanUndo(true);
    };
    const undo = () => {
        const prev = undoRef.current.pop();
        if (!prev) return;
        alphaRef.current = prev;
        setCanUndo(undoRef.current.length > 0);
        draw();
    };

    const toCanvas = (e) => {
        const rect = canvasRef.current.getBoundingClientRect();
        return { x: (e.clientX - rect.left) * (size.w / rect.width), y: (e.clientY - rect.top) * (size.h / rect.height) };
    };
    const brushPx = () => {
        const rect = canvasRef.current?.getBoundingClientRect();
        return rect ? brush * (size.w / rect.width) : brush;
    };
    const paintTo = (pt) => {
        const s = strokeRef.current;
        const pts = s.last ? [s.last, pt] : [pt];
        const box = paintStroke(alphaRef.current, size.w, size.h, pts, { radius: brushPx(), hardness: 1 - softness / 100, mode });
        s.last = pt;
        if (box) draw(box);
    };
    const onPointerDown = (e) => {
        if (status !== 'ready') return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        pushUndo();
        strokeRef.current = { last: null };
        paintTo(toCanvas(e));
    };
    const onPointerMove = (e) => { if (strokeRef.current) paintTo(toCanvas(e)); };
    const onPointerUp = () => { strokeRef.current = null; };

    const autoFix = () => {
        pushUndo();
        alphaRef.current = refineEdges(alphaRef.current, photoRef.current, size.w, size.h);
        draw();
    };

    const apply = async () => {
        setStatus('applying');
        await new Promise(r => setTimeout(r, 30)); // let the spinner paint before the heavy pass
        try {
            const { w, h } = size;
            const colour = decontaminate(photoRef.current, alphaRef.current, w, h);
            const rgba = composeCutout(colour, alphaRef.current, w, h);
            onApply({ dataUrl: rgbaToDataUrl(rgba, w, h), maskDataUrl: maskToDataUrl(alphaRef.current, w, h), width: w, height: h });
        } catch (err) {
            setError(err.message || 'The cutout could not be saved.');
            setStatus('ready');
        }
    };

    useEffect(() => {
        const onKey = (e) => {
            if (e.key === 'Escape') onClose();
            else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
            else if (e.key === '[') setBrush(b => Math.max(4, b - 6));
            else if (e.key === ']') setBrush(b => Math.min(200, b + 6));
            else if (e.key === 'e') setMode('erase');
            else if (e.key === 'r') setMode('restore');
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });

    const tool = (value, Icon, label) => (
        <button type="button" onClick={() => setMode(value)} aria-pressed={mode === value}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 32, padding: '0 12px', borderRadius: 8, fontSize: 12, fontWeight: 650, cursor: 'pointer',
                border: mode === value ? 'none' : `1px solid ${line}`, background: mode === value ? accent : '#FFFFFF', color: mode === value ? '#FFFFFF' : ink }}>
            <Icon size={14} /> {label}
        </button>
    );

    return (
        <div role="dialog" aria-modal="true" aria-label="Refine cutout" style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(15,23,42,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
            <div style={{ background: '#FFFFFF', borderRadius: 14, width: 'min(1100px, 100%)', maxHeight: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 60px rgba(15,23,42,0.35)' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: `1px solid ${line}` }}>
                    <strong style={{ fontSize: 14, color: ink, marginRight: 6 }}>Refine cutout</strong>
                    {tool('erase', Eraser, 'Erase')}
                    {tool('restore', Paintbrush, 'Restore')}
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: muted }}>
                        Size <input type="range" min="4" max="200" value={brush} onChange={e => setBrush(Number(e.target.value))} aria-label="Brush size" style={{ width: 90, accentColor: accent }} />
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: muted }}>
                        Softness <input type="range" min="0" max="100" value={softness} onChange={e => setSoftness(Number(e.target.value))} aria-label="Brush softness" style={{ width: 80, accentColor: accent }} />
                    </label>
                    <button type="button" onClick={() => { setGhost(g => !g); }} aria-pressed={ghost} title="Show the original photo faintly underneath"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 32, padding: '0 10px', borderRadius: 8, border: `1px solid ${line}`, background: '#FFFFFF', color: ink, fontSize: 12, cursor: 'pointer' }}>
                        {ghost ? <Eye size={14} /> : <EyeOff size={14} />} Original
                    </button>
                    <button type="button" onClick={autoFix} disabled={status !== 'ready'} title="Re-run the soft-edge pass on the current mask"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 32, padding: '0 10px', borderRadius: 8, border: `1px solid ${line}`, background: '#FFFFFF', color: ink, fontSize: 12, cursor: 'pointer' }}>
                        <Wand2 size={14} /> Auto-fix edges
                    </button>
                    <button type="button" onClick={undo} disabled={!canUndo} aria-label="Undo stroke" title="Undo (Ctrl/Cmd+Z)"
                        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, border: `1px solid ${line}`, background: '#FFFFFF', color: canUndo ? ink : '#CBD5E1', cursor: canUndo ? 'pointer' : 'not-allowed' }}>
                        <Undo2 size={14} />
                    </button>
                    <span style={{ flex: 1 }} />
                    <button type="button" onClick={onClose} style={{ height: 32, padding: '0 12px', borderRadius: 8, border: `1px solid ${line}`, background: '#FFFFFF', color: ink, fontSize: 12, cursor: 'pointer' }}>Cancel</button>
                    <button type="button" onClick={apply} disabled={status !== 'ready'}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 32, padding: '0 14px', borderRadius: 8, border: 'none', background: accent, color: '#FFFFFF', fontSize: 12, fontWeight: 700, cursor: status === 'ready' ? 'pointer' : 'not-allowed', opacity: status === 'ready' ? 1 : 0.6 }}>
                        {status === 'applying' && <Loader2 size={14} className="animate-spin" />} Apply
                    </button>
                    <button type="button" onClick={onClose} aria-label="Close" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, border: 'none', background: 'transparent', color: muted, cursor: 'pointer' }}><X size={16} /></button>
                </div>
                <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: '#F1F5F9', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
                    {status === 'loading' && <span role="status" style={{ color: muted, fontSize: 13, display: 'inline-flex', gap: 8, alignItems: 'center' }}><Loader2 size={16} className="animate-spin" /> Opening the cutout…</span>}
                    {status === 'error' && <span role="alert" style={{ color: '#B91C1C', fontSize: 13 }}>{error}</span>}
                    <canvas
                        ref={canvasRef}
                        width={size.w || 1}
                        height={size.h || 1}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={onPointerUp}
                        aria-label={`Cutout. Drag to ${mode === 'erase' ? 'erase' : 'restore'}.`}
                        style={{ display: status === 'loading' || status === 'error' ? 'none' : 'block', maxWidth: '100%', maxHeight: 'calc(100vh - 160px)', touchAction: 'none', cursor: 'crosshair', borderRadius: 6, boxShadow: '0 2px 10px rgba(15,23,42,0.12)' }}
                    />
                </div>
                <p style={{ margin: 0, padding: '8px 14px', fontSize: 11, color: muted, borderTop: `1px solid ${line}` }}>
                    E: erase · R: restore · [ and ]: brush size · Ctrl/Cmd+Z: undo. Changes apply only to this image; your original photo is kept.
                </p>
            </div>
        </div>
    );
}
