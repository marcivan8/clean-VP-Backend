/**
 * services/AIProvider.js
 *
 * The ONE place an OpenAI-compatible client is constructed.
 *
 * WHY THIS EXISTS: there were 15 separate `new OpenAI({ apiKey: ... })` calls
 * across routes/, controllers/, jobs/ and server/brain/, none of which set a
 * baseURL. Pointing the app at anything other than api.openai.com — a local
 * Ollama in staging, a deterministic mock in CI — meant editing every one of
 * them, and missing one would silently keep calling (and billing) the real API.
 * Same lesson as server/brain/media/analysisStatus.js: a value duplicated
 * across files with no compile-time link between them will drift.
 *
 * ── Providers ────────────────────────────────────────────────────────────────
 *   openai  (default) — the real API. Unchanged behaviour.
 *   groq              — hosted, OpenAI-compatible, genuinely FREE tier for
 *                       chat (open-weight models) AND audio (whisper-large-v3
 *                       is served free). No vision model on the free tier.
 *   gemini            — hosted via Google's OpenAI-compatible endpoint
 *                       (generativelanguage.googleapis.com/v1beta/openai/).
 *                       Free tier, and DOES support vision (image_url content
 *                       parts) — this is what fills the gap groq leaves.
 *   ollama            — a local OpenAI-compatible /v1 endpoint. For exercising
 *                       plumbing without spending credits. NOT the same kind
 *                       of thing as groq/gemini — see PRODUCTION SAFETY below.
 *   mock              — deterministic canned responses. No network at all.
 *
 * ── WHY GROQ/GEMINI ARE TREATED DIFFERENTLY FROM OLLAMA ─────────────────────
 * Ollama was designed as a LOCAL, dev-only stand-in — its whole point is to
 * exercise plumbing without a real hosted model behind it, and its output
 * quality was never meant to be trusted (see PRODUCTION SAFETY). Groq and
 * Gemini are real hosted APIs with real (if smaller/open-weight) models
 * behind them — closer in kind to "a different real vendor" than to "a mock."
 * Refusing them in production would mean a team with no OpenAI budget simply
 * cannot run the app in production at all, which defeats the entire point of
 * adding them. They ARE allowed in production when explicitly configured.
 *
 * ── WHAT EACH NON-OPENAI PROVIDER CANNOT DO ──────────────────────────────────
 * This is a partial substitution per provider and the boundaries are
 * load-bearing — see CAPABILITY_PROVIDERS below for the exact matrix:
 *   • AUDIO (`whisper-1`, openai.audio.transcriptions) — groq serves this for
 *     free (`whisper-large-v3`, OpenAI-compatible shape). Ollama and gemini do
 *     NOT have an audio API reachable this way, so audio always falls back to
 *     openai (or groq, if that's the configured provider) — never to ollama
 *     or gemini.
 *   • EMBEDDINGS — nomic-embed-text is 768-dimensional, Gemini's embedding
 *     models are a different size again, and text-embedding-3-small is 1536 —
 *     the pgvector columns are fixed-width. Swapping providers mid-project
 *     would write vectors that can never be compared with the existing ones.
 *     Embeddings ALWAYS use the real openai client outside 'mock'. Not in
 *     scope for the groq/gemini migration — this stays exactly as R45 left it.
 *   • VISION — groq has no free vision model, so vision never routes to groq.
 *     Gemini's OpenAI-compatible endpoint DOES accept image_url content parts
 *     and is a real multimodal model (materially better than a small local
 *     Ollama vision model, though still not GPT-4o — treat coordinate-precise
 *     work like detectSceneLayout as "did the pipeline run", not "is the
 *     answer exactly right", same caution as before).
 *
 * ── HYBRID SETUP (the common case for a no-budget deploy) ───────────────────
 *   AI_PROVIDER=groq            → chat + audio served free by Groq
 *   AI_VISION_PROVIDER=gemini   → vision calls specifically go to Gemini
 *                                  instead of groq (which can't serve it)
 * AI_VISION_PROVIDER overrides AI_PROVIDER ONLY for capability:'vision' calls.
 * Every other capability (chat, audio) still follows AI_PROVIDER. Leaving
 * AI_VISION_PROVIDER unset means vision follows AI_PROVIDER like everything
 * else — and if AI_PROVIDER can't serve vision (e.g. groq), it safely falls
 * back to the real openai client rather than erroring or misrouting silently.
 *
 * ── PRODUCTION SAFETY ────────────────────────────────────────────────────────
 * ollama and mock are REFUSED when NODE_ENV === 'production' — shipping a
 * mocked Brain to real users would be worse than an outage: it would answer
 * confidently and wrongly, which is the exact failure class R30/R43/R44 exist
 * to prevent. groq and gemini are NOT refused in production — they are real
 * hosted APIs a team can deliberately choose to run production on, not a
 * plumbing-only stand-in. The refusal (for ollama/mock) warns loudly and
 * falls back to the real client rather than throwing, so a misconfigured env
 * var degrades to correct-but-costly instead of taking the API down.
 */

