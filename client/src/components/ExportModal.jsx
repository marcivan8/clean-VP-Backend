import React, { useState, useEffect, useCallback } from 'react';
import {
    X, Film, Download, Tv2, Smartphone, Youtube,
    Clapperboard, CheckCircle2, Loader2, AlertCircle,
    ArrowRight, Music2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PLATFORMS, RESOLUTIONS, QUALITY_PROFILES } from './exportPresets.js';
import { useAudioEngine } from '../hooks/useAudioEngine.js';
import ExportPublish from './ExportPublish.jsx';
import { exportFilenameStem, resolveExportFilename } from './exportFilename.js';
import useTimelineStore from '../store/useTimelineStore.js';

// ─── Data ─────────────────────────────────────────────────────────────────────


// ONE render pipeline: jobs/exportProcessor.js via BullMQ.
// The "cinematic" Revideo/Lambda engine was removed — it never applied the
// colour grade (R55) or the multicam crop (R14), and required AWS credentials,
// a font layer and a webhook to be configured before it rendered anything at
// all. See CLAUDE.md R56. The array is kept so a second engine can be added
// back without restructuring the modal.
const RENDER_ENGINES = [
    { id: 'ffmpeg',  labelKey: 'exportModal.engineStandard',  subKey: 'exportModal.engineFastStable' },
];

const AUDIO_FORMATS = [
    { value: 'mp3', label: 'MP3', hintKey: 'audioFormatHintMp3' },
    { value: 'wav', label: 'WAV', hintKey: 'audioFormatHintWav' },
    { value: 'm4a', label: 'M4A', hintKey: 'audioFormatHintM4a' },
    { value: 'aac', label: 'AAC', hintKey: 'audioFormatHintAac' },
];

const AUDIO_BITRATES = ['128k', '192k', '256k', '320k'];

// ─── Vibed logo mark (waveform bars, cyan→violet) ────────────────────────────

const VibedMark = ({ size = 20 }) => (
    <svg width={size} height={size} viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
        <rect x="2.5"  y="15"   width="7" height="70" rx="3.5" fill="#00E5FF" />
        <rect x="13.5" y="25"   width="7" height="50" rx="3.5" fill="#17CDFB" />
        <rect x="24.5" y="33"   width="7" height="34" rx="3.5" fill="#2EB5F7" />
        <rect x="35.5" y="39.5" width="7" height="21" rx="3.5" fill="#459DF3" />
        <rect x="46.5" y="43"   width="7" height="14" rx="3.5" fill="#5B85EF" />
        <rect x="57.5" y="39.5" width="7" height="21" rx="3.5" fill="#726DEB" />
        <rect x="68.5" y="33"   width="7" height="34" rx="3.5" fill="#8855E7" />
        <rect x="79.5" y="25"   width="7" height="50" rx="3.5" fill="#9F3DE3" />
        <rect x="90.5" y="15"   width="7" height="70" rx="3.5" fill="#8A2BE2" />
    </svg>
);

// ─── Atoms ────────────────────────────────────────────────────────────────────

/** Mono eyebrow label */
const Label = ({ children }) => (
    <p style={{
        fontFamily: 'var(--f-mono)',
        fontSize: 10,
        letterSpacing: '0.16em',
        textTransform: 'uppercase',
        color: 'var(--fg-4)',
        margin: 0,
    }}>
        {children}
    </p>
);

/** Thin separator */
const Sep = () => (
    <div style={{ height: 1, background: 'var(--line)', margin: '0 -24px' }} />
);

// ─── Main component ───────────────────────────────────────────────────────────

