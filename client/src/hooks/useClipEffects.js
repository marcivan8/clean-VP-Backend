/**
 * client/src/hooks/useClipEffects.js — the Effects panel's data, stored ON
 * THE CLIP (R185).
 *
 * The panel used to write effects into the timeline engine's own effect
 * entities (useEffects -> timelineManager.dispatch(addEffect)), and nothing
 * ever copied them onto the clip. The preview (motion/TimelineVisualEffects,
 * revideo/EffectAdapter) and the export read `clip.effects`, so an effect
 * picked by hand showed up in the panel's list and changed nothing anywhere
 * else. The AI's apply_motion_effect_stack has always written `clip.effects`
 * through updateClip, and that path renders: this hook uses the same one,
 * with the same configs (effectRegistry.createConfig) and the same rule for
 * which effects a person may add (isHandAppliableEffect).
 *
 * Same interface as useEffects, so EffectsPanel and EffectControls are
 * unchanged. Every change is one undo step (updateClip saves history).
 * Footage effects apply to VIDEO clips only, like the AI's.
 */
import { useCallback, useMemo } from 'react';
import useTimelineStore from '../store/useTimelineStore';
import { effectRegistry } from '../effects/EffectRegistry.js';
import { isHandAppliableEffect } from '../effects/handAppliable.js';
import { presetLibrary } from '../effects/presets/PresetLibrary.js';

const ALSO_ALLOWED = ['fade_in', 'fade_out']; // the AI's path allows these too

/** May a person put this effect type on footage? */
export function canAddEffect(type) {
    return !!effectRegistry.get(type) && (isHandAppliableEffect(type) || ALSO_ALLOWED.includes(type));
}

function newId() {
    return `fx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** The video clip with this id and its track, or null. Pure. */
export function findVideoClip(tracks, clipId) {
    for (const track of tracks || []) {
        if (track.type !== 'video') continue;
        const clip = (track.clips || []).find(c => c.id === clipId);
        if (clip) return { track, clip };
    }
    return null;
}

/** A clip's effects in stack order. Pure. */
export function orderedEffects(clip) {
    return [...(clip?.effects || [])].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

/** Renumber `order` to match the array. Pure. */
function renumber(effects) {
    return effects.map((e, i) => ({ ...e, order: i }));
}

export function useClipEffects(targetId) {
    // Select the tracks (a stable reference) and derive from them; a selector
    // returning a fresh object every call would re-render forever.
    const tracks = useTimelineStore(s => s.tracks);
    const found = useMemo(() => findVideoClip(tracks, targetId), [tracks, targetId]);
    const trackId = found?.track?.id || null;
    const clip = found?.clip || null;
    const effects = useMemo(() => orderedEffects(clip), [clip]);

    /** Write a new effect list (one undo step). Returns false when there is no video clip. */
    const write = useCallback((transform) => {
        const st = useTimelineStore.getState();
        const hit = findVideoClip(st.tracks, targetId);
        if (!hit) return false;
        const next = renumber(transform(orderedEffects(hit.clip)));
        st.updateClip(hit.track.id, hit.clip.id, { effects: next });
        return true;
    }, [targetId]);

    const addEffect = useCallback((effectType, params = {}) => {
        if (!canAddEffect(effectType)) {
            console.warn(`[useClipEffects] "${effectType}" cannot be added to footage by hand`);
            return null;
        }
        const config = effectRegistry.createConfig(effectType, { id: newId(), params, enabled: true });
        return write(list => [...list, config]) ? config : null;
    }, [write]);

    const removeEffect = useCallback((effectId) => {
        write(list => list.filter(e => e.id !== effectId));
    }, [write]);

    const toggleEffect = useCallback((effectId, enabled) => {
        write(list => list.map(e => (e.id === effectId ? { ...e, enabled: enabled ?? e.enabled === false } : e)));
    }, [write]);

    // EffectControls sends wrapped values ({ ...schema, value }); a bare value
    // is wrapped in the existing schema so ranges and types are kept.
    const updateEffectParams = useCallback((effectId, params = {}) => {
        write(list => list.map((e) => {
            if (e.id !== effectId) return e;
            const nextParams = { ...(e.params || {}) };
            for (const [key, value] of Object.entries(params)) {
                const current = nextParams[key];
                nextParams[key] = value && typeof value === 'object' && !Array.isArray(value) && 'value' in value
                    ? { ...(current && typeof current === 'object' ? current : {}), ...value }
                    : { ...(current && typeof current === 'object' ? current : {}), value };
            }
            return { ...e, params: nextParams };
        }));
    }, [write]);

    // Keyframes on footage effects are timed by the PROJECT playhead
    // (effects/ClipEffectAdapter.js), which is what EffectControls passes.
    const addKeyframe = useCallback((effectId, paramName, time, value, easing = 'linear') => {
        write(list => list.map((e) => {
            if (e.id !== effectId) return e;
            const track = [...((e.keyframes || {})[paramName] || [])].filter(k => Math.abs(Number(k.time) - Number(time)) >= 0.01);
            track.push({ time: Number(time) || 0, value, easing });
            track.sort((a, b) => a.time - b.time);
            return { ...e, keyframes: { ...(e.keyframes || {}), [paramName]: track } };
        }));
    }, [write]);

    const removeKeyframe = useCallback((effectId, paramName, time) => {
        write(list => list.map((e) => {
            if (e.id !== effectId) return e;
            const track = ((e.keyframes || {})[paramName] || []).filter(k => Math.abs(Number(k.time) - Number(time)) >= 0.01);
            const keyframes = { ...(e.keyframes || {}) };
            if (track.length) keyframes[paramName] = track; else delete keyframes[paramName];
            return { ...e, keyframes };
        }));
    }, [write]);

    const reorderEffects = useCallback((effectIds) => {
        write((list) => {
            const byId = new Map(list.map(e => [e.id, e]));
            const ordered = effectIds.map(id => byId.get(id)).filter(Boolean);
            return [...ordered, ...list.filter(e => !effectIds.includes(e.id))];
        });
    }, [write]);

    const clearEffects = useCallback(() => { write(() => []); }, [write]);

    // A preset is a bundle of effects: the ones a person may add are put on
    // the clip, the rest are skipped and reported.
    const applyPreset = useCallback((presetId) => {
        const preset = presetLibrary.getPreset(presetId);
        if (!preset) return { added: 0, skipped: [] };
        const configs = (preset.createEffects({ targetId, targetType: 'placement' }) || [])
            .map(e => (e?.serialize ? e.serialize() : e));
        const usable = configs.filter(c => canAddEffect(c?.type));
        const skipped = configs.filter(c => !canAddEffect(c?.type)).map(c => c?.type);
        if (usable.length) {
            write(list => [...list, ...usable.map(c => effectRegistry.createConfig(c.type, {
                id: newId(),
                params: Object.fromEntries(Object.entries(c.params || {}).map(([k, v]) => [k, v && typeof v === 'object' && 'value' in v ? v.value : v])),
                enabled: c.enabled !== false,
                ...(c.keyframes ? { keyframes: c.keyframes } : {}),
            }))]);
        }
        return { added: usable.length, skipped };
    }, [targetId, write]);

    return {
        effects,
        isVideoClip: !!clip,
        trackId,
        loading: false,
        addEffect,
        removeEffect,
        updateEffectParams,
        toggleEffect,
        addKeyframe,
        removeKeyframe,
        reorderEffects,
        clearEffects,
        applyPreset,
    };
}

export default useClipEffects;
