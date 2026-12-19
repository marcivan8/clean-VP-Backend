'use strict';
const assert = require('assert');
const Module = require('module');
const path = require('path');

// The service builds a Supabase client on load; hand it a stub instead.
const load = Module._load;
Module._load = function (request, ...rest) {
    if (/config[\\/]database/.test(request)) return { supabaseAdmin: {}, supabase: {} };
    if (request === '@supabase/supabase-js') return { createClient: () => ({}) };
    return load.call(this, request, ...rest);
};
const exported = require(path.join(__dirname, '../server/audio-engine/search/TaxonomyService.js'));
const TaxonomyService = exported.TaxonomyService || exported;

const asked = [];
const builder = {
    select: () => builder, eq: () => builder,
    overlaps: (_column, tokens) => { asked.push(tokens); return builder; },
    or: () => builder,
    limit: async () => ({ data: [], error: null }),
};
const service = typeof TaxonomyService === 'function' ? new TaxonomyService({ from: () => builder }) : TaxonomyService;
service.db = { from: () => builder };

(async () => {
    await service.getSFXByKeywords('add a sound for the camera shutter');
    assert.deepStrictEqual(asked.pop(), ['camera', 'shutter']);
    assert.deepStrictEqual(await service.getSFXByKeywords('a sound effect for the'), []);
    assert.strictEqual(asked.length, 0, 'filler-only queries fall back to intent search');
    console.log('sfx keyword search: all checks passed');
})().catch(err => { console.error(err.message); process.exit(1); });
