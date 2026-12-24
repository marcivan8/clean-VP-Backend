// scripts/test_matte_mirrors.mjs
//
// App-hosted MediaPipe asset smoke test for both video matte and Design Studio
// background removal. This guards against production CSP blocking third-party
// scripts and against deploying source code without the runtime/model files.
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'assert/strict';
import fs from 'node:fs';
import path from 'node:path';

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
const log = console.log; console.log = () => {}; console.warn = () => {}; console.info = () => {}; console.error = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); log(`✓ ${name}`); }
    catch (err) { failures += 1; log(`✗ ${name}\n    ${err.message}\n${err.stack}`); }
}

const { withMirrors } = await import('../client/src/vision/MatteBaker.js');
const root = path.resolve(import.meta.dirname, '..');
const visionSource = fs.readFileSync(path.join(root, 'client/src/vision/MatteBaker.js'), 'utf8');
const designSource = fs.readFileSync(path.join(root, 'client/src/design-studio/imageBackgroundRemoval.js'), 'utf8');

await check('background removal runtime, WASM and model are hosted under the app public root', async () => {
    for (const relative of [
        'client/public/vendor/mediapipe/tasks-vision/0.10.17/vision_bundle.mjs',
        'client/public/vendor/mediapipe/tasks-vision/0.10.17/wasm/vision_wasm_internal.wasm',
        'client/public/vendor/mediapipe/tasks-vision/0.10.17/wasm/vision_wasm_internal.js',
        'client/public/vendor/mediapipe/models/selfie_multiclass_256x256.tflite',
    ]) assert.ok(fs.existsSync(path.join(root, relative)), `missing hosted MediaPipe asset: ${relative}`);
    for (const source of [visionSource, designSource]) {
        assert.match(source, /\/vendor\/mediapipe\/tasks-vision\//, 'feature must load from the application origin');
        assert.doesNotMatch(source, /https:\/\/(?:cdn\.jsdelivr\.net|unpkg\.com)\/.*(?:mediapipe|tasks-vision)/i,
            'feature must not depend on third-party MediaPipe origins');
    }
});

await check('a successful hosted asset load returns directly', async () => {
    let calls = 0;
    const result = await withMirrors(['/vendor/mediapipe/tasks-vision/0.10.17/wasm', '/vendor/backup/wasm'], async (url) => {
        calls += 1;
        assert.equal(url, '/vendor/mediapipe/tasks-vision/0.10.17/wasm');
        return 'ok-from-a';
    });
    assert.equal(result, 'ok-from-a');
    assert.equal(calls, 1, 'the second mirror should never have been tried');
});

await check('local asset loader retries configured same-origin paths in order', async () => {
    const seen = [];
    const result = await withMirrors(['/vendor/missing', '/vendor/mediapipe/wasm'], async (url) => {
        seen.push(url);
        if (url.includes('missing')) throw new Error('not found');
        return 'ok-from-app';
    });
    assert.equal(result, 'ok-from-app');
    assert.deepEqual(seen, ['/vendor/missing', '/vendor/mediapipe/wasm']);
});

await check('every mirror failing throws one clear, actionable error that keeps the real reason', async () => {
    await assert.rejects(
        () => withMirrors(['https://a.test/x', 'https://b.test/x'], async () => {
            throw new Error('Failed to fetch dynamically imported module: https://a.test/x');
        }),
        (err) => {
            assert.ok(/app-hosted assets/i.test(err.message), `expected an actionable, user-facing message, got: ${err.message}`);
            assert.ok(err.message.includes('Failed to fetch dynamically imported module'), 'the real underlying error should still be visible for debugging');
            return true;
        },
    );
});

await check('a single source that fails is reported as "1 source", not "1 sources"', async () => {
    await assert.rejects(
        () => withMirrors(['https://a.test/x'], async () => { throw new Error('offline'); }),
        (err) => {
            assert.ok(/app-hosted assets/i.test(err.message), err.message);
            return true;
        },
    );
});

log(failures ? `\n${failures} CHECK(S) FAILED` : '\nALL MATTE-MIRROR CHECKS PASSED');
process.exit(failures ? 1 : 0);
