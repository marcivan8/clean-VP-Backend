/**
 * client/src/components/MotionPanel.jsx
 *
 * The Motion tab — the UI that makes the motion engine reachable.
 *
 * ─── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * The engine (client/src/motion/) has a growing library of keyframe-generating
 * presets, easing curves, and a resolver driving both preview and export. This
 * panel exposes the complete kind-specific preset groups and hand-authored
 * keyframes to the editor.
 *
 * That is this codebase's signature failure, documented eight times over in
 * CLAUDE.md (R33, R37, /api/brain/organize, R46, R52, R55, R55c, and
 * DirectorIntelligence — the module written to fix R52, itself unwired). This
 * panel is the caller, and §10 of scripts/test_motion_engine.js asserts it
 * stays one.
 *
 * ─── IT REUSES KeyframeEditor RATHER THAN REPLACING IT ──────────────────────
 * `components/Effects/KeyframeEditor.jsx` is a complete visual keyframe
 * timeline that has never been mounted. It speaks the effect system's data
 * shape, so `motion/KeyframeBridge.js` translates — no changes to the editor,
 * and no second keyframe UI competing with it.
 */

import React, { useCallback, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';

import useTimelineStore from '../store/useTimelineStore';
import { MOTION_PRESETS, PRESET_GROUPS } from '../motion/MotionPresets.js';
import { applyPresetToClip, clipToMotionLayer } from '../motion/ClipAdapter.js';
import {
    buildEditorModel,
    applyKeyframeOp,
    MOTION_PARAM_DEFS,
    CUSTOM_ANIMATION_ID,
} from '../motion/KeyframeBridge.js';
import KeyframeEditor from './Effects/KeyframeEditor.jsx';
import { PanelSection } from './ui/PanelControls.jsx';
import TemplatePanel from './TemplatePanel.jsx';
import StyleRecipePanel from './StyleRecipePanel.jsx';
import MotionDirectorPanel from './MotionDirectorPanel.jsx';
import BackgroundPanel from './BackgroundPanel.jsx';

// Small, looping examples let users see the motion before applying it. These
// are deliberately lightweight CSS samples: they don't render media or run a
// second animation engine inside the inspector.
function previewMotionFor(id) {
    if (/glitch/.test(id)) return 'glitch';
    if (/flip-3d/.test(id)) return 'flip';
    if (/kinetic-slam/.test(id)) return 'slam';
    if (/elastic-snap/.test(id)) return 'bounce';
    if (/typewriter|word-reveal|wipe|mask|reveal/.test(id)) return 'reveal';
    if (/glow/.test(id)) return 'glow';
    if (/blur|focus/.test(id)) return 'focus';
    if (/heartbeat/.test(id)) return 'heartbeat';
    if (/pulse/.test(id)) return 'pulse';
    if (/shake/.test(id)) return 'shake';
    if (/wiggle|swing/.test(id)) return 'wiggle';
    if (/bounce|drop/.test(id)) return 'bounce';
    if (/spin/.test(id)) return 'spin';
    if (/rotate|orbit/.test(id)) return 'rotate';
    if (/float/.test(id)) return 'float';
    if (/parallax/.test(id)) return 'parallax';
    if (/zoom|ken-burns|punch|push|pull/.test(id)) return /out|pull/.test(id) ? 'zoom-out' : 'zoom-in';
    if (/pan-up|pedestal-up/.test(id)) return 'pan-up';
    if (/pan-down|pedestal-down/.test(id)) return 'pan-down';
    if (/drift-diagonal/.test(id)) return 'drift-diagonal';
    if (/drift-left|slide-left|whip/.test(id)) return 'slide-left';
    if (/drift-right/.test(id)) return 'slide-right';
    if (/pan/.test(id)) return 'pan-right';
    return 'pop';
}

function MotionPresetPreview({ presetId, group, cue }) {
    const motion = previewMotionFor(presetId);
    return (
        <span className={`motion-preset-preview motion-preset-preview--${group}`} aria-hidden="true">
            <span className={`motion-preset-preview__sample motion-preset-preview__sample--${motion}`}>
                {group === 'text' && <span className="motion-preset-preview__type"><b>Aa</b><i /><i /></span>}
                {group === 'image' && <span className="motion-preset-preview__image"><i /><b /><em /></span>}
                {group === 'sticker' && <svg viewBox="0 0 32 32" focusable="false"><path d="m16 2.8 3.9 8 8.8 1.3-6.4 6.2 1.5 8.8-7.8-4.2-7.8 4.2 1.5-8.8-6.4-6.2 8.8-1.3z" /></svg>}
                {group === 'camera' && <span className="motion-preset-preview__frame"><i /><b /><em /></span>}
            </span>
            <span className="motion-preset-preview__caption">{cue}</span>
        </span>
    );
}

const MOTION_PREVIEW_STYLES = `
.motion-preset-preview{height:56px;position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:6px;background:linear-gradient(135deg,rgba(0,229,255,.07),rgba(138,43,226,.09));}
.motion-preset-preview:before,.motion-preset-preview:after{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at 50% 110%,rgba(0,229,255,.10),transparent 58%)}
.motion-preset-preview__sample{position:relative;display:flex;align-items:center;justify-content:center;transform-origin:center;animation-duration:1.9s;animation-iteration-count:infinite;animation-timing-function:ease-in-out;animation-fill-mode:both;}
.motion-preset-preview__type{width:53px;height:31px;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:19px 3px 3px;gap:2px 4px;align-items:center;color:#eafaff;text-shadow:0 0 9px rgba(0,229,255,.6)}
.motion-preset-preview__type b{font-size:18px;line-height:1;font-weight:700;letter-spacing:-1px;grid-row:1 / 4}.motion-preset-preview__type i{height:2px;border-radius:3px;background:rgba(207,239,255,.63)}.motion-preset-preview__type i:last-child{width:70%}
.motion-preset-preview__image{width:38px;height:29px;position:relative;overflow:hidden;border:1px solid rgba(218,244,255,.7);border-radius:4px;background:linear-gradient(145deg,#293658 0 48%,#6949a0 49% 62%,#12b5b1 63%)}
.motion-preset-preview__image i{position:absolute;width:9px;height:9px;right:5px;top:4px;border-radius:50%;background:#ffe5a0}.motion-preset-preview__image b{position:absolute;bottom:-4px;left:-3px;width:28px;height:18px;transform:rotate(28deg);border-radius:5px;background:#39d1c5}.motion-preset-preview__image em{position:absolute;bottom:-8px;right:-5px;width:28px;height:22px;transform:rotate(-25deg);border-radius:5px;background:#a87beb}
.motion-preset-preview--sticker svg{width:27px;height:27px;fill:#ffd166;stroke:#fff1b7;stroke-width:1;filter:drop-shadow(0 2px 4px rgba(255,185,69,.35))}
.motion-preset-preview__frame{width:42px;height:28px;position:relative;overflow:hidden;border:1px solid rgba(225,243,255,.72);border-radius:3px;background:linear-gradient(#2c3b66 0 52%,#1b9099 53% 58%,#25344a 59%)}
.motion-preset-preview__frame i{position:absolute;right:5px;top:4px;width:7px;height:7px;border-radius:50%;background:#ffe4a0}.motion-preset-preview__frame b{position:absolute;bottom:-8px;left:-2px;width:30px;height:21px;transform:rotate(32deg);background:#637a9e}.motion-preset-preview__frame em{position:absolute;bottom:-9px;right:-7px;width:26px;height:19px;transform:rotate(-26deg);background:#52b9aa}
.motion-preset-preview__caption{position:absolute;right:5px;bottom:4px;font:8px/1 ui-monospace,monospace;letter-spacing:.08em;color:rgba(223,240,255,.62);text-transform:uppercase}
.motion-preset-preview__sample--reveal{animation-name:mp-reveal}.motion-preset-preview__sample--glow{animation-name:mp-glow}.motion-preset-preview__sample--focus{animation-name:mp-focus}.motion-preset-preview__sample--heartbeat{animation-name:mp-heartbeat}.motion-preset-preview__sample--pulse{animation-name:mp-pulse}.motion-preset-preview__sample--shake{animation-name:mp-shake}.motion-preset-preview__sample--wiggle{animation-name:mp-wiggle}.motion-preset-preview__sample--bounce{animation-name:mp-bounce}.motion-preset-preview__sample--spin{animation-name:mp-spin}.motion-preset-preview__sample--rotate{animation-name:mp-rotate}.motion-preset-preview__sample--float{animation-name:mp-float}.motion-preset-preview__sample--parallax{animation-name:mp-parallax}.motion-preset-preview__sample--zoom-in{animation-name:mp-zoom-in}.motion-preset-preview__sample--zoom-out{animation-name:mp-zoom-out}.motion-preset-preview__sample--pan-up{animation-name:mp-pan-up}.motion-preset-preview__sample--pan-down{animation-name:mp-pan-down}.motion-preset-preview__sample--drift-diagonal{animation-name:mp-diagonal}.motion-preset-preview__sample--slide-left{animation-name:mp-slide-left}.motion-preset-preview__sample--slide-right{animation-name:mp-slide-right}.motion-preset-preview__sample--pan-right{animation-name:mp-pan-right}.motion-preset-preview__sample--pop{animation-name:mp-pop}.motion-preset-preview__sample--flip{animation-name:mp-flip}.motion-preset-preview__sample--slam{animation-name:mp-slam}.motion-preset-preview__sample--glitch{animation-name:mp-glitch}
@keyframes mp-reveal{0%,15%{clip-path:inset(0 100% 0 0);opacity:.2}70%,100%{clip-path:inset(0);opacity:1}}@keyframes mp-glow{0%,100%{filter:drop-shadow(0 0 1px #8a2be2)}50%{filter:drop-shadow(0 0 9px #00e5ff)}}@keyframes mp-focus{0%,20%{filter:blur(4px);opacity:.35;transform:scale(.94)}75%,100%{filter:blur(0);opacity:1;transform:scale(1)}}@keyframes mp-heartbeat{0%,45%,100%{transform:scale(1)}15%{transform:scale(1.16)}28%{transform:scale(1)}37%{transform:scale(1.1)}}@keyframes mp-pulse{0%,100%{transform:scale(.9);opacity:.72}50%{transform:scale(1.08);opacity:1}}@keyframes mp-shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-4px)}40%,80%{transform:translateX(4px)}}@keyframes mp-wiggle{0%,100%{transform:rotate(0)}25%{transform:rotate(-9deg)}75%{transform:rotate(9deg)}}@keyframes mp-bounce{0%,100%{transform:translateY(-7px)}55%{transform:translateY(3px)}75%{transform:translateY(-2px)}}@keyframes mp-spin{0%{transform:rotate(-100deg) scale(.5);opacity:.3}70%,100%{transform:rotate(0) scale(1);opacity:1}}@keyframes mp-rotate{0%,100%{transform:rotate(-9deg)}55%{transform:rotate(3deg)}}@keyframes mp-float{0%,100%{transform:translateY(3px)}50%{transform:translateY(-5px)}}@keyframes mp-parallax{0%,100%{transform:translateX(-4px) scale(.96)}50%{transform:translateX(4px) scale(1.04)}}@keyframes mp-zoom-in{0%{transform:scale(.82)}100%{transform:scale(1.15)}}@keyframes mp-zoom-out{0%{transform:scale(1.15)}100%{transform:scale(.82)}}@keyframes mp-pan-up{0%,100%{transform:translateY(4px)}50%{transform:translateY(-4px)}}@keyframes mp-pan-down{0%,100%{transform:translateY(-4px)}50%{transform:translateY(4px)}}@keyframes mp-diagonal{0%,100%{transform:translate(-4px,4px)}50%{transform:translate(4px,-4px)}}@keyframes mp-slide-left{0%{transform:translateX(14px);opacity:.2}75%,100%{transform:translateX(0);opacity:1}}@keyframes mp-slide-right{0%{transform:translateX(-14px);opacity:.2}75%,100%{transform:translateX(0);opacity:1}}@keyframes mp-pan-right{0%,100%{transform:translateX(-4px)}50%{transform:translateX(4px)}}@keyframes mp-pop{0%{transform:scale(.55);opacity:.2}72%{transform:scale(1.12);opacity:1}100%{transform:scale(1)}}@keyframes mp-flip{0%{transform:perspective(70px) rotateY(-80deg);opacity:.2}75%,100%{transform:perspective(70px) rotateY(0);opacity:1}}@keyframes mp-slam{0%{transform:translateY(-15px) scale(1.25);opacity:.2}70%{transform:translateY(2px) scale(.88);opacity:1}100%{transform:translateY(0) scale(1)}}@keyframes mp-glitch{0%,100%{transform:translate(0);filter:none}20%{transform:translate(-3px,1px);filter:drop-shadow(3px 0 #00e5ff)}22%{transform:translate(3px,-1px);filter:drop-shadow(-3px 0 #8a2be2)}24%{transform:translate(0);filter:none}65%{transform:translate(0)}67%{transform:translate(2px);filter:drop-shadow(-2px 0 #00e5ff)}}
@media(prefers-reduced-motion:reduce){.motion-preset-preview__sample{animation:none!important;opacity:1!important;filter:none!important;transform:none!important;clip-path:none!important}}
`;

export default function MotionPanel() {
    const { t } = useTranslation('editor');
    const [presetSearch, setPresetSearch] = useState('');
    const presetSearchQuery = presetSearch.trim().toLowerCase();

    const { tracks, activeClipId, currentTime, updateClip, saveToHistory } = useTimelineStore(
        useShallow(state => ({
            tracks:        state.tracks,
            activeClipId:  state.activeClipId,
            currentTime:   state.currentTime,
            updateClip:    state.updateClip,
            saveToHistory: state.saveToHistory,
        }))
    );

    // Resolve the selected clip and the track it lives on. Both are needed:
    // updateClip is keyed by (trackId, clipId).
    const { clip, trackId, trackType } = useMemo(() => {
        for (const track of (tracks || [])) {
            for (const c of (track.clips || [])) {
                if (c.id === activeClipId) return { clip: c, trackId: track.id, trackType: track.type };
            }
        }
        return { clip: null, trackId: null, trackType: null };
    }, [tracks, activeClipId]);

    const layer = useMemo(() => (clip ? clipToMotionLayer(clip) : null), [clip]);

    // Only offer presets that make sense for what is selected — camera moves on
    // a caption, or a typewriter on a video clip, are noise.
    const presetIds = useMemo(() => {
        if (!layer) return [];
        const out = [];
        for (const group of PRESET_GROUPS) {
            if (group.kinds.includes(layer.kind)) out.push({ group: group.group, ids: group.ids });
        }
        return out;
    }, [layer]);

    const activePresetId = useMemo(() => {
        const anims = clip?.animations;
        if (!Array.isArray(anims) || anims.length === 0) return null;
        return anims[0]?.presetId || null;
    }, [clip]);

    const isCustom = useMemo(() => {
        const anims = clip?.animations;
        return Array.isArray(anims) && anims.length === 1 && anims[0]?.id === CUSTOM_ANIMATION_ID;
    }, [clip]);

    const handleApplyPreset = useCallback((presetId) => {
        if (!clip || !trackId) return;
        try {
            const updates = applyPresetToClip(clip, presetId);
            if (!updates || Object.keys(updates).length === 0) {
                console.warn(`[MotionPanel] preset "${presetId}" produced no animation`);
                return;
            }
            saveToHistory?.();
            updateClip(trackId, clip.id, updates);
        } catch (err) {
            console.error('[MotionPanel] applyPreset failed:', err.message);
        }
    }, [clip, trackId, updateClip, saveToHistory]);

    const handleClear = useCallback(() => {
        if (!clip || !trackId) return;
        try {
            saveToHistory?.();
            // Clear BOTH representations. Leaving the legacy string behind would
            // let it re-supply an animation through LEGACY_ANIMATION_MAP, so
            // "remove animation" would visibly do nothing.
            updateClip(trackId, clip.id, { animations: [], animation: 'none' });
        } catch (err) {
            console.error('[MotionPanel] clear failed:', err.message);
        }
    }, [clip, trackId, updateClip, saveToHistory]);

    // ── Keyframe editor plumbing ────────────────────────────────────────────
    const editorModel = useMemo(() => buildEditorModel(clip), [clip]);

    const dispatchKeyframeOp = useCallback((op) => {
        if (!clip || !trackId) return;
        try {
            const updates = applyKeyframeOp(clip, op);
            if (!updates || Object.keys(updates).length === 0) return;
            saveToHistory?.();
            updateClip(trackId, clip.id, updates);
        } catch (err) {
            console.error('[MotionPanel] keyframe op failed:', err.message);
        }
    }, [clip, trackId, updateClip, saveToHistory]);

    // KeyframeEditor's callbacks are (effectId, paramName, time, value, easing).
    // The effectId is ignored — this panel owns exactly one custom animation.
    const handleAddKeyframe = useCallback((_effectId, param, time, value, easing) => {
        dispatchKeyframeOp({ kind: 'add', param, time, value, easing });
    }, [dispatchKeyframeOp]);

    const handleRemoveKeyframe = useCallback((_effectId, param, time) => {
        dispatchKeyframeOp({ kind: 'remove', param, time });
    }, [dispatchKeyframeOp]);

    // Add a keyframe at the playhead for a parameter that has none yet, using
    // its neutral value — the normal way to start animating something.
    const handleStartAnimating = useCallback((param) => {
        if (!clip) return;
        const localTime = Math.max(0, (currentTime || 0) - (clip.start || 0));
        dispatchKeyframeOp({
            kind: 'add',
            param,
            time: Math.min(localTime, Number(clip.duration) || 0),
            value: MOTION_PARAM_DEFS[param]?.neutral ?? 0,
            easing: 'easeOutCubic',
        });
    }, [clip, currentTime, dispatchKeyframeOp]);

    const unanimatedParams = useMemo(() => {
        const existing = editorModel?.effect?.keyframes || {};
        return Object.keys(MOTION_PARAM_DEFS).filter(p => !existing[p] || existing[p].length === 0);
    }, [editorModel]);

    // R105: one tree for both states. With two separate returns, selecting a
    // clip unmounted and rebuilt the whole template library (see TemplatePanel).
    if (!clip) {
        return (
            <section className="p-4 border-b border-border/50">
                <div className="flex items-center justify-between mb-3">
                    <div className="text-xs text-muted-foreground uppercase tracking-wider font-bold">
                        {t('motionPanel.title')}
                    </div>
                    <span />
                </div>
                <StyleRecipePanel />
                <TemplatePanel selectedClip={null} selectedTrackId={null} />
                <div className="p-4 rounded-md border border-dashed border-border text-center">
                    <p className="text-xs text-muted-foreground">{t('motionPanel.selectClip')}</p>
                </div>
            </section>
        );
    }

    return (
        <section className="p-4 border-b border-border/50">
            <div className="flex items-center justify-between mb-3">
                <div className="text-xs text-muted-foreground uppercase tracking-wider font-bold">
                    {t('motionPanel.title')}
                </div>
                <div className="text-[10px] text-green-400 font-mono">{t('ideLayout.active')}</div>
            </div>

            <StyleRecipePanel />
            <TemplatePanel selectedClip={clip} selectedTrackId={trackId} />
            {/* R92: write the motion (AI or verb by verb) */}
            <MotionDirectorPanel clip={clip} trackId={trackId} trackType={trackType} />
            {/* R92: free background removal for video clips */}
            {trackType === 'video' && <BackgroundPanel clip={clip} trackId={trackId} />}

            {/* R118 - preset groups are collapsible sections on the shared kit
                (components/ui/PanelControls.jsx), and each is a radiogroup:
                one preset is active at a time, so a row of plain buttons
                announced nothing about which. The status line and Clear moved
                into the FIRST group's header, where the thing being cleared
                is in view. */}
            <input
                type="search"
                value={presetSearch}
                onChange={event => setPresetSearch(event.target.value)}
                placeholder={t('motionPanel.searchPresets')}
                aria-label={t('motionPanel.searchPresets')}
                style={{
                    width: '100%', height: 32, margin: '8px 0', padding: '0 9px',
                    borderRadius: 'var(--r-xs)', border: '0.5px solid var(--line)',
                    background: 'var(--glass)', color: 'var(--fg-1)',
                    fontFamily: 'var(--f-sans)', fontSize: 11,
                }}
            />
            <p style={{ margin: '0 0 7px', color: 'var(--fg-4)', fontFamily: 'var(--f-sans)', fontSize: 10, lineHeight: 1.4 }}>
                {t('motionPanel.previewHint')}
            </p>
            <style>{MOTION_PREVIEW_STYLES}</style>
            {presetIds.map(({ group, ids }, groupIndex) => (
                <PanelSection
                    key={group}
                    title={t(`motionPanel.group.${group}`)}
                    collapsible
                    onReset={groupIndex === 0 && (isCustom || activePresetId) ? handleClear : null}
                    resetLabel={t('motionPanel.clear')}
                    right={groupIndex === 0 ? (
                        <span style={{
                            maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap', fontFamily: 'var(--f-sans)', fontSize: 10,
                            color: (isCustom || activePresetId) ? 'var(--accent)' : 'var(--fg-4)',
                        }}>
                            {isCustom
                                ? t('motionPanel.customKeyframes')
                                : activePresetId
                                    ? t('motionPanel.usingPreset', { name: MOTION_PRESETS[activePresetId]?.label || activePresetId })
                                    : t('motionPanel.noAnimation')}
                        </span>
                    ) : null}
                >
                    <div
                        role="radiogroup"
                        aria-label={t(`motionPanel.group.${group}`)}
                        style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}
                    >
                        {ids.filter(id => !presetSearchQuery || `${MOTION_PRESETS[id]?.label || id} ${id}`.toLowerCase().includes(presetSearchQuery)).map(id => {
                            const active = activePresetId === id;
                            return (
                                <button
                                    key={id}
                                    type="button"
                                    role="radio"
                                    aria-checked={active}
                                    onClick={() => handleApplyPreset(id)}
                                    title={MOTION_PRESETS[id]?.label || id}
                                    aria-label={t('motionPanel.applyPreset', { name: MOTION_PRESETS[id]?.label || id })}
                                    style={{
                                        display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 5,
                                        minWidth: 0, padding: 5, cursor: 'pointer',
                                        borderRadius: 'var(--r-xs)', textAlign: 'left',
                                        overflow: 'hidden', fontFamily: 'var(--f-sans)', fontSize: 10.5,
                                        fontWeight: active ? 600 : 500,
                                        border: `0.5px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
                                        background: active ? 'var(--accent-soft)' : 'var(--glass)',
                                        color: active ? 'var(--accent)' : 'var(--fg-2)',
                                        transition: 'background 0.12s, color 0.12s, border-color 0.12s, transform 0.12s',
                                    }}
                                >
                                    <MotionPresetPreview presetId={id} group={group} cue={t(`motionPanel.motionCue.${previewMotionFor(id)}`)} />
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', padding: '0 2px' }}>
                                        {MOTION_PRESETS[id]?.label || id}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </PanelSection>
            ))}

            {/* Hand-authored keyframes.
                Values are OFFSETS and MULTIPLIERS against the clip's own
                transform, because that is how the resolver composes them —
                showing an absolute that silently behaves as an offset would be
                worse than showing the truth. */}
            <PanelSection title={t('motionPanel.keyframes')} collapsible>
                {unanimatedParams.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {unanimatedParams.map(param => (
                            <button
                                key={param}
                                type="button"
                                onClick={() => handleStartAnimating(param)}
                                title={t('motionPanel.startAnimating', { param: t(`motionPanel.param.${param}`) })}
                                style={{
                                    height: 24, padding: '0 8px', cursor: 'pointer',
                                    borderRadius: 'var(--r-xs)',
                                    border: '0.5px solid var(--line)', background: 'var(--glass)',
                                    color: 'var(--fg-3)', fontFamily: 'var(--f-sans)', fontSize: 10.5,
                                }}
                            >
                                + {t(`motionPanel.param.${param}`)}
                            </button>
                        ))}
                    </div>
                )}

                {editorModel && (
                    <KeyframeEditor
                        effect={editorModel.effect}
                        definition={editorModel.definition}
                        duration={editorModel.duration}
                        playhead={Math.max(0, (currentTime || 0) - (clip.start || 0))}
                        onAddKeyframe={handleAddKeyframe}
                        onUpdateKeyframe={handleAddKeyframe}
                        onRemoveKeyframe={handleRemoveKeyframe}
                    />
                )}
            </PanelSection>
        </section>
    );
}
