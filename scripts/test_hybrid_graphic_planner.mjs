import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.innerWidth = 1200;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function patched(id) {
    if (id.includes('middleware/auth')) return { authenticateUser: (req, res, next) => next(), optionalAuth: (req, res, next) => next() };
    if (id.includes('AIProvider')) return { getAIClient: () => null, isAIConfigured: () => false, resolveModel: model => model, resolveProvider: () => 'mock' };
    return originalRequire.apply(this, arguments);
};
const motionRoutes = require(path.join(root, 'server/routes/motionRoutes.js'));
Module.prototype.require = originalRequire;

const { TEMPLATE_DEFAULTS, TEMPLATE_KINDS } = await import('../client/src/motion/TemplateGraphics.js');
const { composeSceneFromBrief } = await import('../client/src/motion/SceneDirector.js');
const { flattenScene } = await import('../client/src/motion/SceneSchema.js');
const { buildHybridScenePlan } = await import('../client/src/agent/shortPolish.js');

const transcript = 'we create a platform that helps creators save time every week';
const words = transcript.split(' ').map((word, index) => ({
    word,
    start: 1 + index * 0.32,
    end: 1.24 + index * 0.32,
}));
const graphicCatalog = { quote: ['quote-card'], point: ['question-card'], stat: ['data-counter'] };
const graphicParams = Object.fromEntries(Object.values(graphicCatalog).flat().map(kind => [
    kind,
    Object.keys(TEMPLATE_DEFAULTS[kind] || {}).map(name => ({ name, required: name === 'quote' || name === 'question' || name === 'value' || name === 'label' })),
]));
const scenePrompt = motionRoutes.buildScenePlanPrompt({
    brief: 'Make a clean, premium short', transcript, graphicCatalog, graphicParamCatalog: graphicParams,
});
assert.match(scenePrompt, /quote-card\(quote\*[,)]/, 'the AI receives the real template and required parameter contract');
assert.match(scenePrompt, /exact, contiguous excerpt copied from the transcript/, 'the AI is told to ground scene beats in exact speech');

const plan = motionRoutes.cleanScenePlan({
    tone: 'technology',
    beats: [{
        kind: 'quote',
        evidence: 'we create a platform that helps creators',
        text: 'A new way to help every creator',
        graphic: { kind: 'quote-card', params: { quote: 'we create a platform that helps creators' } },
        motion: { enter: 'fade-in', hold: 'breathe', energy: 0.45 },
    }],
}, {}, transcript, graphicCatalog, TEMPLATE_DEFAULTS, `${transcript}\nA visual statement`);

assert.equal(TEMPLATE_KINDS.includes(plan.beats[0].graphic.kind), true, 'the server accepted a real renderer template');
assert.equal(plan.beats[0].graphic.params.quote, 'we create a platform that helps creators');

const unsupported = motionRoutes.cleanScenePlan({
    beats: [{ kind: 'quote', evidence: 'we create a platform', graphic: { kind: 'made-up-card', params: { quote: 'we create a platform' } } }],
}, {}, transcript, graphicCatalog, TEMPLATE_DEFAULTS, transcript);
assert.equal(unsupported.beats[0].graphic, undefined, 'unknown templates are dropped');

const demoNumber = motionRoutes.cleanScenePlan({
    beats: [{ kind: 'stat', evidence: 'we create a platform', graphic: { kind: 'data-counter', params: { label: 'creators' } } }],
}, {}, transcript, graphicCatalog, TEMPLATE_DEFAULTS, transcript);
assert.equal(demoNumber.beats[0].graphic, undefined, 'a numeric template demo value cannot leak in as a factual stat');

const localPlan = {
    source: 'local-fallback', tone: 'viral',
    beats: [{ kind: 'intro', text: 'We create a platform' }],
    timedMoments: [{ kind: 'point', text: 'helps creators save time', start: 2.92, end: 4.2 }],
};
const aiPlan = {
    tone: 'technology',
    beats: [{
        kind: 'quote', evidence: 'we create a platform that helps creators', text: 'A new way to help every creator',
        graphic: plan.beats[0].graphic, motion: plan.beats[0].motion,
    }],
};
const hybrid = buildHybridScenePlan(localPlan, aiPlan, words, 12);
assert.equal(hybrid.source, 'hybrid-ai');
assert.equal(hybrid.timedMoments[0].start, 2.92, 'local story timing remains canonical');
assert.equal(hybrid.timedMoments[0].text, 'helps creators save time', 'local transcript copy remains canonical');
assert.equal(hybrid.timedMoments[0].graphic.kind, 'quote-card', 'AI composition direction reaches the timed beat');

const composed = composeSceneFromBrief('A transcript-grounded supporting graphic', {
    aspectRatio: '9:16', duration: 3,
    plan: { beats: [{ ...hybrid.timedMoments[0], kind: 'quote' }] },
});
assert.ok(composed?.scene, 'the hybrid beat composes into a real scene');
const { placements } = flattenScene(composed.scene);
const graphic = placements.find(item => item.clip.template?.kind === 'quote-card');
assert.ok(graphic, 'the template becomes an editable timeline overlay clip');
assert.ok(graphic.clip.animations?.length, 'the editable graphic carries executable motion keyframes');
assert.ok(graphic.clip.start >= 0 && graphic.clip.duration > 0, 'the graphic has valid timeline timing');

