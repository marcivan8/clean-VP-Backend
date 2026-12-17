// AI-drawn artwork from the scene plan must land where it was authored: each
// layer keeps its box on the 0..1000 canvas, and a 3D scene fills the frame.
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'assert/strict';
import { createRequire } from 'module';
import os from 'os';
import fs from 'fs';
import path from 'path';

const require = createRequire(import.meta.url);
const SD = await import('../client/src/motion/SceneDirector.js');
const SS = await import('../client/src/motion/SceneSchema.js');
const SV = await import('../client/src/motion/SceneValidator.js');
const { renderVectorFrames } = require('../server/compositor/TemplateRenderer.js');
const Canvas = require('@napi-rs/canvas');

// A square in the bottom right quarter of the layer box (box centre 500,500).
const plan = { tone: 'premium', beats: [
    { kind: 'point', text: 'Water cycle', generatedArtwork: [
        { kind: 'path', x: 120, y: 160, w: 760, h: 680, pathData: 'M 500 500 L 880 500 L 880 840 L 500 840 Z', fill: '#FF0000' },
        { kind: 'circle', x: 400, y: 200, w: 200, h: 200, fill: '#FFFFFF' },
    ] },
    { kind: 'point', text: 'Orbit', generated3D: {
        camera: { z: 8 }, cameraMove: { kind: 'orbit-left', intensity: 0.12 }, lights: [], ambient: 0.3,
        objects: [{ type: 'sphere', color: '#7C3AED', position: { x: 0, y: 0, z: 0 } }],
    } },
] };
const safeZone = SV.safeZoneForAspect('9:16');
const composed = SD.composeSceneFromBrief('x', { aspectRatio: '9:16', safeZone, plan, duration: 20 });
const fixed = SV.autoFixScene(composed.scene, { safeZone, assets: [] });
const clips = SS.flattenScene(fixed.scene).placements.map(p => p.clip);

const [shape, circle] = clips.filter(c => c.vector?.generated);
const scene3d = clips.find(c => c.template?.params?.generated);
assert.ok(shape && circle && scene3d, 'all generated layers reach the timeline');

// An overlay is drawn at 25% of the frame width times its scale.
assert.deepEqual([shape.x, shape.y, shape.scale], [50, 50, 3.04]);
assert.deepEqual([circle.x, circle.y, circle.scale], [50, 30, 0.8]);
assert.deepEqual([scene3d.x, scene3d.y, scene3d.scale], [50, 50, 4]);
console.log('✅ each layer keeps its place and size, the 3D scene fills the frame');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genart-'));
const seq = await renderVectorFrames(shape.vector, { durationSec: 0.2, fps: 10, widthPx: 380, tmpDir: tmp, name: 'p', canvasModule: Canvas });
const image = await Canvas.loadImage(seq.files.at(-1));
const c = Canvas.createCanvas(seq.width, seq.height);
const ctx = c.getContext('2d');
ctx.drawImage(image, 0, 0);
const alpha = (fx, fy) => ctx.getImageData(Math.floor(seq.width * fx), Math.floor(seq.height * fy), 1, 1).data[3];
assert.ok(alpha(0.95, 0.95) > 200, 'the path reaches the corner it was drawn to');
assert.ok(alpha(0.75, 0.75) > 200);
assert.equal(alpha(0.25, 0.25), 0);
fs.rmSync(tmp, { recursive: true, force: true });
console.log('✅ path coordinates stay in canvas space in the exported frame');