const ExportModal = ({ isOpen, onClose, onExport, onMakeThumbnail, isExporting, progress: exportProgress, exportResult, exportError, onSaveEditingHabits, initialFormat, initialResolution }) => {
    const { t } = useTranslation('editor');
    const projectName = useTimelineStore(state => state.projectName);
    const aspectRatio = useTimelineStore(state => state.aspectRatio);
    const [activeTab, setActiveTab] = useState('video');
    const [settings, setSettings]   = useState({ platform: null, resolution: '1080p', fps: 30, format: initialFormat || 'mp4', quality: 'high', engine: 'ffmpeg' });
    const [step, setStep]           = useState('configure');
    const [progress, setProgress]   = useState(0);
    const [habitSaveState, setHabitSaveState] = useState('idle'); // idle | saving | saved | error
    const [exportName, setExportName] = useState('');

    useEffect(() => {
        let platform = null;
        if (String(aspectRatio || '').replaceAll(' ', '') === '9:16') {
            try {
                const remembered = localStorage.getItem('vibed_export_vertical_platform');
                platform = ['tiktok', 'reels', 'shorts'].includes(remembered) ? remembered : 'tiktok';
            } catch { platform = 'tiktok'; }
        }
        setSettings(s => ({ ...s, platform, ...(initialFormat ? { format: initialFormat } : {}), ...(initialResolution ? { resolution: initialResolution } : {}) }));
    }, [initialFormat, initialResolution, aspectRatio, isOpen]);

    // Audio export tab state
    const { exportAudio } = useAudioEngine();
    const [audioFormat,    setAudioFormat]    = useState('mp3');
    const [audioBitrate,   setAudioBitrate]   = useState('192k');
    const [audioNormalize, setAudioNormalize] = useState(false);
    const [audioTrimStart, setAudioTrimStart] = useState('');
    const [audioTrimEnd,   setAudioTrimEnd]   = useState('');
    const [audioStatus,    setAudioStatus]    = useState('idle'); // idle | exporting | done | error
    const [audioError,     setAudioError]     = useState('');

    const handleAudioExport = useCallback(async () => {
        setAudioStatus('exporting');
        setAudioError('');
        try {
            await exportAudio({
                format:    audioFormat,
                bitrate:   audioBitrate,
                normalize: audioNormalize,
                trimStart: audioTrimStart ? Number(audioTrimStart) : undefined,
                trimEnd:   audioTrimEnd   ? Number(audioTrimEnd)   : undefined,
            });
            setAudioStatus('done');
        } catch (e) {
            console.error('[ExportModal] audio export error:', e.message);
            setAudioError(e.message);
            setAudioStatus('error');
        }
    }, [exportAudio, audioFormat, audioBitrate, audioNormalize, audioTrimStart, audioTrimEnd]);

    useEffect(() => {
        if (isExporting) setStep('exporting');
        if (Number.isFinite(Number(exportProgress))) {
            setProgress(Math.max(0, Math.min(100, Math.round(Number(exportProgress)))));
        }
    }, [isExporting, exportProgress]);

    useEffect(() => {
        if (exportResult) {
            setStep('done');
            setProgress(100);
            setHabitSaveState('idle');
            const projectStem = projectName && projectName !== 'Untitled Project' ? exportFilenameStem(projectName) : '';
            setExportName(projectStem || exportFilenameStem(exportResult.filename));
        }
    }, [exportResult, projectName]);
    useEffect(() => { if (exportError)  { setStep('error'); } }, [exportError]);

    if (!isOpen) return null;

    const selectedPlatform = PLATFORMS.find(p => p.id === settings.platform);

    const handleClose = () => {
        setStep('configure'); setProgress(0);
        setAudioStatus('idle'); setAudioError('');
        onClose();
    };


    // ── Shared styles ──────────────────────────────────────────────────────────

    const overlay = {
        // Keep the export flow above the editor chrome. The player controls
        // and timeline playhead use z-index 60, which otherwise painted over
        // this dialog and obscured its resolution and export controls.
        position: 'fixed', inset: 0, zIndex: 2000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        // The export flow should feel separate from the editor. An opaque
        // scrim keeps the timeline and player out of view while exporting.
        background: 'rgba(7,8,10,0.98)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
    };

    const modal = {
        width: '100%', maxWidth: 488,
        background: 'var(--bg-2)',
        border: '0.5px solid var(--glass-stroke)',
        borderRadius: 'var(--r-xl)',
        boxShadow: '0 40px 80px -20px rgba(0,0,0,0.8), 0 0 0 0.5px rgba(255,255,255,0.04) inset',
        overflow: 'hidden',
        display: 'flex', flexDirection: 'column',
        maxHeight: '90vh',
    };

    const selCard = (active) => ({
        padding: '12px 14px',
        borderRadius: 'var(--r-md)',
        border: active ? '0.5px solid var(--accent)' : '0.5px solid var(--line)',
        background: active
            ? 'color-mix(in oklch, var(--accent) 12%, transparent)'
            : 'var(--glass)',
        cursor: 'pointer',
        transition: 'all 0.15s ease',
        boxShadow: active ? '0 0 16px -4px color-mix(in oklch, var(--accent) 30%, transparent)' : 'none',
        textAlign: 'left',
        display: 'flex', flexDirection: 'column', gap: 4,
    });

    const pill = (active) => ({
        flex: 1, padding: '8px 0',
        borderRadius: 'var(--r-sm)',
        border: active ? '0.5px solid var(--accent)' : '0.5px solid transparent',
        background: active ? 'color-mix(in oklch, var(--accent) 14%, transparent)' : 'transparent',
        color: active ? 'var(--fg)' : 'var(--fg-4)',
        fontFamily: 'var(--f-mono)', fontSize: 11, fontWeight: 500,
        letterSpacing: '0.02em', textAlign: 'center', cursor: 'pointer',
        transition: 'all 0.12s ease',
    });

    // ── Render ─────────────────────────────────────────────────────────────────

    return (
        <div style={overlay}>
            <div style={modal}>

                {/* ── Header ── */}
                <div style={{ padding: '20px 24px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <VibedMark size={22} />
                        <div>
                            <p style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--fg)', letterSpacing: '-0.01em' }}>
                                {t('exportModal.header')}
                            </p>
                            <Label>{t('exportModal.headerSub')}</Label>
                        </div>
                    </div>
                    <button
                        onClick={handleClose}
                        style={{
                            width: 30, height: 30, borderRadius: 'var(--r-sm)',
                            border: '0.5px solid var(--line)',
                            background: 'var(--glass)',
                            color: 'var(--fg-3)',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            cursor: 'pointer', transition: 'all 0.12s ease',
                        }}
                        onMouseEnter={e => { e.currentTarget.style.color = 'var(--fg)'; e.currentTarget.style.background = 'var(--glass-2)'; }}
                        onMouseLeave={e => { e.currentTarget.style.color = 'var(--fg-3)'; e.currentTarget.style.background = 'var(--glass)'; }}
                    >
                        <X size={14} />
                    </button>
                </div>

                <Sep />

                {/* ── Tab switcher ── */}
                <div style={{ display: 'flex', gap: 2, padding: '8px 24px 0', background: 'var(--bg-2)' }}>
                    {[
                        { id: 'video', icon: Film,    label: t('exportModal.tabVideo') },
                        { id: 'audio', icon: Music2,  label: t('exportModal.tabAudio') },
                    ].map(tab => {
                        const active = activeTab === tab.id;
                        const Icon = tab.icon;
                        return (
                            <button
                                key={tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 6,
                                    padding: '8px 14px',
                                    borderRadius: 'var(--r-sm) var(--r-sm) 0 0',
                                    border: active ? '0.5px solid var(--line)' : '0.5px solid transparent',
                                    borderBottom: active ? '0.5px solid var(--bg-3)' : '0.5px solid transparent',
                                    background: active ? 'var(--bg-3)' : 'transparent',
                                    color: active ? 'var(--fg)' : 'var(--fg-4)',
                                    fontSize: 12, fontWeight: 500,
                                    letterSpacing: '-0.005em',
                                    cursor: 'pointer',
                                    transition: 'all 0.12s ease',
                                    marginBottom: -1,
                                }}
                            >
                                <Icon size={12} />
                                {tab.label}
                            </button>
                        );
                    })}
                </div>

                {/* ── Body ── */}
                <div style={{ background: 'var(--bg-3)', flex: 1, overflowY: 'auto', borderTop: '0.5px solid var(--line)' }}>

                    {/* ════ VIDEO TAB ════ */}
                    {activeTab === 'video' && (

                        <>
                        {/* Configure */}
                        {step === 'configure' && (
                            <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 22 }}>

                                {/* Platform */}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                    <Label>{t('exportModal.labelPlatform')}</Label>
                                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                                        {PLATFORMS.map(pl => {
                                            const Icon = pl.icon;
                                            const active = settings.platform === pl.id;
                                            return (
                                                <button
                                                    key={pl.id}
                                                    onClick={() => {
                                                        const next = pl.id === settings.platform ? null : pl.id;
                                                        if (next && ['tiktok', 'reels', 'shorts'].includes(next)) {
                                                            try { localStorage.setItem('vibed_export_vertical_platform', next); } catch { /* preference is optional */ }
                                                        }
                                                        setSettings(s => ({ ...s, platform: next, fps: pl.fps }));
                                                    }}
                                                    style={selCard(active)}
                                                >
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                                        <Icon size={14} style={{ color: active ? 'var(--accent)' : 'var(--fg-3)', flexShrink: 0 }} />
                                                        <span style={{ fontSize: 13, fontWeight: 600, color: active ? 'var(--fg)' : 'var(--fg-2)', letterSpacing: '-0.005em' }}>
                                                            {pl.label}
                                                        </span>
                                                    </div>
                                                    <p style={{ margin: 0, fontFamily: 'var(--f-mono)', fontSize: 10, color: active ? 'var(--fg-3)' : 'var(--fg-4)', letterSpacing: '0.04em' }}>
                                                        {pl.ar} · {pl.fps}fps
                                                    </p>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                <details style={{ border: '0.5px solid var(--line)', borderRadius: 'var(--r-md)', background: 'var(--glass)', padding: '10px 12px' }}>
                                    <summary style={{ cursor: 'pointer', color: 'var(--fg-2)', fontSize: 12, fontWeight: 600, listStyle: 'none' }}>{t('exportModal.advancedSettings', 'Advanced settings')}</summary>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 18, paddingTop: 16 }}>
                                {/* Resolution — only when no platform preset */}
                                {!settings.platform && (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                        <Label>{t('exportModal.labelResolution')}</Label>
                                        <div style={{
                                            display: 'flex', gap: 2,
                                            background: 'var(--glass)',
                                            border: '0.5px solid var(--line)',
                                            borderRadius: 'var(--r-sm)',
                                            padding: 3,
                                        }}>
                                            {RESOLUTIONS.map(r => (
                                                <button
                                                    key={r.id}
                                                    onClick={() => setSettings(s => ({ ...s, resolution: r.id }))}
                                                    style={pill(settings.resolution === r.id)}
                                                >
                                                    <div style={{ fontWeight: 600, fontSize: 11 }}>{r.label}</div>
                                                    <div style={{ fontSize: 9, opacity: 0.6 }}>{r.sub}</div>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {/* Quality */}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                    <Label>{t('exportModal.labelQuality')}</Label>
                                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                                        {QUALITY_PROFILES.map(q => {
                                            const active = settings.quality === q.id;
                                            return (
                                                <button
                                                    key={q.id}
                                                    onClick={() => setSettings(s => ({ ...s, quality: q.id }))}
                                                    style={selCard(active)}
                                                >
                                                    <span style={{ fontSize: 13, fontWeight: 600, color: active ? 'var(--fg)' : 'var(--fg-2)' }}>
                                                        {t(q.labelKey)}
                                                    </span>
                                                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: active ? 'color-mix(in oklch, var(--accent) 80%, var(--fg-3))' : 'var(--fg-4)', letterSpacing: '0.02em' }}>
                                                        {q.bitrate}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* Render Engine */}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                    <Label>{t('exportModal.renderEngine')}</Label>
                                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                                        {RENDER_ENGINES.map(eng => {
                                            const active = settings.engine === eng.id;
                                            return (
                                                <button
                                                    key={eng.id}
                                                    onClick={() => setSettings(s => ({ ...s, engine: eng.id }))}
                                                    style={selCard(active)}
                                                >
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                                        <span style={{ fontSize: 13, fontWeight: 600, color: active ? 'var(--fg)' : 'var(--fg-2)', letterSpacing: '-0.005em' }}>
                                                            {t(eng.labelKey)}
                                                        </span>
                                                        {eng.beta && (
                                                            <span style={{
                                                                fontFamily: 'var(--f-mono)', fontSize: 9, fontWeight: 700,
                                                                letterSpacing: '0.06em', padding: '1px 5px', borderRadius: 4,
                                                                background: 'color-mix(in oklch, var(--accent) 14%, transparent)',
                                                                border: '0.5px solid color-mix(in oklch, var(--accent) 28%, transparent)',
                                                                color: 'var(--accent)',
                                                            }}>
                                                                {t('exportModal.beta')}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <p style={{ margin: 0, fontFamily: 'var(--f-mono)', fontSize: 10, color: active ? 'var(--fg-3)' : 'var(--fg-4)', letterSpacing: '0.04em' }}>
                                                        {t(eng.subKey)}
                                                    </p>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* FPS / Format — compact row */}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                        <Label>{t('exportModal.labelFrameRate')}</Label>
                                        <div style={{
                                            display: 'flex', gap: 2,
                                            background: 'var(--glass)',
                                            border: '0.5px solid var(--line)',
                                            borderRadius: 'var(--r-sm)',
                                            padding: 3,
                                            opacity: settings.platform ? 0.4 : 1,
                                            pointerEvents: settings.platform ? 'none' : 'auto',
                                        }}>
                                            {[24, 30, 60].map(fps => (
                                                <button key={fps} onClick={() => setSettings(s => ({ ...s, fps }))} style={pill(settings.fps === fps)}>
                                                    {fps}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                        <Label>{t('exportModal.labelFormat')}</Label>
                                        {/* Two labelled rows of three: the six formats used to share one
                                            row at half the modal's width, which wrapped every label. */}
                                        {[
                                            { key: 'video', label: t('exportModal.formatGroupVideo', 'Video'), items: [['mp4', 'MP4'], ['webm', 'WebM'], ['png-sequence', t('exportModal.formatPngSequence', 'PNG sequence')]] },
                                            { key: 'alpha', label: t('exportModal.formatGroupAlpha', 'Transparent (graphics and captions only)'), items: [['transparent-png-sequence', 'Alpha PNG'], ['transparent-mov', 'Alpha MOV'], ['transparent-webm', 'Alpha WebM']] },
                                        ].map(group => (
                                            <div key={group.key} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                                                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9.5, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--fg-4)' }}>{group.label}</span>
                                                <div role="radiogroup" aria-label={group.label} style={{
                                                    display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 2,
                                                    background: 'var(--glass)',
                                                    border: '0.5px solid var(--line)',
                                                    borderRadius: 'var(--r-sm)',
                                                    padding: 3,
                                                }}>
                                                    {group.items.map(([fmt, label]) => (
                                                        <button key={fmt} role="radio" aria-checked={settings.format === fmt} onClick={() => setSettings(s => ({ ...s, format: fmt }))} style={{ ...pill(settings.format === fmt), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', padding: '8px 4px' }}>
                                                            {label}
                                                        </button>
                                                    ))}
                                                </div>
                                            </div>
                                        ))}
                                        {['transparent-png-sequence', 'transparent-mov', 'transparent-webm'].includes(settings.format) && (
                                            <p style={{ margin: 0, fontSize: 10, lineHeight: 1.4, color: 'var(--fg-3)' }}>
                                                {settings.format === 'transparent-mov'
                                                    ? 'Exports overlay layers and captions as transparent ProRes 4444 video. The footage base and audio are excluded.'
                                                    : settings.format === 'transparent-webm'
                                                    ? 'Exports overlay layers and captions as transparent VP9 WebM video. The footage base and audio are excluded.'
                                                    : 'Exports overlay layers and captions as transparent PNG frames. The footage base and audio are excluded.'}
                                            </p>
                                        )}
                                    </div>
                                </div>

                                    </div>
                                </details>

                                {/* CTA */}
                                <button
                                    onClick={() => { setProgress(0); onExport(settings); }}
                                    disabled={isExporting}
                                    className="vl-action-primary"
                                    style={{ position: 'sticky', bottom: 0, zIndex: 2, width: 'calc(100% + 48px)', margin: '8px -24px 0', minHeight: 54, padding: '0 16px', fontSize: 13, gap: 8, boxShadow: '0 -10px 24px rgba(0,0,0,.2)' }}
                                >
                                    <Download size={14} />
                                    {['transparent-png-sequence', 'transparent-mov', 'transparent-webm'].includes(settings.format) ? 'Export graphics' : selectedPlatform ? t('exportModal.exportFor', { platform: selectedPlatform.label }) : t('exportModal.exportVideo')}
                                    <ArrowRight size={13} style={{ opacity: 0.6 }} />
                                </button>
                            </div>
                        )}

                        {/* Exporting */}
                        {step === 'exporting' && (
                            <div style={{ padding: '52px 32px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 24 }}>
                                {/* Spinner with glow */}
                                <div style={{ position: 'relative', width: 64, height: 64, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <div style={{
                                        position: 'absolute', inset: 0, borderRadius: '50%',
                                        background: 'color-mix(in oklch, var(--accent) 15%, transparent)',
                                        boxShadow: '0 0 32px color-mix(in oklch, var(--accent) 30%, transparent)',
                                    }} />
                                    <Loader2 size={28} style={{ color: 'var(--accent)', animation: 'spin 1s linear infinite', position: 'relative' }} />
                                </div>

                                <div style={{ textAlign: 'center' }}>
                                    <p style={{ margin: '0 0 4px', fontSize: 15, fontWeight: 600, color: 'var(--fg)', letterSpacing: '-0.01em' }}>
                                        {t('exportModal.rendering')}
                                    </p>
                                    <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-4)', fontFamily: 'var(--f-mono)' }}>
                                        {t('exportModal.renderingSub')}
                                    </p>
                                </div>

                                {/* Progress bar */}
                                <div style={{ width: '100%', maxWidth: 280 }}>
                                    <div style={{
                                        height: 3, width: '100%',
                                        background: 'var(--glass)',
                                        borderRadius: 99, overflow: 'hidden',
                                    }}>
                                        <div style={{
                                            height: '100%',
                                            width: `${progress}%`,
                                            background: 'linear-gradient(90deg, var(--accent), var(--violet))',
                                            borderRadius: 99,
                                            transition: 'width 0.4s ease',
                                            boxShadow: '0 0 8px var(--accent)',
                                        }} />
                                    </div>
                                    <p style={{ margin: '8px 0 0', textAlign: 'center', fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--fg-4)' }}>
                                        {progress}%
                                    </p>
                                </div>
                            </div>
                        )}

                        {/* Done */}
                        {step === 'done' && exportResult && (
                            <div style={{ padding: '36px 24px 28px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20 }}>
                                <video
                                    src={exportResult.url}
                                    controls
                                    playsInline
                                    preload="metadata"
                                    aria-label="Preview exported video"
                                    style={{ width: '100%', maxHeight: '34vh', minHeight: 150, objectFit: 'contain', borderRadius: 'var(--r-md)', border: '0.5px solid var(--line)', background: '#050608' }}
                                />
                                {/* Success badge */}
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
                                    <div style={{
                                        width: 52, height: 52, borderRadius: '50%',
                                        background: 'color-mix(in srgb, #00c97a 12%, transparent)',
                                        border: '0.5px solid color-mix(in srgb, #00c97a 30%, transparent)',
                                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                                        boxShadow: '0 0 24px color-mix(in srgb, #00c97a 20%, transparent)',
                                    }}>
                                        <CheckCircle2 size={24} style={{ color: '#00c97a' }} />
                                    </div>
                                    <div style={{ textAlign: 'center' }}>
                                        <p style={{ margin: '0 0 2px', fontSize: 15, fontWeight: 600, color: 'var(--fg)', letterSpacing: '-0.01em' }}>
                                            {t('exportModal.renderComplete')}
                                        </p>
                                        <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-4)', fontFamily: 'var(--f-mono)' }}>
                                            {exportResult.metadata?.resolution} · {exportResult.metadata?.sizeMB} MB
                                        </p>
                                    </div>
                                </div>

                                {/* Metadata grid */}
                                <div style={{
                                    width: '100%',
                                    background: 'var(--glass)',
                                    border: '0.5px solid var(--line)',
                                    borderRadius: 'var(--r-md)',
                                    padding: '14px 16px',
                                    display: 'grid', gridTemplateColumns: '1fr 1fr',
                                    gap: '10px 24px',
                                }}>
                                    {[
                                        { k: t('exportModal.metaCodec'),    v: exportResult.metadata?.codec || 'H.264' },
                                        { k: t('exportModal.metaSize'),     v: `${exportResult.metadata?.sizeMB || '?'} MB` },
                                        { k: t('exportModal.metaClips'),    v: exportResult.metadata?.segments ?? '—' },
                                        { k: t('exportModal.metaPlatform'), v: exportResult.metadata?.platform || t('exportModal.metaCustom') },
                                    ].map(({ k, v }) => (
                                        <div key={k}>
                                            <p style={{ margin: '0 0 2px', fontFamily: 'var(--f-mono)', fontSize: 9, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--fg-4)' }}>{k}</p>
                                            <p style={{ margin: 0, fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--fg-2)' }}>{v}</p>
                                        </div>
                                    ))}
                                </div>

                                <label style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 7 }}>
                                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--fg-4)' }}>Video file name</span>
                                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', borderRadius: 'var(--r-md)', border: '0.5px solid var(--line)', background: 'var(--glass)' }}>
                                        <input
                                            type="text"
                                            value={exportName}
                                            onChange={event => setExportName(event.target.value)}
                                            aria-label="Export file name"
                                            maxLength={120}
                                            style={{ width: '100%', minWidth: 0, height: 42, border: 0, outline: 0, background: 'transparent', color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 13 }}
                                        />
                                        <span style={{ flex: 'none', fontFamily: 'var(--f-mono)', fontSize: 12, color: 'var(--fg-3)' }}>.{(exportResult.filename?.match(/\.([a-z0-9]{2,5})$/i)?.[1] || settings.format || 'mp4').toLowerCase()}</span>
                                    </span>
                                </label>

                                <label style={{
                                    width: '100%', display: 'flex', alignItems: 'center', gap: 9,
                                    padding: '10px 12px', borderRadius: 'var(--r-md)',
                                    border: '0.5px solid var(--line)', background: 'var(--glass)',
                                    color: 'var(--fg-2)', fontSize: 12, cursor: habitSaveState === 'saving' || habitSaveState === 'saved' ? 'default' : 'pointer',
                                }}>
                                    <input
                                        type="checkbox"
                                        checked={habitSaveState === 'saving' || habitSaveState === 'saved'}
                                        disabled={habitSaveState === 'saving' || habitSaveState === 'saved'}
                                        onChange={async (event) => {
                                            if (!event.target.checked || !onSaveEditingHabits) return;
                                            setHabitSaveState('saving');
                                            try {
                                                await onSaveEditingHabits();
                                                setHabitSaveState('saved');
                                            } catch (err) {
                                                console.warn('[ExportModal] habit save failed:', err.message);
                                                setHabitSaveState('error');
                                            }
                                        }}
                                        style={{ accentColor: 'var(--accent)', width: 14, height: 14, margin: 0 }}
                                    />
                                    <span style={{ flex: 1 }}>
                                        {habitSaveState === 'saved' ? t('exportModal.habitsSaved')
                                            : habitSaveState === 'saving' ? t('exportModal.savingHabits')
                                                : habitSaveState === 'error' ? t('exportModal.habitSaveError')
                                                    : t('exportModal.saveEditingHabits')}
                                    </span>
                                </label>

                                {/* FIX: exportResult.{captionWarning,compositorWarning,
                                    captionProgramWarning,revideoWarning} were already
                                    computed server-side (jobs/exportProcessor.js) but
                                    got dropped on the client before reaching this
                                    component — see IDELayout.jsx's handleFfmpegExport/
                                    handleExportConfirm fix. Without this banner, a
                                    render that shipped without its captions/overlays/
                                    motion still showed the plain green "complete" state
                                    above with no way to tell anything was missing.
                                    revideoWarning means captions are missing entirely;
                                    the others mean "rendered, but degraded" — worded
                                    accordingly rather than lumped together. */}
                                {(exportResult.audioWarning || exportResult.revideoWarning || exportResult.captionWarning || exportResult.compositorWarning || exportResult.transitionWarning || exportResult.captionProgramWarning || exportResult.cameraMotionWarning || exportResult.clipWarning || exportResult.effectWarning) && (
                                    <div style={{
                                        width: '100%',
                                        background: 'color-mix(in srgb, #f5a623 10%, transparent)',
                                        border: '0.5px solid color-mix(in srgb, #f5a623 32%, transparent)',
                                        borderRadius: 'var(--r-md)',
                                        padding: '12px 14px',
                                        display: 'flex', flexDirection: 'column', gap: 6,
                                    }}>
                                        {[
                                            exportResult.audioWarning && { text: exportResult.audioWarning },
                                            exportResult.revideoWarning && { text: exportResult.revideoWarning, missing: true },
                                            exportResult.captionWarning && { text: exportResult.captionWarning },
                                            exportResult.compositorWarning && { text: exportResult.compositorWarning },
                                            exportResult.transitionWarning && { text: exportResult.transitionWarning },
                                            exportResult.captionProgramWarning && { text: exportResult.captionProgramWarning },
                                            exportResult.cameraMotionWarning && { text: exportResult.cameraMotionWarning },
                                            exportResult.clipWarning && { text: exportResult.clipWarning },
                                            exportResult.effectWarning && { text: exportResult.effectWarning },
                                        ].filter(Boolean).map((w, i) => (
                                            <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                                                <AlertCircle size={14} style={{ color: '#f5a623', flexShrink: 0, marginTop: 1 }} />
                                                <p style={{ margin: 0, fontSize: 12, lineHeight: 1.45, color: 'var(--fg-2)' }}>
                                                    {w.missing
                                                        ? t('exportModal.captionsMissingEntirely', { defaultValue: 'Captions/overlays did not render: {{reason}}', reason: w.text })
                                                        : w.text}
                                                </p>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {exportResult.autoQaReport && (
                                    <div style={{
                                        width: '100%',
                                        background: exportResult.autoQaReport.status === 'passed'
                                            ? 'color-mix(in srgb, #34d399 8%, transparent)'
                                            : 'color-mix(in srgb, #f5a623 9%, transparent)',
                                        border: `0.5px solid color-mix(in srgb, ${exportResult.autoQaReport.status === 'passed' ? '#34d399' : '#f5a623'} 28%, transparent)`,
                                        borderRadius: 'var(--r-md)',
                                        padding: '12px 14px',
                                        display: 'flex', flexDirection: 'column', gap: 6,
                                    }}>
                                        <p style={{ margin: 0, fontFamily: 'var(--f-mono)', fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase', color: exportResult.autoQaReport.status === 'passed' ? '#34d399' : '#f5a623' }}>
                                            {exportResult.autoQaReport.source === 'auto' ? 'Auto export check' : 'Export quality check'} · {exportResult.autoQaReport.status === 'passed' ? 'passed' : 'review'}
                                        </p>
                                        <p style={{ margin: 0, fontSize: 11, lineHeight: 1.45, color: 'var(--fg-2)' }}>
                                            Orientation {exportResult.autoQaReport.orientation?.resolved || 0}/{exportResult.autoQaReport.orientation?.videoCount || 0} · titles {exportResult.autoQaReport.titles?.repaired || 0} repaired · captions {exportResult.autoQaReport.captions?.clips || 0} checked
                                            {exportResult.autoQaReport.reference?.expectedCaptionPack ? ` · ${exportResult.autoQaReport.reference.expectedCaptionPack} style ${exportResult.autoQaReport.reference.boxedCaptionInRenderPlan || exportResult.autoQaReport.reference.matchedAfterRepair ? 'verified' : 'not verified'}` : ''}
                                        </p>
                                        {(exportResult.autoQaReport.warnings || []).map((warning, index) => (
                                            <p key={index} style={{ margin: 0, display: 'flex', gap: 6, fontSize: 11, lineHeight: 1.4, color: 'var(--fg-3)' }}>
                                                <AlertCircle size={12} style={{ color: '#f5a623', flexShrink: 0, marginTop: 1 }} />
                                                <span>{warning.message}</span>
                                            </p>
                                        ))}
                                    </div>
                                )}

                                {/* Actions */}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
                                    <button
                                        onClick={async () => {
                                            try {
                                                const res = await fetch(exportResult.url);
                                                const blob = await res.blob();
                                                const blobUrl = URL.createObjectURL(blob);
                                                const a = document.createElement('a');
                                                a.href = blobUrl;
                                                a.download = resolveExportFilename(exportName, exportResult.filename, settings.format);
                                                a.click();
                                                setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
                                            } catch {
                                                window.open(exportResult.url, '_blank');
                                            }
                                        }}
                                        className="vl-action-primary"
                                        style={{ width: '100%', minHeight: 44, padding: '0 12px', fontSize: 13, gap: 7 }}
                                    >
                                        <Download size={14} /> {t('exportModal.downloadBtn')}
                                    </button>
                                    <ExportPublish result={exportResult} />
                                    {onMakeThumbnail && <button type="button" onClick={onMakeThumbnail} className="vl-action-secondary" style={{ width: '100%', minHeight: 42, padding: '0 12px', fontSize: 13 }}>{t('exportModal.makeThumbnail', 'Make a thumbnail')}</button>}
                                </div>
                            </div>
                        )}

                        {/* Error */}
                        {step === 'error' && (
                            <div style={{ padding: '48px 32px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 20 }}>
                                <div style={{
                                    width: 52, height: 52, borderRadius: '50%',
                                    background: 'color-mix(in srgb, #f04040 10%, transparent)',
                                    border: '0.5px solid color-mix(in srgb, #f04040 25%, transparent)',
                                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                                }}>
                                    <AlertCircle size={22} style={{ color: '#f04040' }} />
                                </div>
                                <div style={{ textAlign: 'center' }}>
                                    <p style={{ margin: '0 0 6px', fontSize: 15, fontWeight: 600, color: 'var(--fg)' }}>{t('exportModal.renderFailed')}</p>
                                    <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-4)', fontFamily: 'var(--f-mono)', maxWidth: 280 }}>
                                        {exportError || ''}
                                    </p>
                                </div>
                                <button
                                    onClick={() => setStep('configure')}
                                    style={{
                                        padding: '12px 32px',
                                        borderRadius: 'var(--r-md)',
                                        border: '0.5px solid var(--line)',
                                        background: 'var(--glass)',
                                        color: 'var(--fg)', fontSize: 13, fontWeight: 600,
                                        cursor: 'pointer',
                                    }}
                                >
                                    {t('exportModal.tryAgain')}
                                </button>
                            </div>
                        )}
                        </>
                    )}

                    {/* ════ AUDIO TAB ════ */}
                    {activeTab === 'audio' && (
                        <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}>
                            <p style={{ margin: 0, fontSize: 12, color: 'var(--fg-4)', lineHeight: 1.6, fontFamily: 'var(--f-mono)' }}>
                                {t('exportModal.audioDescription')}
                            </p>

                            {/* Format */}
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                <Label>{t('exportModal.labelAudioFormat')}</Label>
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 6 }}>
                                    {AUDIO_FORMATS.map(f => {
                                        const active = audioFormat === f.value;
                                        return (
                                            <button key={f.value} onClick={() => setAudioFormat(f.value)} style={selCard(active)}>
                                                <span style={{ fontSize: 13, fontWeight: 700, color: active ? 'var(--fg)' : 'var(--fg-2)', textAlign: 'center' }}>
                                                    {f.label}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                                <p style={{ margin: 0, fontSize: 10.5, color: 'var(--fg-4)', fontFamily: 'var(--f-mono)' }}>
                                    {t(`exportModal.${AUDIO_FORMATS.find(f => f.value === audioFormat)?.hintKey}`)}
                                </p>
                            </div>

                            {/* Bitrate (hidden for wav) */}
                            {audioFormat !== 'wav' && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                    <Label>{t('exportModal.labelAudioBitrate')}</Label>
                                    <div style={{
                                        display: 'flex', gap: 2,
                                        background: 'var(--glass)',
                                        border: '0.5px solid var(--line)',
                                        borderRadius: 'var(--r-sm)',
                                        padding: 3,
                                    }}>
                                        {AUDIO_BITRATES.map(b => (
                                            <button key={b} onClick={() => setAudioBitrate(b)} style={pill(audioBitrate === b)}>
                                                {b}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Normalize */}
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>{t('exportModal.audioNormalize')}</span>
                                <button
                                    onClick={() => setAudioNormalize(n => !n)}
                                    style={{
                                        width: 34, height: 18, borderRadius: 9,
                                        border: 'none', cursor: 'pointer',
                                        background: audioNormalize
                                            ? 'linear-gradient(135deg, var(--accent), var(--violet))'
                                            : 'var(--glass)',
                                        transition: 'background 0.15s',
                                        position: 'relative', flexShrink: 0,
                                    }}
                                >
                                    <span style={{
                                        position: 'absolute',
                                        top: 2, left: audioNormalize ? 18 : 2,
                                        width: 14, height: 14, borderRadius: '50%',
                                        background: '#fff', transition: 'left 0.15s',
                                    }} />
                                </button>
                            </div>

                            {/* Trim */}
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                    <Label>{t('exportModal.audioTrimStart')}</Label>
                                    <input
                                        type="number" min="0" step="0.1" placeholder="0"
                                        value={audioTrimStart}
                                        onChange={e => setAudioTrimStart(e.target.value)}
                                        style={{
                                            width: '100%', padding: '7px 10px', boxSizing: 'border-box',
                                            background: 'var(--glass)', border: '0.5px solid var(--line)',
                                            borderRadius: 'var(--r-sm)', color: 'var(--fg)', fontSize: 12,
                                            fontFamily: 'var(--f-mono)', outline: 'none',
                                        }}
                                    />
                                </div>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                    <Label>{t('exportModal.audioTrimEnd')}</Label>
                                    <input
                                        type="number" min="0" step="0.1" placeholder="end"
                                        value={audioTrimEnd}
                                        onChange={e => setAudioTrimEnd(e.target.value)}
                                        style={{
                                            width: '100%', padding: '7px 10px', boxSizing: 'border-box',
                                            background: 'var(--glass)', border: '0.5px solid var(--line)',
                                            borderRadius: 'var(--r-sm)', color: 'var(--fg)', fontSize: 12,
                                            fontFamily: 'var(--f-mono)', outline: 'none',
                                        }}
                                    />
                                </div>
                            </div>

                            {audioStatus === 'error' && (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderRadius: 'var(--r-sm)', background: 'color-mix(in srgb, #f04040 8%, transparent)', border: '0.5px solid color-mix(in srgb, #f04040 25%, transparent)' }}>
                                    <AlertCircle size={14} style={{ color: '#f04040', flexShrink: 0 }} />
                                    <span style={{ fontSize: 12, color: '#f04040', fontFamily: 'var(--f-mono)' }}>{audioError}</span>
                                </div>
                            )}

                            {/* CTA */}
                            <button
                                onClick={audioStatus === 'done' ? () => setAudioStatus('idle') : handleAudioExport}
                                disabled={audioStatus === 'exporting'}
                                className="glass-button-pro"
                                style={{
                                    width: '100%', padding: '14px 0',
                                    borderRadius: 'var(--r-md)',
                                    fontSize: 13, fontWeight: 700, letterSpacing: '0.06em',
                                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                                    cursor: audioStatus === 'exporting' ? 'not-allowed' : 'pointer',
                                    opacity: audioStatus === 'exporting' ? 0.7 : 1,
                                }}
                            >
                                {audioStatus === 'exporting' ? (
                                    <><Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> {t('exportModal.audioExporting')}</>
                                ) : audioStatus === 'done' ? (
                                    <><CheckCircle2 size={14} /> {t('exportModal.audioDownloaded')}</>
                                ) : (
                                    <><Download size={14} /> {t('exportModal.exportAudioBtn', { format: audioFormat.toUpperCase() })}</>
                                )}
                            </button>
                        </div>
                    )}



                </div>
            </div>

            {/* Spin keyframe — injected once */}
            <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
    );
};

export default ExportModal;
