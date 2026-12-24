'use strict';

// Optional operator-defined daily soft limits. Provider APIs do not expose a
// portable account-wide quota endpoint, so alerts are only enabled when a
// deployment supplies its own limits. Redis keeps counts shared by workers.
function limitFor(provider, kind, env = process.env) {
    const key = `AI_${String(provider).toUpperCase()}_DAILY_${kind}_LIMIT`;
    const value = Number(env[key]);
    return Number.isFinite(value) && value > 0 ? value : null;
}

async function increment(provider, kind, amount = 1, env = process.env) {
    const limit = limitFor(provider, kind, env);
    if (!limit) return { enabled: false };
    const day = new Date().toISOString().slice(0, 10);
    const key = `ai:usage:${String(provider).toLowerCase()}:${kind.toLowerCase()}:${day}`;
    try {
        const { connection } = require('../queue/connection');
        const used = await connection.incrby(key, Math.max(1, Math.round(amount)));
        if (used === Math.max(1, Math.round(amount))) await connection.expire(key, 3 * 24 * 60 * 60);
        if (used / limit >= 0.8) {
            const alertKey = `${key}:80pct-alert`;
            const first = await connection.set(alertKey, '1', 'EX', 3 * 24 * 60 * 60, 'NX');
            if (first === 'OK') console.warn(`[AI quota] ${provider} daily ${kind.toLowerCase()} soft limit reached ${Math.floor((used / limit) * 100)}% (${used}/${limit}).`);
        }
        return { enabled: true, used, limit };
    } catch (error) {
        console.warn(`[AI quota] Could not record ${provider} ${kind.toLowerCase()} usage: ${error.message}`);
        return { enabled: true, recorded: false };
    }
}

async function recordAIRequest(provider) {
    return increment(provider, 'REQUESTS', 1);
}

async function recordAITokens(provider, totalTokens) {
    const count = Number(totalTokens);
    if (!Number.isFinite(count) || count <= 0) return { enabled: false };
    return increment(provider, 'TOKENS', count);
}

module.exports = { limitFor, increment, recordAIRequest, recordAITokens };
