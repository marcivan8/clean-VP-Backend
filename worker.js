require('dotenv').config();
// R177: AI calls made by a job are traced as one unit per job (no model call, no trace).
const { initTracing, runWithTraceContext } = require('./services/tracing/langfuse');
initTracing();
const traced = (queueName, processor) => (job, ...rest) => runWithTraceContext({
    feature: `job/${queueName}`,
    userId: job?.data?.userId || null,
    sessionId: typeof job?.data?.projectId === 'string' ? job.data.projectId : null,
    input: { queue: queueName, jobId: job?.id, name: job?.name },
}, () => processor(job, ...rest));
const { Worker } = require('bullmq');
const { queue: socialQueue } = require('./services/social/publicationQueue');
const { connection } = require('./queue/connection');
const { releaseExportJobLock } = require('./services/exportJobLock');
// R98: per-worker concurrency comes from env (defaults = the old hard-coded
// values). See queue/workerConcurrency.js for what is safe to raise.
const { resolveAllConcurrency } = require('./queue/workerConcurrency');
const CONCURRENCY = resolveAllConcurrency();

// Import job handlers
const processVideoJob    = require('./jobs/videoProcessor');
const processAudioJob    = require('./jobs/audioProcessor');
const processAnalysisJob = require('./jobs/analysisProcessor');
const processExportJob   = require('./jobs/exportProcessor');
const processObjectSegmentationJob = require('./jobs/objectSegmentationProcessor'); // R67
const processSocialPublication = require('./jobs/socialPublicationProcessor');

console.log('👷 Worker service starting...');

// 1. Video Processing Worker (HLS proxy, waveform)
// concurrency: default 1 (was 2; WORKER_CONCURRENCY_VIDEO) — libx264 proxy encoding of raw 4K/1080p phone
// footage is the single heaviest job this process runs, and this worker
// shares a process/memory ceiling with the Express server (see index.js's
// inline `require('./worker')` boot) and with asset-analysis below, which
// now fires in PARALLEL with proxy encoding (not after it — see R21/R24).
// A multi-file upload used to be able to run 2 encodes + 2 vision/audio
// analyses at once; that combination reliably OOMs a small Railway
// instance and takes the whole process down mid-request, which is what
// produced a 502 on an unrelated clip's proxy.mp4 while a batch of 5
// uploads was in flight. See R24.
const videoWorker = new Worker('video-processing', traced('video-processing', processVideoJob), {
    connection,
    concurrency: CONCURRENCY.video, // default 1, see above
    limiter: { max: 10, duration: 60000 }
});

videoWorker.on('completed', job => {
    console.log(`✅ [VideoQueue] Job ${job.id} completed: ${job.name}`);
});
videoWorker.on('failed', (job, err) => {
    console.error(`❌ [VideoQueue] Job ${job.id} failed:`, err.message);
});

// 2. Audio Processing Worker (transcribe, denoise, normalize, beat-detect, silence-detect)
const audioWorker = new Worker('audio-processing', traced('audio-processing', processAudioJob), {
    connection,
    // Keep at 1: each filler-detect job downloads a raw MP4 from GCS, runs
    // FFmpeg audio extraction, then calls OpenAI Whisper. Two concurrent jobs
    // on a Railway 512 MB instance reliably causes OOM → 502 on all in-flight
    // HTTP requests. Running serially keeps memory predictable. Default 1;
    // raise WORKER_CONCURRENCY_AUDIO only on an instance with the memory for it.
    concurrency: CONCURRENCY.audio,
    // 5-minute lock so BullMQ doesn't consider a still-running Whisper call
    // stalled and retry it (which would double memory usage and cause a crash).
    lockDuration: 5 * 60 * 1000,
});

audioWorker.on('completed', job => {
    console.log(`✅ [AudioQueue] Job ${job.id} completed: ${job.name}`);
});
audioWorker.on('failed', (job, err) => {
    console.error(`❌ [AudioQueue] Job ${job.id} failed:`, err.message);
});

// 3. Analysis Processing Worker (Virality)
const analysisWorker = new Worker('analysis-processing', traced('analysis-processing', processAnalysisJob), {
    connection,
    concurrency: CONCURRENCY.analysis,
});

