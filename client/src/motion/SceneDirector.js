/**
 * client/src/motion/SceneDirector.js
 *
 * R95 — PHASE 4: a brief becomes a designed scene.
 *
 * "Make this product reveal feel like a premium technology launch. Introduce
 * the product, highlight three benefits, and finish with a strong call to
 * action."
 *
 * Phases 1-3 gave us a scene, a validator, a layout system and coordinated
 * motion. What was still missing is the decision: WHAT should be on screen,
 * in what order, in what voice, and where it can go without covering the
 * person speaking. That is this module.
 *
 *   1. READ THE BRIEF — tone, the narrative beats asked for, how many of
 *      each, the pacing (`planFromBrief`). Deterministic; an AI plan can be
 *      passed in and wins where it has something to say.
 *   2. CHOOSE THE ART DIRECTION — a look per beat from `SceneComposer.LOOKS`,
 *      a palette, a typographic hierarchy.
 *   3. COMPOSE — each beat becomes a group in ONE scene, timed in sequence,
 *      placed where the subject of the shot is not (`placementAvoiding`).
 *
 * What it deliberately does NOT do: invent claims. A brief that asks for
 * "three benefits" without saying what they are gets three EDITABLE
 * placeholders, and the caller is told so. Writing marketing copy the user
 * never approved into their video would be worse than an empty slot.
 */

import { composeComponentScene, LOOKS } from './SceneComposer.js';
// R103 round E — a palette sampled from the footage is a SUGGESTION, not an
// instruction. paletteFromPixels takes the most saturated hue bin of one
// frame as the accent, so it can be any hue at any lightness; passing it
// straight through meant the shot decided legibility by luck.
import { harmonisePalette } from './ColorTheory.js';
import { normalizeBrand } from './BrandKit.js';
import { contentRectFor, resolveFrame } from './SceneLayout.js';
import { createScene, createGroup, createNode, normalizeScene, sceneContentDuration, NODE_TYPES } from './SceneSchema.js';
import { auditMotionCraft } from './MotionCraftQA.js';
import { TEMPLATE_DEFAULTS, TEMPLATE_KINDS, templateSize } from './TemplateGraphics.js';
import { composeMotion, VERBS } from './MotionComposer.js';
import { ANIMATION_TYPES, createAnimation, createKeyframe, LAYER_KINDS } from './MotionSchema.js';

/** The kinds of beat a graphic sequence is built from. */
export const BEAT_KINDS = ['intro', 'point', 'stat', 'quote', 'cta', 'outro'];
export const BACKGROUND_MOTIONS = ['gradient-wash', 'particles', 'light-sweep'];

// Scene-plan graphics are typed references into the shared template renderer,
// never model-authored layer trees. Keep the beat map in sync with the
// server-side scene-plan allowlist; TEMPLATE_KINDS/TEMPLATE_DEFAULTS provide
// the second gate against templates that do not exist in this build.
const BEAT_GRAPHICS = Object.freeze({
    intro: ['editorial-title', 'framed-headline', 'kinetic-word-cards'],
    point: ['step-card', 'checklist', 'question-card', 'comparison-card', 'process-flow', 'concept-map', 'icon-label', 'phrase-chips'],
    stat: ['stat-grid', 'bar-chart', 'line-graph', 'h-bar-chart', 'donut-chart', 'funnel', 'data-counter', 'circular-meter'],
    quote: ['quote-card', 'comment-bubble', 'dm-bubble', 'reply-thread'],
    cta: ['cta-banner', 'end-card', 'logo-reveal'],
    outro: ['end-card', 'episode-badge', 'logo-reveal'],
});

const GRAPHIC_REQUIRED_FIELDS = Object.freeze({
    'editorial-title': ['headline'], 'framed-headline': ['headline'], 'kinetic-word-cards': ['words'],
    'step-card': ['steps'], checklist: ['items'], 'question-card': ['question'],
    'comparison-card': ['beforeLabel', 'beforeVal', 'afterLabel', 'afterVal'], 'process-flow': ['steps'],
    'concept-map': ['center', 'nodes'], 'icon-label': ['text'], 'phrase-chips': ['phrases'],
    'stat-grid': ['values', 'labels'], 'bar-chart': ['values', 'labels'], 'line-graph': ['values'],
    'h-bar-chart': ['values', 'labels'], 'donut-chart': ['values', 'labels'], funnel: ['stages', 'values'],
    'data-counter': ['value', 'label'], 'circular-meter': ['value', 'label'],
    'quote-card': ['quote'], 'comment-bubble': ['text'], 'dm-bubble': ['text'], 'reply-thread': ['messages'],
    'cta-banner': ['text'], 'end-card': ['title', 'cta'], 'logo-reveal': ['name'], 'episode-badge': ['series', 'number'],
});
const GRAPHIC_ENUMS = Object.freeze({
    style: ['dark', 'light', 'card', 'minimal'], theme: ['dark', 'light'],
    tone: ['tip', 'warning', 'success', 'info'], shape: ['circle', 'square', 'rounded'],
    divider: ['vertical', 'horizontal'], direction: ['horizontal', 'vertical', 'left', 'right'],
    mark: ['underline', 'box', 'circle', 'none'],
});

// Template settings that change the look and never put words on screen.
const GRAPHIC_VISUAL_KEY = /color|accent|background|^(?:style|theme|tone|shape|divider|direction|mark|icon|side)$/i;

function cleanPlannedGraphic(raw, beatKind) {
    if (!raw || typeof raw !== 'object' || typeof raw.kind !== 'string') return null;
    const kind = raw.kind.trim();
    const defaults = TEMPLATE_DEFAULTS[kind];
    if (!BEAT_GRAPHICS[beatKind]?.includes(kind) || !TEMPLATE_KINDS.includes(kind) || !defaults) return null;
    const source = raw.params && typeof raw.params === 'object' ? raw.params : {};
    const params = {};
    for (const [key, fallback] of Object.entries(defaults)) {
        // Template defaults are demo content (sample authors, handles, copy).
        // Text starts empty so only what the plan supplies can reach the screen.
        if (typeof fallback === 'string' && !GRAPHIC_VISUAL_KEY.test(key)) params[key] = '';
        const value = source[key];
        if (value == null || ['imageUrl', 'scene', 'samples', 'voiceSamples', 'sfxMarks'].includes(key)) continue;
        if (typeof fallback === 'string' && typeof value === 'string') {
            const text = Array.from(value, char => {
                const code = char.charCodeAt(0);
                return code <= 0x1f || code === 0x7f ? ' ' : char;
            }).join('').replace(/\s+/g, ' ').trim().slice(0, 180);
            if (!text) continue;
            if (GRAPHIC_ENUMS[key]) {
                if (GRAPHIC_ENUMS[key].includes(text.toLowerCase())) params[key] = text.toLowerCase();
            } else if (/(?:^|[A-Z])(?:color|accent|background|borderColor)$/i.test(key)) {
                if (/^#[\da-f]{6}$/i.test(text)) params[key] = text;
            } else {
                params[key] = text;
            }
        } else if (typeof fallback === 'number' && Number.isFinite(Number(value))) {
            params[key] = Math.max(0, Math.min(1_000_000, Number(value)));
        } else if (typeof fallback === 'boolean' && typeof value === 'boolean') {
            params[key] = value;
        }
    }
    if ((GRAPHIC_REQUIRED_FIELDS[kind] || []).some(key => params[key] === undefined || params[key] === '')) return null;
    return { kind, params };
}

function graphicMotion(beat, duration) {
    const motion = beat.motion && typeof beat.motion === 'object' ? beat.motion : {};
    const energy = Math.max(0.25, Math.min(0.68, num(motion.energy, 0.46)));
    const introDuration = Math.min(0.58, Math.max(0.18, duration * 0.24));
    const enter = VERBS[motion.enter] ? motion.enter : 'fade-in';
    const emphasis = VERBS[motion.emphasis] ? motion.emphasis : null;
    const hold = VERBS[motion.hold] ? motion.hold : null;
    const exit = VERBS[motion.exit] ? motion.exit : null;
    const beats = [{ verb: enter, at: 0, duration: introDuration, energy }];
    if (hold) {
        const holdEnd = exit ? duration - Math.min(0.36, Math.max(0.15, duration * 0.16)) : duration;
        beats.push({ verb: hold, at: Math.min(introDuration, duration * 0.2), duration: Math.max(0.25, holdEnd - introDuration), energy: Math.min(0.36, energy * 0.62) });
    }
    if (emphasis) {
        beats.push({ verb: emphasis, at: Math.min(duration * 0.42, Math.max(introDuration, 0.45)), duration: Math.min(0.48, duration * 0.22), energy: energy * 0.72 });
    } else if (!hold && duration >= 1.8) {
        beats.push({ verb: 'breathe', at: Math.min(duration * 0.28, 0.8), duration: Math.max(0.35, duration * 0.48), energy: 0.22 });
    }
    if (exit) {
        const exitDuration = Math.min(0.36, Math.max(0.15, duration * 0.16));
        beats.push({ verb: exit, at: Math.max(0, duration - exitDuration), duration: exitDuration, energy: energy * 0.58 });
    }
    return composeMotion({ beats }, { duration, kind: LAYER_KINDS.SHAPE }).animations;
}

const REFERENCE_MOTION_VERBS = Object.freeze({
    fade: 'fade-in', 'slide-up': 'rise-in', 'slide-down': 'drop-in',
    pop: 'pop-in', 'scale-reveal': 'zoom-in', 'blur-reveal': 'blur-in',
    'glow-reveal': 'fade-in', typewriter: 'typewriter',
});
const REFERENCE_EXIT_VERBS = Object.freeze({
    fade: 'fade-out', 'slide-up': 'fly-out', 'slide-down': 'sink-out',
    pop: 'shrink-out', 'scale-reveal': 'shrink-out', 'blur-reveal': 'blur-out',
    'glow-reveal': 'fade-out', typewriter: 'fade-out',
});

function referenceCueFor(beat, progress, referenceStyle) {
    const roles = beat.kind === 'intro' ? ['hook', 'title', 'graphic']
        : ['cta', 'outro'].includes(beat.kind) ? ['title', 'graphic', 'transition']
            : ['stat', 'quote'].includes(beat.kind) ? ['graphic', 'title', 'caption']
                : ['graphic', 'title', 'caption'];
    const motionCue = (Array.isArray(referenceStyle?.motionCues) ? referenceStyle.motionCues : [])
        .filter(cue => roles.includes(cue.role) && Number(cue.confidence) >= 0.55
            && progress >= Number(cue.startProgress || 0) - 0.08
            && progress <= Number(cue.endProgress ?? 1) + 0.08)
        .sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role)
            || Math.abs((Number(a.startProgress) + Number(a.endProgress)) / 2 - progress)
                - Math.abs((Number(b.startProgress) + Number(b.endProgress)) / 2 - progress))[0];
    if (motionCue) return motionCue;

    // The analyzer also returns frame-level directions when it cannot infer
    // a continuous motion interval. Convert their observed timestamps into
    // narrow progress windows so a detected early title does not style every
    // beat in the new edit.
    const durationSec = Number(referenceStyle?.durationSec);
    if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
    return (Array.isArray(referenceStyle?.sceneDirections) ? referenceStyle.sceneDirections : [])
        .filter(direction => roles.includes(direction.role) && Number(direction.confidence) >= 0.45
            && Number.isFinite(Number(direction.time)))
        .map(direction => ({
            ...direction,
            startProgress: Math.max(0, Number(direction.time) / durationSec - 0.06),
            endProgress: Math.min(1, Number(direction.time) / durationSec + 0.06),
            to: {
                ...(Number.isFinite(Number(direction.x)) ? { x: Number(direction.x) } : {}),
                ...(Number.isFinite(Number(direction.y)) ? { y: Number(direction.y) } : {}),
            },
        }))
        .filter(cue => progress >= cue.startProgress && progress <= cue.endProgress)
        .sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role)
            || Math.abs((a.startProgress + a.endProgress) / 2 - progress)
                - Math.abs((b.startProgress + b.endProgress) / 2 - progress))[0] || null;
}

