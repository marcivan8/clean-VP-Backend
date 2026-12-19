'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { canonicalHost } = require('../middleware/canonicalHost');

function run(hostname, originalUrl = '/') {
    const out = { next: false };
    canonicalHost({ hostname, originalUrl }, { redirect: (code, url) => Object.assign(out, { code, url }) }, () => { out.next = true; });
    return out;
}

assert.deepStrictEqual(run('vibedstudio.com', '/auth?next=%2Ftalent'),
    { next: false, code: 308, url: 'https://www.vibedstudio.com/auth?next=%2Ftalent' });
assert.strictEqual(run('VIBEDSTUDIO.com').code, 308);
for (const host of ['www.vibedstudio.com', 'clean-vp-backend-production.up.railway.app', 'localhost', undefined]) {
    assert.strictEqual(run(host).next, true, `${host} is served as is`);
}

const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
const mounted = index.indexOf('app.use(canonicalHost)');
assert.ok(mounted > 0 && mounted < index.indexOf('app.use(helmet('), 'the redirect runs before everything else');
console.log('canonical host: all checks passed');