analysisWorker.on('completed', job => {
    console.log(`✅ [AnalysisQueue] Job ${job.id} completed: ${job.name}`);
});
analysisWorker.on('failed', (job, err) => {
    console.error(`❌ [AnalysisQueue] Job ${job.id} failed:`, err.message);
});

// 4. Export Processing Worker (timeline render)
const exportWorker = new Worker('export-processing', traced('export-processing', processExportJob), {
    connection,
    concurrency: CONCURRENCY.export, // default 1: exports are very CPU/disk intensive
});

exportWorker.on('completed', job => {
    console.log(`✅ [ExportQueue] Job ${job.id} completed`);
    if (job?.data?.exportLockKey) {
        void releaseExportJobLock(connection, job.data.exportLockKey, job.id)
            .catch(err => console.warn(`[ExportQueue] Could not release export lock for ${job.id}:`, err.message));
    }
});
exportWorker.on('failed', async (job, err) => {
    console.error(`❌ [ExportQueue] Job ${job.id} failed:`, err.message);
    if (!job?.data?.exportLockKey) return;
    try {
        const state = await job.getState();
        const maxAttempts = Math.max(1, Number(job.opts?.attempts) || 1);
        if (state === 'failed' && Number(job.attemptsMade) >= maxAttempts) {
            await releaseExportJobLock(connection, job.data.exportLockKey, job.id);
        }
    } catch (releaseError) {
        console.warn(`[ExportQueue] Could not release failed export lock for ${job.id}:`, releaseError.message);
    }
});

// 5. Asset Analysis Worker (Editorial Brain — vision + audio classification)
// concurrency: default 2 (WORKER_CONCURRENCY_ANALYSIS) — vision calls are I/O bound (OpenAI API), not CPU bound
//
// DEPLOYMENT NOTE: requires server/brain/media/MediaIntelligencePipeline.js
// and its transitive deps (AudioClassifier, VisualAnalyzer, ContentClassifier,
// server/brain/UserProfileEngine, server/brain/PatternLearner, etc.).
// All of these live in server/brain/ — ensure that directory is committed and
// included in the Docker build context before deploying worker.js changes.
//
// Loaded lazily so a missing module degrades gracefully instead of crashing
// the entire worker process (which would also kill video exports).
let _MediaIntelligencePipeline = null;
try {
    _MediaIntelligencePipeline = require('./server/brain/media/MediaIntelligencePipeline').MediaIntelligencePipeline;
    console.log('✅ [AssetAnalysisQueue] MediaIntelligencePipeline loaded');
} catch (err) {
    console.error('⚠️  [AssetAnalysisQueue] MediaIntelligencePipeline not available — asset analysis jobs will fail gracefully:', err.message);
}

// concurrency: default 1 (was 2; WORKER_CONCURRENCY_ASSET_ANALYSIS) — these jobs now fire the instant a raw upload
// lands on GCS, running CONCURRENTLY with video-processing's proxy encode
// for the same asset (and with every other asset in a multi-file upload).
// Each job downloads the raw file and runs local ffmpeg frame/audio
// extraction before the (I/O-bound) Vision/classification calls, so it
// competes directly with videoWorker for the same memory pool during an
// upload burst. See R24 — this and the videoWorker concurrency drop above
// are the fix for the OOM-driven 502 that surfaced under 5 simultaneous
// uploads.
const assetAnalysisWorker = new Worker('asset-analysis', traced('asset-analysis', async (job) => {
    if (!_MediaIntelligencePipeline) {
        throw new Error('MediaIntelligencePipeline not loaded — redeploy with server/brain/ committed');
    }
    const { action, assetId, filePath, projectId, userId, name, imageBase64, isReference, query, range } = job.data;
    const pipeline = new _MediaIntelligencePipeline();
    if (action === 'locate-visual-target') {
        return await pipeline.locateVisualTarget(assetId, filePath, query, range, job);
    }
    // imageBase64 present -> a still image queued from IDELayout.jsx's image
    // upload branch (no GCS path, no proxy/transcription pipeline needed).
    // See MediaIntelligencePipeline.analyzeImageAsset()'s doc comment for why
    // images never reached this worker before now.
    if (imageBase64) {
        await pipeline.analyzeImageAsset(assetId, imageBase64, projectId, userId, name || null, isReference === true);
    } else {
        await pipeline.analyzeAsset(assetId, filePath, projectId, userId, name || null, isReference === true);
    }
}), { connection, concurrency: CONCURRENCY.assetAnalysis });

