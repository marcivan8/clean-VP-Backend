// scripts/test_brain_openai_r186.mjs — R186: AI_BRAIN_PROVIDER moves the
// Editorial Brain and its project/story maps to OpenAI gpt-4o-mini while
// every other chat call stays on AI_PROVIDER. Runs the REAL EditorialBrain
// against fake clients.
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

process.env.AI_PROVIDER = 'groq';
process.env.AI_BRAIN_PROVIDER = 'openai';
process.env.GROQ_API_KEY = 'q';
process.env.GEMINI_API_KEY = 'g';
process.env.OPENAI_API_KEY = 'o';
delete process.env.OPENAI_BRAIN_MODEL;
delete process.env.GEMINI_MODEL;
stub('../config/database.js', { supabaseAdmin: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) } });

const real = require('../services/AIProvider.js');

console.log('\n§1 Provider and model resolution');
{
    ok(real.resolveProvider({ capability: 'brain' }) === 'openai', 'AI_BRAIN_PROVIDER=openai: the Brain resolves to OpenAI');
    ok(real.resolveProvider({ capability: 'chat' }) === 'groq', 'every other chat call stays on AI_PROVIDER (groq)');
    ok(real.resolveModel('gpt-4o', 'brain') === 'gpt-4o-mini', 'on OpenAI the Brain uses gpt-4o-mini, not gpt-4o');
    ok(real.resolveModel('gpt-4o', 'chat') === 'openai/gpt-oss-120b', 'chat model unchanged');
    process.env.OPENAI_BRAIN_MODEL = 'gpt-4.1-mini';
    ok(real.resolveModel('gpt-4o', 'brain') === 'gpt-4.1-mini', 'OPENAI_BRAIN_MODEL overrides it');
    delete process.env.OPENAI_BRAIN_MODEL;
    delete process.env.AI_BRAIN_PROVIDER;
    ok(real.resolveProvider({ capability: 'brain' }) === 'groq', 'unset: the Brain follows AI_PROVIDER as before');
    process.env.AI_BRAIN_PROVIDER = 'openai';
}

const ANSWER = JSON.stringify({ intent: { type: 'advise' }, response: { message: 'Looks good.' }, learning: { patternObserved: null, profileUpdates: {} } });
const calls = [];
const good = () => ({ choices: [{ message: { content: ANSWER } }] });
const behaviours = { groq: good, gemini: good, openai: good };
const client = (name) => ({ chat: { completions: { create: async (params) => { calls.push({ name, model: params.model, format: params.response_format?.type }); return behaviours[name](params); } } } });
stub('../services/AIProvider.js', { ...real, getAIClient: ({ provider, capability } = {}) => client(provider || real.resolveProvider({ capability })) });
const { EditorialBrain } = require('../server/brain/EditorialBrain.js');
const brain = new EditorialBrain();
brain.profileEngine = { getProfile: async () => ({}) };
const input = { userId: 'u1', trigger: 'project_opened', context: { builtContext: brain.contextEngine.build({}), profile: {} } };
const err = (status, message) => { const e = new Error(message); e.status = status; return e; };

console.log('\n§2 The Brain calls OpenAI first');
{
    calls.length = 0;
    const out = await brain.process(input, null);
    ok(calls[0]?.name === 'openai' && calls[0].model === 'gpt-4o-mini', `first call: ${calls[0]?.name} ${calls[0]?.model}`);
    ok(calls[0]?.format === 'json_schema', 'with the strict output schema (OpenAI supports it)');
    ok(calls.length === 1 && !calls.some(c => c.name === 'groq'), 'Groq is never touched when OpenAI answers');
    ok(out?.response?.message === 'Looks good.', 'and the answer comes back');
}

console.log('\n§3 OpenAI down: Gemini, then Groq models on a Groq client');
{
    calls.length = 0;
    behaviours.openai = () => { throw err(500, 'server error'); };
    const out = await brain.process(input, null);
    ok(calls[1]?.name === 'gemini', `Gemini is the first backup (${calls.map(c => c.name).join(' > ')})`);
    ok(out?.response?.message === 'Looks good.', 'and answers');
    calls.length = 0;
    behaviours.gemini = () => { throw err(429, 'rate limit'); };
    const out2 = await brain.process(input, null);
    const groqCalls = calls.filter(c => c.name === 'groq');
    ok(groqCalls.length > 0 && groqCalls.every(c => c.model !== 'gpt-4o-mini'), `Groq fallback models go to the Groq client: ${groqCalls.map(c => c.model).join(', ')}`);
    ok(!calls.some(c => c.name === 'openai' && c.model === 'gpt-4o-mini' && calls.indexOf(c) > 0), 'OpenAI is not retried at the end (it already failed)');
    ok(out2?.response?.message === 'Looks good.', 'Groq answers');
}

console.log('\n§4 The project and story maps use the brain lane');
{
    for (const f of ['server/brain/ProjectIntelligence.js', 'server/brain/StoryIntelligence.js']) {
        const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        ok(/resolveModel\('gpt-4o', 'brain'\)/.test(src) && /capability: 'brain' \}\) === 'groq'/.test(src) && /getAIClient\(\{ timeout: 60_000, capability: 'brain' \}\)/.test(src), `${f.split('/').pop()}: client, model and Groq check all on 'brain'`);
        ok(!/resolveModel\('gpt-4o', 'chat'\)/.test(src), `${f.split('/').pop()}: no chat-lane model left`);
    }
}

console.log(`\n${'─'.repeat(60)}\nBrain on OpenAI: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
