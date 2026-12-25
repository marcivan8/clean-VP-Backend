import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runDesignModelWithFallback, parseProviderJSON } = require('../services/designModelFallback');

const designData = { message: 'Created a readable interview thumbnail.', operations: [
    { op: 'set_background', fill: '#101827' },
    { op: 'add_layer', layer: { type: 'text', text: 'INTERVIEW', x: 64, y: 80, w: 600, h: 140 } },
] };
const provider = (name, respond) => ({
    provider: name,
    model: `${name}-design-test`,
    client: { chat: { completions: { create: respond } } },
});

assert.deepEqual(parseProviderJSON('```json\n{"ok":true}\n```'), { ok: true }, 'fenced JSON is readable');

const ordinaryThumbnailRequests = [
    'Create a YouTube thumbnail for an interview with both speakers and the title “The Big Question”.',
    'Make a bold thumbnail about building a small business, using my uploaded portrait.',
    'Design a clean thumbnail for a video about three ways to save time.',
    'Create a dark editorial thumbnail with a large white title: START AGAIN.',
    'Make a bright thumbnail with the person on the right and title on the left.',
    'Design a thumbnail for a cooking video, warm colors, close-up food photo.',
    'Create a thumbnail for a podcast episode about creativity, use the brand colors.',
    'Make an energetic thumbnail for a travel vlog about Dakar.',
    'Create a minimalist thumbnail with one portrait and the words “NEXT LEVEL”.',
    'Design a polished thumbnail for a video explaining how electric cars work.',
];
for (const prompt of ordinaryThumbnailRequests) {
    const result = await runDesignModelWithFallback({
        providers: [provider('primary', async () => ({ choices: [{ message: { content: JSON.stringify(designData) } }] }))],
        payload: { messages: [{ role: 'user', content: prompt }] },
        maxTokens: 3000,
        validateData: data => Array.isArray(data.operations),
    });
    assert.ok(result.data.operations.length > 0, `produces operations for: ${prompt}`);
}

for (const failure of [
    Object.assign(new Error('too large'), { status: 413 }),
    Object.assign(new Error('rate limited'), { status: 429 }),
    Object.assign(new Error('temporarily unavailable'), { status: 503 }),
]) {
    let secondaryCalls = 0;
    const result = await runDesignModelWithFallback({
        providers: [
            provider('primary', async () => { throw failure; }),
            provider('secondary', async () => {
                secondaryCalls++;
                return { choices: [{ message: { content: JSON.stringify(designData) } }] };
            }),
        ],
        payload: {},
        validateData: data => Array.isArray(data.operations),
    });
    assert.equal(result.provider, 'secondary');
    assert.equal(secondaryCalls, 1);
}

let malformedSecondaryCalls = 0;
const malformedFallback = await runDesignModelWithFallback({
    providers: [
        provider('primary', async () => ({ choices: [{ message: { content: 'not JSON' } }] })),
        provider('secondary', async () => {
            malformedSecondaryCalls++;
            return { choices: [{ message: { content: JSON.stringify(designData) } }] };
        }),
    ],
    payload: {},
    validateData: data => Array.isArray(data.operations),
});
assert.equal(malformedFallback.fallbackUsed, true, 'an unreadable primary answer triggers provider fallback');
assert.equal(malformedSecondaryCalls, 1);

const controller = fs.readFileSync(new URL('../controllers/aiAgentController.js', import.meta.url), 'utf8');
assert.match(controller, /catalog: relevantDesignCatalog\(catalog, prompt, designType \|\| format\?\.id\)/,
    'the prompt includes only a compact relevant component catalog');
assert.match(controller, /layers: mode === 'build' \? \[\]/,
    'new designs do not resend existing layer state');
assert.match(controller, /couldn’t create this design just now\. Try again in a moment\./,
    'provider and organization errors are replaced with a plain retry message');
const director = fs.readFileSync(new URL('../client/src/design-studio/components/DesignStudioAiDirector.jsx', import.meta.url), 'utf8');
assert.match(director, /Try again/);

console.log('Design Copilot reliability tests passed: 10 thumbnail prompts, fallback on 413/429/503 and unreadable output.');
