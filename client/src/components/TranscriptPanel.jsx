import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import useTimelineStore from '../store/useTimelineStore';
import { Scissors } from 'lucide-react';
import { FileText } from 'lucide-react';
import classNames from 'classnames';
import { mapTranscriptToTimeline } from '../timeline/transcriptMap.js';
import { submitRokaPrompt } from '../agent/rokaPromptQueue.js';

function fmtTime(s) {
    const m = Math.floor(s / 60);
    const sec = (s % 60).toFixed(1).padStart(4, '0');
    return `${m}:${sec}`;
}

// Distinct speaker tints stay within the studio's cyan/violet visual language.
const SPEAKER_PALETTE = [
    { text: '#54E7F5', bg: 'rgba(0,229,255,0.12)' },
    { text: '#C29BFF', bg: 'rgba(138,43,226,0.15)' },
    { text: '#8FCBD2', bg: 'rgba(72,173,184,0.12)' },
    { text: '#B6A2DB', bg: 'rgba(138,110,190,0.13)' },
    { text: '#91B5C4', bg: 'rgba(76,130,151,0.13)' },
    { text: '#D3B4F5', bg: 'rgba(154,103,207,0.13)' },
];

const TranscriptPanel = () => {
    const { t } = useTranslation('editor');
    const { captions, tracks, assets, transcripts, transcriptsByAsset, transcriptVerified, speakerMap, setSpeakerIdentity, currentTime, seek, cutTimelineRange, setSelectedTimelineRange } =
        useTimelineStore(useShallow(s => ({
            captions:       s.captions,
            tracks:         s.tracks,
            assets:         s.assets,
            transcripts:    s.transcripts,
            transcriptsByAsset: s.transcriptsByAsset,
            transcriptVerified: s.transcriptVerified,
            speakerMap: s.speakerMap || {},
            setSpeakerIdentity: s.setSpeakerIdentity,
            currentTime:    s.currentTime,
            seek:           s.seek,
            cutTimelineRange: s.cutTimelineRange,
            setSelectedTimelineRange: s.setSelectedTimelineRange,
        })));

    // Re-derive timeline-mapped words from raw per-file transcripts + current
    // track layout. This keeps the transcript panel in sync even when clips are
    // manually deleted and re-added without running silence removal (which is
    // the only other path that calls setTimelineTranscript).
    const displayWords = useMemo(() => {
        const hasRawTranscripts = transcripts && Object.keys(transcripts).length > 0;
        if (!hasRawTranscripts) return captions;
        // Same mapping the captions use (timeline/transcriptMap.js): each
        // main-track clip shows the words of ITS OWN source file, shifted to
        // where the clip sits on the timeline, speed-adjusted. The previous
        // inline version read `clip.end`, which timeline clips don't have
        // (NaN → nothing derived → fell back to stale captions), and looked
        // transcripts up by the asset's display name instead of the uploaded
        // file key. Each word is in TIMELINE time (start/end), which is what
        // cutTimelineRange takes.
        // Prefer transcripts known to be in source time; projects saved before
        // that marker existed have none marked, so they use every entry.
        const verified = Object.fromEntries(Object.entries(transcripts).filter(([k]) => transcriptVerified?.[k]));
        const source = Object.keys(verified).length > 0 ? verified : transcripts;
        const derived = mapTranscriptToTimeline({ tracks, assets, transcripts: source, transcriptsByAsset });
        return derived.length > 0 ? derived : captions;
    }, [transcripts, transcriptsByAsset, transcriptVerified, tracks, assets, captions]);

    const [selection, setSelection] = useState(null);
    const [speakerNameDrafts, setSpeakerNameDrafts] = useState({});
    const isSelecting = useRef(false);

    const speakerDisplayName = (speakerId) => {
        const saved = speakerMap?.[speakerId];
        if (saved?.name || saved?.label) return saved.name || saved.label;
        const index = speakerIds.indexOf(speakerId) + 1;
        return t('transcriptPanel.speakerNumber', { count: index, defaultValue: `Speaker ${index}` });
    };

    const selRange = selection
        ? [Math.min(selection.anchorIdx, selection.focusIdx),
           Math.max(selection.anchorIdx, selection.focusIdx)]
        : null;

    useEffect(() => {
        if (!selRange) { setSelectedTimelineRange?.(null); return; }
        const selected = displayWords.slice(selRange[0], selRange[1] + 1);
        if (!selected.length) { setSelectedTimelineRange?.(null); return; }
        setSelectedTimelineRange?.({
            start: selected[0].start,
            end: selected[selected.length - 1].end,
            text: selected.map(w => w.word || w.text || '').join(' '),
            wordCount: selected.length,
            sourceKeys: selected.map(w => w.sourceKey).filter(Boolean),
        });
    }, [selRange?.[0], selRange?.[1], displayWords, setSelectedTimelineRange]);

    // ── Speaker colour map ────────────────────────────────────────────────────
    const speakerColors = useMemo(() => {
        const speakers = [...new Set(displayWords.map(w => w.speaker).filter(Boolean))].sort();
        return Object.fromEntries(speakers.map((s, i) => [s, SPEAKER_PALETTE[i % SPEAKER_PALETTE.length]]));
    }, [displayWords]);

    // Keep this derived value after speakerColors is initialized. Reading it
    // above its declaration throws during render (temporal dead zone) and
    // takes the entire editor to its recovery screen whenever Transcript opens.
    const speakerIds = Object.keys(speakerColors);
    const hasSpeakers = Object.keys(speakerColors).length > 0;

    // ── Playhead tracking ─────────────────────────────────────────────────────
    const activeIdx = displayWords.findLastIndex(w => w.start <= currentTime);
    const activeRef = useRef(null);
    useEffect(() => {
        if (activeRef.current && activeIdx >= 0) {
            activeRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }, [activeIdx]);

    // ── Mouse-drag word selection ─────────────────────────────────────────────
    const onWordMouseDown = useCallback((e, idx) => {
        e.preventDefault();
        isSelecting.current = true;
        setSelection({ anchorIdx: idx, focusIdx: idx });
    }, []);

    const onWordMouseEnter = useCallback((idx) => {
        if (!isSelecting.current) return;
        setSelection(prev => prev ? { ...prev, focusIdx: idx } : null);
    }, []);

    const onWordMouseUp = useCallback((e, idx) => {
        if (!isSelecting.current) return;
        isSelecting.current = false;
        if (selection?.anchorIdx === idx && selection?.focusIdx === idx) {
            seek(displayWords[idx]?.start ?? 0);
            setSelection(null);
        }
    }, [selection, seek, displayWords]);

    useEffect(() => {
        const clear = () => { isSelecting.current = false; };
        window.addEventListener('mouseup', clear);
        return () => window.removeEventListener('mouseup', clear);
    }, []);

    // ── Cut selected words ────────────────────────────────────────────────────
    // Cut in TIMELINE time: displayWords are already placed on the edited
    // timeline, so [first word start, last word end] is exactly the stretch
    // of the edit to remove. The old cutSourceRange(srcStart, srcEnd) removed
    // that span of SOURCE time from every main-track clip, whatever file it
    // came from, and re-packed the track, so on multi-file or reordered edits
    // it cut the wrong clips and captions drifted.
    const cutRange = useCallback(() => {
        if (!selRange || !displayWords.length) return;
        const w0 = displayWords[selRange[0]];
        const w1 = displayWords[selRange[1]];
        if (!w0 || !w1) return;
        cutTimelineRange?.(w0.start, w1.end);
        setSelection(null);
    }, [selRange, displayWords, cutTimelineRange]);

    // ── Empty state ───────────────────────────────────────────────────────────
    if (!displayWords || displayWords.length === 0) {
        return (
            <div className="transcript-empty">
                <span className="transcript-empty-mark"><FileText aria-hidden="true" /></span>
                <strong>{t('transcriptPanel.noTranscriptYet')}</strong>
                <span>{t('transcriptPanel.runAutoCaptionsHint')}</span>
            </div>
        );
    }

    return (
        <div className="flex flex-col h-full select-none" style={{ minHeight: 0 }}>

            {/* Toolbar */}
            <div className="transcript-toolbar flex items-center justify-between px-3 py-2 border-b shrink-0"
                 style={{ borderColor: 'var(--line-soft)' }}>
                <span className="transcript-word-count">
                    {t('transcriptPanel.transcriptWordCount', { count: displayWords.length })}
                </span>
                {selRange && (
                    <div className="flex items-center gap-1">
                        <button
                            onClick={() => submitRokaPrompt('Add captions to the selected segment', t)}
                            className="transcript-action"
                        >
                            {t('mobileCaptions.addCaptions')}
                        </button>
                        <button
                            onClick={cutRange}
                            className="transcript-action transcript-action-danger"
                        >
                            <Scissors className="w-3 h-3" />
                            {t('transcriptPanel.cutWords', { count: selRange[1] - selRange[0] + 1 })}
                        </button>
                    </div>
                )}
            </div>

            {/* Speaker legend */}
            {hasSpeakers && (
                <div className="flex flex-wrap gap-2 px-3 py-2 border-b shrink-0"
                     style={{ borderColor: 'var(--line-soft)' }}>
                    {Object.entries(speakerColors).map(([speaker, color]) => (
                        <label key={speaker} className="inline-flex items-center gap-1 rounded-full px-2 py-0.5"
                              style={{ color: color.text, background: color.bg, border: `1px solid ${color.text}40` }}>
                            <span aria-hidden="true" className="text-[9px]">✎</span>
                            <input aria-label={t('transcriptPanel.editSpeakerName', { name: speakerDisplayName(speaker), defaultValue: `Edit ${speakerDisplayName(speaker)} name` })}
                                value={speakerNameDrafts[speaker] ?? speakerDisplayName(speaker)}
                                onChange={event => setSpeakerNameDrafts(current => ({ ...current, [speaker]: event.target.value }))}
                                onBlur={event => { const name = event.target.value.trim(); if (name && name !== speakerDisplayName(speaker)) setSpeakerIdentity?.(speaker, { name, role: speakerMap?.[speaker]?.role || null }); }}
                                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                                className="w-20 bg-transparent text-[10px] font-mono outline-none"
                                style={{ color: color.text }} />
                        </label>
                    ))}
                </div>
            )}

            {/* Word cloud — scrollable */}
            <div className="flex-1 overflow-y-auto px-3 py-3 leading-relaxed" style={{ minHeight: 0 }}>
                {displayWords.map((word, i) => {
                    const isActive   = i === activeIdx;
                    const isSelected = selRange && i >= selRange[0] && i <= selRange[1];
                    const color      = word.speaker ? speakerColors[word.speaker] : null;

                    // Show speaker label when speaker changes
                    const prevSpeaker = i > 0 ? displayWords[i - 1].speaker : null;
                    const showLabel   = hasSpeakers && word.speaker && word.speaker !== prevSpeaker;

                    return (
                        <React.Fragment key={i}>
                            {showLabel && (
                                <div className="w-full mt-3 mb-1 text-[9px] font-mono uppercase tracking-widest"
                                     style={{ color: color?.text ?? 'var(--fg-4)' }}>
                                    {speakerDisplayName(word.speaker)}
                                </div>
                            )}
                            <span
                                ref={isActive ? activeRef : null}
                                onMouseDown={e => onWordMouseDown(e, i)}
                                onMouseEnter={() => onWordMouseEnter(i)}
                                onMouseUp={e => onWordMouseUp(e, i)}
                                title={fmtTime(word.start)}
                                className={classNames(
                                    'inline cursor-pointer rounded px-0.5 py-px text-sm transition-colors duration-75',
                                    isSelected
                                        ? 'bg-primary/30 text-white'
                                        : isActive
                                        ? 'bg-white/15 text-white'
                                        : 'hover:bg-white/10'
                                )}
                                style={!isSelected && !isActive && color
                                    ? { color: color.text }
                                    : !isSelected && !isActive
                                    ? { color: 'var(--fg-3)' }
                                    : undefined}
                            >
                                {word.word}{' '}
                            </span>
                        </React.Fragment>
                    );
                })}
            </div>

            {/* Selection info bar */}
            {selRange && (
                <div className="px-3 py-1.5 border-t text-[10px] text-muted-foreground font-mono shrink-0"
                     style={{ borderColor: 'var(--line-soft)' }}>
                    {fmtTime(displayWords[selRange[0]].start)} → {fmtTime(displayWords[selRange[1]].end)}
                    &nbsp;·&nbsp;
                    {(displayWords[selRange[1]].end - displayWords[selRange[0]].start).toFixed(1)}s
                </div>
            )}
        </div>
    );
};

export default TranscriptPanel;
