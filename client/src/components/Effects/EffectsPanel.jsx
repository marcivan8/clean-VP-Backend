/**
 * EffectsPanel.jsx
 * Main effects management panel with effect list, add effect button,
 * and integration with presets.
 */

import React, { useState, useMemo, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
    Sparkles,
    Plus,
    Trash2,
    Eye,
    EyeOff,
    ChevronDown,
    ChevronRight,
    GripVertical,
    Wand2,
    Grid3X3,
    X,
    Search,
    Palette,
    Waves,
    Zap,
    Sun,
    Move3D,
    Film,
    SparklesIcon
} from 'lucide-react';
import { useEffectRegistry } from '../../hooks/useEffects';
// R185: effects live on the clip (clip.effects), where the preview and the
// export read them; useEffects wrote to engine entities nothing rendered.
import { useClipEffects } from '../../hooks/useClipEffects.js';
import { isHandAppliableEffect } from '../../effects/handAppliable.js';
import EffectControls from './EffectControls';
import PresetBrowser from './PresetBrowser';

// Category icons map
const CATEGORY_ICONS = {
    blur: Waves,
    color: Palette,
    distortion: Zap,
    light: Sun,
    transform: Move3D,
    transition: Film,
    ai: SparklesIcon,
    default: Sparkles
};

/**
 * Single effect item in the effects list
 */
const EffectItem = ({
    effect,
    index,
    count,
    isExpanded,
    onToggle,
    onRemove,
    onExpandToggle,
    onUpdateParams,
    onAddKeyframe,
    onMove,
    playhead
}) => {
    const { t } = useTranslation('editor');
    const { getDefinition } = useEffectRegistry();
    const definition = getDefinition(effect.type);

    const Icon = CATEGORY_ICONS[definition?.category] || CATEGORY_ICONS.default;

    return (
        <div className={`
            border border-border rounded-lg overflow-hidden transition-all
            ${effect.enabled ? 'bg-card' : 'bg-card/50 opacity-60'}
        `}>
            {/* Header */}
            <div className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-white/5"
                onClick={() => onExpandToggle(effect.id)}
                draggable
                onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; onMove.start(index); }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); onMove.drop(index); }}
                onDragEnd={() => onMove.end()}>
                {/*
                  R166 — this handle used to be a GripVertical with `cursor-grab`
                  and nothing behind it: the panel destructured `reorderEffects`
                  from the hook and never called it. An effect STACK is ordered —
                  a blur before a glow is not the same frame as a glow before a
                  blur — so the affordance was promising the one thing the panel
                  could not do. It now drags, and because native drag is not
                  keyboard-reachable it is also a real button with ArrowUp and
                  ArrowDown.
                */}
                <button
                    type="button"
                    aria-label={t('effects.reorderEffect', { name: definition?.name || effect.type })}
                    className="p-0.5 -m-0.5 rounded cursor-grab focus:outline-none focus:ring-2 focus:ring-primary/50"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                        e.preventDefault();
                        e.stopPropagation();
                        const to = e.key === 'ArrowUp' ? index - 1 : index + 1;
                        if (to >= 0 && to < count) onMove.to(index, to);
                    }}
                >
                    <GripVertical className="w-4 h-4 text-muted-foreground" />
                </button>

                <Icon className="w-4 h-4 text-primary" />

                <span className="flex-1 text-sm font-medium truncate">
                    {definition?.name || effect.type}
                </span>

                <div className="flex items-center gap-1">
                    {/* Engine badge */}
                    <span className={`
                        text-[10px] px-1.5 py-0.5 rounded font-mono uppercase
                        ${effect.engine === 'gpu' ? 'bg-green-500/20 text-green-400' :
                            effect.engine === 'ai' ? 'bg-purple-500/20 text-purple-400' :
                                'bg-blue-500/20 text-blue-400'}
                    `}>
                        {effect.engine || 'gpu'}
                    </span>

                    {/* Toggle enabled */}
                    <button
                        onClick={(e) => { e.stopPropagation(); onToggle(effect.id, !effect.enabled); }}
                        className="p-1 hover:bg-white/10 rounded"
                    >
                        {effect.enabled ?
                            <Eye className="w-4 h-4 text-muted-foreground" /> :
                            <EyeOff className="w-4 h-4 text-muted-foreground/50" />
                        }
                    </button>

                    {/* Remove */}
                    <button
                        onClick={(e) => { e.stopPropagation(); onRemove(effect.id); }}
                        className="p-1 hover:bg-red-500/20 rounded text-muted-foreground hover:text-red-400"
                    >
                        <Trash2 className="w-4 h-4" />
                    </button>

                    {/* Expand/collapse */}
                    {isExpanded ?
                        <ChevronDown className="w-4 h-4 text-muted-foreground" /> :
                        <ChevronRight className="w-4 h-4 text-muted-foreground" />
                    }
                </div>
            </div>

            {/* Expanded controls */}
            {isExpanded && (
                <div className="border-t border-border p-3 bg-black/20">
                    <EffectControls
                        effect={effect}
                        definition={definition}
                        onUpdateParams={onUpdateParams}
                        onAddKeyframe={onAddKeyframe}
                        playhead={playhead}
                    />
                </div>
            )}
        </div>
    );
};