// Nothing on screen may come from a template's demo content: render every
// template the AI can choose, with only evidence-backed values supplied.
const TG = await import('../client/src/motion/TemplateGraphics.js');
const { createCanvas } = require('@napi-rs/canvas');
const spoken = 'alpha beta gamma delta, 40 percent then 60 percent, episode 7';
const list = 'alpha,beta,gamma';
const nums = '40,60';
const SAMPLES = {
    intro: { 'editorial-title': { headline: 'alpha beta' }, 'framed-headline': { headline: 'alpha beta' }, 'kinetic-word-cards': { words: list } },
    point: {
        'step-card': { steps: list }, checklist: { items: list }, 'question-card': { question: 'alpha beta' },
        'comparison-card': { beforeLabel: 'alpha', beforeVal: 'beta', afterLabel: 'gamma', afterVal: 'delta' },
        'process-flow': { steps: list }, 'concept-map': { center: 'alpha', nodes: 'beta,gamma' },
        'icon-label': { text: 'alpha beta' }, 'phrase-chips': { phrases: list },
    },
    stat: {
        'stat-grid': { values: nums, labels: 'alpha,beta' }, 'bar-chart': { values: nums, labels: 'alpha,beta' },
        'line-graph': { values: nums }, 'h-bar-chart': { values: nums, labels: 'alpha,beta' },
        'donut-chart': { values: nums, labels: 'alpha,beta' }, funnel: { stages: 'alpha,beta', values: nums },
        'data-counter': { value: 40, label: 'alpha' }, 'circular-meter': { value: 40, label: 'alpha' },
    },
    quote: { 'quote-card': { quote: 'alpha beta gamma' }, 'comment-bubble': { text: 'alpha beta' }, 'dm-bubble': { text: 'alpha beta' }, 'reply-thread': { messages: 'alpha|beta' } },
    cta: { 'cta-banner': { text: 'alpha beta' }, 'end-card': { title: 'alpha', cta: 'beta' }, 'logo-reveal': { name: 'alpha' } },
    outro: { 'episode-badge': { series: 'alpha', number: 7 } },
};
// Words a template prints as fixed structure, not as claimed content.
const STRUCTURAL = { 'comparison-card': ['vs'], 'episode-badge': ['episode'], 'step-card': ['1', '2', '3'] };
const tokenize = value => String(value).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const leaks = [];
for (const [kind, templates] of Object.entries(SAMPLES)) {
    for (const [template, supplied] of Object.entries(templates)) {
        const cleaned = motionRoutes.cleanScenePlan(
            { beats: [{ kind, evidence: 'alpha beta', graphic: { kind: template, params: supplied } }] },
            {}, spoken, { [kind]: [template] }, TG.TEMPLATE_DEFAULTS, spoken,
        ).beats[0].graphic;
        assert.ok(cleaned, `${template}: an evidence-backed graphic is accepted`);
        const scene = composeSceneFromBrief('support graphic', { aspectRatio: '9:16', duration: 3, plan: { beats: [{ kind, text: 'alpha beta', graphic: cleaned }] } });
        const { clip } = flattenScene(scene.scene).placements.find(item => item.clip.template?.kind === template);
        const size = TG.templateSize(template, clip.template.params);
        const ctx = createCanvas(Math.ceil(size.w), Math.ceil(size.h)).getContext('2d');
        const drawn = [];
        const fillText = ctx.fillText.bind(ctx);
        ctx.fillText = (text, ...rest) => { drawn.push(String(text)); return fillText(text, ...rest); };
        for (const time of [0.6, 1.5, 2.6]) TG.drawTemplate(ctx, template, clip.template.params, time, 3);
        const allowed = [...tokenize(Object.values(supplied).join(' ')), ...(STRUCTURAL[template] || [])];
        const numeric = ['stat'].includes(kind) || template === 'episode-badge';
        // Counting animations pass through other digits; words must all be supplied.
        const bad = [...new Set(drawn.flatMap(tokenize))].filter(token => !(numeric && /^\d+$/.test(token))
            // Typed-on and wrapped text shows prefixes of supplied words.
            && !allowed.some(word => word.startsWith(token)));
        if (bad.length) leaks.push(`${template}: ${bad.join(', ')}`);
        if (template === 'data-counter') assert.ok(!drawn.some(text => text.includes('$')), 'data-counter invents no currency');
    }
}
assert.deepEqual(leaks, [], `template demo content reached the screen -> ${leaks.join(' | ')}`);

// A bare number is not a percentage, an episode number or a one-slice share.
const refused = (kind, template, params, source) => motionRoutes.cleanScenePlan(
    { beats: [{ kind, graphic: { kind: template, params } }] }, {}, source, { [kind]: [template] }, TG.TEMPLATE_DEFAULTS, source,
).beats[0]?.graphic;
assert.equal(refused('stat', 'circular-meter', { value: 40, label: 'creators' }, 'we help 40 creators'), undefined);
assert.equal(refused('outro', 'episode-badge', { series: 'creators', number: 40 }, 'we help 40 creators'), undefined);
assert.equal(refused('stat', 'donut-chart', { values: '40', labels: 'creators' }, 'we help 40 creators'), undefined);
assert.equal(refused('cta', 'end-card', { title: 'creators', cta: 'help', handle: '@invented' }, 'we help creators')?.params.handle || '', '');

console.log('Hybrid scene planner checks passed: validated template → transcript-grounded hybrid → animated editable timeline graphic.');
