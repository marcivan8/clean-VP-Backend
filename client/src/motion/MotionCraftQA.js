/**
 * Deterministic craft checks for generated motion scenes.
 *
 * SceneValidator owns correctness (bounds, supported effects, readable text).
 * This pass covers motion-design quality signals that are useful to surface
 * before render, without silently replacing an authored creative choice.
 */

const SPATIAL_PROPERTIES = new Set(['x', 'y', 'scale', 'rotation', 'rotationX', 'rotationY']);
const CONTAINER_TYPES = new Set(['group', 'composition']);

function flatten(nodes, parent = null, output = []) {
    for (const node of Array.isArray(nodes) ? nodes : []) {
        if (!node || typeof node !== 'object') continue;
        output.push({ node, parent });
        flatten(node.children, node, output);
    }
    return output;
}

/** Return concrete, non-mutating motion craft findings for a scene. */
export function auditMotionCraft(scene) {
    const entries = flatten(scene?.nodes);
    const findings = [];
    const add = (code, severity, node, message, detail = {}) => findings.push({
        code, severity, nodeId: node?.id || null, nodeName: node?.name || null, message, detail,
    });

    for (const { node } of entries) {
        if (node.hidden) continue;
        const animations = Array.isArray(node.animations) ? node.animations : [];
        for (const animation of animations) {
            const frames = Array.isArray(animation?.keyframes) ? animation.keyframes : [];
            const properties = new Set(frames.flatMap(frame => Object.keys(frame?.properties || {})));
            const movesSpatially = [...properties].some(property => SPATIAL_PROPERTIES.has(property));
            const easing = String(animation?.easing || '').toLowerCase();
            if (movesSpatially && easing === 'linear' && !animation?.loop) {
                add('linear-spatial-motion', 'suggestion', node,
                    'Spatial motion uses linear easing; check that the constant speed is intentional.',
                    { easing, properties: [...properties].filter(property => SPATIAL_PROPERTIES.has(property)) });
            }
            const duration = Number(animation?.duration);
            if (movesSpatially && Number.isFinite(duration) && duration > 0 && duration < 0.08) {
                add('motion-too-brief', 'warning', node,
                    'Spatial motion is shorter than five frames at 60 fps and may read as a jump.',
                    { duration });
            }
        }
    }

    for (const { node } of entries) {
        if (!CONTAINER_TYPES.has(node?.type) || node.hidden) continue;
        const visibleChildren = (node.children || []).filter(child => child && !child.hidden);
        if (visibleChildren.length < 2) continue;
        const animatedChildren = visibleChildren.filter(child => Array.isArray(child.animations) && child.animations.length > 0);
        if (animatedChildren.length < 2) continue;
        const stagger = Number(node.motion?.stagger);
        if (!Number.isFinite(stagger) || stagger <= 0) {
            add('missing-stagger', 'suggestion', node,
                'Several animated layers enter together; consider a small stagger for clearer hierarchy.',
                { animatedChildren: animatedChildren.length });
        } else if (stagger > 0.24) {
            add('excessive-stagger', 'warning', node,
                'The layer stagger is long enough to make the composition feel disconnected.',
                { stagger, recommendedMaximum: 0.24 });
        }
    }

    const beats = entries
        .map(({ node }) => node)
        .filter(node => CONTAINER_TYPES.has(node?.type) && node.origin?.beat && !node.hidden)
        .sort((a, b) => Number(a.start || 0) - Number(b.start || 0));
    for (let index = 1; index < beats.length; index += 1) {
        const previous = beats[index - 1];
        const current = beats[index];
        const sameLook = previous.origin?.component === current.origin?.component
            && previous.origin?.preset === current.origin?.preset;
        if (sameLook) {
            add('repeated-adjacent-treatment', 'suggestion', current,
                'Adjacent beats reuse the same component and preset; consider varying the visual treatment.',
                { previousBeat: previous.origin.beat, beat: current.origin.beat, preset: current.origin.preset });
        }
    }

    const warnings = findings.filter(item => item.severity === 'warning').length;
    const score = Math.max(0, Math.min(100, 100 - warnings * 12 - (findings.length - warnings) * 4));
    return { checked: true, score, findings };
}

export default { auditMotionCraft };
