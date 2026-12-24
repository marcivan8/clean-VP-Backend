/**
 * server/routes/motionRoutes.js
 *
 * R92: POST /api/motion/compose. An LLM writes the motion.
 *
 * Before R92 the LLM could only choose one of 26 preset ids. Here it writes a
 * MOTION SCRIPT per layer: beats from the verb vocabulary (slam-in, punch,
 * float, whip-out…), plus raw keyframes when no verb fits. Vocabulary and
 * validation both come from client/src/motion/MotionComposer.js, loaded with
 * import() the same way TemplateRenderer loads TemplateGraphics.js. The prompt,
 * the server check and the client renderer therefore use one vocabulary.
 *
 * Works with no AI at all: with no provider configured, or on any LLM failure,
 * the deterministic director (planMotionFromBrief) answers and the response
 * says `source: 'rules'`. The command never fails because the LLM is down.
 */

const express = require('express');
const path = require('path');
const { pathToFileURL } = require('url');
const { authenticateUser } = require('../../middleware/auth.js');
const { getAIClient, getAIFor, isAIConfigured, resolveModel, resolveProvider } = require('../../services/AIProvider');
const { sanitizeEditingStyle, isCalmStyle, sfxLevel } = require('../brain/editingStyles');
const { generateScenePlan, generateMotionScript, repairAndParseJSON } = require('../../services/motionProvider.js');
// R103 — the Motion Design Knowledge Base. Retrieval is deterministic and
// local (see MotionTechniqueIndex.js on why it is not the asset search engine
// yet), so an unreachable AI provider or an empty shortlist costs nothing:
// every path below treats a technique as a hint that may be absent.
const {
    findTechniques,
    shortlistForPlan,
    techniqueByName,
    motionForTechnique,
    promptLines,
} = require('../audio-engine/library/MotionTechniqueIndex.js');
const {
    VIBED_MOTION_KNOWLEDGE_VERSION,
    getKnowledgeForBrief,
    classifyPromptSkills,
    searchMotionKnowledge,
} = require('../knowledge/vibedMotionKnowledge.js');
const { buildMotionCraftSkill, buildMotionCriticSkill } = require('../knowledge/engineCraftSkills.js');
const { SFX_LIBRARY } = require('../audio-engine/library/starterLibrary.js');

const router = express.Router();

const COMPOSER_PATH = path.join(__dirname, '..', '..', 'client', 'src', 'motion', 'MotionComposer.js');
let composerPromise = null;
function loadComposer() {
    if (!composerPromise) composerPromise = import(pathToFileURL(COMPOSER_PATH).href);
    return composerPromise;
}

// Scene plans name visual treatments from the same library the browser uses
// to build them. Keep this lazy so unrelated motion routes do not load the
// scene composition graph during server startup.
const SCENE_COMPOSER_PATH = path.join(__dirname, '..', '..', 'client', 'src', 'motion', 'SceneComposer.js');
let sceneComposerPromise = null;
function loadSceneComposer() {
    if (!sceneComposerPromise) sceneComposerPromise = import(pathToFileURL(SCENE_COMPOSER_PATH).href);
    return sceneComposerPromise;
}
const TEMPLATE_GRAPHICS_PATH = path.join(__dirname, '..', '..', 'client', 'src', 'motion', 'TemplateGraphics.js');
let templateGraphicsPromise = null;
function loadTemplateGraphics() {
    if (!templateGraphicsPromise) templateGraphicsPromise = import(pathToFileURL(TEMPLATE_GRAPHICS_PATH).href);
    return templateGraphicsPromise;
}

const SCENE_COMPONENTS_BY_KIND = Object.freeze({
    intro: ['TitleSequence', 'KineticTitle'],
    point: ['KineticTitle', 'TitleSequence', 'LowerThird', 'Callout'],
    stat: ['StatCallout'],
    quote: ['QuoteCard', 'TitleSequence'],
    cta: ['CTAWidget', 'KineticTitle'],
    outro: ['TitleSequence', 'KineticTitle'],
});
// Curated, semantic picks from TemplateGraphics.js. Each id names a real
// renderer template and is exposed only for beats it can express honestly.
const SCENE_GRAPHICS_BY_KIND = Object.freeze({
    intro: ['editorial-title', 'framed-headline', 'kinetic-word-cards'],
    point: ['step-card', 'checklist', 'question-card', 'comparison-card', 'process-flow', 'concept-map', 'icon-label', 'phrase-chips'],
    stat: ['stat-grid', 'bar-chart', 'line-graph', 'h-bar-chart', 'donut-chart', 'funnel', 'data-counter', 'circular-meter'],
    quote: ['quote-card', 'comment-bubble', 'dm-bubble', 'reply-thread'],
    cta: ['cta-banner', 'end-card', 'logo-reveal'],
    outro: ['end-card', 'episode-badge', 'logo-reveal'],
});
const SCENE_GRAPHIC_REQUIRED_FIELDS = Object.freeze({
    'editorial-title': ['headline'], 'framed-headline': ['headline'], 'kinetic-word-cards': ['words'],
    'step-card': ['steps'], checklist: ['items'], 'question-card': ['question'],
    'comparison-card': ['beforeLabel', 'beforeVal', 'afterLabel', 'afterVal'], 'process-flow': ['steps'],
    'concept-map': ['center', 'nodes'], 'icon-label': ['text'], 'phrase-chips': ['phrases'],
    'stat-grid': ['values', 'labels'], 'bar-chart': ['values', 'labels'], 'line-graph': ['values'],
    'h-bar-chart': ['values', 'labels'], 'donut-chart': ['values', 'labels'], 'funnel': ['stages', 'values'],
    'data-counter': ['value', 'label'], 'circular-meter': ['value', 'label'],
    'quote-card': ['quote'], 'comment-bubble': ['text'], 'dm-bubble': ['text'], 'reply-thread': ['messages'],
    'cta-banner': ['text'], 'end-card': ['title', 'cta'], 'logo-reveal': ['name'], 'episode-badge': ['series', 'number'],
});
const SCENE_GRAPHIC_CONTENT_FIELDS = new Set([
    'headline', 'highlight', 'support', 'words', 'steps', 'title', 'items', 'question', 'beforeLabel', 'beforeVal',
    'afterLabel', 'afterVal', 'nodes', 'center', 'text', 'phrases', 'values', 'labels', 'stages', 'value', 'label',
    'quote', 'author', 'user', 'messages', 'users', 'cta', 'name', 'tagline', 'series', 'number',
]);
const SCENE_GRAPHIC_NON_FACT_FIELDS = new Set([
    'style', 'theme', 'tone', 'icon', 'shape', 'divider', 'direction', 'mark',
]);
const SCENE_GRAPHIC_ENUMS = Object.freeze({
    style: ['dark', 'light', 'card', 'minimal'], theme: ['dark', 'light'], tone: ['tip', 'warning', 'success', 'info'],
    shape: ['circle', 'square', 'rounded'], divider: ['vertical', 'horizontal'], direction: ['horizontal', 'vertical', 'left', 'right'],
    mark: ['underline', 'box', 'circle', 'none'],
});
const SCENE_BACKGROUND_KINDS = new Set(['gradient-wash', 'particles', 'light-sweep']);

function cleanSceneBackground(raw) {
    if (!raw || typeof raw !== 'object' || !SCENE_BACKGROUND_KINDS.has(raw.kind)) return null;
    const color = value => /^#[\da-f]{6}$/i.test(String(value || '')) ? String(value) : null;
    const background = { kind: raw.kind };
    if (color(raw.color)) background.color = color(raw.color);
    if (color(raw.color2)) background.color2 = color(raw.color2);
    if (raw.kind === 'gradient-wash') background.opacity = Number.isFinite(Number(raw.opacity))
        ? Math.max(0.08, Math.min(0.28, Number(raw.opacity))) : 0.18;
    if (raw.kind === 'particles') {
        background.count = Math.max(6, Math.min(24, Math.round(Number(raw.count) || 14)));
        background.size = Math.max(2, Math.min(6, Number(raw.size) || 3));
    }
    return background;
}

function sceneVisualCatalog(looks = {}) {
    return Object.fromEntries(Object.entries(SCENE_COMPONENTS_BY_KIND).map(([kind, components]) => [
        kind,
        components.flatMap(component => Object.keys(looks[component] || {}).map(preset => ({ component, preset }))),
    ]));
}

function sceneGraphicCatalog(templateDefaults = {}) {
    return Object.fromEntries(Object.entries(SCENE_GRAPHICS_BY_KIND).map(([kind, templates]) => [
        kind,
        templates.filter(template => Object.hasOwn(templateDefaults, template)),
    ]));
}

const MAX_LAYERS = 12;
const MAX_BRIEF = 600;

/** Sanitise the request's layer list. */
function cleanLayers(layers) {
    if (!Array.isArray(layers)) return [];
    return layers.slice(0, MAX_LAYERS).map(l => ({
        id: String(l?.id || '').slice(0, 80),
        kind: ['text', 'caption', 'image', 'sticker', 'video', 'shape'].includes(l?.kind || l?.type) ? (l.kind || l.type) : 'text',
        role: typeof l?.role === 'string' ? l.role.slice(0, 40) : '',
        name: typeof l?.name === 'string' ? l.name.slice(0, 80) : '',
        content: String(l?.content || l?.text || '').slice(0, 120),
        x: Number.isFinite(Number(l?.x)) ? Math.max(0, Math.min(100, Number(l.x))) : null,
        y: Number.isFinite(Number(l?.y)) ? Math.max(0, Math.min(100, Number(l.y))) : null,
        duration: Math.max(0.2, Math.min(600, Number(l?.duration) || 3)),
    })).filter(l => l.id);
}

/**
 * Build the LLM prompt. PURE, so the regression can assert on what the model
 * is told (vocabulary, limits, style rules).
 */
function buildMotionPrompt({ brief, skillGuidance = '', layers, catalog, editingStyle, useVibedStandards = false }) {
    const verbs = catalog.map(v => `- ${v.verb} (${v.group}): ${v.describe}`).join('\n');
    const layerLines = layers.map(l => `- id "${l.id}": ${l.kind}, ${l.duration.toFixed(2)} s${l.content ? `, text "${l.content}"` : ''}`).join('\n');
    const calm = editingStyle && isCalmStyle(editingStyle);
    const craftSkill = buildMotionCraftSkill({ brief, editingStyle });

    let standardsBlock = '';
    if (useVibedStandards) {
        const knowledge = getKnowledgeForBrief(brief, { editingStyle });
        standardsBlock = `\n\n${knowledge.promptBlock}\n`;
    }

    return `You are a senior motion designer. Write the animation for each layer below.

BRIEF FROM THE EDITOR: "${brief}"
${skillGuidance ? `ACTIVE EDITING SKILLS (guidance only; explicit request and source evidence take priority):\n${String(skillGuidance).slice(0, 4000)}\n` : ''}
${editingStyle ? `EDITING STYLE: ${editingStyle}.${calm ? ' Keep motion restrained: no slams, whips, glitches or shakes, energy at most 0.4.' : ''}` : ''}

LAYERS:
${layerLines}

VERB VOCABULARY (prefer these, they are tuned with real spring physics):
${verbs}

Each beat: {"verb": string, "at": seconds from the layer start (for "out" verbs: seconds BEFORE the end, usually 0), "duration": seconds (optional), "energy": 0..1, "direction": "up"|"down"|"left"|"right" (optional), "easing": optional}.
"anticipate": true (optional) adds a wind-up AGAINST the move just before it - a crouch before a hop, a lean right before flying left. It applies to emphasis and exit verbs only: an entrance has nothing on screen yet to pull back. Use it to give a move weight, not on every beat.

You may also add raw "animations" when no verb fits: {"startTime": s, "anchor": "in"|"out", "easing": name, "keyframes": [{"time": s from the animation start, "properties": {...}, "easing": optional}]}.
Animatable properties: x and y (offset in % of the frame, -120..120), scale (multiplier, 0..6), rotation (degrees), opacity (0..1), blur (px, 0..60), glow (px, 0..60), reveal (0..1, text type-on).
Easings: linear, easeOutCubic, easeInOutSine, easeOutExpo, easeInExpo, backOut, backIn, spring, springGentle, springWobbly, springStiff, springSnappy, springSlow, "cubic-bezier(a,b,c,d)", "spring(stiffness,damping)", "steps(n)".

AFTER EFFECTS MOTION ENGINE (optional per-layer capabilities):
- expressions: e.g. {"scale": "1 + audioAmp('bass') * 0.2", "x": "wiggle(2, 8)", "rotation": "loopOut('pingpong')"}
- trackMatte: e.g. {"mode": "alpha"|"alpha-inverted"|"luma"|"luma-inverted", "sourceLayerId": "<id>"}
- parentId: e.g. "<parent layer id>" (child layers inherit parent transforms with cycle safety)
- trim: e.g. {"trimStart": 0..1, "trimEnd": 0..1, "trimOffset": 0..360} for vector shapes and draw-on paths
- blendMode: e.g. "source-over"|"multiply"|"screen"|"overlay"|"color-dodge"|"darken"|"lighten"

Design rules:
- Every layer gets ONE entrance at 0, and an exit unless it is shorter than 1 s.
- Emphasis beats land on meaning (the key word, a number), not at random.
- Vary the motion between layers so the edit does not feel templated, but keep one visual language.
- Follow-through: a stack that arrives one line at a time must LEAVE one line at a time too, in reverse: whatever arrived last goes first. Lines that vanish together on one frame are the clearest sign of machine-made motion.
- Secondary action: when two layers move together, do not give them the same verb at the same instant. A backdrop arrives first and quieter; a decoration lands after the words it punctuates.
- Respect the brief's energy. "subtle" or "elegant" means small values and sine or gentle springs; "punchy" means fast entrances, springSnappy and overshoot.
- Keep everything inside each layer's duration.
${craftSkill}${standardsBlock}

Reply with JSON only: {"layers": {"<layer id>": {"beats": [...], "animations": [...]}}, "notes": "one short sentence on the motion idea"}`;
}

