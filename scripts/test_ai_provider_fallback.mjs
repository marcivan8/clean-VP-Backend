import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import Module from 'node:module';

const require = createRequire(import.meta.url);
const { createWithOpenAIFallback, isRetryableProviderError } = require('../services/aiProviderFallback.js');
const { limitFor } = require('../services/aiProviderQuotaMonitor.js');
const { userFacingAIError } = require('../services/AIProvider.js');
const response = content => ({ choices: [{ message: { content } }] });
const mock = fn => ({ chat: { completions: { create: fn } } });

let openAICalls = 0;
const gemini429 = mock(async () => { const error = new Error('You exceeded your current quota'); error.status = 429; throw error; });
const openAI = mock(async () => { openAICalls++; return response('{"bestIndex":1}'); });
const recovered = await createWithOpenAIFallback({
    primaryClient: gemini429, primaryProvider: 'gemini', primaryModel: 'gemini-2.5-flash',
    openAIClient: openAI, openAIModel: 'gpt-4o', payload: { messages: [] },
});
assert.equal(recovered.provider, 'openai');
assert.equal(recovered.model, 'gpt-4o');
assert.equal(recovered.fallbackUsed, true);
assert.equal(openAICalls, 1, '429 quota failure retries once on OpenAI');

let primaryCalls = 0;
const gemini503 = mock(async () => { primaryCalls++; const error = new Error('Service unavailable'); error.status = 503; throw error; });
await createWithOpenAIFallback({ primaryClient: gemini503, primaryProvider: 'gemini', primaryModel: 'gemini', openAIClient: openAI, openAIModel: 'gpt-4o', payload: {} });
assert.equal(primaryCalls, 1, 'transient 503 is retried once');

let noFallbackCalls = 0;
const openAIFailing = mock(async () => { noFallbackCalls++; return response('{}'); });
const badRequest = mock(async () => { const error = new Error('Invalid request'); error.status = 400; throw error; });
await assert.rejects(() => createWithOpenAIFallback({ primaryClient: badRequest, primaryProvider: 'gemini', primaryModel: 'gemini', openAIClient: openAIFailing, openAIModel: 'gpt-4o', payload: {} }), /Invalid request/);
assert.equal(noFallbackCalls, 0, 'non-transient request errors do not trigger a fallback');

let openAIPrimaryCalls = 0;
const openAIPrimary = mock(async () => { openAIPrimaryCalls++; const error = new Error('quota'); error.status = 429; throw error; });
await assert.rejects(() => createWithOpenAIFallback({ primaryClient: openAIPrimary, primaryProvider: 'openai', primaryModel: 'gpt-4o', openAIClient: openAIFailing, openAIModel: 'gpt-4o', payload: {} }), /quota/);
assert.equal(openAIPrimaryCalls, 1, 'OpenAI primary failures are not recursively retried');
assert.equal(isRetryableProviderError({ status: 429 }), true);
assert.equal(isRetryableProviderError({ status: 400 }), false);
assert.equal(limitFor('groq', 'TOKENS', { AI_GROQ_DAILY_TOKENS_LIMIT: '200000' }), 200000,
    'provider soft quota thresholds can be configured explicitly');
assert.equal(limitFor('gemini', 'REQUESTS', {}), null,
    'the app does not invent an external quota value when none is configured');
assert.match(userFacingAIError({ status: 429, message: 'daily quota exceeded' }), /usage limit/i,
    'quota failures do not get mislabeled as user network failures');
assert.match(userFacingAIError({ status: 503, message: 'high demand' }), /temporarily busy/i,
    'temporary provider overload gets a specific recovery message');

const controller = fs.readFileSync(new URL('../controllers/aiAgentController.js', import.meta.url), 'utf8');
assert.match(controller, /createWithOpenAIFallback\(/, 'Design Studio AI calls use the fallback helper');
assert.match(controller, /const designSourceFrameHandler = async/, 'thumbnail source-frame selection remains available');
assert.match(controller, /const designReviewHandler = async/, 'rendered-design visual review remains available');
assert.match(controller, /fallbackUsed: result\.fallbackUsed/, 'frame selection reports the provider actually used');
assert.match(controller, /fallbackUsed: review\.fallbackUsed/, 'visual review reports the provider actually used');

const providerSource = fs.readFileSync(new URL('../services/AIProvider.js', import.meta.url), 'utf8');
assert.match(providerSource, /AI_OPENAI_\$\{String\(capability\)\.toUpperCase\(\)\}_FALLBACK_MODEL/,
    'fallback model can be chosen per capability');
const previous = { ...process.env };
const providerCalls = [];
const nativeLoad = Module._load;
class FakeOpenAI {
    constructor(config) {
        const isPrimary = config.apiKey === 'groq-test';
        this.chat = { completions: { create: async payload => {
            providerCalls.push({ provider: isPrimary ? 'groq' : 'openai', model: payload.model });
            if (isPrimary) { const error = new Error('daily quota exceeded'); error.status = 429; throw error; }
            return response('ok');
        } } };
    }
}
try {
    process.env.NODE_ENV = 'test';
    process.env.OPENAI_API_KEY = 'openai-test';
    process.env.GROQ_API_KEY = 'groq-test';
    Module._load = function (request, parent, isMain) {
        if (request === 'openai') return FakeOpenAI;
        return nativeLoad.call(this, request, parent, isMain);
    };
    const aiProvider = require('../services/AIProvider.js');
    aiProvider._resetForTests();
    const client = aiProvider.getAIClient({ capability: 'chat', provider: 'groq' });
    const result = await client.chat.completions.create({ model: 'openai/gpt-oss-120b', messages: [] });
    assert.equal(result.choices[0].message.content, 'ok');
    assert.deepEqual(providerCalls, [
        { provider: 'groq', model: 'openai/gpt-oss-120b' },
        { provider: 'openai', model: 'gpt-4o-mini' },
    ], 'a quota error makes one request with the mapped OpenAI model');
} finally {
    Module._load = nativeLoad;
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    for (const [key, value] of Object.entries(previous)) process.env[key] = value;
}

console.log('AI fallback checks passed: quota/transient errors retry on OpenAI; non-retryable errors and OpenAI-primary failures do not loop.');
