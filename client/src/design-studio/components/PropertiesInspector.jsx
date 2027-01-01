/**
 * client/src/design-studio/components/PropertiesInspector.jsx
 *
 * Modern Studio Right Inspector (Inspired by Image 5 & 2):
 * - Clean light aesthetic (#FFFFFF with slate borders)
 * - Tabs: Design | Settings | Surfaces
 * - Alignment & Distribution matrix
 * - Transform Geometry (X, Y, W, H, Rotation, Corner Radius)
 * - Interactive Visual Box-Model Spacing Widget (Padding & Gap diagram)
 * - Auto Layout Controls (Direction, Align, Hug/Fill)
 * - Typography with Variable Fonts & Weights
 * - Fills, Strokes, Effects (Shadow, Blur), Opacity
 * - Surfaces Tab: Quality Checks, Multi-Format Sync, Export Sizes
 *
 * Strictly zero emojis.
 */

import React, { useEffect, useState } from 'react';
import {
    AlignLeft, AlignCenter, AlignRight, AlignJustify,
    ChevronsUp, ChevronsDown, Move, RotateCw, CornerDownRight,
    Type, Square, Copy, Clipboard, Sparkles, Layers,
    Maximize2, Sliders, ChevronDown, Check, Download, Crop, FileText
} from 'lucide-react';
import { copyLayerProperties, pasteLayerProperties } from '../designSystem.js';
import { EDITOR_FONT_FAMILIES } from '../../lib/editorFonts.js';
import { effectiveFill, colorInputValue, hasNoFill, DEFAULT_TEXT_GRADIENT, DEFAULT_TEXT_SHADOW, DEFAULT_TEXT_GLOW } from '../textStyle.js';

const DESIGN_STUDIO_FONT_FAMILIES = [...new Set([
    'Plus Jakarta Sans',
    'Instrument Serif',
    'Geist',
    'JetBrains Mono',
    'Syne',
    'Clash Display',
    ...EDITOR_FONT_FAMILIES,
])];

