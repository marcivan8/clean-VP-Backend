// ===== index.js =====
const Sentry = require('@sentry/node');

// Must be initialised before any other require so Sentry can instrument them.
// SENTRY_DSN is set in Railway environment variables — no-op when absent.
if (process.env.SENTRY_DSN) {
    Sentry.init({
        dsn: process.env.SENTRY_DSN,
        environment: process.env.NODE_ENV || 'development',
        tracesSampleRate: 0.1,
    });
}

// Railway private networking uses an IPv6 WireGuard mesh (*.railway.internal).
// Node.js defaults to ipv4first on many OSes, which fails to resolve internal hostnames.
const dns = require('node:dns');
if (typeof dns.setDefaultResultOrder === 'function') {
    dns.setDefaultResultOrder('ipv6first');
}

const express    = require('express');
const cors       = require('cors');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');
const {
  createGeneralApiLimiter,
  createRateLimitIdentityMiddleware,
  rateLimitKey,
} = require('./middleware/requestRateLimits');
const path       = require('path');
const fs         = require('fs');
const { execSync } = require('child_process');
require('dotenv').config();
// R177: Langfuse tracing of every AI call (isolated provider; Sentry keeps its own).
// After dotenv so the keys are read, before any route can make a model call.
require('./services/tracing/langfuse').initTracing();

const app = express();
// Railway injects PORT dynamically — process.env.PORT is authoritative
const port = process.env.PORT || 3000;

// ── Proxy trust ───────────────────────────────────────────────────────────────
// Required when running behind Railway / any reverse-proxy that sets
// X-Forwarded-For. Without this, express-rate-limit throws
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request.
// '1' means trust the first proxy hop (the Railway load-balancer).
app.set('trust proxy', 1);

const { canonicalHost } = require('./middleware/canonicalHost');
app.use(canonicalHost); // vibedstudio.com forwards to www.vibedstudio.com

// ── ffmpeg-static startup verification ────────────────────────────────────────
// Catch broken binaries early so the issue shows in Railway build/deploy logs
let ffmpegVersion = null;
try {
  const ffmpegBin = require('ffmpeg-static');
  const result = execSync(`"${ffmpegBin}" -version 2>&1 | head -1`, { timeout: 5000 }).toString().trim();
  ffmpegVersion = result;
  console.log(`✅ ffmpeg-static ready: ${result}`);
} catch (err) {
  console.error(`❌ ffmpeg-static failed to load: ${err.message}`);
  // Non-fatal: the server still starts, but audio/video routes will fail
}

// ── Security headers ─────────────────────────────────────────────────────────
//
// Stock-media provider CDNs. A stock clip is previewed, scrubbed and
// thumbnailed DIRECTLY from the provider before the user imports it — nothing
// is proxied through us at that stage — so every provider wired into
// services/ needs its hosts here or the browser blocks the lot:
// "Loading the image '<URL>' violates the following Content Security Policy
// directive: img-src ...". The search succeeds, the API key is fine, and the
// panel shows nothing, which reads as "the provider doesn't work".
//
// ONE list for img and media, so adding a provider is a single edit. A new
// provider in services/ must be added here in the same change.
const STOCK_MEDIA_HOSTS = [
    'https://*.pexels.com',     // images.pexels.com, videos.pexels.com
    'https://*.vecteezy.com',   // static.vecteezy.com and its download hosts
];

