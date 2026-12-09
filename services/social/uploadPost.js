// services/social/uploadPost.js
// Publishing and per-post analytics through Upload-Post (upload-post.com).
//
// Why this exists: posting to YouTube and Instagram for other people requires
// an app that Google and Meta have reviewed. Upload-Post holds approved apps,
// so VIBED can publish for any user today. Each VIBED user gets one
// Upload-Post "profile"; they link their own YouTube / Instagram accounts on
// Upload-Post's hosted connect page, and every upload names that profile.
//
// Switched on by UPLOAD_POST_API_KEY alone. Without it, the direct OAuth path
// in providers.js / accessToken.js is used exactly as before, so this is a
// swappable transport, not a rewrite.

'use strict';

const BASE = (process.env.UPLOAD_POST_BASE_URL || 'https://api.upload-post.com/api').replace(/\/+$/, '');
const PLATFORMS = ['youtube', 'instagram'];
const REQUEST_PREFIX = 'up:';

function apiKey() { return process.env.UPLOAD_POST_API_KEY || ''; }
function isEnabled() { return Boolean(apiKey()); }
function handles(providerId) { return isEnabled() && PLATFORMS.includes(providerId); }

/** Stable, non-guessable-enough profile name. Upload-Post usernames cannot be renamed. */
function profileName(userId) {
    if (!userId || typeof userId !== 'string') throw new Error('UPLOAD_POST_USER_REQUIRED');
    return `vibed_${userId.replace(/[^a-zA-Z0-9]/g, '')}`;
}

async function call(path, { method = 'GET', json, form, headers = {} } = {}) {
    if (!isEnabled()) throw new Error('UPLOAD_POST_NOT_CONFIGURED');
    const init = { method, headers: { Authorization: `Apikey ${apiKey()}`, ...headers } };
    if (json !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(json);
    } else if (form) {
        init.body = form;
    }
    let response;
    try {
        response = await fetch(`${BASE}${path}`, init);
    } catch (err) {
        throw new Error(`UPLOAD_POST_NETWORK: ${err.message}`.slice(0, 80));
    }
    const body = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, body };
}

/** Creates the user's profile if it does not exist yet. 409 = already there. */
async function ensureProfile(userId) {
    const username = profileName(userId);
    const { status, ok, body } = await call('/uploadposts/users', { method: 'POST', json: { username } });
    if (ok || status === 409) return username;
    if (status === 403) throw new Error('UPLOAD_POST_PROFILE_LIMIT');
    throw new Error(`UPLOAD_POST_PROFILE_FAILED_${status}${body?.message ? '' : ''}`);
}

/** Hosted page where the user links their accounts. Valid ~48h. */
async function connectUrl(userId, { platforms = PLATFORMS, redirectUrl, language } = {}) {
    const username = await ensureProfile(userId);
    const payload = {
        username,
        platforms: platforms.filter(p => PLATFORMS.includes(p)),
        connect_title: 'Connect your accounts to VIBED',
        connect_description: 'Link the accounts VIBED should publish to. You can disconnect at any time.',
    };
    if (redirectUrl) { payload.redirect_url = redirectUrl; payload.redirect_button_text = 'Back to VIBED'; }
    if (process.env.UPLOAD_POST_LOGO_URL) payload.logo_image = process.env.UPLOAD_POST_LOGO_URL;
    if (language && ['en', 'es', 'de', 'fr', 'pt', 'pl', 'tr'].includes(language)) payload.language = language;
    const { ok, status, body } = await call('/uploadposts/users/generate-jwt', { method: 'POST', json: payload });
    if (!ok || !body?.access_url) throw new Error(`UPLOAD_POST_CONNECT_FAILED_${status}`);
    return body.access_url;
}

/**
 * Connections in the same shape accounts.publicAccount() returns, so the
 * client does not need to know which transport is in use.
 */
async function listConnections(userId) {
    const { ok, status, body } = await call(`/uploadposts/users/${encodeURIComponent(profileName(userId))}`);
    if (status === 404) return [];
    if (!ok) throw new Error(`UPLOAD_POST_PROFILE_READ_FAILED_${status}`);
    const social = body?.profile?.social_accounts || {};
    return PLATFORMS.map((provider) => {
        const acc = social[provider];
        if (!acc || typeof acc !== 'object') return null;
        return {
            provider,
            handle: acc.handle || acc.display_name || null,
            connectedAt: null,
            expiresAt: null,
            needsReconnect: Boolean(acc.reauth_required),
            via: 'upload-post',
        };
    }).filter(Boolean);
}

async function disconnect(userId, providerId) {
    const { ok, status } = await call('/uploadposts/users/social', {
        method: 'DELETE', json: { profile_username: profileName(userId), social_platform: providerId },
    });
    return ok || status === 404;
}

/**
 * Starts an async upload and returns the stored post id ("up:<request_id>").
 * The publication id is sent as request_id AND Idempotency-Key, so a retried
 * job can never post the same short twice.
 */