assetAnalysisWorker.on('completed', job => {
    console.log(`✅ [AssetAnalysisQueue] Job ${job.id} completed`);
});
assetAnalysisWorker.on('failed', (job, err) => {
    console.error(`❌ [AssetAnalysisQueue] Job ${job.id} failed:`, err.message);
});

// 6. Asset Embedding Worker (Creative Asset Intelligence — vector embeddings)
// concurrency: default 3 (WORKER_CONCURRENCY_EMBEDDING) — embedding calls are I/O bound (OpenAI text-embedding-3-small)
//
// DEPLOYMENT NOTE: requires server/audio-engine/embeddings/EmbeddingWorker.js
// and its transitive deps. Same server/ directory constraint as worker 5 above.
let embeddingWorker = null;
try {
    const { createEmbeddingWorker } = require('./server/audio-engine/embeddings/EmbeddingWorker.js');
    embeddingWorker = createEmbeddingWorker({ concurrency: CONCURRENCY.embedding });
    console.log('✅ [EmbeddingQueue] EmbeddingWorker loaded');

    embeddingWorker.on('completed', job => {
        console.log(`✅ [EmbeddingQueue] Job ${job.id} completed (${job.data?.assetId || (job.data?.batchAssetIds?.length ?? 0) + ' batch' || 'seed-all'})`);
    });
    embeddingWorker.on('failed', (job, err) => {
        console.error(`❌ [EmbeddingQueue] Job ${job.id} failed:`, err.message);
    });
} catch (err) {
    console.error('⚠️  [EmbeddingQueue] EmbeddingWorker not available — embedding jobs will be skipped:', err.message);
}

// 7. Object Segmentation Worker (R67 — SAM2 speaker/background separation)
// concurrency: default 2 (WORKER_CONCURRENCY_OBJECT_SEGMENTATION) — I/O bound (Replicate API + polling), like analysisWorker,
// not CPU bound. Each job downloads the source once and the SAM2 output once,
// so it competes for bandwidth/disk with videoWorker during an upload burst
// but not for CPU — see R24's reasoning for why that distinction matters on a
// small Railway instance.
const objectSegmentationWorker = new Worker('object-segmentation', traced('object-segmentation', processObjectSegmentationJob), {
    connection,
    concurrency: CONCURRENCY.objectSegmentation,
    // SAM2 video inference can run several minutes; give BullMQ enough lock
    // duration that a still-running job isn't mistaken for stalled and retried
    // (which would double-pay for the same Replicate call — see audioWorker's
    // identical reasoning for Whisper above).
    lockDuration: 10 * 60 * 1000,
});

const socialPublicationWorker = new Worker('social-publishing', traced('social-publishing', processSocialPublication), {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY_SOCIAL) || 2,
    lockDuration: 5 * 60 * 1000,
});
socialPublicationWorker.on('completed', job => console.log(`✅ [SocialQueue] Job ${job.id} completed`));
socialPublicationWorker.on('failed', async (job, err) => {
    console.error(`❌ [SocialQueue] Job ${job?.id} failed:`, err.message);
    if (!job?.data?.publicationId) return;
    try {
        const { supabaseAdmin } = require('./config/database');
        const { error } = await supabaseAdmin.from('social_publications').update({
            status: 'manual_reminder', failure_code: 'WORKER_FAILURE',
            media_url: '', reminder_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }).eq('id', job.data.publicationId).eq('user_id', job.data.userId).in('status', ['scheduled', 'publishing']);
        if (error) console.error('[SocialQueue] Could not store manual fallback:', error.message);
    } catch (updateErr) {
        console.error('[SocialQueue] Manual fallback update failed:', updateErr.message);
    }
});
socialQueue.add('sync-analytics', {}, {
    jobId: 'social-analytics-daily-sync',
    repeat: { every: 24 * 60 * 60 * 1000 },
    removeOnComplete: { age: 7 * 24 * 3600 },
    removeOnFail: { age: 30 * 24 * 3600 },
}).catch(err => console.error('[SocialQueue] Could not schedule daily analytics sync:', err.message));

