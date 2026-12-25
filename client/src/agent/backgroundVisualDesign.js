const escapeXml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const clamp = (value, min, max, fallback) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Number(value))) : fallback;
const safeColor = value => /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\)|hsla?\([\d.,%\sdeg]+\)|transparent|black|white|red|green|blue|orange|purple|yellow|pink|teal|navy|gray|grey)$/i.test(String(value || '').trim());

function svgPaint(value, id, defs) {
    const paint = String(value || '#ffffff').trim();
    const gradient = paint.match(/^(linear|radial)-gradient\((.*)\)$/i);
    if (!gradient) return safeColor(paint) ? paint : '#ffffff';
    const [, kind, raw] = gradient;
    const chunks = raw.split(/,\s*(?=(?:#[\da-f]{3,8}|rgba?\(|hsla?\(|[a-z]+(?:\s|$)))/i).map(part => part.trim());
    const direction = kind.toLowerCase() === 'linear' ? chunks.shift() : '';
    const stops = chunks.map((chunk, index) => {
        const match = chunk.match(/^(.+?)\s+([\d.]+)%$/);
        const color = match ? match[1].trim() : chunk;
        if (!safeColor(color)) return null;
        const offset = match ? clamp(match[2], 0, 100, index / Math.max(1, chunks.length - 1) * 100) : index / Math.max(1, chunks.length - 1) * 100;
        return `<stop offset="${offset}%" stop-color="${escapeXml(color)}"/>`;
    }).filter(Boolean);
    if (stops.length < 2) return '#ffffff';
    if (kind.toLowerCase() === 'radial') {
        defs.push(`<radialGradient id="${id}">${stops.join('')}</radialGradient>`);
    } else {
        const degrees = Number(direction.match(/([-\d.]+)deg/i)?.[1]);
        // Convert CSS's clockwise angle (0° points up) into SVG endpoints.
        const angle = Number.isFinite(degrees) ? (degrees - 90) * Math.PI / 180 : 0;
        const dx = Math.cos(angle), dy = Math.sin(angle);
        defs.push(`<linearGradient id="${id}" x1="${50 - dx * 50}%" y1="${50 - dy * 50}%" x2="${50 + dx * 50}%" y2="${50 + dy * 50}%">${stops.join('')}</linearGradient>`);
    }
    return `url(#${id})`;
}

/** Design Studio is Pro, or the running free trial. Unknown access is left to the server. */
export const designPlanBlocked = access => Boolean(access?.plan) && access.plan !== 'pro' && !access.trialActive;

/** The upgrade prompt for that refusal (same shape the server's 402 produces). */
export const designUpgradePrompt = french => ({
    reason: 'paid_feature',
    feature: 'designStudio',
    code: 'DESIGN_STUDIO_PRO',
    upgradeRequired: 'pro',
    message: french
        ? 'Design Studio est disponible avec l’offre Pro.'
        : 'Design Studio is available on the Pro plan.',
});

/**
 * Quiet heads-up for trial accounts: one design makes several gated AI calls
 * (frame choice when a video is used, design, review, and up to two repair/review passes).
 */
export const designTrialNotice = ({ french, useVideo, limit }) => {
    const calls = useVideo ? 6 : 5;
    return french
        ? `Ce design peut utiliser jusqu’à ${calls} des ${limit} opérations IA de votre essai.`
        : `This design can use up to ${calls} of your trial’s ${limit} AI operations.`;
};

/** Fail closed when the model returned only a background or unusable geometry. */
export function inspectBackgroundVisual(layers, format) {
    const issues = [];
    const w = Math.max(1, Number(format?.w) || 1280), h = Math.max(1, Number(format?.h) || 720);
    const visible = (Array.isArray(layers) ? layers : []).filter(layer => layer?.visible !== false);
    const foreground = visible.filter(layer => layer.type !== 'bg');
    if (!foreground.length) issues.push('No foreground design elements were created.');
    for (const layer of foreground) {
        if (layer.type === 'text' && !String(layer.text || layer.content || '').trim()) issues.push(`“${layer.name || 'Text'}” has no text.`);
        if (layer.type === 'image' && !layer.src) issues.push(`“${layer.name || 'Image'}” has no usable image source.`);
        if (['image', 'rect', 'ellipse', 'star', 'line', 'badge', 'vector', 'text'].includes(layer.type)) {
            const x = Number(layer.x), y = Number(layer.y), width = Number(layer.w), height = Number(layer.h);
            if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
                issues.push(`“${layer.name || layer.type}” has invalid size or placement.`);
            } else if (x + width <= 0 || y + height <= 0 || x >= w || y >= h) {
                issues.push(`“${layer.name || layer.type}” is outside the canvas.`);
            }
        }
    }
    if (visible.length > 80) issues.push('The design exceeds the 80-layer editor limit.');
    return { valid: issues.length === 0, issues, foregroundCount: foreground.length };
}

/** Render the chat thumbnail using the same editable layer properties as the saved project. */
export function renderBackgroundVisualSvg(layers, frameDataUrl, format) {
    const width = Math.max(1, Number(format?.w) || 1280), height = Math.max(1, Number(format?.h) || 720);
    const defs = [];
    let gradientIndex = 0;
    const body = (Array.isArray(layers) ? layers : []).map(layer => {
        if (!layer || layer.visible === false) return '';
        const x = clamp(layer.x, -width * 4, width * 4, 0), y = clamp(layer.y, -height * 4, height * 4, 0);
        const w = clamp(layer.w, 0, width * 8, 0), h = clamp(layer.h, 0, height * 8, 0);
        const opacity = clamp(layer.opacity ?? 100, 0, 100, 100) / 100;
        const fill = svgPaint(layer.fill, `bgv-gradient-${gradientIndex++}`, defs);
        const stroke = safeColor(layer.stroke) ? layer.stroke : 'none';
        const strokeWidth = clamp(layer.strokeWidth, 0, 200, 0);
        const rotation = clamp(layer.rotation, -3600, 3600, 0);
        const transform = `translate(${x} ${y}) rotate(${rotation} ${w / 2} ${h / 2})`;
        let content = '';
        if (layer.type === 'bg') content = `<rect width="${width}" height="${height}" fill="${fill}" opacity="${opacity}"/>`;
        else if (layer.type === 'image') {
            const src = layer.origin === 'design-studio-source-frame' ? frameDataUrl
                : /^data:image\/(?:png|jpeg|webp);base64,[a-z\d+/=]+$/i.test(layer.src || '') ? layer.src : '';
            const imageAlign = ['xMinYMin', 'xMidYMin', 'xMaxYMin', 'xMinYMid', 'xMidYMid', 'xMaxYMid', 'xMinYMax', 'xMidYMax', 'xMaxYMax'].includes(layer.imageAlign) ? layer.imageAlign : 'xMidYMid';
            if (src) content = `<image href="${escapeXml(src)}" width="${w}" height="${h}" preserveAspectRatio="${layer.imageFit === 'contain' ? 'xMidYMid meet' : `${imageAlign} slice`}"/>`;
        } else if (layer.type === 'text') {
            const fontSize = clamp(layer.fontSize, 8, 500, 48);
            const align = ['center', 'right'].includes(layer.textAlign) ? layer.textAlign : 'left';
            const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
            const tx = align === 'center' ? w / 2 : align === 'right' ? w : 0;
            const color = safeColor(layer.fill) ? layer.fill : '#ffffff';
            const lines = String(layer.text || layer.content || '').split('\n').slice(0, 12);
            const weight = clamp(layer.fontWeight, 100, 1000, 700);
            const letterSpacing = clamp(layer.letterSpacing, -20, 100, 0);
            const strokeColor = safeColor(layer.stroke) ? layer.stroke : 'none';
            content = `<text x="${tx}" y="${fontSize}" text-anchor="${anchor}" font-family="${escapeXml(layer.fontFamily || 'Plus Jakarta Sans, Arial, sans-serif')}" font-size="${fontSize}" font-weight="${weight}" letter-spacing="${letterSpacing}" text-decoration="${escapeXml(layer.textDecoration || 'none')}" text-transform="${escapeXml(layer.textTransform || 'none')}" fill="${escapeXml(color)}" stroke="${escapeXml(strokeColor)}" stroke-width="${strokeWidth}">${lines.map((line, i) => `<tspan x="${tx}" dy="${i ? fontSize * clamp(layer.lineHeight, 0.5, 3, 1.15) : 0}">${escapeXml(line)}</tspan>`).join('')}</text>`;
        } else if (layer.type === 'ellipse') content = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"/>`;
        else if (layer.type === 'line') content = `<line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="${escapeXml(safeColor(layer.stroke) ? layer.stroke : '#edeae3')}" stroke-width="${clamp(layer.strokeWidth, 1, 200, 2)}" stroke-linecap="${['round', 'butt', 'square'].includes(layer.strokeCap) ? layer.strokeCap : 'round'}"/>`;
        else if (layer.type === 'vector' && /^[MmLlHhVvCcSsQqTtZz0-9.,\s+-]+$/.test(layer.pathD || '')) content = `<path d="${layer.pathD}" fill="${fill}" fill-rule="${layer.fillRule === 'evenodd' ? 'evenodd' : 'nonzero'}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="${['round', 'butt', 'square'].includes(layer.strokeCap) ? layer.strokeCap : 'round'}" stroke-linejoin="${['round', 'bevel', 'miter'].includes(layer.strokeJoin) ? layer.strokeJoin : 'round'}"/>`;
        else if (layer.type === 'star') {
            const points = Math.round(clamp(layer.points, 3, 20, 5)), outer = Math.min(w, h) / 2;
            const inner = outer * clamp(layer.innerRatio, 0.1, 0.9, 0.45);
            const vertices = Array.from({ length: points * 2 }, (_, index) => { const radius = index % 2 ? inner : outer; const angle = -Math.PI / 2 + index * Math.PI / points; return `${w / 2 + Math.cos(angle) * radius},${h / 2 + Math.sin(angle) * radius}`; }).join(' ');
            content = `<polygon points="${vertices}" fill="${fill}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"/>`;
        } else if (['rect', 'badge', 'frame'].includes(layer.type)) {
            const rect = `<rect width="${w}" height="${h}" rx="${clamp(layer.cornerRadius, 0, Math.min(w, h) / 2, layer.type === 'badge' ? 6 : 0)}" fill="${fill}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${layer.strokeStyle === 'dashed' ? ' stroke-dasharray="8,4"' : layer.strokeStyle === 'dotted' ? ' stroke-dasharray="3,3"' : ''}/>`;
            content = layer.type === 'badge' ? `<g>${rect}<text x="${w / 2}" y="${h / 2 + 4}" fill="#ffffff" font-size="12" font-family="JetBrains Mono, monospace" font-weight="700" text-anchor="middle">${escapeXml(layer.text || '0:30')}</text></g>` : rect;
        }
        if (!content) return '';
        const blend = ['multiply', 'screen', 'overlay', 'darken', 'lighten'].includes(layer.blendMode) ? ` style="mix-blend-mode:${layer.blendMode}"` : '';
        return layer.type === 'bg' ? content : `<g transform="${transform}" opacity="${opacity}"${blend}>${content}</g>`;
    }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs.join('')}</defs>${body}</svg>`;
}
