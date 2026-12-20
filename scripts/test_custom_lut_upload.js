'use strict';
/**
 * Runs the real custom LUT path: multipart upload through the real router into
 * local storage, then the export lookup and an FFmpeg render with the file.
 * Only the database and sign-in are stubbed.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Module = require('module');

const root = path.join(__dirname, '..');
const OWNER = `lut-test-owner-${process.pid}`;
const OTHER = `lut-test-other-${process.pid}`;

const rows = { assets: [], luts: [] };
// The columns production actually has; an insert naming anything else fails.
const COLUMNS = {
    assets: ['id', 'type', 'name', 'display_name', 'gcs_path', 'file_size', 'mime_type', 'is_system', 'is_active'],
    luts: ['id', 'format', 'dimensions', 'css_filter_preview'],
};
const REQUIRED = { assets: ['name', 'display_name', 'type'], luts: ['id', 'css_filter_preview'] };

function query(table) {
    let filters = [];
    let op = 'select';
    let payload = null;
    const run = () => {
        if (op === 'insert') {
            const bad = Object.keys(payload).filter(k => !COLUMNS[table].includes(k));
            if (bad.length) return { data: null, error: { message: `unknown column ${bad}` } };
            const missing = REQUIRED[table].filter(k => payload[k] == null);
            if (missing.length) return { data: null, error: { message: `null value in ${missing}` } };
            rows[table].push({ ...payload });
            return { data: [payload], error: null };
        }
        const match = rows[table].filter(row => filters.every(f => f(row)));
        if (op === 'delete') rows[table] = rows[table].filter(row => !match.includes(row));
        return {
            data: match.map(row => (table === 'assets' ? { ...row, luts: rows.luts.find(l => l.id === row.id) || null } : row)),
            error: null,
        };
    };
    const builder = {
        select: () => builder,
        insert: value => { op = 'insert'; payload = value; return builder; },
        delete: () => { op = 'delete'; return builder; },
        eq: (col, value) => { filters.push(row => row[col] === value); return builder; },
        like: (col, pattern) => { filters.push(row => String(row[col] || '').startsWith(pattern.replace(/%$/, ''))); return builder; },
        overlaps: () => builder,
        order: () => builder,
        limit: () => builder,
        single: () => Promise.resolve((r => ({ data: r.data?.[0] || null, error: r.error || (r.data?.[0] ? null : { message: 'no rows' }) }))(run())),
        then: (resolve, reject) => Promise.resolve(run()).then(resolve, reject),
    };
    return builder;
}

const user = req => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    return token ? { id: token } : null;
};
function stub(file, exports) {
    const id = require.resolve(path.join(root, file));
    const mod = new Module(id);
    mod.filename = id; mod.loaded = true; mod.exports = exports;
    require.cache[id] = mod;
}
stub('config/database.js', { supabaseAdmin: { from: query, rpc: async () => ({ data: [], error: null }) } });
stub('config/storage.js', { bucket: null, useLocalStorage: true });
stub('middleware/auth.js', {
    authenticateUser: (req, res, next) => { req.user = user(req); return req.user ? next() : res.status(401).json({}); },
    optionalAuth: (req, res, next) => { req.user = user(req); next(); },
});

const express = require('express');
const { lutExportIntegration } = require('../server/lut-engine/library/LUTExportIntegration.js');
const { deleteUserLutRows } = require('../server/lut-engine/library/userLuts.js');

// A 2-point LUT that inverts colour, so its effect cannot be mistaken. TITLE
// sits after the size on purpose: FFmpeg rejects that unless it is rewritten.
const invert = ['# test', 'LUT_3D_SIZE 2', 'TITLE "invert"'];
for (const b of [0, 1]) for (const g of [0, 1]) for (const r of [0, 1]) invert.push(`${1 - r} ${1 - g} ${1 - b}`);
const CUBE = invert.join('\r\n');

const pixel = (filter) => [...execFileSync(require('ffmpeg-static'), [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=16x16:d=0.1',
    '-vf', filter ? `${filter},format=rgb24` : 'format=rgb24',
    '-frames:v', '1', '-f', 'rawvideo', '-',
]).subarray(0, 3)];

(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/luts', require('../server/routes/lutRoutes.js'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/luts`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lut-test-'));
    const call = async (url, who, options = {}) => {
        const res = await fetch(base + url, { ...options, headers: { ...(who && { Authorization: `Bearer ${who}` }), ...options.headers } });
        return { status: res.status, body: await res.json() };
    };
    const upload = (text, filename = 'My Teal.cube') => {
        const form = new FormData();
        form.append('lut', new Blob([text]), filename);
        return call('/upload', OWNER, { method: 'POST', body: form });
    };
    const search = (who, q) => call('/search', who, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }) });

    try {
        const up = await upload(CUBE);
        assert.strictEqual(up.status, 201, `upload failed: ${JSON.stringify(up.body)}`);
        const { assetId, gcsPath } = up.body;
        assert.strictEqual(gcsPath, `luts/${OWNER}/custom/${assetId}.cube`);
        assert.ok(fs.existsSync(path.join(root, 'uploads', gcsPath)), 'file not stored');
        assert.strictEqual(rows.assets[0].is_active, false, 'an active row is publicly readable');
        assert.strictEqual(rows.luts[0].dimensions, 2);
        console.log('✓ upload stores the file and both rows');

        assert.ok((await search(OWNER, 'teal')).body.luts.some(l => l.id === assetId));
        assert.ok((await call('/', OWNER)).body.luts.some(l => l.id === assetId));
        assert.strictEqual((await call(`/${assetId}`, OWNER)).body.lut.gcs_path, gcsPath);
        for (const who of [OTHER, null]) {
            assert.ok(!(await search(who, 'teal')).body.luts.some(l => l.id === assetId));
            assert.ok(!(await call('/', who)).body.luts.some(l => l.id === assetId));
            assert.strictEqual((await call(`/${assetId}`, who)).status, 404);
        }
        console.log('✓ only the owner can find it');

        const filter = await lutExportIntegration.getLUTFilterForExport(assetId, tmp, OWNER);
        assert.ok(/^lut3d=/.test(filter || ''), `no export filter: ${filter}`);
        const [before, after] = [pixel(null), pixel(filter)];
        assert.ok(before[0] > 200 && after[0] < 60 && after[1] > 200, `pixels not graded: ${before} -> ${after}`);
        assert.strictEqual(await lutExportIntegration.getLUTFilterForExport(assetId, tmp, OTHER), null);
        console.log(`✓ export downloads it and FFmpeg applies it (${before} -> ${after})`);

        for (const bad of ['not a lut', 'LUT_1D_SIZE 2\n0 0 0\n1 1 1', 'LUT_3D_SIZE 2\n0 0 0\n']) {
            const res = await upload(bad);
            assert.strictEqual(res.status, 400, `accepted ${JSON.stringify(bad)}`);
        }
        assert.strictEqual((await upload(CUBE, 'look.txt')).status, 400);
        assert.strictEqual(rows.assets.length, 1);
        console.log('✓ unreadable files are refused with a message');

        const { lutToGrading } = await import('../client/src/utils/lutGrading.js');
        assert.strictEqual(lutToGrading({ id: assetId, gcs_path: gcsPath }), null);
        const exporter = fs.readFileSync(path.join(root, 'jobs', 'exportProcessor.js'), 'utf8');
        assert.strictEqual((exporter.match(/getLUTFilterForExport\(\w+, tmpDir, userId\)/g) || []).length, 2);
        console.log('✓ applying it leaves the clip free for the file, and export passes the owner');

        const download = who => fetch(`${base}/${assetId}/cube`, { headers: who ? { Authorization: `Bearer ${who}` } : {} });
        const text = await (await download(OWNER)).text();
        assert.strictEqual((await download(OTHER)).status, 404);
        assert.strictEqual((await download(null)).status, 404);
        const { parseCube } = await import('../client/src/revideo/lutShader.js');
        const parsed = parseCube(text);
        assert.strictEqual(parsed.size, 2);
        // Red is the fastest axis: entry 1 is input red, inverted to cyan.
        assert.deepStrictEqual([...parsed.data.subarray(4, 8)], [0, 255, 255, 255]);
        console.log('✓ the preview can load the file, the owner only');

        const read = file => fs.readFileSync(path.join(root, 'client', 'src', file), 'utf8');
        const scene = read('revideo/project.tsx');
        assert.ok(scene.includes('scene.execute(() => shaderCanvas.call(') && scene.includes('sceneByView.set(view, scene)'), 'shader nodes would render black');
        assert.strictEqual((scene.match(/graded\(clip, track, wrapperRef/g) || []).length, 2);
        assert.ok(read('revideo/colorGradeShader.js').includes('d, q.x);'), 'a neutral grade would shift colours');
        assert.ok(/previewLutId,\n/.test(read('layouts/IDELayout.jsx')));
        assert.strictEqual((read('store/useTimelineStore.js').match(/projectLUTId:\s/g) || []).length, 3);
        assert.ok(read('hooks/useSupabasePersistence.js').includes('state.projectLUTId'));
        console.log('✓ the preview draws it and the selection is saved with the project');

        await deleteUserLutRows(OWNER);
        assert.strictEqual(rows.assets.length, 0);
        console.log('✓ account deletion removes the rows');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        for (const id of [OWNER, OTHER]) fs.rmSync(path.join(root, 'uploads', 'luts', id), { recursive: true, force: true });
    }
})().catch(err => { console.error('✗', err.message); process.exit(1); });