app.use(helmet({
  // Allow cross-origin loads for media served from /uploads and GCS signed URLs.
  // Setting the header explicitly (cross-origin) is safer than disabling it (false).
  crossOriginResourcePolicy: { policy: 'cross-origin' },

  contentSecurityPolicy: {
    directives: {
      defaultSrc:              ["'self'"],
      // Allow self, PostHog asset CDNs, and inline scripts/hashes if needed
      // MediaPipe Tasks Vision compiles its locally hosted WASM runtime.
      // wasm-unsafe-eval permits WebAssembly compilation without enabling
      // unsafe-eval for JavaScript.
      scriptSrc:               ["'self'", "'wasm-unsafe-eval'", "https://*.posthog.com", "https://*.i.posthog.com", "https://eu-assets.i.posthog.com", "https://us-assets.i.posthog.com"],
      // Editor fonts come from Bunny Fonts (EU), not Google Fonts.
      styleSrc:                ["'self'", "'unsafe-inline'", "https://fonts.bunny.net"],
      fontSrc:                 ["'self'", "https://fonts.bunny.net"],
      imgSrc:                  ["'self'", "data:", "blob:", "https://storage.googleapis.com", "https://tiles.openfreemap.org", "https://*.posthog.com", "https://*.i.posthog.com", ...STOCK_MEDIA_HOSTS],
      // Stock clips are previewed and scrubbed straight from the provider's
      // CDN before anything is imported, so the same hosts have to be allowed
      // for media as for images — a thumbnail that loads over a <video> that
      // does not is a worse failure than neither working.
      mediaSrc:                ["'self'", "blob:", "https://storage.googleapis.com", ...STOCK_MEDIA_HOSTS],
      connectSrc: [
        "'self'",
        "https://*.supabase.co",
        "wss://*.supabase.co",
        "https://storage.googleapis.com",
        // Market map (R102): OpenFreeMap style, vector tiles, glyphs and sprites.
        "https://tiles.openfreemap.org",
        // Sentry error reporting — both ingest domains (EU + global)
        "https://*.ingest.sentry.io",
        "https://*.ingest.de.sentry.io",
        // PostHog product analytics (EU cloud), only after consent
        "https://eu.i.posthog.com",
        "https://eu-assets.i.posthog.com",
        // PostHog analytics and session replay (EU + US + assets)
        "https://*.posthog.com",
        "https://*.i.posthog.com",
        "https://eu.i.posthog.com",
        "https://eu-assets.i.posthog.com",
        "https://us.i.posthog.com",
        "https://us-assets.i.posthog.com",
        ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL] : []),
      ],
      // blob: is required for Web Workers created by Vite/Revideo at runtime.
      // Without worker-src the browser falls back to script-src, which doesn't
      // include blob:, and blocks every worker with a CSP violation.
      workerSrc:               ["'self'", "blob:"],
      objectSrc:               ["'none'"],
      frameSrc:                ["'self'", "https://*.iubenda.com"],
      baseUri:                 ["'self'"],
      upgradeInsecureRequests: [],
    },
  },

  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}));

// ── CORS ─────────────────────────────────────────────────────────────────────
// The SPA is served by this same app, so its own origin must always pass:
// Vite's <script type="module" crossorigin> and <link crossorigin> send an
// Origin header even for same-origin assets. Before this, the allowlist was
// only FRONTEND_URL/PUBLIC_URL, compared as exact strings; once NODE_ENV was
// set to production (2026-11-27) a missing FRONTEND_URL or a www/apex or
// trailing-slash mismatch made every /assets/* request a 500 and the site
// rendered blank. Configured URLs now also allow their www/apex twin, and a
// refused origin is just denied CORS headers (callback(null, false)), never
// an error, so a bad origin can no longer 500 a file the page needs.
const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:3000'];
function originVariants(url) {
  try {
    const u = new URL(String(url).trim());
    const host = u.host.startsWith('www.') ? u.host.slice(4) : u.host;
    return [`${u.protocol}//${host}`, `${u.protocol}//www.${host}`];
  } catch { return []; }
}
const allowedOrigins = process.env.NODE_ENV === 'production'
  ? [...new Set([process.env.FRONTEND_URL, process.env.PUBLIC_URL].filter(Boolean).flatMap(originVariants))]
  : DEV_ORIGINS;

function isSameOrigin(req, origin) {
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return !!host && new URL(origin).host === String(host).split(',')[0].trim();
  } catch { return false; }
}

const corsBase = {
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  // X-Session-Id carries the anonymous session (client/src/utils/authFetch.js)
  // and X-Vibed-Run-Id groups one Auto run's requests into a single billable
  // AI operation (middleware/usageGate.js, R148). X-Vibed-Agent-Run/-Step only
  // file an agent run's AI calls under its Langfuse trace (R176b). All must be listed: a JSON
  // POST already triggers a preflight, and a custom header missing from this
  // list makes the browser block the whole request, not just drop the header.
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Session-Id', 'X-Vibed-Run-Id', 'X-Vibed-Agent-Run', 'X-Vibed-Agent-Step'],
  exposedHeaders: ['Content-Length', 'Content-Type', 'X-Export-Filename', 'X-Export-Target'],
  maxAge: 86400,
};

