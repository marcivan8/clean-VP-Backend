/**
 * client/src/design-studio/componentLibrary.js
 *
 * Pure helpers for the Components tab: folder and group parsing
 * ("Folder · Group"), search filtering, and the tile background choice.
 */

// Relative luminance (0 dark .. 1 light) of a #RGB / #RRGGBB colour, or null.
function luminance(colour) {
    if (typeof colour !== 'string') return null;
    let hex = colour.trim().replace('#', '');
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
    const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const isPaint = (value) => typeof value === 'string' && value !== 'transparent' && value !== 'none';

/**
 * Pick a tile background that keeps the component readable: the largest solid
 * surface (rect, frame, ellipse) decides; without one, line and text colours
 * decide. Exported for tests.
 */
export function previewSurface(component) {
    const layers = (component?.layers || []).filter(layer => layer && layer.visible !== false);
    let surface = null;
    let surfaceArea = 0;
    for (const layer of layers) {
        if (!['rect', 'frame', 'ellipse'].includes(layer.type) || !isPaint(layer.fill)) continue;
        if ((layer.opacity ?? 100) < 60) continue;
        const area = (Number(layer.w) || 0) * (Number(layer.h) || 0);
        if (area > surfaceArea) { surfaceArea = area; surface = layer.fill; }
    }
    const componentArea = Math.max(1, (Number(component?.w) || 1) * (Number(component?.h) || 1));
    if (surface && surfaceArea / componentArea > 0.25) {
        const lum = luminance(surface);
        if (lum !== null) return lum > 0.6 ? 'dark' : 'light';
    }
    const inks = [];
    for (const layer of layers) {
        if (layer.type === 'text' && isPaint(layer.fill)) { inks.push(layer.fill); continue; }
        if (isPaint(layer.stroke) && (Number(layer.strokeWidth) || (layer.type === 'vector' ? 2 : 0)) > 0) inks.push(layer.stroke);
        // Filled icons (Tabler, Bootstrap, Eva) draw with fills only.
        else if (layer.type === 'vector' && isPaint(layer.fill)) inks.push(layer.fill);
    }
    const lums = inks.map(luminance).filter(v => v !== null);
    if (!lums.length) return 'dark';
    const average = lums.reduce((a, b) => a + b, 0) / lums.length;
    return average > 0.6 ? 'dark' : 'light';
}

/** Split "Folder · Group" into its folder and group. Exported for tests. */
export function splitCategory(category) {
    const raw = (category || 'Other').trim();
    const at = raw.indexOf(' · ');
    if (at === -1) return { folder: raw, group: '' };
    return { folder: raw.slice(0, at).trim(), group: raw.slice(at + 3).trim() };
}

/** Group components into sorted folders and groups, filtered by a query. Exported for tests. */
export function buildLibrary(components, query = '') {
    const q = query.trim().toLowerCase();
    const folders = new Map();
    for (const entry of components) {
        const component = entry.component;
        const searchable = [component.name, component.category, component.description, ...(component.tags || [])]
            .filter(Boolean).join(' ').toLowerCase();
        if (q && !searchable.includes(q)) continue;
        const { folder, group } = splitCategory(component.category);
        if (!folders.has(folder)) folders.set(folder, new Map());
        const groups = folders.get(folder);
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(entry);
    }
    return [...folders.entries()]
        .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
        .map(([folder, groups]) => {
            // Items without a group come first, under "Essentials" when the folder also has groups.
            const ordered = [...groups.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0));
            const total = ordered.reduce((n, [, items]) => n + items.length, 0);
            return { folder, total, groups: ordered.map(([group, items]) => ({ group, items })) };
        });
}
