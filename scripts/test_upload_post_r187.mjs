// scripts/test_upload_post_r187.mjs
// R187. Publishing + per-post analytics through Upload-Post.
// Uses a stubbed fetch: no network, no real key.

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://mock.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'mock-anon-key';
delete process.env.UPLOAD_POST_API_KEY;

import assert from 'assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const UP = require('../services/social/uploadPost.js');
const P = require('../services/social/providers.js');

let n = 0;
const ok = (l) => { console.log(`  ok  ${l}`); n += 1; };
const UID = '11111111-2222-3333-4444-555555555555';
const calls = [];
let reply = () => ({ status: 200, body: {} });
globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status, body } = reply(String(url), init);
    return { status, ok: status >= 200 && status < 300, json: async () => body };
};

console.log('── off by default ──');
assert.equal(UP.isEnabled(), false);
assert.equal(UP.handles('youtube'), false);
assert.equal(P.publicShape(P.getProvider('youtube')).via, 'direct');
await assert.rejects(UP.ensureProfile(UID), /NOT_CONFIGURED/);
ok('without UPLOAD_POST_API_KEY the direct OAuth path is unchanged');

process.env.UPLOAD_POST_API_KEY = 'k_test';
console.log('── switched on ──');
assert.equal(UP.handles('youtube'), true);
assert.equal(UP.handles('instagram'), true);
assert.equal(UP.handles('tiktok'), false);
const yt = P.publicShape(P.getProvider('youtube'));
assert.equal(yt.configured, true); assert.equal(yt.publishReady, true); assert.equal(yt.via, 'upload-post');
ok('YouTube + Instagram become configured and publish-ready; TikTok untouched');

assert.equal(UP.profileName(UID), 'vibed_11111111222233334444555555555555');
ok('profile name is stable and API-safe');

reply = (url) => url.endsWith('/uploadposts/users') ? { status: 409, body: {} }
    : { status: 200, body: { success: true, access_url: 'https://app.upload-post.com/connect?token=x' } };
calls.length = 0;
const url = await UP.connectUrl(UID, { platforms: ['instagram', 'tiktok'], redirectUrl: 'https://vibedstudio.com/planner' });
assert.equal(url, 'https://app.upload-post.com/connect?token=x');
assert.equal(calls[0].init.headers.Authorization, 'Apikey k_test');
const jwt = JSON.parse(calls[1].init.body);
assert.deepEqual(jwt.platforms, ['instagram']);
assert.equal(jwt.redirect_url, 'https://vibedstudio.com/planner');
ok('connect: existing profile (409) is fine, platforms filtered, redirect passed');

reply = () => ({ status: 200, body: { profile: { social_accounts: {
    youtube: { handle: '@marc', reauth_required: false }, instagram: '', tiktok: { handle: '@x' } } } } });
const conns = await UP.listConnections(UID);
assert.deepEqual(conns.map(c => [c.provider, c.handle, c.needsReconnect]), [['youtube', '@marc', false]]);
reply = () => ({ status: 404, body: {} });
assert.deepEqual(await UP.listConnections(UID), []);
ok('connections: empty string = not connected, unknown profile = none');

reply = () => ({ status: 200, body: { success: true, request_id: 'pub-1' } });
calls.length = 0;
const pid = await UP.publish({ id: 'pub-1', user_id: UID, provider: 'instagram', media_url: 'https://storage.googleapis.com/b/v.mp4', title: '', caption: 'hi' });
assert.equal(pid, 'up:pub-1');
const form = calls[0].init.body;
assert.equal(form.get('media_type'), 'REELS'); assert.equal(form.get('platform[]'), 'instagram');
assert.equal(form.get('async_upload'), 'true'); assert.equal(calls[0].init.headers['Idempotency-Key'], 'vibed-pub-1');
assert.equal(UP.requestIdOf(pid), 'pub-1'); assert.equal(UP.requestIdOf('abc'), null);
reply = () => ({ status: 429, body: {} });
await assert.rejects(UP.publish({ id: 'p2', user_id: UID, provider: 'youtube', media_url: 'https://x/y.mp4', title: 't' }), /MONTHLY_LIMIT/);
ok('publish: async, idempotent, Reels for Instagram, monthly cap surfaced');

reply = () => ({ status: 200, body: { status: 'completed', results: [{ success: true }] } });
assert.equal((await UP.uploadStatus('r')).state, 'done');
reply = () => ({ status: 200, body: { status: 'completed', results: [{ success: false, message: 'Video too long' }] } });
assert.deepEqual(await UP.uploadStatus('r'), { state: 'failed', error: 'Video too long' });
reply = () => ({ status: 200, body: { status: 'processing' } });
assert.equal((await UP.waitForPublish('r', { attempts: 2, intervalMs: 1 })).state, 'pending');
ok('status: done / platform failure / still pending');

reply = () => ({ status: 200, body: { platforms: { youtube: { success: true, post_url: 'u', platform_post_id: 'v1',
    post_metrics: { views: 120, likes: 9, comments: 2, watch_time_minutes: 31, average_view_duration_seconds: 14 } } } } });
const a = await UP.postAnalytics('up:pub-1', 'youtube');
assert.deepEqual(a.metrics, { views: 120, likes: 9, comments: 2, estimatedMinutesWatched: 31, averageViewDuration: 14 });
assert.equal(a.postUrl, 'u');
const ig = UP.normaliseMetrics('instagram', { views: 50, likes: 4, comments: 1, saves: 2, shares: 3, reach: 40 });
assert.equal(ig.saved, 2); assert.equal(ig.total_interactions, 10);
reply = () => ({ status: 200, body: { platforms: {} } });
assert.equal(await UP.postAnalytics('up:x', 'instagram'), null);
ok('analytics: mapped onto the keys the Planner already reads');

console.log(`\n${n} checks passed`);