const corsMiddleware = cors((req, callback) => {
  const origin = req.headers.origin;
  const allowed = !origin || allowedOrigins.includes(origin) || (process.env.NODE_ENV === 'production' && isSameOrigin(req, origin));
  if (!allowed && process.env.NODE_ENV === 'production') console.warn(`[cors] origin '${origin}' not allowed`);
  callback(null, { ...corsBase, origin: allowed });
});
app.use(corsMiddleware);
// Reuse the same configured middleware for preflight — never allow wildcard here.
app.options('*', corsMiddleware);

// ── Rate limiting ─────────────────────────────────────────────────────────────
// General API traffic: per verified user when signed in, otherwise per IP.
// Media READS are not counted: playback issues a range request per seek /
// buffer refill, and a project with many clips crossed 120/min from playback
// alone. A <video> element never retries a 429, it just goes black, and from
// then on every other request from that browser was refused too. These reads
// are already gated by the signed media cookie (services/mediaAccess.js) and
// proxyRoutes.js documents that playback must never be rate-limited.
const isMediaRead = (req) => (req.method === 'GET' || req.method === 'HEAD')
  && (req.path.startsWith('/api/proxy/gcs-media/') || req.path.startsWith('/uploads/'));
const { supabaseAdmin } = require('./config/database');
const rateLimitIdentity = createRateLimitIdentityMiddleware(async token => {
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  return error ? null : data?.user?.id || null;
});
app.use(rateLimitIdentity);
const globalLimiter = createGeneralApiLimiter();
app.use(globalLimiter);

// AI routes: 15 req/min (GPT-4o calls cost money)
const aiLimiter = rateLimit({
  windowMs: 60_000, max: 15,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'AI rate limit reached. Please wait before sending more requests.' }
});

// Keep each AI surface in its own budget. These used to share aiLimiter, so
// background brain polling could consume the same 15 requests as motion plans.
const brainAiLimiter = rateLimit({
  windowMs: 60_000, max: 15,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'AI rate limit reached. Please wait before sending more requests.' }
});
const motionAiLimiter = rateLimit({
  windowMs: 60_000, max: 15,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'AI rate limit reached. Please wait before sending more requests.' }
});
// Queuing per-asset analysis makes no model call itself (it enqueues a BullMQ
// job; the worker runs one at a time, R24). It used to share brainAiLimiter's
// 15/min with /analyze, so a 25-file import was refused past the 15th file and
// starved the assistant for a minute. Own budget, sized for a large batch.
const assetQueueLimiter = rateLimit({
  windowMs: 60_000, max: 60,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Too many uploads queued for analysis at once. Retrying shortly.' }
});
const motionLookupLimiter = rateLimit({
  windowMs: 60_000, max: 60,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Motion lookup rate limit reached. Please wait a moment.' }
});

// Heavy compute: 5 req/min (FFmpeg / headless Chrome)
const renderLimiter = rateLimit({
  windowMs: 60_000, max: 5,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Render rate limit reached. Please wait before starting another render.' }
});

// Upload + transcribe: 10 req/min
const uploadLimiter = rateLimit({
  windowMs: 60_000, max: 10,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Upload rate limit reached. Please wait a moment.' }
});

// Auth routes: 20 attempts per 15 min per IP, counting only failures.
// Prevents brute-force against profile creation and token-based endpoints.
const authLimiter = rateLimit({
  windowMs: 15 * 60_000, max: 20,
  standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
});

// Interview/podcast smart-editing routes: same class of heavy compute as
// renderLimiter above (ffmpeg frame extraction/decode, GPT-4o Vision calls —
// virtual-multicam, organize-clips, refine-cut-frames, split-speakers, etc.)
// but previously ran on only the generic 120/min global limiter, unlike
// /api/render and /api/audio. One authenticated user hammering these could
// reproduce the exact memory pressure this session's OOM fixes (see CLAUDE.md
// R24) just addressed.
const interviewLimiter = rateLimit({
  windowMs: 60_000, max: 5,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Rate limit reached for interview/editing actions. Please wait before trying again.' }
});