objectSegmentationWorker.on('completed', job => {
    console.log(`✅ [ObjectSegmentationQueue] Job ${job.id} completed`);
});
objectSegmentationWorker.on('failed', (job, err) => {
    console.error(`❌ [ObjectSegmentationQueue] Job ${job.id} failed:`, err.message);
});

// ── Build heartbeat ──────────────────────────────────────────────────────────
// Publish which build this worker is running so the API can tell whether the
// two deploys are in sync. Without this, a worker left on an old build is
// INVISIBLE: it consumes jobs, completes them, logs success, and quietly does
// the wrong thing. That is precisely how media_assets stayed at 0 rows while
// the asset-analysis queue reported waiting=0 / failed=0 / completed=N — see
// CLAUDE.md R48 and services/buildInfo.js.
//
// Written to Redis (already a hard dependency here) rather than Postgres, so a
// DB outage can't make the worker look dead. TTL is 90s against a 30s refresh:
// a missing key means "not running", not "never deployed".
const { getBuildId, WORKER_CAPABILITY_VERSION } = require('./services/buildInfo');

// R98: one key PER WORKER INSTANCE, so running several replicas doesn't let a
// healthy copy hide a stale one (with a single shared key, the last writer
// won). The legacy shared key is still written so an API deployed before R98
// keeps seeing a worker — the API and the worker deploy separately (R48).
const os = require('os');
const { HEARTBEAT_KEY, HEARTBEAT_INSTANCE_PREFIX, workerInstanceId } = require('./services/buildInfo');
const INSTANCE_ID          = workerInstanceId();
const INSTANCE_KEY         = HEARTBEAT_INSTANCE_PREFIX + INSTANCE_ID;
const HEARTBEAT_TTL_SEC    = 90;
const HEARTBEAT_PERIOD_MS  = 30_000;
const WORKER_STARTED_AT    = new Date().toISOString();

async function publishHeartbeat() {
    try {
        const payload = JSON.stringify({
            instanceId:         INSTANCE_ID,
            buildId:            getBuildId(),
            capabilityVersion:  WORKER_CAPABILITY_VERSION,
            startedAt:          WORKER_STARTED_AT,
            lastSeen:           new Date().toISOString(),
            pid:                process.pid,
            host:               os.hostname(),
            nodeEnv:            process.env.NODE_ENV || null,
            concurrency:        CONCURRENCY,
        });
        await connection.set(INSTANCE_KEY, payload, 'EX', HEARTBEAT_TTL_SEC);
        await connection.set(HEARTBEAT_KEY, payload, 'EX', HEARTBEAT_TTL_SEC);
    } catch (err) {
        // Never fatal — a worker that can't publish its heartbeat should still
        // process jobs.
        console.warn('[worker] heartbeat publish failed:', err.message);
    }
}

publishHeartbeat();
const _heartbeatTimer = setInterval(publishHeartbeat, HEARTBEAT_PERIOD_MS);
_heartbeatTimer.unref?.(); // don't keep the process alive on its own account

console.log(
    `👷 Worker service is running and listening to queues. ` +
    `build=${getBuildId()} capability=v${WORKER_CAPABILITY_VERSION} instance=${INSTANCE_ID}`
);
console.log(`👷 Worker concurrency: ${Object.entries(CONCURRENCY).map(([k, v]) => `${k}=${v}`).join(' ')}`);
if (require.main !== module) {
    // Loaded by index.js: these slots share the API server's memory (R24).
    console.log('👷 Worker is running INLINE with the API server — concurrency adds to the API process\'s memory.');
}

// Remove this instance's heartbeat on a clean shutdown so the health probe
// stops counting it right away instead of after the 90s TTL. Standalone only:
// when inline, the API process owns signal handling and must not be cut short.
if (require.main === module) {
    for (const sig of ['SIGTERM', 'SIGINT']) {
        process.once(sig, () => {
            setTimeout(() => process.exit(0), 2000).unref();
            connection.del(INSTANCE_KEY).catch(() => {}).finally(() => process.exit(0));
        });
    }
}
