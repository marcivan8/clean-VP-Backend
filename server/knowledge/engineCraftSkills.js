'use strict';

/**
 * Compact, VIBED-native craft skills adapted from MIT-licensed public
 * references. These are prompt-building helpers, not executable plugins: every
 * instruction is constrained to the operation schemas each engine supports.
 * Sources and attribution: .agents/skills/vibed-motion-craft/SKILL.md and
 * .agents/skills/vibed-design-craft/SKILL.md.
 */

const MOTION_SKILL_VERSION = '1.0.0';
const DESIGN_SKILL_VERSION = '1.0.0';

function clip(value, max = 600) {
    return String(value || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);
}

function buildMotionCraftSkill({ brief = '', transcript = '', platform = '', tone = '', editingStyle = '' } = {}) {
    const context = [
        platform && `Platform: ${clip(platform, 80)}`,
        tone && `Tone: ${clip(tone, 100)}`,
        editingStyle && `Editing style: ${clip(editingStyle, 80)}`,
        brief && `Intent: ${clip(brief, 300)}`,
        transcript && `Transcript context: ${clip(transcript, 420)}`,
    ].filter(Boolean).join('\n');
    return [
        `--- VIBED Motion Craft Skill v${MOTION_SKILL_VERSION} ---`,
        'Direct a designed sequence, not a collection of effects. First identify the message, emotional turn, and one focal element for each beat.',
        'Use one coherent motion language across the sequence: a shared easing family, brief-appropriate intensity, intentional timing, and a small number of complementary transitions. Create hierarchy with primary motion, then quieter supporting motion; keep ambient motion slow and sparse.',
        'Give important elements a clear entrance, readable hold, and purposeful exit. Stagger related elements only when order helps comprehension. Land emphasis on a meaningful word, reveal, or story turn; leave unimportant layers still.',
        'Use negative space and platform safe areas. Keep motion and graphic detail away from faces, hands, and important footage. Make each scene composition distinct while maintaining consistent type, palette, and rhythm.',
        'Select only components, presets, verbs, properties, effects, and background kinds explicitly present in the supplied VIBED catalogs/schema. Never invent unsupported renderer features. Prefer a few high-quality choices over filling every available capability.',
        'Respect transcript facts and timing. Captions must remain faithful to spoken words; designed headlines may summarize but must not replace, duplicate, or contradict captions. If no transcript evidence supports a claim, omit it.',
        context,
    ].filter(Boolean).join('\n');
}

function buildDesignCraftSkill({ format = {}, brief = '', brandKit = null, mode = 'build' } = {}) {
    const width = Math.max(1, Math.min(4000, Number(format?.w) || 1280));
    const height = Math.max(1, Math.min(4000, Number(format?.h) || 720));
    const brand = brandKit && typeof brandKit === 'object'
        ? JSON.stringify(brandKit).slice(0, 500)
        : 'No brand kit supplied.';
    const isThumbnail = /thumbnail|miniature/i.test(String(format?.id || format?.designType || ''));
    return [
        `--- VIBED Design Craft Skill v${DESIGN_SKILL_VERSION} ---`,
        `Design for this exact ${width}x${height} format. Establish a single visual thesis and focal point before adding detail. Use deliberate alignment, controlled asymmetry where useful, generous negative space, and platform-safe margins.`,
        'Balance image and typography as one composition: choose a real supplied image that supports the message, protect faces and focal details, and place copy in the available negative space. Use a restrained overlay only when needed for legibility.',
        'Set a clear type hierarchy with short, specific copy. Use one display voice plus at most one supporting voice, strong contrast, intentional line breaks, and sizes that read at the final display size.',
        isThumbnail ? 'YouTube thumbnail craft: compose at 16:9 for a 1280x720 artboard (or the user’s exact requested dimensions). Judge the title at a 320x180 browse preview: keep it brief, large, high-contrast, and within two intentional lines; make the main subject instantly recognizable; preserve faces and hands; maintain a clear focal point and generous edge margins. Avoid tiny labels, long copy, split attention, and decorations that compete with the subject. Honor any exact title, subject count, or layout specified by the user.' : '',
        'Use the supplied brand kit as constraints, not decoration. Limit accent colors, repeat a small set of spacing and shape decisions, and avoid generic badges, random pills, gratuitous outlines, filler text, and unrelated icons.',
        mode === 'build'
            ? 'Build one complete, finished composition. Replace starter placeholders, verify visual balance at the whole-artboard scale, and add a layer only when it strengthens hierarchy, meaning, framing, or depth.'
            : 'Make only the requested change while preserving the design’s strongest existing decisions and all unrelated content.',
        'Use only the operation schema, layer types, components, icons, media IDs, fonts, and properties provided in the request. Never claim to create a mask, cutout, asset, or renderer feature unless an available operation actually supports it.',
        `Brief: ${clip(brief, 300) || 'No explicit brief.'}`,
        `Brand constraints: ${brand}`,
    ].join('\n');
}

function buildDesignCriticSkill({ brief = '', format = {}, designType = '' } = {}) {
    const width = Math.max(1, Math.min(4000, Number(format?.w) || 1280));
    const height = Math.max(1, Math.min(4000, Number(format?.h) || 720));
    return [
        `--- VIBED Render Critic Skill v${DESIGN_SKILL_VERSION} ---`,
        `Judge the provided rendered ${width}x${height} artboard at full composition scale against this brief: ${clip(brief, 500) || 'No explicit brief.'}`,
        /thumbnail|miniature/i.test(String(designType || format?.id || '')) ? 'Thumbnail-specific review: also inspect a mentally downscaled 320x180 version. The title must remain readable, the main subject must register immediately, faces must not be hidden, and the composition must retain one clear focal hierarchy. Do not penalize intentional user-requested content or layout.' : '',
        'Inspect the pixels, not just the layer list. Check focal hierarchy, balance, negative space, alignment, text readability at actual size, contrast, image/copy relationship, brand consistency, safe areas, clipping/overlap, and whether each visible element earns its place.',
        'Separate objective defects from taste. Return only visible, material defects with a specific correction; do not reward complexity or invent details not present in the image. A simple design can score highly when it is resolved and intentional.',
    ].join('\n');
}

function buildMotionCriticSkill({ scene = {}, reviewMode = '' } = {}) {
    const intent = clip(scene?.brief || scene?.intent || '', 350);
    return [
        `--- VIBED Motion Render Critic Skill v${MOTION_SKILL_VERSION} ---`,
        intent ? `Scene intent: ${intent}` : '',
        reviewMode === 'motion'
            ? 'Inspect enter, hold, and exit frames as a temporal sequence. Check that movement has clear intent, easing and continuity, the hold is readable, and emphasis lands on the intended beat.'
            : 'Inspect the rendered frame or contact sheet as a composition and sequence. Check focal hierarchy, readable typography, negative space, safe areas, footage visibility, and consistency across adjacent beats.',
        'Judge only what is visible in the supplied renders. Prefer corrections that improve clarity and restraint. Any suggested edit must use an existing layer id and a field explicitly accepted by the provided edit schema; never invent copy or unsupported controls.',
    ].filter(Boolean).join('\n');
}

module.exports = {
    MOTION_SKILL_VERSION,
    DESIGN_SKILL_VERSION,
    buildMotionCraftSkill,
    buildDesignCraftSkill,
    buildDesignCriticSkill,
    buildMotionCriticSkill,
};