// Waveform extraction: more generous than interviewLimiter on purpose — unlike
// the routes above, this fires AUTOMATICALLY (client's usePeaks hook) once per
// asset whenever a proxy loads, and again on retry after a failure. A 5-asset
// upload can legitimately trigger this several times in quick succession; a
// tight limiter here would 429 normal multi-file uploads, not just abuse.
const waveformLimiter = rateLimit({
  windowMs: 60_000, max: 30,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Waveform extraction rate limit reached. Please wait a moment.' }
});

// ── Stripe webhook — MUST stay ABOVE the body parser below ───────────────────
// Stripe's constructEvent verifies a signature over the exact request bytes.
// body-parser sets `req._body = true` once it has parsed, and express.raw()
// returns early when it sees that flag — so a route-level raw parser on a router
// mounted after the global express.json() below is a SILENT no-op: req.body
// arrives as a parsed object and the signature can never verify. That was the
// state of the Polar webhook this replaced. Do not move this line down.
app.post('/api/stripe/webhook',
  express.raw({ type: 'application/json' }),
  require('./routes/stripeWebhook').webhookHandler);

// Body parsing middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Request logging middleware
app.use((req, res, next) => {
  console.log(`📨 ${new Date().toISOString()} - ${req.method} ${req.path}`);
  if (req.headers.authorization) {
    console.log('   Auth: Present');
  }
  next();
});

// Static files for uploads
// Local storage files. Same access rule as /api/proxy/gcs-media: a user's
// files only for that user (media cookie), shared library folders for anyone.
// This used to serve the whole folder (temp uploads under their original
// names included) to anyone.
app.use('/uploads',
  require('./services/mediaAccess').requireMediaAccess(req => decodeURIComponent(req.path), { localUploads: true }),
  express.static(path.join(__dirname, 'uploads')));

// Import routes - ONLY auth and analyze (no payment routes)
let authRoutes, analyzeRoutes, exportRoutes, audioRoutes;

try {
  authRoutes = require('./routes/auth');
  console.log('✅ Auth routes loaded');
} catch (e) {
  console.error('❌ Failed to load auth routes:', e.message);
  authRoutes = express.Router();
}

try {
  analyzeRoutes = require('./routes/analyzeRoutes');
  console.log('✅ Analyze routes loaded');
} catch (e) {
  console.error('❌ Failed to load analyze routes:', e.message);
  analyzeRoutes = express.Router();
}

try {
  exportRoutes = require('./routes/exportRoutes');
  console.log('✅ Export routes loaded');
} catch (e) {
  console.error('❌ Failed to load export routes:', e.message);
  exportRoutes = express.Router();
}

try {
  audioRoutes = require('./routes/audioRoutes');
  console.log('✅ Audio routes loaded');
} catch (e) {
  console.error('❌ Failed to load audio routes:', e.message);
  audioRoutes = express.Router();
}

// Health check endpoint — used by Railway for zero-downtime deploys
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    port: port,
    version: '2.0.0',
    services: {
      ffmpeg: !!ffmpegVersion,
      openai: !!process.env.OPENAI_API_KEY,
    }
  });
});

// Test endpoint for analyze
app.get('/api/analyze/test', (req, res) => {
  res.json({
    message: 'Analyze endpoint is reachable',
    timestamp: new Date().toISOString()
  });
});