'use strict';

const VALID_PROVIDERS = ['openai', 'ollama', 'groq', 'gemini', 'gemma-local', 'mock'];

/** Providers refused in production — local/dev-only or non-real output. */
const PRODUCTION_REFUSED_PROVIDERS = ['ollama', 'gemma-local', 'mock'];

/**
 * Which providers can serve which capability. Anything not listed for a
 * given capability falls back to 'openai' (see getAIClient below) — this is
 * the single source of truth for every "X cannot do Y" boundary described
 * in the header comment above.
 */
const CAPABILITY_PROVIDERS = {
    chat:       ['openai', 'ollama', 'groq', 'gemini', 'gemma-local'],
    // R186: the Editorial Brain and its project/story maps. Its own lane so
    // AI_BRAIN_PROVIDER can move it off Groq's 8,000 TPM free tier without
    // moving every other chat call.
    brain:      ['openai', 'ollama', 'groq', 'gemini', 'gemma-local'],
    design:     ['openai', 'ollama', 'groq', 'gemini', 'gemma-local'],
    motion:     ['openai', 'ollama', 'groq', 'gemini', 'gemma-local'],
    vision:     ['openai', 'ollama', 'gemini'],
    audio:      ['openai', 'groq'],
    embeddings: ['openai'],
    // 'judge' is text-only arbitration: score a handful of already-generated
    // candidates against a short rubric and return numbers. It gets its own
    // lane rather than riding on 'chat' because it wants the OPPOSITE trade:
    // smallest and fastest available, run on every candidate on every turn,
    // where chat wants the most capable model for one call. Any chat-capable
    // provider can serve it.
    judge:      ['openai', 'ollama', 'groq', 'gemini', 'gemma-local'],
};

/**
 * Capabilities that only a real, universally-available client (openai) can
 * be assumed to serve — kept for backward compatibility with existing
 * callers/tests that import this list directly. Audio is no longer
 * exclusively real-only (groq serves it for free); embeddings still is.
 */
const REAL_ONLY_CAPABILITIES = ['embeddings'];

let _warnedProduction = false;
let _warnedProdRealProvider = false;
const { instrumentClient } = require('./tracing/langfuse');
const { currentRunContext } = require('./tracing/runContext');

let _clientCache = new Map();

/**
 * Which provider is configured for a given capability, after production
 * safety is applied. PURE apart from reading env — exported so the
 * regression can execute it.
 *
 * @param {Object}  [opts]
 * @param {string}  [opts.capability]  - when 'vision', AI_VISION_PROVIDER
 *                                       (if set and valid) wins over AI_PROVIDER.
 *                                       when 'motion', AI_MOTION_PROVIDER wins.
 *                                       when 'judge', AI_JUDGE_PROVIDER wins.
 * @param {Object}  [opts.env]         - defaults to process.env
 */
