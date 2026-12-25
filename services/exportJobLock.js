'use strict';

const ACTIVE_EXPORT_STATES = new Set(['waiting', 'active', 'delayed', 'waiting-children', 'prioritized', 'paused']);
const LOCK_TTL_SECONDS = 24 * 60 * 60;
const RELEASE_IF_OWNER = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function releaseExportJobLock(redis, key, jobId) {
    if (!key || !jobId) return false;
    return Number(await redis.eval(RELEASE_IF_OWNER, 1, key, String(jobId))) > 0;
}

async function claimExportJobLock({ redis, queue, key, jobId, ttlSeconds = LOCK_TTL_SECONDS }) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const claimed = await redis.set(key, String(jobId), 'EX', ttlSeconds, 'NX');
        if (claimed === 'OK') return { acquired: true };

        const existingJobId = await redis.get(key);
        if (!existingJobId) continue;
        const existingJob = await queue.getJob(existingJobId);
        // The lock is claimed just before Queue.add. If another request lands
        // in that small window, the job is not visible yet; the held key is
        // still a valid in-progress claim, not a stale lock.
        if (!existingJob) return { acquired: false, jobId: existingJobId, state: 'starting' };
        if (existingJob) {
            let state = null;
            try { state = await existingJob.getState(); } catch (_) {}
            if (ACTIVE_EXPORT_STATES.has(state)) return { acquired: false, jobId: existingJobId, state };
        }

        // A completed or removed job left a stale key behind (for example if
        // its worker restarted before the key TTL). Delete only our observed
        // value, then retry SET NX so a concurrent request cannot be erased.
        await releaseExportJobLock(redis, key, existingJobId);
    }
    return { acquired: false, jobId: await redis.get(key), state: 'starting' };
}

module.exports = { ACTIVE_EXPORT_STATES, LOCK_TTL_SECONDS, claimExportJobLock, releaseExportJobLock };
