/**
 * SlideStrip — R190 carousel slides under the Design Studio canvas.
 *
 * Shows every slide as a thumbnail, with add / duplicate / move / delete for
 * the selected one, "Make a carousel" (one AI request builds the whole set),
 * and export of all slides (numbered PNGs in a ZIP, or one PDF for LinkedIn).
 * A design with a single slide shows a compact bar, so nothing changes for
 * people who only make single graphics.
 */
import React, { useState } from 'react';
import { Plus, Copy, Trash2, ChevronLeft, ChevronRight, Sparkles, Download, Loader2, X } from 'lucide-react';
import { CAROUSEL_SLIDE_RANGE } from '../carousel.js';

const ink = '#0F172A', muted = '#64748B', line = '#E2E8F0', accent = '#0B7C91';

const iconBtn = (disabled) => ({
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28,
    borderRadius: 7, border: `1px solid ${line}`, background: '#FFFFFF', color: disabled ? '#CBD5E1' : ink,
    cursor: disabled ? 'not-allowed' : 'pointer', flexShrink: 0,
});
const textBtn = (primary, disabled) => ({
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 28, padding: '0 10px', borderRadius: 7,
    border: primary ? 'none' : `1px solid ${line}`, background: primary ? accent : '#FFFFFF',
    color: primary ? '#FFFFFF' : ink, fontSize: 12, fontWeight: 600, cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.6 : 1, whiteSpace: 'nowrap', flexShrink: 0,
});