function resolveProvider(opts = {}) {
    const capability = opts.capability;
    const env = opts.env || process.env;

    let raw = env.AI_PROVIDER;
    let source = 'AI_PROVIDER';

    if (capability === 'vision' && env.AI_VISION_PROVIDER) {
        raw = env.AI_VISION_PROVIDER;
        source = 'AI_VISION_PROVIDER';
    } else if (capability === 'design' && env.AI_DESIGN_PROVIDER) {
        raw = env.AI_DESIGN_PROVIDER;
        source = 'AI_DESIGN_PROVIDER';
    } else if (capability === 'motion' && env.AI_MOTION_PROVIDER) {
        raw = env.AI_MOTION_PROVIDER;
        source = 'AI_MOTION_PROVIDER';
    } else if (capability === 'brain' && env.AI_BRAIN_PROVIDER) {
        raw = env.AI_BRAIN_PROVIDER;
        source = 'AI_BRAIN_PROVIDER';
    } else if (capability === 'judge' && env.AI_JUDGE_PROVIDER) {
        raw = env.AI_JUDGE_PROVIDER;
        source = 'AI_JUDGE_PROVIDER';
    }

    raw = String(raw || 'openai').toLowerCase().trim();
    if (raw === 'gemma' || raw === 'gemma2') raw = 'gemma-local';
    if (raw === 'gemma-groq' || raw === 'groq-gemma') raw = 'groq';
    let requested = VALID_PROVIDERS.includes(raw) ? raw : 'openai';

    if (raw && !VALID_PROVIDERS.includes(raw)) {
        console.warn(
            `[AIProvider] Unknown ${source} "${raw}" — falling back to "openai". ` +
            `Valid values: ${VALID_PROVIDERS.join(', ')}`
        );
    }

    if (PRODUCTION_REFUSED_PROVIDERS.includes(requested) && env.NODE_ENV === 'production') {
        if (!_warnedProduction) {
            console.error(
                `[AIProvider] ${source}="${requested}" is set in PRODUCTION and has been ignored. ` +
                'A mocked or local model would answer users confidently and wrongly. ' +
                'Using the real OpenAI API.'
            );
            _warnedProduction = true;
        }
        return 'openai';
    }

    if ((requested === 'groq' || requested === 'gemini') && env.NODE_ENV === 'production' && !_warnedProdRealProvider) {
        console.log(
            `[AIProvider] Running production on ${source}="${requested}" (a real hosted API, ` +
            'not a mock/local stand-in) — this is allowed by design. See services/AIProvider.js header.'
        );
        _warnedProdRealProvider = true;
    }

    return requested;
}

/**
 * The provider that will ACTUALLY serve a capability.
 *
 * `resolveProvider` answers "what did the env ask for". This answers "what
 * will happen", by also applying the CAPABILITY_PROVIDERS fallback — a
 * provider that cannot serve the capability is replaced by openai.
 *
 * The two must be asked the same question or the client and the model name
 * come from DIFFERENT providers, and the call goes out as (say) a Gemini
 * model name to Groq's endpoint. That is not a theoretical risk: it is
 * exactly what `AI_PROVIDER=groq` + `AI_VISION_PROVIDER=gemini` did to every
 * vision call in routes/interviewRoutes.js, which asked `getAIClient()` for a
 * CHAT client and `resolveModel(..., 'vision')` for a VISION model.
 *
 * @param {Object} [opts]
 * @param {string} [opts.capability]
 * @param {Object} [opts.env]
 * @returns {string} one of VALID_PROVIDERS
 */
function effectiveProvider(opts = {}) {
    const capability = opts.capability || 'chat';
    const requested = opts.provider || resolveProvider(opts);
    if (requested === 'mock') return 'mock';
    const allowed = CAPABILITY_PROVIDERS[capability] || CAPABILITY_PROVIDERS.chat;
    return allowed.includes(requested) ? requested : 'openai';
}

/**
 * The client AND the model for one capability, resolved together.
 *
 * Prefer this over calling `getAIClient` and `resolveModel` separately: it is
 * impossible to get a client from one provider and a model name from another,
 * which is the one mistake this module makes easy and expensive.
 *
 * @param {string} capability      - 'chat' | 'vision' | 'motion' | 'audio' | 'embeddings' | 'judge'
 * @param {string} requestedModel  - the OpenAI model name the call site wants
 * @param {Object} [opts]          - passed through to getAIClient (timeout, maxRetries)
 * @returns {{ client: Object|null, model: string, provider: string }}
 */
function getAIFor(capability, requestedModel, opts = {}) {
    const provider = effectiveProvider({ capability, provider: opts.provider });
    return {
        client: getAIClient({ ...opts, capability, provider }),
        model: resolveModel(requestedModel, { capability, provider }),
        provider,
    };
}

/**
 * Build (or return a cached) OpenAI-compatible client.
 *
 * @param {Object}  [opts]
 * @param {number}  [opts.timeout]     - per-request timeout, ms
 * @param {number}  [opts.maxRetries]
 * @param {string}  [opts.capability]  - 'chat' | 'vision' | 'audio' | 'embeddings' | 'judge'
 * @returns {Object|null} client, or null when no API key is configured
 */