async function publish(publication) {
    if (!publication?.media_url) throw new Error('MEDIA_URL_MISSING');
    if (!handles(publication.provider)) throw new Error('UPLOAD_POST_UNSUPPORTED_PROVIDER');
    const title = String(publication.title || '').slice(0, 100);
    const caption = String(publication.caption || '');
    const form = new FormData();
    form.append('user', profileName(publication.user_id));
    form.append('platform[]', publication.provider);
    form.append('video', publication.media_url);
    form.append('title', title || caption.slice(0, 100) || 'New video');
    form.append('async_upload', 'true');
    form.append('request_id', String(publication.id));
    if (publication.provider === 'youtube') {
        form.append('description', caption.slice(0, 5000));
        form.append('privacyStatus', 'public');
        form.append('categoryId', '22');
    } else {
        form.append('media_type', 'REELS');
        form.append('share_to_feed', 'true');
        form.append('description', caption.slice(0, 2200));
    }
    const { ok, status, body } = await call('/upload', {
        method: 'POST', form, headers: { 'Idempotency-Key': `vibed-${publication.id}` },
    });
    if (status === 429) throw new Error('UPLOAD_POST_MONTHLY_LIMIT');
    if (!ok || body?.success === false) throw new Error(`UPLOAD_POST_UPLOAD_FAILED_${status}`);
    return `${REQUEST_PREFIX}${body.request_id || publication.id}`;
}

function requestIdOf(providerPostId) {
    return typeof providerPostId === 'string' && providerPostId.startsWith(REQUEST_PREFIX)
        ? providerPostId.slice(REQUEST_PREFIX.length) : null;
}

/** pending | done | failed, with the platform's own error when it failed. */
async function uploadStatus(requestId) {
    const { ok, status, body } = await call(`/uploadposts/status?request_id=${encodeURIComponent(requestId)}`);
    if (status === 404) return { state: 'pending' };
    if (!ok) throw new Error(`UPLOAD_POST_STATUS_FAILED_${status}`);
    const s = String(body?.status || '').toLowerCase();
    if (s === 'failed') {
        const msg = (body.results || []).find(r => r && r.success === false)?.message || body.message;
        return { state: 'failed', error: String(msg || 'UPLOAD_POST_PUBLISH_FAILED').slice(0, 80) };
    }
    if (s === 'completed' || body?.completed === true) {
        const failed = (body.results || []).find(r => r && r.success === false);
        if (failed) return { state: 'failed', error: String(failed.message || 'UPLOAD_POST_PUBLISH_FAILED').slice(0, 80) };
        return { state: 'done' };
    }
    return { state: 'pending' };
}

/** Polls until the platform accepted the post (default ~10 min). */
async function waitForPublish(requestId, { attempts = 60, intervalMs = 10_000 } = {}) {
    for (let i = 0; i < attempts; i += 1) {
        const result = await uploadStatus(requestId);
        if (result.state !== 'pending') return result;
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return { state: 'pending' };
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/**
 * Upload-Post's per-post metrics, renamed to the keys analytics.js already
 * stores, so the Planner's performance tab reads them unchanged.
 */
function normaliseMetrics(provider, m = {}) {
    const out = provider === 'youtube' ? {
        views: num(m.views),
        likes: num(m.likes),
        comments: num(m.comments),
        shares: num(m.shares),
        estimatedMinutesWatched: num(m.watch_time_minutes),
        averageViewDuration: num(m.average_view_duration_seconds),
    } : {
        views: num(m.views),
        reach: num(m.reach),
        likes: num(m.likes),
        comments: num(m.comments),
        saved: num(m.saves ?? m.saved),
        shares: num(m.shares),
        reels_skip_rate: num(m.reels_skip_rate),
    };
    if (provider !== 'youtube' && out.likes !== null) {
        out.total_interactions = [out.likes, out.comments, out.saved, out.shares].reduce((a, b) => a + (b || 0), 0);
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null));
}

/** { metrics, postUrl, platformPostId } or null when the platform has nothing yet. */
async function postAnalytics(providerPostId, provider) {
    const requestId = requestIdOf(providerPostId);
    if (!requestId) throw new Error('UPLOAD_POST_ID_INVALID');
    const { ok, status, body } = await call(
        `/uploadposts/post-analytics/${encodeURIComponent(requestId)}?platform=${encodeURIComponent(provider)}`);
    if (!ok) throw new Error(`UPLOAD_POST_ANALYTICS_FAILED_${status}`);
    const entry = body?.platforms?.[provider];
    if (!entry || entry.success === false) {
        if (entry?.post_metrics_error) throw new Error(String(entry.post_metrics_error).slice(0, 80));
        return null;
    }
    return {
        metrics: normaliseMetrics(provider, entry.post_metrics || {}),
        postUrl: entry.post_url || null,
        platformPostId: entry.platform_post_id || null,
    };
}

module.exports = {
    isEnabled, handles, profileName, ensureProfile, connectUrl, listConnections, disconnect,
    publish, requestIdOf, uploadStatus, waitForPublish, normaliseMetrics, postAnalytics, PLATFORMS,
};