function referenceMotionFor(beat, cue, referenceStyle) {
    const textStyle = beat?.kind === 'intro' ? referenceStyle?.titleStyle : referenceStyle?.captionStyle;
    const animationIn = cue?.animationIn || textStyle?.animationIn;
    const enter = REFERENCE_MOTION_VERBS[animationIn];
    const exit = REFERENCE_EXIT_VERBS[cue?.animationOut || textStyle?.animationOut];
    const authored = beat?.motion && typeof beat.motion === 'object' ? beat.motion : {};
    if (!enter && !exit && !Object.keys(authored).length) return null;
    const energy = ({ low: 0.28, medium: 0.42, high: 0.56 })[referenceStyle?.motionEnergy] || num(authored.energy, 0.42);
    // The scene plan provides narrative emphasis/hold choices; the reference
    // supplies the observed entrance/exit language. Combine them so either
    // source can contribute without the AI plan accidentally masking the
    // reference's motion evidence.
    return {
        ...authored,
        ...(enter ? { enter } : {}),
        ...(exit ? { exit } : {}),
        energy: Math.max(0.18, Math.min(0.68, energy)),
    };
}

function referencePositionAnimation(cue, duration) {
    if (!cue || Number(cue.confidence) < 0.55 || !(duration > 0)) return null;
    const from = cue.from && typeof cue.from === 'object' ? cue.from : null;
    const to = cue.to && typeof cue.to === 'object' ? cue.to : null;
    if (!from || !to) return null;
    const clampDelta = (a, b) => {
        const start = Number(a);
        const end = Number(b);
        return Number.isFinite(start) && Number.isFinite(end)
            ? Math.max(-60, Math.min(60, start - end)) : null;
    };
    const dx = clampDelta(from.x, to.x);
    const dy = clampDelta(from.y, to.y);
    if ((dx == null || Math.abs(dx) < 2) && (dy == null || Math.abs(dy) < 2)) return null;
    const offset = {};
    if (dx != null && Math.abs(dx) >= 2) offset.x = dx;
    if (dy != null && Math.abs(dy) >= 2) offset.y = dy;
    const fromScale = Number(from.scale);
    const toScale = Number(to.scale);
    if (Number.isFinite(fromScale) && Number.isFinite(toScale) && toScale > 0) {
        const ratio = Math.max(0.75, Math.min(1.25, fromScale / toScale));
        if (Math.abs(ratio - 1) >= 0.03) offset.scale = ratio;
    }
    if (Object.keys(offset).length === 0) return null;
    const moveDuration = Math.max(0.18, Math.min(duration * 0.72, duration - 0.04));
    if (!(moveDuration > 0)) return null;
    const settle = Math.min(moveDuration, Math.max(0.12, moveDuration * 0.18));
    return createAnimation({
        type: ANIMATION_TYPES.TRANSLATE,
        startTime: 0,
        duration: moveDuration,
        easing: 'easeInOutCubic',
        presetId: 'reference-position-travel',
        keyframes: [
            createKeyframe(0, offset),
            createKeyframe(settle, offset),
            createKeyframe(moveDuration, { x: 0, y: 0, scale: 1 }),
        ],
    });
}

function referenceAnchor(cue, fallback) {
    const y = Number(cue?.to?.y);
    return Number.isFinite(y) ? (y < 38 ? 'top' : y > 62 ? 'bottom' : 'centre') : fallback;
}

function cleanBackground(raw, palette) {
    if (!raw || typeof raw !== 'object' || !BACKGROUND_MOTIONS.includes(raw.kind)) return null;
    const color = value => /^#[\da-f]{6}$/i.test(String(value || '')) ? String(value) : null;
    const params = {
        w: 1080,
        h: 1920,
        color: color(raw.color) || palette.accent,
        color2: color(raw.color2) || palette.sub,
    };
    if (raw.kind === 'gradient-wash') params.opacity = Math.max(0.08, Math.min(0.28, num(raw.opacity, 0.18)));
    if (raw.kind === 'particles') {
        params.accent = params.color;
        params.count = Math.max(6, Math.min(24, Math.round(num(raw.count, 14))));
        params.size = Math.max(2, Math.min(6, num(raw.size, 3)));
    }
    if (raw.kind === 'light-sweep') params.color = color(raw.color) || palette.accent;
    return { kind: raw.kind, params };
}

function backgroundRequestFromBrief(brief) {
    const text = String(brief || '').toLowerCase();
    if (/particles?|floating dots|confetti/.test(text)) return { kind: 'particles' };
    if (/light sweep|sweep of light/.test(text)) return { kind: 'light-sweep' };
    if (/animated background|moving background|background motion|gradient wash|animated gradient|colour wash|color wash/.test(text)) {
        return { kind: 'gradient-wash' };
    }
    return null;
}

/** Which composed component plays each beat, and in which look. */
const BEAT_COMPONENT = {
    intro: { component: 'TitleSequence', share: 1.5 },
    point: { component: 'KineticTitle', share: 1 },
    stat:  { component: 'StatCallout', share: 1 },
    quote: { component: 'TitleSequence', share: 1.3 },
    cta:   { component: 'KineticTitle', share: 1.1 },
    outro: { component: 'TitleSequence', share: 1 },
};

// The director may choose a different treatment per beat, but only among
// components that understand that beat's data shape. This keeps a visual
// suggestion executable without letting a model route a stat into a title
// renderer that would silently drop its value.
const BEAT_VISUAL_COMPONENTS = Object.freeze({
    intro: ['TitleSequence', 'KineticTitle'],
    point: ['KineticTitle', 'TitleSequence', 'LowerThird', 'Callout'],
    stat: ['StatCallout'],
    quote: ['QuoteCard', 'TitleSequence'],
    cta: ['CTAWidget', 'KineticTitle'],
    outro: ['TitleSequence', 'KineticTitle'],
});

function visualForBeat(beat) {
    const visual = beat?.visual;
    const allowed = BEAT_VISUAL_COMPONENTS[beat?.kind] || [];
    if (!visual || !allowed.includes(visual.component) || !LOOKS[visual.component]?.[visual.preset]) return null;
    return { component: visual.component, preset: visual.preset };
}