function getAIClient(opts = {}) {
    const { timeout, maxRetries, capability = 'chat', provider: overrideProvider } = opts;
    const env = process.env;
    const requested = overrideProvider || resolveProvider({ capability });

    // A provider that cannot serve this capability at all falls back to the
    // real openai client — see CAPABILITY_PROVIDERS above for the full matrix
    // (audio never reaches ollama/gemini, vision never reaches groq,
    // embeddings never reach anything but openai). `effectiveProvider` is the
    // ONE place that rule lives, so resolveModel below reaches the same answer.
    const provider = effectiveProvider({ capability, provider: requested });
    if (provider !== requested) {
        console.warn(
            `[AIProvider] capability "${capability}" cannot be served by ${requested} — ` +
            'using the real OpenAI API for this call.'
        );
    }

    if (provider === 'mock') {
        return createMockClient();
    }

    const cacheKey = `${provider}:${capability}:${timeout || ''}:${maxRetries ?? ''}`;
    if (_clientCache.has(cacheKey)) return _clientCache.get(cacheKey);

    const config = {};
    if (timeout !== undefined)    config.timeout    = timeout;
    if (maxRetries !== undefined) config.maxRetries = maxRetries;

    if (provider === 'ollama') {
        // Ollama exposes an OpenAI-compatible surface at /v1 and ignores the
        // key, but the SDK requires a non-empty string.
        config.baseURL = env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
        config.apiKey  = 'ollama';
    } else if (provider === 'gemma-local') {
        config.baseURL = env.GEMMA_BASE_URL || env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
        config.apiKey  = env.GEMMA_API_KEY || 'gemma-local';
    } else if (provider === 'groq') {
        if (!env.GROQ_API_KEY) return null;
        config.baseURL = env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
        config.apiKey  = env.GROQ_API_KEY;
    } else if (provider === 'gemini') {
        if (!env.GEMINI_API_KEY) return null;
        config.baseURL = env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/';
        config.apiKey  = env.GEMINI_API_KEY;
        // Google's OpenAI-compatible endpoint wraps errors in a root array:
        // `[{ "error": { "code": 404, "message": "..." } }]`.
        // The OpenAI npm SDK expects `{ "error": { ... } }` and silently
        // discards array-wrapped error bodies, turning every failure into
        // an uninformative `${status} status code (no body)`.
        // This custom fetch unwraps the array so the SDK extracts the genuine
        // error message (e.g. model not found, invalid key, quota exhausted).
        config.fetch = async (url, fetchOpts) => {
            const res = await fetch(url, fetchOpts);
            if (!res.ok) {
                try {
                    const text = await res.text();
                    const parsed = JSON.parse(text);
                    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]?.error) {
                        return new Response(JSON.stringify(parsed[0]), {
                            status: res.status,
                            statusText: res.statusText,
                            headers: res.headers,
                        });
                    }
                    return new Response(text, {
                        status: res.status,
                        statusText: res.statusText,
                        headers: res.headers,
                    });
                } catch (_) {
                    // Fall back to original response if body cannot be parsed
                }
            }
            return res;
        };
    } else {
        if (!env.OPENAI_API_KEY) return null;
        config.apiKey = env.OPENAI_API_KEY;
        if (env.OPENAI_BASE_URL) config.baseURL = env.OPENAI_BASE_URL;
    }

    const OpenAI = require('openai');
    const client = new OpenAI(config);
    // R199: when a hosted secondary provider hits quota or has a transient
    // outage, retry that single request through OpenAI if an OpenAI key is
    // configured. Keep local/mock providers untouched and never recurse when
    // OpenAI itself is the primary provider.
    // A Jest mock is left alone: wrapping would replace chat.completions.create
    // and hide the jest.fn that tests/ai.test.js programs.
    const createIsJestMock = typeof client.chat?.completions?.create?.mockResolvedValueOnce === 'function';
    if (!createIsJestMock && ['openai', 'groq', 'gemini'].includes(provider)) {
        const primaryCreate = client.chat.completions.create.bind(client.chat.completions);
        const quota = require('./aiProviderQuotaMonitor');
        client.chat.completions.create = async (payload = {}, options) => {
            void quota.recordAIRequest(provider);
            try {
                const completion = await primaryCreate(payload, options);
                void quota.recordAITokens(provider, completion?.usage?.total_tokens);
                return completion;
            } catch (primaryError) {
                if (provider === 'openai' || !env.OPENAI_API_KEY) throw primaryError;
                const { isRetryableProviderError } = require('./aiProviderFallback');
                if (!isRetryableProviderError(primaryError)) throw primaryError;
                const fallback = getAIClient({ capability, provider: 'openai', timeout, maxRetries });
                if (!fallback) throw primaryError;
                const model = String(payload.model || '');
                const defaultModels = { motion: 'gpt-4o-mini', brain: 'gpt-4o-mini', judge: 'gpt-4o-mini', design: 'gpt-4o', vision: 'gpt-4o-mini' };
                const fallbackModel = env[`AI_OPENAI_${String(capability).toUpperCase()}_FALLBACK_MODEL`]
                    || (model.startsWith('gpt-') ? model : defaultModels[capability] || 'gpt-4o-mini');
                console.warn(`[AIProvider] ${provider} ${model || capability} failed transiently; retrying once with OpenAI ${fallbackModel}`);
                try {
                    void quota.recordAIRequest('openai');
                    const completion = await fallback.chat.completions.create({ ...payload, model: fallbackModel }, options);
                    void quota.recordAITokens('openai', completion?.usage?.total_tokens);
                    return completion;
                } catch (fallbackError) {
                    fallbackError.message = `Primary ${provider} request failed (${primaryError.status || primaryError.message}); OpenAI fallback also failed (${fallbackError.status || fallbackError.message})`;
                    fallbackError.primaryError = primaryError;
                    throw fallbackError;
                }
            }
        };
    }
    // R176b: AI calls made inside an agent run step are recorded under the
    // run's trace (and counted for its cost). Outside a run this is a no-op.
    // Not under Jest (NODE_ENV=test): the wrapper replaces chat.completions.create,
    // which hides the jest.fn the server tests program with mockResolvedValueOnce
    // (tests/ai.test.js broke on exactly that). Tracing is tested by calling
    // instrumentClient directly (scripts/test_agent_runs.mjs).
    if (process.env.NODE_ENV !== 'test') instrumentClient(client, provider, currentRunContext);
    _clientCache.set(cacheKey, client);
    return client;
}