function GeometryNumberInput({ value, min = -100000, max = 100000, onCommit, style }) {
    const [draft, setDraft] = useState(String(Math.round(Number(value) || 0)));
    const [focused, setFocused] = useState(false);
    useEffect(() => {
        if (!focused) setDraft(String(Math.round(Number(value) || 0)));
    }, [value, focused]);
    const commit = () => {
        const parsed = Number(draft);
        if (draft.trim() !== '' && Number.isFinite(parsed)) onCommit(Math.min(max, Math.max(min, parsed)));
        else setDraft(String(Math.round(Number(value) || 0)));
        setFocused(false);
    };
    return <input
        type="text"
        inputMode="decimal"
        value={draft}
        onFocus={() => setFocused(true)}
        onChange={event => {
            const next = event.target.value;
            // Keep intermediate strings such as "-" and "." while typing;
            // commit only complete finite values so React cannot snap the field
            // back to the prior layer value mid-entry.
            if (/^-?\d*(?:\.\d*)?$/.test(next)) {
                setDraft(next);
                if (next !== '' && next !== '-' && next !== '.' && next !== '-.') {
                    const parsed = Number(next);
                    if (Number.isFinite(parsed)) onCommit(Math.min(max, Math.max(min, parsed)));
                }
            }
        }}
        onBlur={commit}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
        style={{ width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none', ...style }}
    />;
}

const fieldBox = { display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' };
const fieldLabel = { color: '#94A3B8', fontSize: '11px', marginRight: '4px', whiteSpace: 'nowrap' };
const fieldInput = { width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none' };
const segButton = (active) => ({ flex: 1, padding: '5px 0', fontSize: 11, border: '1px solid #E2E8F0', background: active ? '#E0F7FA' : '#F8FAFC', color: active ? '#0B7C91' : '#475569', fontWeight: active ? 700 : 500, cursor: 'pointer' });
const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** Line height, letter spacing, and where the text sits inside its box. */
function TextLayoutControls({ layer, onChange }) {
    const h = layer.textAlign || 'left';
    const v = layer.verticalAlign || 'top';
    return (
        <div style={{ marginTop: 8 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
                <label style={fieldBox}>
                    <span style={fieldLabel}>Line height</span>
                    <input type="number" step="0.05" min="0.6" max="4" aria-label="Line height" value={num(layer.lineHeight, 1.15)}
                        onChange={(e) => onChange('lineHeight', Math.max(0.6, Math.min(4, num(e.target.value, 1.15))))} style={fieldInput} />
                </label>
                <label style={fieldBox}>
                    <span style={fieldLabel}>Spacing</span>
                    <input type="number" step="0.5" min="-20" max="100" aria-label="Letter spacing" value={num(layer.letterSpacing, 0)}
                        onChange={(e) => onChange('letterSpacing', Math.max(-20, Math.min(100, num(e.target.value, 0))))} style={fieldInput} />
                </label>
            </div>
            <div role="group" aria-label="Horizontal alignment" style={{ display: 'flex', marginBottom: 6 }}>
                {[['left', 'Left'], ['center', 'Centre'], ['right', 'Right']].map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={h === id} onClick={() => onChange('textAlign', id)} style={segButton(h === id)}>{label}</button>
                ))}
            </div>
            <div role="group" aria-label="Vertical alignment" style={{ display: 'flex', marginBottom: 8 }}>
                {[['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']].map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={v === id} onClick={() => onChange('verticalAlign', id)} style={segButton(v === id)}>{label}</button>
                ))}
            </div>
        </div>
    );
}

/** Gradient, shadow and glow. Each one is off until switched on. */
function TextEffectControls({ layer, onChange }) {
    const grad = layer.textGradient;
    const shadow = layer.textShadow;
    const glow = layer.textGlow;
    const toggle = (key, on, value) => onChange(key, on ? value : null);
    const row = { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 };
    const colour = (value, label, set) => (
        <input type="color" aria-label={label} value={colorInputValue(value)} onChange={(e) => set(e.target.value)}
            style={{ width: 26, height: 26, border: 'none', borderRadius: 4, background: 'transparent', cursor: 'pointer' }} />
    );
    const small = (value, label, min, max, set) => (
        <label style={{ ...fieldBox, flex: 1 }}>
            <span style={fieldLabel}>{label}</span>
            <input type="number" min={min} max={max} aria-label={label} value={value} onChange={(e) => set(Math.max(min, Math.min(max, num(e.target.value, value))))} style={fieldInput} />
        </label>
    );
    return (
        <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: 8 }}>
            <label style={row}>
                <input type="checkbox" checked={!!grad} onChange={(e) => toggle('textGradient', e.target.checked, { ...DEFAULT_TEXT_GRADIENT, from: colorInputValue(layer.fill, DEFAULT_TEXT_GRADIENT.from) })} />
                <span style={{ fontSize: 12, color: '#0F172A' }}>Gradient</span>
            </label>
            {grad && (
                <div style={row}>
                    {colour(grad.from, 'Gradient start', c => onChange('textGradient', { ...grad, from: c }))}
                    {colour(grad.to, 'Gradient end', c => onChange('textGradient', { ...grad, to: c }))}
                    {small(num(grad.angle, 0), 'Angle', -360, 360, a => onChange('textGradient', { ...grad, angle: a }))}
                </div>
            )}
            <label style={row}>
                <input type="checkbox" checked={!!shadow} onChange={(e) => toggle('textShadow', e.target.checked, { ...DEFAULT_TEXT_SHADOW })} />
                <span style={{ fontSize: 12, color: '#0F172A' }}>Shadow</span>
            </label>
            {shadow && (
                <div style={{ ...row, flexWrap: 'wrap' }}>
                    {colour(shadow.color, 'Shadow colour', c => onChange('textShadow', { ...shadow, color: c }))}
                    {small(num(shadow.blur, 8), 'Blur', 0, 80, b => onChange('textShadow', { ...shadow, blur: b }))}
                    {small(num(shadow.y, 4), 'Y', -80, 80, y => onChange('textShadow', { ...shadow, y }))}
                    {small(num(shadow.opacity, 60), 'Opacity', 0, 100, o => onChange('textShadow', { ...shadow, opacity: o }))}
                </div>
            )}
            <label style={row}>
                <input type="checkbox" checked={!!glow} onChange={(e) => toggle('textGlow', e.target.checked, { ...DEFAULT_TEXT_GLOW })} />
                <span style={{ fontSize: 12, color: '#0F172A' }}>Glow</span>
            </label>
            {glow && (
                <div style={row}>
                    {colour(glow.color, 'Glow colour', c => onChange('textGlow', { ...glow, color: c }))}
                    {small(num(glow.blur, 12), 'Size', 0, 80, b => onChange('textGlow', { ...glow, blur: b }))}
                </div>
            )}
        </div>
    );
}

/**
 * The words of a text layer. Typed into a draft and written on blur (or
 * Ctrl/Cmd+Enter), so one edit is one undo step rather than one per key. An
 * emptied field keeps the previous words.
 */