/**
 * Tone → art direction. The preset per beat kind is what gives a sequence one
 * voice: a premium launch opens cinematic and closes with a confident push,
 * where a viral hook slams in all the way through.
 */
export const TONES = {
    premium: {
        label: 'premium',
        match: /premium|luxur|high[- ]end|elegant|refined|sophisticat|apple|flagship/,
        presets: { intro: 'cinematic', point: 'creator', stat: 'metric-callout', quote: 'minimal', cta: 'creator', outro: 'minimal' },
        palette: { text: '#ffffff', sub: '#E2E8F0', accent: '#C8A96A' },
        pacing: 'measured',
    },
    technology: {
        label: 'technology',
        match: /technolog|tech\b|launch|product reveal|engineer|futur|ai\b|software|platform/,
        // R101 — point and stat beats commonly repeat (three benefits, two
        // figures); a tone may name an ARRAY of acceptable presets for a
        // beat kind instead of one, and composeSceneFromBrief cycles through
        // it so a sequence does not paste the same look three times over.
        presets: { intro: 'cinematic', point: ['creator', 'futurist'], stat: ['metric-callout', 'bold-ticker'], quote: 'minimal', cta: 'punchy', outro: 'minimal' },
        palette: { text: '#ffffff', sub: '#E2E8F0', accent: '#00E5FF' },
        pacing: 'measured',
    },
    viral: {
        label: 'punchy',
        match: /viral|hook|tiktok|reel|short|punchy|hype|energetic|fast|aggressive/,
        presets: { intro: 'modern-bold', point: ['punchy', 'futurist'], stat: ['metric-callout', 'bold-ticker'], quote: 'modern-bold', cta: 'punchy', outro: 'modern-bold' },
        palette: { text: '#ffffff', sub: '#ffffff', accent: '#FFE500' },
        pacing: 'rapid',
    },
    editorial: {
        label: 'editorial',
        match: /explain|editorial|documentar|investigat|essay|analysis|report|teach|tutorial/,
        presets: { intro: 'editorial-serif', point: 'refined', stat: 'growth', quote: 'editorial-serif', cta: 'refined', outro: 'editorial-serif' },
        palette: { text: '#ffffff', sub: '#A0AEC0', accent: '#38BDF8' },
        pacing: 'deliberate',
    },
    warm: {
        label: 'warm',
        match: /warm|friendly|human|personal|story|vlog|cosy|calm|gentle/,
        presets: { intro: 'cinematic', point: 'creator', stat: 'growth', quote: 'minimal', cta: 'creator', outro: 'minimal' },
        palette: { text: '#ffffff', sub: '#E8DCC8', accent: '#E8C27A' },
        pacing: 'calm',
    },
};

const TONE_KEYS = Object.keys(TONES);

/** How long a beat is allowed to sit on screen, by pacing. */
const PACING_SECONDS = { rapid: [1.4, 2.4], measured: [2.2, 3.6], deliberate: [2.6, 4.2], calm: [2.6, 4.5] };

const WORD_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const round = (v, p = 3) => Math.round(num(v, 0) * 10 ** p) / 10 ** p;

/** The tone the brief asks for, by first match, else technology. */
export function toneFromBrief(brief) {
    const s = String(brief || '').toLowerCase();
    let best = null;
    for (const key of TONE_KEYS) {
        const at = s.search(TONES[key].match);
        if (at >= 0 && (best === null || at < best.at)) best = { key, at };
    }
    return TONES[best?.key || 'technology'];
}

/** "three benefits" / "3 reasons" → 3. Capped, because a title per second is noise. */
function countNear(text, pattern, fallback) {
    const s = String(text || '').toLowerCase();
    const re = new RegExp(`\\b(\\d{1,2}|${Object.keys(WORD_NUMBERS).join('|')})\\s+(?:\\w+\\s+){0,2}?(?:${pattern})`, 'i');
    const m = s.match(re);
    if (!m) return fallback;
    const n = Number(m[1]) || WORD_NUMBERS[m[1]] || fallback;
    return Math.max(1, Math.min(6, n));
}

/**
 * Read a brief into an ordered list of beats.
 *
 * Each beat is `{ kind, text, kicker, value, label }`. `text` is null when the
 * brief asked for a beat without saying what it should say — the caller is
 * expected to surface those as editable placeholders rather than let this
 * module invent the words.
 *
 * @param {string} brief
 * @param {{plan?:object, title?:string, items?:string[], duration?:number, tone?:string}} [opts]
 * @returns {{tone:object, beats:Array, pacing:string, placeholders:number, rationale:string[]}}
 */
