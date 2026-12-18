const SCALAR_RANGES = {
    brightness: [0, 200],
    contrast: [0, 200],
    saturate: [0, 200],
    hueRotate: [-180, 180],
    temperature: [-100, 100],
    tint: [-100, 100],
    exposure: [-100, 100],
    highlights: [-100, 100],
    shadows: [-100, 100],
    vibrance: [-100, 100],
};

const WHEEL_NAMES = ['lift', 'gamma', 'gain', 'offset'];
const CURVE_NAMES = ['master', 'red', 'green', 'blue'];
const HSL_RANGES = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function finiteNumber(value, path) {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`${path} must be a finite number.`);
    return number;
}

function normalizeCurve(points, path) {
    if (!Array.isArray(points) || points.length < 2 || points.length > 16) {
        throw new Error(`${path} must contain between 2 and 16 points.`);
    }
    const sorted = points.map((point, index) => {
        if (!point || typeof point !== 'object') throw new Error(`${path}[${index}] must have x and y values.`);
        return { x: clamp(finiteNumber(point.x, `${path}[${index}].x`), 0, 1), y: clamp(finiteNumber(point.y, `${path}[${index}].y`), 0, 1) };
    }).sort((a, b) => a.x - b.x);
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].x - sorted[i - 1].x < 0.001) throw new Error(`${path} points must use distinct x positions.`);
    }
    if (sorted[0].x > 0) sorted.unshift({ x: 0, y: sorted[0].y });
    if (sorted[sorted.length - 1].x < 1) sorted.push({ x: 1, y: sorted[sorted.length - 1].y });
    return sorted;
}

/** Validate and clamp an AI-authored grade to the ranges used by preview/export. */
export function normalizeColorGradeAdjustments(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provide color adjustments as an object.');
    const adjustments = {};
    for (const [key, range] of Object.entries(SCALAR_RANGES)) {
        if (input[key] === undefined || input[key] === null) continue;
        adjustments[key] = clamp(finiteNumber(input[key], key), range[0], range[1]);
    }
    const saturation = input.saturate ?? input.saturation;
    if (saturation !== undefined && saturation !== null) {
        adjustments.saturate = clamp(finiteNumber(saturation, 'saturation'), 0, 200);
    }

    if (input.wheels !== undefined) {
        if (!input.wheels || typeof input.wheels !== 'object' || Array.isArray(input.wheels)) throw new Error('wheels must be an object.');
        adjustments.wheels = {};
        for (const name of WHEEL_NAMES) {
            const wheel = input.wheels[name];
            if (wheel === undefined) continue;
            if (!wheel || typeof wheel !== 'object' || Array.isArray(wheel)) throw new Error(`wheels.${name} must be an object.`);
            adjustments.wheels[name] = {};
            for (const axis of ['x', 'y', 'level']) {
                if (wheel[axis] !== undefined && wheel[axis] !== null) {
                    const max = axis === 'level' ? 100 : 46;
                    adjustments.wheels[name][axis] = clamp(finiteNumber(wheel[axis], `wheels.${name}.${axis}`), -max, max);
                }
            }
        }
        if (!Object.keys(adjustments.wheels).length) delete adjustments.wheels;
    }

    if (input.curves !== undefined) {
        if (!input.curves || typeof input.curves !== 'object' || Array.isArray(input.curves)) throw new Error('curves must be an object.');
        adjustments.curves = {};
        for (const name of CURVE_NAMES) {
            if (input.curves[name] !== undefined) adjustments.curves[name] = normalizeCurve(input.curves[name], `curves.${name}`);
        }
        if (!Object.keys(adjustments.curves).length) delete adjustments.curves;
    }

    if (input.selective !== undefined) {
        if (!input.selective || typeof input.selective !== 'object' || Array.isArray(input.selective)) throw new Error('selective must be an object.');
        adjustments.selective = {};
        for (const name of HSL_RANGES) {
            const range = input.selective[name];
            if (range === undefined) continue;
            if (!range || typeof range !== 'object' || Array.isArray(range)) throw new Error(`selective.${name} must be an object.`);
            const normalized = {};
            for (const [key, aliases, min, max] of [
                ['hue', ['hue', 'h'], -360, 360],
                ['sat', ['sat', 'saturation', 's'], -100, 100],
                ['lum', ['lum', 'luminance', 'l'], -100, 100],
            ]) {
                const sourceKey = aliases.find(alias => range[alias] !== undefined && range[alias] !== null);
                if (sourceKey) normalized[key] = clamp(finiteNumber(range[sourceKey], `selective.${name}.${sourceKey}`), min, max);
            }
            if (Object.keys(normalized).length) adjustments.selective[name] = normalized;
        }
        if (!Object.keys(adjustments.selective).length) delete adjustments.selective;
    }

    if (!Object.keys(adjustments).length) throw new Error('No supported color adjustments were provided.');
    return adjustments;
}

/** Merge partial AI edits without erasing unmentioned wheels, curves, or HSL ranges. */
export function mergeColorGrade(existing = {}, incoming = {}) {
    const merged = { ...(existing || {}), ...(incoming || {}) };
    for (const group of ['wheels', 'curves', 'selective']) {
        if (!incoming?.[group]) continue;
        const nested = { ...(existing?.[group] || {}), ...incoming[group] };
        for (const key of Object.keys(incoming[group])) {
            const before = existing?.[group]?.[key];
            const next = incoming[group][key];
            if (before && next && !Array.isArray(before) && !Array.isArray(next)) nested[key] = { ...before, ...next };
        }
        merged[group] = nested;
    }
    return merged;
}

export const COLOR_GRADE_TOOL_RANGES = {
    brightness: '0–200; neutral 100', contrast: '0–200; neutral 100',
    saturation: '0–200; neutral 100', hueRotate: '-180–180 degrees',
    temperature: '-100–100; cool to warm', tint: '-100–100; green to magenta',
    exposure: '-100–100', highlights: '-100–100', shadows: '-100–100', vibrance: '-100–100',
};