export default function SlideStrip({
    pages, activeId, onSelect, onAdd, onDuplicate, onRemove, onMove,
    renderThumb, onGenerate, generating = false, onExport, exporting = null, maxPages = 20,
    // Width kept clear on the right for a floating control drawn over the
    // strip (the collapsed ROKA button), so it never hides the strip's buttons.
    reserveRight = 0,
}) {
    const [formOpen, setFormOpen] = useState(false);
    const [topic, setTopic] = useState('');
    const [count, setCount] = useState(6);
    const index = Math.max(0, pages.findIndex(p => p.id === activeId));
    const many = pages.length > 1;
    const full = pages.length >= maxPages;

    const submit = async (e) => {
        e.preventDefault();
        if (!topic.trim() || generating) return;
        const ok = await onGenerate?.({ topic: topic.trim(), slideCount: count });
        if (ok) setFormOpen(false);
    };

    return (
        <div data-slide-strip="true" style={{ background: '#F8FAFC', borderTop: `1px solid ${line}`, flexShrink: 0, zIndex: 20 }}>
            {formOpen && (
                <form onSubmit={submit} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', padding: `10px ${14 + reserveRight}px 10px 14px`, borderBottom: `1px solid ${line}`, background: '#FFFFFF' }}>
                    <label style={{ flex: '1 1 260px', display: 'grid', gap: 4, minWidth: 0 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: ink }}>What is the carousel about?</span>
                        <textarea
                            value={topic}
                            onChange={(e) => setTopic(e.target.value)}
                            rows={2}
                            maxLength={1800}
                            placeholder="e.g. 5 mistakes people make when choosing a hair colour, for my salon in Lyon"
                            style={{ resize: 'vertical', minHeight: 44, padding: '7px 9px', borderRadius: 8, border: `1px solid ${line}`, fontSize: 13, fontFamily: 'inherit', color: ink, background: '#FFFFFF' }}
                        />
                    </label>
                    <label style={{ display: 'grid', gap: 4 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: ink }}>Slides</span>
                        <select value={count} onChange={(e) => setCount(Number(e.target.value))} style={{ height: 32, padding: '0 8px', borderRadius: 8, border: `1px solid ${line}`, fontSize: 13, color: ink, background: '#FFFFFF' }}>
                            {Array.from({ length: CAROUSEL_SLIDE_RANGE.max - CAROUSEL_SLIDE_RANGE.min + 1 }, (_, i) => i + CAROUSEL_SLIDE_RANGE.min).map(n => <option key={n} value={n}>{n}</option>)}
                        </select>
                    </label>
                    <button type="submit" disabled={!topic.trim() || generating} style={{ ...textBtn(true, !topic.trim() || generating), height: 32 }}>
                        {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                        {generating ? 'Designing slides…' : 'Generate carousel'}
                    </button>
                    <button type="button" onClick={() => setFormOpen(false)} aria-label="Close" style={{ ...iconBtn(false), height: 32, width: 32 }}><X size={14} /></button>
                    <p style={{ flexBasis: '100%', margin: 0, fontSize: 11, color: muted }}>
                        Uses one AI operation for the whole set. {many ? 'Your current slides are kept; the new ones are added after them.' : 'Replaces the empty slide.'}
                    </p>
                </form>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: `8px ${14 + reserveRight}px 8px 14px`, minWidth: 0 }}>
                <div role="tablist" aria-label="Slides" style={{ display: 'flex', gap: 8, overflowX: 'auto', minWidth: 0, flex: '1 1 auto', paddingBottom: 2 }}>
                    {pages.map((page, i) => {
                        const active = page.id === activeId;
                        return (
                            <button
                                key={page.id}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                aria-label={`Slide ${i + 1} of ${pages.length}${page.name ? `: ${page.name}` : ''}`}
                                onClick={() => onSelect(page.id)}
                                style={{ position: 'relative', width: many ? 54 : 44, flexShrink: 0, padding: 2, borderRadius: 7, cursor: 'pointer',
                                    border: active ? `2px solid ${accent}` : `1px solid ${line}`, background: '#FFFFFF' }}
                            >
                                {renderThumb(page)}
                                <span style={{ position: 'absolute', left: 4, bottom: 3, fontSize: 9, fontWeight: 700, color: '#FFFFFF', background: 'rgba(15,23,42,0.72)', borderRadius: 4, padding: '0 4px', lineHeight: '14px' }}>{i + 1}</span>
                            </button>
                        );
                    })}
                    <button type="button" onClick={onAdd} disabled={full} aria-label="Add a slide" title="Add a slide" style={{ ...iconBtn(full), width: 44, height: 'auto', minHeight: 44, alignSelf: 'stretch', borderStyle: 'dashed' }}>
                        <Plus size={14} />
                    </button>
                </div>

                {many && (
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }} aria-label={`Slide ${index + 1} actions`}>
                        <button type="button" onClick={() => onMove(-1)} disabled={index === 0} aria-label="Move slide left" title="Move left" style={iconBtn(index === 0)}><ChevronLeft size={14} /></button>
                        <button type="button" onClick={() => onMove(1)} disabled={index === pages.length - 1} aria-label="Move slide right" title="Move right" style={iconBtn(index === pages.length - 1)}><ChevronRight size={14} /></button>
                        <button type="button" onClick={onDuplicate} disabled={full} aria-label="Duplicate slide" title="Duplicate" style={iconBtn(full)}><Copy size={14} /></button>
                        <button type="button" onClick={onRemove} aria-label="Delete slide" title="Delete slide" style={iconBtn(false)}><Trash2 size={14} /></button>
                    </div>
                )}

                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button type="button" onClick={() => setFormOpen(o => !o)} aria-expanded={formOpen} style={textBtn(!many, false)}>
                        <Sparkles size={14} /> Make a carousel
                    </button>
                    {many && (
                        <>
                            <button type="button" onClick={() => onExport('zip')} disabled={!!exporting} style={textBtn(false, !!exporting)} title="All slides as numbered PNG images in a ZIP">
                                {exporting === 'zip' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} PNGs
                            </button>
                            <button type="button" onClick={() => onExport('pdf')} disabled={!!exporting} style={textBtn(false, !!exporting)} title="One PDF, one slide per page (LinkedIn document post)">
                                {exporting === 'pdf' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} PDF
                            </button>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
