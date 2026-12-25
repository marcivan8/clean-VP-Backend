#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createColorGradeShader } from '../client/src/revideo/colorGradeShader.js';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const require = createRequire(import.meta.url);
const { normalizeColorGradeScale } = require('../shared/colorGradeScale.cjs');
const { buildColorGradeCube, compileTimelineVisualEffects } = require('../jobs/exportProcessor.js');

const grade = { brightness: 100, contrast: 104, saturate: 102, shadows: 4, highlights: -4 };
const expected = {
    brightness: 1,
    contrast: 1.04,
    saturation: 1.02,
    temperature: 0,
    tint: 0,
    exposure: 0,
    highlights: -0.04,
    shadows: 0.04,
    vibrance: 0,
};

assert.deepEqual(normalizeColorGradeScale(grade), expected, 'authored percentages convert to renderer units once');
assert.equal(normalizeColorGradeScale({ contrast: null }).contrast, 1, 'null controls retain their neutral default');
const shaderUniforms = createColorGradeShader(grade).uniforms;
assert.equal(shaderUniforms.grade_contrast, expected.contrast, 'preview contrast uses shared scale');
assert.equal(shaderUniforms.grade_saturation, expected.saturation, 'preview saturation uses shared scale');
assert.equal(shaderUniforms.grade_highlights, expected.highlights, 'preview highlights use shared scale');
assert.equal(shaderUniforms.grade_shadows, expected.shadows, 'preview shadows use shared scale');

const filterChain = compileTimelineVisualEffects([{ kind: 'color_grade', params: grade }], {
    width: 320, height: 180, duration: 1,
}).join(',');
assert.match(filterChain, /eq=contrast=1\.04:saturation=1\.02:eval=frame/,
    'export timeline effect uses shared percent conversion');

const cube = buildColorGradeCube(grade, 3);
assert.match(cube, /LUT_3D_SIZE 3/, 'export LUT is generated for the same authored grade');
assert.equal(cube.trim().split('\n').length, 3 ** 3 + 4, 'export LUT has complete RGB entries');

const playback = read('client/src/engine/PlaybackEngine.js');
const exporter = read('jobs/exportProcessor.js');
assert.match(playback, /normalizeColorGradeScale\(params\)/, 'legacy preview renderer uses shared scale');
assert.match(exporter, /normalizeColorGradeScale\(grading\)/, 'export LUT uses shared scale');
assert.match(exporter, /normalizeColorGradeScale\(\{/,
    'timeline color_grade effects use shared scale for static values');

console.log('Color grade scale checks passed: shared percent semantics match preview and export.');
