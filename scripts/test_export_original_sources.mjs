import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    isPreviewUrl,
    resolveDirectOriginalUrl,
    resolveOriginalGcsPath,
} = require('../services/exportSourceResolver.js');
const { claimExportJobLock, releaseExportJobLock } = require('../services/exportJobLock.js');
const { createSourceFetchCache } = require('../services/sourceFetchCache.js');

const bucket = 'test-media';
const original = `https://storage.googleapis.com/${bucket}/raw/user-a/interview-4k.mov`;
const proxy = '/api/proxy/gcs-media/proxies/user-a/interview-4k/proxy_302x540.mp4';

assert.equal(
    resolveOriginalGcsPath({ assetId: 'asset-1', url: proxy }, { id: 'asset-1', sourceUrl: original, proxyUrl: proxy }, bucket),
    'raw/user-a/interview-4k.mov',
    'the media-bin original wins when a timeline clip contains only its preview proxy',
);
assert.equal(
    resolveOriginalGcsPath({ assetId: 'asset-2', url: proxy }, { id: 'asset-2', gcsPath: 'raw/user-a/camera-b.mov' }, bucket),
    'raw/user-a/camera-b.mov',
    'raw GCS paths are resolved even without a source URL',
);
assert.equal(resolveOriginalGcsPath({ assetId: 'asset-3', url: proxy }, { id: 'asset-3', proxyUrl: proxy }, bucket), null,
    'a preview-only asset does not resolve as export footage');
assert.equal(resolveDirectOriginalUrl({ assetId: 'asset-3', url: proxy }, { proxyUrl: proxy }, bucket), null,
    'a proxy URL is not accepted as a direct original URL');
assert.equal(isPreviewUrl(proxy, bucket), true);
assert.equal(isPreviewUrl(original, bucket), false);

let sourceDownloads = 0;
const fetchCachedSource = createSourceFetchCache(async (_clip, destination) => {
    sourceDownloads += 1;
    return destination;
});
const sameOriginalSegments = Array.from({ length: 8 }, (_, index) => ({
    assetId: 'original-asset-1',
    originalUrl: original,
    url: `/api/proxy/gcs-media/proxies/user-a/preview-${index}.mp4`,
}));
const fetched = await Promise.all(sameOriginalSegments.map((clip, index) =>
    fetchCachedSource(clip, `/tmp/export-original-${index}.mp4`)));
assert.equal(sourceDownloads, 1, 'timeline segments from one original only download it once');
assert.ok(fetched.every(path => path === '/tmp/export-original-0.mp4'));

const values = new Map();
const redis = {
    async set(key, value, ...args) {
        if (args.includes('NX') && values.has(key)) return null;
        values.set(key, String(value));
        return 'OK';
    },
    async get(key) { return values.get(key) || null; },
    async eval(_script, _numKeys, key, owner) {
        if (values.get(key) !== String(owner)) return 0;
        values.delete(key);
        return 1;
    },
};
const jobs = new Map();
const queue = { async getJob(id) { return jobs.get(String(id)) || null; } };
const sameProjectKey = 'export:active:project-1';
const [first, concurrent] = await Promise.all([
    claimExportJobLock({ redis, queue, key: sameProjectKey, jobId: 'export-first' }),
    claimExportJobLock({ redis, queue, key: sameProjectKey, jobId: 'export-second' }),
]);
assert.equal([first, concurrent].filter(result => result.acquired).length, 1,
    'only one concurrent request can claim an export for a project');
const owner = values.get(sameProjectKey);
const duplicate = await claimExportJobLock({ redis, queue, key: sameProjectKey, jobId: 'export-third' });
assert.equal(duplicate.acquired, false, 'a second render is blocked while the first lock is held');
assert.equal(duplicate.jobId, owner, 'the duplicate can poll the already-started job');
assert.equal(await releaseExportJobLock(redis, sameProjectKey, 'not-the-owner'), false,
    'another request cannot release the active export lock');
assert.equal(await releaseExportJobLock(redis, sameProjectKey, owner), true);
assert.equal((await claimExportJobLock({ redis, queue, key: sameProjectKey, jobId: 'export-after-complete' })).acquired, true,
    'a later export can start after the previous lock is released');

const processor = fs.readFileSync(new URL('../jobs/exportProcessor.js', import.meta.url), 'utf8');
const client = fs.readFileSync(new URL('../client/src/layouts/IDELayout.jsx', import.meta.url), 'utf8');
const route = fs.readFileSync(new URL('../routes/exportRoutes.js', import.meta.url), 'utf8');
assert.match(processor, /resolveOriginalGcsPath\(clip, assetForClip, bucketName\)/,
    'the export worker resolves source files from the original asset metadata');
assert.match(processor, /!clip\.assetId[\s\S]{0,180}!isPreviewUrl\(proxyRelUrl, bucketName\)/,
    'asset exports cannot fall back to a small playback proxy');
assert.match(client, /originalUrl \? \{ originalUrl \}/,
    'the browser sends the media-bin original address on each timeline clip');
assert.match(client, /exportRenderInFlightRef\.current/,
    'main and Shorts render entry points share a client-side in-flight guard');
assert.doesNotMatch(client, /runExportWithAutoRetry/,
    'one export request no longer launches a hidden second full render');
assert.match(route, /claimExportJobLock\(/,
    'the render endpoint enforces the project export lock across tabs and clients');
assert.match(route, /deduplicated: true/,
    'a duplicate request reuses the already-running export instead of enqueuing a second render');

console.log('Export source and duplicate-job checks passed.');