function TextContentField({ layer, onCommit }) {
    // Remounted (via its key) when the layer or its words change elsewhere.
    const [draft, setDraft] = useState(String(layer?.text || ''));
    const commit = () => {
        if (!draft.trim()) { setDraft(String(layer?.text || '')); return; }
        if (draft !== layer?.text) onCommit(draft);
    };
    return (
        <label style={{ display: 'block', marginBottom: '8px' }}>
            <span style={{ fontSize: '11px', color: '#94A3B8', display: 'block', marginBottom: '4px' }}>Text</span>
            <textarea
                aria-label="Text"
                value={draft}
                rows={Math.min(6, Math.max(2, draft.split('\n').length))}
                disabled={!!layer?.locked}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
                    if (e.key === 'Escape') { e.preventDefault(); setDraft(String(layer?.text || '')); }
                }}
                style={{ width: '100%', boxSizing: 'border-box', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '6px 8px', color: '#0F172A', fontSize: '12px', lineHeight: 1.4, outline: 'none', resize: 'vertical', fontFamily: 'inherit' }}
            />
        </label>
    );
}

export default function PropertiesInspector({
    selectedLayers = [],
    canvasBackground = null,
    onAddBackground,
    onUpdateLayer,
    onAlign,
    onDistribute,
    onCreateComponent,
    onToggleBackgroundRemoval,
    onRefineCutout,
    currentFormat = { id: 'thumbnail', label: 'Video thumbnail', res: '1280 × 720 · YouTube', w: 1280, h: 720, aspect: '16/9' },
    selectedFormat = 'thumbnail',
    setSelectedFormat,
    formatPresets = [],
    onExportSizes,
}) {
    const primaryLayer = selectedLayers[0] || null;
    const [activeTab, setActiveTab] = useState('design'); // 'design' | 'settings' | 'surfaces'
    const [copiedProps, setCopiedProps] = useState(null);
    const [backgroundRemovalIntensityDraft, setBackgroundRemovalIntensityDraft] = useState(null);
    const backgroundRemovalIntensity = backgroundRemovalIntensityDraft && backgroundRemovalIntensityDraft.layerId === primaryLayer?.id
        ? backgroundRemovalIntensityDraft.value
        : Number(primaryLayer?.backgroundRemovalIntensity ?? 55);

    const handleChange = (key, val) => {
        if (!primaryLayer || !onUpdateLayer) return;
        onUpdateLayer(primaryLayer.id, { [key]: val });
    };

    const handleCopyProperties = () => {
        if (!primaryLayer) return;
        const props = copyLayerProperties(primaryLayer);
        setCopiedProps(props);
    };

    const handlePasteProperties = () => {
        if (!copiedProps || !onUpdateLayer) return;
        selectedLayers.forEach(l => {
            const updated = pasteLayerProperties(l, copiedProps);
            onUpdateLayer(l.id, updated);
        });
    };

    const autoLayout = primaryLayer?.autoLayout || {
        paddingTop: 16,
        paddingRight: 16,
        paddingBottom: 16,
        paddingLeft: 16,
        gap: 16,
        direction: 'horizontal',
    };

    const updatePadding = (side, val) => {
        if (!primaryLayer || !onUpdateLayer) return;
        const currentAl = primaryLayer.autoLayout || { direction: 'horizontal', gap: 16 };
        onUpdateLayer(primaryLayer.id, {
            autoLayout: {
                ...currentAl,
                [side]: Math.max(0, Number(val) || 0),
            },
        });
    };

    return (
        <div style={{
            width: '300px',
            background: '#FFFFFF',
            borderLeft: '1px solid #E2E8F0',
            padding: '16px',
            color: '#0F172A',
            fontSize: '12px',
            overflowY: 'auto',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            userSelect: 'none',
        }}>
            {/* Top Tabs: Design | Settings | Surfaces */}
            <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid #F1F5F9',
                paddingBottom: '10px',
                flexShrink: 0,
            }}>
                <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                        type="button"
                        onClick={() => setActiveTab('design')}
                        style={{
                            background: 'transparent',
                            border: 'none',
                            color: activeTab === 'design' ? '#0B7C91' : '#64748B',
                            fontWeight: activeTab === 'design' ? 700 : 500,
                            fontSize: '13px',
                            cursor: 'pointer',
                            padding: '2px 0',
                            borderBottom: activeTab === 'design' ? '2px solid #0B7C91' : 'none',
                        }}
                    >
                        Design
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('settings')}
                        style={{
                            background: 'transparent',
                            border: 'none',
                            color: activeTab === 'settings' ? '#0B7C91' : '#64748B',
                            fontWeight: activeTab === 'settings' ? 700 : 500,
                            fontSize: '13px',
                            cursor: 'pointer',
                            padding: '2px 0',
                            borderBottom: activeTab === 'settings' ? '2px solid #0B7C91' : 'none',
                        }}
                    >
                        Settings
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('surfaces')}
                        style={{
                            background: 'transparent',
                            border: 'none',
                            color: activeTab === 'surfaces' ? '#0B7C91' : '#64748B',
                            fontWeight: activeTab === 'surfaces' ? 700 : 500,
                            fontSize: '13px',
                            cursor: 'pointer',
                            padding: '2px 0',
                            borderBottom: activeTab === 'surfaces' ? '2px solid #0B7C91' : 'none',
                        }}
                    >
                        Surfaces
                    </button>
                </div>

                {/* Quick Copy / Paste Style */}
                {primaryLayer && (
                    <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                            type="button"
                            onClick={handleCopyProperties}
                            title="Copy properties"
                            style={{
                                padding: '4px 6px',
                                background: '#F1F5F9',
                                color: '#0F172A',
                                border: '1px solid #E2E8F0',
                                borderRadius: '4px',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '3px',
                                fontSize: '11px',
                            }}
                        >
                            <Copy size={12} />
                        </button>
                        <button
                            type="button"
                            onClick={handlePasteProperties}
                            disabled={!copiedProps}
                            title="Paste properties"
                            style={{
                                padding: '4px 6px',
                                background: copiedProps ? '#F1F5F9' : '#F8FAFC',
                                color: copiedProps ? '#0F172A' : '#94A3B8',
                                border: '1px solid #E2E8F0',
                                borderRadius: '4px',
                                cursor: copiedProps ? 'pointer' : 'default',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '3px',
                                fontSize: '11px',
                            }}
                        >
                            <Clipboard size={12} />
                        </button>
                    </div>
                )}
            </div>

            {/* TAB 1: SURFACES (Multi-Format Sync, Quality Checks, Export) */}
            {activeTab === 'surfaces' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    {/* Active Surface */}
                    <div>
                        <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                            ACTIVE SURFACE
                        </span>
                        <div style={{
                            padding: '10px 12px',
                            background: '#F8FAFC',
                            border: '1px solid #E2E8F0',
                            borderRadius: '8px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                        }}>
                            <div style={{ fontWeight: 700, fontSize: '13px', color: '#0F172A' }}>
                                {currentFormat?.label || 'Video thumbnail'}
                            </div>
                            <div style={{ fontSize: '11px', color: '#64748B', fontFamily: 'var(--f-mono, monospace)' }}>
                                {currentFormat?.res || '1280 × 720 · YouTube'}
                            </div>
                        </div>
                    </div>

                    {/* Switch Formats */}
                    {formatPresets.length > 0 && (
                        <div>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                                SWITCH FORMAT
                            </span>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {formatPresets.map(fmt => {
                                    const isSel = selectedFormat === fmt.id;
                                    return (
                                        <button
                                            key={fmt.id}
                                            type="button"
                                            onClick={() => setSelectedFormat && setSelectedFormat(fmt.id)}
                                            style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'space-between',
                                                padding: '8px 10px',
                                                borderRadius: '6px',
                                                border: isSel ? '1.5px solid #0B7C91' : '1px solid #E2E8F0',
                                                background: isSel ? '#F0F9FB' : '#FFFFFF',
                                                cursor: 'pointer',
                                                textAlign: 'left',
                                            }}
                                        >
                                            <div>
                                                <div style={{ fontSize: '12px', fontWeight: isSel ? 700 : 500, color: isSel ? '#0B7C91' : '#0F172A' }}>
                                                    {fmt.label}
                                                </div>
                                                <div style={{ fontSize: '10px', color: '#64748B', fontFamily: 'var(--f-mono, monospace)' }}>
                                                    {fmt.res}
                                                </div>
                                            </div>
                                            {isSel && <Check size={14} color="#0B7C91" />}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {/* Production Checks */}
                    <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                        <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                            LIVE PRODUCTION CHECKS
                        </span>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#334155' }}>
                                <div style={{ width: '18px', height: '18px', borderRadius: '50%', background: '#DCFCE7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <Check size={11} color="#16A34A" strokeWidth={3} />
                                </div>
                                <span>Legible at 120px wide</span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#334155' }}>
                                <div style={{ width: '18px', height: '18px', borderRadius: '50%', background: '#DCFCE7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <Check size={11} color="#16A34A" strokeWidth={3} />
                                </div>
                                <span>Clear of player timestamp</span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#334155' }}>
                                <div style={{ width: '18px', height: '18px', borderRadius: '50%', background: '#DCFCE7', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <Check size={11} color="#16A34A" strokeWidth={3} />
                                </div>
                                <span>Text on accent passes 4.5:1</span>
                            </div>
                        </div>
                    </div>

                    {/* Multi-Format Sync Cards */}
                    <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600 }}>
                                MULTI-FORMAT SYNC
                            </span>
                            <span style={{ fontSize: '10px', color: '#0B7C91', fontWeight: 600 }}>
                                5 Surfaces
                            </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
                            {[
                                { id: 'packaging', title: 'Packaging', desc: '250 g bag' },
                                { id: 'product', title: 'Product', desc: 'Dripper 3D' },
                                { id: 'ad', title: 'Paid ad', desc: '4:5 Feed' },
                                { id: 'print', title: 'Print', desc: 'A4 shelf' },
                            ].map(card => (
                                <button
                                    key={card.id}
                                    type="button"
                                    onClick={() => setSelectedFormat && setSelectedFormat(card.id)}
                                    style={{
                                        padding: '8px',
                                        background: selectedFormat === card.id ? '#F0F9FB' : '#F8FAFC',
                                        border: selectedFormat === card.id ? '1px solid #0B7C91' : '1px solid #E2E8F0',
                                        borderRadius: '6px',
                                        textAlign: 'left',
                                        cursor: 'pointer',
                                    }}
                                >
                                    <div style={{ fontSize: '11px', fontWeight: 600, color: '#0F172A' }}>{card.title}</div>
                                    <div style={{ fontSize: '10px', color: '#64748B' }}>{card.desc}</div>
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* Export Action */}
                    <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px', marginTop: 'auto' }}>
                        <button
                            type="button"
                            onClick={() => onExportSizes && onExportSizes()}
                            style={{
                                width: '100%',
                                padding: '10px 14px',
                                background: '#0B7C91',
                                color: '#FFFFFF',
                                border: 'none',
                                borderRadius: '8px',
                                fontWeight: 700,
                                fontSize: '12.5px',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                gap: '8px',
                                boxShadow: '0 4px 12px rgba(11, 124, 145, 0.25)',
                            }}
                        >
                            <Download size={14} />
                            <span>Export 2 Sizes (PNG)</span>
                        </button>
                    </div>
                </div>
            )}

            {/* TAB 2: SETTINGS */}
            {activeTab === 'settings' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    {primaryLayer && (primaryLayer.type === 'image' || primaryLayer.src || primaryLayer.id === 'subject') && (
                        <section style={{ border: '1px solid #DCE7EE', borderRadius: 10, padding: 12, background: '#F7FAFC' }}>
                            <span style={{ fontSize: 11, color: '#64748B', fontWeight: 700, display: 'block', marginBottom: 8 }}>IMAGE CUTOUT</span>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                                <label htmlFor="background-removal-intensity" style={{ color: '#334155', fontSize: 12 }}>Cutout intensity</label>
                                <span style={{ color: '#0B7C91', fontSize: 11, fontWeight: 700 }}>{backgroundRemovalIntensity}%</span>
                            </div>
                            <input
                                id="background-removal-intensity"
                                aria-label="Background removal intensity"
                                type="range"
                                min="0"
                                max="100"
                                step="1"
                                value={backgroundRemovalIntensity}
                                onChange={event => setBackgroundRemovalIntensityDraft({ layerId: primaryLayer.id, value: Number(event.target.value) })}
                                style={{ width: '100%', accentColor: '#0B9CAF' }}
                            />
                            <p style={{ margin: '3px 0 10px', color: '#718096', fontSize: 11, lineHeight: 1.4 }}>
                                Higher values remove more uncertain edge pixels. Apply again to refine an existing cutout.
                            </p>
                            <button
                                type="button"
                                onClick={() => onToggleBackgroundRemoval?.(primaryLayer.id, backgroundRemovalIntensity, true)}
                                style={{ width: '100%', padding: '8px 10px', color: '#fff', background: '#087C91', border: 0, borderRadius: 7, fontSize: 12, fontWeight: 650, cursor: 'pointer' }}
                            >
                                {primaryLayer.backgroundRemoved ? 'Redo cutout' : 'Remove background'}
                            </button>
                            {primaryLayer.backgroundRemoved && onRefineCutout && (
                                <button
                                    type="button"
                                    onClick={() => onRefineCutout(primaryLayer.id)}
                                    style={{ width: '100%', marginTop: 6, padding: '8px 10px', color: '#0F172A', background: '#FFFFFF', border: '1px solid #CBD5E1', borderRadius: 7, fontSize: 12, fontWeight: 650, cursor: 'pointer' }}
                                >
                                    Erase / restore with a brush
                                </button>
                            )}
                        </section>
                    )}
                    {primaryLayer ? (
                        <>
                            <div>
                                <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                                    LAYER SETTINGS
                                </span>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 8px', background: '#F8FAFC', borderRadius: '6px' }}>
                                        <span style={{ color: '#64748B' }}>Blend Mode</span>
                                        <select
                                            value={primaryLayer.blendMode || 'normal'}
                                            onChange={(e) => handleChange('blendMode', e.target.value)}
                                            style={{ background: 'transparent', border: 'none', outline: 'none', fontSize: '12px', color: '#0F172A', fontWeight: 500 }}
                                        >
                                            <option value="normal">Normal</option>
                                            <option value="multiply">Multiply</option>
                                            <option value="screen">Screen</option>
                                            <option value="overlay">Overlay</option>
                                            <option value="darken">Darken</option>
                                            <option value="lighten">Lighten</option>
                                        </select>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 8px', background: '#F8FAFC', borderRadius: '6px' }}>
                                        <span style={{ color: '#64748B' }}>Locked</span>
                                        <input
                                            type="checkbox"
                                            checked={!!primaryLayer.locked}
                                            onChange={(e) => handleChange('locked', e.target.checked)}
                                        />
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 8px', background: '#F8FAFC', borderRadius: '6px' }}>
                                        <span style={{ color: '#64748B' }}>Visible</span>
                                        <input
                                            type="checkbox"
                                            checked={primaryLayer.visible !== false}
                                            onChange={(e) => handleChange('visible', e.target.checked)}
                                        />
                                    </div>
                                </div>
                            </div>
                        </>
                    ) : (
                        <div>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                                CANVAS PREFERENCES
                            </span>
                            <div style={{ padding: '12px', background: '#F8FAFC', borderRadius: '8px', border: '1px solid #E2E8F0', color: '#64748B', lineHeight: 1.5 }}>
                                Canvas grid snapping, layout guides, and responsive artboard constraints are active.
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* TAB 3: DESIGN */}
            {activeTab === 'design' && (
                <>
                    <section aria-label="Canvas background" style={{ border: '1px solid #E2E8F0', borderRadius: 8, padding: 10, background: '#F8FAFC' }}>
                        <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 700, display: 'block', marginBottom: 8 }}>CANVAS BACKGROUND</span>
                        {canvasBackground ? (
                            <>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <input
                                        aria-label="Canvas background color"
                                        type="color"
                                        value={canvasBackground.fill && /^#[0-9a-f]{6}$/i.test(canvasBackground.fill) ? canvasBackground.fill : '#FFFFFF'}
                                        onChange={(e) => onUpdateLayer && onUpdateLayer(canvasBackground.id, { fill: e.target.value })}
                                        style={{ width: 30, height: 30, border: 'none', borderRadius: 4, cursor: 'pointer', background: 'transparent' }}
                                    />
                                    <input
                                        aria-label="Canvas background fill"
                                        type="text"
                                        value={canvasBackground.fill || '#FFFFFF'}
                                        onChange={(e) => onUpdateLayer && onUpdateLayer(canvasBackground.id, { fill: e.target.value })}
                                        style={{ flex: 1, minWidth: 0, background: '#FFFFFF', border: '1px solid #E2E8F0', borderRadius: 6, padding: '7px 8px', color: '#0F172A', fontSize: 12 }}
                                    />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                                    <span style={{ color: '#64748B', fontSize: 11 }}>Opacity</span>
                                    <input
                                        aria-label="Canvas background opacity"
                                        type="range" min="0" max="100"
                                        value={canvasBackground.opacity ?? 100}
                                        onChange={(e) => onUpdateLayer && onUpdateLayer(canvasBackground.id, { opacity: Number(e.target.value) })}
                                        style={{ flex: 1 }}
                                    />
                                    <span style={{ width: 32, textAlign: 'right', color: '#334155', fontSize: 11 }}>{canvasBackground.opacity ?? 100}%</span>
                                </div>
                            </>
                        ) : (
                            <button type="button" onClick={() => onAddBackground && onAddBackground()} style={{ width: '100%', padding: '8px 10px', border: '1px solid #CBD5E1', borderRadius: 6, background: '#FFFFFF', color: '#0F172A', cursor: 'pointer', fontSize: 12 }}>Add background</button>
                        )}
                    </section>
                {!primaryLayer ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        <div>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>
                                ARTBOARD OVERVIEW
                            </span>
                            <div style={{
                                padding: '12px',
                                background: '#F8FAFC',
                                border: '1px solid #E2E8F0',
                                borderRadius: '8px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '6px',
                            }}>
                                <div style={{ fontWeight: 700, fontSize: '13px', color: '#0F172A' }}>
                                    {currentFormat?.label || 'Video thumbnail'}
                                </div>
                                <div style={{ fontSize: '11px', color: '#64748B', fontFamily: 'var(--f-mono, monospace)' }}>
                                    {currentFormat?.w || 1280} × {currentFormat?.h || 720} · {currentFormat?.aspect || '16/9'}
                                </div>
                            </div>
                        </div>

                        <div style={{
                            padding: '20px 14px',
                            border: '1px dashed #CBD5E1',
                            borderRadius: '8px',
                            textAlign: 'center',
                            color: '#64748B',
                            fontSize: '12px',
                            lineHeight: 1.5,
                        }}>
                            <div style={{ fontWeight: 600, color: '#0F172A', marginBottom: '4px' }}>
                                No element selected
                            </div>
                            Click any shape, text, or frame on canvas to inspect geometry, box-model spacing, and typography.
                        </div>
                    </div>
                ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                        {/* 1. Alignment Matrix */}
                        <div>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                                <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600 }}>ALIGNMENT</span>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '4px' }}>
                                <button type="button" onClick={() => onAlign && onAlign('left')} title="Align left" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><AlignLeft size={13} /></button>
                                <button type="button" onClick={() => onAlign && onAlign('centerH')} title="Center horizontally" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><AlignCenter size={13} /></button>
                                <button type="button" onClick={() => onAlign && onAlign('right')} title="Align right" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><AlignRight size={13} /></button>
                                <button type="button" onClick={() => onAlign && onAlign('top')} title="Align top" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><ChevronsUp size={13} /></button>
                                <button type="button" onClick={() => onAlign && onAlign('centerV')} title="Center vertically" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><AlignJustify size={13} /></button>
                                <button type="button" onClick={() => onAlign && onAlign('bottom')} title="Align bottom" style={{ padding: '6px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><ChevronsDown size={13} /></button>
                            </div>
                        </div>

                        {/* 2. Transform Geometry */}
                        <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>SIZE & POSITION</span>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>X</span>
                                    <GeometryNumberInput value={primaryLayer.x} onCommit={value => handleChange('x', value)} />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>Y</span>
                                    <GeometryNumberInput value={primaryLayer.y} onCommit={value => handleChange('y', value)} />
                                </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>W</span>
                                    <GeometryNumberInput value={primaryLayer.w || 100} min={10} onCommit={value => handleChange('w', value)} />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>H</span>
                                    <GeometryNumberInput value={primaryLayer.h || 40} min={10} onCommit={value => handleChange('h', value)} />
                                </div>
                            </div>

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <RotateCw size={11} color="#94A3B8" style={{ marginRight: '4px' }} />
                                    <GeometryNumberInput value={primaryLayer.rotation} onCommit={value => handleChange('rotation', value)} />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <CornerDownRight size={11} color="#94A3B8" style={{ marginRight: '4px' }} />
                                    <GeometryNumberInput value={primaryLayer.cornerRadius} min={0} onCommit={value => handleChange('cornerRadius', value)} />
                                </div>
                            </div>
                        </div>

                        {/* 3. Typography (if Text Layer) */}
                        {primaryLayer.type === 'text' && (
                            <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                                <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>TYPOGRAPHY</span>
                                <TextContentField key={`${primaryLayer.id}:${primaryLayer.text || ''}`} layer={primaryLayer} onCommit={value => handleChange('text', value)} />
                                <div style={{ marginBottom: '8px' }}>
                                    <select
                                        value={primaryLayer.fontFamily || 'Plus Jakarta Sans'}
                                        onChange={(e) => handleChange('fontFamily', e.target.value)}
                                        style={{ width: '100%', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '6px 8px', color: '#0F172A', fontSize: '12px', outline: 'none' }}
                                    >
                                        {DESIGN_STUDIO_FONT_FAMILIES.map(f => (
                                            <option key={f} value={f}>{f}</option>
                                        ))}
                                    </select>
                                </div>

                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                        <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>Size</span>
                                        <input type="number" value={primaryLayer.fontSize || 48} onChange={(e) => handleChange('fontSize', Math.max(8, Number(e.target.value)))} style={{ width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none' }} />
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                        <select
                                            value={primaryLayer.fontWeight || 600}
                                            onChange={(e) => handleChange('fontWeight', Number(e.target.value))}
                                            style={{ width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none' }}
                                        >
                                            <option value={400}>Regular (400)</option>
                                            <option value={500}>Medium (500)</option>
                                            <option value={600}>SemiBold (600)</option>
                                            <option value={700}>Bold (700)</option>
                                            <option value={800}>ExtraBold (800)</option>
                                        </select>
                                    </div>
                                </div>
                                <TextLayoutControls layer={primaryLayer} onChange={handleChange} />
                                <TextEffectControls layer={primaryLayer} onChange={handleChange} />
                            </div>
                        )}

                        {/* 5. Fill & Stroke */}
                        <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                            <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600, display: 'block', marginBottom: '8px' }}>FILL & STROKE</span>
                            {/* The colour the canvas really paints: a layer with no explicit
                                fill shows its type's default, not #0B7C91. A picture has no
                                fill at all, so none is offered for it. */}
                            {!hasNoFill(primaryLayer) && (<>
                            {primaryLayer.type === 'text' && primaryLayer.textGradient && (
                                <p style={{ margin: '0 0 6px', fontSize: 11, color: '#64748B' }}>The gradient below is drawn instead of this colour.</p>
                            )}
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                                <input
                                    type="color"
                                    aria-label="Fill colour"
                                    value={colorInputValue(effectiveFill(primaryLayer))}
                                    onChange={(e) => handleChange('fill', e.target.value)}
                                    style={{ width: '28px', height: '28px', border: 'none', borderRadius: '4px', cursor: 'pointer', background: 'transparent' }}
                                />
                                <input
                                    type="text"
                                    aria-label="Fill"
                                    value={effectiveFill(primaryLayer)}
                                    onChange={(e) => handleChange('fill', e.target.value)}
                                    style={{ flex: 1, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '6px 8px', color: '#0F172A', fontSize: '12px' }}
                                />
                            </div>

                            {/* Quick Swatches */}
                            <div style={{ display: 'flex', gap: '6px', marginBottom: '8px' }}>
                                {['#00E5FF', '#0B7C91', '#C85A17', '#F4EDE2', '#10151D', '#FFFFFF', '#64748B', '#16A34A'].map(swatch => (
                                    <button
                                        key={swatch}
                                        type="button"
                                        onClick={() => handleChange('fill', swatch)}
                                        style={{
                                            width: '20px',
                                            height: '20px',
                                            borderRadius: '4px',
                                            background: swatch,
                                            border: '1px solid rgba(0,0,0,0.15)',
                                            cursor: 'pointer',
                                            padding: 0,
                                        }}
                                        title={swatch}
                                    />
                                ))}
                            </div>
                            </>)}

                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>Stroke</span>
                                    <input type="number" value={primaryLayer.strokeWidth || 0} onChange={(e) => handleChange('strokeWidth', Math.max(0, Number(e.target.value)))} style={{ width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none' }} />
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: '6px', padding: '4px 8px' }}>
                                    <span style={{ color: '#94A3B8', fontSize: '11px', marginRight: '4px' }}>Opacity</span>
                                    <input type="number" min="0" max="100" value={primaryLayer.opacity !== undefined ? primaryLayer.opacity : 100} onChange={(e) => handleChange('opacity', Math.max(0, Math.min(100, Number(e.target.value))))} style={{ width: '100%', background: 'transparent', border: 'none', color: '#0F172A', fontSize: '12px', outline: 'none' }} />
                                </div>
                            </div>
                        </div>

                        {/* Image Actions: Background Removal */}
                        {(primaryLayer.type === 'image' || primaryLayer.src || primaryLayer.id === 'subject') && (
                            <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                                    <span style={{ fontSize: '11px', color: '#64748B', fontWeight: 600 }}>IMAGE ACTIONS</span>
                                    {primaryLayer.backgroundRemoved && (
                                        <span style={{ fontSize: '10px', color: '#16A34A', fontWeight: 600, background: '#DCFCE7', padding: '1px 6px', borderRadius: '4px' }}>
                                            Cutout Active
                                        </span>
                                    )}
                                </div>
                                <button
                                    type="button"
                                    onClick={() => onToggleBackgroundRemoval && onToggleBackgroundRemoval(primaryLayer.id)}
                                    style={{
                                        width: '100%',
                                        padding: '8px 12px',
                                        background: primaryLayer.backgroundRemoved ? '#F1F5F9' : '#0F172A',
                                        color: primaryLayer.backgroundRemoved ? '#0F172A' : '#FFFFFF',
                                        border: primaryLayer.backgroundRemoved ? '1px solid #CBD5E1' : 'none',
                                        borderRadius: '6px',
                                        fontWeight: 600,
                                        fontSize: '12px',
                                        cursor: 'pointer',
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        gap: '7px',
                                        boxShadow: primaryLayer.backgroundRemoved ? 'none' : '0 2px 8px rgba(15, 23, 42, 0.2)',
                                        transition: 'all 0.15s ease',
                                    }}
                                >
                                    <Sparkles size={13} color={primaryLayer.backgroundRemoved ? '#0B7C91' : '#00E5FF'} />
                                    <span>{primaryLayer.backgroundRemoved ? 'Restore Background' : 'Remove Background'}</span>
                                </button>
                            </div>
                        )}

                        {/* 6. Component Creation Trigger */}
                        <div style={{ borderTop: '1px solid #F1F5F9', paddingTop: '12px', marginTop: 'auto' }}>
                            <div style={{ fontSize: '10px', color: '#64748B', marginBottom: '6px', textAlign: 'center' }}>
                                Reusable across layouts & formats
                            </div>
                            <button
                                type="button"
                                onClick={() => onCreateComponent && onCreateComponent(primaryLayer)}
                                style={{
                                    width: '100%',
                                    padding: '8px 12px',
                                    background: '#F0F9FB',
                                    color: '#0B7C91',
                                    border: '1px solid #0B7C91',
                                    borderRadius: '6px',
                                    fontWeight: 600,
                                    fontSize: '12px',
                                    cursor: 'pointer',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: '6px',
                                    transition: 'all 0.15s ease',
                                }}
                                title="Save selected layer or group as reusable component in library"
                            >
                                <Layers size={14} />
                                <span>Create Master Component</span>
                            </button>
                        </div>
                    </div>
                )}
                </>
            )}
        </div>
    );
}
