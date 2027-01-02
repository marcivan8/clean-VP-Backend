/**
 * client/src/design-studio/components/ComponentLibraryBrowser.jsx
 *
 * Components tab of the Design Studio sidebar. Folders are compact rows; a
 * category written "Folder · Group" (for example "Illustrations · Travel &
 * lifestyle" or "Buttons · Outline") is shown as a group inside its folder.
 * Items are small preview tiles: click a tile to insert its editable layers.
 * Icons sit four to a row, square items three, wide items (buttons) two, very
 * wide items (banners, headers) take a full row.
 *
 * Strictly zero emojis.
 */

import React, { useMemo, useState } from 'react';
import { Search, ChevronRight, Plus, Trash2, X } from 'lucide-react';
import { wrapTextLayer } from '../textWrap.js';
import { previewSurface, buildLibrary } from '../componentLibrary.js';

// Two rows per group before "See all": 8 icons, 6 squares or wide items.
const previewLimit = (items) => {
    const c = items[0]?.component;
    const small = c && Math.max(c.w || 0, c.h || 0) <= 32;
    return small ? 8 : 6;
};

function TilePreview({ component, surface }) {
    const width = Math.max(1, component.w || 1);
    const height = Math.max(1, component.h || 1);
    return (
        <svg width="100%" height="100%" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true" style={{ display: 'block' }}>
            {(component.layers || []).filter(layer => layer.visible !== false).map(layer => {
                const x = Number(layer.x) || 0;
                const y = Number(layer.y) || 0;
                const w = Math.max(1, Number(layer.w) || 1);
                const h = Math.max(1, Number(layer.h) || 1);
                const opacity = (layer.opacity ?? 100) / 100;
                const fallbackInk = surface === 'dark' ? '#F7F9FC' : '#111827';
                if (layer.type === 'image' && layer.src) {
                    return <image key={layer.id} href={layer.src} x={x} y={y} width={w} height={h} opacity={opacity} preserveAspectRatio="xMidYMid slice" />;
                }
                if (layer.type === 'ellipse') {
                    return <ellipse key={layer.id} cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} opacity={opacity} fill={layer.fill || 'transparent'} stroke={layer.stroke || 'none'} strokeWidth={layer.strokeWidth || 0} />;
                }
                if (layer.type === 'text') {
                    const size = Number(layer.fontSize || 12);
                    const textX = x + (layer.textAlign === 'center' ? w / 2 : layer.textAlign === 'right' ? w : 0);
                    return (
                        <text key={layer.id} x={textX} y={y + size} opacity={opacity} fill={layer.fill || fallbackInk} fontFamily={layer.fontFamily || 'Geist'} fontSize={size} fontWeight={layer.fontWeight || 500} textAnchor={layer.textAlign === 'center' ? 'middle' : layer.textAlign === 'right' ? 'end' : 'start'}>
                            {wrapTextLayer(layer).map((line, index) => <tspan key={index} x={textX} dy={index ? size * (layer.lineHeight || 1.15) : 0}>{line}</tspan>)}
                        </text>
                    );
                }
                if (layer.type === 'line') {
                    return <line key={layer.id} x1={x} y1={y + h / 2} x2={x + w} y2={y + h / 2} opacity={opacity} stroke={layer.stroke || fallbackInk} strokeWidth={layer.strokeWidth || 1} />;
                }
                if (layer.type === 'polygon' && layer.sides === 3) {
                    return <path key={layer.id} d={`M ${x + w / 2} ${y} L ${x + w} ${y + h} L ${x} ${y + h} Z`} opacity={opacity} fill={layer.fill || fallbackInk} />;
                }
                if (layer.type === 'vector' && layer.pathD) {
                    return <path key={layer.id} d={layer.pathD} transform={`translate(${x} ${y})`} opacity={opacity} fill={layer.fill || 'none'} stroke={layer.stroke || fallbackInk} strokeWidth={layer.strokeWidth || 1} strokeLinecap={layer.strokeCap || 'round'} strokeLinejoin={layer.strokeJoin || 'round'} />;
                }
                return <rect key={layer.id} x={x} y={y} width={w} height={h} rx={layer.cornerRadius || 0} opacity={opacity} fill={layer.fill || (layer.type === 'image' ? '#CBD5E1' : 'transparent')} stroke={layer.stroke || 'none'} strokeWidth={layer.strokeWidth || 0} />;
            })}
        </svg>
    );
}

