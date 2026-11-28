import React from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import useTimelineStore from '../../store/useTimelineStore';
import { authFetch } from '../../utils/authFetch';
import { pollJobResult } from '../../utils/jobPoller';
import { Volume2, Mic, Settings2, Sliders, Activity, Loader2 } from 'lucide-react';

const MixerPanel = () => {
    const { t } = useTranslation('editor');
    const {
        tracks,
        activeClipId,
        updateClip,
        updateTrackVolume,
        toggleTrackMute,
        toggleTrackSolo,
        audioLevels
    } = useTimelineStore(useShallow(state => ({
        tracks:            state.tracks,
        activeClipId:      state.activeClipId,
        updateClip:        state.updateClip,
        updateTrackVolume: state.updateTrackVolume,
        toggleTrackMute:   state.toggleTrackMute,
        toggleTrackSolo:   state.toggleTrackSolo,
        audioLevels:       state.audioLevels,
    })));

    const [processing, setProcessing] = React.useState({});
    const volumeRef = React.useRef(null);

    // Local slider state while the user is dragging — avoids updating the store (and
    // therefore playerVariables) on every mouse-move event. Without this, each tick
    // of the range input triggers a Revideo scene reload which jumps the playhead.
    const [localVolume, setLocalVolume] = React.useState(null);

    // Reset local volume when the selected clip changes so the slider stays in sync.
    React.useEffect(() => { setLocalVolume(null); }, [activeClipId]);

    // TASK 8: Scroll to volume/fade controls when an audio clip is selected
    React.useEffect(() => {
        if (!activeClipId) return;
        // Small delay to let the tab switch + render complete first
        const t = setTimeout(() => {
            volumeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 100);
        return () => clearTimeout(t);
    }, [activeClipId]);

    let activeClip = null;
    let activeTrackId = null;
    if (activeClipId) {
        for (const track of tracks) {
            const clip = track.clips.find(c => c.id === activeClipId);
            if (clip) { activeClip = clip; activeTrackId = track.id; break; }
        }
    }

    const updateActive = (updates) => {
        if (activeTrackId && activeClip) updateClip(activeTrackId, activeClip.id, updates);
    };

    const runAudioProcess = async (type) => {
        if (!activeClip) return;
        const store = useTimelineStore.getState();

        // Derive the server-side GCS path from the active clip's asset.
        // Priority: raw GCS path embedded in sourceUrl > global uploadedFilePath fallback.
        // Using uploadedFilePath alone is wrong for multi-clip projects — it always
        // points to whichever file was uploaded last, not the currently selected clip.
        const asset = store.assets.find(a => a.id === activeClip.assetId);
        let filename = null;
        if (asset?.sourceUrl) {
            // sourceUrl format: 'https://storage.googleapis.com/BUCKET/raw/userId/file.mp4'
            const match = asset.sourceUrl.match(/storage\.googleapis\.com\/[^/]+\/(.+)/);
            if (match) filename = match[1]; // yields 'raw/userId/file.mp4'
        }
        if (!filename) filename = store.uploadedFilePath || null;
        if (!filename) {
            console.error(`[MixerPanel] ${type}: no server-side path for clip "${activeClip.id}" — cannot process`);
            return;
        }

        setProcessing(p => ({ ...p, [type]: true }));
        try {
            const endpoint = type === 'denoise' ? '/api/audio/denoise' : '/api/audio/normalize';
            const res = await authFetch(endpoint, {
                method: 'POST',
                body: JSON.stringify({ filename }),
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.error || `${type} failed (${res.status})`);
            }
            const data = await res.json();
            if (data.jobId) {
                const result = await pollJobResult(data.jobId);
                if (result?.url) {
                    // Update asset proxyUrl so the player picks up the processed file
                    if (asset) store.updateAsset(asset.id, { proxyUrl: result.url });
                    updateActive({ [type]: true });
                }
            }
        } catch (err) {
            console.error(`[MixerPanel] ${type} failed:`, err.message);
        } finally {
            setProcessing(p => ({ ...p, [type]: false }));
        }
    };

    // Text tracks don't carry audio — exclude them from the mixer
    const audioTracks = tracks.filter(t => t.type !== 'text');

    return (
        <div className="audio-panel-shell font-sans overflow-hidden">

            {/* 1. INSPECTOR SECTION */}
            <div className="audio-panel-section">
                <div className="audio-panel-section-heading">
                    <Settings2 />
                    <h3 className="m-0">{t('audioPanel.inspector')}</h3>
                </div>

                {!activeClip ? (
                    <div className="audio-panel-empty">
                        <Activity aria-hidden="true" />
                        <strong>{t('audioPanel.noClip')}</strong>
                        <span>{t('audioPanel.selectClip')}</span>
                    </div>
                ) : (
                    <div className="space-y-4">
                        <div className="audio-panel-clip">
                            <h4 className="audio-panel-clip-title">{activeClip.name}</h4>

                            {/* Volume */}
                            <div ref={volumeRef} className="mb-4">
                                <div className="flex justify-between text-xs mb-1">
                                    <span className="audio-panel-label">{t('audioPanel.gain')}</span>
                                    <span className="audio-panel-value">
                                        {(((localVolume ?? activeClip.volume) ?? 1.0) * 100).toFixed(0)}%
                                    </span>
                                </div>
                                <input
                                    type="range" min="0" max="2" step="0.05"
                                    value={(localVolume ?? activeClip.volume) ?? 1.0}
                                    onChange={(e) => setLocalVolume(parseFloat(e.target.value))}
                                    onMouseUp={(e) => {
                                        const val = parseFloat(e.target.value);
                                        setLocalVolume(null);
                                        updateActive({ volume: val });
                                    }}
                                    onTouchEnd={() => {
                                        if (localVolume !== null) {
                                            const val = localVolume;
                                            setLocalVolume(null);
                                            updateActive({ volume: val });
                                        }
                                    }}
                                    className="w-full accent-primary h-1.5 bg-white/10 rounded-full appearance-none cursor-pointer"
                                />
                            </div>

                            {/* Fades */}
                            <div className="grid grid-cols-2 gap-3 mb-4">
                                <div>
                                    <label className="text-[10px] text-white/50 block mb-1">{t('audioPanel.fadeIn')}</label>
                                    <input
                                        type="number" min="0" max="10" step="0.1"
                                        value={activeClip.fadeIn ?? 0}
                                        onChange={(e) => updateActive({ fadeIn: parseFloat(e.target.value) })}
                                        className="w-full bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white focus:border-primary focus:outline-none"
                                    />
                                </div>
                                <div>
                                    <label className="text-[10px] text-white/50 block mb-1">{t('audioPanel.fadeOut')}</label>
                                    <input
                                        type="number" min="0" max="10" step="0.1"
                                        value={activeClip.fadeOut ?? 0}
                                        onChange={(e) => updateActive({ fadeOut: parseFloat(e.target.value) })}
                                        className="w-full bg-white/5 border border-white/10 rounded px-2 py-1 text-xs text-white focus:border-primary focus:outline-none"
                                    />
                                </div>
                            </div>

                            {/* Effects Buttons */}
                            <div className="flex gap-2">
                                <button
                                    onClick={() => runAudioProcess('denoise')}
                                    disabled={!!processing.denoise}
                                            className={`flex-1 py-1.5 rounded-full text-[10px] font-semibold transition-colors flex items-center justify-center gap-1 border ${activeClip.denoise ? 'audio-panel-toggle is-solo' : 'audio-panel-toggle'} disabled:opacity-50 disabled:cursor-not-allowed`}
                                >
                                    {processing.denoise
                                        ? <><Loader2 className="w-3 h-3 animate-spin" /> {t('audioPanel.processing')}</>
                                        : <><Mic className="w-3 h-3" /> {t('audioPanel.denoise')}</>
                                    }
                                </button>
                                <button
                                    onClick={() => runAudioProcess('enhance')}
                                    disabled={!!processing.enhance}
                                            className={`flex-1 py-1.5 rounded-full text-[10px] font-semibold transition-colors flex items-center justify-center gap-1 border ${activeClip.enhance ? 'audio-panel-toggle is-muted' : 'audio-panel-toggle'} disabled:opacity-50 disabled:cursor-not-allowed`}
                                >
                                    {processing.enhance
                                        ? <><Loader2 className="w-3 h-3 animate-spin" /> {t('audioPanel.processing')}</>
                                        : <><Activity className="w-3 h-3" /> {t('audioPanel.enhance')}</>
                                    }
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* 2. TRACK MIXER */}
            <div className="flex-1 overflow-y-auto pr-1 custom-scrollbar">
                <div className="audio-panel-section-heading px-1">
                    <Sliders />
                    <h3 className="m-0 flex flex-1 items-center">{t('audioPanel.trackMixer')} <span className="ml-auto text-[9px] normal-case tracking-normal" style={{ color: 'var(--fg-3)' }}>{t('audioPanel.trackCount', { count: audioTracks.length })}</span></h3>
                </div>

                <div className="space-y-2">
                    {audioTracks.map(track => {
                        const isMuted = track.muted;
                        const isSolo = track.solo;
                        const level = audioLevels[track.id] || 0;
                        const meterWidth = Math.min(100, level * 100 * 2);

                        return (
                            <div key={track.id} className="audio-panel-track">
                                <div className="flex justify-between items-center mb-2">
                                    <div className="flex items-center gap-2 overflow-hidden">
                                        <div className="audio-panel-track-type" />
                                        <span className="audio-panel-track-name text-xs font-medium truncate max-w-[120px]" title={track.name}>
                                            {track.name}
                                        </span>
                                    </div>
                                    <div className="flex gap-1">
                                        <button
                                            onClick={() => toggleTrackSolo(track.id)}
                                            className={`audio-panel-toggle w-6 h-6 rounded-full flex items-center justify-center text-[9px] font-bold transition-colors ${isSolo ? 'is-solo' : ''}`}
                                            title={t('audioPanel.solo')}
                                        >S</button>
                                        <button
                                            onClick={() => toggleTrackMute(track.id)}
                                            className={`audio-panel-toggle w-6 h-6 rounded-full flex items-center justify-center text-[9px] font-bold transition-colors ${isMuted ? 'is-muted' : ''}`}
                                            title={t('audioPanel.mute')}
                                        >M</button>
                                    </div>
                                </div>

                                <div className="flex items-center gap-3">
                                    <Volume2 className="w-3 h-3" style={{ color: 'var(--fg-3)' }} />
                                    <input
                                        type="range" min="0" max="1.5" step="0.01"
                                        value={track.volume}
                                        onChange={(e) => updateTrackVolume(track.id, parseFloat(e.target.value))}
                                        className="flex-1 accent-primary h-1 bg-white/10 rounded-full appearance-none cursor-pointer"
                                    />
                                    <span className="audio-panel-value text-[9px] w-8 text-right">
                                        {(track.volume * 100).toFixed(0)}%
                                    </span>
                                </div>

                                <div className="audio-panel-meter mt-2 h-1 rounded-full overflow-hidden w-full">
                                    <div
                                        className="audio-panel-meter-fill h-full transition-all duration-100"
                                        style={{ width: `${meterWidth}%` }}
                                    />
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
};

export default MixerPanel;
