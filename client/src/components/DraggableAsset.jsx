import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Video, Music, Image as ImageIcon, Trash2, Loader2, Plus, Layers } from 'lucide-react';
import useTimelineStore from '../store/useTimelineStore';
import useDeviceType from '../hooks/useDeviceType';
import { computeProxyPollTimeout } from '../services/proxyService';
import { triggerHint } from './FirstRunHint.jsx';
import { effectiveContentLabel, labelsForType, LOW_CONFIDENCE } from '../utils/assetLabels.js';
import { captureEvent } from '../lib/posthog.js';

const PHASES = ['uploading', 'processing', 'ready'];

// Large-file threshold for showing an ETA hint instead of the generic
// "creating a lightweight preview" copy — 3GB is where computeProxyPollTimeout
// starts adding time beyond its 15-min base, so it's also where the pipeline
// genuinely starts taking meaningfully longer than a typical short clip.
// See CLAUDE.md R36: a 48-min 4K interview with NO size-aware messaging read
// as "stuck" when it was actually just a big file working through a pipeline
// budgeted for everyday clips.
const LARGE_FILE_BYTES_THRESHOLD = 3 * 1024 ** 3;

function formatFileSize(bytes) {
    if (!bytes) return '';
    const gb = bytes / (1024 ** 3);
    if (gb >= 1) return `${gb.toFixed(1)}GB`;
    return `${Math.round(bytes / (1024 ** 2))}MB`;
}

function formatDuration(seconds) {
    if (!seconds) return '';
    const mins = Math.round(seconds / 60);
    return mins > 0 ? `${mins} min` : `${Math.round(seconds)}s`;
}

const ProxyingOverlay = ({ asset }) => {
    const { t } = useTranslation('editor');
    const PHASE_LABELS = { uploading: t('assistant.uploadUploading'), processing: t('assistant.uploadProcessing'), ready: t('assistant.uploadReady') };
    const [showLargeFileMsg, setShowLargeFileMsg] = useState(false);

    useEffect(() => {
        const elapsed = Date.now() - (asset.uploadStartTime || Date.now());
        const remaining = Math.max(0, 10000 - elapsed);
        const t = setTimeout(() => setShowLargeFileMsg(true), remaining);
        return () => clearTimeout(t);
    }, [asset.uploadStartTime]);

    const phase = asset.uploadPhase || 'uploading';
    const phaseIdx = PHASES.indexOf(phase);
    const progress = asset.uploadProgress || 0;

    const fileSize = asset.fileSize || asset.file?.size || 0;
    const isLargeFile = fileSize >= LARGE_FILE_BYTES_THRESHOLD;
    const etaMinutes = isLargeFile ? Math.round(computeProxyPollTimeout(fileSize) / 60000) : 0;

    return (
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none z-10" style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(1px)' }}>
            <div className="flex flex-col items-center gap-2 px-3 py-2.5 rounded-xl w-3/4 max-w-[120px]" style={{ background: 'rgba(0,0,0,0.55)' }}>
                {phase === 'uploading' && typeof asset.uploadProgress === 'number' ? (
                    <div className="w-full flex flex-col gap-1.5 items-center">
                        <span className="text-[10px] font-bold text-white tracking-wide">{progress}%</span>
                        <div className="w-full h-1.5 bg-black/40 rounded-full overflow-hidden border border-white/10">
                            <div className="h-full bg-[var(--accent)] transition-all duration-200" style={{ width: `${progress}%` }} />
                        </div>
                    </div>
                ) : (
                    <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
                )}
                {/* Step dots */}
                <div className="flex items-center gap-1">
                    {PHASES.map((p, i) => (
                        <React.Fragment key={p}>
                            <span className="w-1.5 h-1.5 rounded-full transition-colors" style={{ background: i <= phaseIdx ? 'var(--accent)' : 'rgba(255,255,255,0.2)' }} />
                            {i < PHASES.length - 1 && <span className="w-2 h-px" style={{ background: i < phaseIdx ? 'var(--accent)' : 'rgba(255,255,255,0.15)' }} />}
                        </React.Fragment>
                    ))}
                </div>
                <span className="text-[8px] font-mono uppercase tracking-widest" style={{ color: 'var(--fg-3)' }}>
                    {PHASE_LABELS[phase]}
                </span>
                {showLargeFileMsg && (
                    <span className="text-[7px] text-center leading-tight mt-0.5 px-1" style={{ color: 'var(--fg-4)', maxWidth: 90 }}>
                        {isLargeFile
                            ? t('draggableAsset.largeFileEta', {
                                size: formatFileSize(fileSize),
                                duration: formatDuration(asset.sourceDuration),
                                minutes: etaMinutes,
                            })
                            : t('draggableAsset.creatingLightweightPreview')}
                    </span>
                )}
            </div>
        </div>
    );
};

