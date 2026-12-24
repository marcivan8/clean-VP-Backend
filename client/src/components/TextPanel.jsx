import { useShallow } from 'zustand/react/shallow';
import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import useTimelineStore from '../store/useTimelineStore';
import { AlignLeft, AlignCenter, AlignRight, Plus, Bold, Italic, Underline, RotateCcw, Type, Languages, Upload, FileText } from 'lucide-react';
import SaveAsPresetButton from './SaveAsPresetButton.jsx';
import { authFetch } from '../utils/authFetch.js';
import { autoEmphasizeCaptions, clearAllEmphasis, toggleEmphasisWord } from '../utils/captionEmphasis.js';
import { resolveEmphasis } from '../motion/CaptionModel.js';
import { findDeletedWords } from '../motion/captionEdits.js';
import { readCaptionScriptFile } from '../utils/captionScriptImport.js';
import {
    PanelSection, ControlRow, Segmented, ToggleGroup, NumberField,
    TrackSlider, SwatchRow, SelectField,
} from './ui/PanelControls.jsx';

const FONT_GROUPS = [
    { group: 'Talking Head',       groupKey: 'textPanel.fontGroupTalkingHead',    fonts: ['Anton', 'Bebas Neue', 'Montserrat', 'Inter', 'Barlow Condensed'] },
    { group: 'Podcast / Doc',      groupKey: 'textPanel.fontGroupPodcastDoc',     fonts: ['Playfair Display', 'Lora', 'Merriweather', 'DM Serif Display', 'Cormorant Garamond'] },
    { group: 'Lifestyle / Vlog',   groupKey: 'textPanel.fontGroupLifestyleVlog',  fonts: ['Nunito', 'Poppins', 'Quicksand', 'Josefin Sans', 'Raleway'] },
    { group: 'Gaming / Tech',      groupKey: 'textPanel.fontGroupGamingTech',     fonts: ['Rajdhani', 'Exo 2', 'Orbitron', 'Oxanium', 'Roboto Condensed'] },
    { group: 'Motivational',       groupKey: 'textPanel.fontGroupMotivational',   fonts: ['Oswald', 'Teko', 'Black Han Sans', 'Saira Condensed', 'Cabin'] },
    { group: 'Handwritten',        groupKey: 'textPanel.fontGroupHandwritten',    fonts: ['Caveat', 'Pacifico', 'Kalam', 'Satisfy', 'Dancing Script'] },
    { group: 'Neon / Glow',        groupKey: 'textPanel.fontGroupNeonGlow',       fonts: ['Boogaloo', 'Righteous', 'Press Start 2P', 'Audiowide'] },
    { group: 'Social / Creator',   groupKey: 'textPanel.fontGroupSocialCreator',  fonts: ['Bootzy TM', 'Roboto', 'DM Sans', 'Unbounded', 'JetBrains Mono'] },
];

const ANIMATION_PRESETS = [
    { id: 'none',         labelKey: 'textPanel.animNone' },
    { id: 'fade-in',      labelKey: 'textPanel.animFadeIn' },
    { id: 'slide-up',     labelKey: 'textPanel.animSlideUp' },
    { id: 'pop',          labelKey: 'textPanel.animPop' },
    { id: 'word-by-word', labelKey: 'textPanel.animWordByWord' },
];

const CAPTION_LANGUAGES = [
    ['en', 'English'], ['fr', 'Français'], ['es', 'Español'], ['de', 'Deutsch'],
    ['it', 'Italiano'], ['pt', 'Português'], ['nl', 'Nederlands'], ['ar', 'العربية'],
    ['hi', 'हिन्दी'], ['ja', '日本語'], ['ko', '한국어'], ['zh', '中文（简体）'], ['uk', 'Українська'],
];

// ── Shared style tokens ────────────────────────────────────────────────────────
const S = {
    label:   { fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-4)', textTransform: 'uppercase', letterSpacing: '0.08em' },
    section: { borderTop: '0.5px solid var(--line-soft)', paddingTop: 12, marginTop: 12 },
    input:   { boxSizing: 'border-box', minWidth: 0, background: '#171a22', border: '1px solid var(--line)', borderRadius: 6, padding: '7px 9px', color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 12, width: '100%', maxWidth: '100%', outline: 'none' },
    select:  { boxSizing: 'border-box', minWidth: 0, background: '#171a22', border: '1px solid var(--line)', borderRadius: 6, padding: '7px 9px', color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 12, width: '100%', maxWidth: '100%', outline: 'none' },
    row:     { display: 'flex', gap: 8 },
    pill:    (active) => ({
        padding: '3px 10px', borderRadius: 999, fontSize: 10, fontFamily: 'var(--f-mono)',
        border: active ? '1px solid rgba(255,255,255,0.38)' : '0.5px solid var(--line)',
        background: active ? 'rgba(255,255,255,0.11)' : 'rgba(255,255,255,0.04)',
        color: active ? 'var(--fg)' : 'var(--fg-3)',
        cursor: 'pointer', transition: 'all 0.15s',
    }),
    iconBtn: (active) => ({
        padding: 6, borderRadius: 5, cursor: 'pointer',
        background: active ? 'rgba(255,255,255,0.12)' : 'transparent',
        color: active ? 'var(--fg)' : 'var(--fg-4)',
        border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: 'all 0.1s',
    }),
};

// ── Shared style editor ────────────────────────────────────────────────────────
// onUpdate       — commit change to history (buttons, select, etc.)
// onLiveUpdate   — skipHistory drag preview; onUpdate fires on pointerUp to commit
// livePos        — { x, y } override from parent's drag state (avoids reading stale clip)
// ── Keyword emphasis (R88, to-do A2) ─────────────────────────────────────────
// Auto-pick runs free JS rules first and asks the LLM only about the captions
// the rules could not settle. With a caption selected, its words are shown as
// chips: tapping one toggles it (and marks the caption as hand-picked, so a
// later auto-pick leaves it alone).
const KeywordSection = ({ clip, showWords }) => {
    const { t } = useTranslation('editor');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState(null);
    const tokens = String(clip?.content || '').split(' ').filter(Boolean);
    const emphasis = clip ? resolveEmphasis(clip, tokens.length) : null;
    const picked = new Set(emphasis?.indices || []);

    const runAuto = async () => {
        if (busy) return;
        setBusy(true);
        setNote(null);
        try {
            const r = await autoEmphasizeCaptions({ useLLM: true });
            setNote(t('textPanel.keywordsDone', { count: r.updated }));
        } catch (err) {
            console.error('[TextPanel] auto keywords failed:', err);
            setNote(t('textPanel.keywordsFailed'));
        } finally {
            setBusy(false);
        }
    };
    const clearAll = () => {
        const n = clearAllEmphasis();
        setNote(t('textPanel.keywordsCleared', { count: n }));
    };

    return (
        <div style={S.section}>
            <div style={{ ...S.label, marginBottom: 8 }}>{t('textPanel.keywords')}</div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: showWords && tokens.length > 0 ? 10 : 0 }}>
                <button type="button" onClick={runAuto} disabled={busy} style={{ ...S.pill(false), opacity: busy ? 0.6 : 1 }}>
                    {busy ? t('textPanel.keywordsWorking') : t('textPanel.keywordsAuto')}
                </button>
                <button type="button" onClick={clearAll} disabled={busy} style={S.pill(false)}>
                    {t('textPanel.keywordsClear')}
                </button>
            </div>
            {showWords && tokens.length > 0 && (
                <div role="group" aria-label={t('textPanel.keywordsWordsHint')} style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {tokens.map((w, i) => (
                        <button key={`${i}-${w}`} type="button" aria-pressed={picked.has(i)}
                            onClick={() => toggleEmphasisWord(clip.id, i)}
                            style={S.pill(picked.has(i))}>
                            {w}
                        </button>
                    ))}
                </div>
            )}
            {note && <div style={{ marginTop: 8, fontFamily: 'var(--f-sans)', fontSize: 10, color: 'var(--fg-4)' }}>{note}</div>}
        </div>
    );
};