/**
 * Map a requested OpenAI model onto the configured provider's equivalent.
 * A no-op for the real API; for every other provider, reads from env so the
 * model can be swapped without touching any call site.
 *
 * @param {string} requestedModel  - the OpenAI model name the call site wants
 *                                   (e.g. 'gpt-4o', 'gpt-4o-mini', 'whisper-1')
 * @param {string} [capability]    - 'chat' | 'vision' | 'audio'. When omitted,
 *                                   ollama falls back to sniffing the model
 *                                   name (legacy behaviour, kept for callers
 *                                   that don't pass it).
 */
function resolveModel(requestedModel, capabilityOrOpts) {
    const opts = (typeof capabilityOrOpts === 'object' && capabilityOrOpts !== null)
        ? capabilityOrOpts
        : { capability: capabilityOrOpts };
    const capability = opts.capability;
    // effectiveProvider, not resolveProvider: a model name for a provider that
    // cannot serve this capability would be sent to the openai client the
    // fallback hands back.
    const provider = opts.provider || effectiveProvider({ capability });
    if (provider === 'openai') {
        // R183: motion plans are short structured JSON; gpt-4o-mini answers
        // them in a few seconds at a fraction of gpt-4o's price. Overridable.
        if (capability === 'motion') return process.env.OPENAI_MOTION_MODEL || 'gpt-4o-mini';
        // R186: the Brain runs on every project open, upload and edit and is
        // not counted against the user's plan, so it gets the cheap model.
        if (capability === 'brain') return process.env.OPENAI_BRAIN_MODEL || 'gpt-4o-mini';
        return requestedModel;
    }

    if (provider === 'gemma-local') {
        return process.env.GEMMA_MODEL || 'gemma2:2b';
    }

    if (provider === 'ollama') {
        const isVision = capability === 'vision'
            || (!capability && (/vision/i.test(requestedModel) || requestedModel === 'gpt-4o-mini'));
        return isVision
            ? (process.env.OLLAMA_VISION_MODEL || process.env.OLLAMA_MODEL || 'llama3.2-vision')
            : (process.env.OLLAMA_MODEL || 'llama3.1');
    }

    if (provider === 'groq') {
        if (capability === 'audio') return process.env.GROQ_AUDIO_MODEL || 'whisper-large-v3';
        // `gemma2-9b-it` was the default here until Groq decommissioned it.
        // The failure was a 400 on every motion call — "The model
        // `gemma2-9b-it` has been decommissioned and is no longer supported"
        // — which the scene-plan route turned into its rules fallback, so the
        // entire Motion Design Knowledge Base went unused while the app
        // reported a clean success. A hardcoded model name is a dated
        // assertion about someone else's service; defaulting to the SAME
        // model the chat capability already uses means there is one name to
        // keep current instead of two, and it is a name that is exercised on
        // every other request rather than only here.
        if (capability === 'motion') {
            return process.env.GROQ_MOTION_MODEL || process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
        }
        if (capability === 'design') {
            return process.env.GROQ_DESIGN_MODEL || process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
        }
        // Judging wants the SMALLEST capable model, not the best one: it runs
        // over every candidate on every turn, so latency and cost dominate.
        // Defaults to the chat model so there is one name to keep current if
        // no judge model is named — the same reasoning as 'motion' above,
        // which is why a hardcoded second model name is avoided here.
        if (capability === 'judge') {
            return process.env.GROQ_JUDGE_MODEL || process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
        }
        // gpt-oss-120b (not the smaller -20b) — OpenAI's own open-weight
        // flagship, still served free by Groq: 117B params, Apache 2.0,
        // 128K context, built for structured outputs/agentic/function-
        // calling use, which is exactly what chatAgentHandler's intent
        // extraction and the edit/agent planners below need. -20b remains
        // available via GROQ_CHAT_MODEL for anyone who wants the lighter,
        // lower-latency model instead.
        return process.env.GROQ_CHAT_MODEL || 'openai/gpt-oss-120b';
    }

    if (provider === 'gemini') {
        // Per capability, like groq and ollama above. gemini-3.8-flash is
        // multimodal, so one model CAN serve chat, motion and vision — but
        // pinning vision to its own variable is what lets the vision model be
        // changed (or held back on a known-good version) without moving every
        // other call off it. It is also the model Google's own
        // OpenAI-compatibility docs use for the image example.
        if (capability === 'vision') {
            return process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash';
        }
        if (capability === 'motion') {
            // gemini-3.1-flash-lite avoids gemini-3.8-flash's 18s+ thinking latency on JSON drafting
            return process.env.GEMINI_MOTION_MODEL || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
        }
        if (capability === 'design') {
            return process.env.GEMINI_DESIGN_MODEL || process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
        }
        if (capability === 'judge') {
            return process.env.GEMINI_JUDGE_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash';
        }
        return process.env.GEMINI_MODEL || 'gemini-3.8-flash';
    }

    return requestedModel;
}