export function planFromBrief(brief, opts = {}) {
    const text = String(brief || '');
    const s = text.toLowerCase();
    const plan = opts.plan && typeof opts.plan === 'object' ? opts.plan : null;
    // Tone resolution, most specific wins: an explicit opts.tone (the editor
    // picked one), then the AI's own read of the brief (plan.tone, cleaned
    // server-side against this same TONES table), then the regex fallback.
    const explicitTone = TONE_KEYS.some(key => TONES[key].match.test(text));
    const referenceToneKey = ({ cinematic: 'premium', technology: 'technology', editorial: 'editorial', warm: 'warm', viral: 'viral' })[opts.referenceStyle?.visualTone];
    const tone = (opts.tone && TONES[opts.tone]) ? TONES[opts.tone]
        : (plan?.tone && TONES[plan.tone]) ? TONES[plan.tone]
        : (!explicitTone && referenceToneKey && TONES[referenceToneKey]) ? TONES[referenceToneKey]
        : toneFromBrief(text);
    const rationale = [];
    const beats = [];

    // An AI plan, when there is one, supplies the words. It never decides the
    // structure on its own: the brief does, so the result still matches what
    // was asked for.
    const planBeats = Array.isArray(plan?.beats) ? plan.beats : [];
    const planTitle = typeof plan?.title === 'string' && plan.title.trim() ? plan.title.trim() : null;
    const planPoints = Array.isArray(plan?.points) ? plan.points.filter(p => typeof p === 'string' && p.trim()) : [];
    const planCta = typeof plan?.cta === 'string' && plan.cta.trim() ? plan.cta.trim() : null;
    const items = Array.isArray(opts.items) ? opts.items.filter(i => typeof i === 'string' && i.trim()) : [];

    const wantsTactile = /\b(?:12\s*fps|tactile|stop[- ]motion|paper[- ]?craft|on twos|flipbook|stutter)\b/i.test(s);
    const wants60fps = /\b(?:60\s*fps|smooth[- ]60|buttery)\b/i.test(s);
    const inferredCadence = wantsTactile ? '12fps-tactile' : (wants60fps ? 'smooth-60fps' : null);

    const wantsDollyIn = /\b(?:zoom in|dolly in|push in)\b/i.test(s);
    const wantsWhipPan = /\b(?:whip[- ]pan|whip cut|whip)\b/i.test(s);
    const wantsDrift = /\b(?:handheld|drift|floating camera)\b/i.test(s);
    const inferredCamera = wantsDollyIn ? { kind: 'dolly-in', intensity: 0.5 }
        : (wantsWhipPan ? { kind: 'whip-pan', intensity: 0.8 }
        : (wantsDrift ? { kind: 'handheld-drift', intensity: 0.3 } : null));

    const wantsLeaderLine = /\b(?:leader line|pointer line|callout line|technical callout|annotat(?:ed|ion))\b/i.test(s);
    const wantsPhone = /\b(?:iphone|phone mockup|mobile screen|mobile app|smartphone)\b/i.test(s);
    const wantsBrowser = /\b(?:browser(?: window)?|website mockup|safari frame|chrome frame)\b/i.test(s);
    const wantsTerminal = /\b(?:terminal|console|code window|cli)\b/i.test(s);
    const wantsBadge = /\b(?:badge|seal|rotating stamp|sticker|ribbon|certified|official seal)\b/i.test(s);
    const wantsGrain = /\b(?:film grain|vintage|retro|noise|texture|analog|halide)\b/i.test(s);
    const wantsLightLeak = /\b(?:light[- ]leak|film burn|halation)\b/i.test(s);
    const wantsPaper = /\b(?:paper texture|craft paper|tactile paper)\b/i.test(s);
    const wantsRoute = /\b(?:car driving|driving from|flight path|route line|travel from|point a to (?:point )?b|map route)\b/i.test(s);
    const wantsCurvedText = /\b(?:curved text|text on path|wave text)\b/i.test(s);
    const wantsTypewriter = /\b(?:typewriter|per[- ]character|stagger letters|letter by letter)\b/i.test(s);

    if (planBeats.length) {
        // The plan already describes the sequence beat by beat.
        for (const b of planBeats.slice(0, 8)) {
            const kind = BEAT_KINDS.includes(b?.kind) ? b.kind : 'point';
            beats.push({
                kind,
                text: typeof b?.text === 'string' && b.text.trim() ? b.text.trim() : null,
                kicker: typeof b?.kicker === 'string' ? b.kicker.trim() || null : null,
                value: typeof b?.value === 'string' ? b.value.trim() || null : null,
                label: typeof b?.label === 'string' ? b.label.trim() || null : null,
                // Scene-plan directions are descriptive to the editor, while
                // `visual` is a checked component/preset choice consumed by
                // the composer below.
                direction: typeof b?.direction === 'string' ? b.direction.trim().slice(0, 180) || null : null,
                evidence: typeof b?.evidence === 'string' ? b.evidence.trim().slice(0, 180) || null : null,
                timelineStart: Number.isFinite(Number(b?.timelineStart)) ? Number(b.timelineStart) : null,
                timelineEnd: Number.isFinite(Number(b?.timelineEnd)) ? Number(b.timelineEnd) : null,
                visual: visualForBeat({ kind, visual: b?.visual }),
                // R101 — an AI-suggested motion for this one beat (verbs from
                // MotionComposer's vocabulary), validated field-by-field
                // against the look's own motion in SceneComposer.resolveLook,
                // never used raw.
                motion: (b?.motion && typeof b.motion === 'object') ? b.motion : null,
                graphic: cleanPlannedGraphic(b?.graphic, kind),
                spatial: (b?.spatial && typeof b.spatial === 'object') ? b.spatial : ((b?.scene3d && typeof b.scene3d === 'object') ? b.scene3d : null),
                placement: typeof b?.placement === 'string' ? b.placement : null,
                expressions: (b?.expressions && typeof b.expressions === 'object') ? b.expressions : null,
                particles: (b?.particles && typeof b.particles === 'object') ? b.particles : null,
                vector: (b?.vector && typeof b.vector === 'object') ? b.vector : null,
                motionPath: (b?.motionPath && typeof b.motionPath === 'object') ? b.motionPath : ((b?.path && typeof b.path === 'object') ? b.path : null),
                runs: Array.isArray(b?.runs) ? b.runs : null,
                palette: (b?.palette && typeof b.palette === 'object') ? b.palette : null,
                cadence: typeof b?.cadence === 'string' ? b.cadence : null,
                camera: (b?.camera && typeof b.camera === 'object') ? b.camera : null,
                leaderLine: (b?.leaderLine && typeof b.leaderLine === 'object') ? b.leaderLine : null,
                mockup: (b?.mockup && typeof b.mockup === 'object') ? b.mockup : null,
                kineticBadge: (b?.kineticBadge && typeof b.kineticBadge === 'object') ? b.kineticBadge : null,
                atmosphere: (b?.atmosphere && typeof b.atmosphere === 'object') ? b.atmosphere : null,
                textPath: (b?.textPath && typeof b.textPath === 'object') ? b.textPath : null,
                charAnim: (b?.charAnim && typeof b.charAnim === 'object') ? b.charAnim : null,
                effects: Array.isArray(b?.effects) ? b.effects : null,
                nodes: Array.isArray(b?.nodes) ? b.nodes : (Array.isArray(b?.layers) ? b.layers : null),
                generatedArtwork: Array.isArray(b?.generatedArtwork) ? b.generatedArtwork : null,
                illustrationGroups: Array.isArray(b?.illustrationGroups) ? b.illustrationGroups : [],
                generated3D: b?.generated3D && typeof b.generated3D === 'object' ? b.generated3D : null,
            });
        }
        rationale.push(`The sequence follows the ${beats.length} beats in the plan.`);
    } else {
        const wants3D = /\b(?:3d|spatial|tilt|perspective|isometric)\b/i.test(s);
        const wantsBehindSpeaker = /\b(?:behind (?:the )?(?:speaker|person|subject|host)|sandwich)\b/i.test(s);
        const wantsParticles = /\b(?:particles?|sparks?|dust|glow|neon|embers?)\b/i.test(s);
        const wantsVector = /\b(?:chart|graph|meter|progress|arrow|bracket)\b/i.test(s);
        const wantsHold = /\b(?:breathe|float|sway|drift|alive|living)\b/i.test(s);

        const inferAttrs = (beatKind) => ({
            ...(wants3D ? { spatial: { rx: 12, ry: -14, depth: 30 } } : {}),
            ...(wantsBehindSpeaker ? { placement: 'behind_speaker' } : {}),
            ...(wantsParticles ? { particles: { kind: 'sparks', count: 80, speed: 1.2 } } : {}),
            ...(wantsVector ? { vector: { kind: beatKind === 'stat' ? 'circular-meter' : 'circle-callout' } } : {}),
            ...(wantsHold ? { motion: { enter: 'pop-in', hold: 'breathe', exit: 'fade-out', energy: 0.7 } } : {}),
            ...(inferredCadence ? { cadence: inferredCadence } : {}),
            ...(inferredCamera ? { camera: inferredCamera } : {}),
            ...(wantsLeaderLine ? { leaderLine: { target: [70, 40], label: [30, 25], pointer: 'dot' } } : {}),
            ...(wantsPhone ? { mockup: { kind: 'phone-frame' } } : (wantsBrowser ? { mockup: { kind: 'browser-window' } } : (wantsTerminal ? { mockup: { kind: 'code-terminal' } } : {}))),
            ...(wantsBadge ? { kineticBadge: { kind: 'circular-stamp', rpm: 12, text: 'VERIFIED' } } : {}),
            ...(wantsGrain || wantsLightLeak || wantsPaper ? { atmosphere: { ...(wantsGrain ? { grain: 0.3 } : {}), ...(wantsLightLeak ? { lightLeak: 0.25 } : {}), ...(wantsPaper ? { paper: 0.35 } : {}) } } : {}),
            ...(wantsRoute ? { motionPath: { points: [[15, 80], [45, 60], [85, 25]], autoOrient: true, bank: 0.4 } } : {}),
            ...(wantsCurvedText ? { textPath: { data: 'M 100 500 Q 500 200 900 500', autoOrient: true } } : {}),
            ...(wantsTypewriter ? { charAnim: { kind: 'typewriter', stagger: 0.05, energy: 0.8 } } : {}),
        });

        const pointWords = 'benefit|benefits|reason|reasons|point|points|feature|features|capability|capabilities|callout|callouts|bullet|bullets|step|steps|pillar|pillars|tip|tips|way|ways';
        const wantsPoints = new RegExp(`\\b(?:${pointWords})\\b`).test(s);
        const wantsStat = /\bstat|\bnumber|\bmetric|\bresult|%|\bgrowth|\broi\b/.test(s);
        const wantsQuote = /\bquote|\btestimonial|\bsaid\b/.test(s);
        const wantsCta = /call[- ]to[- ]action|\bcta\b|subscribe|sign ?up|follow|buy|order|book|download|get started|learn more/.test(s);

        const quoted = (text.match(/called\s+['"“]([^'"“”]+)['"”]/i) || text.match(/['"“]([^'"“”]+)['"”]/) || text.match(/\bcalled\s+([A-Z][a-zA-Z0-9_]+)\b/) || [])[1];
        const extractedTitle = planTitle || opts.title || (quoted ? quoted.trim() : null);
        const wantsTagline = /tagline|subtitle|tag\b/i.test(s);
        const extractedSub = opts.subtitle || opts.sub || (wantsTagline ? (quoted ? 'Creative Software Reimagined' : 'Your supportive tagline') : null);

        // An opening because the brief asks for one, or because nothing else
        // was asked for. `beats.length === 0` here would always be true (the
        // list is still empty at this point), so every brief got an intro
        // whether it wanted one or not.
        const wantsIntro = /introduc|open(?:ing|s)?\b|start with|set ?up|reveal|title/.test(s)
            || !(wantsPoints || wantsStat || wantsQuote || wantsCta);

        if (wantsIntro) {
            beats.push({
                kind: 'intro',
                text: extractedTitle,
                ...(extractedSub ? { sub: extractedSub } : {}),
                kicker: null,
                ...inferAttrs('intro'),
            });
            rationale.push('It opens with a title, because the brief asks for an introduction.');
        }
        if (wantsPoints) {
            const n = countNear(s, pointWords, 3);
            for (let i = 0; i < n; i++) {
                beats.push({
                    kind: 'point',
                    text: planPoints[i] || items[i] || null,
                    kicker: String(i + 1).padStart(2, '0'),
                    ...inferAttrs('point'),
                });
            }
            rationale.push(`${n} points, numbered, so the viewer can count along.`);
        }
        if (wantsStat) {
            beats.push({
                kind: 'stat',
                text: null,
                value: null,
                label: planPoints[0] || null,
                ...inferAttrs('stat'),
            });
            rationale.push('One figure gets a callout of its own.');
        }
        if (wantsQuote) beats.push({ kind: 'quote', text: planPoints[0] || null, ...inferAttrs('quote') });
        if (wantsCta) {
            const extractedCta = planCta || opts.cta || (text.match(/(?:call[- ]to[- ]action to|cta to)\s+([^.,\n]+)/i)?.[1]?.trim()?.toUpperCase()) || null;
            beats.push({ kind: 'cta', text: extractedCta, kicker: null, ...inferAttrs('cta') });
            rationale.push('It closes on the call to action.');
        }
        if (beats.length === 0) {
            beats.push({ kind: 'intro', text: extractedTitle, ...inferAttrs('intro') });
            rationale.push('Nothing specific was asked for, so it is a single title.');
        }
    }

    const durMatch = s.match(/\b(\d+(?:\.\d+)?)\s*(?:-second|seconds|second|s\b)\b/i);
    const askedDuration = durMatch ? Number(durMatch[1]) : 0;

    const planAtmosphere = plan?.atmosphere || (wantsGrain || wantsLightLeak || wantsPaper ? {
        ...(wantsGrain ? { grain: 0.3 } : {}),
        ...(wantsLightLeak ? { lightLeak: 0.25 } : {}),
        ...(wantsPaper ? { paper: 0.35 } : {}),
    } : null);
    const planCadence = plan?.cadence || inferredCadence;
    const planCamera = plan?.camera || inferredCamera;

    rationale.unshift(`The tone reads as ${tone.label}, so the look and the pacing follow that.`);
    return {
        tone,
        pacing: tone.pacing,
        beats,
        background: cleanBackground(plan?.background || opts.background || backgroundRequestFromBrief(text), tone.palette),
        cadence: planCadence,
        camera: planCamera,
        atmosphere: planAtmosphere,
        placeholders: beats.filter(b => !b.text && b.kind !== 'stat').length,
        rationale,
        ...(askedDuration > 0 ? { askedDuration } : {}),
    };
}

