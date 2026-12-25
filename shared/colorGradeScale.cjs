'use strict';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function finite(value, fallback) {
    if (value == null || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Convert the editor's authored color-grade controls to renderer units.
 * Brightness/contrast/saturation are percentages (100 is neutral); signed
 * controls are percentages centered on zero. Keep authored timeline values in
 * their documented form and call this only at a render boundary.
 */
function normalizeColorGradeScale(grading = {}) {
    const percent = (value, fallback = 100) => clamp(finite(value, fallback), 0, 200) / 100;
    const signed = value => clamp(finite(value, 0), -100, 100) / 100;
    return {
        brightness: percent(grading.brightness),
        contrast: percent(grading.contrast),
        saturation: percent(grading.saturate ?? grading.saturation),
        temperature: signed(grading.temperature),
        tint: signed(grading.tint),
        exposure: signed(grading.exposure),
        highlights: signed(grading.highlights),
        shadows: signed(grading.shadows),
        vibrance: signed(grading.vibrance),
    };
}

module.exports = { normalizeColorGradeScale };