// Mount API routes — rate limiters applied to expensive endpoints
// R176b: which agent run/step a request belongs to, for Langfuse tracing only.
app.use(require('./services/tracing/runContext').agentRunContext);
// R180: a run step past its AI-call budget is refused before it reaches any AI route.
app.use(require('./services/agentRunBudget').runBudgetGuard(require('./services/tracing/runContext').readContext));
app.use('/api/agent-runs', require('./routes/agentRunRoutes')); // Agent runs: goal, steps, approvals (owner only)
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/email', authLimiter, require('./routes/emailRoutes')); // Unsubscribe links
// Publishing destinations. authLimiter counts only FAILED requests, which is
// the right shape here: the thing worth throttling is someone brute forcing an
// OAuth state signature against the callback, and normal connecting never
// trips it. R149.
app.use('/api/social', authLimiter, require('./routes/socialRoutes'));
// VIBED Market account roles + Trust desk gate (R100). Cheap reads, covered
// by the global limiter; the role write is a single row and final.
// Hidden until the market runs on real data (R102): with MARKET_ENABLED unset
// the routes do not exist (404), matching the client switch.
if (process.env.MARKET_ENABLED === 'true') {
  app.use('/api/market', require('./routes/marketRoutes'));
}
app.use('/api/analyze', uploadLimiter, analyzeRoutes);
app.use('/api/v2/analyze', uploadLimiter, analyzeRoutes);
app.use('/analyze', uploadLimiter, analyzeRoutes);          // legacy/proxy
app.use('/api/render', renderLimiter, exportRoutes);        // FFmpeg export
app.use('/api/audio', uploadLimiter, audioRoutes);          // audio processing
app.use('/api/filler', uploadLimiter, audioRoutes);         // alias: /api/filler/detect → /api/audio/filler/detect
app.use('/api/silence', require('./routes/silenceRoutes'));
app.use('/api/ai', aiLimiter, require('./routes/aiRoutes')); // GPT-4o — expensive
const brainRoutes = require('./server/routes/brainRoutes');
app.use('/api/brain', (req, res, next) => {
  // Read-only status/profile routes and lightweight feedback never call a
  // model; they must not spend the budget needed by /analyze and /command.
  const routePath = req.originalUrl.split('?')[0].replace(/^\/api\/brain(?=\/|$)/, '') || '/';
  const cheap = req.method === 'GET'
    || routePath === '/feedback'
    || routePath === '/observe-command'
    || (req.method === 'DELETE' && routePath === '/profile/reset');
  if (cheap) return next();
  if (req.method === 'POST' && routePath === '/analyze-asset') return assetQueueLimiter(req, res, next);
  return brainAiLimiter(req, res, next);
}, brainRoutes);
app.use('/api/motion', (req, res, next) => {
  // Technique ranking is a bounded local knowledge-base lookup, not a model
  // call. It has its own generous limit and cannot starve scene planning.
  const routePath = req.originalUrl.split('?')[0].replace(/^\/api\/motion(?=\/|$)/, '') || '/';
  if (routePath === '/techniques') return motionLookupLimiter(req, res, next);
  return motionAiLimiter(req, res, next);
}, require('./server/routes/motionRoutes')); // R92: LLM-written motion (rules fallback)
app.use('/api/effects', require('./routes/effectsRoutes'));
// NOTE: uploadLimiter is NOT applied router-wide here — it would also throttle
// GET /api/proxy/gcs-media/*, the read-heavy route that streams video/audio/
// waveform data during normal playback (range requests, seeking, HLS segments).
// At 10 req/min that endpoint gets rate-limited within seconds of pressing play,
// producing 429s on proxy.mp4 mid-playback. proxyRoutes.js applies uploadLimiter
// itself, scoped only to the actual upload/generate POST endpoints.
app.use('/api/proxy', require('./routes/proxyRoutes'));
// app.use('/api/presets', require('./routes/presetRoutes'));  // OLD — superseded by asset engine
app.use('/api/presets', require('./server/routes/presetRoutes')); // Asset Engine: presets CRUD + execute
app.use('/api/jobs', require('./routes/jobRoutes')); // Job Queue SSE monitoring
app.use('/api/session', require('./routes/sessionRoutes')); // Anonymous sessions
app.use('/api/captions', require('./routes/captionRoutes')); // Caption generation
app.use('/api/admin',   require('./routes/adminRoutes'));   // Temp admin ops (remove after use)
app.use('/api/health',  require('./routes/dataHealthRoutes')); // Dependency-table row counts (admin-secret gated)
app.use('/api/stripe',   require('./routes/stripeWebhook').router);  // Stripe billing: status, cancel, reactivate, portal
app.use('/api/checkout', require('./routes/stripeWebhook').router);  // alias: /api/checkout/create
app.use('/api/projects',   require('./routes/projectRoutes'));   // Project thumbnail upload
app.use('/api/assets', uploadLimiter, require('./routes/mediaAssetRoutes')); // User image assets for timeline and chat
app.use('/api/interview', interviewLimiter, require('./routes/interviewRoutes')); // Interview/podcast smart editing
app.use('/api/vision', interviewLimiter, require('./routes/objectIntelligenceRoutes')); // R67 — Object Intelligence (SAM2 speaker/background separation)
app.use('/api/waveform',  waveformLimiter,  require('./routes/waveformRoutes'));  // Waveform peak data extraction
app.use('/api/favorites', require('./routes/favoritesRoutes')); // User favorites: SFX/LUT assets + transition types

