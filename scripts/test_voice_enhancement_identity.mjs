import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const { validateEnhancedMediaResult, selectVoiceEnhancementTargetClipIds } = require('../shared/voiceEnhancementSafety.cjs');

const clipA = { id: 'clip-a', assetId: 'asset-a', duration: 18 };
const assetA = { id: 'asset-a', sourceDuration: 18 };
const clipB = { id: 'clip-b', assetId: 'asset-b', duration: 199 };
const assetB = { id: 'asset-b', sourceDuration: 199 };
const resultA = { sourceClipId: 'clip-a', sourceAssetId: 'asset-a', sourceDuration: 18.02, duration: 18.03, url: '/processed/a.mp4' };

assert.equal(validateEnhancedMediaResult({ result: resultA, clip: clipA, asset: assetA }).ok, true);
assert.match(validateEnhancedMediaResult({ result: resultA, clip: clipB, asset: assetB }).reason, /timeline clip/);
assert.match(validateEnhancedMediaResult({ result: { ...resultA, sourceAssetId: 'asset-b' }, clip: clipA, asset: assetA }).reason, /different media asset/);
assert.match(validateEnhancedMediaResult({ result: { ...resultA, duration: 199 }, clip: clipA, asset: assetA }).reason, /length does not match/);
const placements = [clipA, { id: 'clip-a-second-use', assetId: 'asset-a' }, clipB];
assert.deepEqual(selectVoiceEnhancementTargetClipIds(placements, { clipScopeOnly: true, sourceClipId: 'clip-a', assetIds: ['asset-a'] }), ['clip-a']);
assert.deepEqual(selectVoiceEnhancementTargetClipIds(placements, { assetIds: ['asset-a'] }), ['clip-a', 'clip-a-second-use']);
assert.deepEqual(selectVoiceEnhancementTargetClipIds(placements, { clipScopeOnly: true, sourceClipId: 'missing', assetIds: ['asset-a'] }), []);

const planner = await readFile(new URL('../client/src/agent/EditPlanner.js', import.meta.url), 'utf8');
const compiler = await readFile(new URL('../client/src/agent/CommandCompiler.js', import.meta.url), 'utf8');
const engine = await readFile(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const worker = await readFile(new URL('../jobs/audioProcessor.js', import.meta.url), 'utf8');
assert.match(planner, /allVideoClips\.filter\(clip => String\(clip\.id\) === String\(state\._audioScopeClipId\)\)/);
assert.match(compiler, /sourceAssetId: step\.asset_id/);
assert.match(planner, /source_clip_id: firstClip\.id/);
assert.match(planner, /clip_scope_only: Boolean\(state\._audioScopeClipId\)/);
assert.match(compiler, /sourceClipId: step\.source_clip_id \|\| step\.clip_id/);
assert.match(engine, /selectVoiceEnhancementTargetClipIds/);
assert.match(engine, /validateEnhancedMediaResult\(\{ result, clip: sourceClip\?\.clip, asset: sourceAsset \}\)/);
assert.match(worker, /duration: outputDuration/);
console.log('voice enhancement identity and duration checks passed');
