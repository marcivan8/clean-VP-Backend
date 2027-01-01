/**
 * SlideStrip — R190 carousel slides under the Design Studio canvas.
 *
 * Shows every slide as a thumbnail, with add / duplicate / move / delete for
 * the selected one, and export of all slides (numbered PNGs in a ZIP, or one PDF for LinkedIn).
 * A design with a single slide shows a compact bar, so nothing changes for
 * people who only make single graphics.
 *
 * Carousels are made by asking ROKA in the chat (it can use the user's
 * pictures). The strip's own "Make a carousel" form was removed: it could
 * only build text-only slides.
 */
import React from 'react';
import { Plus, Copy, Trash2, ChevronLeft, ChevronRight, Download, Loader2 } from 'lucide-react';

const ink = '#0F172A', line = '#E2E8F0', accent = '#0B7C91';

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
    renderThumb, onExport, exporting = null, maxPages = 20, selectedIds = [],
}) {
    // Shift-click selects a range, Cmd/Ctrl-click adds one slide; Delete or the
    // bin removes the selection (Undo is offered in the page's toast).
    const selection = selectedIds.length ? selectedIds : [activeId];
    const deleteCount = selection.length;
    const index = Math.max(0, pages.findIndex(p => p.id === activeId));
    const many = pages.length > 1;
    const full = pages.length >= maxPages;

    return (
        <div data-slide-strip="true" style={{ background: '#F8FAFC', borderTop: `1px solid ${line}`, flexShrink: 0, zIndex: 20 }}>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', minWidth: 0 }}>
                <div role="tablist" aria-label="Slides" aria-multiselectable="true"
                    onKeyDown={(e) => { if ((e.key === 'Delete' || e.key === 'Backspace') && many) { e.preventDefault(); e.stopPropagation(); onRemove(); } }}
                    style={{ display: 'flex', gap: 8, overflowX: 'auto', minWidth: 0, flex: '1 1 auto', paddingBottom: 2 }}>
                    {pages.map((page, i) => {
                        const active = page.id === activeId;
                        const picked = selectedIds.length > 0 && selectedIds.includes(page.id);
                        return (
                            <button
                                key={page.id}
                                type="button"
                                role="tab"
                                aria-selected={active || picked}
                                aria-label={`Slide ${i + 1} of ${pages.length}${page.name ? `: ${page.name}` : ''}${picked ? ' (selected)' : ''}`}
                                title="Click to open. Shift or Cmd/Ctrl-click to select several."
                                onClick={(e) => onSelect(page.id, e)}
                                style={{ position: 'relative', width: many ? 54 : 44, flexShrink: 0, padding: 2, borderRadius: 7, cursor: 'pointer',
                                    border: active ? `2px solid ${accent}` : picked ? `2px dashed ${accent}` : `1px solid ${line}`,
                                    background: picked ? '#E0F7FA' : '#FFFFFF' }}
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
                        <button type="button" onClick={onRemove} aria-label={deleteCount > 1 ? `Delete ${deleteCount} slides` : 'Delete slide'} title={deleteCount > 1 ? `Delete ${deleteCount} slides (Undo in the message)` : 'Delete slide (Undo in the message)'} style={{ ...iconBtn(false), width: deleteCount > 1 ? 'auto' : 28, padding: deleteCount > 1 ? '0 6px' : 0 }}><Trash2 size={14} />{deleteCount > 1 && <span style={{ fontSize: 10, marginLeft: 2 }}>{deleteCount}</span>}</button>
                    </div>
                )}

                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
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