/**
 * Deterministic stand-in for the API. No network, no cost, same shape.
 *
 * The response body is chosen from the prompt so each caller gets JSON that
 * satisfies its own parser — a single generic blob would make every consumer
 * throw on a missing key and prove nothing about the pipeline. It is
 * deliberately BLAND and obviously synthetic: mock output must never be
 * mistaken for a real editorial judgement.
 */
function createMockClient() {
    return {
        _mock: true,
        chat: {
            completions: {
                create: async ({ messages = [], model } = {}, options = {}) => {
                    if (options?.signal?.aborted) {
                        const err = new Error('Request was aborted.');
                        err.name = 'AbortError';
                        throw err;
                    }

                    const prompt = messages
                        .map(m => typeof m.content === 'string'
                            ? m.content
                            : (m.content || []).map(c => c.text || '').join(' '))
                        .join('\n');

                    return {
                        choices: [{
                            message: { content: JSON.stringify(mockBodyFor(prompt)) },
                            finish_reason: 'stop',
                        }],
                        model: model || 'mock',
                        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                    };
                },
            },
        },
        audio: {
            transcriptions: {
                create: async () => ({ text: 'Mock transcript. This text is synthetic.', words: [] }),
            },
        },
        embeddings: {
            // 1536 dims to match text-embedding-3-small, so a mocked vector can
            // still be written to the same pgvector column without erroring.
            create: async ({ input }) => ({
                data: (Array.isArray(input) ? input : [input]).map(() => ({
                    embedding: new Array(1536).fill(0),
                })),
            }),
        },
    };
}

/**
 * Pick a canned body matching the caller's expected schema.
 * PURE — exported for the regression, which asserts each shape parses.
 */