router.post('/compose', authenticateUser, async (req, res) => {
    // Rate limiter: mounted under aiLimiter in index.js (LLM call).
    const { brief, layers, editingStyle } = req.body || {};
    const skillGuidance = String(req.body?.skillGuidance || '').trim().slice(0, 4000);
    const projectSeed = String(req.body?.projectId || '').slice(0, 100);
    try {
        const composer = await loadComposer();
        const style = sanitizeEditingStyle(editingStyle);
        const result = await generateMotionScript({
            brief,
            skillGuidance,
            layers,
            editingStyle: style,
            seed: projectSeed,
            composer,
            buildPrompt: (args) => buildMotionPrompt({ ...args, useVibedStandards: true }),
            cleanLayers,
        });
        return res.json({
            source: result.source,
            layers: result.layers,
            notes: result.notes,
        });
    } catch (err) {
        if (err.message && err.message.includes('layers is required')) {
            return res.status(400).json({ error: err.message });
        }
        console.error('[motionRoutes /compose] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

/**
 * R92 round C: the editorial plan for one short (agent/shortPolish.js). The
 * LLM writes the hook headline (what a top creator would put on screen in
 * the first second), the words worth emphasising, and a one-line motion brief
 * for the title. Rules fallback in the client when this fails or no AI is set.
 */
function buildShortPlanPrompt({ text, platform, duration, performanceGuidance = '' }) {
    const guidance = String(performanceGuidance || '').trim().slice(0, 500);
    return `You are the editor of a top ${platform} account. This is the transcript of a ${Math.round(duration)} s short:
"""${text}"""

${guidance ? `User-approved lessons from prior Vibed posts (apply only when relevant and never invent claims): ${guidance}\n` : ''}

Write:
- "headline": the on-screen hook for the first second, 3 to 7 words, no emoji, no hashtags, no quotes, in the transcript's language. It must make a viewer stop scrolling and match what is actually said.
- "keywords": up to 10 single words from the transcript that deserve emphasis in the captions (numbers, results, strong nouns or verbs).
- "titleBrief": one short sentence describing how the headline should move (for example "slams in, punches on the number, whips out").
- "cameraEnergy": "low", "standard", or "high" for the camera movement across the short. Follow approved guidance about framing or pacing when it applies; otherwise use "standard".

Reply with JSON only: {"headline": "...", "keywords": ["..."], "titleBrief": "...", "cameraEnergy": "standard"}`;
}

function cleanShortPlan(raw) {
    const headline = String(raw?.headline || '').replace(/["#\u{1F300}-\u{1FAFF}]/gu, '').trim().split(/\s+/).slice(0, 8).join(' ').slice(0, 70);
    const keywords = (Array.isArray(raw?.keywords) ? raw.keywords : []).map(k => String(k || '').trim().split(/\s+/)[0]).filter(Boolean).slice(0, 10).map(k => k.slice(0, 30));
    const titleBrief = String(raw?.titleBrief || '').slice(0, 160);
    const cameraEnergy = ['low', 'standard', 'high'].includes(raw?.cameraEnergy) ? raw.cameraEnergy : 'standard';
    return headline.split(' ').length >= 2 ? { headline, keywords, titleBrief, cameraEnergy } : null;
}

/**
 * The vocabulary SceneDirector.js decides from (client/src/motion/
 * SceneDirector.js: BEAT_KINDS, TONES). Mirrored here as plain constants
 * rather than dynamically imported, because cleanScenePlan() below is pure
 * and synchronous — it is unit-tested directly with no server or AI
 * involved — and this vocabulary is small and stable. Keep both lists in
 * sync with SceneDirector.js if either changes.
 */
const BEAT_KINDS = ['intro', 'point', 'stat', 'quote', 'cta', 'outro'];
const TONE_KEYS = ['premium', 'technology', 'viral', 'editorial', 'warm'];

/**
 * R101 — mirrors client/src/motion/MotionComposer.js's VERBS, grouped the
 * same way ('in'/'emphasis'/'out' — 'hold' verbs are for footage, not a
 * beat's text, so they are deliberately left out here). Lets a beat suggest
 * its own motion; SceneComposer.cleanMotionOverride validates it again
 * client-side before it ever reaches composeMotion, so this server-side
 * check only keeps obviously-wrong values out of the plan early.
 */
const ENTER_VERBS = ['fade-in', 'rise-in', 'drop-in', 'slide-in', 'slam-in', 'pop-in', 'zoom-in', 'whip-in', 'swing-in', 'spin-in', 'blur-in', 'typewriter', 'word-reveal', 'glitch-in', 'wipe-in'];
const EMPHASIS_VERBS = ['punch', 'pulse', 'shake', 'wobble', 'nod', 'flash', 'jiggle', 'bounce'];
const HOLD_VERBS = ['float', 'breathe', 'sway', 'drift', 'push-in'];
const EXIT_VERBS = ['fade-out', 'sink-out', 'fly-out', 'shrink-out', 'blur-out', 'whip-out', 'slide-out', 'zoom-out'];

/**
 * R95 PHASE 4 — the words for a designed sequence.
 *
 * The director (client/src/motion/SceneDirector.js) decides the STRUCTURE
 * from the brief: tone, which beats, how many, their pacing. What it will not
 * do is invent the claims — a brief that asks for "three benefits" without
 * saying what they are gets editable placeholders, because writing marketing
 * copy the user never approved into their video is worse than an empty slot.
 *
 * This route is where those words can come from instead: the brief, plus the
 * transcript when there is one, turned into a title, the points and a call to
 * action. No key configured or the model fails and the client simply keeps its
 * placeholders, so the feature degrades to "structure only" rather than
 * breaking.
 */
function sceneSfxCatalogFor(text, level = 'full', limit = 20) {
    const tokens = [...new Set(String(text || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])];
    const allowed = SFX_LIBRARY.filter(asset => level !== 'none' && (level !== 'subtle' || Number(asset.energyLevel || 0) <= 3));
    const ranked = allowed.map(asset => {
        const searchable = [asset.name, asset.displayName, asset.description, asset.category,
            ...(asset.searchKeywords || []), ...(asset.bestUseCases || []), ...(asset.editingIntents || []),
            ...(asset.emotionTags || [])].join(' ').toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (searchable.includes(token) ? (token.length > 5 ? 2 : 1) : 0), 0);
        return { asset, score };
    }).sort((a, b) => b.score - a.score || Number(a.asset.energyLevel || 0) - Number(b.asset.energyLevel || 0));
    return ranked.slice(0, Math.max(0, Math.min(24, limit))).map(({ asset }) => ({
        key: String(asset.name || '').slice(0, 100),
        name: String(asset.displayName || asset.name || '').slice(0, 100),
        description: String(asset.description || '').slice(0, 180),
        category: String(asset.category || '').slice(0, 40),
        keywords: (asset.searchKeywords || []).slice(0, 8).map(value => String(value).slice(0, 40)),
        bestUseCases: (asset.bestUseCases || []).slice(0, 4).map(value => String(value).slice(0, 80)),
        intents: (asset.editingIntents || []).slice(0, 8),
        duration: Number(asset.duration) || 0,
        energy: Number(asset.energyLevel) || 0,
        recommendedVolume: Number(asset.recommendedVolume) || 0.6,
    }));
}

function buildScenePlanPrompt({ brief, skillGuidance = '', transcript, beats, tone, platform, aspectRatio = '16:9', referenceStyle = null, brandKit = null, techniques = [], useVibedStandards = false, visualCatalog = {}, graphicCatalog = {}, graphicParamCatalog = {}, sfxCatalog = [], timelineAnchored = false, autoCreative = false, editingStyle = '' }) {
    // R103 — the shortlist retrieved from the knowledge base for THIS brief.
    // Absent (an older caller, or nothing scored) means the block is simply
    // not in the prompt and the model free-forms verbs exactly as before.
    const techLines = Array.isArray(techniques) && techniques.length > 0 ? promptLines(techniques) : [];
    const techBlock = techLines.length > 0
        ? [
            '',
            'These are motion techniques from the library, with the craft reason for each.',
            'Prefer giving a beat a "technique" (its id) over writing your own verbs - the',
            'technique carries timing and energy that have already been judged to work:',
            ...techLines,
            '',
            'Put the id in the beat as "technique": "<id>". Only fall back to writing your own',
            '"motion" object when none of these fits what the beat has to do.',
        ]
        : [];

    const standardsLines = useVibedStandards
        ? [
            '',
            `--- VIBED Motion & Video Standards (v${VIBED_MOTION_KNOWLEDGE_VERSION}) ---`,
            getKnowledgeForBrief(brief, { transcript, platform, tone }).promptBlock,
        ]
        : [];
    const craftSkill = buildMotionCraftSkill({ brief, transcript, platform, tone });
    const referenceBlock = referenceStyle ? [
        '',
        'REFERENCE EDIT MAP (guidance only; never use the reference media as timeline footage):',
        JSON.stringify(referenceStyle),
            'Use each sampled referenceEditMap entry to distinguish the main shot, overlay/cutaway, spoken caption, and separate overlay text. Map each role to the most relevant source footage and its source transcript; keep the main speaker audible/visible under overlays when the reference does. Match the reference composition, layer hierarchy, and sequence rhythm where supported by samples. Captions must reflect source audio, never copied reference dialogue. Match transitions only at sampled boundaries with explicit transition evidence; otherwise leave cuts clean. Match audible sound design only when there is reliable audio evidence and a suitable project SFX asset; never claim an SFX is present based on silent visual samples. Keep reference media off the timeline and keep every element frame-safe.',
    ] : [];
    const brandBlock = brandKit ? [
        '',
        'PROJECT BRAND KIT (apply consistently to new graphic design unless the user explicitly requests a different treatment):',
        JSON.stringify(brandKit),
        'Use the supplied display/body fonts and brand colors as the design system. Preserve text contrast and legibility. The brand kit logo is available to the editor for logo-capable templates; never redraw or invent a replacement logo.',
    ] : [];

    const hasStructure = Array.isArray(beats) && beats.length > 0;
    const visualLines = Object.entries(visualCatalog).map(([kind, options]) =>
        `- ${kind}: ${(options || []).map(option => `${option.component}/${option.preset}`).join(', ')}`
    );
    const graphicLines = Object.entries(graphicCatalog).map(([kind, options]) =>
        `- ${kind}: ${(options || []).map(template => {
            const fields = graphicParamCatalog[template] || [];
            return `${template}(${fields.map(field => `${field.name}${field.required ? '*' : ''}`).join(', ')})`;
        }).join('; ')}`
    );
    const visualDirection = [
        '',
        'DIRECT EACH BEAT AS A BUILDABLE SCENE, not just a line of copy.',
        'For a beat without a typed graphic, choose one text/component treatment from this exact component/preset catalog:',
        ...(visualLines.length ? visualLines : ['- No visual catalog is available; omit visual selections.']),
        'When no graphic is selected, add "visual":{"component":"...","preset":"..."} and a short "direction" describing the composition/action and how it advances the sequence.',
        'For an explanatory composition, choose at most ONE typed graphic instead; it replaces the default text component and carries its own hierarchy:',
        ...(graphicLines.length ? graphicLines : ['- No graphic templates are available; omit graphic selections.']),
        'Graphic data and labels must come from the transcript or brief. For charts, use only numbers actually spoken. Use compact labels and no imageUrl or raw scene/layer data.',
        'Use the exact parameter names shown in the catalog; * marks a required field. List-like values are comma-separated strings unless the field clearly represents a single title or label. Omit a graphic if you cannot supply its required fields from evidence.',
        ...(transcript ? ['For each intro, point, quote, or stat beat, include "evidence": a short exact, contiguous excerpt copied from the transcript that supports the beat. Never use a paraphrase as evidence. Omit a beat when no transcript phrase supports it. A CTA is allowed only when the brief requests it or the transcript contains an invitation.'] : []),
        'Use the available composition controls when they serve the spoken idea: optional per-beat palette, vector, particles, placement, spatial, camera, cadence, motionPath, effects, runs, or atmosphere. Keep generated geometry bounded and purposeful; never emit code, SVG markup, image URLs, or arbitrary raw nodes.',
        ...(sfxCatalog.length ? ['Sound may be designed with the motion: select at most one exact asset from the supplied SFX catalog for a beat, state its purpose, exact transcript evidence, and whether it should lead the entrance, land on the action, or follow its resolution. Do not add a sound simply because a graphic exists.'] : []),
        ...(sfxCatalog.length ? [
            '',
            'SOUND DESIGN CATALOG (these are the actual SFX assets available in the editor library; choose by meaning and intended use, not by filename alone):',
            JSON.stringify(sfxCatalog),
            'A beat may include one optional sfx object: {"asset":"<catalog key>","purpose":"why this sound supports this visual beat","trigger":"before"|"on"|"after","evidence":"exact contiguous transcript words"}. Omit it when sound adds no clear value. Never invent an asset name. Place a whoosh/riser just before a motion/reveal, a click/pop exactly at a small UI/text reveal, and an impact only on a real visual hit; choose Foley/ambience only when the pictured action/setting supports it. Keep dialogue intelligible and avoid repetitive cues. The exact evidence phrase anchors the cue to the timeline.',
            ...(editingStyle === 'talking_head' ? ['Talking-head sound effects must stay soft; do not choose high-energy impacts.'] : []),
        ] : []),
        ...(autoCreative ? [
            `ROKA AUTONOMOUS CREATIVE DIRECTION (style: ${editingStyle || 'talking_head'}): build the visual language from this video's ideas, not from a fixed style recipe or a repeated stock layout. Decide which spoken moments benefit from graphics, how many scenes the story needs, and how each one should look and move. Use original editable generatedArtwork or generated3D when a custom illustration, object, comparison, process, place, or metaphor will clarify the words; use catalog components only when they genuinely fit. Vary composition, palette, typography, per-layer shadow/glow, animation, and camera choreography according to each concept. Do not force a graphic on every line. Ground all factual claims and labels in the transcript or brief, and omit anything speculative.`,
            'You may author the complete editable composition directly as "authoredScene" using the editor SceneSchema. Prefer that when a concept needs coordinated layers, groups, masks, effects, vector paths, custom keyframes, or a 3D scene. The scene must fit the supplied frame and duration, use seconds for timing and percent x/y transforms, and contain only editor-supported scene nodes and effects. Build scenes from native editable text/shape/group/composition nodes; use shape.vector for vector art and template.kind="3d-scene" with a bounded editable scene payload for 3D. Do not return code, expressions, URLs, external assets, or unsupported AE-only concepts.',
            'A valid authoredScene has {"schemaVersion":1,"name":"...","frame":{"aspectRatio":"16:9","w":1920,"h":1080},"duration":8,"nodes":[{"id":"...","type":"group|composition|text|shape|image|sticker","name":"...","start":0,"duration":3,"transform":{"x":50,"y":50,"scale":1,"rotation":0,"opacity":1},"size":{"w":600,"h":240},"style":{"fontFamily":"Inter","fontSize":64,"fontWeight":700,"color":"#FFFFFF","fill":"#7C3AED","stroke":"#FFFFFF","strokeWidth":2},"content":"...","vector":{"kind":"path","pathData":"M ...","fill":"#7C3AED"},"template":{"kind":"3d-scene","params":{"scene":{"objects":[]}}},"effects":[{"kind":"glow","params":{"color":"#7C3AED","intensity":0.5,"radius":12}}],"animations":[{"startTime":0,"duration":0.6,"keyframes":[{"time":0,"properties":{"opacity":0,"scale":0.9},"easing":"easeOutCubic"},{"time":0.6,"properties":{"opacity":1,"scale":1},"easing":"easeOutCubic"}]}],"children":[]}],"meta":{"rationale":"..."}}. Omit irrelevant fields. Keep each composition readable and purposeful, with stable unique IDs, groups only where parts move together, and no more than 64 total nodes or 8 nesting levels.',
            ...(referenceStyle
                ? ['Interview and Podcast use reference-guided visuals only when a reference is attached: reproduce the evidenced graphic roles and composition from the reference, adapt words and speakers to source footage, and do not invent extra decorative graphics.']
                : ['Interview and Podcast automatic visual generation remains disabled. Preserve clean Interview/Podcast footage and their existing speaker-card rules. A direct, explicit user request for a specific graphic is handled separately.']),
        ] : [
            'For original artwork, author up to 18 editable vector layers in generatedArtwork. Group parts that move together with a shared groupId and define that assembly once in illustrationGroups with its own motionPath or keyframes. Keep anchors, endpoint labels, and scenery outside the moving assembly. Give layers independent keyframes for details such as wheel rotation, light pulses, or draw-on reveals. For original 3D artwork, author up to 24 editable objects, with object-level transforms/keyframes, useful materials/lights, and camera keyframes where they improve the explanation.',
        ]),
        'Make adjacent beats visibly distinct while keeping one visual identity. The selected component/preset or typed graphic is executed by the scene composer; never name options outside the catalog.',
        'Composition craft: give each beat one clear focal element; use supporting text or accents only when they add hierarchy or explain the spoken point. Preserve negative space around the speaker and keep text inside platform-safe regions. Use stagger only when multiple layers should arrive in sequence; avoid making every layer move at once.',
        'Motion craft: choose a deliberate entrance, readable hold and purposeful exit from the selected technique. Prefer eased spatial movement for entrances and exits; reserve linear motion for intentional continuous drift or travel. Keep emphasis brief and subordinate to the message. Do not add motion or decoration that competes with the dialogue.',
        'Typography craft: keep each on-screen phrase short enough to read at phone size, use one display treatment per beat, and make supporting copy visibly subordinate. Do not cover faces, hands, or important source details.',
        'Optionally add one restrained full-frame background motion only when it improves the scene: {"kind":"gradient-wash"|"particles"|"light-sweep","color":"#RRGGBB","color2":"#RRGGBB","opacity":0.08..0.28,"count":6..24,"size":2..6}. Prefer a low-opacity gradient wash; particles or a light sweep should be sparse. Keep the speaker and readable text clear.',
    ];
    if (hasStructure) {
        // The caller already decided the structure (an explicit tone/beat
        // list) — this is the original, narrower job: just write the words
        // for a sequence whose shape is already fixed.
        const asked = beats.join(', ');
        return [
            'You write on-screen text for motion graphics in a video. Short, concrete, no hype.',
            '',
            `The brief: "${brief}"`,
            ...referenceBlock,
            ...brandBlock,
            skillGuidance ? `ACTIVE EDITING SKILLS (guidance only; explicit user requests and source evidence take priority):\n${String(skillGuidance).slice(0, 4000)}` : '',
            craftSkill,
            tone ? `The tone: ${tone}.` : '',
            platform ? `It will be posted on ${platform}.` : '',
            transcript ? `What is said in the video (use it for the facts, do not quote it at length):\n"""${transcript}"""` : 'There is no transcript, so work from the brief alone.',
            '',
            `The sequence has these beats, in order: ${asked}.`,
            ...visualDirection,
            '',
            'Rules:',
            '- A title of 2 to 7 words. No full stop. Never a hashtag or an emoji.',
            '- Each point is 2 to 6 words, a benefit or a fact, each one different.',
            '- A call to action of 2 to 5 words, an instruction.',
            '- A stat beat needs a short value ("+184%", "3x", "12 min") and a label of 2 to 4 words.',
            '- Invent nothing that is not in the brief or the transcript. Leave a field out rather than guess.',
            '',
            ...techBlock,
            ...standardsLines,
            '',
            'Reply as JSON only:',
            '{"title":"...","points":["...","..."],"cta":"...","stat":{"value":"...","label":"..."},"background":{"kind":"gradient-wash","color":"#00E5FF","color2":"#8A2BE2","opacity":0.16},"beats":[{"kind":"point","text":"...","visual":{"component":"KineticTitle","preset":"creator"},"direction":"The benefit builds as a compact two-line headline"}]}',
        ].filter(Boolean).join('\n');
    }
    // R101 PHASE 1 — no structure was handed in: decide the tone AND the
    // ordered beat sequence together with the words, instead of only ever
    // filling in text for a shape SceneDirector's regex already fixed.
    return [
        'You are a motion-graphics director for short social videos. Decide the tone, the ordered sequence of on-screen beats, and write the words for them - all from the brief. Short, concrete, no hype.',
        '',
        `The brief: "${brief}"`,
        ...referenceBlock,
        ...brandBlock,
        skillGuidance ? `ACTIVE EDITING SKILLS (guidance only; explicit user requests and source evidence take priority):\n${String(skillGuidance).slice(0, 4000)}` : '',
        craftSkill,
        platform ? `It will be posted on ${platform}.` : '',
        `Author any full scene for the editor frame aspect ratio ${aspectRatio}.`,
        transcript ? `What is said in the video (use it for the facts, do not quote it at length):\n"""${transcript}"""` : 'There is no transcript, so work from the brief alone.',
        '',
        `Pick ONE tone from: ${TONE_KEYS.join(', ')}.`,
        `Each beat has a "kind", one of: ${BEAT_KINDS.join(', ')}. Typical sequences open with "intro", use "point" for benefits, features or steps, "stat" for one figure worth a callout, "quote" for a testimonial, and close with "cta" when the brief implies a call to action.`,
        'Decide how many beats and which kinds actually fit the brief - do not force a shape it does not ask for.',
        ...(timelineAnchored ? [
            autoCreative
                ? 'This is a full-edit ROKA creative direction pass. Let the story determine the number, pacing, and form of beats. Plan only moments that benefit from a visual, up to the scene-plan capacity; a clean stretch with no graphic is better than filler.'
                : 'This is a full-edit motion pass. Plan 4–8 short, distinct graphics beats across the source video, not one long title or one continuous overlay.',
            'Use 2–7 word on-screen phrases grounded in the transcript. Give each beat a short exact evidence excerpt. Keep the evidence excerpts in spoken order so each graphic can be timed to the words that support it.',
            'Build a considered visual progression: opening hook, a few varied explanatory/emphasis compositions where the dialogue supports them, and a restrained close. Vary composition and motion purposefully while preserving one coherent art direction. Do not invent a CTA or factual claims.',
        ] : []),
        ...visualDirection,
        'Optionally add one restrained full-frame background motion only when it improves the scene: {"kind":"gradient-wash"|"particles"|"light-sweep","color":"#RRGGBB","color2":"#RRGGBB","opacity":0.08..0.28,"count":6..24,"size":2..6}. Prefer a low-opacity gradient wash; particles or a light sweep should be sparse. Keep the speaker and readable text clear.',
        '',
        'A beat MAY also suggest its own "motion" when the tone\'s usual treatment would undersell it (a standout number, the final call to action) - most beats should leave "motion" out and let the tone\'s own default carry them:',
        `  "enter" (required if "motion" is given): one of ${ENTER_VERBS.join(', ')}`,
        `  "emphasis" (optional): one of ${EMPHASIS_VERBS.join(', ')}, or omit it`,
        `  "hold" (optional): one of ${HOLD_VERBS.join(', ')} (float, breathe, sway, drift, push-in) to eliminate dead static holds`,
        `  "exit" (optional): one of ${EXIT_VERBS.join(', ')}, or omit it`,
        '  "energy": 0 (subtle) to 1 (maximal), omit for a moderate default',
        '  "anticipate": true (optional) - the beat winds up against its own move just before it, which gives a punch or a whip-out weight. Leave it out for calm treatments, where it reads as a stutter.',
        '',
        'A beat MAY also add advanced generative motion design layers and custom styling for ANY subject (travel, automotive, food, sports, branding, tech, etc.):',
        '  "cadence": "12fps-tactile" | "smooth-60fps" | "posterize-8fps" | "cinematic-24fps" (use "12fps-tactile" for Vox/Johnny Harris paper-craft stop-motion on twos; "smooth-60fps" for sleek tech/commercial)',
        '  "camera": {"kind": "dolly-in"|"dolly-out"|"whip-pan"|"handheld-drift"|"pan-right"|"pan-left"|"tilt-up"|"altitude-zoom"|"orbital-roll", "intensity": 0.1..1.0, "duration": s} for virtual cinematic camera choreography',
        '  "motionPath": {"points": [[x1, y1], [x2, y2], ...], "bank": 0..1.2, "spin": 0..720, "autoOrient": true, "easing": "easeInOutCubic"} for objects traveling across the frame (e.g. car driving from A to B, flight route, moving pointer)',
        '  "leaderLine": {"target": [x, y], "label": [x, y], "pointer": "dot"|"arrow"|"crosshair", "drawDuration": 0.8} for technical spec callouts pointing to landmarks, product features, or map points',
        '  "mockup": {"kind": "phone-frame"|"browser-window"|"code-terminal"|"tablet-frame", "scroll": 0..1} for presenting digital interfaces and software workflows',
        '  "kineticBadge": {"kind": "circular-stamp"|"rotating-seal"|"wobbly-sticker"|"award-ribbon", "text": "...", "rpm": 12} for rotating seal stamps and organic sticker badges',
        '  "textPath": {"data": "M...", "startOffset": 0..1, "autoOrient": true} to flow kinetic typography along curved bezier paths and wave trajectories',
        '  "charAnim": {"kind": "stagger"|"wave"|"typewriter"|"random-in", "stagger": 0.02..0.1, "energy": 0.5..1.0} for per-character cascading motion',
        '  "atmosphere": {"grain": 0.1..0.8, "halation": 0.1..0.8, "lightLeak": 0.1..0.8, "scanlines": 0.1..0.8, "vignette": 0.1..0.8, "paper": 0.1..0.8} for tactile film and paper textures',
        '  "runs": [{"text": "WORD", "fontFamily": "Anton"|"Montserrat"|"Inter"|"Playfair Display", "fontSize": 32..140, "fontWeight": "400"|"700"|"900", "color": "#RRGGBB"}, ...] for mixed typography and multi-font emphasis in the same sentence',
        '  "palette": {"text": "#RRGGBB", "sub": "#RRGGBB", "accent": "#RRGGBB", "background": "#RRGGBB"} to specify custom branding or scene color palettes',
        '  "spatial": {"rx": -25..25, "ry": -25..25, "depth": 10..80} for 3D card tilt & spatial perspective',
        '  "placement": "behind_speaker" | "behind_subject" | "front" (use "behind_speaker" to sandwich kinetic text behind the presenter)',
        '  "particles": {"kind": "sparks"|"dust"|"bokeh"|"neon-embers"|"confetti", "count": 20..150, "speed": 0.5..2.5, "color": "#RRGGBB"} for atmospheric particles',
        '  "vector": {"kind": "circular-meter"|"line-graph"|"progress-bar"|"circle-callout"|"arrow"|"bar-chart"|"location-badge"|"timeline-steps"|"process-flow"|"route-line"|"star"|"polygon"} for animated data callouts, geographic routes and accents',
        '  "generatedArtwork": [{"id":"car-body","groupId":"car","kind":"path","x":120,"y":160,"w":760,"h":680,"pathData":"M 220 680 C 280 180 720 180 780 680 Z","fill":"#7C3AED","stroke":"#FFFFFF","strokeWidth":8,"animations":[{"startTime":0,"duration":2.4,"keyframes":[{"time":0,"properties":{"opacity":0,"scale":0.92}},{"time":0.5,"properties":{"opacity":1,"scale":1}}]}],"shadow":{"color":"#000000","blur":12,"offsetX":0,"offsetY":4},"effects":[{"kind":"glow","params":{"color":"#7C3AED","intensity":0.75,"radius":18,"threshold":0.7}}]}], "illustrationGroups": [{"id":"car","name":"Car assembly","motionPath":{"points":[[20,60],[80,40]],"duration":2.4,"easing":"easeInOutCubic"}}] for original editable vector artwork; normalized canvas is 0..1000; use groupIds to animate assemblies together while static landmarks remain separate; individual layers may set their own keyframes, shadow, and glow',
        '  "generated3D": {"camera":{"z":8,"lookAt":{"x":0,"y":0,"z":0},"animations":[{"startTime":0,"duration":2.4,"keyframes":[{"time":0,"properties":{"yaw":-8}},{"time":2.4,"properties":{"yaw":8}}]}]},"ambient":0.3,"lights":[{"type":"point","position":{"x":-3,"y":4,"z":6},"intensity":0.9,"color":"#FFFFFF"}],"objects":[{"id":"car-body","type":"mesh","name":"car body","vertices":[{"x":0,"y":1,"z":0},{"x":-1,"y":0,"z":0},{"x":1,"y":0,"z":0}],"faces":[[0,1,2]],"position":{"x":0,"y":0,"z":0},"color":"#7C3AED","animations":[{"startTime":0,"duration":2.4,"keyframes":[{"time":0,"properties":{"x":-4}},{"time":2.4,"properties":{"x":4}}]}]}]} for an original editable 3D composition with a real camera move and per-object animation',
        '  "trim": {"trimStart": 0..1, "trimEnd": 0..1, "trimOffset": 0..360} for vector and SVG draw-on reveals',
        '  "expressions": {"scale": "audioAmp(\'bass\') * 0.15 + 1.0", "position": "wiggle(2, 8)"} for living physics',
        '  "effects": ["glow", "chromatic-aberration", "motion-blur"] for cinematic polish',
        'For generatedArtwork, use only path, rect, circle, ellipse, polygon, star, arrow, or capsule (up to 18 layers per beat). Each layer may set a stable id, optional groupId, up to 4 animations (each up to 8 keyframes using x, y, scale, scaleX, scaleY, rotation, opacity, blur, glow, or reveal), and an independent motionPath. illustrationGroups is an optional array of {id,name,motionPath,animations}; group motion moves only its members. Prefer group motion for a vehicle/process assembly, and keep Point A, Point B, route lines, labels, and background as separate ungrouped layers unless they should move with it. Use exact transcript evidence to place the whole illustration over the relevant spoken beat. For generated3D, use up to 24 objects with per-object animations (position x/y/z, rotationX/Y/Z, scale, opacity; up to 4 animations and 8 keyframes each), stable ids and parentId to assemble moving parts; camera supports its own animations. Meshes may use up to 512 vertices and 512 faces. Optional per-layer shadow: {"color":"#000000","blur":0..48,"offsetX":-80..80,"offsetY":-80..80}. Use up to two per-layer effects from the renderer catalog above, with bounded parameters; use only parameters relevant to the chosen effect. Effects belong only to that vector layer. Keep meshes simple, watertight where practical, and within a small centered volume.',
        '',
        'Rules:',
        '- At most 8 beats.',
        '- An "intro", "point" or "quote" beat\'s "text" is 2 to 7 words, a benefit or a fact. Number "point" beats with a two-digit "kicker" ("01", "02"...).',
        '- A "cta" beat\'s "text" is 2 to 5 words, an instruction.',
        '- A "stat" beat needs a short "value" ("+184%", "3x", "12 min") and a "label" of 2 to 4 words.',
        '- No full stops, hashtags or emoji anywhere.',
        '- Invent nothing that is not in the brief or the transcript. Leave a field, or a whole beat\'s "text", out rather than guess - an empty "text" is fine and becomes an editable placeholder.',
        '',
        ...techBlock,
        ...standardsLines,
        '',
        'Reply as JSON only:',
        '{"tone":"...","authoredScene":{"schemaVersion":1,"name":"...","frame":{"aspectRatio":"16:9","w":1920,"h":1080},"duration":8,"nodes":[{"id":"group-1","type":"group","name":"...","start":0,"duration":8,"transform":{"x":0,"y":0,"scale":1,"rotation":0,"opacity":1},"animations":[],"children":[{"id":"shape-1","type":"shape","name":"...","start":0,"duration":3,"transform":{"x":50,"y":50,"scale":1,"rotation":0,"opacity":1},"size":{"w":600,"h":240},"vector":{"kind":"path","pathData":"M ...","fill":"#7C3AED"},"animations":[{"startTime":0,"duration":0.6,"keyframes":[{"time":0,"properties":{"opacity":0,"scale":0.9}},{"time":0.6,"properties":{"opacity":1,"scale":1}}]}]}]}]},"beats":[{"kind":"point","text":"...","evidence":"exact words from transcript","direction":"..."}]}',
    ].filter(Boolean).join('\n');
}

/** Strip the things a model adds that on-screen text should never carry. */
function cleanLine(value, { maxWords, maxChars = 80 }) {
    // A model that answers with an object or a number is not giving us text:
    // String({}) is "[object Object]", which passes every filter below and
    // would be put on screen as if it were a headline.
    if (typeof value !== 'string') return '';
    let s = value.trim();
    if (!s) return '';
    // Order matters: strip the hashtags and emoji FIRST, then the wrapping
    // quotes, or a quote left behind by "...text" #tag stays on the end.
    s = s.replace(/#\w+/g, '');
    s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '');
    s = s.replace(/\s+/g, ' ').trim();
    s = s.replace(/^["'“”«»\s]+|["'“”«»\s]+$/g, '');
    // On-screen text carries no trailing punctuation, and no "!!".
    s = s.replace(/[.,;:!?]+$/, '').trim();
    if (s.length < 2) return '';
    if (maxWords) s = s.split(' ').slice(0, maxWords).join(' ');
    return s.slice(0, maxChars).trim();
}

/**
 * Keep only what is usable. Returns null when there is nothing left, so the
 * client keeps its placeholders rather than showing a half-filled sequence.
 */
/**
 * One beat of an AI-decided sequence: {kind, text?, kicker?, value?, label?}.
 * Only `kind` is required — "invent nothing" means a beat the model left
 * wordless (no `text`) is kept as-is, not dropped, so SceneDirector still
 * shows it as an editable placeholder rather than silently losing a beat.
 */
/**
 * R101 — a beat's own motion suggestion, cleaned field by field: a missing
 * or unrecognised entrance means nothing usable here at all (there is no
 * sane beat with no way to arrive), but emphasis/exit are each independently
 * optional — a model that names a good entrance and nothing else still gets
 * that much, rather than the whole suggestion being discarded over one bad
 * field.
 */
function cleanMotion(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const enter = ENTER_VERBS.includes(raw.enter) ? raw.enter : null;
    if (!enter) return null;
    // `null` is kept as an explicit "no emphasis/exit at all" (the client's
    // cleanMotionOverride in SceneComposer.js treats that as deliberate).
    // Anything else invalid is left OUT of the object (not coerced to
    // `null`), so it round-trips through JSON as absent, not as an explicit
    // opt-out — the client then falls back to the look's own value for that
    // field, the same as if the model had never mentioned it.
    const emphasis = raw.emphasis === null ? null : (EMPHASIS_VERBS.includes(raw.emphasis) ? raw.emphasis : undefined);
    const hold = raw.hold === null ? null : (HOLD_VERBS.includes(raw.hold) ? raw.hold : undefined);
    const exit = raw.exit === null ? null : (EXIT_VERBS.includes(raw.exit) ? raw.exit : undefined);
    const energy = Number.isFinite(Number(raw.energy)) ? Math.min(1, Math.max(0, Number(raw.energy))) : 0.6;
    // R103 round F — anticipation: a wind-up against the move, just before
    // it. Strictly boolean and defaulting to false, so a model that does not
    // mention it gets exactly today's motion.
    const anticipate = raw.anticipate === true;
    return {
        enter,
        ...(emphasis !== undefined ? { emphasis } : {}),
        ...(hold !== undefined ? { hold } : {}),
        ...(exit !== undefined ? { exit } : {}),
        energy,
        anticipate,
    };
}

const VALID_BLEND_MODES = [
    'source-over', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
    'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference',
    'exclusion', 'hue', 'saturation', 'color', 'luminosity',
];

function cleanExpressions(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const cleaned = {};
    const allowedProps = ['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity', 'blur', 'glow'];
    for (const [k, v] of Object.entries(raw)) {
        if (!allowedProps.includes(k)) continue;
        if (typeof v === 'string' && v.trim().length > 0 && v.length <= 240) {
            cleaned[k] = v.trim();
        }
    }
    return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function cleanTrackMatte(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const mode = ['alpha', 'alpha-inverted', 'luma', 'luma-inverted'].includes(raw.mode) ? raw.mode : null;
    const sourceLayerId = typeof raw.sourceLayerId === 'string' ? raw.sourceLayerId.trim().slice(0, 80) : (typeof raw.targetLayerId === 'string' ? raw.targetLayerId.trim().slice(0, 80) : null);
    if (!mode || !sourceLayerId) return null;
    return { mode, sourceLayerId };
}

function cleanTrim(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const trimStart = Number.isFinite(Number(raw.trimStart)) ? Math.max(0, Math.min(1, Number(raw.trimStart))) : undefined;
    const trimEnd = Number.isFinite(Number(raw.trimEnd)) ? Math.max(0, Math.min(1, Number(raw.trimEnd))) : undefined;
    const trimOffset = Number.isFinite(Number(raw.trimOffset)) ? Math.max(0, Math.min(360, Number(raw.trimOffset))) : undefined;
    const res = {};
    if (trimStart !== undefined) res.trimStart = trimStart;
    if (trimEnd !== undefined) res.trimEnd = trimEnd;
    if (trimOffset !== undefined) res.trimOffset = trimOffset;
    return Object.keys(res).length > 0 ? res : null;
}

function cleanSpatial(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rx = Number.isFinite(Number(raw.rx)) ? Math.max(-45, Math.min(45, Number(raw.rx))) : undefined;
    const ry = Number.isFinite(Number(raw.ry)) ? Math.max(-45, Math.min(45, Number(raw.ry))) : undefined;
    const rz = Number.isFinite(Number(raw.rz)) ? Math.max(-180, Math.min(180, Number(raw.rz))) : undefined;
    const depth = Number.isFinite(Number(raw.depth ?? raw.z)) ? Math.max(-200, Math.min(200, Number(raw.depth ?? raw.z))) : undefined;
    if (rx === undefined && ry === undefined && rz === undefined && depth === undefined) return null;
    return {
        ...(rx !== undefined ? { rx } : {}),
        ...(ry !== undefined ? { ry } : {}),
        ...(rz !== undefined ? { rz } : {}),
        ...(depth !== undefined ? { depth } : {}),
    };
}

function cleanParticles(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const validKinds = ['sparks', 'dust', 'bokeh', 'neon-embers'];
    const kind = validKinds.includes(raw.kind) ? raw.kind : 'sparks';
    const count = Number.isFinite(Number(raw.count)) ? Math.max(10, Math.min(250, Math.round(Number(raw.count)))) : 60;
    const speed = Number.isFinite(Number(raw.speed)) ? Math.max(0.1, Math.min(5, Number(raw.speed))) : 1;
    const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : undefined;
    return { kind, count, speed, ...(color ? { color } : {}) };
}

const GENERATED_2D_ANIMATABLE = new Set(['x', 'y', 'scale', 'scaleX', 'scaleY', 'rotation', 'opacity', 'blur', 'glow', 'reveal']);
const GENERATED_3D_ANIMATABLE = new Set(['x', 'y', 'z', 'rotationX', 'rotationY', 'rotationZ', 'scale', 'scaleX', 'scaleY', 'scaleZ', 'opacity', 'colorR', 'colorG', 'colorB', 'emissiveR', 'emissiveG', 'emissiveB']);
const GENERATED_EASINGS = new Set(['linear', 'easeInOutCubic', 'easeInOutSine', 'easeOutCubic', 'easeOutExpo', 'easeInExpo', 'easeInOutQuad', 'easeOutQuad', 'springGentle', 'springSnappy']);
const GENERATED_GRAPHIC_EFFECTS = new Set(['shadow', 'drop-shadow', 'glow', 'blur', 'blur_gaussian', 'blur_radial', 'blur_motion', 'shake', 'grain', 'gradient-fill', 'stroke', 'inner-shadow', 'brightness', 'contrast', 'saturation', 'saturate', 'hue', 'hue-rotate', 'grayscale', 'sepia', 'invert', 'chromatic-aberration', 'rgb_split', 'film_grain', 'film-grain', 'motion-blur', 'distortion', 'color_grade', 'vignette', 'glitch', 'fade_in', 'fade_out']);

function cleanGeneratedAnimations(raw, allowedProperties, maxDuration = 12) {
    if (!Array.isArray(raw)) return [];
    const animations = [];
    const finite = value => value !== null && value !== undefined && typeof value !== 'boolean'
        && !(typeof value === 'string' && value.trim() === '') && Number.isFinite(Number(value));
    const durationLimit = Math.max(0.08, Math.min(12, maxDuration));
    for (const animation of raw.slice(0, 4)) {
        if (!animation || typeof animation !== 'object' || !Array.isArray(animation.keyframes)) continue;
        const startTime = finite(animation.startTime) ? Math.max(0, Math.min(durationLimit, Number(animation.startTime))) : 0;
        const duration = finite(animation.duration) ? Math.max(0.08, Math.min(durationLimit, Number(animation.duration))) : durationLimit;
        const keyframes = [];
        for (const keyframe of animation.keyframes.slice(0, 8)) {
            const time = Number(keyframe?.time);
            if (!finite(keyframe?.time) || time < 0 || time > duration || !keyframe?.properties || typeof keyframe.properties !== 'object') continue;
            const properties = {};
            for (const [property, value] of Object.entries(keyframe.properties)) {
                const number = Number(value);
                if (!allowedProperties.has(property) || !finite(value)) continue;
                const range = property === 'opacity' || property === 'reveal' ? [0, 1]
                    : property.startsWith('scale') ? [0, 6]
                    : property.includes('color') || property.includes('emissive') ? [0, 255]
                    : property === 'blur' || property === 'glow' ? [0, 60]
                    : property === 'rotation' || property.startsWith('rotation') ? [-1440, 1440]
                    : [-120, 120];
                properties[property] = Math.max(range[0], Math.min(range[1], number));
            }
            if (Object.keys(properties).length) keyframes.push({ time, properties,
                ...(GENERATED_EASINGS.has(keyframe.easing) ? { easing: keyframe.easing } : {}) });
        }
        keyframes.sort((a, b) => a.time - b.time);
        if (keyframes.length >= 2 && keyframes.at(-1).time > keyframes[0].time) animations.push({ startTime, duration,
            anchor: animation.anchor === 'out' ? 'out' : 'in',
            easing: GENERATED_EASINGS.has(animation.easing) ? animation.easing : 'easeOutCubic', keyframes });
    }
    return animations;
}

function cleanGeneratedId(value, fallback) {
    const id = typeof value === 'string' ? value.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) : '';
    return id || fallback;
}

function cleanIllustrationGroups(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 12).filter(group => group && typeof group === 'object').map((group, index) => ({
        id: cleanGeneratedId(group.id, `illustration-group-${index + 1}`),
        name: typeof group.name === 'string' ? group.name.trim().slice(0, 64) : `Illustration group ${index + 1}`,
        ...(cleanMotionPath(group.motionPath) ? { motionPath: cleanMotionPath(group.motionPath) } : {}),
        animations: cleanGeneratedAnimations(group.animations, GENERATED_2D_ANIMATABLE),
    }));
}

function cleanGeneratedArtwork(raw) {
    if (!Array.isArray(raw)) return null;
    const allowedKinds = new Set(['path', 'rect', 'circle', 'ellipse', 'polygon', 'star', 'arrow', 'capsule']);
    const allowedMotions = new Set(['fade', 'rise', 'scale', 'pop', 'draw']);
    const layers = [];
    for (const [index, item] of raw.slice(0, 18).entries()) {
        if (!item || typeof item !== 'object' || !allowedKinds.has(item.kind)) continue;
        const shape = { kind: item.kind, id: cleanGeneratedId(item.id, `generated-art-${index + 1}`) };
        for (const key of ['x', 'y', 'w', 'h']) {
            const value = Number(item[key]);
            if (!Number.isFinite(value)) continue;
            shape[key] = Math.max(0, Math.min(1000, value));
        }
        if (!(shape.w > 0) || !(shape.h > 0)) continue;
        if (item.kind === 'path') {
            const pathData = typeof item.pathData === 'string' ? item.pathData.trim() : '';
            if (!pathData || pathData.length > 3000 || !/^m[\s\S]*$/i.test(pathData)
                || !/^[MmLlHhVvCcSsQqTtAaZz0-9eE+.,\s-]+$/.test(pathData)) continue;
            shape.pathData = pathData;
        }
        for (const key of ['fill', 'stroke']) {
            if (typeof item[key] === 'string' && /^#[\da-f]{3,8}$/i.test(item[key].trim())) shape[key] = item[key].trim();
        }
        const strokeWidth = Number(item.strokeWidth);
        if (Number.isFinite(strokeWidth)) shape.strokeWidth = Math.max(0, Math.min(32, strokeWidth));
        const opacity = Number(item.opacity);
        if (Number.isFinite(opacity)) shape.opacity = Math.max(0, Math.min(1, opacity));
        if (item.shadow && typeof item.shadow === 'object') {
            const color = typeof item.shadow.color === 'string' && /^#[\da-f]{3,8}$/i.test(item.shadow.color.trim())
                ? item.shadow.color.trim() : '#000000';
            shape.shadow = {
                color,
                blur: Number.isFinite(Number(item.shadow.blur)) ? Math.max(0, Math.min(48, Number(item.shadow.blur))) : 12,
                offsetX: Number.isFinite(Number(item.shadow.offsetX)) ? Math.max(-80, Math.min(80, Number(item.shadow.offsetX))) : 0,
                offsetY: Number.isFinite(Number(item.shadow.offsetY)) ? Math.max(-80, Math.min(80, Number(item.shadow.offsetY))) : 4,
            };
        }
        if (Array.isArray(item.effects)) {
            const effects = [];
            for (const effect of item.effects.slice(0, 2)) {
                const kind = String(effect?.kind || '').toLowerCase();
                if (!GENERATED_GRAPHIC_EFFECTS.has(kind)) continue;
                const rawParams = effect?.params && typeof effect.params === 'object' ? effect.params : effect;
                const params = {};
                if (typeof rawParams.color === 'string' && /^#[\da-f]{3,8}$/i.test(rawParams.color.trim())) params.color = rawParams.color.trim();
                if (kind === 'glow') {
                    params.intensity = Number.isFinite(Number(rawParams.intensity)) ? Math.max(0, Math.min(1.5, Number(rawParams.intensity))) : 0.75;
                    params.radius = Number.isFinite(Number(rawParams.radius)) ? Math.max(1, Math.min(50, Number(rawParams.radius))) : 18;
                    params.threshold = Number.isFinite(Number(rawParams.threshold)) ? Math.max(0, Math.min(0.99, Number(rawParams.threshold))) : 0.7;
                    effects.push({ kind: 'glow', params });
                } else if (['shadow', 'drop-shadow', 'inner-shadow'].includes(kind)) {
                    params.blur = Number.isFinite(Number(rawParams.blur)) ? Math.max(0, Math.min(48, Number(rawParams.blur))) : 12;
                    params.x = Number.isFinite(Number(rawParams.x ?? rawParams.offsetX)) ? Math.max(-80, Math.min(80, Number(rawParams.x ?? rawParams.offsetX))) : 0;
                    params.y = Number.isFinite(Number(rawParams.y ?? rawParams.offsetY)) ? Math.max(-80, Math.min(80, Number(rawParams.y ?? rawParams.offsetY))) : 4;
                    params.opacity = Number.isFinite(Number(rawParams.opacity)) ? Math.max(0, Math.min(1, Number(rawParams.opacity))) : 0.55;
                    effects.push({ kind, params });
                } else {
                    const numericParams = {
                        amount: [-1, 5], value: [-1, 5], radius: [0, 50], degrees: [-360, 360],
                        opacity: [0, 1], intensity: [0, 3], threshold: [0, 1], frequency: [1, 60],
                        seed: [0, 1000], randomSeed: [0, 1000], rotationAmount: [0, 180],
                        strength: [0, 2], distortion: [-1, 1], scale: [0.1, 4], width: [0, 40],
                    };
                    for (const [key, bounds] of Object.entries(numericParams)) {
                        const value = Number(rawParams[key]);
                        if (Number.isFinite(value)) params[key] = Math.max(bounds[0], Math.min(bounds[1], value));
                    }
                    if (typeof rawParams.color === 'string' && /^#[\da-f]{3,8}$/i.test(rawParams.color.trim())) params.color = rawParams.color.trim();
                    effects.push({ kind, params });
                }
            }
            if (effects.length) shape.effects = effects;
        }
        if (item.motion && allowedMotions.has(item.motion.preset)) {
            shape.motion = { preset: item.motion.preset, duration: Math.max(0.08, Math.min(3, Number(item.motion.duration) || 0.45)), easing: 'easeOutCubic' };
        }
        const groupId = typeof item.groupId === 'string' ? item.groupId.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) : '';
        if (groupId) shape.groupId = groupId;
        const animations = cleanGeneratedAnimations(item.animations, GENERATED_2D_ANIMATABLE);
        if (animations.length) shape.animations = animations;
        const motionPath = cleanMotionPath(item.motionPath);
        if (motionPath) shape.motionPath = motionPath;
        layers.push(shape);
    }
    return layers.length ? layers : null;
}

function cleanGenerated3D(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowedTypes = new Set(['box', 'sphere', 'capsule', 'cylinder', 'cone', 'torus', 'plane', 'text', 'mesh']);
    const number = (value, min, max, fallback) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Number(value))) : fallback;
    const vector3 = (value, fallback = {}) => ({
        x: number(value?.x, -20, 20, Number(fallback.x) || 0),
        y: number(value?.y, -20, 20, Number(fallback.y) || 0),
        z: number(value?.z, -20, 20, Number(fallback.z) || 0),
    });
    const cameraRaw = raw.camera && typeof raw.camera === 'object' ? raw.camera : {};
    const camera = {
        x: number(cameraRaw.x, -20, 20, 0), y: number(cameraRaw.y, -20, 20, 0),
        z: number(cameraRaw.z, 3, 30, 8), yaw: number(cameraRaw.yaw, -180, 180, 0),
        pitch: number(cameraRaw.pitch, -85, 85, 0), roll: number(cameraRaw.roll, -180, 180, 0),
        fov: number(cameraRaw.fov, 250, 1400, 780),
        lookAt: vector3(cameraRaw.lookAt, { x: 0, y: 0, z: 0 }),
        animations: cleanGeneratedAnimations(cameraRaw.animations, new Set(['x', 'y', 'z', 'yaw', 'pitch', 'roll', 'fov', 'targetX', 'targetY', 'targetZ'])),
    };
    const objects = [];
    for (const [index, item] of (Array.isArray(raw.objects) ? raw.objects : []).slice(0, 24).entries()) {
        if (!item || typeof item !== 'object' || !allowedTypes.has(item.type)) continue;
        const object = {
            id: cleanGeneratedId(item.id, `generated-3d-${index + 1}`),
            name: typeof item.name === 'string' ? item.name.trim().slice(0, 48) : `Generated object ${index + 1}`,
            type: item.type,
            position: vector3(item.position),
            rotation: vector3(item.rotation),
            color: typeof item.color === 'string' && /^#[\da-f]{6}$/i.test(item.color) ? item.color : '#7C3AED',
            size: vector3(item.size, { x: 1, y: 1, z: 1 }),
            radius: number(item.radius, 0.05, 5, 0.7),
            height: number(item.height, 0.05, 10, 1.5),
            tube: number(item.tube, 0.02, 2, 0.2),
            ...(typeof item.parentId === 'string' ? { parentId: cleanGeneratedId(item.parentId, '') } : {}),
            animations: cleanGeneratedAnimations(item.animations, GENERATED_3D_ANIMATABLE),
        };
        if (item.type === 'text') {
            object.content = typeof item.content === 'string' ? item.content.trim().slice(0, 64) : '';
            object.fontSize = number(item.fontSize, 0.1, 2, 0.65);
            object.depth = number(item.depth, 0, 30, 4);
        }
        if (item.type === 'mesh') {
            const vertices = Array.isArray(item.vertices) ? item.vertices.slice(0, 512) : [];
            const faces = Array.isArray(item.faces) ? item.faces.slice(0, 512) : [];
            const cleanVertices = vertices.map(vertex => ({ x: number(vertex?.x, -5, 5, NaN), y: number(vertex?.y, -5, 5, NaN), z: number(vertex?.z, -5, 5, NaN) }));
            if (cleanVertices.some(vertex => ![vertex.x, vertex.y, vertex.z].every(Number.isFinite))) continue;
            const cleanFaces = faces.filter(face => Array.isArray(face) && face.length >= 3 && face.length <= 16
                && face.every(vertexIndex => Number.isInteger(vertexIndex) && vertexIndex >= 0 && vertexIndex < cleanVertices.length));
            if (cleanVertices.length < 3 || !cleanFaces.length) continue;
            object.vertices = cleanVertices;
            object.faces = cleanFaces;
        }
        if (item.autoRotate && typeof item.autoRotate === 'object') {
            object.autoRotate = { x: number(item.autoRotate.x, -180, 180, 0), y: number(item.autoRotate.y, -180, 180, 0), z: number(item.autoRotate.z, -180, 180, 0) };
        }
        if (item.material && typeof item.material === 'object') {
            object.material = {
                roughness: number(item.material.roughness, 0.04, 1, 0.62),
                metalness: number(item.material.metalness, 0, 1, 0.08),
                emissiveIntensity: number(item.material.emissiveIntensity, 0, 4, 0),
            };
        }
        objects.push(object);
    }
    if (!objects.length) return null;
    const lights = (Array.isArray(raw.lights) ? raw.lights : []).slice(0, 3).map((light, index) => ({
        id: `generated-light-${index + 1}`,
        type: ['point', 'directional', 'sun', 'spot', 'area'].includes(light?.type) ? light.type : 'point',
        position: vector3(light?.position, { x: -3 + index * 3, y: 4, z: 6 }),
        intensity: number(light?.intensity, 0.1, 2, index === 0 ? 0.9 : 0.35),
        color: typeof light?.color === 'string' && /^#[\da-f]{6}$/i.test(light.color) ? light.color : '#FFFFFF',
    }));
    const cameraMoveRaw = raw.cameraMove && typeof raw.cameraMove === 'object' ? raw.cameraMove : {};
    const cameraMove = {
        kind: ['dolly-in', 'dolly-out', 'orbit-left', 'orbit-right', 'pan-left', 'pan-right', 'crane-up', 'crane-down', 'tilt-up', 'tilt-down'].includes(cameraMoveRaw.kind) ? cameraMoveRaw.kind : 'dolly-in',
        intensity: number(cameraMoveRaw.intensity, 0.05, 0.35, 0.12),
    };
    return { camera, objects, lights, ambient: number(raw.ambient, 0.05, 0.8, 0.3), cameraMove };
}

function cleanVector(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const validKinds = [
        'arrow', 'circle-callout', 'progress-bar', 'bar-chart', 'line-graph',
        'circular-meter', 'burst', 'highlight-box', 'underline', 'location-badge',
        'timeline-steps', 'process-flow', 'status-label', 'route-line',
        'rect', 'circle', 'ellipse', 'capsule', 'callout', 'polygon', 'star', 'path',
    ];
    const kind = validKinds.includes(raw.kind) ? raw.kind : null;
    if (!kind) return null;
    return { kind, params: typeof raw.params === 'object' && raw.params ? { ...raw.params } : {} };
}

function cleanMotionPath(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rawPoints = Array.isArray(raw.points) ? raw.points : [];
    const points = rawPoints.map(p => {
        const x = Number(Array.isArray(p) ? p[0] : p?.x);
        const y = Number(Array.isArray(p) ? p[1] : p?.y);
        return Number.isFinite(x) && Number.isFinite(y) ? [Math.max(-100, Math.min(200, Math.round(x * 100) / 100)), Math.max(-100, Math.min(200, Math.round(y * 100) / 100))] : null;
    }).filter(Boolean);
    if (points.length < 2) return null;
    const res = { points };
    if (Number.isFinite(Number(raw.startTime)) && Number(raw.startTime) >= 0) res.startTime = Math.max(0, Math.min(600, Number(raw.startTime)));
    if (Number.isFinite(Number(raw.duration)) && Number(raw.duration) > 0) res.duration = Math.max(0.1, Math.min(600, Number(raw.duration)));
    if (Number.isFinite(Number(raw.bank))) res.bank = Math.max(-2, Math.min(2, Math.round(Number(raw.bank) * 100) / 100));
    if (Number.isFinite(Number(raw.spin))) res.spin = Math.max(-1440, Math.min(1440, Math.round(Number(raw.spin))));
    if (raw.autoOrient === true) res.autoOrient = true;
    if (typeof raw.easing === 'string' && raw.easing.trim()) res.easing = raw.easing.trim().slice(0, 40);
    if (raw.mode === 'bezier' || raw.arcLength === true) res.arcLength = true;
    return res;
}

function cleanRuns(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const validRuns = [];
    for (const item of raw.slice(0, 10)) {
        if (!item || typeof item !== 'object') continue;
        const text = cleanLine(item.text, { maxWords: 15, maxChars: 120 });
        if (!text) continue;
        const run = { text };
        if (typeof item.fontFamily === 'string' && item.fontFamily.trim()) run.fontFamily = item.fontFamily.trim().slice(0, 50);
        if (Number.isFinite(Number(item.fontSize))) run.fontSize = Math.max(12, Math.min(300, Math.round(Number(item.fontSize))));
        if (item.fontWeight !== undefined) run.fontWeight = String(item.fontWeight).slice(0, 20);
        if (typeof item.color === 'string' && (/^#[0-9a-fA-F]{3,8}$/.test(item.color) || /^[a-z]+$/i.test(item.color))) run.color = item.color.trim();
        if (typeof item.fontStyle === 'string') run.fontStyle = item.fontStyle.slice(0, 20);
        if (Number.isFinite(Number(item.letterSpacing))) run.letterSpacing = Math.max(-20, Math.min(100, Number(item.letterSpacing)));
        validRuns.push(run);
    }
    return validRuns.length > 0 ? validRuns : null;
}

function cleanPalette(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const isColor = v => typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/i.test(v.trim());
    const cleaned = {};
    for (const k of ['text', 'sub', 'accent', 'background']) {
        if (isColor(raw[k])) cleaned[k] = raw[k].trim();
    }
    return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function cleanEffects(raw) {
    if (!Array.isArray(raw)) return null;
    const allowed = ['glow', 'blur', 'chromatic-aberration', 'drop-shadow', 'motion-blur'];
    const cleaned = raw.map(e => typeof e === 'string' ? e.toLowerCase().trim() : (e?.kind ? String(e.kind).toLowerCase().trim() : null))
        .filter(k => k && allowed.includes(k));
    return cleaned.length > 0 ? cleaned : null;
}

function cleanCadence(raw) {
    if (typeof raw !== 'string') return undefined;
    const allowed = ['12fps-tactile', 'smooth-60fps', 'posterize-8fps', 'cinematic-24fps'];
    const val = raw.trim().toLowerCase();
    return allowed.includes(val) ? val : undefined;
}

function cleanCamera(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowedKinds = [
        'dolly-in', 'dolly-out', 'whip-pan', 'handheld-drift', 'pan-right',
        'pan-left', 'tilt-up', 'tilt-down', 'altitude-zoom', 'orbital-roll',
    ];
    const kind = typeof raw.kind === 'string' && allowedKinds.includes(raw.kind.trim().toLowerCase())
        ? raw.kind.trim().toLowerCase()
        : null;
    if (!kind) return null;
    const intensity = Number.isFinite(Number(raw.intensity))
        ? Math.max(0.05, Math.min(1.5, Math.round(Number(raw.intensity) * 100) / 100))
        : 0.5;
    const duration = Number.isFinite(Number(raw.duration)) && Number(raw.duration) > 0
        ? Math.max(0.1, Math.min(60, Math.round(Number(raw.duration) * 100) / 100))
        : undefined;
    return { kind, intensity, ...(duration ? { duration } : {}) };
}

function cleanLeaderLine(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const parsePoint = pt => {
        const x = Number(Array.isArray(pt) ? pt[0] : pt?.x);
        const y = Number(Array.isArray(pt) ? pt[1] : pt?.y);
        return Number.isFinite(x) && Number.isFinite(y)
            ? [Math.max(-100, Math.min(200, Math.round(x * 10) / 10)), Math.max(-100, Math.min(200, Math.round(y * 10) / 10))]
            : null;
    };
    const target = parsePoint(raw.target);
    const label = parsePoint(raw.label);
    if (!target || !label) return null;
    const pointer = ['dot', 'arrow', 'crosshair'].includes(raw.pointer) ? raw.pointer : 'dot';
    const drawDuration = Number.isFinite(Number(raw.drawDuration))
        ? Math.max(0.1, Math.min(10, Math.round(Number(raw.drawDuration) * 10) / 10))
        : 0.8;
    return { target, label, pointer, drawDuration };
}

function cleanMockup(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowed = ['phone-frame', 'browser-window', 'code-terminal', 'tablet-frame', 'smartwatch'];
    const kind = typeof raw.kind === 'string' && allowed.includes(raw.kind.trim().toLowerCase())
        ? raw.kind.trim().toLowerCase()
        : null;
    if (!kind) return null;
    const scroll = Number.isFinite(Number(raw.scroll)) ? Math.max(0, Math.min(1, Math.round(Number(raw.scroll) * 100) / 100)) : 0;
    return { kind, scroll };
}

function cleanKineticBadge(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowed = ['circular-stamp', 'rotating-seal', 'wobbly-sticker', 'award-ribbon'];
    const kind = typeof raw.kind === 'string' && allowed.includes(raw.kind.trim().toLowerCase())
        ? raw.kind.trim().toLowerCase()
        : 'circular-stamp';
    const text = cleanLine(raw.text, { maxWords: 6, maxChars: 40 });
    const rpm = Number.isFinite(Number(raw.rpm)) ? Math.max(-120, Math.min(120, Math.round(Number(raw.rpm)))) : 12;
    return { kind, ...(text ? { text } : {}), rpm };
}

function cleanAtmosphere(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const clamp01 = v => Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Math.round(Number(v) * 100) / 100)) : undefined;
    const grain = clamp01(raw.grain);
    const halation = clamp01(raw.halation);
    const lightLeak = clamp01(raw.lightLeak || raw.light_leak);
    const scanlines = clamp01(raw.scanlines);
    const vignette = clamp01(raw.vignette);
    const paper = clamp01(raw.paper || raw.paperTexture);
    const res = {};
    if (grain !== undefined) res.grain = grain;
    if (halation !== undefined) res.halation = halation;
    if (lightLeak !== undefined) res.lightLeak = lightLeak;
    if (scanlines !== undefined) res.scanlines = scanlines;
    if (vignette !== undefined) res.vignette = vignette;
    if (paper !== undefined) res.paper = paper;
    return Object.keys(res).length > 0 ? res : null;
}

function cleanTextPath(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.data !== 'string' || !raw.data.trim() || raw.data.length > 5000) return null;
    const startOffset = Number.isFinite(Number(raw.startOffset))
        ? Math.max(0, Math.min(1, Math.round(Number(raw.startOffset) * 100) / 100))
        : 0;
    return {
        data: raw.data.trim(),
        autoOrient: raw.autoOrient !== false,
        startOffset,
    };
}

function cleanCharAnim(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const allowed = ['stagger', 'wave', 'typewriter', 'random-in'];
    const kind = typeof raw.kind === 'string' && allowed.includes(raw.kind.trim().toLowerCase())
        ? raw.kind.trim().toLowerCase()
        : 'stagger';
    const stagger = Number.isFinite(Number(raw.stagger))
        ? Math.max(0.01, Math.min(0.5, Math.round(Number(raw.stagger) * 1000) / 1000))
        : 0.04;
    const energy = Number.isFinite(Number(raw.energy))
        ? Math.max(0.1, Math.min(1, Math.round(Number(raw.energy) * 100) / 100))
        : 0.7;
    return { kind, stagger, energy };
}

function normalizedEvidenceTokens(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function cleanTranscriptEvidence(value, transcript) {
    const evidence = cleanLine(value, { maxWords: 20, maxChars: 160 });
    const evidenceTokens = normalizedEvidenceTokens(evidence);
    const transcriptTokens = normalizedEvidenceTokens(transcript);
    if (evidenceTokens.length < 2 || evidenceTokens.length > 20 || transcriptTokens.length < evidenceTokens.length) return '';
    const found = transcriptTokens.some((_, index) => evidenceTokens.every((token, offset) => transcriptTokens[index + offset] === token));
    return found ? evidence : '';
}

// Some templates add meaning to a number: a "%" sign, "EPISODE n", or a share
// of a whole. A number being spoken is not enough for those.
function sceneGraphicMeaningIsSpoken(kind, params, source) {
    const said = String(source || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (kind === 'circular-meter') {
        return new RegExp(`(?<![\\d.,])${Number(params.value)}\\s*(?:%|percent|per cent|pour ?cent)`).test(said);
    }
    if (kind === 'episode-badge') {
        return new RegExp(`episode\\s*(?:number |numero |n[o°] ?|#)?${Number(params.number)}(?!\\d)`).test(said);
    }
    if (kind === 'donut-chart') return String(params.values).split(',').filter(v => v.trim()).length >= 2;
    return true;
}

function cleanSceneGraphic(raw, beatKind, graphicCatalog = {}, templateDefaults = {}, evidenceSource = '') {
    if (!raw || typeof raw !== 'object' || typeof raw.kind !== 'string') return null;
    const kind = raw.kind.trim();
    const allowed = graphicCatalog[beatKind] || [];
    const defaults = templateDefaults[kind];
    if (!allowed.includes(kind) || !defaults || typeof defaults !== 'object') return null;
    const sourceTokens = new Set(normalizedEvidenceTokens(evidenceSource));
    const params = {};
    const required = SCENE_GRAPHIC_REQUIRED_FIELDS[kind] || [];
    const contentKeys = Object.keys(defaults).filter(key => SCENE_GRAPHIC_CONTENT_FIELDS.has(key));
    for (const key of contentKeys) {
        if (typeof defaults[key] === 'string') params[key] = '';
    }
    // Numeric content defaults are illustrative too (for example 84% in a
    // meter). Require the model to provide evidence-backed values instead of
    // accidentally letting a template demo number pass as spoken data.
    for (const key of required) params[key] = '';
    for (const [key, value] of Object.entries(raw.params && typeof raw.params === 'object' ? raw.params : {})) {
        if (!Object.hasOwn(defaults, key) || ['imageUrl', 'scene', 'samples', 'voiceSamples', 'sfxMarks'].includes(key) || value == null) continue;
        const fallback = defaults[key];
        if (SCENE_GRAPHIC_CONTENT_FIELDS.has(key)) {
            if (typeof fallback === 'number') {
                const numeric = Number(value);
                if (!Number.isFinite(numeric)) continue;
                const tokens = normalizedEvidenceTokens(String(value));
                if (tokens.some(token => /\d/.test(token) && !sourceTokens.has(token))) continue;
                params[key] = Math.max(0, Math.min(1_000_000, numeric));
                continue;
            }
            if (typeof fallback !== 'string' || typeof value !== 'string') continue;
            const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
            if (!text) continue;
            const tokens = normalizedEvidenceTokens(text);
            if (tokens.some(token => /\d/.test(token) && !sourceTokens.has(token))) continue;
            if (!SCENE_GRAPHIC_NON_FACT_FIELDS.has(key) && tokens.some(token => token.length > 2 && !sourceTokens.has(token))) continue;
            params[key] = text;
        } else if (/(?:^|[A-Z])(?:color|accent|background|borderColor)$/i.test(key) && typeof value === 'string') {
            if (/^#[\da-f]{6}$/i.test(value.trim())) params[key] = value.trim();
        } else if (SCENE_GRAPHIC_ENUMS[key] && typeof value === 'string') {
            if (SCENE_GRAPHIC_ENUMS[key].includes(value.trim().toLowerCase())) params[key] = value.trim().toLowerCase();
        } else if (typeof fallback === 'number' && Number.isFinite(Number(value))) {
            const numeric = Number(value);
            const isFraction = ['opacity', 'progress', 'cycle', 'glow'].includes(key);
            params[key] = Math.max(isFraction ? 0 : -1000, Math.min(isFraction ? 1 : 1000, numeric));
        } else if (typeof fallback === 'boolean' && typeof value === 'boolean') {
            params[key] = value;
        } else if (typeof fallback === 'string' && typeof value === 'string' && SCENE_GRAPHIC_NON_FACT_FIELDS.has(key)) {
            const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48);
            if (text) params[key] = text;
        }
    }
    if (required.some(key => params[key] === undefined || params[key] === '')) return null;
    if (!sceneGraphicMeaningIsSpoken(kind, params, evidenceSource)) return null;
    return { kind, params };
}

function timelineWindowForEvidence(evidence, timelineWords = []) {
    const wanted = normalizedEvidenceTokens(evidence);
    if (wanted.length < 2 || !Array.isArray(timelineWords) || timelineWords.length < wanted.length) return null;
    const tokens = [];
    timelineWords.forEach((item, wordIndex) => {
        normalizedEvidenceTokens(item.word || item.text || '').forEach(token => tokens.push({ token, wordIndex }));
    });
    for (let i = 0; i <= tokens.length - wanted.length; i++) {
        if (!wanted.every((token, offset) => tokens[i + offset].token === token)) continue;
        const firstIndex = tokens[i].wordIndex;
        const lastIndex = tokens[i + wanted.length - 1].wordIndex;
        const start = Number(timelineWords[firstIndex]?.start);
        const end = Number(timelineWords[lastIndex]?.end);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return { start, end };
    }
    return null;
}

function cleanSceneSfx(raw, catalog = [], transcript = '', timelineWords = []) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(catalog) || !catalog.length) return null;
    const key = typeof raw.asset === 'string' ? raw.asset.trim() : '';
    const asset = catalog.find(item => item.key === key);
    const evidence = cleanTranscriptEvidence(raw.evidence, transcript);
    const window = evidence ? timelineWindowForEvidence(evidence, timelineWords) : null;
    if (!asset || !window) return null;
    const trigger = ['before', 'on', 'after'].includes(raw.trigger) ? raw.trigger : 'on';
    const purpose = cleanLine(raw.purpose, { maxWords: 16, maxChars: 120 });
    const baseTime = trigger === 'before' ? window.start - 0.18 : trigger === 'after' ? window.end : window.start;
    return {
        asset: asset.key,
        assetName: asset.name,
        query: `${asset.name} ${asset.category}`.trim(),
        purpose: purpose || `Support the ${trigger === 'on' ? 'visual' : trigger === 'before' ? 'entrance' : 'resolution'} beat`,
        evidence,
        trigger,
        t: Math.max(0, Math.round(baseTime * 1000) / 1000),
        kind: 'custom',
    };
}

function cleanBeat(raw, visualCatalog = {}, transcript = '', graphicCatalog = {}, templateDefaults = {}, evidenceSource = transcript, timelineWords = [], sfxCatalog = []) {
    if (!raw || typeof raw !== 'object') return null;
    const kind = BEAT_KINDS.includes(raw.kind) ? raw.kind : null;
    if (!kind) return null;
    const text = cleanLine(raw.text, kind === 'cta' ? { maxWords: 5, maxChars: 40 } : { maxWords: 7, maxChars: 70 });
    const kicker = cleanLine(raw.kicker, { maxWords: 2, maxChars: 8 });
    const value = kind === 'stat' ? cleanLine(raw.value, { maxWords: 2, maxChars: 12 }) : '';
    const label = (kind === 'stat' || kind === 'quote') ? cleanLine(raw.label, { maxWords: 4, maxChars: 32 }) : '';
    const explicitMotion = cleanMotion(raw.motion);

    const technique = typeof raw.technique === 'string' && techniqueByName(raw.technique)
        ? raw.technique
        : null;
    const motion = explicitMotion || (technique ? cleanMotion(motionForTechnique(technique)) : null);
    const requestedVisual = raw.visual && typeof raw.visual === 'object' ? raw.visual : null;
    const visualOptions = visualCatalog[kind] || [];
    const visual = visualOptions.some(option => option.component === requestedVisual?.component && option.preset === requestedVisual?.preset)
        ? { component: requestedVisual.component, preset: requestedVisual.preset }
        : null;
    const direction = cleanLine(raw.direction, { maxWords: 24, maxChars: 180 });
    const evidence = cleanTranscriptEvidence(raw.evidence, transcript);
    const evidenceWindow = evidence ? timelineWindowForEvidence(evidence, timelineWords) : null;
    const sfx = cleanSceneSfx(raw.sfx, sfxCatalog, transcript, timelineWords);
    const graphic = cleanSceneGraphic(raw.graphic, kind, graphicCatalog, templateDefaults, evidenceSource);
    const expressions = cleanExpressions(raw.expressions);
    const trackMatte = cleanTrackMatte(raw.trackMatte);
    const parentId = typeof raw.parentId === 'string' && raw.parentId.trim() ? raw.parentId.trim().slice(0, 80) : null;
    const trim = cleanTrim(raw.trim);
    const blendMode = typeof raw.blendMode === 'string' && VALID_BLEND_MODES.includes(raw.blendMode.trim().toLowerCase()) ? raw.blendMode.trim().toLowerCase() : null;
    const placement = ['behind_speaker', 'behind_subject', 'front'].includes(raw.placement) ? raw.placement : undefined;
    const spatial = cleanSpatial(raw.spatial || raw.scene3d);
    const particles = cleanParticles(raw.particles);
    const vector = cleanVector(raw.vector);
    const motionPath = cleanMotionPath(raw.motionPath || raw.path);
    const runs = cleanRuns(raw.runs);
    const palette = cleanPalette(raw.palette);
    const cadence = cleanCadence(raw.cadence);
    const camera = cleanCamera(raw.camera);
    const leaderLine = cleanLeaderLine(raw.leaderLine);
    const mockup = cleanMockup(raw.mockup);
    const kineticBadge = cleanKineticBadge(raw.kineticBadge);
    const atmosphere = cleanAtmosphere(raw.atmosphere);
    const textPath = cleanTextPath(raw.textPath);
    const charAnim = cleanCharAnim(raw.charAnim);
    const effects = cleanEffects(raw.effects);
    const nodes = Array.isArray(raw.nodes) ? raw.nodes.slice(0, 16) : undefined;
    const generatedArtwork = cleanGeneratedArtwork(raw.generatedArtwork);
    const generated3D = cleanGenerated3D(raw.generated3D);
    const illustrationGroups = cleanIllustrationGroups(raw.illustrationGroups);

    return {
        kind,
        ...(text ? { text } : {}),
        ...(kicker ? { kicker } : {}),
        ...(value ? { value } : {}),
        ...(label ? { label } : {}),
        ...(technique ? { technique } : {}),
        ...(motion ? { motion } : {}),
        ...(visual ? { visual } : {}),
        ...(direction ? { direction } : {}),
        ...(evidence ? { evidence } : {}),
        ...(evidenceWindow ? { timelineStart: evidenceWindow.start, timelineEnd: evidenceWindow.end } : {}),
        ...(sfx ? { sfx } : {}),
        ...(graphic ? { graphic } : {}),
        ...(expressions ? { expressions } : {}),
        ...(trackMatte ? { trackMatte } : {}),
        ...(parentId ? { parentId } : {}),
        ...(trim ? { trim } : {}),
        ...(blendMode ? { blendMode } : {}),
        ...(placement ? { placement } : {}),
        ...(spatial ? { spatial } : {}),
        ...(particles ? { particles } : {}),
        ...(vector ? { vector } : {}),
        ...(motionPath ? { motionPath } : {}),
        ...(runs ? { runs } : {}),
        ...(palette ? { palette } : {}),
        ...(cadence ? { cadence } : {}),
        ...(camera ? { camera } : {}),
        ...(leaderLine ? { leaderLine } : {}),
        ...(mockup ? { mockup } : {}),
        ...(kineticBadge ? { kineticBadge } : {}),
        ...(atmosphere ? { atmosphere } : {}),
        ...(textPath ? { textPath } : {}),
        ...(charAnim ? { charAnim } : {}),
        ...(effects ? { effects } : {}),
        ...(nodes ? { nodes } : {}),
        ...(generatedArtwork ? { generatedArtwork } : {}),
        ...(illustrationGroups.length ? { illustrationGroups } : {}),
        ...(generated3D ? { generated3D } : {}),
    };
}

/** Preserve a bounded, JSON-only SceneSchema document for client-side schema
 * normalization and SceneValidator preflight. Unknown fields are harmlessly
 * normalized away by SceneSchema; the byte/node/depth limits here keep model
 * output finite before it crosses the API boundary. */
function cleanAuthoredScene(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let json;
    try { json = JSON.stringify(raw); } catch { return null; }
    if (!json || json.length > 300_000) return null;
    let scene;
    try { scene = JSON.parse(json); } catch { return null; }
    if (!Array.isArray(scene.nodes) || scene.nodes.length === 0) return null;
    let nodeCount = 0;
    let invalid = false;
    const stripExternalReferences = value => {
        if (Array.isArray(value)) { value.forEach(stripExternalReferences); return; }
        if (!value || typeof value !== 'object') return;
        for (const [key, nested] of Object.entries(value)) {
            if (/(?:url|uri)$/i.test(key) || key.toLowerCase() === 'src') delete value[key];
            else stripExternalReferences(nested);
        }
    };
    stripExternalReferences(scene);
    const visit = (nodes, depth = 1) => {
        if (depth > 8 || !Array.isArray(nodes)) { invalid = true; return; }
        for (const node of nodes) {
            if (!node || typeof node !== 'object' || Array.isArray(node)) { invalid = true; continue; }
            nodeCount += 1;
            if (nodeCount > 64) { invalid = true; return; }
            if (Array.isArray(node.children)) visit(node.children, depth + 1);
        }
    };
    visit(scene.nodes);
    if (invalid) return null;
    scene.name = String(scene.name || 'ROKA Motion Scene').slice(0, 100);
    scene.duration = Math.max(0, Math.min(24 * 60 * 60, Number(scene.duration) || 0));
    return scene;
}

function cleanScenePlan(raw, visualCatalog = {}, transcript = '', graphicCatalog = {}, templateDefaults = {}, evidenceSource = transcript, timelineWords = [], sfxCatalog = []) {
    if (!raw || typeof raw !== 'object') return null;
    const title = cleanLine(raw.title, { maxWords: 7, maxChars: 70 });
    const cta = cleanLine(raw.cta, { maxWords: 5, maxChars: 40 });
    const points = (Array.isArray(raw.points) ? raw.points : [])
        .map(p => cleanLine(p, { maxWords: 6, maxChars: 48 }))
        .filter(Boolean)
        .filter((p, i, list) => list.indexOf(p) === i)
        .slice(0, 6);
    const statValue = cleanLine(raw.stat?.value, { maxWords: 2, maxChars: 12 });
    const statLabel = cleanLine(raw.stat?.label, { maxWords: 4, maxChars: 32 });
    const stat = statValue ? { value: statValue, label: statLabel || '' } : null;

    // R101 PHASE 1 — when the model also decided the structure: an ordered
    // beat list and a tone word, both validated against the same vocabulary
    // SceneDirector.js itself uses.
    const beats = Array.isArray(raw.beats) ? raw.beats.slice(0, 8).map(beat => cleanBeat(beat, visualCatalog, transcript, graphicCatalog, templateDefaults, evidenceSource, timelineWords, sfxCatalog)).filter(Boolean) : [];
    const sfxCues = beats.map(beat => beat.sfx).filter(Boolean).slice(0, 8);
    const toneRaw = typeof raw.tone === 'string' ? raw.tone.trim().toLowerCase() : '';
    const tone = TONE_KEYS.includes(toneRaw) ? toneRaw : '';
    const background = cleanSceneBackground(raw.background);
    const palette = cleanPalette(raw.palette);
    const cadence = cleanCadence(raw.cadence);
    const camera = cleanCamera(raw.camera);
    const atmosphere = cleanAtmosphere(raw.atmosphere);
    const authoredScene = cleanAuthoredScene(raw.authoredScene);

    // A single word is a label, not a title; two words is the floor.
    const usableTitle = title.split(' ').length >= 2 ? title : '';
    if (!usableTitle && points.length === 0 && !cta && !stat && beats.length === 0 && !authoredScene) return null;
    return {
        title: usableTitle,
        points,
        cta,
        ...(stat ? { stat } : {}),
        ...(beats.length ? { beats } : {}),
        ...(sfxCues.length ? { sfxCues } : {}),
        ...(tone ? { tone } : {}),
        ...(background ? { background } : {}),
        ...(palette ? { palette } : {}),
        ...(cadence ? { cadence } : {}),
        ...(camera ? { camera } : {}),
        ...(atmosphere ? { atmosphere } : {}),
        ...(authoredScene ? { authoredScene } : {}),
    };
}

router.post('/short-plan', authenticateUser, async (req, res) => {
    // Rate limiter: mounted under aiLimiter in index.js (LLM call).
    const { text, platform, duration } = req.body || {};
    const performanceGuidance = String(req.body?.performanceGuidance || '').trim().slice(0, 500);
    const cleanText = String(text || '').trim().slice(0, 2000);
    if (!cleanText) return res.status(400).json({ error: 'text is required' });
    const plat = ['tiktok', 'reels', 'shorts'].includes(platform) ? platform : 'tiktok';
    const label = { tiktok: 'TikTok', reels: 'Instagram Reels', shorts: 'YouTube Shorts' }[plat];
    if (!isAIConfigured()) return res.json({ source: 'rules', plan: null });
    try {
        const ai = getAIClient({ timeout: 30_000 });
        const provider = resolveProvider({ capability: 'chat' });
        const requestParams = {
            model: resolveModel('gpt-4o', 'chat'),
            messages: [{ role: 'user', content: buildShortPlanPrompt({ text: cleanText, platform: label, duration: Number(duration) || 30, performanceGuidance }) }],
            temperature: 0.7,
            max_tokens: 400,
        };
        if (provider !== 'groq' && !/gemma/i.test(requestParams.model)) {
            requestParams.response_format = { type: 'json_object' };
        }
        let completion;
        try {
            completion = await ai.chat.completions.create(requestParams);
        } catch (callErr) {
            if (requestParams.response_format && (callErr.status === 400 || /validate json/i.test(callErr.message))) {
                console.warn('[motionRoutes /short-plan] JSON mode rejected, retrying without response_format');
                delete requestParams.response_format;
                completion = await ai.chat.completions.create(requestParams);
            } else {
                throw callErr;
            }
        }
        const raw = completion?.choices?.[0]?.message?.content;
        const parsed = raw ? repairAndParseJSON(raw) : null;
        const plan = (parsed?.ok && parsed.data) ? cleanShortPlan(parsed.data) : (raw ? cleanShortPlan(JSON.parse(raw)) : null);
        return res.json({ source: plan ? 'llm' : 'rules', plan });
    } catch (err) {
        console.warn('[motionRoutes /short-plan] LLM failed, client uses rules:', err.message);
        return res.json({ source: 'rules', plan: null });
    }
});

router.post('/scene-plan', authenticateUser, async (req, res) => {
    // Rate limiter: mounted under aiLimiter in index.js (LLM call).
    const { brief, transcript, beats, tone, platform, timeoutMs: requestedTimeoutMs } = req.body || {};
    const editingStyle = sanitizeEditingStyle(req.body?.editingStyle);
    // Auto creative direction is opt-in per request. Reference-guided edits
    // may explicitly ask for full graphics/motion design on Interview and
    // Podcast footage too; the style no longer silently vetoes that request.
    const autoCreative = req.body?.autoCreative === true;
    const skillGuidance = String(req.body?.skillGuidance || '').trim().slice(0, 4000);
    const cleanBrief = String(brief || '').trim().slice(0, 600);
    if (!cleanBrief) return res.status(400).json({ error: 'brief is required' });
    const cleanTranscript = String(transcript || '').trim().slice(0, 12_000);
    const explicitSfxRequest = /\b(?:sfx|sound effects?|sound design|add (?:a|the|some) (?:sounds?|whoosh|swoosh|riser|impact|pop|click|chime|boom))\b/i.test(`${cleanBrief} ${skillGuidance}`);
    const configuredSfxLevel = sfxLevel(editingStyle);
    const sceneSfxLevel = configuredSfxLevel === 'none' && explicitSfxRequest ? 'subtle' : configuredSfxLevel;
    const sfxCatalog = sceneSfxLevel === 'none' ? [] : sceneSfxCatalogFor(`${cleanBrief} ${cleanTranscript}`, sceneSfxLevel);
    const timelineWords = (Array.isArray(req.body?.timelineWords) ? req.body.timelineWords : []).slice(0, 800).map(item => ({
        word: String(item?.word ?? item?.text ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80),
        start: Number(item?.start),
        end: Number(item?.end),
    })).filter(item => item.word && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end >= item.start);
    const timelineAnchored = req.body?.timelineAnchored === true && timelineWords.length > 0;
    const rawReferenceStyle = req.body?.referenceStyle && typeof req.body.referenceStyle === 'object' ? req.body.referenceStyle : null;
    const cleanHex = value => /^#[\da-f]{6}$/i.test(String(value || '')) ? String(value).toUpperCase() : null;
    const rawBrand = req.body?.brandKit && typeof req.body.brandKit === 'object' ? req.body.brandKit : null;
    const cleanBrandKit = rawBrand ? {
        ...(String(rawBrand.name || '').trim() ? { name: String(rawBrand.name).trim().slice(0, 60) } : {}),
        ...(cleanHex(rawBrand.accent) ? { accent: cleanHex(rawBrand.accent) } : {}),
        ...(cleanHex(rawBrand.accent2) ? { accent2: cleanHex(rawBrand.accent2) } : {}),
        ...(cleanHex(rawBrand.text) ? { text: cleanHex(rawBrand.text) } : {}),
        ...(cleanHex(rawBrand.surface) ? { surface: cleanHex(rawBrand.surface) } : {}),
        ...(['display', 'label', 'body', 'mono'].reduce((fonts, key) => {
            const value = String(rawBrand[key] || '').trim().slice(0, 80);
            if (value && !value.includes(',')) fonts[key] = value;
            return fonts;
        }, {})),
        hasLogo: rawBrand.hasLogo === true || Boolean(String(rawBrand.logoUrl || '').trim()),
    } : null;
    const cleanTextStyle = raw => {
        if (!raw || typeof raw !== 'object') return null;
        const fonts = new Set(['Inter', 'Anton', 'Montserrat', 'Poppins', 'DM Sans', 'Playfair Display', 'Cormorant Garamond', 'Rajdhani', 'JetBrains Mono', 'Oswald', 'Bebas Neue']);
        const animations = new Set(['fade', 'slide-up', 'slide-down', 'pop', 'scale-reveal', 'blur-reveal', 'glow-reveal', 'typewriter']);
        const out = {};
        if (fonts.has(raw.fontFamily)) out.fontFamily = raw.fontFamily;
        if ([400, 500, 600, 700, 800, 900].includes(Number(raw.fontWeight))) out.fontWeight = Number(raw.fontWeight);
        if (cleanHex(raw.color)) out.color = cleanHex(raw.color);
        for (const key of ['x', 'y']) if (Number.isFinite(Number(raw[key]))) out[key] = Math.max(8, Math.min(92, Number(raw[key])));
        if (animations.has(raw.animationIn)) out.animationIn = raw.animationIn;
        if (animations.has(raw.animationOut)) out.animationOut = raw.animationOut;
        return Object.keys(out).length ? out : null;
    };
    const allowedReferenceTransitions = new Set(['flash', 'dip', 'whip-left', 'whip-right', 'zoom-punch', 'glitch', 'speed-lines', 'circle-wipe', 'bar-wipe', 'blinds', 'diagonal-wipe', 'soft-blur', 'push-left', 'push-right', 'color-flash']);
    const cleanSceneDirection = direction => {
        const style = cleanTextStyle(direction);
        const transitionAfter = String(direction?.transitionAfter || '').trim().toLowerCase().replace(/[ _]+/g, '-');
        const color = cleanHex(direction?.color || direction?.textColor);
        const accentColor = cleanHex(direction?.accentColor);
        return {
            time: Number.isFinite(Number(direction?.time)) ? Math.max(0, Math.min(24 * 60 * 60, Number(direction.time))) : null,
            role: ['hook', 'title', 'caption', 'graphic', 'transition', 'unknown'].includes(direction?.role) ? direction.role : 'unknown',
            ...(style?.fontFamily ? { fontFamily: style.fontFamily } : {}),
            ...(style?.fontWeight ? { fontWeight: style.fontWeight } : {}),
            ...(color ? { color } : {}),
            ...(accentColor ? { accentColor } : {}),
            ...(style?.x != null ? { x: style.x } : {}),
            ...(style?.y != null ? { y: style.y } : {}),
            ...(style?.animationIn ? { animationIn: style.animationIn } : {}),
            ...(['fade', 'slide-up', 'slide-down', 'pop', 'scale-reveal', 'blur-reveal', 'glow-reveal', 'typewriter'].includes(direction?.animationOut) ? { animationOut: direction.animationOut } : {}),
            ...(allowedReferenceTransitions.has(transitionAfter) ? { transitionAfter } : {}),
            confidence: Math.max(0, Math.min(1, Number(direction?.confidence) || 0)),
        };
    };
    const cleanReferenceStyle = rawReferenceStyle ? {
        confidence: Math.max(0, Math.min(1, Number(rawReferenceStyle.confidence) || 0)),
        visualTone: ['cinematic', 'editorial', 'warm', 'viral', 'technology'].includes(rawReferenceStyle.visualTone) ? rawReferenceStyle.visualTone : null,
        motionEnergy: ['low', 'medium', 'high'].includes(rawReferenceStyle.motionEnergy) ? rawReferenceStyle.motionEnergy : null,
        colorPalette: (Array.isArray(rawReferenceStyle.colorPalette) ? rawReferenceStyle.colorPalette : []).map(cleanHex).filter(Boolean).slice(0, 3),
        accent: cleanHex(rawReferenceStyle.accent),
        textColor: cleanHex(rawReferenceStyle.textColor),
        titleTreatment: ['none', 'minimal', 'top_card', 'centered', 'large_kinetic', 'lower_third', 'editorial_serif'].includes(rawReferenceStyle.titleTreatment) ? rawReferenceStyle.titleTreatment : null,
        captionTreatment: ['none', 'minimal', 'clean', 'bold', 'word_highlight', 'boxed', 'kinetic'].includes(rawReferenceStyle.captionTreatment) ? rawReferenceStyle.captionTreatment : null,
        durationSec: Number.isFinite(Number(rawReferenceStyle.durationSec)) ? Math.max(0.1, Math.min(24 * 60 * 60, Number(rawReferenceStyle.durationSec))) : null,
        titleComponent: ['TitleSequence', 'KineticTitle'].includes(rawReferenceStyle.titleComponent) ? rawReferenceStyle.titleComponent : null,
        titlePreset: ({
            TitleSequence: ['cinematic', 'modern-bold', 'minimal', 'editorial-serif'],
            KineticTitle: ['creator', 'punchy', 'futurist'],
        })[rawReferenceStyle.titleComponent]?.includes(rawReferenceStyle.titlePreset) ? rawReferenceStyle.titlePreset : null,
        graphicsDensity: ['sparse', 'balanced', 'dense'].includes(rawReferenceStyle.graphicsDensity) ? rawReferenceStyle.graphicsDensity : null,
        transitionPacing: ['slow', 'medium', 'fast'].includes(rawReferenceStyle.transitionPacing) ? rawReferenceStyle.transitionPacing : null,
        transitionTypes: (Array.isArray(rawReferenceStyle.transitionTypes) ? rawReferenceStyle.transitionTypes : [])
            .map(value => String(value || '').trim().toLowerCase().replace(/[ _]+/g, '-'))
            .filter(value => allowedReferenceTransitions.has(value)).slice(0, 6),
        titleStyle: cleanTextStyle(rawReferenceStyle.titleStyle),
        captionStyle: cleanTextStyle(rawReferenceStyle.captionStyle),
        motifs: (Array.isArray(rawReferenceStyle.motifs) ? rawReferenceStyle.motifs : []).map(value => String(value || '').trim().slice(0, 60)).filter(Boolean).slice(0, 4),
        referenceAudioSummary: String(rawReferenceStyle.referenceAudioSummary || '').trim().slice(0, 1800),
        referenceEditMap: (Array.isArray(rawReferenceStyle.referenceEditMap) ? rawReferenceStyle.referenceEditMap : [])
            .slice(0, 25).map(item => ({
                time: Number.isFinite(Number(item?.time)) ? Math.max(0, Math.min(24 * 60 * 60, Number(item.time))) : null,
                shotType: ['talking_head', 'broll', 'product', 'screen', 'graphic', 'unknown'].includes(item?.shotType) ? item.shotType : 'unknown',
                mainShot: String(item?.mainShot || '').trim().slice(0, 140),
                overlay: String(item?.overlay || '').trim().slice(0, 140),
                captionText: String(item?.captionText || '').trim().slice(0, 120),
                overlayText: String(item?.overlayText || '').trim().slice(0, 120),
                confidence: Math.max(0, Math.min(1, Number(item?.confidence) || 0)),
            })).filter(item => item.time !== null && item.confidence >= 0.4
                && (item.mainShot || item.overlay || item.captionText || item.overlayText)),
        sceneDirections: (Array.isArray(rawReferenceStyle.sceneDirections) ? rawReferenceStyle.sceneDirections : [])
            .slice(0, 12).map(cleanSceneDirection).filter(direction => direction.confidence >= 0.45),
        motionCues: (Array.isArray(rawReferenceStyle.motionCues) ? rawReferenceStyle.motionCues : []).slice(0, 8).map(cue => ({
            role: ['hook', 'title', 'caption', 'graphic', 'background', 'transition'].includes(cue?.role) ? cue.role : 'graphic',
            startProgress: Math.max(0, Math.min(1, Number(cue?.startProgress) || 0)),
            endProgress: Math.max(0, Math.min(1, Number(cue?.endProgress) || 0)),
            from: cue?.from && typeof cue.from === 'object' ? { x: Number.isFinite(Number(cue.from.x)) ? Math.max(8, Math.min(92, Number(cue.from.x))) : null, y: Number.isFinite(Number(cue.from.y)) ? Math.max(8, Math.min(92, Number(cue.from.y))) : null, scale: Number.isFinite(Number(cue.from.scale)) ? Math.max(0.5, Math.min(1.8, Number(cue.from.scale))) : null } : null,
            to: cue?.to && typeof cue.to === 'object' ? { x: Number.isFinite(Number(cue.to.x)) ? Math.max(8, Math.min(92, Number(cue.to.x))) : null, y: Number.isFinite(Number(cue.to.y)) ? Math.max(8, Math.min(92, Number(cue.to.y))) : null, scale: Number.isFinite(Number(cue.to.scale)) ? Math.max(0.5, Math.min(1.8, Number(cue.to.scale))) : null } : null,
            animationIn: String(cue?.animationIn || '').slice(0, 24),
            animationOut: String(cue?.animationOut || '').slice(0, 24),
            transitionAfter: String(cue?.transitionAfter || '').slice(0, 24),
            confidence: Math.max(0, Math.min(1, Number(cue?.confidence) || 0)),
        })).filter(cue => cue.endProgress >= cue.startProgress && cue.confidence >= 0.45),
    } : null;
    const beatList = (Array.isArray(beats) ? beats : []).map(b => String(b || '').slice(0, 20)).filter(Boolean).slice(0, 8);

    const cleanTone = tone ? String(tone).slice(0, 40) : '';
    const cleanPlatform = platform ? String(platform).slice(0, 40) : '';
    const aspectRatio = ['9:16', '1:1', '4:3', '4:5', '21:9', '16:9'].includes(req.body?.aspectRatio) ? req.body.aspectRatio : '16:9';
    // Pro short finish supplies a bounded budget because it has a local
    // transcript/technique fallback. Leave enough time for Gemini to finish
    // its structured response; clamp client input so it cannot extend this.
    const sceneTimeoutMs = Number(requestedTimeoutMs) > 0
        ? Math.min(45_000, Math.max(1_000, Number(requestedTimeoutMs)))
        : 45_000;

    // R103 — retrieve the knowledge-base shortlist for this brief before the
    // model is asked anything, and hand it to the prompt builder through a
    // closure rather than widening generateScenePlan's signature. The provider
    // calls `buildPrompt({ brief, transcript, beats, tone, platform })` and
    // knows nothing about techniques, which is exactly the point: the KB is a
    // prompt-time input, not a new contract between route and provider.
    //
    // The query is the brief plus the transcript's opening, because the brief
    // from Pro Finish is deliberately generic ("open strong, surface the key
    // point") — the transcript is where the words that should drive retrieval
    // actually live.
    const retrievalQuery = `${cleanBrief} ${cleanTranscript}`.trim();
    let techniques = [];
    try {
        // shortlistForPlan, not findTechniques: the model has not chosen its
        // beats yet, so the shortlist has to cover the kinds it might choose
        // rather than only the best matches for the brief's wording.
        techniques = shortlistForPlan(retrievalQuery, {
            tone: cleanTone,
            platform: cleanPlatform,
            aspectRatio,
            coverBeatKinds: beatList.length > 0 ? beatList : undefined,
            limit: 8,
        });
    } catch (err) {
        // Retrieval is a local, pure scoring pass, so this should not happen —
        // but a KB failure must never cost the caller its scene plan.
        console.warn('[motionRoutes /scene-plan] technique retrieval failed, continuing without a shortlist:', err.message);
        techniques = [];
    }

    // The browser uses this compact, validated subset to compose a
    // transcript-grounded fallback if the model times out. Previously the
    // route returned only technique names, so the knowledge-base shortlist
    // could be reported but not executed when there was no AI scene plan.
    const motionTechniques = techniques.map(({ technique }) => ({
        name: technique.name,
        displayName: technique.displayName,
        description: technique.description,
        searchKeywords: technique.searchKeywords,
        bestUseCases: technique.bestUseCases,
        category: technique.category,
        mood: technique.mood,
        tones: technique.tones,
        beatKinds: technique.beatKinds,
        motion: technique.motion,
    }));

    let visualCatalog = {};
    let graphicCatalog = {};
    let graphicParamCatalog = {};
    let templateDefaults = {};
    try {
        const { LOOKS } = await loadSceneComposer();
        ({ TEMPLATE_DEFAULTS: templateDefaults } = await loadTemplateGraphics());
        visualCatalog = sceneVisualCatalog(LOOKS);
        graphicCatalog = sceneGraphicCatalog(templateDefaults);
        graphicParamCatalog = Object.fromEntries(Object.values(graphicCatalog).flat().map(template => [
            template,
            Object.keys(templateDefaults[template] || {}).map(name => ({ name, required: (SCENE_GRAPHIC_REQUIRED_FIELDS[template] || []).includes(name) })),
        ]));
    } catch (err) {
        // The scene plan remains usable with tone defaults if the optional
        // visual catalogue cannot be loaded in this deployment.
        console.warn('[motionRoutes /scene-plan] visual catalog unavailable:', err.message);
    }

    try {
        const result = await generateScenePlan({
            brief: cleanBrief,
            transcript: cleanTranscript,
            beats: beatList,
            tone: cleanTone,
            platform: cleanPlatform,
            aspectRatio,
            timeoutMs: sceneTimeoutMs,
            // Original artwork and 3D meshes are long answers; at the default
            // budget the JSON is cut off and the whole plan is lost.
            maxTokens: autoCreative ? 9000 : 3500,
            creativeScene: autoCreative,
            buildPrompt: (args) => buildScenePlanPrompt({ ...args, skillGuidance, referenceStyle: cleanReferenceStyle, brandKit: cleanBrandKit, techniques, visualCatalog, graphicCatalog, graphicParamCatalog, sfxCatalog, useVibedStandards: true, timelineAnchored, autoCreative, editingStyle }),
            cleanPlan: (raw) => cleanScenePlan(raw, visualCatalog, cleanTranscript, graphicCatalog, templateDefaults, `${cleanTranscript}\n${cleanBrief}`, timelineWords, sfxCatalog),
        });
        return res.json({
            source: result.source,
            plan: result.plan,
            referenceStyleApplied: Boolean(cleanReferenceStyle),
            // What the KB offered, so the client (and the tests) can see the
            // library was consulted even when the model ignored it.
            techniques: techniques.map(t => t.technique.name),
            motionTechniques,
            // R104b — WHY there is no plan. The three rules-fallback paths are
            // completely different problems with identical output: the
            // provider is deliberately set to "rules", the provider is set to
            // a real model but has no credentials, or the model was called and
            // failed. Only the operator can act on the difference, and until
            // now that difference existed only in a server telemetry line.
            // No credentials, keys or prompts are included — just the category
            // and the provider name the operator configured.
            ...(result.plan ? {} : {
                failureCategory: result.failureCategory || 'unknown',
                provider: result.provider || null,
            }),
        });
    } catch (err) {
        console.warn('[motionRoutes /scene-plan] generation failed, falling back to rules:', err.message);
        return res.json({
            source: 'rules',
            plan: null,
            referenceStyleApplied: Boolean(cleanReferenceStyle),
            techniques: techniques.map(t => t.technique.name),
            motionTechniques,
            failureCategory: 'route_error',
            provider: null,
        });
    }
});

/**
 * POST /api/motion/scene-review
 * Review one rendered editor frame against the authored scene direction.
 * The browser sends a bounded JPEG data URL and the scene's semantic layers;
 * the vision model returns concise, beat-specific visual QA.
 */
router.post('/scene-review', authenticateUser, async (req, res) => {
    const { frames, scene, reviewMode } = req.body || {};
    const safeFrames = (Array.isArray(frames) ? frames : []).slice(0, 8).map(frame => ({
        beat: Math.max(1, Math.min(12, Number(frame?.beat) || 1)),
        label: String(frame?.label || '').slice(0, 80),
        time: Math.max(0, Math.min(3600, Number(frame?.time) || 0)),
        image: typeof frame?.image === 'string' ? frame.image : '',
    }));
    if (!safeFrames.length || safeFrames.some(frame => !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(frame.image))) {
        return res.status(400).json({ error: 'One to eight base64 JPEG, PNG, or WebP preview frames are required.' });
    }
    if (safeFrames.some(frame => frame.image.length > 2_000_000)
        || safeFrames.reduce((total, frame) => total + frame.image.length, 0) > 8_000_000) {
        return res.status(413).json({ error: 'The scene contact sheet is too large.' });
    }
    const boundedSceneNumber = (value, min, max) => value != null && value !== '' && Number.isFinite(Number(value))
        ? Math.max(min, Math.min(max, Number(value))) : null;
    const safeScene = {
        name: String(scene?.name || 'Untitled scene').slice(0, 100),
        tone: String(scene?.tone || '').slice(0, 80),
        colorGradeDirection: reviewMode === 'color_grade' ? String(scene?.colorGradeDirection || '').slice(0, 600) : '',
        storyCoverage: scene?.storyCoverage && typeof scene.storyCoverage === 'object' ? {
            durationSec: boundedSceneNumber(scene.storyCoverage.durationSec, 0, 24 * 60 * 60),
            sampleCount: Math.max(0, Math.min(8, Number(scene.storyCoverage.sampleCount) || 0)),
            bodySceneCount: Math.max(0, Math.min(40, Number(scene.storyCoverage.bodySceneCount) || 0)),
            sampleTimes: (Array.isArray(scene.storyCoverage.sampleTimes) ? scene.storyCoverage.sampleTimes : [])
                .slice(0, 8).map(value => boundedSceneNumber(value, 0, 24 * 60 * 60)),
        } : null,
        referenceStyle: scene?.referenceStyle && typeof scene.referenceStyle === 'object' ? {
            confidence: Math.max(0, Math.min(1, Number(scene.referenceStyle.confidence) || 0)),
            visualTone: String(scene.referenceStyle.visualTone || '').slice(0, 40),
            motionEnergy: ['low', 'medium', 'high'].includes(scene.referenceStyle.motionEnergy) ? scene.referenceStyle.motionEnergy : null,
            captionTreatment: ['none', 'minimal', 'clean', 'bold', 'word_highlight', 'boxed', 'kinetic'].includes(scene.referenceStyle.captionTreatment) ? scene.referenceStyle.captionTreatment : null,
            graphicsDensity: ['sparse', 'balanced', 'dense'].includes(scene.referenceStyle.graphicsDensity) ? scene.referenceStyle.graphicsDensity : null,
            transitionPacing: ['slow', 'medium', 'fast'].includes(scene.referenceStyle.transitionPacing) ? scene.referenceStyle.transitionPacing : null,
            durationSec: boundedSceneNumber(scene.referenceStyle.durationSec, 0.1, 24 * 60 * 60),
            colorPalette: (Array.isArray(scene.referenceStyle.colorPalette) ? scene.referenceStyle.colorPalette : [])
                .filter(value => /^#[\da-f]{6}$/i.test(String(value || ''))).slice(0, 5),
            titleTreatment: String(scene.referenceStyle.titleTreatment || '').slice(0, 40),
            titleComponent: ['TitleSequence', 'KineticTitle'].includes(scene.referenceStyle.titleComponent) ? scene.referenceStyle.titleComponent : null,
            titlePreset: String(scene.referenceStyle.titlePreset || '').slice(0, 40),
            motifs: (Array.isArray(scene.referenceStyle.motifs) ? scene.referenceStyle.motifs : []).map(value => String(value || '').slice(0, 80)).slice(0, 5),
            titleStyle: scene.referenceStyle.titleStyle && typeof scene.referenceStyle.titleStyle === 'object' ? {
                fontFamily: String(scene.referenceStyle.titleStyle.fontFamily || '').slice(0, 40),
                fontWeight: [400, 500, 600, 700, 800, 900].includes(Number(scene.referenceStyle.titleStyle.fontWeight)) ? Number(scene.referenceStyle.titleStyle.fontWeight) : null,
                color: /^#[\da-f]{6}$/i.test(String(scene.referenceStyle.titleStyle.color || '')) ? scene.referenceStyle.titleStyle.color : null,
                x: boundedSceneNumber(scene.referenceStyle.titleStyle.x, 8, 92),
                y: boundedSceneNumber(scene.referenceStyle.titleStyle.y, 8, 92),
                animationIn: String(scene.referenceStyle.titleStyle.animationIn || '').slice(0, 30),
            } : null,
            captionStyle: scene.referenceStyle.captionStyle && typeof scene.referenceStyle.captionStyle === 'object' ? {
                fontFamily: String(scene.referenceStyle.captionStyle.fontFamily || '').slice(0, 40),
                fontWeight: [400, 500, 600, 700, 800, 900].includes(Number(scene.referenceStyle.captionStyle.fontWeight)) ? Number(scene.referenceStyle.captionStyle.fontWeight) : null,
                color: /^#[\da-f]{6}$/i.test(String(scene.referenceStyle.captionStyle.color || '')) ? scene.referenceStyle.captionStyle.color : null,
                x: boundedSceneNumber(scene.referenceStyle.captionStyle.x, 8, 92),
                y: boundedSceneNumber(scene.referenceStyle.captionStyle.y, 8, 92),
                animationIn: String(scene.referenceStyle.captionStyle.animationIn || '').slice(0, 30),
            } : null,
            transitionTypes: (Array.isArray(scene.referenceStyle.transitionTypes) ? scene.referenceStyle.transitionTypes : [])
                .map(value => String(value || '').slice(0, 30)).slice(0, 5),
            sceneDirections: (Array.isArray(scene.referenceStyle.sceneDirections) ? scene.referenceStyle.sceneDirections : []).slice(0, 12).map(direction => ({
                time: boundedSceneNumber(direction?.time, 0, 24 * 60 * 60),
                role: ['hook', 'title', 'caption', 'graphic', 'transition', 'unknown'].includes(direction?.role) ? direction.role : 'unknown',
                fontFamily: String(direction?.fontFamily || '').slice(0, 40),
                fontWeight: [400, 500, 600, 700, 800, 900].includes(Number(direction?.fontWeight)) ? Number(direction.fontWeight) : null,
                color: /^#[\da-f]{6}$/i.test(String(direction?.color || '')) ? direction.color : null,
                accentColor: /^#[\da-f]{6}$/i.test(String(direction?.accentColor || '')) ? direction.accentColor : null,
                x: boundedSceneNumber(direction?.x, 8, 92),
                y: boundedSceneNumber(direction?.y, 8, 92),
                animationIn: String(direction?.animationIn || '').slice(0, 30),
                animationOut: String(direction?.animationOut || '').slice(0, 30),
                transitionAfter: String(direction?.transitionAfter || '').slice(0, 30),
                confidence: Math.max(0, Math.min(1, Number(direction?.confidence) || 0)),
            })),
            motionCues: (Array.isArray(scene.referenceStyle.motionCues) ? scene.referenceStyle.motionCues : []).slice(0, 8).map(cue => ({
                role: String(cue?.role || '').slice(0, 20),
                startProgress: boundedSceneNumber(cue?.startProgress, 0, 1),
                endProgress: boundedSceneNumber(cue?.endProgress, 0, 1),
                from: cue?.from && typeof cue.from === 'object' ? { x: boundedSceneNumber(cue.from.x, 0, 100), y: boundedSceneNumber(cue.from.y, 0, 100), scale: boundedSceneNumber(cue.from.scale, 0.5, 1.8) } : null,
                to: cue?.to && typeof cue.to === 'object' ? { x: boundedSceneNumber(cue.to.x, 0, 100), y: boundedSceneNumber(cue.to.y, 0, 100), scale: boundedSceneNumber(cue.to.scale, 0.5, 1.8) } : null,
                animationIn: String(cue?.animationIn || '').slice(0, 30),
                animationOut: String(cue?.animationOut || '').slice(0, 30),
                transitionAfter: String(cue?.transitionAfter || '').slice(0, 30),
                confidence: Math.max(0, Math.min(1, Number(cue?.confidence) || 0)),
            })),
        } : null,
        directions: (Array.isArray(scene?.directions) ? scene.directions : []).slice(0, 12).map(item => ({
            beat: Math.max(1, Math.min(12, Number(item?.beat) || 1)),
            kind: String(item?.kind || '').slice(0, 30),
            component: String(item?.component || '').slice(0, 50),
            preset: String(item?.preset || '').slice(0, 50),
            direction: String(item?.direction || '').slice(0, 240),
        })),
        layers: (Array.isArray(scene?.layers) ? scene.layers : []).slice(0, 24).map(item => ({
            id: String(item?.id || '').slice(0, 100),
            type: String(item?.type || '').slice(0, 20),
            name: String(item?.name || '').slice(0, 80),
            text: String(item?.text || '').slice(0, 180),
            x: Number.isFinite(Number(item?.x)) ? Number(item.x) : undefined,
            y: Number.isFinite(Number(item?.y)) ? Number(item.y) : undefined,
            duration: Number.isFinite(Number(item?.duration)) ? Number(item.duration) : undefined,
        })),
        cutBoundaries: (Array.isArray(scene?.cutBoundaries) ? scene.cutBoundaries : []).slice(0, 2).map(item => ({
            id: String(item?.id || '').slice(0, 120),
            time: boundedSceneNumber(item?.time, 0, 24 * 60 * 60),
            beforeClip: String(item?.beforeClip || '').slice(0, 80),
            afterClip: String(item?.afterClip || '').slice(0, 80),
            sameSource: item?.sameSource === true,
            transcriptBefore: String(item?.transcriptBefore || '').slice(0, 180),
            transcriptAfter: String(item?.transcriptAfter || '').slice(0, 180),
        })),
    };
    if (!isAIConfigured({ provider: 'openai' })) {
        return res.status(503).json({ error: 'Scene review needs an OpenAI API key.' });
    }
    try {
        // Keep this visual QA path on OpenAI regardless of the app-wide vision
        // provider; provider overloads get a few bounded retries before review
        // is marked unavailable. The edit itself remains available either way.
        const vision = getAIFor('vision', 'gpt-4o', { provider: 'openai', maxRetries: 4 });
        if (!vision?.client) return res.status(503).json({ error: 'Scene review needs an OpenAI API key.' });
        const completion = await vision.client.chat.completions.create({
            model: vision.model,
            messages: [{
                role: 'user',
                content: [
                    { type: 'text', text: reviewMode === 'color_grade'
                        ? `Act as a professional colorist. Inspect the actual pixels in each supplied frame. Recommend a subtle, technically sound grade for the underlying video footage, not the UI/graphics/captions. Scene/style context: ${JSON.stringify({ ...safeScene, colorGradeDirection: undefined })}. User's explicit grade direction: ${safeScene.colorGradeDirection || 'none'}. Judge exposure, white balance/color cast, contrast, highlight and shadow detail, saturation, and visible skin tones. When the image already looks balanced, recommend only small finishing adjustments or an empty adjustment object. Never apply a generic LUT just because the user asked to color grade. If the user gave a specific look, use it as direction while preserving detail and believable skin. Each frame is labeled with a beat and clip name; assess each independently. Return JSON only: {"summary":"brief visual assessment","grades":[{"beat":1,"confidence":0.0,"observation":"visible issue or reason for restrained finish","adjustments":{"brightness":100,"contrast":100,"saturate":100,"hueRotate":0,"temperature":0,"tint":0,"exposure":0,"highlights":0,"shadows":0,"vibrance":0}}]}. Use only numeric adjustments. Neutral values: brightness/contrast/saturate=100; hueRotate, temperature, tint, exposure, highlights, shadows, vibrance=0. Only return supported keys that need a change; keep changes conservative (brightness/contrast/saturate 85–115, hueRotate within ±8 degrees, temperature ±18, tint ±10, exposure ±15, highlights/shadows ±25, vibrance ±20). Confidence is 0–1. Do not infer what is outside the visible frame.`
                        : `Act as a senior video editor reviewing rendered timeline footage. Scene intent and edit details: ${JSON.stringify(safeScene)}. ${reviewMode === 'timeline_edit' ? 'Each boundary has four labeled frames: two before and two after the cut. Review the visual continuity, whether a cut interrupts a gesture or expression, whether the two shots are an intentional switch or a jarring accidental jump, and whether the nearby transcript suggests a sentence or reaction was cut off. Do not infer motion from one frame alone; compare the labeled sequence. Avoid penalizing intentional interview jump cuts or cuts between different sources. Return only concrete issues visible in the supplied frames or strongly supported by transcript context. The review is advisory: never ask for automatic timing or transition changes, since the source range and intent may not be recoverable from stills.' : reviewMode === 'motion' ? 'Each image is a beat-specific motion strip, ordered by beat number. Its three labeled columns show enter, hold, and exit. Compare phases within each strip for timing, continuity, readable holds, and purposeful transitions.' : 'These are representative frames sampled from the opening, body, and closing of the full edit, not consecutive pieces of one title. Use their time labels and storyCoverage to judge progression and long stretches without supporting visuals.'} ${safeScene.referenceStyle ? 'Use referenceStyle as a bounded style target: compare visible palette, typography hierarchy, placement, motion cues and transition grammar. Adapt the reference to the source content; do not request copied wording or exact artwork. Distinguish a visible mismatch from an unobservable detail.' : ''} ${reviewMode === 'timeline_edit' ? 'Return JSON: {"score":0-100,"summary":"one sentence","findings":[{"severity":"high|medium|low","boundaryId":"exact supplied id","issue":"specific visible cut problem","fix":"concrete manual adjustment suggestion"}]}. Limit findings to 5. Return an empty findings list if the sampled cuts look coherent.' : `${buildMotionCriticSkill({ scene: safeScene, reviewMode })} Review whether each graphic supports its spoken beat, avoids visible faces, remains readable over the footage, and uses a purposeful visual rhythm. Flag face obstruction, unreadable type, repetitive cards, and long unsupported stretches when the sampled frames or storyCoverage support that finding. Report only concrete issues visible in these frames or measurable coverage gaps; do not invent issues. For each issue propose a fix. When a safe, precise one-layer change is apparent, include an edit using only an existing layer id and one or more of: transform.x/transform.y (0-100), style.fontSize (8-400), or duration (0.2-12 seconds) for a non-group layer. Do not change content or invent copy. Return JSON: {"score":0-100,"summary":"one sentence","findings":[{"severity":"high|medium|low","beat":1,"issue":"specific visible issue","fix":"specific change to make","edit":{"nodeId":"existing layer id","transform":{"x":50,"y":50},"style":{"fontSize":48},"duration":3.5}}]}. Limit findings to 5. If it looks good, return an empty findings list.`}` },
                    ...safeFrames.flatMap(frame => [
                        { type: 'text', text: `Beat ${frame.beat} · ${frame.label || 'Scene beat'} · ${frame.time.toFixed(2)}s` },
                        { type: 'image_url', image_url: { url: frame.image, detail: 'high' } },
                    ]),
                ],
            }],
            response_format: { type: 'json_object' },
            temperature: 0.2,
            max_tokens: 700,
        });
        const raw = JSON.parse(completion?.choices?.[0]?.message?.content || '{}');
        if (reviewMode === 'color_grade') {
            const ranges = {
                brightness: [85, 115, 100], contrast: [85, 115, 100], saturate: [85, 115, 100], saturation: [85, 115, 100],
                hueRotate: [-8, 8, 0], temperature: [-18, 18, 0], tint: [-10, 10, 0], exposure: [-15, 15, 0],
                highlights: [-25, 25, 0], shadows: [-25, 25, 0], vibrance: [-20, 20, 0],
            };
            const grades = (Array.isArray(raw.grades) ? raw.grades : []).slice(0, 8).map(item => {
                const beat = Math.max(1, Math.min(8, Math.floor(Number(item?.beat) || 1)));
                const adjustments = {};
                for (const [key, [min, max, neutral]] of Object.entries(ranges)) {
                    const value = Number(item?.adjustments?.[key]);
                    if (Number.isFinite(value)) {
                        const bounded = Math.max(min, Math.min(max, value));
                        if (Math.abs(bounded - neutral) > 0.01) adjustments[key === 'saturation' ? 'saturate' : key] = bounded;
                    }
                }
                return {
                    beat,
                    confidence: Math.max(0, Math.min(1, Number(item?.confidence) || 0)),
                    observation: String(item?.observation || '').trim().slice(0, 240),
                    adjustments,
                };
            }).filter(item => item.observation || Object.keys(item.adjustments).length);
            return res.json({ mode: 'color_grade', summary: String(raw.summary || '').trim().slice(0, 240), grades });
        }
        const allowedNodeIds = new Set(safeScene.layers.map(layer => layer.id).filter(Boolean));
        const layerTypes = new Map(safeScene.layers.map(layer => [layer.id, layer.type]));
        const findings = (Array.isArray(raw.findings) ? raw.findings : []).slice(0, 5).map(item => {
            const editRaw = item?.edit && typeof item.edit === 'object' && allowedNodeIds.has(String(item.edit.nodeId || '')) ? item.edit : null;
            const transform = {};
            for (const key of ['x', 'y']) {
                const value = Number(editRaw?.transform?.[key]);
                if (Number.isFinite(value)) transform[key] = Math.max(0, Math.min(100, value));
            }
            const fontSize = ['text', 'caption'].includes(layerTypes.get(String(editRaw?.nodeId || '')))
                ? Number(editRaw?.style?.fontSize)
                : NaN;
            const duration = layerTypes.has(String(editRaw?.nodeId || '')) && layerTypes.get(String(editRaw?.nodeId || '')) !== 'group'
                ? Number(editRaw?.duration)
                : NaN;
            const edit = editRaw && (Object.keys(transform).length || Number.isFinite(fontSize) || Number.isFinite(duration)) ? {
                nodeId: String(editRaw.nodeId),
                ...(Object.keys(transform).length ? { transform } : {}),
                ...(Number.isFinite(fontSize) ? { style: { fontSize: Math.max(8, Math.min(400, fontSize)) } } : {}),
                ...(Number.isFinite(duration) ? { duration: Math.max(0.2, Math.min(12, duration)) } : {}),
            } : null;
            return ({
            severity: ['high', 'medium', 'low'].includes(item?.severity) ? item.severity : 'low',
            beat: Math.max(1, Math.min(12, Number(item?.beat) || 1)),
            ...(reviewMode === 'timeline_edit' && safeScene.cutBoundaries.some(boundary => boundary.id === String(item?.boundaryId || ''))
                ? { boundaryId: String(item.boundaryId) } : {}),
            issue: String(item?.issue || '').trim().slice(0, 240),
            fix: String(item?.fix || '').trim().slice(0, 300),
            ...(edit ? { edit } : {}),
        });
        }).filter(item => item.issue && item.fix);
        return res.json({ score: Math.max(0, Math.min(100, Number(raw.score) || 0)), summary: String(raw.summary || '').slice(0, 240), findings });
    } catch (err) {
        console.warn('[motionRoutes /scene-review] vision review failed:', err.message);
        const upstreamStatus = Number(err.status || err.statusCode || err.response?.status);
        const temporarilyUnavailable = [408, 429, 500, 502, 503, 504, 529].includes(upstreamStatus);
        if (temporarilyUnavailable) res.setHeader('Retry-After', '3');
        return res.status(temporarilyUnavailable ? 503 : 502).json({
            error: temporarilyUnavailable
                ? 'The visual review service is temporarily busy. The edit is still available; try the review again shortly.'
                : 'The visual review could not be completed. Please try again.',
            retryable: temporarilyUnavailable,
        });
    }
});

/**
 * POST /api/motion/techniques
 *
 * Rank the Motion Design Knowledge Base for a request. Read-only, no model
 * call, no database — this is the KB's own entry point, used by the tests and
 * available to the Motion panel for "what would suit this beat" without
 * spending a scene-plan generation to find out.
 *
 * Body: { query, tone?, platform?, beatKind?, eventType?, intents?, emotions?, energy?, limit? }
 *
 * TODO: apply apiLimiter — pure CPU and bounded (the library is 34 rows and
 * scoring is linear over it), so it is far cheaper than the aiLimiter-mounted
 * routes above, but it should still not be unbounded.
 */
router.post('/techniques', authenticateUser, async (req, res) => {
    const { query, tone, platform, beatKind, eventType, intents, emotions, energy, limit } = req.body || {};
    const cleanQuery = String(query || '').trim().slice(0, 600);
    if (!cleanQuery) return res.status(400).json({ error: 'query is required' });

    try {
        const ranked = findTechniques(cleanQuery, {
            tone: tone ? String(tone).slice(0, 40) : '',
            platform: platform ? String(platform).slice(0, 40) : '',
            beatKind: beatKind ? String(beatKind).slice(0, 20) : '',
            eventType: eventType ? String(eventType).slice(0, 40) : '',
            intents: Array.isArray(intents) ? intents.slice(0, 12).map(i => String(i).slice(0, 40)) : [],
            emotions: Array.isArray(emotions) ? emotions.slice(0, 12).map(e => String(e).slice(0, 40)) : [],
            energy: Number.isFinite(Number(energy)) ? Number(energy) : undefined,
            limit: Number.isFinite(Number(limit)) ? Number(limit) : 6,
        });
        return res.json({
            techniques: ranked.map(({ technique, score, reasons }) => ({
                name: technique.name,
                displayName: technique.displayName,
                description: technique.description,
                note: technique.note,
                motion: technique.motion,
                mood: technique.mood,
                tones: technique.tones,
                searchKeywords: technique.searchKeywords,
                bestUseCases: technique.bestUseCases,
                category: technique.category,
                component: technique.component || null,
                preset: technique.preset || null,
                stagger: technique.stagger,
                beatKinds: technique.beatKinds,
                energyLevel: technique.energyLevel,
                score,
                reasons,
            })),
        });
    } catch (err) {
        console.error('[motionRoutes /techniques] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;
module.exports.buildShortPlanPrompt = buildShortPlanPrompt;
module.exports.cleanShortPlan = cleanShortPlan;
module.exports.buildScenePlanPrompt = buildScenePlanPrompt;
module.exports.cleanScenePlan = cleanScenePlan;
module.exports.cleanBeat = cleanBeat;
module.exports.cleanSceneBackground = cleanSceneBackground;
module.exports.buildMotionPrompt = buildMotionPrompt;
module.exports.cleanLayers = cleanLayers;
module.exports.loadComposer = loadComposer;
module.exports.getKnowledgeForBrief = getKnowledgeForBrief;
module.exports.classifyPromptSkills = classifyPromptSkills;
module.exports.searchMotionKnowledge = searchMotionKnowledge;
module.exports.VIBED_MOTION_KNOWLEDGE_VERSION = VIBED_MOTION_KNOWLEDGE_VERSION;
