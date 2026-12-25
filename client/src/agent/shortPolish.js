/**
 * client/src/agent/shortPolish.js
 *
 * R92 round C: the "pro" treatment for a short, so a repurposed clip comes out
 * finished, not just cut. Pure: a built short (agent/shortTimeline.js) in,
 * a richer short out. Everything it adds is ordinary timeline data the
 * preview and the export already render, so the result can also be opened as
 * its own project and edited by hand.
 *
 * Layers, each tuned per platform (agent/PlatformProfiles.js):
 *   1. HOOK TITLE: a short headline on screen for the first seconds, with
 *      motion written by MotionComposer (slam / pop / rise + a punch on the
 *      key word moment + an exit) and a hand-drawn underline that draws on.
 *   2. CAPTIONS: the platform's caption pack (word highlight included), kept
 *      in the safe zone, with one or two key words emphasised per line.
 *   3. CAMERA: a slow push across each shot and a punch-in on every detected
 *      moment (reveal, punchline, emphasis), on the video clips themselves.
 *   4. MOMENT GRAPHICS: spoken prices/percentages/figures, and a couple of
 *      other strong REVEAL/PUNCHLINE/EMPHASIS beats in the body of the short,
 *      get a designed StatCallout -- the SAME scene engine as the hook title
 *      (R101), not just a number template at the start.
 *   5. CUTS: transitions on scene changes and spaced jump cuts.
 *   6. SPEAKER POP-OUT (optional): background dimmed and softened behind the
 *      person, when a background mask exists for the clip.
 * Sound effects for all of this are placed by the caller (they need the
 * sound library), from agent/sfxCues.js on the polished tracks.
 */

import { normalizeBrand } from '../motion/BrandKit.js';
import { composeMotion, COMPOSED } from '../motion/MotionComposer.js';
import { stylePackToClipFields, groupWordsIntoSegments } from '../motion/CaptionModel.js';
import { STYLE_RECIPES, pickTransitionCuts, recipeTransitionForCut } from '../motion/StyleRecipes.js';
import { TRANSITION_DEFAULT_DURATION } from '../motion/TransitionFX.js';
import { normalizeMatte } from '../motion/MatteSettings.js';
// R95 wiring: the hook title is now a DESIGNED graphic (R93-95's scene
// engine) instead of a hand-rolled text clip + a hardcoded underline width.
// `composeComponentScene` sizes the title from the real type scale, measures
// the underline/accent from the actual headline in the actual frame
// (`SceneLayout.computeAccentBounds`, replacing the old flat `widthFrac:
// 0.55`), and keeps the safe zone honestly rather than a guessed `topSafe`
// offset. `flattenScene` turns that design into the same clip shape this
// file always produced, so the player, export and undo are unchanged.
import { composeComponentScene } from '../motion/SceneComposer.js';
import { flattenScene } from '../motion/SceneSchema.js';
// R102 -- the full multi-beat director (R95 PHASE 4), auto-triggered here
// instead of only ever reachable through the manual "design_scene" command.
// See the "1. Hook title" and "1b. CTA outro" sections below.
import { composeSceneFromBrief, placementAvoiding } from '../motion/SceneDirector.js';
import { iconFromText } from '../motion/IconLibrary.js';
import { VECTOR_ILLUSTRATIONS } from '../motion/VectorIllustrationLibrary.js';
import { templateSize, TEMPLATE_WIDTH_FRACTION } from '../motion/TemplateGraphics.js';
import { applyPresetToClip } from '../motion/ClipAdapter.js';
import { buildStyleReferencePlan } from '../motion/StyleReferenceAdapter.js';
import { planStoryboard, KIND_PLAN } from '../motion/Storyboard.js';
import { findMoments } from '../motion/MomentAnalyzer.js';
import { placementsFor, paramsFor } from '../motion/StoryboardBridge.js';
import { inspect as inspectStoryboard, repair as repairStoryboard } from '../motion/StoryboardQA.js';
import { subjectFromClips } from '../motion/SceneDirector.js';
import { resolveFrame } from '../motion/SceneLayout.js';
import { fitTextToBox } from '../motion/TextMeasurement.js';

const STOP = new Set(('a an the and or but so to of in on at for with is are was were be been it this that these those i you we they he she my your our their me us them ' +
    'just really very like um uh then also do does did have has had will would can could should not no yes if about from as by here ' +
    'le la les un une des et ou mais donc de du en au aux pour avec est sont je tu il elle nous vous ils elles mon ton son ce cette ces ici').split(' '));

/** Per-platform look of the treatment. */
export const POLISH_LOOK = Object.freeze({
    // `titleComponent`/`titlePreset` pick the closest designed look
    // (motion/SceneComposer.js's `LOOKS`) to what this platform always had:
    // tiktok's slam-in/whip-out IS KineticTitle's "punchy" preset; shorts'
    // pop-in/shrink-out is closest to "creator" (which adds a mid-beat wobble
    // punch); reels' calmer blur/fade has no kinetic-title match, so it uses
    // TitleSequence's "minimal" fade-in/fade-out instead. `titleColor`/
    // `accent` still override the preset's own palette per platform.
    tiktok: { recipe: 'punchy', titleFont: 'Anton', titleColor: '#FFFFFF', accent: '#FFE500', titleComponent: 'KineticTitle', titlePreset: 'punchy', cameraEnergy: 0.7, upper: true },
    reels:  { recipe: 'travel', titleFont: 'Montserrat', titleColor: '#FFFFFF', accent: '#FF3B5C', titleComponent: 'TitleSequence', titlePreset: 'minimal', cameraEnergy: 0.45, upper: false },
    shorts: { recipe: 'punchy', titleFont: 'Anton', titleColor: '#FFFFFF', accent: '#00E5FF', titleComponent: 'KineticTitle', titlePreset: 'creator', cameraEnergy: 0.6, upper: true },
});

const MOMENT_TYPES = new Set(['REVEAL', 'PUNCHLINE_DETECTED', 'EMPHASIS_MOMENT']);

