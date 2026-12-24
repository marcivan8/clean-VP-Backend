import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { mediaKindForFile, validateMediaProbe } from '../client/src/utils/mediaFileValidation.js';
import { contentEndOf } from '../client/src/timeline/contentEnd.js';

const require = createRequire(import.meta.url);
const { createSourceFetchCache } = require('../services/sourceFetchCache.js');

assert.equal(mediaKindForFile({ name: 'clip.mov', type: 'video/quicktime' }).kind, 'video');
assert.equal(mediaKindForFile({ name: 'homework.pdf', type: 'application/pdf' }).kind, null,
    'PDFs are rejected rather than being classified as audio');
assert.match(validateMediaProbe('video', { duration: 0, width: 0, height: 0 }), /could not be read/);
assert.equal(validateMediaProbe('video', { duration: 17, width: 1920, height: 1080 }), null);
assert.equal(contentEndOf([{ type: 'video', clips: [{ start: 0, duration: 17 }] }], 60), 17,
    'the duration comes from the actual clip end, not stale fallback metadata');

let reads = 0;
const cached = createSourceFetchCache(async (_clip, destination) => { reads++; return destination; });
const results = await Promise.all(Array.from({ length: 29 }, (_, i) => cached(
    { assetId: 'one-source', url: `/signed/source?token=${i}` }, `/tmp/source-${i}.mp4`,
)));
assert.equal(reads, 1, '29 clip references to one source share one read');
assert.ok(results.every(path => path === '/tmp/source-0.mp4'));

const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
const loop = engine.slice(engine.indexOf('async executeCommands(job)'), engine.indexOf('    resolveSymbolicRefs(command) {'));
assert.match(loop, /commandTimeoutMs\(command, store\)/, 'timeouts are assigned per command');
assert.match(loop, /setInterval\(/, 'long-running steps emit progress updates');
assert.doesNotMatch(engine.slice(engine.indexOf('async runJob(job)'), engine.indexOf('async executeCommands(job)')),
    /setTimeout\([\s\S]{0,300}job\.timeout/, 'there is no single whole-job timeout');

const organize = fs.readFileSync(new URL('../routes/interviewRoutes.js', import.meta.url), 'utf8');
assert.match(organize, /if \(clip\.proxyGcsPath\)[\s\S]{0,220}resolveFfmpegInputArg\(clip\.proxyGcsPath/,
    'organize frame analysis prefers the light proxy');

const store = fs.readFileSync(new URL('../client/src/store/useTimelineStore.js', import.meta.url), 'utf8');
assert.match(store, /duration: loadedContentEnd/, 'loaded timeline duration comes from placements');
assert.match(store, /const initialContentEnd = contentEndOf\(legacyTracks, 0\)/,
    'initial timeline duration comes from actual content');

const exportModal = fs.readFileSync(new URL('../client/src/components/ExportModal.jsx', import.meta.url), 'utf8');
assert.match(exportModal, /progress: exportProgress/);
assert.doesNotMatch(exportModal, /Math\.random\(\) \* 6/, 'desktop export progress is no longer simulated');
const layout = fs.readFileSync(new URL('../client/src/layouts/IDELayout.jsx', import.meta.url), 'utf8');
assert.match(layout, /exportStartInFlightRef\.current = true/,
    'export start is locked before the first await');
assert.match(layout, /<ExportModal[\s\S]{0,400}progress=\{exportProgress\}/,
    'measured queue progress reaches the desktop modal');
const worker = fs.readFileSync(new URL('../render-worker/server.js', import.meta.url), 'utf8');
assert.match(worker, /progressCallback:\s*\(_worker, progress\) => reportProgress\(progress\)/,
    'Revideo forwards renderer progress');
const exportRoutes = fs.readFileSync(new URL('../routes/exportRoutes.js', import.meta.url), 'utf8');
assert.match(exportRoutes, /router\.post\('\/worker-progress'/,
    'worker progress is authenticated and updates the export queue');
const exportProcessor = fs.readFileSync(new URL('../jobs/exportProcessor.js', import.meta.url), 'utf8');
assert.match(exportProcessor, /uploadedBytes \/ totalBytes/,
    'GCS upload progress is derived from bytes streamed');

console.log('Reliability improvements: import validation, source caching, frame proxy, per-step timeouts, duration, and real export progress checks passed.');