/**
 * Where a graphic can go without covering the subject of the shot.
 *
 * @param {{cx:number, cy:number, w:number, h:number}|null} subject fractions of the frame
 * @param {object} frameOrAspect
 * @returns {{anchor:'top'|'centre'|'bottom', x:number, rect:object, reason:string}}
 */
export function placementAvoiding(subject, frameOrAspect, safeZone = null) {
    const frame = resolveFrame(frameOrAspect);
    const rect = contentRectFor(frame, safeZone);
    if (!subject || !Number.isFinite(num(subject.cy, NaN))) {
        return { anchor: 'centre', x: 50, rect, reason: 'Nothing is tracked in the shot, so the graphic sits in the middle.' };
    }
    const top = num(subject.cy, 0.5) - num(subject.h, 0.4) / 2;
    const bottom = num(subject.cy, 0.5) + num(subject.h, 0.4) / 2;
    const roomAbove = Math.max(0, top - rect.y / frame.h);
    const roomBelow = Math.max(0, (rect.y + rect.h) / frame.h - bottom);
    // In vertical formats (9:16), headroom is narrower but 14% is plenty of space for overlay cards
    const minBand = (frame.h / frame.w > 1.2) ? 0.14 : 0.22;
    if (roomAbove >= minBand && roomAbove >= roomBelow) {
        return { anchor: 'top', x: 50, rect: { ...rect, h: Math.max(1, top * frame.h - rect.y) }, reason: 'The subject is low in the shot, so the graphic goes above them.' };
    }
    if (roomBelow >= minBand) {
        const y = bottom * frame.h;
        return { anchor: 'bottom', x: 50, rect: { ...rect, y, h: Math.max(1, rect.y + rect.h - y) }, reason: 'The subject is high in the shot, so the graphic goes below them.' };
    }
    // The subject fills the frame: offset sideways rather than over their face.
    const cx = num(subject.cx, 0.5);
    const x = cx > 0.5 ? 30 : 70;
    return { anchor: 'centre', x, rect, reason: 'The subject fills the frame, so the graphic sits to one side of them.' };
}

/** The subject's median box from a clip's tracked mask, or null. */
export function subjectFromClips(clips) {
    const samples = [];
    for (const clip of clips || []) {
        const track = clip?.layerMask?.bboxTrack;
        if (Array.isArray(track)) {
            for (const s of track) if (s && Number.isFinite(Number(s.cx))) samples.push(s);
        }
    }
    if (samples.length === 0) return null;
    const median = (list) => {
        const sorted = [...list].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
    };
    return {
        cx: median(samples.map(s => num(s.cx, 0.5))),
        cy: median(samples.map(s => num(s.cy, 0.5))),
        w: median(samples.map(s => num(s.w, 0.4))),
        h: median(samples.map(s => num(s.h, 0.5))),
    };
}

/** Placeholder text for a beat the brief did not fill in. */
function placeholderFor(beat, index) {
    switch (beat.kind) {
        case 'intro': return 'YOUR HEADLINE';
        // Numbered by its own place among the points, not by its place in the
        // whole sequence: "Point 1" after the intro, not "Point 2".
        case 'point': return `Point ${Number(beat.kicker) || index}`;
        case 'cta': return 'YOUR CALL TO ACTION';
        case 'quote': return 'Your quote here';
        case 'outro': return 'THANK YOU';
        default: return `Beat ${index}`;
    }
}

/**
 * Compose a whole graphic sequence from a brief.
 *
 * Every beat becomes a GROUP inside one scene, timed one after another, so the
 * result is a single editable thing: drag a group to retime that beat, open a
 * node to change its words, and the clips on the timeline follow.
 *
 * @param {string} brief
 * @param {{aspectRatio?:string, frame?:object, safeZone?:object, duration?:number,
 *          plan?:object, title?:string, items?:string[], tone?:string,
 *          titleComponent?:string, titlePreset?:string,
 *          subject?:object, clips?:Array, palette?:object, start?:number}} [opts]
 * @returns {{scene:object, plan:object, placement:object, placeholders:string[]}|null}
 */