const wordOf = w => String(w?.word ?? w?.text ?? '').trim();
const clean = s => s.replace(/[^\p{L}\p{N}%€$£'-]/gu, '');
const cleanText = value => String(value || '').replace(/\s+/g, ' ').trim();
const isUsableHook = value => {
    const text = cleanText(value).replace(/[.!?…]+$/g, '').trim();
    if (!text || text.length > 72) return false;
    const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, '').replace(/\s+/g, ' ').trim();
    if (/^(?:yeah|yes|no|okay|ok|right|sure|well|i mean|you know|too bad|that's right|that is right|uh huh|mm hmm)$/i.test(normalized)) return false;
    return normalized.split(' ').filter(Boolean).length >= 3;
};

/**
 * A headline from the short's opening words when no AI headline is given:
 * up to 6 meaningful words, starting at the first content word.
 */
export function headlineFromText(text, { maxWords = 6, upper = true } = {}) {
    const words = String(text || '').split(/\s+/).map(clean).filter(Boolean);
    let i = 0;
    while (i < words.length - 2 && STOP.has(words[i].toLowerCase())) i += 1;
    const picked = words.slice(i, i + maxWords);
    while (picked.length > 2 && STOP.has(picked[picked.length - 1].toLowerCase())) picked.pop();
    const out = picked.join(' ');
    return upper ? out.toUpperCase() : out.charAt(0).toUpperCase() + out.slice(1);
}

/**
 * Primary local scene plan for Pro Finish. It grounds structure, timing and
 * motion in the transcript, semantic events, uploaded-asset visual profiles,
 * editing style and the executable Motion Knowledge Base.
 */
export function fallbackShortScenePlan(words, {
    headline = '', duration = 0, techniques = [], visualContext = [], events = [],
    platform = '', editingStyle = '', referenceStyle = null,
} = {}) {
    const cleanText = value => String(value || '')
        .replace(/#[\p{L}\p{N}_]+/gu, '')
        .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
        .replace(/[.,;:!?]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .slice(0, 7)
        .join(' ')
        .slice(0, 70);
    const timedWords = (Array.isArray(words) ? words : [])
        .map(w => ({
            word: wordOf(w),
            start: Number(w?.start),
            end: Number(w?.end),
        }))
        .filter(w => w.word && Number.isFinite(w.start) && Number.isFinite(w.end));
    const segments = groupWordsIntoSegments(timedWords, 8, 0.55)
        .map(s => ({ ...s, text: cleanText(s.text) }))
        .filter(s => s.text.split(/\s+/).filter(Boolean).length >= 2);
    const title = cleanText(headline)
        || headlineFromText(timedWords.slice(0, 18).map(w => w.word).join(' '), { maxWords: 6, upper: false });
    if (!title) return null;
    const referencePlan = buildStyleReferencePlan(referenceStyle);

    const transcript = timedWords.map(w => w.word).join(' ').toLowerCase();
    // A reference clip supplies design evidence only; its subject/content must
    // never be mistaken for source footage or drive content-matched cutaways.
    const sourceVisualContext = (Array.isArray(visualContext) ? visualContext : [])
        .filter(item => !item?.isReference);
    const visualLanguage = sourceVisualContext
        .flatMap(item => [item?.sceneType, item?.locationType, item?.emotionalTone, item?.contentDescription].filter(Boolean))
        .join(' ').toLowerCase();
    const visualColors = [...new Set(sourceVisualContext.flatMap(item => {
        const nested = item?.visualStyleProfile || item?.styleProfile || {};
        const raw = item?.colorPalette || item?.palette || item?.dominantColors || item?.colors
            || nested.colorPalette || nested.palette || [];
        return (Array.isArray(raw) ? raw : []).map(value => typeof value === 'string' ? value : value?.hex || value?.color)
            .filter(value => /^#[\da-f]{6}$/i.test(String(value || '').trim()));
    }))].slice(0, 3);
    const inferredTone = /\b(step|steps|lesson|lessons|why|how|explained|tutorial|first|second|étape|étapes|leçon|leçons|pourquoi|comment|expliqué|tutoriel|premier|première|deuxième)\b/.test(transcript)
        ? 'editorial'
        : /\b(i|me|my|mine|story|felt|remember|experience|je|moi|mon|ma|histoire|ressenti|souviens|expérience)\b/.test(transcript)
            ? 'warm'
            : /\b(product|app|software|technology|platform|feature|tool|produit|application|logiciel|technologie|plateforme|fonctionnalité|outil)\b/.test(`${transcript} ${visualLanguage}`)
                ? 'technology'
                : /\b(warm|cozy|intimate|personnel|chaleureux|émotion|emotion|portrait|interview)\b/.test(visualLanguage)
                        ? 'warm'
                        : /\b(premium|luxury|studio|cinematic|luxe|studio|cinématique)\b/.test(visualLanguage)
                            ? 'premium' : 'viral';
    const styleTones = { vlog: 'warm', talking_head: 'editorial', interview: 'warm', podcast: 'warm' };
    const platformTones = { tiktok: 'viral', reels: 'premium', shorts: 'technology' };
    const tone = referencePlan?.visualTone || styleTones[editingStyle]
        || (inferredTone === 'viral' ? (platformTones[platform] || inferredTone) : inferredTone);
    const topicAccent = /\b(food|recipe|cook|cooking|coffee|restaurant|meal|recette|cuisine|cuisiner|restaurant)\b/i.test(transcript) ? '#E27B52'
        : /\b(fitness|workout|training|exercise|muscle|sport|entraînement|exercice|sportif)\b/i.test(transcript) ? '#5B9B72'
            : /\b(money|business|revenue|sales|finance|investment|argent|entreprise|revenu|vente|finance)\b/i.test(transcript) ? '#438B70'
                : /\b(travel|trip|city|country|beach|voyage|ville|pays|plage)\b/i.test(transcript) ? '#5F8FC7'
                    : /\b(beauty|fashion|style|makeup|skincare|mode|maquillage|beauté)\b/i.test(transcript) ? '#A36F9C'
                        : tone === 'technology' ? '#4F7FE8'
                            : tone === 'editorial' ? '#536B8E'
                                : tone === 'warm' ? '#D88A5B'
                                    : tone === 'premium' ? '#A9895B' : null;
    const calmStyle = editingStyle === 'podcast' || editingStyle === 'interview';
    const restrainedMotion = calmStyle || editingStyle === 'talking_head'
        || referencePlan?.motionEnergy === 'low' || ['warm', 'editorial', 'cinematic'].includes(referencePlan?.visualTone);
    const wordsOf = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const titleWords = new Set(wordsOf(title));
    const pointSegment = segments.find(segment => {
        if (segment.text.toLowerCase() === title.toLowerCase()) return false;
        const tokens = wordsOf(segment.text);
        const overlap = tokens.filter(token => titleWords.has(token)).length;
        return tokens.length >= 3 && overlap / tokens.length < 0.6 && segment.start >= 2;
    });

    const usableTechniques = Array.isArray(techniques) ? techniques.filter(t => t?.name) : [];
    const visuals = sourceVisualContext
        .filter(item => item && (item.isBroll || item.sceneType || item.contentDescription || item.suggestedLabel))
        .slice(0, 80);
    const tokensOf = value => (String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[\p{L}\p{N}]+/gu) || [])
        .filter(token => token.length > 3 && !STOP.has(token));
    const visualTokens = new Set(visuals.flatMap(item => tokensOf([
        item.contentDescription, item.suggestedLabel, item.sceneType, item.locationType, item.emotionalTone,
    ].filter(Boolean).join(' '))));
    const chosenTechniques = new Set();
    const chooseTechnique = (kind, text, excluded = []) => {
        const compatible = usableTechniques.filter(t => !Array.isArray(t.beatKinds) || t.beatKinds.includes(kind));
        const distinct = compatible.filter(t => !excluded.includes(t.name) && !chosenTechniques.has(t.name));
        const candidates = distinct.length ? distinct : compatible;
        if (!candidates.length) return null;
        const speech = new Set(tokensOf(text));
        const score = t => {
            const terms = tokensOf([
                t.name, t.displayName, t.description, t.mood, t.category,
                ...(Array.isArray(t.searchKeywords) ? t.searchKeywords : []),
                ...(Array.isArray(t.bestUseCases) ? t.bestUseCases : []),
            ].filter(Boolean).join(' '));
            const unique = [...new Set(terms)];
            const speechFit = unique.reduce((n, token) => n + (speech.has(token) ? 4 : 0), 0);
            const visualFit = unique.reduce((n, token) => n + (visualTokens.has(token) ? 1 : 0), 0);
            const toneFit = Array.isArray(t.tones) && t.tones.includes(tone) ? 2 : 0;
            return speechFit + visualFit + toneFit;
        };
        const picked = candidates.slice().sort((a, b) => score(b) - score(a) || String(a.name).localeCompare(String(b.name)))[0];
        if (picked?.name) chosenTechniques.add(picked.name);
        return picked;
    };
    const introTechnique = chooseTechnique('intro', title);
    const pointTechnique = chooseTechnique('point', pointSegment?.text || '', [introTechnique?.name]);
    const fallbackMotion = kind => restrainedMotion ? ({
        intro: { enter: 'rise-in', emphasis: 'nod', exit: 'fade-out', energy: 0.34 },
        point: { enter: 'fade-in', emphasis: 'nod', exit: 'fade-out', energy: 0.28 },
        stat: { enter: 'pop-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.4 },
        quote: { enter: 'fade-in', emphasis: 'nod', exit: 'fade-out', energy: 0.28 },
        cta: { enter: 'fade-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.32 },
    }[kind] || { enter: 'fade-in', emphasis: 'nod', exit: 'fade-out', energy: 0.3 }) : ({
        intro: { enter: 'slam-in', emphasis: 'punch', exit: 'whip-out', energy: 0.82, anticipate: true },
        point: { enter: 'rise-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.62 },
        stat: { enter: 'pop-in', emphasis: 'punch', exit: 'shrink-out', energy: 0.78 },
        quote: { enter: 'fade-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.48 },
        cta: { enter: 'slide-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.58 },
    }[kind] || { enter: 'rise-in', emphasis: 'pulse', exit: 'fade-out', energy: 0.55 });
    const motionFor = (technique, kind) => {
        const motion = technique?.motion || fallbackMotion(kind);
        if (!restrainedMotion) return motion;
        const maxEnergy = calmStyle ? 0.38 : 0.58;
        return {
            ...motion,
            enter: ['fade-in', 'rise-in', 'word-reveal', 'blur-in'].includes(motion.enter) ? motion.enter : 'rise-in',
            emphasis: ['nod', 'pulse'].includes(motion.emphasis) ? motion.emphasis : 'nod',
            exit: 'fade-out',
            energy: Math.min(maxEnergy, (Number(motion.energy) || maxEnergy) * (Number(referencePlan?.motionScale) || 1)),
            anticipate: false,
        };
    };
    const beat = (kind, text, kicker, technique) => ({
        kind,
        text,
        ...(kicker ? { kicker } : {}),
        ...(technique?.name ? { technique: technique.name } : {}),
        motion: motionFor(technique, kind),
    });
    const beats = [beat('intro', title, null, introTechnique)];
    // Only fold a point into the opening sequence if it is spoken near the
    // opening. Later transcript beats stay at their real timeline position.
    if (pointSegment && Number(duration) >= 8 && Number(pointSegment.start) <= Math.min(4, Number(duration) * 0.22)) {
        beats.push(beat('point', pointSegment.text, '01', pointTechnique));
    }

    // A few timed supporting scenes use the speaker's real words at their
    // transcript positions. Numbers already have their own StatCallout path;
    // these scenes focus on contrast, reveal, process, and personal insight.
    const cues = [
        { kind: 'quote', pattern: /\b(i|we|they|je|nous|on)\s+(learned|realized|remember|found out|used to|had to|compris|découvert|retenu|appris)\b|\bje me suis rendu compte\b/ },
        { kind: 'point', pattern: /\b(but|because|instead|the reason|the truth|the key|the lesson|step|first|finally|changed|mais|parce que|plutôt|la raison|la vérité|la clé|la leçon|étape|d'abord|enfin|changé)\b/ },
        { kind: 'point', pattern: /\b(works|failed|mistake|difference|result|secret|important|marche|fonctionne|échoué|erreur|différence|résultat|secret|important)\b/ },
    ];
    const timedMoments = [];
    const maxTimedMoments = Math.max(1, Math.min(5, Math.floor((Number(duration) || 0) / 7)));
    for (const cue of cues) {
        if (timedMoments.length >= maxTimedMoments) break;
        const candidate = segments.find(segment => segment.start > 2
            && segment.start < Number(duration) - 1.5
            && cue.pattern.test(segment.text.toLowerCase())
            && !timedMoments.some(moment => Math.abs(moment.start - segment.start) < 2.5)
            && !segment.text.toLowerCase().includes(title.toLowerCase()));
        if (!candidate) continue;
        const technique = chooseTechnique(cue.kind, candidate.text, [introTechnique?.name, pointTechnique?.name]);
        timedMoments.push({
            kind: cue.kind,
            text: candidate.text,
            start: Math.max(0, Number(candidate.start) || 0),
            end: Math.min(Number(duration) || Number(candidate.end), Number(candidate.end) || 0),
            ...(technique?.name ? { technique: technique.name } : {}),
            motion: motionFor(technique, cue.kind),
        });
    }
    if (pointSegment && Number(pointSegment.start) > Math.min(4, Number(duration) * 0.22)
        && pointSegment.start < Number(duration) - 1.5
        && timedMoments.length < maxTimedMoments
        && !timedMoments.some(moment => Math.abs(moment.start - pointSegment.start) < 2.5)) {
        timedMoments.push({
            kind: 'point',
            text: pointSegment.text,
            start: Math.max(0, Number(pointSegment.start) || 0),
            end: Math.min(Number(duration) || Number(pointSegment.end), Number(pointSegment.end) || 0),
            ...(pointTechnique?.name ? { technique: pointTechnique.name } : {}),
            motion: motionFor(pointTechnique, 'point'),
        });
    }

    // Semantic events add visual evidence from the footage analysis to the
    // transcript-driven story. Match each event to the nearest spoken phrase
    // and retain the real event time even when a phrase falls back to words.
    const eventKinds = { REVEAL: 'point', PUNCHLINE_DETECTED: 'quote', EMPHASIS_MOMENT: 'point' };
    const semanticEvents = (Array.isArray(events) ? events : [])
        .filter(event => MOMENT_TYPES.has(event?.eventType))
        .map(event => {
            const at = Number(event.timelineTime ?? event.start ?? event.time);
            if (!Number.isFinite(at) || at < 2 || at >= Number(duration) - 1.5) return null;
            const nearest = segments
                .map(segment => ({ segment, distance: Math.abs(Number(segment.start) - at) }))
                .sort((a, b) => a.distance - b.distance)[0];
            if (nearest && nearest.distance <= 2.4) return { event, at, text: nearest.segment.text };
            const phrase = phraseFromWords(timedWords, at, { upper: false, span: 1.2, maxWords: 7 });
            return phrase ? { event, at, text: cleanText(phrase) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => (Number(b.event.confidence) || 0) - (Number(a.event.confidence) || 0) || a.at - b.at);
    for (const candidate of semanticEvents) {
        if (timedMoments.some(moment => Math.abs(moment.start - candidate.at) < 2.5)) continue;
        if (candidate.text.toLowerCase().includes(title.toLowerCase())) continue;
        if (timedMoments.length >= maxTimedMoments) {
            // A high-confidence visual event carries evidence about the
            // footage. Let it replace a generic transcript pick, while
            // retaining explicit phrase matches and their real speech times.
            const replaceIndex = timedMoments.findIndex(moment => !moment.sourceEvent);
            if (replaceIndex < 0) break;
            timedMoments.splice(replaceIndex, 1);
        }
        const kind = /\d/.test(candidate.text) ? 'stat' : eventKinds[candidate.event.eventType] || 'point';
        const technique = chooseTechnique(kind, candidate.text, [introTechnique?.name, pointTechnique?.name]);
        timedMoments.push({
            kind, text: candidate.text, start: candidate.at,
            end: Math.min(Number(duration), candidate.at + 1.8),
            ...(technique?.name ? { technique: technique.name } : {}),
            motion: motionFor(technique, kind),
            sourceEvent: candidate.event.eventType,
        });
    }

    // Fill remaining scene slots from the strongest transcript segments:
    // figures, story turns, and phrases that add new meaning beyond the hook.
    // Timing stays tied to speech and the scene count scales with duration.
    const rankedSegments = segments
        .filter(segment => segment.start > 2 && segment.start < Number(duration) - 1.5)
        .filter(segment => !timedMoments.some(moment => Math.abs(moment.start - segment.start) < 2.5))
        .map(segment => {
            const text = segment.text.toLowerCase();
            const tokens = wordsOf(text);
            const hasNumber = /\b\d+(?:[.,]\d+)?\s*(?:%|percent|pour cent|euros?|dollars?|€|\$)?\b/i.test(text);
            const hasStoryCue = /\b(why|how|because|but|so|then|finally|realized|learned|changed|result|mistake|lesson|pourquoi|comment|parce que|mais|donc|ensuite|enfin|compris|appris|changé|résultat|erreur|leçon)\b/i.test(text);
            const novelty = tokens.filter(token => !titleWords.has(token) && !STOP.has(token)).length;
            return { segment, kind: hasNumber ? 'stat' : /\b(i|we|je|nous|on)\b/i.test(text) ? 'quote' : 'point', score: (hasNumber ? 5 : 0) + (hasStoryCue ? 3 : 0) + Math.min(4, novelty) };
        })
        .sort((a, b) => b.score - a.score || a.segment.start - b.segment.start);
    for (const candidate of rankedSegments) {
        if (timedMoments.length >= maxTimedMoments) break;
        if (candidate.score < 2) continue;
        const segment = candidate.segment;
        const technique = chooseTechnique(candidate.kind, segment.text, [introTechnique?.name, pointTechnique?.name]);
        timedMoments.push({
            kind: candidate.kind,
            text: segment.text,
            start: Math.max(0, Number(segment.start) || 0),
            end: Math.min(Number(duration) || Number(segment.end), Number(segment.end) || 0),
            ...(technique?.name ? { technique: technique.name } : {}),
            motion: motionFor(technique, candidate.kind),
        });
    }
    timedMoments.sort((a, b) => a.start - b.start);

    // Only create a closing card when the speaker actually says a CTA.
    // A CTA needs an actual invitation. Matching isolated words such as
    // "comment" or "follow" promoted ordinary transcript phrases (for
    // example "comment et pourquoi") into a fake end card.
    const close = segments.slice().reverse().find(segment =>
        /\b(follow me|follow for more|subscribe(?: now)?|like and subscribe|share this|comment below|leave a comment|drop a comment|download now|sign up|book a call|buy now|try it now|learn more|abonnez-vous|abonne-toi|partagez(?: cette vid[eé]o)?|partage cette vid[eé]o|laissez un commentaire|commentez ci-dessous|commente ci-dessous|t[eé]l[eé]chargez maintenant|inscrivez-vous|inscris-toi|achetez maintenant|ach[eè]te maintenant|essayez maintenant|essaie maintenant|d[eé]couvrez maintenant|d[eé]couvre maintenant|lien en bio)\b/i.test(segment.text)
    );
    if (close && Number(duration) >= 8) {
        const ctaText = close.text.length <= 48 ? close.text : cleanText(close.text.split(/\b(?:and|because|but)\b/i)[0]);
        beats.push(beat('cta', ctaText, null, chooseTechnique('cta', ctaText, [introTechnique?.name, pointTechnique?.name])));
    }
    // Keep these cues semantic and sparse. The caller resolves them to actual
    // licensed library sounds and applies the editing style's volume limits.
    const soundForMotion = motion => ({
        'slam-in': 'cinematic low impact', 'drop-in': 'soft thump', 'whip-in': 'airy whip transition',
        'blur-in': 'soft airy shimmer', 'rise-in': 'gentle rising sweep', 'pop-in': 'subtle tactile pop',
        'word-reveal': 'light editorial tick', 'slide-in': 'soft directional swish',
    }[motion] || 'subtle editorial transition');
    const sfxCues = [];
    if (!calmStyle && beats.length && Number(duration) > 1) {
        const motion = (introTechnique?.motion || fallbackMotion('intro')).enter;
        sfxCues.push({ t: 0.08, kind: motion === 'slam-in' ? 'impact' : 'whoosh', query: soundForMotion(motion), sourceId: `scene-intro-${introTechnique?.name || 'editorial'}` });
    }
    for (const moment of timedMoments) {
        if (calmStyle) break;
        const kind = moment.kind === 'stat' ? 'pop' : moment.kind === 'quote' ? 'whoosh' : 'pop';
        if (!sfxCues.some(cue => Math.abs(cue.t - moment.start) < 0.65)) {
            const motion = moment.motion?.enter;
            const toneCue = tone === 'warm' ? 'warm' : tone === 'technology' ? 'digital' : tone === 'premium' ? 'cinematic' : 'clean';
            const query = moment.kind === 'stat' ? `${toneCue} subtle data reveal accent`
                : moment.kind === 'quote' ? `${toneCue} soft texture transition`
                    : `${soundForMotion(motion)} ${toneCue} ${moment.kind === 'point' ? 'editorial emphasis' : 'subtle accent'}`;
            sfxCues.push({ t: Math.max(0, moment.start - 0.03), kind, query, sourceId: `scene-${moment.kind}-${moment.technique || 'editorial'}` });
        }
    }
    if (!calmStyle && close && Number(duration) >= 8 && !sfxCues.some(cue => Math.abs(cue.t - Number(close.start)) < 0.65)) {
        sfxCues.push({ t: Math.max(0, Number(duration) - 1.8), kind: 'whoosh', query: 'gentle resolve soft transition', sourceId: 'scene-cta' });
    }
    const storyboardMoments = findMoments(timedWords, { minGap: 3.2, max: 6 })
        .filter(moment => moment.t > 2 && moment.t < Number(duration) - 1.5)
        .map(moment => ({ kind: moment.kind, text: cleanText(moment.text), start: moment.t, end: moment.end }));
    const brollSourceMoments = [...timedMoments, ...storyboardMoments]
        .sort((a, b) => (b.sourceEvent ? 1 : 0) - (a.sourceEvent ? 1 : 0) || a.start - b.start)
        .filter((moment, index, all) => all.findIndex(other => Math.abs(other.start - moment.start) < 2.2) === index);
    const brollMoments = brollSourceMoments
        .filter(moment => moment.kind !== 'quote' && wordsOf(moment.text).length >= 3)
        .slice(0, 4)
        .map(moment => {
            const queryTokens = new Set(tokensOf(moment.text));
            const matches = visuals.filter(item => item.isBroll && !item.hasMainSpeaker).map(item => {
                const profileTokens = tokensOf([item.contentDescription, item.suggestedLabel, item.sceneType, item.locationType].filter(Boolean).join(' '));
                const overlap = profileTokens.filter(token => queryTokens.has(token)).length;
                return { item, overlap };
            }).filter(match => match.overlap > 0).sort((a, b) => b.overlap - a.overlap);
            return {
                start: moment.start,
                end: moment.end,
                query: moment.text,
                kind: moment.kind,
                ...(matches.length ? { assetIds: matches.slice(0, 3).map(match => match.item.assetId).filter(Boolean) } : {}),
            };
        });
    const visualSummary = [...new Set(visuals.flatMap(item => [item.sceneType, item.locationType, item.emotionalTone].filter(Boolean)))].slice(0, 8);
    return {
        tone, beats, timedMoments, sfxCues, brollMoments,
        ...(referencePlan ? { referenceStyleApplied: {
            motionEnergy: referencePlan.motionEnergy,
            visualTone: referencePlan.visualTone,
            transitionPacing: referencePlan.transitionPacing,
        } } : {}),
        ...(visualSummary.length ? { visualSummary } : {}),
        ...(visualColors.length ? { palette: visualColors } : topicAccent ? { palette: [topicAccent] } : {}),
        source: 'local-fallback',
    };
}

/** Merge AI art direction with deterministic, word-timed transcript evidence. */
export function buildHybridScenePlan(localPlan, aiPlan, words, duration = 0) {
    if (!localPlan || !aiPlan || !Array.isArray(aiPlan.beats) || !Array.isArray(words)) return localPlan || null;
    const normalizeTokens = value => String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) || [];
    const timedTokens = words.flatMap(word => {
        const tokens = normalizeTokens(wordOf(word));
        const start = Number(word?.start);
        const end = Number(word?.end);
        if (!tokens.length || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
        return tokens.map(token => ({ token, start, end }));
    });
    const locateEvidence = evidence => {
        const needle = normalizeTokens(evidence);
        if (needle.length < 2 || needle.length > 20) return null;
        for (let start = 0; start <= timedTokens.length - needle.length; start += 1) {
            if (needle.every((token, index) => token === timedTokens[start + index].token)) {
                return { start: timedTokens[start].start, end: timedTokens[start + needle.length - 1].end };
            }
        }
        return null;
    };

    const grounded = aiPlan.beats.map(beat => {
        const timing = locateEvidence(beat?.evidence);
        if (!timing) return null;
        const durationLimit = Number(duration);
        const boundedStart = Math.max(0, timing.start);
        const boundedEnd = durationLimit > 0
            ? Math.min(durationLimit, Math.max(boundedStart + 0.1, timing.end))
            : Math.max(boundedStart + 0.1, timing.end);
        if (durationLimit > 0 && boundedStart >= durationLimit || boundedEnd <= boundedStart) return null;
        if (beat.kind === 'stat') {
            const evidenceNumbers = new Set(normalizeTokens(beat.evidence).filter(token => /\d/.test(token)));
            const statNumbers = normalizeTokens(`${beat.value || ''} ${beat.label || ''}`).filter(token => /\d/.test(token));
            if (statNumbers.some(number => !evidenceNumbers.has(number))) return null;
        }
        // Keep authored display copy tied to the exact words used to place the
        // beat. The AI can choose the visual treatment; it cannot paraphrase a
        // claim into the timeline without a transcript-grounded excerpt.
        const copy = beat.evidence;
        const evidenceNumbers = new Set(normalizeTokens(beat.evidence).filter(token => /\d/.test(token)));
        const copyNumbers = normalizeTokens(copy).filter(token => /\d/.test(token));
        if (copyNumbers.some(number => !evidenceNumbers.has(number))) return null;
        return { ...beat, ...(copy ? { text: copy } : {}), start: boundedStart, end: boundedEnd, source: 'ai-directed' };
    }).filter(Boolean);
    if (!grounded.length) return localPlan;

    const localBeats = Array.isArray(localPlan.beats) ? localPlan.beats : [];
    const aiIntro = grounded.find(beat => beat.kind === 'intro');
    const localIntro = localBeats.find(beat => beat.kind === 'intro');
    const beats = [aiIntro || localIntro].filter(Boolean);
    const localOpeningPoint = localBeats.find(beat => beat.kind === 'point');
    const aiOpeningPoint = openingPointForHook(grounded, Number(duration), 2.9);
    if (aiOpeningPoint) beats.push(aiOpeningPoint);
    else if (!aiIntro && localOpeningPoint && Number(duration) >= 8) beats.push(localOpeningPoint);

    const localMoments = Array.isArray(localPlan.timedMoments) ? localPlan.timedMoments : [];
    const bodyBeats = grounded.filter(beat => ['point', 'quote', 'stat'].includes(beat.kind));
    const mergedMoments = localMoments.map(moment => {
        const directed = bodyBeats.find(beat => Math.abs(Number(beat.start) - Number(moment.start)) <= 2.2);
        return directed ? {
            ...moment,
            ...directed,
            // The local planner's words and exact speech timing remain the
            // canonical body copy when it found the same transcript moment.
            text: moment.text,
            start: Number(moment.start),
            end: Number(moment.end),
        } : moment;
    });
    for (const beat of bodyBeats) {
        if (localMoments.some(moment => Math.abs(Number(moment.start) - Number(beat.start)) <= 2.2)) continue;
        mergedMoments.push(beat);
    }
    mergedMoments.sort((a, b) => Number(a.start) - Number(b.start));
    return {
        ...localPlan,
        ...aiPlan,
        beats,
        timedMoments: mergedMoments,
        source: 'hybrid-ai',
    };
}

function openingPointForHook(grounded, duration, hookWindow) {
    if (duration < 8) return null;
    return grounded.find(beat => beat.kind === 'point' && Number(beat.start) <= hookWindow) || null;
}

/** Spoken prices, percentages and figures in timeline words: [{t, text}]. */
export function spokenNumbers(words, { max = 4, gap = 4 } = {}) {
    const out = [];
    for (let i = 0; i < (words || []).length; i++) {
        const raw = wordOf(words[i]);
        const next = wordOf(words[i + 1]).toLowerCase();
        const m = raw.match(/^[$€£]?\d[\d,.]*(?:k|m|%|€|\$)?$/i);
        if (!m) continue;
        const n = Number(raw.replace(/[^\d.]/g, ''));
        if (!Number.isFinite(n) || (n < 10 && !/[%$€£]/.test(raw) && !/percent|dollars?|euros?|k\b|thousand|million/.test(next))) continue;
        let text = raw.replace(/[.,]$/, '');
        if (/^percent/.test(next)) text += '%';
        else if (/^dollars?/.test(next)) text = `$${text}`;
        else if (/^euros?/.test(next)) text += '€';
        else if (/^thousand/.test(next)) text += 'K';
        else if (/^million/.test(next)) text += 'M';
        const t = Number(words[i].start);
        if (!Number.isFinite(t)) continue;
        if (out.length && t - out[out.length - 1].t < gap) continue;
        out.push({ t, text });
        if (out.length >= max) break;
    }
    return out;
}

/** Indices of 1-2 key words in a caption (numbers first, then long content words, or AI keywords). */
export function emphasisIndices(content, keywords = []) {
    const tokens = String(content || '').split(' ').filter(Boolean);
    const keys = new Set((keywords || []).map(k => String(k).toLowerCase()));
    const scored = tokens.map((tok, i) => {
        const w = clean(tok).toLowerCase();
        if (!w || STOP.has(w)) {
            const nextW = clean(tokens[i + 1] || '').toLowerCase();
            if (nextW && keys.has(nextW) && !STOP.has(nextW)) {
                return { i, s: 4 };
            }
            return { i, s: -1 };
        }
        let s = w.length >= 6 ? 1 : 0;
        if (/\d/.test(w)) s += 3;
        if (keys.has(w)) s += 4;
        return { i, s };
    }).filter(x => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i);
    return scored.slice(0, tokens.length > 6 ? (keys.size ? 3 : 2) : (keys.size ? 2 : 1)).map(x => x.i).sort((a, b) => a - b);
}

/** A short badge label for a mid-short moment callout that has no spoken number to show instead. */
const MOMENT_LABEL = { REVEAL: 'JUST REVEALED', PUNCHLINE_DETECTED: 'THE PUNCHLINE', EMPHASIS_MOMENT: 'KEY MOMENT' };
function momentLabel(eventType, upper) {
    const raw = MOMENT_LABEL[eventType] || 'KEY MOMENT';
    return upper ? raw : raw.charAt(0) + raw.slice(1).toLowerCase();
}

/**
 * A short (up to 4-word) phrase from the words spoken around timeline time
 * `t`, for a mid-short moment callout with no spoken number to show instead.
 * Trims a bare connector/stop word off either edge so the snippet reads as
 * its own beat rather than half a sentence. Null when nothing usable is near.
 */
export function phraseFromWords(words, t, { upper = true, span = 1.1, maxWords = 4 } = {}) {
    const near = (words || [])
        .filter(w => Number(w?.start) <= t + span && Number(w?.end) >= t - span)
        .sort((a, b) => Number(a.start) - Number(b.start));
    if (near.length === 0) return null;
    let picked = near.slice(0, maxWords).map(w => clean(wordOf(w))).filter(Boolean);
    while (picked.length > 1 && STOP.has(picked[0].toLowerCase())) picked.shift();
    while (picked.length > 1 && STOP.has(picked[picked.length - 1].toLowerCase())) picked.pop();
    if (picked.length === 0) return null;
    const out = picked.join(' ');
    return upper ? out.toUpperCase() : out.charAt(0).toUpperCase() + out.slice(1);
}

function trackOf(tracks, type, id, name) {
    let t = tracks.find(x => x.id === id);
    if (!t) { t = { id, type, name, clips: [] }; tracks.push(t); }
    return t;
}

function styleAwareKindPlan(style) {
    const plan = Object.fromEntries(Object.entries(KIND_PLAN).map(([kind, item]) => [kind, { ...item, graphics: [...item.graphics], layouts: [...item.layouts] }]));
    const motifs = (style?.motifs || []).join(' ').toLowerCase();
    if (/dashboard|subscriber|social (?:feed|list)|interface|app screen/.test(motifs)) {
        plan.list.graphics = ['ui-card', 'checklist', 'step-card', 'process-flow'];
        plan.product.graphics = ['ui-card', 'screenshot-card', 'video-thumbnail'];
    }
    if (/social proof|analytics|creator metrics|engagement|kpi|scorecard/.test(motifs)) {
        // stat-grid is a multi-column card whose large default footprint can
        // collide with captions in a vertical edit. Prefer the compact KPI
        // callout for a single spoken number; it remains readable in a safe
        // zone and gives the planner room to add richer multi-stat grids only
        // when the transcript actually supplies several values.
        plan.stat.graphics = ['kpi-stat-callout', 'data-counter', 'stat-grid', 'donut-chart'];
        plan.quote.graphics = ['comment-bubble', 'quote-card', 'reply-thread'];
        plan.cta.graphics = ['social-notification', 'engagement-counter', 'cta-banner'];
    }
    if (/comment|direct message|dm interface|chat|inbox|notification/.test(motifs)) {
        plan.quote.graphics = ['comment-bubble', 'dm-bubble', 'reply-thread', 'quote-card'];
        plan.cta.graphics = ['social-notification', 'dm-bubble', 'cta-banner'];
    }
    if (/evidence board|archive|polaroid|document|resource|product page|screenshot/.test(motifs)) {
        plan.product.graphics = ['screenshot-card', 'video-thumbnail', 'ui-card', 'profile-portrait'];
        plan.list.graphics = ['step-card', 'checklist', 'ui-card'];
    }
    if (/split screen|debate|two speakers|versus|comparison/.test(motifs)) {
        plan.contrast.graphics = ['split-label', 'comparison-card', 'h-bar-chart'];
        plan.contrast.layouts = ['split', 'card'];
    }
    if (/phone|mobile|instagram|reel interface|social app/.test(motifs)) {
        plan.list.graphics = ['screenshot-card', 'ui-card', 'step-card'];
        plan.product.graphics = ['screenshot-card', 'video-player', 'ui-card'];
        plan.cta.graphics = ['screenshot-card', 'cta-widget', 'social-notification'];
    }
    if (/portrait|collage|avatar|multiple people|profile cards/.test(motifs)) {
        plan.product.graphics = ['profile-portrait', 'screenshot-card', 'ui-card'];
        plan.quote.graphics = ['profile-portrait', 'quote-card', 'comment-bubble'];
    }
    return plan;
}

function sourceVideoAt(tracks, assets, at) {
    for (const track of tracks.filter(item => item.type === 'video')) {
        for (const clip of track.clips || []) {
            const start = Number(clip.start) || 0;
            const end = start + (Number(clip.duration) || 0);
            if (at < start || at >= end || (clip.type && clip.type !== 'video')) continue;
            const asset = (assets || []).find(item => item.id && item.id === clip.assetId);
            const url = clip.proxyUrl || clip.url || clip.sourceUrl || clip.src
                || asset?.proxyUrl || asset?.url || asset?.sourceUrl || asset?.src;
            if (url || clip.assetId) return { clip, url };
        }
    }
    return null;
}

function phoneScreenFrame(placement, frame) {
    const deviceAspect = 520 / 920;
    const deviceW = TEMPLATE_WIDTH_FRACTION['phone-frame'] * (Number(placement.scale) || 1.48);
    const deviceH = deviceW * (Number(frame.w) / Number(frame.h)) / deviceAspect;
    const left = Number(placement.x) / 100 - deviceW / 2;
    const top = Number(placement.y) / 100 - deviceH / 2;
    return {
        x: left + deviceW * 0.075,
        y: top + deviceH * 0.055,
        w: deviceW * 0.85,
        h: deviceH * 0.89,
        focusX: 0.5,
        focusY: 0.5,
        // The compositor recognizes these layout presets when deciding
        // whether to crop media into an explicit frame. `cover` describes
        // the fit mode, not a frame preset, so use the supported PiP frame
        // marker and let the compositor carry cover through `fit`.
        preset: 'pip',
    };
}

/**
 * Turn the transcript's semantic beats into varied, real template graphics.
 * Keep the whole plan together through QA so captions, the hook, the speaker,
 * and the new cards share one collision pass instead of being placed as
 * unrelated overlays.
 */
function addAutoStoryboard(tracks, { words, events, scenePlan, duration, aspectRatio, hookSpan, profile, style, assets }) {
    if (!(duration > 0)) return { planned: 0, placed: 0, rejected: 0, density: 0 };
    const transcript = Array.isArray(words) ? words : [];
    const spoken = transcript.length >= 4 ? findMoments(transcript, { minGap: 2.5 }) : [];
    const eventKinds = { REVEAL: 'claim', PUNCHLINE_DETECTED: 'quote', EMPHASIS_MOMENT: 'emphasis' };
    const eventBeats = (Array.isArray(events) ? events : []).map(event => {
        const t = Number(event?.timelineTime ?? event?.start ?? event?.time);
        if (!Number.isFinite(t) || t < hookSpan + 0.35 || t >= duration - 0.6) return null;
        const nearby = transcript.filter(word => Number(word.start) <= t + 1.1 && Number(word.end) >= t - 1.1);
        const text = nearby.map(wordOf).filter(Boolean).join(' ').trim();
        return text ? { t, end: Math.min(duration, t + 1.8), kind: eventKinds[event.eventType] || 'claim', text, evidence: null, weight: 6, source: 'visual-event' } : null;
    }).filter(Boolean);
    const planMoments = (Array.isArray(scenePlan?.timedMoments) ? scenePlan.timedMoments : []).map(moment => {
        const t = Number(moment?.start ?? moment?.t);
        const text = cleanText(moment?.text || moment?.evidence || '');
        if (!Number.isFinite(t) || !text || t < hookSpan + 0.35 || t >= duration - 0.6) return null;
        const tokens = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
        const evidenceTokens = [...new Set(tokens(text).filter(token => token.length > 2 && !STOP.has(token)))];
        const spokenTokens = new Set(transcript.map(wordOf).flatMap(tokens));
        const supported = evidenceTokens.filter(token => spokenTokens.has(token)).length;
        // Scene plans may choose a visual treatment, but their display copy
        // must still be traceable to words in this source clip.
        if (evidenceTokens.length >= 3 && supported / evidenceTokens.length < 0.5) return null;
        const kind = ({ stat: 'stat', quote: 'quote', list: 'list', contrast: 'contrast', question: 'question', product: 'product', emphasis: 'emphasis', claim: 'claim' })[moment.kind] || 'claim';
        const weight = moment.sourceEvent ? 7 : kind === 'stat' ? 6 : kind === 'quote' ? 5 : 4;
        return { t, end: Math.min(duration, Number(moment.end) > t ? Number(moment.end) : t + 2.4), kind, text, evidence: moment.evidence || text, weight, source: moment.source || 'scene-plan' };
    }).filter(Boolean);
    const moments = [...spoken, ...eventBeats, ...planMoments]
        .sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.t - b.t)
        .filter((moment, index, all) => all.findIndex(other => Math.abs(other.t - moment.t) < 1.4) === index)
        .sort((a, b) => a.t - b.t);
    const density = style?.graphicsDensity || 'balanced';
    const maxPerMinute = ({ sparse: 3, balanced: 5, dense: 8 })[density] || 5;
    const kindPlan = styleAwareKindPlan(style);
    // Reserve moments across the whole body first. Ranking alone tends to
    // spend a short's graphic budget in its opening minute and leave the rest
    // as an uninterrupted talking head.
    const availableStart = Math.max(1.2, hookSpan + 0.25);
    const eligible = moments.filter(moment => moment.t >= availableStart && moment.t < duration - 0.8);
    const momentBudget = Math.max(1, Math.round((Math.max(0, duration - availableStart) / 60) * maxPerMinute));
    const bucketWidth = Math.max(1, (duration - availableStart) / momentBudget);
    const selected = [];
    for (let bucket = 0; bucket < momentBudget; bucket += 1) {
        const start = availableStart + bucket * bucketWidth;
        const end = bucket === momentBudget - 1 ? duration : start + bucketWidth;
        const candidate = eligible.filter(moment => moment.t >= start && moment.t < end)
            .sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.t - b.t)[0];
        if (candidate && !selected.some(moment => Math.abs(moment.t - candidate.t) < 2.8)) selected.push(candidate);
    }
    const ranked = [...eligible].sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.t - b.t);
    for (const candidate of ranked) {
        if (selected.length >= momentBudget) break;
        if (selected.some(moment => Math.abs(moment.t - candidate.t) < 2.8)) continue;
        selected.push(candidate);
    }
    const plan = planStoryboard({
        words: transcript, moments: selected, duration,
        opts: { maxPerMinute, minGap: 2.8, leadIn: Math.max(1.2, hookSpan + 0.25), maxHold: 3.8, minHold: 1.6, kindPlan },
    });
    if (!plan.beats.length) return { planned: 0, placed: 0, rejected: 0, density: 0 };

    const safeAssets = (assets || []).filter(asset => asset?.assistantReference !== true);
    const bridged = placementsFor(plan.beats, { kindPlan, assets: safeAssets });
    if (!bridged.placements.length) return { planned: plan.beats.length, placed: 0, rejected: plan.beats.length, density: plan.density };
    const motifs = (style?.motifs || []).join(' ').toLowerCase();
    let graphicPlacements = [...bridged.placements];
    if (/social proof|analytics|creator metrics|engagement|kpi|scorecard/.test(motifs)) {
        graphicPlacements = graphicPlacements.map(placement => placement.id === 'kpi-stat-callout'
            ? { ...placement, x: 74, y: 30, scale: 0.3 }
            : placement);
    }
    const dashboardStyle = /dashboard|subscriber|social (?:feed|list)|interface|app screen/.test(motifs);
    if (dashboardStyle) {
        const dashboardPlacement = graphicPlacements.find(placement => placement.graphic === 'ui-card') || graphicPlacements[0];
        const beat = plan.beats.find(item => item.id === dashboardPlacement?.beatId);
        if (dashboardPlacement && beat) {
            const content = paramsFor('ui-card', beat) || {};
            Object.assign(dashboardPlacement, {
                id: 'ui-card', graphic: 'ui-card', source: 'template', params: { ...content, theme: style?.surface || 'light' },
                // Match the lower split occupied by the speaker video while
                // keeping the UI card inside Reels' right-side safe margin.
                x: 46, y: 22, scale: 1, dashboardScene: true,
            });
        }
    }
    if (/phone|mobile|instagram|reel interface|social app/.test(motifs)) {
        graphicPlacements = graphicPlacements.map(placement => {
            if (placement.graphic !== 'screenshot-card' || !sourceVideoAt(tracks, assets, placement.start)) return placement;
            // A full-size phone frame is too tall for portrait Reels: it
            // collides with the speaker at the top and the always-on caption
            // band below. Treat it as a side motif and size/anchor it inside
            // the left safe rail so QA can preserve it without covering either.
            return {
                ...placement,
                id: 'phone-frame', graphic: 'phone-mockup',
                params: { accent: style?.accent || '#FFFFFF', theme: style?.surface || 'dark' },
                x: 16, y: 23, scale: 0.72, phoneVideo: true,
            };
        });
    }
    // Use only upload-time verified project faces for a portrait-collage look.
    // Reference media is excluded and no names or claims are invented.
    if (/portrait|collage|avatar|multiple people|profile cards/.test(motifs)) {
        const faces = safeAssets.filter(asset => {
            const type = String(asset?.type || asset?.mediaType || asset?.contentType || '').toLowerCase();
            const analysis = asset?.visualAnalysis || asset?.analysis || asset;
            return (type === 'image' || type.startsWith('image/'))
                && (analysis?.hasFaces === true || analysis?.has_faces === true)
                && !!(asset.url || asset.proxyUrl || asset.sourceUrl || asset.src);
        }).slice(0, 4);
        if (faces.length >= 3) {
            const beatKinds = new Map(plan.beats.map(beat => [beat.id, beat.kind]));
            const base = graphicPlacements.find(placement => ['quote', 'product', 'claim'].includes(beatKinds.get(placement.beatId))) || graphicPlacements[0];
            graphicPlacements = graphicPlacements.filter(placement => placement.beatId !== base?.beatId);
            // Keep each portrait inside the vertical platform-safe margins,
            // outside the centred speaker box, and separated as a 2×2 layout.
            const positions = [{ x: 25, y: 27 }, { x: 75, y: 27 }, { x: 25, y: 42 }, { x: 75, y: 42 }];
            faces.forEach((asset, index) => graphicPlacements.push({
                source: 'template', id: 'profile-portrait', preset: null,
                params: { imageUrl: asset.url || asset.proxyUrl || asset.sourceUrl || asset.src, name: '', handle: '', ring: 0, shape: 'rounded', theme: style?.surface || 'dark' },
                start: base.start, duration: Math.min(base.duration, 2.8),
                    ...positions[index], scale: 0.42, graphic: 'profile-portrait', layout: 'pip', beatId: `${base.beatId}-portrait-${index}`, densityGroup: base.beatId,
            }));
        }
    }
    const frame = resolveFrame(aspectRatio || '9:16');
    const tracked = subjectFromClips(tracks.filter(track => track.type === 'video').flatMap(track => track.clips || []));
    // subjectFromClips returns a centre-based bbox; storyboard QA needs a
    // top-left rectangle. Narrow full-person tracks to a conservative
    // head/shoulder region so side graphics are not falsely rejected.
    const trackedSubject = tracked ? (() => {
        const headHeight = Math.max(0.18, tracked.h * 0.38);
        const headWidth = Math.max(0.28, tracked.w * 0.72);
        return {
            x: Math.max(0, tracked.cx - headWidth / 2),
            y: Math.max(0, tracked.cy - tracked.h / 2),
            w: Math.min(headWidth, 1 - Math.max(0, tracked.cx - headWidth / 2)),
            h: headHeight,
        };
    })() : null;
    // Without tracking, reserve the common portrait talking-head area. Keep
    // this narrow enough that the left/right safe rails remain usable.
    const subject = dashboardStyle
        // Dashboard comps put the speaker footage in the lower split; reserve
        // its final on-screen position rather than the source shot's old crop.
        ? { x: 0, y: 0.43, w: 1, h: 0.57 }
        : trackedSubject || { x: 0.35, y: 0.12, w: 0.30, h: 0.38 };
    const captions = tracks.filter(track => track.type === 'text').flatMap(track => track.clips || [])
        .filter(clip => String(clip.id || '').startsWith('short-caption-'));
    const reservations = [
        ...(hookSpan > 0 ? [{ layoutReservation: true, beatId: 'reserved-hook', start: 0, duration: hookSpan, bounds: { x: 0.08, y: 0.12, w: 0.84, h: 0.30 } }] : []),
        ...captions.map((clip, index) => {
            const centerY = Math.max(0.08, Math.min(0.92, (Number(clip.y) || profile?.captionY || 64) / 100));
            return { layoutReservation: true, beatId: `reserved-caption-${index}`, start: Number(clip.start) || 0,
                duration: Number(clip.duration) || 0.3, bounds: { x: 0.08, y: centerY - 0.08, w: 0.84, h: 0.16 } };
        }),
    ];
    const qaInput = [...reservations, ...graphicPlacements];
    let finalPlacements = graphicPlacements;
    let unresolvedLayout = 0;
    try {
        const qaOpts = { frame, safeZone: profile?.safeZone, subject, duration, maxPerMinute: Math.max(5, maxPerMinute + 1) };
        if (!inspectStoryboard(qaInput, qaOpts).ok) {
            const checked = repairStoryboard(qaInput, qaOpts);
            const refused = new Set((checked.unresolved || []).map(item => item.beatId).filter(Boolean));
            // Advisory, not a veto: a graphic the check cannot fit is kept at
            // its planned spot and reported as needing review, rather than
            // silently dropped (which can leave a short with no story graphics).
            const repaired = checked.placements.filter(placement => !placement.layoutReservation && !refused.has(placement.beatId));
            const kept = graphicPlacements.filter(placement => refused.has(placement.beatId));
            finalPlacements = [...repaired, ...kept].sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
            unresolvedLayout = kept.length;
        }
    } catch (error) {
        console.warn('[shortPolish] storyboard quality check failed; keeping the valid original placements:', error.message);
    }

    const accent = style?.accent || null;
    const textColor = style?.textColor || null;
    let placed = 0;
    const dashboardPlacement = finalPlacements.find(placement => placement.dashboardScene);
    if (dashboardPlacement) {
        const source = sourceVideoAt(tracks, assets, dashboardPlacement.start);
        if (source) {
            const track = trackOf(tracks, 'overlay', 'track-short-storyboard', 'Story graphics');
            const bgParams = { color: style?.surface === 'light' ? '#F9FAFB' : '#0B0F15', w: frame.w, h: frame.h };
            track.clips.push({
                id: `short-dashboard-bg-${dashboardPlacement.beatId}`, type: 'template', name: 'Dashboard background',
                template: { kind: 'scene-background', params: bgParams },
                metadata: { resolution: { w: frame.w, h: frame.h } },
                start: dashboardPlacement.start, duration: dashboardPlacement.duration,
                x: 50, y: 50, scale: 4, rotation: 0, opacity: 1,
            });
            const sourceStart = Number(source.clip.start) || 0;
            const speed = Number(source.clip.speed) > 0 ? Number(source.clip.speed) : 1;
            const sourceAsset = (assets || []).find(item => item.id && item.id === source.clip.assetId);
            const speakerClip = {
                ...source.clip,
                id: `short-dashboard-speaker-${dashboardPlacement.beatId}`,
                type: 'video', name: 'Speaker footage',
                start: dashboardPlacement.start,
                duration: Math.min(dashboardPlacement.duration, sourceStart + (Number(source.clip.duration) || 0) - dashboardPlacement.start),
                offset: (Number(source.clip.offset) || 0) + Math.max(0, dashboardPlacement.start - sourceStart) * speed,
                speed, frame: { x: 0, y: 0.43, w: 1, h: 0.57, focusX: 0.5, focusY: 0.5, preset: 'cover' },
                fit: 'cover', muted: true,
                ...(source.url ? { url: source.url, sourceUrl: source.url } : {}),
                ...(sourceAsset?.resolution ? { metadata: { ...(source.clip.metadata || {}), resolution: sourceAsset.resolution } } : {}),
                animations: [],
            };
            if (speakerClip.duration > 0) track.clips.push(speakerClip);
        }
    }
    for (const placement of finalPlacements) {
        const params = { ...placement.params };
        if (accent && 'accent' in params) params.accent = accent;
        if (accent && 'color' in params) params.color = accent;
        if (textColor && 'textColor' in params) params.textColor = textColor;
        if (['screenshot-card', 'phone-frame', 'ui-card', 'stat-grid', 'profile-portrait'].includes(placement.id) && style?.surface) params.theme = style.surface;
        const track = trackOf(tracks, 'overlay', 'track-short-storyboard', 'Story graphics');
        const size = placement.source === 'template' ? templateSize(placement.id, params) : null;
        if (placement.phoneVideo) {
            const source = sourceVideoAt(tracks, assets, placement.start);
            if (source) {
                const sourceStart = Number(source.clip.start) || 0;
                const speed = Number(source.clip.speed) > 0 ? Number(source.clip.speed) : 1;
                const sourceAsset = (assets || []).find(item => item.id && item.id === source.clip.assetId);
                const screenClip = {
                    ...source.clip,
                    id: `short-phone-screen-${placement.beatId || placed}`,
                    type: 'video', name: 'Phone screen footage',
                    start: placement.start,
                    duration: Math.min(placement.duration, sourceStart + (Number(source.clip.duration) || 0) - placement.start),
                    offset: (Number(source.clip.offset) || 0) + Math.max(0, placement.start - sourceStart) * speed,
                    speed, frame: phoneScreenFrame(placement, frame), fit: 'cover', muted: true,
                    ...(source.url ? { url: source.url, sourceUrl: source.url } : {}),
                    ...(sourceAsset?.resolution ? { metadata: { ...(source.clip.metadata || {}), resolution: sourceAsset.resolution } } : {}),
                    animations: [],
                };
                if (screenClip.duration > 0) track.clips.push(screenClip);
            }
        }
        const clip = {
            id: `short-storyboard-${placement.beatId || placed}`,
            type: 'template', name: placement.graphic,
            template: { kind: placement.id, params },
            ...(size ? { metadata: { resolution: { w: size.w, h: size.h } } } : {}),
            start: placement.start, duration: placement.duration,
            x: placement.x, y: placement.y,
            // Keep Auto storyboard sizing identical to addTemplateClip():
            // QA measures the intended width as TEMPLATE_WIDTH_FRACTION ×
            // placement.scale. The compositor's base is 25% of the frame, so
            // translate that intended width into its scale convention here.
            // Without this conversion, scene templates silently render at
            // 25% regardless of their designed width.
            scale: (TEMPLATE_WIDTH_FRACTION[placement.id] || 0.5)
                * (Number(placement.scale) > 0 ? placement.scale : 1) / 0.25,
            rotation: 0, opacity: 1,
        };
        Object.assign(clip, applyPresetToClip(clip, 'stkr-float-up', { intensity: 0.28 }));
        track.clips.push(clip);
        placed += 1;
    }
    return { planned: plan.beats.length, placed, rejected: Math.max(0, plan.beats.length - finalPlacements.length), needsReview: unresolvedLayout, density: plan.density };
}

function referenceMotionCue(referenceStyle, role, progress = 0) {
    const candidates = (referenceStyle?.motionCues || []).filter(cue => cue?.role === role || (role === 'title' && cue?.role === 'hook'));
    if (!candidates.length) return null;
    return candidates.slice().sort((a, b) => {
        const distance = cue => progress < cue.startProgress ? cue.startProgress - progress
            : progress > cue.endProgress ? progress - cue.endProgress : 0;
        return distance(a) - distance(b) || b.confidence - a.confidence;
    })[0] || null;
}

function applyReferenceTextStyle(placements, directive, fallbackAnimation, motionCue = null, backgroundCue = null) {
    if ((!directive && !motionCue && !backgroundCue) || !Array.isArray(placements)) return;
    const textDirective = directive || {};
    for (const placement of placements) {
        if (!placement.clip) continue;
        const isText = placement.trackType === 'text';
        const isBackground = placement.clip.layerTarget === 'background'
            || /background|backdrop|atmosphere|gradient wash/i.test(String(placement.clip.name || ''));
        const cue = isText ? motionCue : (backgroundCue && isBackground ? backgroundCue : (!backgroundCue ? motionCue : null));
        if (!isText && !cue) continue;
        const clip = placement.clip;
        if (isText && textDirective.fontFamily) clip.fontFamily = textDirective.fontFamily;
        if (isText && textDirective.fontWeight) clip.fontWeight = textDirective.fontWeight;
        if (isText && textDirective.color) clip.color = textDirective.color;
        const from = cue?.from;
        const to = cue?.to;
        if (to?.x !== undefined) clip.x = to.x;
        else if (isText && textDirective.x !== undefined) clip.x = textDirective.x;
        if (to?.y !== undefined) clip.y = to.y;
        else if (isText && textDirective.y !== undefined) clip.y = textDirective.y;
        const motion = (isText && textDirective.animationIn) || cue?.animationIn || fallbackAnimation;
        const cueDuration = Math.max(0, Number(clip.duration) || 0);
        const canAnimateCue = !!cue && cueDuration >= 0.24 && ((from || to)
            || ['fade', 'slide-up', 'slide-down', 'pop', 'scale-reveal', 'blur-reveal', 'glow-reveal'].includes(cue.animationIn)
            || ['fade', 'slide-up', 'slide-down', 'pop', 'scale-reveal', 'blur-reveal'].includes(cue.animationOut));
        if (!canAnimateCue && motion) Object.assign(clip, applyPresetToClip(clip, motion, { intensity: 0.72 }));
        if (canAnimateCue) {
            const dx = Number.isFinite(Number(from?.x)) && Number.isFinite(Number(to?.x)) ? Number(from.x) - Number(to.x) : 0;
            const dy = Number.isFinite(Number(from?.y)) && Number.isFinite(Number(to?.y)) ? Number(from.y) - Number(to.y) : 0;
            const fromScale = Number.isFinite(Number(from?.scale)) ? Number(from.scale) : 1;
            const toScale = Number.isFinite(Number(to?.scale)) ? Number(to.scale) : 1;
            const scaleRatio = Math.max(0.65, Math.min(1.5, fromScale / Math.max(0.5, toScale)));
            const entranceDuration = Math.min(0.65, Math.max(0.18, cueDuration * 0.22));
            const exitDuration = Math.min(0.55, Math.max(0.18, cueDuration * 0.18));
            const entrance = { x: dx, y: dy, ...(from?.scale !== undefined || to?.scale !== undefined ? { scale: scaleRatio } : {}) };
            const settled = { x: 0, y: 0, ...((from?.scale !== undefined || to?.scale !== undefined) ? { scale: 1 } : {}) };
            const enterKind = cue.animationIn || (isText && textDirective.animationIn) || null;
            if (enterKind === 'fade' || enterKind === 'blur-reveal' || enterKind === 'glow-reveal') entrance.opacity = 0;
            if (enterKind === 'slide-up' && !dy) entrance.y = 5;
            if (enterKind === 'slide-down' && !dy) entrance.y = -5;
            if (enterKind === 'pop' || enterKind === 'scale-reveal') entrance.scale = Math.min(1, scaleRatio) * 0.82;
            if (enterKind === 'blur-reveal') entrance.blur = 6;
            if (enterKind === 'glow-reveal') entrance.glow = 0.5;
            if (enterKind === 'fade' || enterKind === 'slide-up' || enterKind === 'slide-down' || enterKind === 'pop' || enterKind === 'scale-reveal' || enterKind === 'blur-reveal' || enterKind === 'glow-reveal') settled.opacity = 1;
            if (enterKind === 'blur-reveal') settled.blur = 0;
            if (enterKind === 'glow-reveal') settled.glow = 0;
            const exit = { ...settled };
            const exitKind = cue.animationOut;
            const hasExitAnimation = ['fade', 'slide-up', 'slide-down', 'pop', 'scale-reveal', 'blur-reveal'].includes(exitKind);
            if (hasExitAnimation) exit.opacity = 0;
            if (exitKind === 'slide-up') exit.y = -5;
            if (exitKind === 'slide-down') exit.y = 5;
            if (exitKind === 'pop') exit.scale = 1.08;
            if (exitKind === 'scale-reveal') exit.scale = 0.92;
            if (exitKind === 'blur-reveal') exit.blur = 5;
            const outStart = Math.max(entranceDuration, cueDuration - exitDuration);
            const animatedProperties = new Set([...Object.keys(entrance), ...Object.keys(settled), ...Object.keys(exit)]);
            const animations = (Array.isArray(clip.animations) ? clip.animations : []).filter(animation =>
                !(animation?.keyframes || []).some(keyframe => Object.keys(keyframe?.properties || {}).some(key => animatedProperties.has(key)))
            );
            clip.animations = [...animations, {
                id: `reference-motion-${clip.id || 'text'}`,
                type: 'translate', startTime: 0, duration: cueDuration, anchor: 'in', easing: 'easeOutCubic',
                keyframes: [
                    { time: 0, properties: entrance },
                    { time: entranceDuration, properties: settled },
                    ...(outStart > entranceDuration && hasExitAnimation ? [{ time: outStart, properties: settled }, { time: cueDuration, properties: exit }] : []),
                ],
            }];
        }
    }
}

/** Apply bounded reference motion cues to existing timeline text and graphics. */
export function applyReferenceMotionToTimeline(tracks, referenceStyle, timelineDuration = 0) {
    if (!Array.isArray(tracks) || !referenceStyle) return { changed: 0 };
    const total = Math.max(0.1, Number(timelineDuration) || Math.max(0, ...tracks.flatMap(track => (track.clips || []).map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0)))));
    const updates = [];
    for (const sourceTrack of tracks) {
        const track = { ...sourceTrack, clips: (sourceTrack.clips || []).map(clip => ({ ...clip })) };
        const isTextTrack = track?.type === 'text';
        if (!isTextTrack && track?.type !== 'overlay') continue;
        for (const clip of track.clips || []) {
            const start = Math.max(0, Number(clip.start) || 0);
            const progress = Math.max(0, Math.min(1, start / total));
            const isTitle = isTextTrack && /title|headline|hook/i.test(String(clip.name || ''));
            const isBackground = clip.layerTarget === 'background'
                || /background|backdrop|atmosphere|gradient wash/i.test(String(clip.name || ''));
            const cue = referenceMotionCue(referenceStyle, isTextTrack ? (isTitle ? 'title' : 'caption') : (isBackground ? 'background' : 'graphic'), progress);
            const directive = isTextTrack ? (isTitle ? referenceStyle.titleStyle : referenceStyle.captionStyle) : null;
            if (!cue && !directive) continue;
            const before = JSON.stringify({ x: clip.x, y: clip.y, fontFamily: clip.fontFamily, fontWeight: clip.fontWeight, color: clip.color, animations: clip.animations });
            applyReferenceTextStyle([{ trackType: isTextTrack ? 'text' : 'overlay', clip }], directive, null, cue);
            if (before !== JSON.stringify({ x: clip.x, y: clip.y, fontFamily: clip.fontFamily, fontWeight: clip.fontWeight, color: clip.color, animations: clip.animations })) {
                const patch = Object.fromEntries(['x', 'y', 'fontFamily', 'fontWeight', 'color']
                    .filter(key => clip[key] !== undefined).map(key => [key, clip[key]]));
                if (Array.isArray(clip.animations)) patch.animations = clip.animations;
                updates.push({ trackId: track.id, clipId: clip.id, patch });
            }
        }
    }
    return { changed: updates.length, updates };
}

/**
 * Apply the treatment.
 * @param {{tracks:Array, duration:number, aspectRatio?:string}} built from buildShortTimeline
 * @param {object} profile PLATFORM_PROFILES entry
 * @param {{words?:Array, events?:Array, plan?:{headline?:string, keywords?:string[], titleBrief?:string},
 *          scenePlan?:{title?:string, points?:string[], cta?:string, tone?:string, beats?:Array}|null,
 *          popOut?:boolean, layers?:object}} opts words/events in SHORT time (start at 0).
 *          `scenePlan` is the local transcript/visual/Motion-KB result used by
 *          Pro Finish. It can also accept a caller-supplied directed plan.
 * @returns {{tracks:Array, duration:number, aspectRatio:string, applied:string[]}}
 */
export function polishShort(built, profile, opts = {}) {
    const motionCraftReports = [];
    const recordMotionCraft = designed => {
        const report = designed?.scene?.meta?.motionCraftQA;
        if (report?.checked) motionCraftReports.push(report);
    };
    const baseLook = POLISH_LOOK[profile?.id] || POLISH_LOOK.tiktok;
    const referenceStyle = buildStyleReferencePlan(opts.referenceStyleProfile);
    const approvedCameraEnergy = opts.plan?.cameraEnergy === 'low' ? 0.78
        : opts.plan?.cameraEnergy === 'high' ? 1.2 : 1;
    const sourcePalette = Array.isArray(opts.scenePlan?.palette) ? opts.scenePlan.palette : [];
    const sourceAccent = sourcePalette.find(color => /^#[\da-f]{6}$/i.test(String(color || '')));
    const look = {
        ...baseLook,
        ...(!opts.autoCreative ? (opts.scenePlan?.tone === 'editorial' ? { recipe: 'explainer' }
            : opts.scenePlan?.tone === 'warm' ? { recipe: 'travel' }
                : opts.scenePlan?.tone === 'technology' ? { recipe: 'punchy' } : {}) : {}),
        ...(sourceAccent ? { accent: sourceAccent } : {}),
        ...(opts.scenePlan?.tone === 'warm' ? { accent: sourceAccent || '#D88A5B' }
            : opts.scenePlan?.tone === 'technology' ? { accent: sourceAccent || '#4F7FE8' }
                : opts.scenePlan?.tone === 'editorial' ? { accent: sourceAccent || '#536B8E' }
                    : opts.scenePlan?.tone === 'premium' ? { accent: sourceAccent || '#A9895B' } : {}),
        ...(referenceStyle ? {
        ...(!opts.autoCreative && referenceStyle.recipe ? { recipe: referenceStyle.recipe } : {}),
        ...(referenceStyle.titleComponent ? { titleComponent: referenceStyle.titleComponent } : {}),
        ...(referenceStyle.titlePreset ? { titlePreset: referenceStyle.titlePreset } : {}),
        ...(referenceStyle.accent ? { accent: referenceStyle.accent } : {}),
        ...(referenceStyle.textColor ? { titleColor: referenceStyle.textColor } : {}),
        ...(referenceStyle.titleStyle?.fontFamily ? { titleFont: referenceStyle.titleStyle.fontFamily } : {}),
        ...(referenceStyle.titleStyle?.color ? { titleColor: referenceStyle.titleStyle.color } : {}),
        } : {}),
    };
    // R176b: a goal that asks for the brand ("in our colours") passes the
    // project's brand kit. It wins over the platform look, the tone and a
    // reference video: it is the one look the user asked for by name.
    const brand = opts.brand ? normalizeBrand(opts.brand) : null;
    if (brand) Object.assign(look, { accent: brand.accent, titleColor: brand.text, titleFont: brand.display });
    // Auto-generated scenes own their visual direction. A platform or tone
    // recipe must not quietly choose their palette of graphic templates.
    if (opts.autoCreative) look.recipe = null;
    look.cameraEnergy = Math.max(0.2, Math.min(0.9,
        baseLook.cameraEnergy * (referenceStyle?.motionScale || 1) * approvedCameraEnergy));
    // ── R158 — which layers a short gets by default ──────────────────────────
    //
    // Keep the conservative captions + camera default for generic shorts, but
    // Reel finish opts into its designed scene suite: hook, CTA, number and
    // story graphics. Those use SceneDirector / SceneComposer, not the caption
    // animation path.
    //
    // Every layer remains explicitly switchable:
    //     polishShort(built, { layers: { title: true, cta: true } })
    // so turning the headline back on, or exposing it as a panel toggle, is a
    // one-line change rather than a rewrite of the scene wiring (R95/R102).
    //
    // `cta` is its OWN flag now. It used to ride on `want.title`, so there was
    // no way to keep a hook title without also getting a closing CTA, or to
    // drop the CTA alone. Likewise `graphics` (the auto storyboard and the
    // scene-plan timed moments) was gated on `want.title`, which meant turning
    // off the headline silently took the body graphics with it — a coupling
    // that had nothing to do with either feature.
    const want = {
        // Keep the helper's base behavior conservative. Callers that own a
        // designed finish (such as the Reel finish recipe) opt into the full
        // scene suite explicitly through opts.layers.
        title: false,
        cta: false,
        captions: true,
        camera: true,
        numbers: false,
        graphics: false,
        cuts: false,
        popOut: !!opts.popOut,
        ...(opts.layers || {}),
    };
    // If ROKA could not return a directed scene plan, keep the core short
    // finish (captions and camera) but do not silently substitute the old
    // fixed title, callout, illustration, or transition recipes.
    if (opts.autoCreative && (!opts.scenePlan || opts.scenePlan.source === 'local-fallback')) {
        Object.assign(want, { title: false, cta: false, numbers: false, graphics: false, cuts: false });
    }
    const tracks = (built?.tracks || []).map(t => ({ ...t, clips: (t.clips || []).map(c => ({ ...c })) }));
    const duration = Math.max(0.5, Number(built?.duration) || 0);
    const frame = resolveFrame(built?.aspectRatio || '9:16');
    const words = Array.isArray(opts.words) ? opts.words : [];
    const plannedEvents = (Array.isArray(opts.scenePlan?.moments) ? opts.scenePlan.moments : [])
        .map(moment => ({
            eventType: moment.kind === 'quote' ? 'PUNCHLINE_DETECTED' : moment.kind === 'stat' ? 'EMPHASIS_MOMENT' : 'REVEAL',
            timelineTime: Number(moment.start),
            confidence: 0.65,
            text: moment.text,
            source: 'transcript-scene-plan',
        }));
    // The local planner already selects transcript-grounded moments, but the
    // old camera path only read semantic events from the backend. When those
    // were unavailable it produced zero punch-ins despite having a beat plan.
    // Merge both evidence sources and deduplicate close beats for restrained,
    // purposeful framing variation across the whole Reel.
    const momentCandidates = [...(opts.events || []), ...plannedEvents]
        .filter(e => MOMENT_TYPES.has(e?.eventType) && Number(e.timelineTime) >= 0 && Number(e.timelineTime) < duration)
        .sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0) || Number(a.timelineTime) - Number(b.timelineTime));
    const moments = [];
    for (const candidate of momentCandidates) {
        if (moments.some(event => Math.abs(Number(event.timelineTime) - Number(candidate.timelineTime)) < 1.8)) continue;
        moments.push(candidate);
    }

    // Derive cadence punch-in moments from spoken words (sentence boundaries, pauses, emphasis words)
    // so camera movement is never dead or missing when vision/backend events are absent.
    if (words.length > 0) {
        for (let i = 0; i < words.length; i++) {
            const w = words[i];
            const text = String(w.word ?? w.text ?? '');
            const wStart = Number(w.start);
            if (!Number.isFinite(wStart) || wStart <= 0 || wStart >= duration) continue;
            const prev = words[i - 1];
            const isPause = prev && (wStart - Number(prev.end || prev.start)) >= 0.38;
            const isPunct = /[.!?]$/.test(text) || (prev && /[.!?]$/.test(String(prev.word ?? prev.text ?? '')));
            const isEmphasisWord = /\b(?:never|always|huge|secret|key|first|stop|real|truth|best|money|million|billion|look|watch|warning|pro|\d+)\b/i.test(text);
            if (isPause || isPunct || isEmphasisWord) {
                if (!moments.some(m => Math.abs(Number(m.timelineTime) - wStart) < 2.0)) {
                    moments.push({
                        eventType: isEmphasisWord ? 'EMPHASIS_MOMENT' : 'PUNCHLINE_DETECTED',
                        timelineTime: wStart,
                        confidence: 0.6,
                        text,
                        source: 'transcript-cadence',
                    });
                }
            }
        }
    }
    // Rhythmic fallback beats if moments are still sparse
    if (moments.length === 0 && duration >= 3.5) {
        for (let t = 2.0; t < duration - 1.2; t += 5.0) {
            moments.push({
                eventType: 'EMPHASIS_MOMENT',
                timelineTime: t,
                confidence: 0.5,
                source: 'rhythm-cadence',
            });
        }
    }
    moments.sort((a, b) => Number(a.timelineTime) - Number(b.timelineTime));
    const applied = [];
    const captionQa = { checked: false, transcriptWords: 0, captionWords: 0, coverage: 0, issues: [] };

    // 1. Hook title: a designed graphic (kicker/headline + a measured
    // accent), composed for the real frame and safe zone rather than a flat
    // text clip over a hardcoded-width underline.
    const hookDur = Math.min(Math.max(2.2, (profile?.hookSeconds || 1.5) + 1.4), Math.max(1.2, duration * 0.35));
    // The hook's ACTUAL on-screen span. `hookDur` above is the budget for ONE
    // title, which is what the hook has always been; a directed sequence of
    // two beats needs more room, and the sections below (captions, moment
    // graphics, the CTA collision check) must all key off what the hook really
    // occupies rather than recomputing the single-title formula -- otherwise a
    // stretched hook silently overlaps the captions again.
    let hookSpan = hookDur;
    // composeSceneFromBrief chooses a title band around the subject box. Use
    // timeline tracking when it exists; the old unconditional synthetic box
    // put the top of the speaker at 32% of frame height, which let tall hook
    // typography cover a real speaker's face. Matte boxes describe the full
    // person, so narrow them to a conservative head/shoulder region before
    // choosing a band. If tracking is absent, reserve the common upper-center
    // talking-head area and let the title use the lower safe band.
    const trackedSubject = subjectFromClips(
        tracks.filter(track => track.type === 'video').flatMap(track => track.clips || []),
    );
    const hookSubject = trackedSubject
        ? (() => {
            const personTop = trackedSubject.cy - trackedSubject.h / 2;
            const headHeight = Math.max(0.18, trackedSubject.h * 0.38);
            return {
                cx: trackedSubject.cx,
                cy: personTop + headHeight / 2,
                w: Math.max(0.28, trackedSubject.w * 0.72),
                h: headHeight,
            };
        })()
        : { cx: 0.5, cy: 0.34, w: 0.56, h: 0.36 };
    if (want.title) {
        // R102 -- when the AI returned a real structured plan for this short
        // (opts.scenePlan, grounded in its own transcript), the hook becomes
        // the full SceneDirector's own intro beat (plus its first point/stat
        // beat, if the hook budget has room for a second beat) instead of
        // always a single static title. SceneDirector documents its own
        // rule -- "never invent claims". Pro Finish callers provide a local
        // transcript-grounded plan when AI is unavailable, so this same
        // composition path can still produce measured motion beats without
        // making up on-screen copy.
        const scenePlan = opts.scenePlan && typeof opts.scenePlan === 'object' ? opts.scenePlan : null;

        // R103 -- PASS THE PLAN'S OWN BEATS THROUGH, do not rebuild them.
        //
        // This block used to synthesise its own beats from `scenePlan.title`
        // and `scenePlan.points[0]`, which silently discarded every other
        // field the beat carried -- including `motion`, which is where a
        // knowledge-base technique's verbs live after the route resolved them
        // (motionRoutes.cleanBeat). The result looked completely correct in
        // review and in every unit test: a designed multi-beat hook appeared,
        // the plan was consulted, nothing errored. But `beat.motion` was never
        // set, so SceneComposer.resolveLook fell back to the look's own motion
        // every single time, and the entire technique library was inert on the
        // one path that matters. Caught by test_pro_finish_chain.mjs asserting
        // the verb on the CLIP (`composed:slam-in`) rather than anywhere
        // upstream of it.
        //
        // So: when the plan has beats, those beats ARE the hook. Only the
        // closing beats are held back, because section 1b places those at the
        // end of the short rather than inside the hook window.
        const planBeats = Array.isArray(scenePlan?.beats) ? scenePlan.beats : [];
        const usable = (b) => !!(b && (
            (typeof b.text === 'string' && b.text.trim())
            || (b.kind === 'stat' && typeof b.value === 'string' && b.value.trim())
            || (b.graphic && typeof b.graphic.kind === 'string')
            || (Array.isArray(b.generatedArtwork) && b.generatedArtwork.length > 0)
            || (Array.isArray(b.generated3D?.objects) && b.generated3D.objects.length > 0)
        ));
        const openingBeats = planBeats.filter(b => b.kind !== 'cta' && b.kind !== 'outro').filter(usable);
        // Fall back to the flat title/points shape for a plan that has no
        // beats array (an older response, or the rules path).
        const flatBeats = scenePlan && openingBeats.length === 0 ? [
            { kind: 'intro', text: (scenePlan.title && String(scenePlan.title).trim()) || null },
            ...(scenePlan.points?.[0] ? [{ kind: 'point', text: String(scenePlan.points[0]).trim(), kicker: '01' }] : []),
        ].filter(usable) : [];
        // One beat unless the hook budget can actually hold two: beats share
        // `hookDur` between them, so a second beat halves the time the first
        // one is readable.
        // Two beats when the plan has two and the short can afford them.
        //
        // This used to gate on `hookDur > 3.2`, which looked reasonable and was
        // unreachable: `hookDur` tops out at `hookSeconds + 1.4`, so the
        // ceiling is 2.9s on TikTok and 2.4s on Shorts. The second beat could
        // therefore only ever appear on Reels -- a dead path on two of three
        // platforms, which is the failure class CLAUDE.md keeps counting.
        //
        // Squeezing two beats into the one-title budget is the wrong fix: at
        // ~1.2s each neither is readable. So the window stretches instead,
        // bounded so the hook can never eat half the short.
        const offered = openingBeats.length > 0 ? openingBeats : flatBeats;
        const roomForTwo = offered.length > 1 && duration >= 8;
        const introBeats = offered.slice(0, roomForTwo ? 2 : 1).map(beat => ({
            ...beat,
            // The designed-scene path must keep the same per-platform title
            // casing as the legacy title component: TikTok/Shorts are set in
            // uppercase, while Reels keeps sentence case.
            ...(look.upper && scenePlan?.source === 'local-fallback' && typeof beat.text === 'string'
                ? { text: beat.text.toUpperCase() }
                : {}),
        }));
        if (introBeats.length > 1) hookSpan = Math.min(duration * 0.45, hookDur * 1.8);

        let hookApplied = false;
        if (introBeats.length) {
            const designed = composeSceneFromBrief(
                'A punchy short-form hook: open strong and surface the single most important point.',
                {
                    plan: { beats: introBeats },
                    tone: scenePlan?.tone || 'viral',
                    duration: hookSpan,
                    aspectRatio: built?.aspectRatio || '9:16',
                    safeZone: profile?.safeZone,
                    subject: hookSubject,
                    palette: { accent: look.accent, text: look.titleColor },
                    background: scenePlan?.background || { kind: 'gradient-wash', color: look.accent, color2: sourceAccent || '#0B0F15', opacity: 0.14 },
                    fontFamily: referenceStyle?.titleStyle?.fontFamily,
                    titleComponent: referenceStyle?.titleComponent,
                    titlePreset: referenceStyle?.titlePreset,
                },
            );
            recordMotionCraft(designed);
            if (designed?.scene) {
                const { placements } = flattenScene(designed.scene);
                applyReferenceTextStyle(placements,
                    referenceStyle?.sceneDirections?.find(item => item.role === 'hook' || item.role === 'title') || referenceStyle?.titleStyle,
                    null, referenceMotionCue(referenceStyle, 'title', 0), referenceMotionCue(referenceStyle, 'background', 0));
                // `short-` prefixed ids (as the old hand-rolled clips always
                // had) are how `polish_short` finds and replaces this layer
                // on a re-run instead of stacking a second one - see
                // MediaExecutionEngine.js's `isFinishLayer`.
                let textN = 0, gfxN = 0;
                for (const p of placements) {
                    const isText = p.trackType === 'text';
                    const t = trackOf(tracks, isText ? 'text' : 'overlay', isText ? 'track-short-title' : 'track-short-graphics', isText ? 'Hook' : 'Short graphics');
                    const id = isText ? `short-hook-text-${textN++}` : `short-hook-gfx-${gfxN++}`;
                    t.clips.push({ ...p.clip, id });
                }
                if (placements.length) {
                    const direction = scenePlan?.source === 'local-fallback' ? 'local scene planner' : 'AI-directed';
                    applied.push(`hook sequence (${introBeats.length} beat${introBeats.length > 1 ? 's' : ''}, ${direction})`);
                    hookApplied = true;
                }
            }
        }

        if (!hookApplied) {
            const headlineCandidate = (opts.plan?.headline && String(opts.plan.headline).trim())
                || headlineFromText(words.slice(0, 18).map(wordOf).join(' '), { upper: look.upper });
            const headline = isUsableHook(headlineCandidate) ? headlineCandidate : null;
            if (headline) {
                const scene = composeComponentScene(look.titleComponent, look.titlePreset, {
                    title: look.upper ? headline.toUpperCase() : headline,
                    color: look.titleColor,
                    accentColor: look.accent,
                    fontFamily: look.titleFont,
                    duration: hookDur,
                    anchor: placementAvoiding(hookSubject, built?.aspectRatio || '9:16', profile?.safeZone).anchor,
                }, { aspectRatio: built?.aspectRatio || '9:16', safeZone: profile?.safeZone });
                if (scene) {
                    const { placements } = flattenScene(scene);
                    applyReferenceTextStyle(placements, referenceStyle?.titleStyle, null,
                        referenceMotionCue(referenceStyle, 'title', 0), referenceMotionCue(referenceStyle, 'background', 0));
                    let textN = 0, gfxN = 0;
                    for (const p of placements) {
                        const isText = p.trackType === 'text';
                        const t = trackOf(tracks, isText ? 'text' : 'overlay', isText ? 'track-short-title' : 'track-short-graphics', isText ? 'Hook' : 'Short graphics');
                        const id = isText ? `short-hook-text-${textN++}` : `short-hook-gfx-${gfxN++}`;
                        t.clips.push({ ...p.clip, id });
                    }
                    if (placements.length) applied.push('hook title');
                }
            }
        }
    }

    // 1b. CTA outro: a brief, designed call-to-action beat at the very end
    // of the short, when the local scene plan finds one in the transcript.
    // Nothing filled this
    // gap before: the hook title and the moment graphics in section 4 never
    // covered the close of a short. Skipped outright when the short is too
    // short to fit both the hook and a CTA without them overlapping.
    // Prefer the planner's closing beat, with its selected motion technique,
    // over a beat synthesised from `scenePlan.cta`.
    const planCtaBeat = (Array.isArray(opts.scenePlan?.beats) ? opts.scenePlan.beats : [])
        .find(b => (b?.kind === 'cta' || b?.kind === 'outro') && typeof b.text === 'string' && b.text.trim());
    const ctaBeat = planCtaBeat
        || (opts.scenePlan?.cta ? { kind: 'cta', text: String(opts.scenePlan.cta).trim() } : null);
    if (want.cta && ctaBeat) {
        const ctaDur = Math.max(1.2, Math.min(2.2, duration * 0.12));
        const ctaStart = Math.max(0, duration - ctaDur);
        if (ctaStart > hookSpan + 0.2) {
            const designed = composeSceneFromBrief(
                'A short, direct call to action to close a short-form video.',
                {
                    plan: { beats: [ctaBeat] },
                    tone: opts.scenePlan?.tone || 'viral',
                    duration: ctaDur,
                    aspectRatio: built?.aspectRatio || '9:16',
                    safeZone: profile?.safeZone,
                    subject: hookSubject,
                    palette: { accent: look.accent, text: look.titleColor },
                    background: { kind: 'gradient-wash', color: look.accent, color2: sourceAccent || '#0B0F15', opacity: 0.14 },
                },
            );
            recordMotionCraft(designed);
            if (designed?.scene) {
                const { placements } = flattenScene(designed.scene, { startOffset: ctaStart });
                let textN = 0, gfxN = 0;
                for (const p of placements) {
                    const isText = p.trackType === 'text';
                    const t = trackOf(tracks, isText ? 'text' : 'overlay', isText ? 'track-short-cta' : 'track-short-graphics', isText ? 'CTA' : 'Short graphics');
                    const id = isText ? `short-cta-text-${textN++}` : `short-cta-gfx-${gfxN++}`;
                    t.clips.push({ ...p.clip, id });
                }
                if (placements.length) applied.push('cta outro');
            }
        }
    }

    // 2. Captions: platform pack, safe zone, key words.
    // If the main edit was never captioned first (the common case for a
    // short pulled straight from raw footage), there is nothing here to
    // restyle -- this used to silently do nothing, which is the "captions
    // aren't allowed" symptom. Generate lines from the word-level transcript
    // (the same grouping the main editor's "Add captions" command uses,
    // motion/CaptionModel.js's groupWordsIntoSegments) before styling, so a
    // short always gets captions when a transcript is available, and only
    // stays silent when there is truly no speech to caption.
    const captionPack = referenceStyle?.captionPack || profile?.captionPack;
    if (want.captions && captionPack) {
        const packFields = stylePackToClipFields(captionPack) || {};
        const baseFields = {
            ...packFields,
            ...(opts.captionStyle || {}),
            // A targeted finish override (for example, Shorts typography)
            // must keep the pack identity, casing and animation settings.
            captionStyle: { ...(packFields.captionStyle || {}), ...(opts.captionStyle?.captionStyle || {}) },
        };
        const requestedHighlight = opts.captionStyle?.captionStyle?.wordHighlight;
        const referenceHighlight = referenceStyle?.captionStyle?.wordHighlight;
        const explicitHighlight = requestedHighlight?.mode && requestedHighlight.mode !== 'none'
            ? requestedHighlight
            : referenceHighlight?.mode && referenceHighlight.mode !== 'none' ? referenceHighlight : null;
        if (baseFields.captionStyle) {
            baseFields.captionStyle = {
                ...baseFields.captionStyle,
                wordHighlight: explicitHighlight || { mode: 'none', scale: 1 },
            };
        }
        const fields = referenceStyle ? {
            ...baseFields,
            ...(referenceStyle.captionStyle?.fontFamily ? { fontFamily: referenceStyle.captionStyle.fontFamily } : {}),
            ...(referenceStyle.captionStyle?.fontWeight ? { fontWeight: referenceStyle.captionStyle.fontWeight } : {}),
            ...((referenceStyle.captionStyle?.color || referenceStyle.captionTextColor || referenceStyle.textColor)
                ? { color: referenceStyle.captionStyle?.color || referenceStyle.captionTextColor || referenceStyle.textColor } : {}),
            captionStyle: {
                ...(baseFields.captionStyle || {}),
                ...(referenceStyle.captionStyle?.animationIn ? { animationPreset: referenceStyle.captionStyle.animationIn } : {}),
                ...(referenceHighlight && referenceHighlight.mode !== 'none' ? { wordHighlight: referenceHighlight } : {}),
            },
        } : baseFields;
        const paletteAccent = brand?.accent || referenceStyle?.accent || sourceAccent || look.accent;
        if (paletteAccent && fields.captionStyle?.wordHighlight) {
            fields.captionStyle = {
                ...fields.captionStyle,
                wordHighlight: { ...fields.captionStyle.wordHighlight, color: paletteAccent },
            };
        }
        const captionClips = [];
        for (const t of tracks) {
            if (t.type !== 'text' || t.id === 'track-short-title') continue;
            for (const c of t.clips) {
                const isCaption = (Array.isArray(c.words) && c.words.length > 0) || String(c.clipId || c.id || '').startsWith('caption-') || c.style === 'subtitle';
                if (isCaption) captionClips.push(c);
            }
        }

        let generated = 0;
        if (captionClips.length === 0 && words.length > 0) {
            // Keep short-form captions scannable: a short spoken phrase is
            // grouped by both word count and rendered character length.
            const segments = groupWordsIntoSegments(words, 4, 0.4, { maxChars: 32 }).filter(seg => (seg.start || 0) < duration);
            if (segments.length) {
                // `short-` prefixed, like the hook title, so a re-run of
                // polish_short on the main edit replaces this batch instead
                // of stacking a second one (MediaExecutionEngine's
                // isFinishLayer).
                const capTrack = trackOf(tracks, 'text', 'track-short-captions', 'Captions');
                segments.forEach((seg, i) => {
                    const nextStart = segments[i + 1]?.start;
                    const clampedEnd = nextStart != null ? Math.min(seg.end || 0, nextStart) : (seg.end || 0);
                    const segDuration = Math.max(0.3, Math.min(duration - (seg.start || 0), clampedEnd - (seg.start || 0)));
                    if (segDuration <= 0) return;
                    const clip = {
                        id: `short-caption-${i}`,
                        clipId: `short-caption-${i}`,
                        type: 'text',
                        name: seg.text,
                        content: seg.text,
                        position: 'bottom',
                        style: 'subtitle',
                        textAlign: 'center',
                        animation: 'none',
                        words: seg.words,
                        start: seg.start || 0,
                        duration: segDuration,
                        sourceDuration: segDuration,
                    };
                    capTrack.clips.push(clip);
                    captionClips.push(clip);
                    generated += 1;
                });
            }
        }

        // The hook title (section 1) and these captions are two
        // independently-designed full-screen text layers with no shared
        // layout pass between them. When a caption's time range falls inside
        // the hook's, keep it clear of the hook's vertical space instead of
        // both landing in the same region of the frame -- this is what
        // produced visibly overlapping text (hook headline + word-highlight
        // caption stacked on screen) for the opening seconds of a short.
        // hookSpan, not a third copy of the budget formula: a directed
        // two-beat hook runs longer than one title, and a caption keyed off
        // the old formula would start overlapping it partway through.
        const hookDurForCaptions = want.title ? hookSpan : 0;
        // Below the safe-zone top margin the hook occupies, clamped so it
        // never pushes past the bottom safe zone either.
        const belowHookY = Math.min(100 - (profile?.safeZone?.bottom || 0.3) * 100, Math.max(profile.captionY, 38));

        let styled = 0;
        for (const c of captionClips) {
            const overlapsHook = hookDurForCaptions > 0 && (Number(c.start) || 0) < hookDurForCaptions;
            const refX = referenceStyle?.captionStyle?.x;
            const refY = referenceStyle?.captionStyle?.y;
            const savedX = opts.captionStyle?.x == null ? NaN : Number(opts.captionStyle.x);
            const savedY = opts.captionStyle?.y == null ? NaN : Number(opts.captionStyle.y);
            Object.assign(c, fields, {
                x: Number.isFinite(refX) ? refX : Number.isFinite(savedX) ? savedX : 50,
                y: overlapsHook ? Math.max(belowHookY, Number.isFinite(refY) ? refY : Number.isFinite(savedY) ? savedY : belowHookY)
                    : Number.isFinite(refY) ? refY : Number.isFinite(savedY) ? savedY : profile.captionY,
            });
            const captionProgress = duration > 0 ? Math.max(0, Math.min(1, (Number(c.start) || 0) / duration)) : 0;
            const captionCue = referenceMotionCue(referenceStyle, 'caption', captionProgress);
            applyReferenceTextStyle([{ trackType: 'text', clip: c }], referenceStyle?.captionStyle, null, captionCue);
            // A caption running long (more than ~4 words) renders as 2+ lines
            // at the pack's base size and can grow tall enough to reach back
            // up into the hook's space even after the Y offset above -- scale
            // the font down a bit for those instead of just moving the anchor.
            const wordCount = String(c.content || '').trim().split(/\s+/).filter(Boolean).length;
            if (wordCount > 4 && Number.isFinite(Number(fields.fontSize))) {
                c.fontSize = Math.round(Number(fields.fontSize) * (wordCount > 7 ? 0.72 : 0.85));
            }
            const captionText = String(c.content || '').trim();
            const baseCaptionSize = Number(c.fontSize) || Number(fields.fontSize) || 40;
            const captionFit = fitTextToBox(captionText, { maxWidth: frame.w * 0.76, maxHeight: frame.h * 0.12 }, {
                initialFontSize: baseCaptionSize,
                minFontSize: Math.min(28, baseCaptionSize),
                fontFamily: c.fontFamily || fields.fontFamily || 'Inter',
                fontWeight: c.fontWeight || fields.fontWeight || 'normal',
                lineHeight: 1.12,
                allowWrap: true,
            });
            if (captionFit.width > frame.w * 0.76 + 1 || captionFit.height > frame.h * 0.12 + 1) {
                captionQa.issues.push({ clipId: c.id, code: 'caption-overflow' });
            } else {
                c.fontSize = Math.min(baseCaptionSize, captionFit.fontSize);
                if (!Array.isArray(c.words) || c.words.length === 0) c.content = captionFit.lines.join('\n');
            }
            const wordCountForCoverage = Array.isArray(c.words) && c.words.length
                ? c.words.length : captionText.split(/\s+/).filter(Boolean).length;
            captionQa.captionWords += wordCountForCoverage;
            if (Number(c.y) > 100 - (Number(profile?.safeZone?.bottom) || 0.08) * 100) {
                captionQa.issues.push({ clipId: c.id, code: 'caption-safe-zone' });
            }
            const idx = emphasisIndices(c.content, opts.plan?.keywords);
            if (idx.length) c.emphasis = { indices: idx, source: 'auto' };
            styled += 1;
        }
        captionQa.checked = true;
        captionQa.transcriptWords = words.filter(w => Number(w.start) < duration).length;
        captionQa.coverage = captionQa.transcriptWords > 0
            ? Math.min(1, captionQa.captionWords / captionQa.transcriptWords) : 0;
        if (captionQa.transcriptWords > 0 && captionClips.length === 0) captionQa.issues.push({ code: 'captions-missing' });
        if (styled) applied.push(generated ? `captions (${styled}, generated from the transcript)` : `captions (${styled})`);
    }

    // 3. Camera: hybrid slow subtle push per shot + dynamic punch on high-energy & cadence moments
    if (want.camera) {
        let moved = 0;
        let punchesCount = 0;
        for (const t of tracks) {
            if (t.type !== 'video') continue;
            for (const c of t.clips) {
                // A video track can contain stills and normalized montage
                // segments as well as raw `video` clips. Those are visual
                // shots too; only skip explicitly non-visual entries.
                const clipType = String(c.type || c.mediaType || '').toLowerCase();
                if (clipType && !['video', 'image', 'segment', 'footage'].includes(clipType)) continue;
                // Stacked two-speaker split (DuoSplit.js): this clip is hidden
                // under two static halves, a move on it would never show.
                if (c.duoSplit) continue;
                const d = Number(c.duration) || 0;
                // Floor at 0.3s for motion application
                if (d < 0.3) continue;
                // Keep the push visible on the short montage segments Auto
                // creates after cleanup. Scaling energy by segment duration
                // made sub-second shots nearly static, while the motion engine
                // already bounds each animation to its clip duration.
                const beats = [{ verb: 'push-in', at: 0, duration: d, energy: Math.max(0.42, Math.min(0.9, look.cameraEnergy * 0.72)) }];
                // Keep one deliberate emphasis punch per shot. Previously
                // every transcript cadence beat became a separate animation
                // on the same clip, stacking several moves and making the
                // framing jitter. The base push remains the shot's continuous
                // move; the strongest in-shot beat gets one short accent.
                const punch = moments
                    .map(m => ({ m, at: Number(m.timelineTime) - (Number(c.start) || 0) }))
                    .filter(({ at }) => at >= 0.1 && at < d - 0.25)
                    .sort((a, b) => Number(b.m.confidence || 0) - Number(a.m.confidence || 0)
                        || Number(a.at) - Number(b.at))[0];
                if (punch) {
                    beats.push({ verb: 'punch', at: punch.at, duration: Math.min(0.38, Math.max(0.24, d * 0.22)), energy: Math.min(0.72, look.cameraEnergy * 0.9) });
                    punchesCount += 1;
                }
                const { animations } = composeMotion({ beats }, { duration: d, kind: 'video' });
                if (animations.length) { c.animations = [...(c.animations || []).filter(a => a?.source !== COMPOSED), ...animations]; moved += 1; }
            }
        }
        if (moved) applied.push(`camera moves (${moved} shot${moved === 1 ? '' : 's'}, ${punchesCount} punch-in${punchesCount === 1 ? '' : 's'})`);
    }

    // Feed a full transcript storyboard through the same composed template
    // catalog used by the manual storyboard command. It replaces the former
    // one-off stat/phrase callouts when it has usable beats.
    const storyboardStyle = referenceStyle || {
        ...(opts.scenePlan?.tone ? { visualTone: opts.scenePlan.tone } : {}),
        ...(sourceAccent ? { accent: sourceAccent } : {}),
        graphicsDensity: opts.scenePlan?.tone === 'editorial' || opts.scenePlan?.tone === 'warm' ? 'sparse' : 'balanced',
    };
    const storyboardGraphics = want.graphics ? addAutoStoryboard(tracks, {
        words, events: opts.events, scenePlan: opts.scenePlan, duration, aspectRatio: built?.aspectRatio || '9:16', hookSpan, profile, style: storyboardStyle,
        assets: opts.assets,
    }) : 0;
    // Graphics kept only because the layout check could not fit them do not count
    // as covering the short, so the number / moment fallbacks below still run.
    const storyboardFitted = Math.max(0, (storyboardGraphics?.placed || 0) - (storyboardGraphics?.needsReview || 0));
    if (storyboardGraphics?.placed) applied.push(`storyboard scenes (${storyboardGraphics.placed})`);

    // 4. Moment graphics: a spoken number, or another strong beat in the
    // body of the short, gets a designed StatCallout -- the SAME scene
    // engine (R93-95, composeComponentScene + flattenScene) the hook title
    // above already uses, instead of a flat hand-rolled TemplateGraphics
    // node. Before R101 only spoken numbers got a graphic at all, and the
    // hook title was the ONLY place the designed scene engine showed up in a
    // short; Marc asked for the engine to carry the whole short, not just
    // its opening couple of seconds.
    if (want.numbers && !storyboardFitted && !opts.autoCreative) {
        const hookEnd = want.title ? hookSpan : 0;
        const nums = spokenNumbers(words).filter(n => n.t > 0.3 && n.t < duration - 1);
        let momentTextN = 0, momentGfxN = 0, momentsCount = 0;
        const pushCallout = (scene, atStart) => {
            if (!scene) return;
            const { placements } = flattenScene(scene, { startOffset: atStart });
            if (!placements.length) return;
            for (const p of placements) {
                const isText = p.trackType === 'text';
                const t = trackOf(tracks, isText ? 'text' : 'overlay', isText ? 'track-short-moments' : 'track-short-graphics', isText ? 'Moments' : 'Short graphics');
                const id = isText ? `short-moment-text-${momentTextN++}` : `short-moment-gfx-${momentGfxN++}`;
                t.clips.push({ ...p.clip, id });
            }
            momentsCount += 1;
        };
        nums.forEach(n => {
            const scene = composeComponentScene('StatCallout', 'metric-callout', {
                value: n.text, label: look.upper ? 'JUST SAID' : 'just said', color: look.accent,
                duration: Math.min(1.6, duration - n.t),
            }, { aspectRatio: built?.aspectRatio || '9:16', safeZone: profile?.safeZone });
            pushCallout(scene, Math.max(0, n.t - 0.1));
        });
        // The body of the short still deserves its own graphic beats, not
        // only the hook: up to two more REVEAL/PUNCHLINE/EMPHASIS moments
        // (clear of the hook, and clear of a number already shown) get a
        // short phrase callout.
        const phraseMoments = moments.filter(m => {
            const t = Number(m.timelineTime);
            if (!(t > hookEnd + 0.4 && t < duration - 1)) return false;
            return !nums.some(n => Math.abs(n.t - t) < 2.5);
        });
        phraseMoments.slice(0, 2).forEach(m => {
            const t = Number(m.timelineTime);
            const phrase = phraseFromWords(words, t, { upper: look.upper });
            if (!phrase) return;
            const scene = composeComponentScene('StatCallout', 'metric-callout', {
                value: phrase, label: momentLabel(m.eventType, look.upper), color: look.accent,
                duration: Math.max(0.5, Math.min(1.6, duration - t - 0.1)),
            }, { aspectRatio: built?.aspectRatio || '9:16', safeZone: profile?.safeZone });
            pushCallout(scene, Math.max(0, t - 0.3));
        });
        if (momentsCount) applied.push(`moment graphics (${momentsCount})`);
    }

    // The local planner schedules transcript-led scenes
    // across the body of the short. Keep them tied to their spoken words,
    // avoid number/reveal callouts already placed above, and use the same
    // scene director so each beat gets coordinated text, graphic accents,
    // safe placement, and motion.
    if (!storyboardFitted && want.graphics && Array.isArray(opts.scenePlan?.timedMoments)) {
        let textN = 0, gfxN = 0, count = 0;
        const naturalSceneCap = Math.max(1, Math.min(5, Math.floor(duration / 7)));
        const maxTimedScenes = referenceStyle
            ? Math.min(naturalSceneCap, referenceStyle.graphicsMax)
            : naturalSceneCap;
        const timed = opts.scenePlan.timedMoments
            .filter(m => m && ((typeof m.text === 'string' && m.text.trim()) || (m.kind === 'stat' && m.value) || (m.graphic && typeof m.graphic.kind === 'string')))
            .filter(m => Number(m.start) >= (want.title ? hookSpan : 0) + 0.4 && Number(m.start) < duration - 1)
            .filter(m => !spokenNumbers(words).some(n => Math.abs(n.t - Number(m.start)) < 2.2))
            .filter(m => !moments.some(event => Math.abs(Number(event.timelineTime) - Number(m.start)) < 1.8))
            .sort((a, b) => Number(a.start) - Number(b.start))
            .slice(0, maxTimedScenes);
        for (const moment of timed) {
            const at = Math.max(0, Math.min(duration - 0.5, Number(moment.start) || 0));
            const sceneDuration = Math.max(0.8, Math.min(1.8, duration - at));
            const sceneDirection = referenceStyle?.sceneDirections?.filter(item => item.role === 'graphic' || item.role === 'title')?.[count + 1];
            const motionCue = referenceMotionCue(referenceStyle, 'graphic', duration > 0 ? at / duration : 0);
            const momentKind = ['quote', 'stat'].includes(moment.kind) ? moment.kind : 'point';
            const designedBeat = {
                kind: momentKind,
                ...(moment.text ? { text: moment.text } : {}),
                ...(moment.value ? { value: moment.value } : {}),
                ...(moment.label ? { label: moment.label } : {}),
                ...(moment.kicker ? { kicker: moment.kicker } : {}),
                ...(moment.technique ? { technique: moment.technique } : {}),
                ...(moment.motion ? { motion: moment.motion } : {}),
                ...(moment.graphic ? { graphic: moment.graphic } : {}),
                ...(moment.visual ? { visual: moment.visual } : {}),
                ...(moment.direction ? { direction: moment.direction } : {}),
                ...(moment.placement ? { placement: moment.placement } : {}),
                ...(moment.spatial ? { spatial: moment.spatial } : {}),
                ...(moment.vector ? { vector: moment.vector } : {}),
                ...(Array.isArray(moment.generatedArtwork) ? { generatedArtwork: moment.generatedArtwork } : {}),
                ...(moment.generated3D ? { generated3D: moment.generated3D } : {}),
                ...(moment.motionPath ? { motionPath: moment.motionPath } : {}),
                ...(moment.runs ? { runs: moment.runs } : {}),
                ...(moment.palette ? { palette: moment.palette } : {}),
                ...(moment.particles ? { particles: moment.particles } : {}),
                ...(moment.leaderLine ? { leaderLine: moment.leaderLine } : {}),
                ...(moment.mockup ? { mockup: moment.mockup } : {}),
                ...(moment.kineticBadge ? { kineticBadge: moment.kineticBadge } : {}),
                ...(moment.atmosphere ? { atmosphere: moment.atmosphere } : {}),
                ...(moment.textPath ? { textPath: moment.textPath } : {}),
                ...(moment.charAnim ? { charAnim: moment.charAnim } : {}),
                ...(moment.effects ? { effects: moment.effects } : {}),
                ...(moment.cadence ? { cadence: moment.cadence } : {}),
                ...(moment.camera ? { camera: moment.camera } : {}),
                ...(moment.expressions ? { expressions: moment.expressions } : {}),
            };
            const designed = composeSceneFromBrief('A concise transcript-grounded supporting graphic for a short-form video.', {
                plan: { beats: [designedBeat] },
                tone: opts.scenePlan?.tone || 'viral',
                duration: sceneDuration,
                aspectRatio: built?.aspectRatio || '9:16',
                safeZone: profile?.safeZone,
                subject: hookSubject,
                palette: { accent: look.accent, text: look.titleColor },
                fontFamily: sceneDirection?.fontFamily || referenceStyle?.titleStyle?.fontFamily,
            });
            recordMotionCraft(designed);
            if (!designed?.scene) continue;
            const { placements } = flattenScene(designed.scene, { startOffset: at });
            applyReferenceTextStyle(placements, sceneDirection || referenceStyle?.titleStyle, null, motionCue,
                referenceMotionCue(referenceStyle, 'background', duration > 0 ? at / duration : 0));
            for (const p of placements) {
                const isText = p.trackType === 'text';
                const t = trackOf(tracks, isText ? 'text' : 'overlay', isText ? 'track-short-moments' : 'track-short-graphics', isText ? 'Moments' : 'Short graphics');
                const id = isText ? `short-timed-text-${textN++}` : `short-timed-gfx-${gfxN++}`;
                t.clips.push({ ...p.clip, id });
            }
            if (placements.length) count += 1;
        }
        if (count) applied.push(`timed story graphics (${count})`);
    }

    // 4b. Contextual vector illustrations. Only add an icon when the scene
    // text names a subject supported by the vector library; avoid generic
    // decorative icons that would add noise without explaining the beat.
    if (!storyboardFitted && want.graphics && Array.isArray(opts.scenePlan?.timedMoments)) {
        const treatment = profile?.id === 'tiktok' ? 'burst' : 'badge';
        const background = treatment === 'burst' ? 'radial-burst' : 'gradient-orb';
        const accent = look.accent;
        const picks = [];
        for (const moment of opts.scenePlan.timedMoments) {
            const at = Number(moment?.start);
            if (!Number.isFinite(at) || at < hookSpan + 0.4 || at >= duration - 0.8) continue;
            // A transcript-authored scene already explains this moment; do not
            // stack a second heuristic icon over the original composition.
            if ((Array.isArray(moment.generatedArtwork) && moment.generatedArtwork.length)
                || (Array.isArray(moment.generated3D?.objects) && moment.generated3D.objects.length)) continue;
            const icon = iconFromText(moment.text);
            if (!icon || picks.some(item => item.icon === icon || Math.abs(item.start - at) < 5)) continue;
            if (!VECTOR_ILLUSTRATIONS.some(item => item.icon === icon && item.treatment === treatment)) continue;
            picks.push({ icon, start: at });
            if (picks.length >= 3) break;
        }
        if (picks.length) {
            const track = trackOf(tracks, 'overlay', 'track-short-illustrations', 'Illustrations');
            picks.forEach((item, index) => {
                const params = { icon: item.icon, treatment, background, accent };
                const size = templateSize('icon', params);
                const clip = {
                    id: `short-illustration-${index}`,
                    type: 'template', name: `${item.icon} illustration`,
                    template: { kind: 'icon', params },
                    metadata: { resolution: { w: size.w, h: size.h } },
                    start: item.start, duration: Math.min(2.2, duration - item.start),
                    x: index % 2 ? 18 : 82, y: 24, scale: 1, rotation: 0, opacity: 1,
                };
                Object.assign(clip, applyPresetToClip(clip, 'stkr-float-up', { intensity: 0.42 }));
                track.clips.push(clip);
            });
            applied.push(`contextual vector illustrations (${picks.length})`);
        }
    }

    // Transitions are user-directed. A style or cleanup recipe must not add them implicitly.
    if (want.cuts && opts.transitionsRequested === true) {
        const recipe = STYLE_RECIPES[look.recipe];
        const base = tracks.find(t => t.type === 'video' && t.clips.length > 1);
        if (recipe && base) {
            const picked = pickTransitionCuts(base.clips, recipe);
            const sortedClips = [...base.clips].sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
            const last = sortedClips[sortedClips.length - 1];
            const hasOverlayCutawayAt = (time) => tracks.some(t => t.type === 'overlay' && (t.clips || []).some(oc =>
                Math.abs((Number(oc.start) || 0) - time) < 0.35 || Math.abs(((Number(oc.start) || 0) + (Number(oc.duration) || 0)) - time) < 0.35
            ));
            let n = 0;
            picked.forEach((clipId, i) => {
                const clipIdx = sortedClips.findIndex(c => c.id === clipId);
                if (clipIdx < 0 || clipIdx >= sortedClips.length - 1) return;
                const clip = sortedClips[clipIdx];
                const next = sortedClips[clipIdx + 1];
                if (!clip || clip === last) return;

                // Restrict transitions to genuine scene boundaries or b-roll cutaways
                const cutTime = (Number(clip.start) || 0) + (Number(clip.duration) || 0);
                const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
                const srcEnd = (Number(clip.offset) || 0) + (Number(clip.duration) || 0) * speed;
                const nextOffset = Number(next.offset) || 0;
                const isSceneShift = (clip.assetId || null) !== (next.assetId || null)
                    || nextOffset < srcEnd - 0.05
                    || (nextOffset - srcEnd) > 10
                    || hasOverlayCutawayAt(cutTime);
                if (!isSceneShift) return; // Keep conversational jump-cuts clean

                const tr = recipeTransitionForCut(recipe, i);
                const cutProgress = duration > 0 ? cutTime / duration : 0;
                const transitionCue = referenceMotionCue(referenceStyle, 'transition', cutProgress);
                const referenceTransition = transitionCue?.transitionAfter
                    || referenceStyle?.transitionTypes?.[i % Math.max(1, referenceStyle.transitionTypes.length)];
                if (tr && referenceTransition) tr.type = referenceTransition;
                if (tr) { clip.transition = { type: tr.type, duration: tr.duration || TRANSITION_DEFAULT_DURATION[tr.type] }; n += 1; }
            });
            if (n) applied.push(`transitions (${n})`);
        }
    }

    // 6. Speaker pop-out (needs a mask on the clip)
    if (want.popOut) {
        let popped = 0;
        for (const t of tracks) {
            if (t.type !== 'video') continue;
            for (const c of t.clips) {
                if (!(c.layerMask?.maskAssetPath || c.layerMask?.maskAssetUrl)) continue;
                // A successful mask file can still contain no detected
                // person. Do not call that a speaker pop-out or dim the
                // entire frame in that case.
                if (Array.isArray(c.layerMask.bboxTrack) && c.layerMask.bboxTrack.length === 0) continue;
                c.layerTarget = 'background';
                c.layerMask = { ...c.layerMask, settings: normalizeMatte({ ...(c.layerMask.settings || {}), mode: 'dim', dim: 0.4, blur: 14, feather: 5 }) };
                popped += 1;
            }
        }
        if (popped) applied.push('speaker pop-out');
    }

    const finishQa = repairGeneratedTitleLayout(tracks, built?.aspectRatio || '9:16', profile?.safeZone);
    if (finishQa.repairs.length) applied.push(`title layout repaired (${finishQa.repairs.length})`);
    const storyboardQuality = storyboardGraphics && typeof storyboardGraphics === 'object'
        ? storyboardGraphics
        : { planned: 0, placed: 0, rejected: 0, density: 0 };

    return {
        tracks,
        duration,
        aspectRatio: built?.aspectRatio || '9:16',
        applied,
        quality: {
            checked: true,
            repairs: finishQa.repairs,
            issues: finishQa.issues,
            captions: captionQa,
            storyboard: {
                planned: storyboardQuality.planned,
                placed: storyboardQuality.placed,
                rejected: storyboardQuality.rejected,
                density: storyboardQuality.density,
            },
            motionCraft: {
                checked: true,
                scenes: motionCraftReports.length,
                score: motionCraftReports.length
                    ? Math.round(motionCraftReports.reduce((sum, report) => sum + (Number(report.score) || 0), 0) / motionCraftReports.length)
                    : null,
                findings: motionCraftReports.flatMap(report => report.findings || []).slice(0, 20),
            },
        },
    };
}

/**
 * Render-time preparation for generated title cards. Composed scene clips are
 * already safe-zone placed, but the final text string can still exceed the
 * available width once it is flattened into an ordinary timeline clip. Fit
 * the actual flattened copy here so preview and export receive the same
 * corrected text, font size, and line breaks.
 */
export function repairGeneratedTitleLayout(tracks, aspectRatio = '9:16', safeZone = null) {
    const frame = resolveFrame(aspectRatio);
    const maxWidth = frame.w * 0.82;
    const maxHeight = frame.h * 0.2;
    const repairs = [];
    const issues = [];
    const captions = (tracks || []).filter(track => track?.type === 'text')
        .flatMap(track => track.clips || [])
        .filter(clip => String(clip?.id || '').startsWith('short-caption-'));

    for (const track of tracks || []) {
        if (track?.type !== 'text') continue;
        const isGeneratedTitleTrack = /^(hook|cta)$/i.test(String(track.name || ''))
            || String(track.id || '').includes('short-title')
            || String(track.id || '').includes('short-cta');
        if (!isGeneratedTitleTrack) continue;

        for (const clip of track.clips || []) {
            const raw = String(clip?.content || '').trim();
            if (!raw || !(Number(clip.fontSize) > 0)) continue;
            const initialSize = Number(clip.fontSize);
            const fit = fitTextToBox(raw, { maxWidth, maxHeight }, {
                initialFontSize: initialSize,
                minFontSize: Math.min(40, initialSize),
                fontFamily: clip.fontFamily || 'Inter',
                fontWeight: clip.fontWeight || 'normal',
                lineHeight: 1.08,
                allowWrap: true,
            });

            if (fit.width > maxWidth + 1 || fit.height > maxHeight + 1) {
                issues.push({ clipId: clip.id, code: 'title-overflow', text: raw });
                continue;
            }

            const fittedContent = fit.lines.join('\n');
            const titleHeightPct = fit.height / frame.h * 100;
            const minY = (Number(safeZone?.top) || 0) * 100 + 3;
            // `y` is the top edge of the overlay box. Reserve the measured
            // title height as well as the platform bottom margin or a tall,
            // wrapped headline can still extend into the UI safe zone.
            let maxY = Math.max(minY, 100 - (Number(safeZone?.bottom) || 0) * 100 - titleHeightPct - 3);
            // A title that avoids the platform chrome can still sit directly
            // on top of generated captions. Keep a real vertical gap whenever
            // the two layers overlap in time; portrait captions are commonly
            // near 70%, so a lower-band hook must move up to make room.
            for (const caption of captions) {
                const titleStart = Number(clip.start) || 0;
                const captionStart = Number(caption.start) || 0;
                const titleEnd = titleStart + (Number(clip.duration) || 0);
                const captionEnd = captionStart + (Number(caption.duration) || 0);
                if (titleEnd <= captionStart || captionEnd <= titleStart) continue;
                const captionY = Number(caption.y);
                if (!Number.isFinite(captionY)) continue;
                const captionHeightPct = Math.max(2, (Number(caption.fontSize) || frame.h * 0.044) * 1.35 / frame.h * 100);
                maxY = Math.min(maxY, captionY - captionHeightPct - titleHeightPct - 2);
            }
            maxY = Math.max(minY, maxY);
            const oldY = Number(clip.y);
            const fittedY = Number.isFinite(oldY) ? Math.max(minY, Math.min(maxY, oldY)) : oldY;
            const changed = Math.abs(fit.fontSize - initialSize) >= 1
                || fittedContent !== raw
                || (Number.isFinite(oldY) && Math.abs(fittedY - oldY) >= 0.01);
            if (!changed) continue;

            clip.content = fittedContent;
            clip.fontSize = fit.fontSize;
            if (Number.isFinite(fittedY)) clip.y = fittedY;
            repairs.push({
                clipId: clip.id,
                fromFontSize: initialSize,
                toFontSize: fit.fontSize,
                ...(Number.isFinite(oldY) && Number.isFinite(fittedY) && Math.abs(fittedY - oldY) >= 0.01 ? { fromY: oldY, toY: fittedY } : {}),
                lines: fit.lines.length,
            });
        }
    }

    return { repairs, issues };
}

/** Words and moment events moved into short time (0 = the short's start). */
export function shiftToShort(list, start, end, key = 'start') {
    const round4 = n => Math.round(n * 10000) / 10000;
    return (Array.isArray(list) ? list : [])
        .filter(x => Number(x?.[key]) >= start && Number(x?.[key]) < end)
        .map(x => ({
            ...x,
            [key]: round4(Number(x[key]) - start),
            ...(key === 'start' && Number.isFinite(Number(x.end)) ? { end: round4(Number(x.end) - start) } : {}),
        }));
}

export default { POLISH_LOOK, headlineFromText, fallbackShortScenePlan, buildHybridScenePlan, spokenNumbers, emphasisIndices, phraseFromWords, repairGeneratedTitleLayout, polishShort, shiftToShort };