// ── Creative Asset Intelligence System ────────────────────────────────────────
app.use('/api/luts',   require('./server/routes/lutRoutes'));          // LUT library + CSS preview
app.use('/api/audio',  require('./server/routes/audioEngineRoutes'));  // Asset search + recommendations
app.use('/api/stickers', require('./server/routes/stickerRoutes'));  // R97: icon/emoji library search
app.use('/api/audio',  require('./server/routes/audioExportRoutes')); // Audio-only export (mp3/wav/aac/m4a)
app.use('/api/stock',  require('./routes/stockMediaRoutes'));        // Pexels stock media provider (Level 1)
// NOTE: /api/presets is already mounted above (line 241). The new server/routes/presetRoutes.js
// extends it — update the require() path when the old routes/presetRoutes.js is retired.

// API documentation endpoint
app.get('/api', (req, res) => {
  res.json({
    message: 'Viral Pilot API v2',
    version: '2.0.0',
    status: 'running',
    endpoints: {
      health: 'GET /health',
      test: 'GET /api/analyze/test',
      analyze: 'POST /api/analyze',
      auth: 'POST /api/auth/profile',
      usage: 'GET /api/auth/usage'
    }
  });
});

// ── Serve React Frontend (Production) ─────────────────────────────────────────
// Serve static files from the React build.
// index.html is served with no-cache so browsers always fetch a fresh copy after
// a redeploy — hashed asset filenames (JS/CSS) are safe to cache long-term.
const clientBuildPath = path.join(__dirname, 'client', 'dist');
const clientAssetsPath = path.join(clientBuildPath, 'assets');
app.use(express.static(clientBuildPath, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  },
}));

// Fallback for hashed assets in /assets/ that were invalidated by a new deployment.
// When a new build deploys, old chunk hashes are purged. If a client's browser
// requests an old stylesheet (e.g. index-<oldHash>.css), serve the current version
// of that stylesheet (e.g. index-<newHash>.css) as text/css so the browser never
// rejects it with a MIME type mismatch error ('application/json' vs 'text/css').
app.get('/assets/:filename', (req, res, next) => {
  const { filename } = req.params;

  if (filename.endsWith('.css')) {
    // Try to find the current build's CSS file with the same prefix (e.g. index-*, HomePage-*, IDELayout-*)
    const match = filename.match(/^([a-zA-Z0-9_\-]+?)-[a-zA-Z0-9_\-]+\.css$/);
    if (match && fs.existsSync(clientAssetsPath)) {
      const prefix = match[1];
      try {
        const files = fs.readdirSync(clientAssetsPath);
        const currentCss = files.find(f => f.startsWith(`${prefix}-`) && f.endsWith('.css'));
        if (currentCss) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          return res.type('text/css').sendFile(path.join(clientAssetsPath, currentCss));
        }
      } catch (err) {
        console.warn(`[assets] Failed to resolve stale CSS fallback for ${filename}:`, err.message);
      }
    }
    // If not found, return 404 with text/css so strict MIME checking never fails
    return res.status(404).type('text/css').send('/* 404: stylesheet not found */');
  }

  if (filename.endsWith('.js') || filename.endsWith('.mjs')) {
    return res.status(404).type('application/javascript').send('/* 404: script not found */');
  }

  if (filename.endsWith('.map')) {
    return res.status(404).type('application/json').send('{}');
  }

  return res.status(404).type('text/plain').send('Asset not found');
});