export function composeSceneFromBrief(brief, opts = {}) {
    // Nothing to read means nothing to design: refused here rather than
    // quietly producing a title nobody asked for.
    if (!String(brief || '').trim()) return null;
    const frame = resolveFrame(opts.frame || opts.aspectRatio || '16:9');
    const plan = planFromBrief(brief, opts);
    if (plan.beats.length === 0) return null;

    const subject = opts.subject || subjectFromClips(opts.clips);
    const placement = placementAvoiding(subject, frame, opts.safeZone || null);
    const referenceTitleStyle = opts.referenceStyle?.titleStyle || null;
    const referenceTitleComponent = opts.titleComponent || opts.referenceStyle?.titleComponent;
    const referenceTitlePreset = opts.titlePreset || opts.referenceStyle?.titlePreset;
    // Reference placement is a useful default only when footage analysis has
    // not found a subject to protect. A tracked face always wins.
    if (!subject && Number.isFinite(Number(referenceTitleStyle?.x))) placement.x = Math.max(12, Math.min(88, Number(referenceTitleStyle.x)));
    if (!subject && Number.isFinite(Number(referenceTitleStyle?.y))) {
        const refY = Number(referenceTitleStyle.y);
        placement.anchor = refY < 38 ? 'top' : refY > 62 ? 'bottom' : 'centre';
    }

    // Share the time out by beat weight, inside the pacing's comfortable range.
    const [minBeat, maxBeat] = PACING_SECONDS[plan.pacing] || PACING_SECONDS.measured;
    const weights = plan.beats.map(b => BEAT_COMPONENT[b.kind]?.share || 1);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const asked = num(opts.duration, 0) || num(plan.askedDuration, 0);
    const natural = plan.beats.reduce((sum, b, i) => sum + Math.min(maxBeat, Math.max(minBeat, weights[i] * ((minBeat + maxBeat) / 2))), 0);
    const total = asked > 0 ? asked : natural;

    const wantsBackdrop = Boolean(opts.backdrop || /\bbackdrop\b/i.test(brief));

    // The shot's colour wins on HUE — that is what makes a graphic feel like
    // it belongs to the footage it sits on — while the tone's palette wins
    // wherever the suggestion would be illegible, or so close to the text
    // colour that the accent stops reading as an accent.
    const referenceStyle = opts.referenceStyle || null;
    const brandKit = opts.brandKit && typeof opts.brandKit === 'object' ? normalizeBrand(opts.brandKit) : null;
    const suggested = {
        ...(opts.palette || {}),
        ...(referenceStyle?.textColor ? { text: referenceStyle.textColor } : {}),
        ...(referenceStyle?.titleStyle?.color ? { text: referenceStyle.titleStyle.color } : {}),
        ...(referenceStyle?.colorPalette?.[1] ? { sub: referenceStyle.colorPalette[1] } : {}),
        ...(referenceStyle?.accent ? { accent: referenceStyle.accent } : {}),
    };
    // A project brand is an explicit design-system choice and wins over the
    // sampled footage/reference palette. Contrast correction still runs below.
    if (brandKit) Object.assign(suggested, {
        text: brandKit.text,
        sub: brandKit.accent2,
        accent: brandKit.accent,
    });
    const palette = harmonisePalette(suggested, plan.tone.palette);

    const placeholders = [];
    const groups = [];
    let cursor = 0;
    const timelineAnchored = opts.timelineAnchored === true && asked > 0;
    const timelineOrigin = Math.max(0, num(opts.start, 0));
    // R101 — a beat kind that repeats within one sequence (several "point"
    // beats, say) cycles through whatever presets its tone names for that
    // kind, so three benefits do not paste the same look three times. A
    // tone that names a single preset string (unchanged) keeps using it
    // every time, exactly as before.
    const kindOccurrence = {};
    plan.beats.forEach((beat, i) => {
        const share = (weights[i] / totalWeight) * total;
        const remaining = Math.max(0.5, total - cursor);
        const evidenceStart = Number(beat.timelineStart) - timelineOrigin;
        const evidenceEnd = Number(beat.timelineEnd) - timelineOrigin;
        const hasEvidenceTiming = timelineAnchored && beat.timelineStart != null && beat.timelineEnd != null
            && Number.isFinite(evidenceStart) && Number.isFinite(evidenceEnd) && evidenceEnd >= evidenceStart;
        const distributedStart = timelineAnchored ? (total * i / plan.beats.length) : cursor;
        const beatStart = round(Math.min(Math.max(cursor, hasEvidenceTiming ? Math.max(0, evidenceStart - 0.35) : distributedStart), Math.max(0, total - 0.5)));
        const nextBeat = plan.beats[i + 1];
        const nextEvidenceStart = Number(nextBeat?.timelineStart) - timelineOrigin;
        const nextDistributedStart = total * (i + 1) / plan.beats.length;
        const nextStart = timelineAnchored
            ? Math.max(beatStart + 0.5, nextBeat?.timelineStart != null && Number.isFinite(nextEvidenceStart) ? Math.max(0, nextEvidenceStart - 0.35) : nextDistributedStart)
            : total;
        const evidenceSpan = hasEvidenceTiming ? Math.max(0, evidenceEnd - evidenceStart) : 0;
        const desiredDuration = timelineAnchored
            ? Math.min(6.5, Math.max(2.6, evidenceSpan + 1.25))
            : round(asked > 0 ? share : Math.min(maxBeat * 1.6, Math.max(minBeat * 0.8, share)));
        const duration = round(Math.max(0.5, Math.min(desiredDuration, remaining, total - beatStart, nextStart - beatStart - (timelineAnchored ? 0.2 : 0))));
        const defaultSpec = BEAT_COMPONENT[beat.kind] || BEAT_COMPONENT.point;
        const roleTextStyle = beat.kind === 'intro' ? opts.referenceStyle?.titleStyle : opts.referenceStyle?.captionStyle;
        const directedVisual = visualForBeat(beat);
        const referenceTitle = beat.kind === 'intro'
            && referenceTitleComponent && referenceTitlePreset
            && LOOKS[referenceTitleComponent]?.[referenceTitlePreset];
        const spec = directedVisual
            ? { ...defaultSpec, component: directedVisual.component }
            : referenceTitle ? { ...defaultSpec, component: referenceTitleComponent } : defaultSpec;
        const presetSpec = directedVisual?.preset || (referenceTitle ? referenceTitlePreset : plan.tone.presets[beat.kind]);
        const occurrence = kindOccurrence[beat.kind] || 0;
        kindOccurrence[beat.kind] = occurrence + 1;
        const preset = Array.isArray(presetSpec) && presetSpec.length
            ? presetSpec[occurrence % presetSpec.length]
            : (presetSpec || Object.keys(LOOKS[spec.component] || {})[0]);
        const text = beat.text || placeholderFor(beat, i + 1);
        const progress = total > 0 ? (beatStart + duration / 2) / total : 0;
        const referenceCue = referenceCueFor(beat, progress, opts.referenceStyle);
        const referenceMotion = referenceMotionFor(beat, referenceCue, opts.referenceStyle);
        const referenceX = referenceCue?.to?.x ?? roleTextStyle?.x;
        const referenceY = referenceCue?.to?.y ?? roleTextStyle?.y;
        const beatX = !subject && Number.isFinite(Number(referenceX))
            ? Math.max(12, Math.min(88, Number(referenceX))) : placement.x;
        const beatAnchor = !subject ? referenceAnchor({ to: { y: referenceY } }, placement.anchor) : placement.anchor;
        if (!beat.text && !beat.graphic && beat.kind !== 'stat') placeholders.push(text);

        const params = {
            duration,
            x: beatX,
            anchor: beatAnchor,
            backdrop: wantsBackdrop && beat.kind === 'intro',
            color: palette.text,
            subColor: palette.sub,
            accentColor: palette.accent,
            ...((brandKit?.display || referenceCue?.fontFamily || roleTextStyle?.fontFamily || referenceTitleStyle?.fontFamily) ? { fontFamily: brandKit?.display || referenceCue?.fontFamily || roleTextStyle?.fontFamily || referenceTitleStyle?.fontFamily } : {}),
            ...((referenceCue?.fontWeight || roleTextStyle?.fontWeight || referenceTitleStyle?.fontWeight) ? { fontWeight: referenceCue?.fontWeight || roleTextStyle?.fontWeight || referenceTitleStyle.fontWeight } : {}),
            ...((referenceCue?.color || roleTextStyle?.color) ? { color: referenceCue?.color || roleTextStyle.color } : {}),
            ...((referenceCue?.accentColor || roleTextStyle?.accentColor) ? { accentColor: referenceCue?.accentColor || roleTextStyle.accentColor } : {}),
            // R101 — a per-beat motion suggestion (from an AI-decided plan)
            // overrides the look's own verbs; resolveLook validates it and
            // falls back field-by-field, so an absent or invalid value never
            // loses the look's own motion.
            ...(referenceMotion ? { motion: referenceMotion } : {}),
        };
        if (beat.kind === 'stat') {
            params.value = beat.value || '+00%';
            params.label = beat.label || text;
            if (!beat.value && !beat.graphic) placeholders.push(params.value);
        } else {
            params.title = text;
            if (beat.kicker) params.kicker = beat.kicker;
            if (beat.sub) params.subtitle = beat.sub;
        }

        let innerChildren = [];
        const generatedIllustrationMembers = new Map();
        if (beat.generatedArtwork?.length || beat.generated3D) {
            if (beat.generated3D?.objects?.length) {
                const scene3D = { ...beat.generated3D };
                const camera = { ...(scene3D.camera || {}) };
                const move = scene3D.cameraMove || {};
                const amount = Math.max(0.05, Math.min(0.35, Number(move.intensity) || 0.12));
                const durationSeconds = Math.max(0.5, duration);
                const from = {}, to = {};
                switch (move.kind) {
                    case 'dolly-out': from.z = Number(camera.z || 8) - amount * 8; to.z = Number(camera.z || 8); break;
                    case 'orbit-left': from.yaw = Number(camera.yaw || 0) - amount * 55; to.yaw = Number(camera.yaw || 0) + amount * 55; break;
                    case 'orbit-right': from.yaw = Number(camera.yaw || 0) + amount * 55; to.yaw = Number(camera.yaw || 0) - amount * 55; break;
                    case 'pan-left': from.x = Number(camera.x || 0) + amount * 2; to.x = Number(camera.x || 0) - amount * 2; break;
                    case 'pan-right': from.x = Number(camera.x || 0) - amount * 2; to.x = Number(camera.x || 0) + amount * 2; break;
                    case 'crane-up': from.y = Number(camera.y || 0) - amount * 1.5; to.y = Number(camera.y || 0) + amount * 1.5; break;
                    case 'crane-down': from.y = Number(camera.y || 0) + amount * 1.5; to.y = Number(camera.y || 0) - amount * 1.5; break;
                    case 'tilt-up': from.pitch = Number(camera.pitch || 0) + amount * 35; to.pitch = Number(camera.pitch || 0) - amount * 35; break;
                    case 'tilt-down': from.pitch = Number(camera.pitch || 0) - amount * 35; to.pitch = Number(camera.pitch || 0) + amount * 35; break;
                    default: from.z = Number(camera.z || 8) + amount * 8; to.z = Number(camera.z || 8) - amount * 8;
                }
                camera.animations = [...(Array.isArray(camera.animations) ? camera.animations : []), {
                    startTime: 0,
                    duration: durationSeconds,
                    keyframes: [
                        { time: 0, properties: from, easing: 'easeInOutSine' },
                        { time: durationSeconds, properties: to, easing: 'easeInOutSine' },
                    ],
                }];
                scene3D.camera = camera;
                delete scene3D.cameraMove;
                innerChildren.push(createNode(NODE_TYPES.SHAPE, {
                    name: `${beat.kind} · Generated 3D Scene`,
                    start: 0,
                    duration,
                    // Overlay clips draw at 25% of the frame width times
                    // scale, so a full-frame scene needs scale 4.
                    transform: { x: 50, y: 50, scale: 4 },
                    size: { w: frame.w, h: frame.h },
                    template: { kind: '3d-scene', params: { scene: scene3D, w: frame.w, h: frame.h, generated: true } },
                    // Composed on its own canvas: moving or shrinking one layer
                    // into the platform safe area would break the picture.
                    constraints: { keepInSafeArea: false },
                    origin: { role: 'generated-3d-scene', beat: beat.kind },
                }));
            }
            for (const [layerIndex, vector] of (beat.generatedArtwork || []).entries()) {
                // Each layer is authored as a box on a 0..1000 canvas. A vector
                // clip renders only its own box (preview and export both draw it
                // at 0,0), so the box's position and size go on the node.
                const bx = Number(vector.x || 0), by = Number(vector.y || 0);
                const bw = Number(vector.w || 0), bh = Number(vector.h || 0);
                if (!(bw > 0 && bh > 0)) continue;
                const boxW = bw * frame.w / 1000;
                const boxH = bh * frame.h / 1000;
                const { effects: layerEffects, animations: layerAnimations, motionPath: layerMotionPath,
                    groupId, id: vectorId, ...vectorShape } = vector;
                const vectorNode = createNode(NODE_TYPES.SHAPE, {
                    ...(vectorId ? { id: vectorId } : {}),
                    name: `${beat.kind} · Original Vector ${layerIndex + 1}`,
                    start: 0,
                    duration,
                    transform: { x: (bx + bw / 2) / 10, y: (by + bh / 2) / 10, scale: bw / 250 },
                    size: { w: boxW, h: boxH },
                    vector: {
                        ...vectorShape,
                        generated: true,
                        x: 0,
                        y: 0,
                        w: boxW,
                        h: boxH,
                        // Path commands stay in canvas coordinates.
                        ...(vectorShape.kind === 'path' ? { pathViewBox: [bx, by, bw, bh] } : {}),
                    },
                    ...(Array.isArray(layerEffects) && layerEffects.length ? { effects: layerEffects } : {}),
                    ...(Array.isArray(layerAnimations) && layerAnimations.length ? { animations: layerAnimations } : {}),
                    ...(layerMotionPath ? { path: { ...layerMotionPath } } : {}),
                    constraints: { keepInSafeArea: false },
                    origin: { role: 'generated-vector-art', beat: beat.kind, layer: layerIndex + 1, ...(groupId ? { groupId } : {}) },
                });
                if (groupId) {
                    if (!generatedIllustrationMembers.has(groupId)) generatedIllustrationMembers.set(groupId, []);
                    generatedIllustrationMembers.get(groupId).push(vectorNode);
                } else {
                    innerChildren.push(vectorNode);
                }
            }
            for (const group of beat.illustrationGroups || []) {
                const members = generatedIllustrationMembers.get(group.id);
                if (!members?.length) continue;
                innerChildren.push(createGroup({
                    id: `${beat.kind}-${group.id}`,
                    name: group.name || `${beat.kind} illustration group`,
                    start: 0,
                    duration,
                    ...(Array.isArray(group.animations) && group.animations.length ? { animations: group.animations } : {}),
                    ...(group.motionPath ? { path: { ...group.motionPath } } : {}),
                    children: members,
                    origin: { role: 'generated-vector-assembly', beat: beat.kind, groupId: group.id },
                }));
                generatedIllustrationMembers.delete(group.id);
            }
            // Layers with a groupId whose group definition was rejected are
            // retained as ordinary editable vector layers instead of dropped.
            for (const members of generatedIllustrationMembers.values()) innerChildren.push(...members);
            if (text) {
                const titleScene = composeComponentScene(spec.component, preset, params, { frame, safeZone: opts.safeZone, rect: placement.rect });
                const titleNode = titleScene?.nodes?.[0];
                if (titleNode?.children?.length) innerChildren.push(...titleNode.children);
            }
        } else if (beat.graphic) {
            // A typed template is a complete, editable composition beat. Its
            // own text hierarchy replaces the generic title treatment so we
            // do not stack a second oversized headline over the graphic.
            const naturalSize = templateSize(beat.graphic.kind, beat.graphic.params);
            const horizontalRoom = Math.max(0, Math.min(beatX - 8, 92 - beatX)) * 2;
            const maxWidth = frame.w * Math.min(0.84, horizontalRoom / 100);
            const maxHeight = frame.h * 0.42;
            const scale = Math.max(0.18, Math.min(2.4, maxWidth / naturalSize.w, maxHeight / naturalSize.h));
            const size = { w: naturalSize.w, h: naturalSize.h };
            const cueY = Number(referenceY);
            const y = Number.isFinite(cueY) && !subject ? Math.max(12, Math.min(88, cueY))
                : beatAnchor === 'top' ? 34 : beatAnchor === 'bottom' ? 66 : 50;
            const graphicNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} · ${beat.graphic.kind}`,
                start: 0,
                duration,
                transform: { x: beatX, y, scale: Number.isFinite(Number(referenceCue?.to?.scale)) && !subject ? Number(referenceCue.to.scale) : scale },
                size,
                template: { kind: beat.graphic.kind, params: { ...beat.graphic.params } },
                animations: graphicMotion(referenceMotion ? { ...beat, motion: referenceMotion } : beat, duration),
                origin: { role: 'planned-graphic', beat: beat.kind, template: beat.graphic.kind },
            });
            innerChildren = [graphicNode];
        } else if (Array.isArray(beat.nodes) && beat.nodes.length > 0) {
            innerChildren = beat.nodes.map(n => ({ ...n }));
        } else {
            const beatScene = composeComponentScene(spec.component, preset, params, { frame, safeZone: opts.safeZone, rect: placement.rect });
            if (!beatScene) return;
            const inner = beatScene.nodes[0];
            innerChildren = [...(inner?.children || [])];
        }

        // 1. Placement (e.g. behind_speaker / behind_subject depth sandwiching)
        if (beat.placement) {
            for (const child of innerChildren) {
                child.placement = beat.placement;
                child.meta = { ...(child.meta || {}), placement: beat.placement };
            }
        }

        // 2. 3D Spatial transforms & perspective depth
        const spatial = beat.spatial || beat.scene3d;
        if (spatial && typeof spatial === 'object') {
            const rx = Number(spatial.rx || 0);
            const ry = Number(spatial.ry || 0);
            const rz = Number(spatial.rz || 0);
            const z = Number(spatial.depth || spatial.z || 0);
            for (const child of innerChildren) {
                child.transform = {
                    ...(child.transform || {}),
                    ...(rx ? { rotationX: rx } : {}),
                    ...(ry ? { rotationY: ry } : {}),
                    ...(rz ? { rotation: rz } : {}),
                    ...(z ? { z } : {}),
                };
            }
        }

        // 3. Living physics & audio-reactive expressions
        if (beat.expressions && typeof beat.expressions === 'object') {
            for (const child of innerChildren) {
                child.expressions = { ...(child.expressions || {}), ...beat.expressions };
            }
        }

        // 4. Layer effects (glow, chromatic aberration, motion blur)
        if (Array.isArray(beat.effects) && beat.effects.length > 0) {
            for (const child of innerChildren) {
                const effs = beat.effects.map(k => (typeof k === 'string' ? { kind: k, params: {} } : k));
                child.effects = [...(child.effects || []), ...effs];
            }
        }

        // 5. Procedural atmospheric particle layer
        if (!beat.graphic && beat.particles && typeof beat.particles === 'object') {
            const particleNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} Atmospheric Particles`,
                start: 0,
                duration,
                transform: { x: 50, y: 50, scale: 1 },
                size: { w: frame.w, h: frame.h },
                particles: {
                    count: Math.min(250, Number(beat.particles.count || 80)),
                    kind: String(beat.particles.kind || 'sparks'),
                    speed: Number(beat.particles.speed || 1.2),
                    color: beat.particles.color || palette.accent,
                },
                meta: { isAtmosphere: true },
                origin: { role: 'atmosphere', beat: beat.kind },
            });
            innerChildren.unshift(particleNode);
        }

        // 6. Procedural vector accent layer
        if (!beat.graphic && beat.vector && typeof beat.vector === 'object') {
            const vectorNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} Vector Accent`,
                start: 0.1,
                duration: Math.max(0.4, duration - 0.2),
                transform: { x: beatX, y: beatAnchor === 'top' ? 26 : 74, scale: 1 },
                template: {
                    kind: String(beat.vector.kind || 'circle-callout'),
                    params: {
                        color: palette.accent,
                        w: 220,
                        h: 220,
                        ...(beat.vector.params || {}),
                    },
                },
                origin: { role: 'accent', beat: beat.kind },
            });
            innerChildren.push(vectorNode);
        }

        // 7. Motion path trajectory (e.g. driving, flight route, moving pointer)
        const path = beat.motionPath || beat.path;
        // A beat-level path is a legacy whole-composition gesture. When the
        // beat contains a custom illustration, its parts must opt into travel
        // through illustrationGroups or their own layer path; otherwise a
        // Point A label, Point B marker, title, and route line would all ride
        // along with the moving subject.
        const hasAuthoredIllustration = Boolean(beat.generatedArtwork?.length || beat.generated3D?.objects?.length);
        if (path && typeof path === 'object' && Array.isArray(path.points) && !hasAuthoredIllustration) {
            for (const child of innerChildren) {
                if (!child.path && !child.motionPath) {
                    child.path = { ...path };
                    child.motionPath = { ...path };
                }
            }
        }

        // 8. Multi-style typography runs (mixed fonts in same headline)
        if (Array.isArray(beat.runs) && beat.runs.length > 0) {
            const textChild = innerChildren.find(c => c.type === NODE_TYPES.TEXT);
            if (textChild) {
                textChild.runs = beat.runs.map(r => ({ ...r }));
            }
        }

        // 9. Custom palette override
        if (beat.palette && typeof beat.palette === 'object') {
            for (const child of innerChildren) {
                if (child.style) {
                    if (beat.palette.text && child.style.color) child.style.color = beat.palette.text;
                    if (beat.palette.accent && child.style.accentColor) child.style.accentColor = beat.palette.accent;
                }
            }
        }

        // 10. Frame cadence (e.g. 12fps tactile on twos vs 60fps buttery smooth)
        const cadence = beat.cadence || plan.cadence;
        if (cadence) {
            for (const child of innerChildren) {
                child.cadence = cadence;
                child.meta = { ...(child.meta || {}), cadence };
            }
        }

        // 11. Virtual camera choreography (dolly, whip pan, handheld drift)
        const camera = beat.camera || plan.camera;
        if (camera && typeof camera === 'object') {
            for (const child of innerChildren) {
                child.camera = { ...camera };
                child.meta = { ...(child.meta || {}), camera: { ...camera } };
            }
        }

        // 12. Tactile atmosphere textures (film grain, light leak, paper)
        const atmosphere = beat.atmosphere || plan.atmosphere;
        if (atmosphere && typeof atmosphere === 'object') {
            for (const child of innerChildren) {
                child.atmosphere = { ...atmosphere };
                child.meta = { ...(child.meta || {}), atmosphere: { ...atmosphere } };
            }
        }

        // 13. Text-on-path & curved typography
        if (beat.textPath && typeof beat.textPath === 'object') {
            const textChild = innerChildren.find(c => c.type === NODE_TYPES.TEXT);
            if (textChild) {
                textChild.textPath = { ...beat.textPath };
            }
        }

        // 14. Per-character cascading animation
        if (beat.charAnim && typeof beat.charAnim === 'object') {
            const textChild = innerChildren.find(c => c.type === NODE_TYPES.TEXT);
            if (textChild) {
                textChild.charAnim = { ...beat.charAnim };
            }
        }

        // 15. Technical leader line annotations
        if (beat.leaderLine && typeof beat.leaderLine === 'object') {
            const target = Array.isArray(beat.leaderLine.target) ? beat.leaderLine.target : [70, 40];
            const labelPos = Array.isArray(beat.leaderLine.label) ? beat.leaderLine.label : [30, 25];
            const pinsStr = `${target[0] / 100},${target[1] / 100},${beat.text || 'Spec Point'};${labelPos[0] / 100},${labelPos[1] / 100},${beat.kicker || 'Note'}`;
            const leaderNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} Technical Leader Line`,
                start: 0.15,
                duration: Math.max(0.4, duration - 0.2),
                transform: { x: 50, y: 50, scale: 1 },
                size: { w: frame.w, h: frame.h },
                template: {
                    kind: 'annotated-shot',
                    params: {
                        pins: pinsStr,
                        accent: palette.accent,
                        pointer: beat.leaderLine.pointer || 'dot',
                    },
                },
                leaderLine: { ...beat.leaderLine },
                origin: { role: 'leaderLine', beat: beat.kind },
            });
            innerChildren.push(leaderNode);
        }

        // 16. Device mockups & code terminals
        if (beat.mockup && typeof beat.mockup === 'object') {
            const mockupKind = beat.mockup.kind === 'browser-window' ? 'code-window' : 'phone-frame';
            const mockupNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} Device Mockup (${beat.mockup.kind || 'phone'})`,
                start: 0,
                duration,
                transform: { x: placement.x, y: placement.anchor === 'top' ? 32 : 68, scale: 0.85 },
                size: { w: 520, h: 920 },
                template: {
                    kind: mockupKind,
                    params: {
                        accent: palette.accent,
                        theme: 'dark',
                        title: beat.text || 'App Preview',
                        code: beat.text || 'Vibed.render()',
                    },
                },
                mockup: { ...beat.mockup },
                origin: { role: 'mockup', beat: beat.kind },
            });
            innerChildren.unshift(mockupNode);
        }

        // 17. Kinetic rotating badge / official seal
        if (beat.kineticBadge && typeof beat.kineticBadge === 'object') {
            const badgeText = beat.kineticBadge.text || beat.text || 'VERIFIED';
            const rpm = Number(beat.kineticBadge.rpm) || 12;
            const badgeNode = createNode(NODE_TYPES.SHAPE, {
                name: `${beat.kind} Kinetic Badge (${beat.kineticBadge.kind || 'seal'})`,
                start: 0.2,
                duration: Math.max(0.4, duration - 0.3),
                transform: { x: placement.x > 50 ? 25 : 75, y: placement.anchor === 'top' ? 22 : 78, scale: 0.9 },
                size: { w: 200, h: 200 },
                template: {
                    kind: 'location-badge',
                    params: {
                        location: badgeText,
                        time: `${rpm > 0 ? '+' : ''}${rpm} RPM`,
                        color: palette.accent,
                    },
                },
                kineticBadge: { ...beat.kineticBadge },
                expressions: {
                    rotation: `time * ${rpm * 6}`,
                },
                origin: { role: 'badge', beat: beat.kind },
            });
            innerChildren.push(badgeNode);
        }

        groups.push(createGroup({
            name: `${i + 1}. ${beat.kind}`,
            transform: { x: 0, y: 0 },
            start: beatStart,
            duration,
            // Apply one reference-derived move to the beat group so its title,
            // supporting copy and graphics travel together as one composition.
            animations: [referencePositionAnimation(referenceCue, duration)].filter(Boolean),
            children: innerChildren,
            // A beat arrives as one move: its layers stagger inside it.
            motion: { stagger: plan.pacing === 'rapid' ? 0.08 : 0.12, order: 'forward' },
            origin: {
                beat: beat.kind,
                index: i,
                component: beat.graphic ? 'TemplateGraphics' : spec.component,
                preset: beat.graphic ? beat.graphic.kind : preset,
            },
        }));
        cursor = round(Math.max(cursor, beatStart + duration));
    });

    if (groups.length === 0) return null;
    const background = plan.background ? createNode(NODE_TYPES.SHAPE, {
        name: 'Animated background',
        start: 0,
        duration: timelineAnchored ? total : cursor,
        transform: { x: 50, y: 50, scale: 4 },
        size: { w: frame.w, h: frame.h },
        template: { kind: plan.background.kind, params: { ...plan.background.params, w: frame.w, h: frame.h } },
        meta: { isBackdrop: true, animatedBackground: true },
        origin: { role: 'background', componentId: 'scene-background-motion' },
    }) : null;
    const atmosphereNode = plan.atmosphere ? createNode(NODE_TYPES.SHAPE, {
        name: 'Atmospheric Texture',
        start: 0,
        duration: cursor,
        transform: { x: 50, y: 50, scale: 1 },
        size: { w: frame.w, h: frame.h },
        template: {
            kind: plan.atmosphere.lightLeak ? 'light-leak' : 'film-grain',
            params: {
                intensity: plan.atmosphere.grain || 0.2,
                color: palette.accent,
            },
        },
        meta: { isAtmosphere: true },
        atmosphere: { ...plan.atmosphere },
        origin: { role: 'atmosphere', componentId: 'scene-atmosphere' },
    }) : null;
    const scene = normalizeScene(createScene({
        name: `Sequence (${plan.tone.label})`,
        frame,
        duration: timelineAnchored ? total : sceneContentDuration(groups),
        nodes: [...(background ? [background] : []), ...(atmosphereNode ? [atmosphereNode] : []), ...groups],
        meta: {
            director: true,
            brief: String(brief || '').slice(0, 300),
            tone: plan.tone.label,
            pacing: plan.pacing,
            ...(background ? { backgroundMotion: background.template.kind } : {}),
            ...(plan.cadence ? { cadence: plan.cadence } : {}),
            ...(plan.camera ? { camera: plan.camera } : {}),
            ...(plan.atmosphere ? { atmosphere: plan.atmosphere } : {}),
            beats: plan.beats.map(b => b.kind),
            rationale: [...plan.rationale, placement.reason, ...(palette.notes || [])],
            visualDirections: plan.beats.map((beat, index) => ({
                beat: index + 1,
                kind: beat.kind,
                ...(beat.graphic ? { graphic: beat.graphic.kind } : {}),
                ...(!beat.graphic ? (visualForBeat(beat) || {}) : {}),
                ...(beat.direction ? { direction: beat.direction } : {}),
            })),
            placeholders: placeholders.length,
        },
    }));
    // ROKA's generated scenes get a deterministic motion-craft pass before
    // they are handed to the timeline. Findings are recorded for diagnostics
    // and review; the pass never rewrites a creative choice on its own.
    scene.meta = { ...(scene.meta || {}), motionCraftQA: auditMotionCraft(scene) };
    return { scene, plan, placement, placeholders };
}

export default {
    BEAT_KINDS,
    BACKGROUND_MOTIONS,
    TONES,
    toneFromBrief,
    planFromBrief,
    placementAvoiding,
    subjectFromClips,
    composeSceneFromBrief,
};