function Tile({ entry, onInsert, onDelete }) {
    const { component, custom } = entry;
    const [hover, setHover] = useState(false);
    const surface = previewSurface(component);
    const aspect = (component.w || 1) / Math.max(1, component.h || 1);
    const wide = aspect >= 1.6;
    const veryWide = aspect >= 4.5;
    // Small icons (Lucide, Tabler...) sit four to a row.
    const icon = !wide && Math.max(component.w || 0, component.h || 0) <= 32;
    const layerCount = (component.layers || []).length;
    const label = `${component.name} · ${component.w} × ${component.h} px · ${layerCount} editable layer${layerCount === 1 ? '' : 's'}`;
    return (
        <div
            style={{ position: 'relative', gridColumn: veryWide ? 'span 12' : wide ? 'span 6' : icon ? 'span 3' : 'span 4' }}
            onMouseEnter={() => setHover(true)}
            onMouseLeave={() => setHover(false)}
        >
            <button
                type="button"
                onClick={() => onInsert(component)}
                title={label}
                aria-label={`Insert ${component.name}`}
                style={{
                    width: '100%',
                    height: wide ? 40 : undefined,
                    aspectRatio: wide ? undefined : '1 / 1',
                    padding: wide ? '6px 8px' : icon ? 11 : 8,
                    display: 'block',
                    borderRadius: 8,
                    border: `1px solid ${hover ? '#94A3B8' : custom ? '#CBD5E1' : '#E8ECF1'}`,
                    background: surface === 'dark' ? '#1A1F27' : '#F6F7F9',
                    cursor: 'pointer',
                    transition: 'border-color 120ms ease, transform 120ms ease',
                    transform: hover ? 'translateY(-1px)' : 'none',
                }}
            >
                <TilePreview component={component} surface={surface} />
            </button>
            {hover && (
                <span style={{ position: 'absolute', top: 4, right: 4, width: 18, height: 18, borderRadius: 5, background: '#111827', color: '#FFFFFF', display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
                    <Plus size={11} />
                </span>
            )}
            {custom && onDelete && hover && (
                <button
                    type="button"
                    onClick={(event) => { event.stopPropagation(); onDelete(component.id); }}
                    title="Delete custom component"
                    aria-label={`Delete ${component.name}`}
                    style={{ position: 'absolute', top: 4, left: 4, width: 18, height: 18, borderRadius: 5, border: 0, padding: 0, background: '#FFFFFF', color: '#B91C1C', display: 'grid', placeItems: 'center', cursor: 'pointer', boxShadow: '0 0 0 1px #E2E8F0' }}
                >
                    <Trash2 size={10} />
                </button>
            )}
        </div>
    );
}

function Group({ folder, group, items, showHeader, query, expanded, onToggle, onInsert, onDelete }) {
    const limit = previewLimit(items);
    const limited = !query && !expanded && items.length > limit;
    const visible = limited ? items.slice(0, limit) : items;
    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {showHeader && (
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: '10.5px', fontWeight: 600, color: '#334155' }}>{group || 'Essentials'}</span>
                    {items.length > limit && !query && (
                        <button type="button" onClick={onToggle} aria-expanded={expanded} aria-label={`${expanded ? 'Show fewer' : 'See all'} ${group || folder}`} style={{ border: 0, background: 'none', padding: 0, fontSize: '10px', color: '#64748B', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2 }}>
                            {expanded ? 'Show fewer' : `See all ${items.length}`}
                        </button>
                    )}
                </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gap: 6 }}>
                {visible.map(entry => (
                    <Tile key={`${entry.custom ? 'custom' : 'starter'}-${entry.component.id}`} entry={entry} onInsert={onInsert} onDelete={onDelete} />
                ))}
            </div>
            {!showHeader && limited && (
                <button type="button" onClick={onToggle} style={{ alignSelf: 'flex-start', border: 0, background: 'none', padding: 0, fontSize: '10px', color: '#64748B', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2 }}>
                    See all {items.length}
                </button>
            )}
        </div>
    );
}