// Catch-all route for React client-side routing.
// Must be placed AFTER all API routes but BEFORE the 404 handler.
app.get('*', (req, res, next) => {
  // API and upload paths that missed their route → real 404, not the SPA shell.
  if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
    return next();
  }

  // Static asset requests (JS, CSS, images, fonts, source maps…) that weren't
  // found by express.static() must NOT fall through to index.html or the JSON 404 handler.
  if (/\.(js|css|map|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot|webp|webm|mp4)$/.test(req.path)) {
    if (req.path.endsWith('.css')) {
      return res.status(404).type('text/css').send('/* 404: stylesheet not found */');
    }
    if (req.path.endsWith('.js') || req.path.endsWith('.mjs')) {
      return res.status(404).type('application/javascript').send('/* 404: script not found */');
    }
    return res.status(404).type('text/plain').send('Asset not found');
  }

  const indexPath = path.join(clientBuildPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(indexPath);
  } else {
    next(); // Fall through to 404 if frontend hasn't been built
  }
});

// 404 handler (API only, since frontend is caught above)
app.use((req, res) => {
  console.log(`❌ 404 - Route not found: ${req.method} ${req.path}`);
  res.status(404).json({
    error: 'Route not found',
    path: req.path,
    method: req.method
  });
});

// Sentry error handler — must be registered before any other error middleware.
if (process.env.SENTRY_DSN) {
    Sentry.setupExpressErrorHandler(app);
}

// Error handler
app.use((err, req, res, next) => {
  console.error('💥 Error:', err.message);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error'
  });
});

// Only bind a port when the file is run directly (node index.js / npm start).
// When required by tests, supertest creates its own ephemeral server,
// so we must not call app.listen() — it causes EADDRINUSE across test workers.
if (require.main === module) {
  const server = app.listen(port, '0.0.0.0', async () => {
    console.log(`
╔═══════════════════════════════════════════════╗
║                                               ║
║      🚀 Viral Pilot Backend Server v2.0      ║
║           (Simplified - No Payments)          ║
║                                               ║
╠═══════════════════════════════════════════════╣
║  Status:     Running                          ║
║  Port:       ${port}                            ║
║  Mode:       ${process.env.NODE_ENV || 'development'}                   ║
║  API URL:    http://localhost:${port}/api        ║
║  Health:     http://localhost:${port}/health     ║
╚═══════════════════════════════════════════════╝
    `);

    // Start daily cleanup job
    const runCleanup = require('./scripts/cleanup');
    runCleanup();
    setInterval(runCleanup, 24 * 60 * 60 * 1000);

    // Daily project retention (privacy policy: Free 7 days, Creator 30 days,
    // Pro while subscribed; one reminder email 24 h before). Production only.
    try {
      require('./services/retentionScheduler').startRetentionSchedule();
    } catch (err) {
      console.error('[retention] schedule unavailable:', err.message);
    }

    // One reminder email two days before a free trial ends (R188). Production
    // only; TRIAL_REMINDER_JOB=off disables it.
    try {
      require('./services/trialReminderScheduler').startTrialReminderSchedule();
    } catch (err) {
      console.error('[trial-reminder] schedule unavailable:', err.message);
    }

    // Report whether the tables our features read from actually contain data.
    // Four separate CLAUDE.md rules (R12/R21/R37/R38) describe the same bug
    // class — a silently empty table looking exactly like a working feature —
    // and every one of them was found by a human reading code rather than by
    // anything the system reported. This makes the cheap version of that check
    // automatic. Fire-and-forget: it must never delay or fail startup, so it is
    // deliberately not awaited and swallows its own errors.
    try {
      require('./services/DataHealthProbe').logDataHealth();
    } catch (err) {
      console.error('[DataHealth] probe unavailable (non-critical):', err.message);
    }

    // When using local storage (no GCS), web + worker must share a filesystem.
    const storageConfig = require('./config/storage');
    if (storageConfig.useLocalStorage || !storageConfig.bucket || process.env.WORKER_INLINE === 'true') {
      console.log('👷 Starting inline workers (local storage mode — no GCS configured)...');
      console.log('   ⚠️  If you have a separate Railway worker service, shut it down — it cannot access local files.');
      require('./worker');
    }
  });
}

module.exports = app;
