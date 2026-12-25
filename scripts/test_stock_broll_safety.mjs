import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const safety = require('../shared/stockAssetSafety.cjs');
const { normalizeVideoAsset } = require('../services/VecteezyService.js');

const pexels = { type: 'video', provider: 'pexels', licensedForUse: true, url: 'https://videos.pexels.com/clip.mp4' };
assert.equal(safety.isLicensedPlayableStock(pexels), true);
assert.equal(safety.isLicensedPlayableStock({ ...pexels, url: 'https://cdn.test/preview.mp4' }), false);
assert.equal(safety.isLicensedPlayableStock({ ...pexels, watermarked: true }), false);
assert.equal(safety.isLicensedPlayableStock({ ...pexels, licensedForUse: false }), false);

const vecteezyPreview = normalizeVideoAsset({ id: 12, title: 'Preview', preview_url: 'https://cdn.vecteezy.test/watermarked-preview.mp4' });
assert.equal(vecteezyPreview.url, '');
assert.equal(vecteezyPreview.licensedForUse, false);
assert.equal(safety.isLicensedPlayableStock(vecteezyPreview), false);

assert.deepEqual(safety.clampStockInterval(36.8, 4, 30), null);
assert.deepEqual(safety.clampStockInterval(28, 4, 30), { start: 28, duration: 2 });
assert.equal(safety.timelineVideoEnd({ tracks: [{ type: 'video', clips: [{ start: 0, duration: 30 }, { start: 30, duration: 6 }] }] }), 36);

const toolSource = await readFile(new URL('../client/src/agent/VideoEditorTools.js', import.meta.url), 'utf8');
assert.match(toolSource, /candidateAssets = \(state\.assets \|\| \[\]\)\.filter\(asset => includeApprovedStock/);
assert.match(toolSource, /stock footage needs explicit approval in the Assets panel/);
console.log('stock b-roll safety passed');