/**
 * R116 — rebuilt on the shared panel kit (components/ui/PanelControls.jsx).
 *
 * The layout follows the typography references: a label on the left, its
 * control on the right, a fixed label column so every row lines up, sections
 * that carry their own heading, and numbers in boxes with the unit inside
 * them rather than floating next to a slider.
 *
 * Two deliberate omissions, because a control that writes to a field nothing
 * renders is the ADR-001 shape in miniature:
 *  - no letter-spacing / line-height trio, even though the reference has one.
 *    Text clips have no such field: it is a hard-coded `0.06em` in one place
 *    in TextOverlay, so a box here would move a number nobody reads.
 *  - no opacity next to the colour. `clip.opacity` renders in the preview,
 *    but only on the branch that is NOT animated, and the export path derives
 *    opacity from the animation instead — so the control would work on screen
 *    and silently do nothing in half the exports.
 */
const StyleEditor = ({ clip, onUpdate, onLiveUpdate, livePos, showContent = true, showReset = false, onReset }) => {
    const { t } = useTranslation('editor');
    // Fall back to onUpdate if no live variant provided
    const live = onLiveUpdate || onUpdate;
    // R105: the caption as it was when the text box got focus. The textarea
    // writes as you type, so this is the only record of the words that were
    // spoken; on blur, removed words offer to cut the video too.
    const [before, setBefore] = useState(null);
    const [removed, setRemoved] = useState(null);

    if (!clip) return null;

    const activeAnim = clip.animation || 'none';
    const displayX = livePos?.x ?? clip.x ?? 50;
    const displayY = livePos?.y ?? clip.y ?? 50;
    const rotation = Math.round(Number(clip.rotation) || 0);

    const fontOptions = FONT_GROUPS.map(g => ({
        label: t(g.groupKey),
        options: g.fonts.map(f => ({ value: f, label: f })),
    }));

    return (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
            {showContent && (
                <div style={{ marginBottom: 10 }}>
                    <div style={{ ...S.label, marginBottom: 4 }}>{t('textPanel.content')}</div>
                    <textarea
                        value={clip.content || ''}
                        onChange={(e) => onUpdate({ content: e.target.value })}
                        onFocus={() => { setBefore({ content: clip.content || '', words: clip.words }); setRemoved(null); }}
                        onBlur={() => {
                            if (!before) return;
                            const r = findDeletedWords(before.words, before.content, clip.content || '');
                            setRemoved(r.ranges.length ? r : null);
                        }}
                        style={{ ...S.input, resize: 'vertical', minHeight: 52, lineHeight: 1.4 }}
                        rows={2}
                    />
                    {removed && before && (
                        <div role="status" style={{ marginTop: 6, padding: 8, borderRadius: 5, border: '1px solid color-mix(in oklch, var(--accent) 40%, transparent)', background: 'color-mix(in oklch, var(--accent) 8%, transparent)', fontSize: 11, color: 'var(--fg-2)', lineHeight: 1.45 }}>
                            {t('textPanel.cutPrompt', { count: removed.deleted.length, seconds: removed.seconds.toFixed(1) })}
                            <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                                <button type="button" onClick={() => {
                                    const r = useTimelineStore.getState().cutDeletedCaptionWords(clip.id, clip.content || '', before);
                                    if (!r.ok) console.warn('[TextPanel] cut not applied:', r.error);
                                    setRemoved(null); setBefore(null);
                                }} className="vl-action-primary" style={{ minHeight: 36, padding: '0 12px', fontSize: 12 }}>
                                    {t('textPanel.cutToo')}
                                </button>
                                <button type="button" onClick={() => { setRemoved(null); setBefore(null); }} className="vl-action-secondary" style={{ minHeight: 36, padding: '0 12px', fontSize: 12 }}>
                                    {t('textPanel.textOnly')}
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            <PanelSection title={t('textPanel.text', 'Text')}>
                <ControlRow label={t('textPanel.font')}>
                    <SelectField
                        ariaLabel={t('textPanel.font')}
                        value={clip.fontFamily || 'Inter'}
                        options={fontOptions}
                        onChange={(v) => onUpdate({ fontFamily: v })}
                    />
                </ControlRow>

                {/* Size and scale sit side by side under one label, each with
                    its own sub-label — the reference's number trio, minus the
                    field this app does not have. */}
                <ControlRow label={t('textPanel.size')}>
                    <NumberField
                        value={clip.fontSize || 48}
                        onChange={(v) => onUpdate({ fontSize: v })}
                        min={1} max={400} step={1} unit="px"
                        subLabel={t('textPanel.size')}
                    />
                    <NumberField
                        value={clip.scale ?? 1}
                        onChange={(v) => onUpdate({ scale: v })}
                        min={0.1} max={5} step={0.1}
                        subLabel={t('textPanel.scale')}
                    />
                </ControlRow>

                <ControlRow label={t('textPanel.weight', 'Weight')}>
                    <ToggleGroup
                        ariaLabel={t('textPanel.weight', 'Weight')}
                        items={[
                            { id: 'bold', icon: Bold, label: t('textPanel.bold', 'Bold'), on: clip.fontWeight === 'bold',
                              onToggle: () => onUpdate({ fontWeight: clip.fontWeight === 'bold' ? 'normal' : 'bold' }) },
                            { id: 'italic', icon: Italic, label: t('textPanel.italic', 'Italic'), on: clip.fontStyle === 'italic',
                              onToggle: () => onUpdate({ fontStyle: clip.fontStyle === 'italic' ? 'normal' : 'italic' }) },
                            { id: 'underline', icon: Underline, label: t('textPanel.underline', 'Underline'), on: clip.textDecoration === 'underline',
                              onToggle: () => onUpdate({ textDecoration: clip.textDecoration === 'underline' ? 'none' : 'underline' }) },
                            { id: 'shadow', divider: true, label: t('textPanel.shadow'), on: !!clip.textShadow,
                              onToggle: () => onUpdate({ textShadow: clip.textShadow ? null : '2px 2px 4px rgba(0,0,0,0.8)' }) },
                            { id: 'stroke', label: t('textPanel.stroke'), on: !!clip.stroke,
                              onToggle: () => onUpdate({ stroke: clip.stroke ? null : { width: 1, color: '#000000' } }) },
                        ]}
                    />
                </ControlRow>

                <ControlRow label={t('textPanel.alignment')}>
                    <Segmented
                        ariaLabel={t('textPanel.alignment')}
                        value={clip.textAlign || 'center'}
                        onChange={(v) => onUpdate({ textAlign: v })}
                        options={[
                            { value: 'left', icon: AlignLeft, title: t('textPanel.alignLeft', 'Left') },
                            { value: 'center', icon: AlignCenter, title: t('textPanel.alignCenter', 'Center') },
                            { value: 'right', icon: AlignRight, title: t('textPanel.alignRight', 'Right') },
                        ]}
                    />
                </ControlRow>

                <ControlRow label={t('textPanel.color')}>
                    <SwatchRow
                        ariaLabel={t('textPanel.color')}
                        color={clip.color || '#FFFFFF'}
                        onColor={(hex) => onUpdate({ color: hex })}
                    />
                </ControlRow>
            </PanelSection>

            <PanelSection
                title={t('textPanel.background', 'Text background')}
                right={(
                    <button
                        type="button"
                        role="switch"
                        aria-checked={!!clip.backgroundColor}
                        aria-label={t('textPanel.backgroundToggle', 'Text background')}
                        onClick={() => onUpdate(clip.backgroundColor
                            ? { backgroundColor: null }
                            : {
                                backgroundColor: '#111827',
                                backgroundOpacity: 88,
                                backgroundPaddingX: 0.42,
                                backgroundPaddingY: 0.2,
                                backgroundRadius: 0.28,
                            })}
                        style={{
                            position: 'relative', width: 34, height: 20, padding: 2,
                            border: '1px solid var(--line)', borderRadius: 999,
                            background: clip.backgroundColor ? 'var(--fg)' : 'var(--glass-2)',
                            cursor: 'pointer', flexShrink: 0, transition: 'background .15s ease',
                        }}
                    >
                        <span style={{
                            display: 'block', width: 14, height: 14, borderRadius: '50%',
                            background: clip.backgroundColor ? 'var(--bg)' : 'var(--fg-3)',
                            transform: clip.backgroundColor ? 'translateX(14px)' : 'translateX(0)',
                            transition: 'transform .15s ease',
                        }} />
                    </button>
                )}
            >
                {clip.backgroundColor && <>
                    <div style={{ display: 'grid', gap: 5, minWidth: 0 }}>
                        <span style={{ ...S.label, fontSize: 9 }}>{t('textPanel.backgroundColor', 'Background color')}</span>
                        <SwatchRow
                            ariaLabel={t('textPanel.backgroundColor', 'Background color')}
                            color={clip.backgroundColor}
                            onColor={(hex) => onUpdate({ backgroundColor: hex })}
                        />
                    </div>
                    <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>{t('textPanel.backgroundOpacity', 'Opacity')}</span>
                            <span style={{ ...S.label, fontSize: 9, flexShrink: 0 }}>{Math.round(clip.backgroundOpacity ?? 100)}%</span>
                        </div>
                        <TrackSlider
                            ariaLabel={t('textPanel.backgroundOpacity', 'Background opacity')}
                            value={clip.backgroundOpacity ?? 100}
                            min={0} max={100} step={1} box={false}
                            onChange={(v) => live({ backgroundOpacity: v })}
                            onCommit={(v) => onUpdate({ backgroundOpacity: v })}
                        />
                    </div>
                    {[{
                        key: 'backgroundPaddingX',
                        label: t('textPanel.backgroundHorizontal', 'Side padding'),
                        value: clip.backgroundPaddingX ?? clip.backgroundPadding ?? 0.16,
                        min: 0, max: 1.5,
                        format: value => `${Number(value).toFixed(2)} em`,
                    }, {
                        key: 'backgroundPaddingY',
                        label: t('textPanel.backgroundVertical', 'Vertical padding'),
                        value: clip.backgroundPaddingY ?? (clip.backgroundPadding != null ? Number(clip.backgroundPadding) * 0.55 : 0.08),
                        min: 0, max: 1.5,
                        format: value => `${Number(value).toFixed(2)} em`,
                    }, {
                        key: 'backgroundRadius',
                        label: t('textPanel.backgroundRadius', 'Corner roundness'),
                        value: clip.backgroundRadius ?? 0.04,
                        min: 0, max: 1.5,
                        format: value => `${Number(value).toFixed(2)} em`,
                    }].map(setting => (
                        <div key={setting.key} style={{ display: 'grid', gap: 3, minWidth: 0 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                                <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>{setting.label}</span>
                                <span style={{ ...S.label, fontSize: 9, flexShrink: 0 }}>{setting.format(setting.value)}</span>
                            </div>
                            <TrackSlider
                                ariaLabel={setting.label}
                                value={setting.value}
                                min={setting.min} max={setting.max} step={0.01} decimals={2} box={false}
                                onChange={(value) => live({ [setting.key]: value })}
                                onCommit={(value) => onUpdate({ [setting.key]: value })}
                            />
                        </div>
                    ))}
                </>}
            </PanelSection>

            <PanelSection
                title={t('textPanel.position')}
                onReset={rotation || displayX !== 50 || displayY !== 50
                    ? () => onUpdate({ x: 50, y: 50, rotation: 0 })
                    : null}
                resetLabel={t('textPanel.reset', 'Reset')}
            >
                {[{ key: 'x', label: t('textPanel.xAxis'), display: displayX },
                  { key: 'y', label: t('textPanel.yAxis'), display: displayY }].map(({ key, label, display }) => (
                    <ControlRow key={key} label={label}>
                        <TrackSlider
                            ariaLabel={label}
                            value={display}
                            min={0} max={100} step={1} unit="%"
                            onChange={(v) => live({ [key]: v })}
                            onCommit={(v) => onUpdate({ [key]: v })}
                        />
                    </ControlRow>
                ))}
                {/* Rotation (A3) — base rotation in degrees; the on-canvas rotate
                    handle edits the same field. Presets animate on top of it. */}
                <ControlRow label={t('textPanel.rotation')}>
                    <TrackSlider
                        ariaLabel={t('textPanel.rotation')}
                        value={rotation}
                        min={-180} max={180} step={1} unit="°"
                        onChange={(v) => live({ rotation: v })}
                        onCommit={(v) => onUpdate({ rotation: v })}
                    />
                </ControlRow>

                <ControlRow label={t('textPanel.depthPlacement', 'Depth & Layer')} labelWidth={62}>
                    <Segmented
                        grow
                        ariaLabel={t('textPanel.depthPlacement', 'Depth & Layer')}
                        value={clip.placement === 'behind_subject' ? 'behind_subject' : 'front'}
                        onChange={(v) => onUpdate({ placement: v })}
                        options={[
                            { value: 'front', label: t('textPanel.placementFront', 'In Front') },
                            { value: 'behind_subject', label: t('textPanel.placementBehind', 'Behind') },
                        ]}
                    />
                </ControlRow>
            </PanelSection>

            <KeywordSection clip={clip} showWords={showContent} />

            <PanelSection title={t('textPanel.animation')}>
                <ControlRow label={t('textPanel.animation')}>
                    <SelectField
                        ariaLabel={t('textPanel.animation')}
                        value={activeAnim}
                        options={ANIMATION_PRESETS.map(p => ({ value: p.id, label: t(p.labelKey) }))}
                        onChange={(v) => onUpdate({ animation: v === 'none' ? null : v })}
                    />
                </ControlRow>
            </PanelSection>

            {showReset && onReset && (
                <button onClick={onReset}
                    style={{ marginTop: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5,
                        padding: '6px 0', borderRadius: 6, background: 'transparent',
                        border: '0.5px solid var(--line)', color: 'var(--fg-4)',
                        fontFamily: 'var(--f-mono)', fontSize: 9, textTransform: 'uppercase',
                        letterSpacing: '0.06em', cursor: 'pointer', width: '100%' }}>
                    <RotateCcw size={10} /> {t('textPanel.resetToGlobalStyle')}
                </button>
            )}
        </div>
    );
};


const SegmentRow = ({ clip, trackId, globalStyle, onActivate, isActive }) => {
    const { t } = useTranslation('editor');
    const [expanded, setExpanded] = useState(false);

    const handleToggle = () => { onActivate(clip.id); setExpanded(p => !p); };
    // Explicit per-segment scope: this row IS the per-segment editor, so an edit
    // here must stay local even while the panel-wide toggle says "global".
    // Passing the scope explicitly (rather than relying on the store's current
    // value) is what makes that guarantee independent of the toggle's state.
    const handleUpdate = (updates) => {
        useTimelineStore.getState().applyCaptionUpdate(updates, {
            clipId: clip.id,
            scope: 'individual',
        });
    };

    const hasOverrides = Object.keys(globalStyle).some(k => {
        if (k === 'content') return false;
        return clip[k] !== undefined && clip[k] !== globalStyle[k];
    });

    // Reset = re-apply the global style to THIS segment only, clearing its
    // overrides. Also explicitly individual — resetting one segment must never
    // fan the global style back out over everything.
    const handleReset = () => {
        const { content, ...styleOnly } = globalStyle;
        useTimelineStore.getState().applyCaptionUpdate(styleOnly, {
            clipId: clip.id,
            scope: 'individual',
        });
    };

    const fmt = (s) => { const m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`; };

    return (
        <div style={{
            borderRadius: 5,
            border: isActive
                ? '1px solid color-mix(in oklch, var(--accent) 55%, transparent)'
                : '1px solid var(--line)',
            background: isActive ? 'color-mix(in oklch, var(--accent) 7%, transparent)' : 'rgba(255,255,255,0.03)',
            marginBottom: 3,
            overflow: 'hidden',
        }}>
            <button onClick={handleToggle} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left' }}>
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 8, color: 'var(--fg-4)', flexShrink: 0, letterSpacing: '0.02em' }}>{fmt(clip.start)}</span>
                <span style={{ flex: 1, fontSize: 10, color: 'var(--fg-2)', fontFamily: 'var(--f-sans)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>{clip.content || '—'}</span>
                {hasOverrides && <span style={{ fontFamily: 'var(--f-mono)', fontSize: 7, color: 'var(--accent)', flexShrink: 0, letterSpacing: '0.04em' }}>{t('textPanel.custom')}</span>}
                <span style={{ color: 'var(--fg-4)', fontSize: 8 }}>{expanded ? '▲' : '▼'}</span>
            </button>
            {expanded && (
                <div style={{ padding: '4px 10px 10px', borderTop: '0.5px solid var(--line-soft)' }}>
                    <StyleEditor clip={clip} onUpdate={handleUpdate} showContent showReset={hasOverrides} onReset={handleReset} />
                </div>
            )}
        </div>
    );
};

// ── Mode toggle ────────────────────────────────────────────────────────────────
const ModeToggle = ({ mode, onChange }) => {
    const { t } = useTranslation('editor');
    return (
        <div style={{ display: 'flex', borderRadius: 7, overflow: 'hidden', border: '0.5px solid var(--line)', flexShrink: 0 }}>
            {['global', 'individual'].map((m) => (
                <button key={m} onClick={() => onChange(m)}
                    style={{
                        padding: '4px 10px', border: 'none', cursor: 'pointer',
                        fontFamily: 'var(--f-mono)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.06em',
                        background: mode === m ? 'rgba(255,255,255,0.11)' : 'transparent',
                        color: mode === m ? 'var(--fg)' : 'var(--fg-4)',
                        borderLeft: m === 'individual' ? '0.5px solid var(--line)' : 'none',
                        transition: 'all 0.15s',
                    }}>
                    {m === 'global' ? t('textPanel.global') : t('textPanel.perSegment')}
                </button>
            ))}
        </div>
    );
};

// ── Main TextPanel ─────────────────────────────────────────────────────────────
const TextPanel = () => {
    const { t } = useTranslation('editor');
    const { activeClipId, tracks, addClip, setActiveClip } = useTimelineStore(useShallow(state => ({
        activeClipId:  state.activeClipId,
        tracks:        state.tracks,
        addClip:       state.addClip,
        setActiveClip: state.setActiveClip,
    })));

    // Scope lives in the STORE, not here. It used to be component-local
    // useState, which meant the playback-canvas overlay (TextOverlay) had no way
    // to read it — so dragging a caption on the canvas was always single-segment
    // no matter what this toggle said. Same setting, two behaviours depending on
    // where the user happened to edit.
    const editMode    = useTimelineStore(s => s.captionEditScope);
    const setEditMode = useTimelineStore(s => s.setCaptionEditScope);
    const [globalFlash, setGlobalFlash] = useState(false);
    const [translationLanguage, setTranslationLanguage] = useState('');
    const [translationBusy, setTranslationBusy] = useState(false);
    const [translationMessage, setTranslationMessage] = useState('');
    const [scriptAlignment, setScriptAlignment] = useState(null);
    const [scriptFileName, setScriptFileName] = useState('');
    const [scriptImportBusy, setScriptImportBusy] = useState(false);
    const scriptFileInput = useRef(null);
    // Live drag state: holds position/style values being dragged before store commit.
    // Prevents the N-clip fan-out from firing on every drag pixel.
    const [liveOverride, setLiveOverride] = useState({});

    const activeTrack = tracks.find(t => t.clips.some(c => c.id === activeClipId));
    const activeClip  = activeTrack?.clips.find(c => c.id === activeClipId);
    const isTextClip  = activeTrack?.type === 'text';

    const textTrack    = tracks.find(t => t.type === 'text');
    const captionClips = textTrack?.clips || [];
    const isCaptionClip = clip => !!clip && (Array.isArray(clip.words) || String(clip.clipId || clip.id || '').startsWith('caption-') || clip.style === 'subtitle');
    const timedCaptionClips = captionClips.filter(isCaptionClip);
    const selectedCaption = isTextClip && isCaptionClip(activeClip) ? activeClip : null;
    const representativeCaption = timedCaptionClips.find(clip => Array.isArray(clip.words) && clip.words.length > 0)
        || timedCaptionClips.find(clip => String(clip.clipId || clip.id || '').startsWith('caption-') || clip.style === 'subtitle')
        || timedCaptionClips[0]
        || {};
    // Representative clip for global mode display: prefer the active text clip,
    // fall back to the first caption clip so the editor is always populated.
    const globalStyle  = captionClips[0] || {};
    const wordHighlightOn = !!representativeCaption.captionStyle?.wordHighlight
        && representativeCaption.captionStyle.wordHighlight.mode !== 'none';
    const captionWordsAvailable = captionClips.some(clip => Array.isArray(clip.words) && clip.words.length > 0);
    const baseClip     = (activeClip && isTextClip) ? activeClip : globalStyle;
    // Merge live-drag overrides so the panel UI reflects drag instantly,
    // without waiting for the store update to propagate back through Zustand.
    const displayClip  = Object.keys(liveOverride).length > 0
        ? { ...baseClip, ...liveOverride }
        : baseClip;

    const handleUpdate = (updates, skipHistory = false) => {
        // Clear any pending live-drag overrides before committing to the store.
        // (setLiveOverride is async, but the store fan-out below is what actually
        // matters; the state flush happens on the same React tick.)
        if (!skipHistory) setLiveOverride({});

        // Always read fresh from the store — avoids stale-closure issues when
        // multiple clips are updated in the same event (N _saveHistory calls
        // would create N intermediate undo entries and risk partial fan-out).
        const store       = useTimelineStore.getState();
        const freshTracks = store.tracks;
        const freshText   = freshTracks.find(t => t.type === 'text');
        const freshActTrk = freshTracks.find(t => t.clips.some(c => c.id === activeClipId));

        if (!freshText && !freshActTrk) return;

        // Route through the shared store action rather than fanning out here.
        // Both this panel and the canvas overlay call the same function, so the
        // scope toggle means the same thing from either surface — the scope
        // rules (global fan-out, content always per-segment) live in exactly one
        // place instead of being reimplemented per call site.
        //
        // Fall back to the first caption clip when nothing is selected: in
        // global mode the panel edits the caption style as a whole, and the user
        // has not necessarily clicked a specific segment.
        const targetClipId = freshActTrk?.type === 'text'
            ? activeClipId
            : (freshText?.clips?.[0]?.id ?? null);

        const updatedCount = store.applyCaptionUpdate(updates, {
            clipId: targetClipId,
            skipHistory,
        });

        // Flash the count badge so the fan-out is visible to the user
        if (!skipHistory && editMode === 'global' && updatedCount > 1) {
            setGlobalFlash(true);
            setTimeout(() => setGlobalFlash(false), 900);
        }
    };

    // Live update: no history, no full fan-out.
    // 1. Update local state so the StyleEditor panel reflects the drag immediately.
    // 2. Update only ONE clip in the store so the TextOverlay shows live preview.
    // The full fan-out to all clips happens on pointerUp via handleUpdate.
    const handleLiveUpdate = (updates) => {
        const { content, ...styleOnly } = updates;
        if (Object.keys(styleOnly).length === 0) return;

        // Update panel display via local state (zero React children re-renders)
        setLiveOverride(prev => ({ ...prev, ...styleOnly }));

        // Update the display clip only (1 store write instead of N). liveOnly
        // keeps this single-clip even in global scope — handleUpdate commits the
        // real fan-out when the drag ends, which is also what makes the whole
        // gesture one undo entry.
        const store = useTimelineStore.getState();
        const freshText = store.tracks?.find(t => t.type === 'text');
        if (!freshText) return;
        const displayTarget =
            freshText.clips.find(c => c.id === activeClipId) || freshText.clips[0];
        if (displayTarget) {
            store.applyCaptionUpdate(styleOnly, {
                clipId: displayTarget.id,
                skipHistory: true,
                liveOnly: true,
            });
        }
    };

    const handleAddText = (preset) => {
        let track = tracks.find(t => t.type === 'text');
        if (!track) {
            useTimelineStore.getState().addTextTrack();
            track = useTimelineStore.getState().tracks.find(t => t.type === 'text');
        }
        const id = `clip-text-${Date.now()}`;
        addClip(track.id, {
            id, start: useTimelineStore.getState().currentTime, duration: 5,
            name: preset.name, content: preset.content || t('timeline.newTextDefault'),
            fontFamily: preset.fontFamily || 'Inter',
            fontSize: preset.fontSize || 48,
            color: preset.color || '#ffffff',
            type: 'text',
        });
        setActiveClip(id);
    };

    const translateCaptions = async () => {
        if (!translationLanguage || translationBusy) return;
        setTranslationBusy(true);
        setTranslationMessage('');
        try {
            const freshTrack = useTimelineStore.getState().tracks.find(track => track.type === 'text');
            const freshClips = (freshTrack?.clips || []).filter(isCaptionClip).slice().sort((a, b) => a.start - b.start);
            // Translation is a caption-track operation. Selecting a segment
            // to open this panel must never narrow the operation to one clip.
            const clips = freshClips;
            if (!clips.length) return;
            const pending = [];
            const requestIds = new Map();
            clips.forEach((clip, index) => {
                const stored = clip.captionTranslation || {};
                const sourceText = stored.source?.content ?? clip.content ?? clip.name ?? '';
                if (!stored.byLanguage?.[translationLanguage] && sourceText.trim()) {
                    const id = `caption-${index}`;
                    requestIds.set(id, clip.id);
                    pending.push({ id, text: sourceText });
                }
            });

            let received = new Map();
            if (pending.length) {
                for (let offset = 0; offset < pending.length; offset += 200) {
                    const batch = pending.slice(offset, offset + 200);
                    const response = await authFetch('/api/captions/translate', {
                        method: 'POST',
                        body: JSON.stringify({ targetLanguage: translationLanguage, captions: batch }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.message || data.error || t('textPanel.translationFailed'));
                    for (const row of data.translations || []) received.set(row.id, row.text);
                    if (batch.some(row => !String(received.get(row.id) || '').trim())) throw new Error(t('textPanel.translationFailed'));
                }
            }

            const updates = [];
            for (const clip of clips) {
                const stored = clip.captionTranslation || {};
                const source = stored.source || {
                    content: clip.content ?? clip.name ?? '',
                    name: clip.name ?? clip.content ?? '',
                    words: Array.isArray(clip.words) ? clip.words : [],
                    emphasis: clip.emphasis ?? null,
                };
                const requestId = [...requestIds].find(([, clipId]) => clipId === clip.id)?.[0];
                const translatedText = stored.byLanguage?.[translationLanguage]
                    || (requestId ? received.get(requestId) : null);
                if (!translatedText) continue;
                const byLanguage = { ...(stored.byLanguage || {}), [translationLanguage]: translatedText };
                updates.push({
                    clipId: clip.id,
                    fields: {
                        content: translatedText,
                        name: translatedText,
                        // Source word timestamps refer to source-language tokens;
                        // keep them in the translation record and avoid applying
                        // misleading word highlights to translated words.
                        words: [],
                        emphasis: null,
                        captionTranslation: { source, byLanguage, language: translationLanguage },
                    },
                });
            }
            if (!updates.length) throw new Error(t('textPanel.translationFailed'));
            const applied = useTimelineStore.getState().applyCaptionTranslations(updates);
            if (!applied) throw new Error(t('textPanel.translationFailed'));
            setTranslationMessage(t('textPanel.translationDone', {
                count: updates.length,
                language: CAPTION_LANGUAGES.find(([code]) => code === translationLanguage)?.[1] || translationLanguage,
            }));
        } catch (err) {
            console.error('[TextPanel] caption translation failed:', err);
            setTranslationMessage(err.message || t('textPanel.translationFailed'));
        } finally {
            setTranslationBusy(false);
        }
    };

    const restoreOriginalCaptions = () => {
        const freshTrack = useTimelineStore.getState().tracks.find(track => track.type === 'text');
        const updates = (freshTrack?.clips || []).filter(isCaptionClip).flatMap(clip => {
            const source = clip.captionTranslation?.source;
            if (!source) return [];
            return [{
                clipId: clip.id,
                fields: {
                    content: source.content,
                    name: source.name,
                    words: source.words || [],
                    emphasis: source.emphasis ?? null,
                    captionTranslation: { ...clip.captionTranslation, language: null },
                },
            }];
        });
        if (!updates.length) return;
        const applied = useTimelineStore.getState().applyCaptionTranslations(updates);
        setTranslationMessage(applied ? t('textPanel.translationRestored') : t('textPanel.translationFailed'));
    };

    const alignImportedScript = async (file) => {
        if (!file || scriptImportBusy || !translationLanguage) return;
        setScriptImportBusy(true);
        setScriptAlignment(null);
        setTranslationMessage('');
        try {
            const script = await readCaptionScriptFile(file);
            const freshTrack = useTimelineStore.getState().tracks.find(track => track.type === 'text');
            const clips = (freshTrack?.clips || []).filter(isCaptionClip).slice().sort((a, b) => a.start - b.start);
            if (!clips.length) throw new Error(t('textPanel.translationNoCaptions'));
            const captions = clips.map((clip, index) => ({
                id: `caption-${index}`,
                text: String(clip.captionTranslation?.source?.content ?? clip.content ?? clip.name ?? '').trim(),
            }));
            const response = await authFetch('/api/captions/align-script', {
                method: 'POST',
                body: JSON.stringify({ targetLanguage: translationLanguage, script, captions }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.message || data.error || t('textPanel.translationFailed'));
            if (!Array.isArray(data.alignments) || data.alignments.length !== clips.length) {
                throw new Error(t('textPanel.translationAlignmentFailed'));
            }
            const alignment = {
                language: translationLanguage,
                rows: data.alignments.map((row, index) => ({ ...row, clipId: clips[index].id })),
                alignmentMethod: data.alignmentMethod || 'semantic',
                applied: false,
            };
            setScriptFileName(file.name);
            setScriptAlignment(alignment);
            // Importing is the user's requested action: apply the exact script
            // text as soon as alignment succeeds, in one undoable edit. Keep a
            // visible readback below so the result is easy to verify.
            const applied = applyImportedScript(alignment);
            if (!applied) throw new Error(t('textPanel.translationFailed'));
        } catch (err) {
            console.error('[TextPanel] imported caption script failed:', err);
            setTranslationMessage(err.message || t('textPanel.translationAlignmentFailed'));
        } finally {
            setScriptImportBusy(false);
            if (scriptFileInput.current) scriptFileInput.current.value = '';
        }
    };

    const applyImportedScript = (alignment = scriptAlignment) => {
        if (!alignment?.rows?.length) return false;
        const freshTrack = useTimelineStore.getState().tracks.find(track => track.type === 'text');
        const clipsById = new Map((freshTrack?.clips || []).map(clip => [clip.id, clip]));
        const updates = alignment.rows.flatMap(row => {
            const clip = clipsById.get(row.clipId);
            if (!clip || !row.text) return [];
            const stored = clip.captionTranslation || {};
            const source = stored.source || {
                content: clip.content ?? clip.name ?? '',
                name: clip.name ?? clip.content ?? '',
                words: Array.isArray(clip.words) ? clip.words : [],
                emphasis: clip.emphasis ?? null,
            };
            const byLanguage = { ...(stored.byLanguage || {}), [alignment.language]: row.text };
            return [{
                clipId: clip.id,
                fields: {
                    content: row.text,
                    name: row.text,
                    words: [],
                    emphasis: null,
                    captionTranslation: { source, byLanguage, language: alignment.language },
                },
            }];
        });
        if (updates.length !== alignment.rows.length) {
            setTranslationMessage(t('textPanel.translationAlignmentFailed'));
            return false;
        }
        const applied = useTimelineStore.getState().applyCaptionTranslations(updates);
        if (!applied) {
            setTranslationMessage(t('textPanel.translationFailed'));
            return false;
        }
        setScriptAlignment({ ...alignment, applied: true });
        setTranslationMessage(t(
            alignment.alignmentMethod === 'proportional-fallback'
                ? 'textPanel.translationScriptAppliedFallback'
                : 'textPanel.translationScriptApplied',
            { count: updates.length },
        ));
        return true;
    };

    const hasTranslation = timedCaptionClips.some(clip => !!clip.captionTranslation?.language);
    const TranslationControls = () => (
        <section aria-label={t('textPanel.translationTitle')} style={{
            marginBottom: 14, padding: 12, borderRadius: 10,
            background: 'linear-gradient(145deg, rgba(255,255,255,0.055), rgba(255,255,255,0.018) 68%)',
            border: '1px solid rgba(255,255,255,0.13)',
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 8 }}>
                <Languages size={14} style={{ color: 'var(--fg-2)' }} />
                <span style={{ fontFamily: 'var(--f-sans)', fontSize: 12, fontWeight: 650, color: 'var(--fg)' }}>{t('textPanel.translationTitle')}</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
                <select
                    aria-label={t('textPanel.translationLanguage')}
                    value={translationLanguage}
                    onChange={event => {
                        setTranslationLanguage(event.target.value);
                        setScriptAlignment(null);
                        setTranslationMessage('');
                    }}
                    disabled={translationBusy || scriptImportBusy}
                    style={{ ...S.select, flex: 1, minWidth: 0, minHeight: 36, padding: '7px 9px', borderRadius: 7 }}
                >
                    <option value="">{t('textPanel.translationChooseLanguage')}</option>
                    {CAPTION_LANGUAGES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
                </select>
                <button type="button" onClick={translateCaptions} disabled={!translationLanguage || timedCaptionClips.length === 0 || translationBusy || scriptImportBusy}
                    style={{ border: 'none', borderRadius: 7, minHeight: 36, padding: '0 13px', background: 'var(--fg)', color: 'var(--bg)', fontFamily: 'var(--f-sans)', fontSize: 11, fontWeight: 700, cursor: translationLanguage && timedCaptionClips.length > 0 && !translationBusy && !scriptImportBusy ? 'pointer' : 'not-allowed', opacity: translationLanguage && timedCaptionClips.length > 0 && !translationBusy && !scriptImportBusy ? 1 : 0.55, whiteSpace: 'nowrap' }}>
                    {translationBusy ? t('textPanel.translationWorking') : t('textPanel.translationAction')}
                </button>
                {hasTranslation && <button type="button" onClick={restoreOriginalCaptions} disabled={translationBusy || scriptImportBusy} title={t('textPanel.translationRestore')}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--line)', borderRadius: 7, padding: '0 9px', background: 'transparent', color: 'var(--fg-2)', cursor: 'pointer' }}>
                    <RotateCcw size={13} />
                </button>}
            </div>
            <input
                ref={scriptFileInput}
                type="file"
                accept=".docx,.odt,.txt,.md,.html,.htm,.rtf,.srt,.vtt"
                aria-label={t('textPanel.translationImport')}
                onChange={event => alignImportedScript(event.target.files?.[0])}
                style={{ display: 'none' }}
            />
            <button type="button" onClick={() => scriptFileInput.current?.click()} disabled={!translationLanguage || scriptImportBusy || timedCaptionClips.length === 0}
                style={{ display: 'flex', width: '100%', alignItems: 'center', justifyContent: 'center', gap: 7, marginTop: 8, minHeight: 34, borderRadius: 7, border: '1px solid var(--line)', background: 'rgba(255,255,255,0.045)', color: 'var(--fg-2)', fontFamily: 'var(--f-sans)', fontSize: 11, fontWeight: 600, cursor: translationLanguage && !scriptImportBusy ? 'pointer' : 'not-allowed', opacity: translationLanguage && !scriptImportBusy ? 1 : 0.55 }}>
                {scriptImportBusy ? <RotateCcw size={13} className="animate-spin" /> : <Upload size={13} />}
                {scriptImportBusy ? t('textPanel.translationAligning') : t('textPanel.translationImport')}
            </button>
            <div style={{ marginTop: 5, fontFamily: 'var(--f-sans)', fontSize: 9.5, lineHeight: 1.4, color: 'var(--fg-4)' }}>{t('textPanel.translationImportFormats')}</div>
            {scriptAlignment && (
                <div style={{ marginTop: 10, padding: 9, borderRadius: 8, border: '1px solid var(--line)', background: 'rgba(255,255,255,0.035)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 10.5, fontWeight: 650 }}>
                        <FileText size={13} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{scriptFileName}</span>
                        <span style={{ marginLeft: 'auto', color: 'var(--fg-3)', flexShrink: 0 }}>{scriptAlignment.rows.length}</span>
                    </div>
                    <div style={{ margin: '6px 0 8px', color: 'var(--fg-3)', fontFamily: 'var(--f-sans)', fontSize: 9.5, lineHeight: 1.4 }}>{t(scriptAlignment.applied ? 'textPanel.translationReviewAppliedHint' : 'textPanel.translationReviewHint')}</div>
                    <div style={{ maxHeight: 180, overflowY: 'auto', display: 'grid', gap: 5 }}>
                        {scriptAlignment.rows.map((row, index) => (
                            <div key={row.clipId} style={{ padding: '6px 7px', borderRadius: 6, background: 'rgba(0,0,0,0.15)', border: '1px solid var(--line-soft)' }}>
                                <div style={{ color: 'var(--fg-4)', fontFamily: 'var(--f-sans)', fontSize: 9, lineHeight: 1.35 }}>{index + 1}. {row.sourceText}</div>
                                <textarea
                                    aria-label={t('textPanel.translationReviewCaption', { count: index + 1 })}
                                    value={row.text}
                                    onChange={event => setScriptAlignment(current => current && ({
                                        ...current,
                                        applied: false,
                                        rows: current.rows.map(item => item.clipId === row.clipId ? { ...item, text: event.target.value } : item),
                                    }))}
                                    rows={Math.min(3, Math.max(1, Math.ceil(row.text.length / 42)))}
                                    style={{ display: 'block', width: '100%', resize: 'vertical', boxSizing: 'border-box', marginTop: 4, padding: 5, border: '1px solid var(--line-soft)', borderRadius: 5, background: 'rgba(255,255,255,0.035)', color: 'var(--fg)', fontFamily: 'var(--f-sans)', fontSize: 10.5, lineHeight: 1.35, outline: 'none' }}
                                />
                            </div>
                        ))}
                    </div>
                    {!scriptAlignment.applied && <button type="button" onClick={() => applyImportedScript()} disabled={scriptAlignment.rows.some(row => !row.text.trim())} style={{ width: '100%', minHeight: 34, marginTop: 8, border: 'none', borderRadius: 7, background: 'var(--fg)', color: 'var(--bg)', fontFamily: 'var(--f-sans)', fontSize: 11, fontWeight: 700, cursor: scriptAlignment.rows.some(row => !row.text.trim()) ? 'not-allowed' : 'pointer', opacity: scriptAlignment.rows.some(row => !row.text.trim()) ? 0.55 : 1 }}>
                        {t('textPanel.translationApplyImported')}
                    </button>}
                </div>
            )}
            <div style={{ marginTop: 8, fontFamily: 'var(--f-sans)', fontSize: 10.5, lineHeight: 1.45, color: 'var(--fg-3)' }}>{t('textPanel.translationHint')}</div>
            {translationMessage && <div role="status" style={{ marginTop: 8, fontFamily: 'var(--f-sans)', fontSize: 11, color: 'var(--fg-2)' }}>{translationMessage}</div>}
        </section>
    );

    const WordHighlightControl = () => (
        <section aria-label={t('textPanel.wordHighlightTitle')} style={{
            marginBottom: 14, padding: '10px 12px', borderRadius: 9,
            background: 'rgba(255,255,255,0.035)', border: '1px solid var(--line-soft)',
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
        }}>
            <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: 'var(--f-sans)', fontSize: 11, fontWeight: 650, color: 'var(--fg)' }}>
                    {t('textPanel.wordHighlightTitle')}
                </div>
                <div style={{ marginTop: 3, fontFamily: 'var(--f-sans)', fontSize: 10, lineHeight: 1.4, color: 'var(--fg-3)' }}>
                    {captionWordsAvailable ? t('textPanel.wordHighlightHint') : t('textPanel.wordHighlightNeedsTiming')}
                </div>
            </div>
            <button
                type="button"
                role="switch"
                aria-checked={wordHighlightOn}
                aria-label={t('textPanel.wordHighlightTitle')}
                onClick={() => useTimelineStore.getState().setCaptionWordHighlight(!wordHighlightOn)}
                style={{
                    position: 'relative', width: 42, height: 24, flexShrink: 0, borderRadius: 99,
                    border: '1px solid var(--line)', background: wordHighlightOn ? 'var(--fg)' : 'var(--bg-3)', cursor: 'pointer',
                }}
            >
                <span style={{
                    position: 'absolute', top: 2, left: wordHighlightOn ? 20 : 2, width: 18, height: 18,
                    borderRadius: '50%', background: wordHighlightOn ? 'var(--bg)' : 'var(--fg-2)', transition: 'left .15s ease',
                }} />
            </button>
        </section>
    );

    // ── No captions yet → Add presets ─────────────────────────────────────────
    if (captionClips.length === 0) {
        return (
            <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 16 }}>
                    <Type size={13} style={{ color: 'var(--fg-4)' }} />
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-4)', textTransform: 'uppercase', letterSpacing: '0.1em' }}>{t('textPanel.addText')}</span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
                    {[
                        { name: t('textPanel.presetHeading'),    content: t('textPanel.presetHeadingContent'),    fontSize: 72, fontWeight: 'bold',   preview: { fontSize: 20, fontWeight: 700 }, sub: t('textPanel.presetHeadingSub') },
                        { name: t('textPanel.presetSubheading'), content: t('textPanel.presetSubheadingContent'), fontSize: 48, fontWeight: 'medium', preview: { fontSize: 14, fontWeight: 500 }, sub: t('textPanel.presetSubheadingSub') },
                        { name: t('textPanel.presetBodyText'),   content: t('textPanel.presetBodyTextContent'),   fontSize: 24,                      preview: { fontSize: 11, fontWeight: 400 }, sub: t('textPanel.presetBodyTextSub') },
                    ].map(preset => (
                        <button key={preset.name} onClick={() => handleAddText(preset)}
                            style={{ padding: 14, background: 'rgba(255,255,255,0.03)', border: '0.5px solid var(--line)', borderRadius: 8, textAlign: 'left', cursor: 'pointer', transition: 'background 0.15s' }}
                            onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.06)'}
                            onMouseLeave={e => e.currentTarget.style.background = 'rgba(255,255,255,0.03)'}>
                            <div style={{ ...preset.preview, fontFamily: 'var(--f-sans)', color: 'var(--fg)', marginBottom: 3 }}>{preset.name}</div>
                            <div style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-4)' }}>{preset.sub}</div>
                        </button>
                    ))}
                </div>

                <div style={{ borderTop: '0.5px solid var(--line)', paddingTop: 12 }}>
                    <button onClick={() => handleAddText({ name: t('textPanel.textDefaultName'), content: t('textPanel.enterTextHere'), fontSize: 48 })}
                        style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                            padding: '8px 0', borderRadius: 7, cursor: 'pointer',
                            background: 'color-mix(in oklch, var(--accent) 10%, transparent)',
                            border: '0.5px solid color-mix(in oklch, var(--accent) 30%, transparent)',
                            color: 'var(--accent)', fontFamily: 'var(--f-mono)', fontSize: 10,
                            textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                        <Plus size={12} /> {t('textPanel.addTextLayer')}
                    </button>
                </div>
            </div>
        );
    }

    // ── Shared header (always shown when captions exist) ───────────────────────
    // R129 — `flexShrink: 0` right next to `minWidth: 0` on this same div was
    // self-defeating: flexShrink:0 forbids shrinking outright, so the
    // minWidth:0 beside it never did anything. In French (and any language
    // whose translations run longer than English — "Global"/"Individual"
    // vs. "GLOBAL"/"PAR SEGMENT") the label+count group and ModeToggle's two
    // buttons together exceed a narrow panel's width with nowhere to give,
    // so the row — and with it every row below it in the panel, since
    // nothing clips the overflow — renders wider than the panel and gets
    // cut off (ModeToggle's second button pushed off entirely; see
    // claude/textpanel-header-overflow-R129.md for the screenshot that
    // caught this). Fix: let the label GROUP shrink (minWidth: 0 now
    // actually applies) and let the label TEXT itself truncate with an
    // ellipsis if it's still too long, while keeping the count pill and
    // ModeToggle's buttons — both of which would look broken if squeezed —
    // at their natural size (flexShrink: 0) so they're always fully legible
    // and clickable.
    const Header = () => (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
                <span style={{
                    fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-4)', textTransform: 'uppercase', letterSpacing: '0.1em',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
                }}>
                    {editMode === 'global' ? t('textPanel.captionStyle') : t('textPanel.segments')}
                </span>
                {editMode === 'global' && captionClips.length > 0 && (
                    <span style={{
                        fontFamily: 'var(--f-mono)', fontSize: 9, padding: '2px 7px', borderRadius: 99,
                        flexShrink: 0,
                        background: globalFlash ? 'rgba(255,255,255,0.18)' : 'rgba(255,255,255,0.07)',
                        color: 'var(--fg-2)',
                        border: `0.5px solid rgba(255,255,255,${globalFlash ? 0.34 : 0.14})`,
                        transition: 'all 0.3s ease',
                    }}>
                        {t('textPanel.captionsCount', { count: captionClips.length })}
                    </span>
                )}
            </div>
            <ModeToggle mode={editMode} onChange={setEditMode} />
        </div>
    );

    // Count how many segments have per-segment overrides vs. global style
    const customCount = captionClips.filter(clip =>
        Object.keys(globalStyle).some(k => k !== 'content' && clip[k] !== undefined && clip[k] !== globalStyle[k])
    ).length;

    // ── Individual mode ────────────────────────────────────────────────────────
    if (editMode === 'individual') {
        return (
            <div>
                <Header />
                <TranslationControls />
                <WordHighlightControl />
                <div style={{
                    display: 'flex', alignItems: 'center', gap: 5,
                    marginBottom: 8, padding: '4px 8px',
                    background: 'rgba(255,255,255,0.025)',
                    borderRadius: 5, border: '0.5px solid var(--line-soft)',
                }}>
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-4)' }}>
                        ↓ {t('textPanel.expandCaptionHint')}
                    </span>
                    {customCount > 0 && (
                        <span style={{
                            marginLeft: 'auto', fontFamily: 'var(--f-mono)', fontSize: 9,
                            color: 'var(--fg-2)', padding: '2px 6px',
                            background: 'rgba(255,255,255,0.07)',
                            borderRadius: 99, border: '0.5px solid rgba(255,255,255,0.15)',
                        }}>
                            {t('textPanel.customCount', { count: customCount })}
                        </span>
                    )}
                </div>
                <div style={{ maxHeight: '55vh', overflowY: 'auto' }}>
                    {captionClips
                        .slice()
                        .sort((a, b) => a.start - b.start)
                        .map(clip => (
                            <SegmentRow
                                key={clip.id}
                                clip={clip}
                                trackId={textTrack.id}
                                globalStyle={globalStyle}
                                isActive={activeClipId === clip.id}
                                onActivate={setActiveClip}
                            />
                        ))
                    }
                </div>
            </div>
        );
    }

    // ── Global mode — always accessible when captions exist ───────────────────
    // displayClip is the active text clip if selected, otherwise the first caption.
    // All style changes fan out to every caption clip via handleUpdate.
    // Content is per-segment: only shown when a specific clip is active.
    // livePos passes the current drag position values so StyleEditor can display
    // them without reading from the (not-yet-updated) store.
    const livePos = (liveOverride.x !== undefined || liveOverride.y !== undefined)
        ? { x: liveOverride.x, y: liveOverride.y }
        : null;

    // Capture just the caption-style-relevant fields (not `content`, `start`,
    // `duration`, etc.) so "Save as preset" produces a reusable CAPTION_STYLE
    // preset rather than snapshotting one specific clip's transcript text.
    const buildCaptionPresetSettings = () => ({
        fontFamily:     displayClip.fontFamily     || 'Inter',
        fontSize:       displayClip.fontSize       || 48,
        fontWeight:     displayClip.fontWeight     || 'normal',
        fontStyle:      displayClip.fontStyle      || 'normal',
        textDecoration: displayClip.textDecoration || 'none',
        color:          displayClip.color          || '#ffffff',
        textAlign:      displayClip.textAlign      || 'center',
        backgroundColor: displayClip.backgroundColor ?? null,
        backgroundOpacity: displayClip.backgroundOpacity ?? 100,
        backgroundPaddingX: displayClip.backgroundPaddingX ?? displayClip.backgroundPadding ?? 0.16,
        backgroundPaddingY: displayClip.backgroundPaddingY ?? (displayClip.backgroundPadding != null ? Number(displayClip.backgroundPadding) * 0.55 : 0.08),
        backgroundRadius: displayClip.backgroundRadius ?? 0.04,
        stroke:         displayClip.stroke         || null,
        textShadow:     displayClip.textShadow     || null,
        animation:      displayClip.animation      || null,
        x:              displayClip.x,
        y:              displayClip.y,
        rotation:       Number(displayClip.rotation) || 0,
    });

    return (
        <div>
            <Header />
            <TranslationControls />
            <WordHighlightControl />
            <StyleEditor
                clip={displayClip}
                onUpdate={handleUpdate}
                onLiveUpdate={handleLiveUpdate}
                livePos={livePos}
                showContent={activeClip && isTextClip}
            />
            <SaveAsPresetButton
                presetType="CAPTION_STYLE"
                defaultName={t('textPanel.myCaptionStyle')}
                buildSettings={buildCaptionPresetSettings}
            />
        </div>
    );
};

export default TextPanel;