// Helper to format duration like 1:05
const formatTime = (seconds) => {
    if (!seconds) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
};

/**
 * What this file is (talking clip, b-roll, photo...), as a one-tap correctable
 * chip. A native select, so it works with touch, keyboard and screen readers,
 * and opens the phone's own picker on mobile. Every pointer/drag event stops
 * here, so changing the label never starts a drag or adds the clip.
 */
const AssetLabelChip = ({ asset, compact = false }) => {
    const { t } = useTranslation('editor');
    const transcriptWords = useTimelineStore(state => state.transcriptsByAsset?.[asset.id]);
    const setAssetContentLabel = useTimelineStore(state => state.setAssetContentLabel);
    if (asset.isReference || asset.assistantReference || asset.role === 'reference') return null;

    const current = effectiveContentLabel(asset, { transcriptWords });
    const options = labelsForType(asset.type);
    if (!options.includes(current.label)) options.unshift(current.label);
    const unsure = current.source === 'auto' && current.confidence < LOW_CONFIDENCE;
    const name = t(`draggableAsset.labels.${current.label}`);
    const stop = (e) => e.stopPropagation();

    return (
        <label
            className="relative inline-flex items-center max-w-full"
            title={current.source === 'user' ? t('draggableAsset.labelConfirmed') : t('draggableAsset.labelGuess')}
            onPointerDown={stop} onMouseDown={stop} onClick={stop} onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
            <span
                aria-hidden="true"
                className="truncate rounded-full"
                style={{
                    fontFamily: 'var(--f-sans)', fontSize: compact ? 9 : 10, lineHeight: 1.2,
                    padding: compact ? '1px 6px' : '2px 7px',
                    color: unsure ? 'var(--fg-2)' : 'var(--fg)',
                    background: current.source === 'user'
                        ? 'color-mix(in oklch, oklch(0.66 0.16 268) 22%, transparent)'
                        : 'var(--glass-2, rgba(255,255,255,0.06))',
                    border: unsure ? '1px dashed var(--line, rgba(255,255,255,0.25))' : '1px solid transparent',
                }}
            >
                {name}{unsure ? ' ?' : ''}
            </span>
            <select
                aria-label={t('draggableAsset.labelAria', { label: name })}
                value={current.source === 'user' ? current.label : ''}
                onChange={(e) => {
                    const next = e.target.value || null;
                    captureEvent('asset_label_changed', {
                        asset_type: asset.type || 'unknown',
                        from: current.label, from_source: current.source,
                        to: next || 'auto', guess_confidence: Math.round(current.confidence * 100) / 100,
                    });
                    setAssetContentLabel(asset.id, next);
                }}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            >
                <option value="">{t('draggableAsset.labelAuto')}: {name}</option>
                {options.map(value => (
                    <option key={value} value={value}>{t(`draggableAsset.labels.${value}`)}</option>
                ))}
            </select>
        </label>
    );
};

