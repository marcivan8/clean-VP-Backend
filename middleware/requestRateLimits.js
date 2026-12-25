'use strict';

const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');

const USER_CACHE_TTL_MS = 60_000;
const MAX_CACHED_TOKENS = 10_000;
const verifiedTokens = new Map();

function bearerToken(req) {
    const match = String(req.headers?.authorization || '').match(/^Bearer\s+([^\s]+)$/i);
    return match?.[1] || null;
}

function remember(key, entry) {
    verifiedTokens.delete(key);
    verifiedTokens.set(key, entry);
    while (verifiedTokens.size > MAX_CACHED_TOKENS) {
        verifiedTokens.delete(verifiedTokens.keys().next().value);
    }
}

/**
 * Resolve a verified Supabase user once per access token per minute. This runs
 * before the global limiter, so the limiter can use an authenticated identity
 * without trusting an unverified JWT payload. Route auth still runs normally.
 */
function createRateLimitIdentityMiddleware(verifyToken) {
    return async function rateLimitIdentity(req, _res, next) {
        if (!String(req.path || '').startsWith('/api/')) return next();
        const token = bearerToken(req);
        if (!token) return next();
        const tokenKey = crypto.createHash('sha256').update(token).digest('hex');
        const now = Date.now();
        let cached = verifiedTokens.get(tokenKey);
        if (cached?.expiresAt <= now) {
            verifiedTokens.delete(tokenKey);
            cached = null;
        }
        try {
            if (!cached) {
                const pending = Promise.resolve().then(() => verifyToken(token)).then(userId => ({
                    userId: typeof userId === 'string' && userId ? userId : null,
                    expiresAt: Date.now() + USER_CACHE_TTL_MS,
                })).catch(() => ({ userId: null, expiresAt: Date.now() + 5_000 }));
                cached = { pending, expiresAt: now + USER_CACHE_TTL_MS };
                remember(tokenKey, cached);
            }
            if (cached.pending) {
                const resolved = await cached.pending;
                if (verifiedTokens.get(tokenKey) === cached) remember(tokenKey, resolved);
                cached = resolved;
            }
            if (cached.userId) req.rateLimitUserId = cached.userId;
        } catch { /* rate limiting falls back to IP; route auth reports auth errors */ }
        next();
    };
}

function rateLimitKey(req) {
    if (req.rateLimitUserId) return `user:${req.rateLimitUserId}`;
    return `ip:${rateLimit.ipKeyGenerator(req.ip || '127.0.0.1')}`;
}

function skipGeneralApiLimit(req) {
    const pathname = String(req.path || '').split('?')[0];
    if (req.method === 'OPTIONS' || !pathname.startsWith('/api/')) return true;
    if (pathname === '/api/health' || pathname.startsWith('/api/health/')) return true;
    if (pathname === '/api/jobs/status-batch') return true;
    // A <video> never retries a 429: counting media reads turns a busy minute
    // into a black player (R96).
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/proxy/gcs-media/')) return true;
    return (req.method === 'GET' || req.method === 'HEAD')
        && /^\/api\/jobs\/[^/]+\/status$/.test(pathname);
}

function generalApiLimit(req) {
    return req.rateLimitUserId ? 1_500 : 120;
}

function createGeneralApiLimiter() {
    return rateLimit({
        windowMs: 60_000,
        // A verified account can make the ~100 calls involved in loading the
        // editor ten times without being blocked. Anonymous traffic stays at
        // the existing conservative IP limit; expensive routes have their own
        // much smaller limits below.
        limit: generalApiLimit,
        keyGenerator: rateLimitKey,
        standardHeaders: true,
        legacyHeaders: false,
        skip: skipGeneralApiLimit,
        message: { error: 'Too many requests, please slow down.' },
    });
}

module.exports = {
    createGeneralApiLimiter,
    createRateLimitIdentityMiddleware,
    generalApiLimit,
    rateLimitKey,
    skipGeneralApiLimit,
};