export default function ComponentLibraryBrowser({ starterComponents = [], customComponents = [], onInsertComponent, onDeleteCustomComponent }) {
    const [query, setQuery] = useState('');
    const [openFolders, setOpenFolders] = useState({});
    const [openGroups, setOpenGroups] = useState({});

    const entries = useMemo(() => [
        ...customComponents.map(component => ({ component, custom: true })),
        ...starterComponents.map(component => ({ component, custom: false })),
    ], [customComponents, starterComponents]);
    const library = useMemo(() => buildLibrary(entries, query), [entries, query]);
    const count = library.reduce((n, folder) => n + folder.total, 0);
    const searching = query.trim().length > 0;
    const insert = (component) => onInsertComponent?.(component);

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: '#F6F7F9', border: '1px solid #E8ECF1', borderRadius: 8, padding: '6px 8px' }}>
                <Search size={13} color="#94A3B8" />
                <input
                    id="component-library-search"
                    type="text"
                    aria-label="Search components, illustrations and icons"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search components…"
                    style={{ minWidth: 0, width: '100%', border: 'none', outline: 'none', background: 'transparent', fontSize: '11px', color: '#0F172A' }}
                />
                {searching && (
                    <button type="button" onClick={() => setQuery('')} aria-label="Clear search" style={{ border: 0, background: 'none', padding: 0, color: '#94A3B8', cursor: 'pointer', display: 'grid' }}>
                        <X size={12} />
                    </button>
                )}
            </div>
            <span style={{ fontSize: '10px', color: '#94A3B8' }}>
                {searching ? `${count} result${count === 1 ? '' : 's'}` : `${count} items · click to insert editable layers`}
            </span>

            {library.length === 0 && (
                <p style={{ margin: 0, padding: '14px 8px', textAlign: 'center', color: '#64748B', fontSize: '11px' }}>Nothing matches your search.</p>
            )}

            <div style={{ display: 'flex', flexDirection: 'column' }}>
                {library.map(({ folder, total, groups }) => {
                    const open = searching || !!openFolders[folder];
                    const showHeaders = groups.length > 1 || (groups[0] && groups[0].group !== '');
                    return (
                        <div key={folder} role="group" aria-label={folder} style={{ borderBottom: '1px solid #EEF1F4' }}>
                            <button
                                type="button"
                                aria-expanded={open}
                                onClick={() => setOpenFolders(current => ({ ...current, [folder]: !current[folder] }))}
                                style={{ width: '100%', minHeight: 34, padding: '0 2px', display: 'flex', alignItems: 'center', gap: 8, border: 0, background: 'transparent', color: '#0F172A', cursor: 'pointer', textAlign: 'left' }}
                            >
                                <ChevronRight size={13} color="#94A3B8" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 150ms ease', flex: 'none' }} />
                                <span style={{ flex: 1, fontSize: '11.5px', fontWeight: 600 }}>{folder}</span>
                                <span style={{ fontSize: '10px', color: '#94A3B8', fontVariantNumeric: 'tabular-nums' }}>{total}</span>
                            </button>
                            {open && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '2px 0 12px' }}>
                                    {groups.map(({ group, items }) => {
                                        const key = `${folder}::${group}`;
                                        return (
                                            <Group
                                                key={key}
                                                folder={folder}
                                                group={group}
                                                items={items}
                                                showHeader={showHeaders}
                                                query={searching}
                                                expanded={!!openGroups[key]}
                                                onToggle={() => setOpenGroups(current => ({ ...current, [key]: !current[key] }))}
                                                onInsert={insert}
                                                onDelete={onDeleteCustomComponent}
                                            />
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            <span style={{ fontSize: '9.5px', color: '#94A3B8', lineHeight: 1.4 }}>
                Icons from Lucide (ISC), Tabler, Bootstrap Icons, Eva Icons and Iconoir (MIT) are free to use.
            </span>
        </div>
    );
}