function mockBodyFor(prompt = '') {
    const p = String(prompt);

    // ProjectIntelligence.buildDerivationPrompt (R44)
    if (/PROJECT|through_line|coverage_gaps/.test(p)) {
        return {
            project_type: 'unknown',
            through_line: 'Mock project map — synthetic response, not a real analysis.',
            target_audience: null,
            tone: null,
            asset_roles: [],
            coverage_gaps: [],
        };
    }

    // organize-clips ordering (R43)
    if (/narrative order|orderedIds/.test(p)) {
        const ids = [...p.matchAll(/\[id:\s*([^\]]+)\]/g)].map(m => m[1].trim());
        return {
            orderedIds: ids,
            clipMeta: ids.map(id => ({
                id, narrative_role: 'supporting', summary: 'Mock clip description.',
            })),
            rationale: 'Mock ordering — clips left in their existing order. Not a real editorial decision.',
        };
    }

    // Pause classification (R17)
    if (/classify|pause/i.test(p)) {
        return { pauses: [] };
    }

    // Scene plan (R95 / R101 / Upgrade A)
    if (/scene[- ]plan|BEAT_KINDS|Each beat has a|decide how many beats/i.test(p)) {
        return {
            tone: 'technology',
            beats: [
                { kind: 'intro', text: 'Mock Product Reveal' },
                { kind: 'point', text: 'Clean and validated animation', kicker: '01' },
                { kind: 'cta', text: 'Discover more today' },
            ],
        };
    }

    // Motion composer (R92 / Upgrade A)
    if (/VERB VOCABULARY|motion designer/i.test(p)) {
        const ids = [...p.matchAll(/- id "([^"]+)":/g)].map(m => m[1]);
        const layers = {};
        if (ids.length > 0) {
            for (const id of ids) {
                layers[id] = {
                    beats: [
                        { verb: 'rise-in', at: 0, energy: 0.6 },
                        { verb: 'punch', at: 1.0, energy: 0.5 },
                        { verb: 'fade-out', at: 0, energy: 0.5 },
                    ],
                };
            }
        }
        return {
            layers,
            notes: 'Mock motion script — synthetic response.',
        };
    }

    // VisualAnalyzer / scene layout
    if (/scene|framing|camera|faces/i.test(p)) {
        return {
            sceneType: 'unknown', cameraAngle: 'unknown', subjectCount: 0,
            hasMainSpeaker: false, hasFaces: false, isBroll: false,
            isScreenRecording: false, locationType: 'unknown',
            lightingQuality: 'unknown', stability: 'unknown',
            emotionalTone: 'neutral',
            contentDescription: 'Mock visual analysis — synthetic, not a real description.',
            suggestedLabel: 'Mock clip',
        };
    }

    // EditorialBrain advisory
    if (/editor|advice|suggest/i.test(p)) {
        return {
            message: 'Mock Brain response. This environment is running a stubbed AI provider.',
            suggestions: [],
        };
    }

    // Intent parsing / generic
    return { intent: 'unknown', operation: null, constraints: {}, confidence: 0 };
}

/**
 * Can an AI call be made at all?
 *
 * Call sites used to test `process.env.OPENAI_API_KEY` directly, which is the
 * wrong question once a provider can be something other than OpenAI: mock and
 * ollama need no key, and gating on one would 503 every AI route in exactly the
 * environments this factory exists to enable.
 */
function isAIConfigured(opts = {}) {
    const provider = opts.provider || resolveProvider(opts);
    if (provider === 'mock' || provider === 'ollama' || provider === 'gemma-local') return true;
    if (provider === 'groq') return !!process.env.GROQ_API_KEY;
    if (provider === 'gemini') return !!process.env.GEMINI_API_KEY;
    return !!process.env.OPENAI_API_KEY;
}

/** Test seam — clears the memoised clients so env changes take effect. */
function _resetForTests() {
    _clientCache = new Map();
    _warnedProduction = false;
    _warnedProdRealProvider = false;
}

/**
 * Extract a usable message out of an error thrown by an OpenAI-compatible
 * call, working around a real bug in Gemini's OpenAI-compatibility layer:
 * Gemini wraps its error body in a JSON ARRAY — `[{ "error": {...} }]` —
 * instead of the plain `{ "error": {...} }` object the `openai` npm SDK
 * expects (confirmed on Google's own AI Developer forum, "Issue with
 * OpenAI-Compatible API Error Response (Root Array)..."). The SDK can't
 * parse that shape, so every Gemini failure — an invalid/deprecated model
 * name, a bad GEMINI_API_KEY, an exhausted free-tier quota — surfaces
 * identically as `err.message === '404 status code (no body)'` with the
 * real cause thrown away. That's exactly what call sites like
 * VisualAnalyzer.analyzeWithVision were logging, which made this
 * undiagnosable from logs alone.
 *
 * Call this in a catch block instead of reading `err.message` directly for
 * any call built from getAIClient()/resolveModel() — it's harmless (falls
 * through to err.message) for the openai/groq/ollama providers, whose error
 * bodies are already shaped the way the SDK expects.
 *
 * @param {*} err - the error thrown by openai.chat.completions.create() etc.
 * @returns {string} a human-readable "[status] real message" string
 */