const DraggableAsset = ({ asset, listView = false, gradientColors = ["#3B5BE4","#5B3BE4"], isActive = false }) => {
    const { t } = useTranslation('editor');
    const { isTouch } = useDeviceType();
    const [addedOverlay, setAddedOverlay] = useState(false);
    const removeAsset = useTimelineStore(state => state.removeAsset);
    const assetTargetFindings = useTimelineStore(state => state.assetTargetFindings);
    const targetMatches = (assetTargetFindings || []).filter(hit => hit.assetId === asset.id);
    const firstMatch = targetMatches[0];
    const matchTime = firstMatch
        ? `${String(Math.floor(firstMatch.sourceStart / 60)).padStart(2, '0')}:${String(Math.floor(firstMatch.sourceStart % 60)).padStart(2, '0')}`
        : '';

    const handleNativeDragStart = (event) => {
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData('application/x-vibed-asset-id', asset.id);
        // text/plain keeps the asset id available in browsers that filter custom MIME types.
        event.dataTransfer.setData('text/plain', asset.id);
    };

    const Icon = asset.type === 'video' ? Video : asset.type === 'audio' ? Music : ImageIcon;
    const dur = asset.sourceDuration || asset.duration || 0;
    const mm = Math.floor(dur / 60).toString().padStart(2, '0');
    const ss = Math.floor(dur % 60).toString().padStart(2, '0');

    if (listView) {
        return (
            <div
                draggable={true}
                onDragStart={handleNativeDragStart}
                style={{ background: isActive ? "color-mix(in oklch, oklch(0.66 0.16 268) 14%, transparent)" : "transparent", cursor: "grab" }}
                className="flex items-center gap-2.5 px-3 py-1.5 mx-1 rounded-md transition-colors hover:bg-[rgba(255,255,255,0.04)] active:cursor-grabbing"
            >
                <div className="w-[22px] h-[22px] rounded-[4px] shrink-0 overflow-hidden flex items-center justify-center" style={{ background: `linear-gradient(135deg, ${gradientColors[0]}, ${gradientColors[1]})` }}>
                    {asset.thumbnail
                        ? <img src={asset.thumbnail} className="w-full h-full object-cover" />
                        : <Icon className="w-3 h-3 text-white opacity-70" />
                    }
                    {asset.isProxying && <Loader2 className="w-3 h-3 text-white animate-spin absolute" />}
                </div>
                <span className="flex-1 truncate" style={{ fontFamily: "var(--f-sans)", fontSize: 12, color: isActive ? "var(--fg)" : "var(--fg-2)" }}>{asset.name}</span>
                <span className="shrink-0 max-w-[45%]"><AssetLabelChip asset={asset} compact /></span>
                <span style={{ fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--fg-4)", flexShrink: 0 }}>{mm}:{ss}</span>
                {targetMatches.length > 0 && (
                    <span title={`${targetMatches.length} visual match(es), first at ${matchTime}`} className="rounded px-1.5 py-0.5 text-[9px] font-medium" style={{ color: '#fcd34d', background: 'rgba(245,158,11,0.14)' }}>
                        {targetMatches.length} match{targetMatches.length === 1 ? '' : 'es'} · {matchTime}
                    </span>
                )}
            </div>
        );
    }

    return (
        <div
            draggable={true}
            onDragStart={handleNativeDragStart}
            onClick={() => {
                if (isTouch && !asset.isProxying) {
                    useTimelineStore.getState().addAssetToTimeline(asset);
                    triggerHint('first_clip');
                    setAddedOverlay(true);
                    setTimeout(() => setAddedOverlay(false), 1000);
                }
            }}
            className="bg-secondary/30 border border-border rounded-md relative group overflow-hidden cursor-grab active:cursor-grabbing hover:border-primary/50 transition-colors"
            title={`${asset.name}${asset.resolution ? ` · ${asset.resolution.w}p` : ''}`}
        >
            <div className="aspect-video relative overflow-hidden">
            {/* Delete Button */}
            {/* FIX: was unconditionally `opacity-0 group-hover:opacity-100` —
                touch devices have no `:hover`, so on mobile this button never
                became visible at all. It still had `pointer-events-auto`, so
                it was technically tappable if you knew the exact invisible
                spot to hit, which is indistinguishable from "delete doesn't
                work". isTouch (already read above via useDeviceType) keeps it
                permanently visible there instead of relying on hover. */}
            <button
                type="button"
                aria-label={t('draggableAsset.deleteAsset')}
                className={`absolute top-1 right-1 z-50 p-1 bg-black/60 hover:bg-red-500/80 rounded-full transition-all scale-90 hover:scale-100 pointer-events-auto cursor-pointer ${isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                    e.stopPropagation();
                    if (confirm(t('draggableAsset.deleteThisAsset'))) removeAsset(asset.id);
                }}
                title={t('draggableAsset.deleteAsset')}
            >
                <Trash2 className="w-3 h-3 text-white" />
            </button>

            {/* R62 — Add as overlay (sticker/logo/graphic). Image assets only:
                the overlay track/compositor pipeline needs a real image file to
                composite (see motion/Compositor.js), so this is offered exactly
                where that requirement is already satisfied. Placed top-left so
                it never collides with the delete button (top-right). */}
            {asset.type === 'image' && !asset.isProxying && (
                <button
                    type="button"
                    aria-label={t('draggableAsset.addAsOverlay')}
                    className={`absolute top-1 left-1 z-50 p-1 bg-black/60 hover:bg-[var(--accent,#00E5FF)] rounded-full transition-all scale-90 hover:scale-100 pointer-events-auto cursor-pointer ${isTouch ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                        e.stopPropagation();
                        useTimelineStore.getState().addOverlayClip(asset);
                        setAddedOverlay(true);
                        setTimeout(() => setAddedOverlay(false), 1000);
                    }}
                    title={t('draggableAsset.addAsOverlay')}
                >
                    <Layers className="w-3 h-3 text-white" />
                </button>
            )}

            {/* Thumbnail Image or Placeholder */}
            {asset.thumbnail ? (
                <img src={asset.thumbnail} alt={asset.name} className="w-full h-full object-cover opacity-80 group-hover:opacity-100 transition-opacity" />
            ) : (
                <div className="absolute inset-0 flex items-center justify-center bg-black/10">
                    <Icon className="w-8 h-8 text-primary opacity-50" />
                </div>
            )}

            {/* Duration stays on the image; technical quality is available on hover. */}
            <div className="absolute top-1 left-1 flex flex-col gap-1 pointer-events-none">
                {dur > 0 && (
                    <span className="bg-black/70 text-white text-[10px] px-1.5 py-0.5 rounded backdrop-blur-sm w-fit font-mono font-medium">
                        {formatTime(dur)}
                    </span>
                )}
            </div>

            {targetMatches.length > 0 && (
                <div className="absolute top-1.5 left-1.5 z-10 rounded px-1.5 py-1 text-[9px] font-semibold shadow" style={{ color: '#fef3c7', background: 'rgba(120,53,15,0.92)' }} title={`${targetMatches.length} visual match(es); first at source ${matchTime}`}>
                    {targetMatches.length} match{targetMatches.length === 1 ? '' : 'es'} · {matchTime}
                </div>
            )}

            {/* Proxying Overlay */}
            {asset.isProxying && (
                <ProxyingOverlay asset={asset} />
            )}

            {/* Hint Overlay (Desktop) / Add Button (Mobile) */}
            {!isTouch && (
                <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center pointer-events-none">
                    <span className="text-[10px] text-white font-medium">{t('draggableAsset.dragToTimeline')}</span>
                </div>
            )}
            
            {isTouch && !asset.isProxying && (
                <div className="absolute inset-0 bg-black/40 opacity-0 active:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                    <Plus className="w-8 h-8 text-white drop-shadow-md" />
                </div>
            )}
            
            {addedOverlay && (
                <div className="absolute inset-0 bg-green-500/80 flex items-center justify-center z-20 transition-all">
                    <span className="text-white text-xs font-bold shadow-sm">{t('draggableAsset.added')}</span>
                </div>
            )}
            </div>
            <div className="px-2 py-1.5 min-w-0" title={`${asset.name}${asset.resolution ? ` · ${asset.resolution.w}p` : ''}`}>
                <p className="text-xs font-medium text-[var(--fg)] truncate leading-tight">{asset.name}</p>
                <div className="mt-1 min-w-0"><AssetLabelChip asset={asset} /></div>
            </div>
        </div>
    );
};

export default DraggableAsset;
