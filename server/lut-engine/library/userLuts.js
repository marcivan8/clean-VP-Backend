'use strict';

/**
 * Custom .cube LUTs uploaded by a user.
 *
 * `assets` has no owner column, so the owner is the storage path:
 * luts/{userId}/custom/{assetId}.cube. The rows are stored with is_active=false
 * on purpose: the table's RLS policy lets anyone with the anon key read active
 * rows, and every library query (list, search, recommend) filters on is_active,
 * so a user's LUT is only ever returned by the owner-scoped calls below.
 */

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const storageConfig = require('../../../config/storage.js');
const { supabaseAdmin } = require('../../../config/database.js');
const { AssetType } = require('../../audio-engine/types.js');

const LOCAL_ROOT = path.join(__dirname, '..', '..', '..', 'uploads');
const OWNED_PATH = /^luts\/([^/]+)\/custom\/[^/]+\.cube$/;
const MAX_CUBE_SIZE = 65;

function userLutOwner(lut) {
    const match = OWNED_PATH.exec(String(lut?.gcs_path || ''));
    return match ? match[1] : null;
}

/** Library LUTs are visible to everyone, a custom one only to its owner. */
function canUseLut(lut, userId) {
    const owner = userLutOwner(lut);
    return !owner || (!!userId && owner === String(userId));
}

/**
 * Check a 3D .cube file and rewrite it in the plain form FFmpeg's lut3d reads.
 * A file lut3d cannot parse fails the whole export, so it is refused here.
 */
function normalizeCube(buffer) {
    let size = 0;
    const domain = [];
    const rows = [];
    for (const raw of buffer.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n|\r/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        const keyword = parts[0].toUpperCase();
        if (keyword === 'LUT_1D_SIZE') throw new Error('1D LUTs are not supported, upload a 3D .cube file');
        if (keyword === 'LUT_3D_SIZE') { size = Number(parts[1]); continue; }
        if (keyword === 'DOMAIN_MIN' || keyword === 'DOMAIN_MAX') {
            if (parts.length === 4 && parts.slice(1).every(v => Number.isFinite(Number(v)))) domain.push(`${keyword} ${parts.slice(1).join(' ')}`);
            continue;
        }
        if (parts.length === 3 && parts.every(v => Number.isFinite(Number(v)))) { rows.push(parts.join(' ')); continue; }
        if (/^[A-Z_0-9]+$/i.test(parts[0]) && !Number.isFinite(Number(parts[0]))) continue; // TITLE and other metadata
        throw new Error('This .cube file has a line that cannot be read');
    }
    if (!Number.isInteger(size) || size < 2 || size > MAX_CUBE_SIZE) {
        throw new Error(`LUT_3D_SIZE must be between 2 and ${MAX_CUBE_SIZE}`);
    }
    if (rows.length !== size ** 3) {
        throw new Error(`This .cube file should have ${size ** 3} colour rows, found ${rows.length}`);
    }
    return { size, text: [`LUT_3D_SIZE ${size}`, ...domain, ...rows, ''].join('\n') };
}

async function saveCube(gcsPath, text) {
    if (storageConfig.bucket && !storageConfig.useLocalStorage) {
        await storageConfig.bucket.file(gcsPath).save(Buffer.from(text), {
            resumable: false,
            metadata: { contentType: 'text/plain' },
        });
        return;
    }
    const target = path.join(LOCAL_ROOT, gcsPath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, text);
}

async function downloadCube(gcsPath, destination) {
    if (storageConfig.bucket && !storageConfig.useLocalStorage) {
        await storageConfig.bucket.file(gcsPath).download({ destination });
        return;
    }
    await fs.promises.copyFile(path.join(LOCAL_ROOT, gcsPath), destination);
}

async function readCube(gcsPath) {
    if (storageConfig.bucket && !storageConfig.useLocalStorage) {
        const [buffer] = await storageConfig.bucket.file(gcsPath).download();
        return buffer;
    }
    return fs.promises.readFile(path.join(LOCAL_ROOT, gcsPath));
}

async function removeCube(gcsPath) {
    try {
        if (storageConfig.bucket && !storageConfig.useLocalStorage) await storageConfig.bucket.file(gcsPath).delete();
        else await fs.promises.unlink(path.join(LOCAL_ROOT, gcsPath));
    } catch (err) {
        console.warn('[userLuts] could not remove', gcsPath, err.message);
    }
}

async function createUserLut({ userId, buffer, displayName }) {
    let cube;
    try {
        cube = normalizeCube(buffer);
    } catch (err) {
        err.status = 400;
        throw err;
    }

    const assetId = uuidv4();
    const gcsPath = `luts/${userId}/custom/${assetId}.cube`;
    const name = String(displayName || '').trim().slice(0, 120) || 'Custom LUT';
    await saveCube(gcsPath, cube.text);

    try {
        const { data: asset, error } = await supabaseAdmin
            .from('assets')
            .insert({
                id: assetId,
                type: AssetType.LUT,
                name: `user-lut-${assetId}`, // NOT NULL and unique
                display_name: name,
                gcs_path: gcsPath,
                file_size: Buffer.byteLength(cube.text),
                mime_type: 'text/plain',
                is_system: false,
                is_active: false,
            })
            .select()
            .single();
        if (error) throw new Error(error.message);

        const { error: lutError } = await supabaseAdmin
            .from('luts')
            .insert({ id: assetId, format: 'cube', dimensions: cube.size, css_filter_preview: 'none' });
        if (lutError) {
            await supabaseAdmin.from('assets').delete().eq('id', assetId);
            throw new Error(lutError.message);
        }
        return { assetId, gcsPath, displayName: name, asset };
    } catch (err) {
        await removeCube(gcsPath);
        throw err;
    }
}

/** The signed-in user's own LUTs, newest first. `query` matches the name. */
async function listUserLuts(userId, query = '') {
    if (!userId) return [];
    const { data, error } = await supabaseAdmin
        .from('assets')
        .select('*, luts (*)')
        .eq('type', AssetType.LUT)
        .like('gcs_path', `luts/${userId}/custom/%`)
        .order('created_at', { ascending: false });
    if (error) {
        console.error('[userLuts.listUserLuts]', error.message);
        return [];
    }
    const words = String(query || '').toLowerCase().split(/\s+/).filter(w => w.length > 2 && w !== 'lut');
    return (data || [])
        .filter(row => !words.length || words.some(w => String(row.display_name || '').toLowerCase().includes(w)))
        .map(({ luts, ...base }) => ({
            ...base,
            ...((Array.isArray(luts) ? luts[0] : luts) || {}),
            cssFilterPreview: 'none',
        }));
}

/** Account deletion: the files go with the user's storage folder, the rows here. */
async function deleteUserLutRows(userId) {
    const { error } = await supabaseAdmin
        .from('assets')
        .delete()
        .eq('type', AssetType.LUT)
        .like('gcs_path', `luts/${userId}/custom/%`);
    if (error) console.warn(`[userLuts] cleanup skipped: ${error.message}`);
}

module.exports = { userLutOwner, canUseLut, normalizeCube, createUserLut, listUserLuts, deleteUserLutRows, downloadCube, readCube };
