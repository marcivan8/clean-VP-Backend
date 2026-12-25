import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {
    createRateLimitIdentityMiddleware,
    generalApiLimit,
    rateLimitKey,
    skipGeneralApiLimit,
} from '../middleware/requestRateLimits.js';

const identities = new Map([
    ['token-user-a', 'verified-user-a'],
    ['token-user-b', 'verified-user-b'],
]);
let tokenVerifications = 0;
const identify = createRateLimitIdentityMiddleware(async token => {
    tokenVerifications += 1;
    return identities.get(token) || null;
});

const identifyRequest = () => ({
    path: '/api/editor-startup',
    headers: { authorization: 'Bearer token-user-a' },
    ip: '127.0.0.1',
});
const identified = await Promise.all(Array.from({ length: 100 }, async () => {
    const req = identifyRequest();
    await identify(req, {}, () => {});
    return req;
}));
assert.equal(tokenVerifications, 1, 'concurrent startup calls should share one verified token lookup');
assert.ok(identified.every(req => req.rateLimitUserId === 'verified-user-a'), 'user bucket requires a verified identity');

const reloadRequests = Array.from({ length: 10 * 100 }, () => ({ rateLimitUserId: 'verified-user-a' }));
const limit = generalApiLimit(reloadRequests[0]);
assert.equal(limit, 1_500, 'verified-user general API limit leaves room for ten editor reloads');
assert.ok(reloadRequests.length < limit, 'ten reloads with 100 API calls each remain below the limit');

const app = express();
app.use((req, _res, next) => { req.rateLimitUserId = 'verified-user-http'; next(); });
app.use((await import('../middleware/requestRateLimits.js')).createGeneralApiLimiter());
app.get('/api/editor-startup', (_req, res) => res.sendStatus(204));
app.get('/api/jobs/:id/status', (_req, res) => res.sendStatus(204));
app.post('/api/jobs/status-batch', (_req, res) => res.sendStatus(204));
app.get('/api/health/ready', (_req, res) => res.sendStatus(204));
app.get('/assets/app.js', (_req, res) => res.sendStatus(204));
const server = app.listen(0);
await new Promise(resolve => server.once('listening', resolve));
for (let reload = 0; reload < 10; reload += 1) {
    for (let call = 0; call < 100; call += 1) {
        const response = await request(server).get('/api/editor-startup');
        assert.equal(response.status, 204, `reload ${reload + 1}, call ${call + 1} must not get a rate-limit response`);
    }
}
for (let poll = 0; poll < 200; poll += 1) {
    assert.equal((await request(server).get('/api/jobs/job-running/status')).status, 204,
        'job-status polling is excluded from the general request limit');
}
assert.equal((await request(server).post('/api/jobs/status-batch').send({ ids: [] })).status, 204);
assert.equal((await request(server).get('/api/health/ready')).status, 204);
assert.equal((await request(server).get('/assets/app.js')).status, 204);
await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));

assert.equal(rateLimitKey({ rateLimitUserId: 'verified-user-a', ip: '::1' }), 'user:verified-user-a');
assert.equal(skipGeneralApiLimit({ method: 'GET', path: '/api/jobs/job-running/status' }), true);
assert.equal(skipGeneralApiLimit({ method: 'POST', path: '/api/jobs/status-batch' }), true);
assert.equal(skipGeneralApiLimit({ method: 'GET', path: '/api/health/ready' }), true);
assert.equal(skipGeneralApiLimit({ method: 'GET', path: '/assets/app.js' }), true);
assert.equal(skipGeneralApiLimit({ method: 'GET', path: '/api/editor-startup' }), false);
assert.equal(generalApiLimit({ ip: '127.0.0.1' }), 120, 'anonymous traffic keeps the conservative IP limit');

console.log('Request rate limits passed: 10 reloads, edit-status polling, health/static exclusions, verified user bucketing.');