function describeAIError(err) {
    if (!err) return 'Unknown error';

    const status = err.status ?? err.statusCode ?? err.response?.status;

    // Where the SDK stashes the parsed (or unparsed) error body varies by
    // version/transport — check every shape it's been seen to use.
    let body = err.error ?? err.response?.data ?? err.body ?? null;

    // The actual Gemini bug: body is an array, real error is body[0].error.
    if (Array.isArray(body) && body.length > 0) {
        body = body[0]?.error ?? body[0];
    }

    let realMessage =
        body?.message ??
        body?.error?.message ??
        (typeof body === 'string' ? body : null) ??
        err.message ??
        'Unknown error';

    if (status === 404 && /404 status code \(no body\)/i.test(realMessage)) {
        realMessage = 'model not found or endpoint unavailable (verify GEMINI_MODEL / GEMINI_API_KEY)';
    }

    return `[${status ?? '?'}] ${realMessage}`;
}

/** Actionable user-safe summary that does not blame the user's connection. */
function userFacingAIError(err, fallback = 'The AI service could not complete this request.') {
    const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
    const detail = describeAIError(err).replace(/^\[[^\]]+\]\s*/, '');
    if (status === 429 || err?.code === 'insufficient_quota' || /quota|rate.?limit|resource exhausted/i.test(detail)) {
        return `The AI provider reached a usage limit. ${fallback} Try again after the limit resets or configure another provider. (${detail.slice(0, 180)})`;
    }
    if ([502, 503, 504, 529].includes(status) || /high demand|overloaded|temporarily unavailable/i.test(detail)) {
        return `The AI provider is temporarily busy. ${fallback} Try again shortly. (${detail.slice(0, 180)})`;
    }
    if (status === 401 || status === 403) {
        return `The AI provider rejected its configured credentials. ${fallback} An administrator needs to check the provider configuration.`;
    }
    if (/fetch failed|econnreset|enotfound|socket hang up|network error/i.test(detail)) {
        return `The server could not reach the AI provider. ${fallback} This is a provider connection issue; the user's connection may be fine.`;
    }
    return `${fallback} (${detail.slice(0, 180)})`;
}

/**
 * Execute a chat completion with Gemini, trying high-capacity fallback models
 * if the primary model hits 503 (high demand), 404 (model deprecated), or 429 (rate limit).
 */
async function createGeminiChatCompletionWithFailover(geminiClient, payload, options = {}) {
    if (!geminiClient) throw new Error('Gemini client not provided');
    const primaryModel = payload.model || process.env.GEMINI_MODEL || 'gemini-3.8-flash';
    // R184: gemini-2.0-flash(-lite) and gemini-1.5-flash(-8b) are retired
    // and answered 404, so four wasted calls came before a model that works.
    // The light model goes right after the primary: it is the one that kept
    // answering when 3.8-flash was rate-limited (429) in production.
    const fallbackModels = [
        primaryModel,
        'gemini-3.1-flash-lite',
        'gemini-flash-lite-latest',
        'gemini-flash-latest',
        'gemini-3.8-flash',
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let lastError = null;
    for (const model of fallbackModels) {
        try {
            return await geminiClient.chat.completions.create({
                ...payload,
                model,
            }, options);
        } catch (err) {
            lastError = err;
            const is503 = err.status === 503 || /high demand|temporarily unavailable|overloaded/i.test(err.message);
            const is404 = err.status === 404 || /not found|does not exist|no longer available/i.test(err.message);
            const is429 = err.status === 429 || /rate limit|quota/i.test(err.message);
            const isSchemaErr = err.status === 400 && payload.response_format?.type === 'json_schema' && /schema|validate json|failed_generation/i.test(err.message);
            if (isSchemaErr) {
                try {
                    console.warn(`[AIProvider] Gemini model "${model}" rejected json_schema; retrying with json_object...`);
                    return await geminiClient.chat.completions.create({
                        ...payload,
                        model,
                        response_format: { type: 'json_object' },
                    }, options);
                } catch (schemaRetryErr) {
                    lastError = schemaRetryErr;
                }
            }
            if (is503 || is404 || is429) {
                console.warn(`[AIProvider] Gemini model "${model}" failed (${err.status || err.message}); trying alternate model...`);
                if (is503) {
                    await new Promise(r => setTimeout(r, 400));
                }
                continue;
            }
            throw err;
        }
    }
    throw lastError || new Error('All Gemini model fallbacks exhausted');
}

module.exports = {
    getAIClient,
    getAIFor,
    isAIConfigured,
    resolveProvider,
    effectiveProvider,
    resolveModel,
    describeAIError,
    userFacingAIError,
    createGeminiChatCompletionWithFailover,
    mockBodyFor,
    VALID_PROVIDERS,
    REAL_ONLY_CAPABILITIES,
    PRODUCTION_REFUSED_PROVIDERS,
    CAPABILITY_PROVIDERS,
    _resetForTests,
};