/**
 * Add effect dropdown/modal
 */
const AddEffectMenu = ({ onAdd, onClose, inline = false }) => {
    const { t } = useTranslation('editor');
    const [search, setSearch] = useState('');
    const { categories, search: searchEffects } = useEffectRegistry();

    // getCategorized() and search() both return DEFINITION OBJECTS carrying
    // their own `type` — not [type, def] pairs, which is what this menu used to
    // destructure. Every button rendered with an undefined key and an undefined
    // name, and clicking one called onAdd(undefined).
    const filteredCategories = useMemo(() => {
        // Only effects that render on a live path — see effects/handAppliable.js
        // for which are excluded and why. Same rule the AI's
        // apply_motion_effect_stack applies, so the two surfaces cannot drift.
        const keep = (defs) => (Array.isArray(defs) ? defs : []).filter(def => isHandAppliableEffect(def?.type));

        if (!search) {
            const offered = {};
            for (const [cat, defs] of Object.entries(categories || {})) {
                const kept = keep(defs);
                if (kept.length > 0) offered[cat] = kept;
            }
            return offered;
        }

        const grouped = {};
        for (const def of keep(searchEffects(search))) {
            const cat = def.category || 'other';
            if (!grouped[cat]) grouped[cat] = [];
            grouped[cat].push(def);
        }
        return grouped;
    }, [search, categories, searchEffects]);

    return (
        <div className={inline
            ? 'bg-card/40 border border-border rounded-xl overflow-hidden flex flex-col'
            : 'absolute z-50 top-full left-0 right-0 mt-2 bg-card border border-border rounded-xl shadow-2xl overflow-hidden max-h-[400px] flex flex-col'}>
            {/* Search */}
            <div className="p-3 border-b border-border">
                <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <input
                        type="text"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t('effects.searchEffects')}
                        className="w-full bg-secondary border border-border rounded-lg pl-9 pr-8 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/50"
                        autoFocus={!inline}
                    />
                    {!inline && (
                        <button
                            onClick={onClose}
                            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 hover:bg-white/10 rounded"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    )}
                </div>
            </div>

            {/* Categories */}
            <div className="overflow-y-auto flex-1 p-2">
                {Object.entries(filteredCategories).map(([category, effects]) => {
                    const Icon = CATEGORY_ICONS[category] || CATEGORY_ICONS.default;

                    return (
                        <div key={category} className="mb-3">
                            <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground uppercase tracking-wider">
                                <Icon className="w-3 h-3" />
                                {t(`effects.categories.${category}`, category)}
                            </div>
                            <div className="grid grid-cols-2 gap-1">
                                {(Array.isArray(effects) ? effects : []).map((def) => (
                                    <button
                                        key={def.type}
                                        onClick={() => { onAdd(def.type); if (!inline) onClose?.(); }}
                                        title={inline ? t('effects.tapToAdd', 'Add to this clip') : undefined}
                                        className="flex items-center gap-2 px-3 py-2 text-sm text-left rounded-lg hover:bg-white/5 transition-colors"
                                    >
                                        <span className="flex-1 truncate">{def.name}</span>
                                        <span className={`
                                            text-[9px] px-1 py-0.5 rounded font-mono uppercase
                                            ${def.engine === 'gpu' ? 'bg-green-500/20 text-green-400' :
                                                def.engine === 'ai' ? 'bg-purple-500/20 text-purple-400' :
                                                    'bg-blue-500/20 text-blue-400'}
                                        `}>
                                            {def.engine || 'gpu'}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

/**
 * Main Effects Panel
 */
const EffectsPanel = ({
    targetId,
    playbackEngine,
    playhead = 0,
    className = ''
}) => {
    const { t } = useTranslation('editor');
    const [expandedEffects, setExpandedEffects] = useState(new Set());
    const [showPresets, setShowPresets] = useState(false);

    const {
        effects,
        addEffect,
        removeEffect,
        updateEffectParams,
        toggleEffect,
        addKeyframe,
        reorderEffects,
        clearEffects,
        applyPreset,
        isVideoClip,
    } = useClipEffects(targetId);

    const moveTo = useCallback((from, to) => {
        const ids = effects.map(e => e.id);
        if (from < 0 || to < 0 || from >= ids.length || to >= ids.length || from === to) return;
        const next = [...ids];
        next.splice(to, 0, next.splice(from, 1)[0]);
        reorderEffects(next);
    }, [effects, reorderEffects]);

    /**
     * Reordering, for both the drag and the keyboard.
     *
     * `reorderEffects` takes the full ordered id list, so a move is computed
     * from the current order rather than tracked incrementally — two drops in
     * a row cannot then disagree about where an effect is.
     */
    const dragFrom = useRef(null);
    const move = useMemo(() => ({
        start: (index) => { dragFrom.current = index; },
        end: () => { dragFrom.current = null; },
        drop: (index) => {
            const from = dragFrom.current;
            dragFrom.current = null;
            if (from == null || from === index) return;
            moveTo(from, index);
        },
        to: (from, to) => moveTo(from, to),
    }), [moveTo]);

    const handleExpandToggle = (effectId) => {
        setExpandedEffects(prev => {
            const next = new Set(prev);
            if (next.has(effectId)) {
                next.delete(effectId);
            } else {
                next.add(effectId);
            }
            return next;
        });
    };

    const handleAddEffect = (type) => {
        const newEffect = addEffect(type);
        if (newEffect) {
            // Only the newest effect opens, so the list of effects to add
            // stays close by instead of sliding further down with every tap.
            setExpandedEffects(new Set([newEffect.id]));
        }
    };

    // No target selected, or not a video clip (footage effects apply to video,
    // like the AI's apply_motion_effect_stack).
    if (!targetId || !isVideoClip) {
        return (
            <div className={`flex flex-col items-center justify-center h-full text-muted-foreground ${className}`}>
                <Sparkles className="w-10 h-10 mb-3 opacity-30" />
                <p className="text-sm">{targetId ? t('effects.selectVideoClip', 'Effects apply to video clips. Select a video clip on the timeline.') : t('effects.selectClipToAddEffects')}</p>
            </div>
        );
    }

    return (
        <div className={`flex flex-col h-full ${className}`}>
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <div className="flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-primary" />
                    <h3 className="font-semibold text-sm">{t('effects.title')}</h3>
                    {effects.length > 0 && (
                        <span className="text-[10px] bg-primary/20 text-primary px-1.5 py-0.5 rounded-full font-mono">
                            {effects.length}
                        </span>
                    )}
                </div>

                <div className="flex items-center gap-1">
                    {/* Presets button */}
                    <button
                        onClick={() => setShowPresets(!showPresets)}
                        className={`p-2 rounded-lg transition-colors ${showPresets ? 'bg-primary/20 text-primary' : 'hover:bg-white/5'}`}
                        title={t('effects.browsePresets')}
                    >
                        <Wand2 className="w-4 h-4" />
                    </button>

                    {/* Clear all */}
                    {effects.length > 0 && (
                        <button
                            onClick={clearEffects}
                            className="p-2 rounded-lg hover:bg-red-500/20 text-muted-foreground hover:text-red-400 transition-colors"
                            title={t('effects.clearAllEffects')}
                        >
                            <Trash2 className="w-4 h-4" />
                        </button>
                    )}
                </div>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto">
                {showPresets ? (
                    <PresetBrowser
                        targetId={targetId}
                        playbackEngine={playbackEngine}
                        onApplyPreset={applyPreset}
                        onClose={() => setShowPresets(false)}
                    />
                ) : (
                    <div className="p-4 space-y-2">
                        {/* Effects on this clip */}
                        {effects.length === 0 ? (
                            <p className="text-xs text-muted-foreground px-1">{t('effects.noEffectsApplied')}</p>
                        ) : (
                            effects.map((effect, index) => (
                                <EffectItem
                                    key={effect.id}
                                    effect={effect}
                                    index={index}
                                    count={effects.length}
                                    isExpanded={expandedEffects.has(effect.id)}
                                    onToggle={toggleEffect}
                                    onRemove={removeEffect}
                                    onExpandToggle={handleExpandToggle}
                                    onUpdateParams={updateEffectParams}
                                    onAddKeyframe={addKeyframe}
                                    onMove={move}
                                    playhead={playhead}
                                />
                            ))
                        )}

                        {/* R185: the catalog is always shown; a tap adds the effect to
                            the selected clip, visible in the preview and the export. */}
                        <div className="pt-2">
                            <div className="flex items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground">
                                <Plus className="w-3.5 h-3.5" /> {t('effects.tapToAddHint', 'Tap an effect to add it to the selected clip.')}
                            </div>
                            <AddEffectMenu inline onAdd={handleAddEffect} />
                        </div>
                    </div>
                )}
            </div>

            {/* Footer info */}
            <div className="px-4 py-2 border-t border-border bg-black/20">
                <p className="text-[10px] text-muted-foreground">
                    💡 {t('effects.tip')}
                </p>
            </div>
        </div>
    );
};

export default EffectsPanel;
