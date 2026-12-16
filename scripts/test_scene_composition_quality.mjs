import assert from 'node:assert/strict';
import { auditAutoSceneComposition, shouldRejectRenderedSceneReview, unresolvedVisualFindings } from '../client/src/agent/sceneCompositionQuality.js';

const clip = (id, start, duration, name, templateKind = '') => ({
    id, start, duration, name,
    ...(templateKind ? { template: { kind: templateKind } } : {}),
});
const layer = (id, start, duration, name, templateKind = '') => ({
    track: { type: 'overlay', name },
    clip: clip(id, start, duration, name, templateKind),
});
const reviewed = { status: 'reviewed', score: 88, findings: [] };

const weak = auditAutoSceneComposition({
    duration: 78,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 64, 2.8, 'Stat card', 'stat-grid'),
        layer('short-cta-text-0', 75, 2, 'CTA'),
    ],
    visualReview: reviewed,
});
assert.equal(weak.status, 'needs_review');
assert.ok(weak.missingBodyScenes > 0);
assert.ok(weak.longestGraphicFreeStretch > weak.maxGraphicFreeStretch);
assert.ok(weak.reasons.some(reason => /story scenes/.test(reason)));

const healthy = auditAutoSceneComposition({
    duration: 78,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 17, 2.8, 'Stat card', 'stat-grid'),
        layer('short-storyboard-2', 36, 2.8, 'Quote card', 'quote-card'),
        layer('short-storyboard-3', 55, 2.8, 'Step card', 'step-card'),
        layer('short-cta-text-0', 75, 2, 'CTA'),
    ],
    visualReview: reviewed,
});
assert.equal(healthy.status, 'sampled_ok');
assert.equal(healthy.missingBodyScenes, 0);

const badVision = auditAutoSceneComposition({
    duration: 30,
    generatedLayers: [layer('short-hook-text-0', 0, 3, 'Hook')],
    visualReview: { status: 'reviewed', score: 58, findings: [{ severity: 'high' }] },
});
assert.equal(badVision.status, 'needs_review');
assert.ok(badVision.reasons.some(reason => /Rendered visual review/.test(reason)));

const shortButSparse = auditAutoSceneComposition({
    duration: 24,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 4, 2.8, 'One card', 'stat-grid'),
        layer('short-cta-text-0', 22, 2, 'CTA'),
    ],
    visualReview: reviewed,
});
assert.equal(shortButSparse.status, 'needs_review');
assert.ok(shortButSparse.reasons.some(reason => /longest stretch/.test(reason)));

const preflightReady = auditAutoSceneComposition({
    phase: 'preflight',
    duration: 78,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 17, 2.8, 'Stat card', 'stat-grid'),
        layer('short-storyboard-2', 36, 2.8, 'Quote card', 'quote-card'),
        layer('short-storyboard-3', 55, 2.8, 'Step card', 'step-card'),
        layer('short-cta-text-0', 75, 2, 'CTA'),
    ],
});
assert.equal(preflightReady.status, 'ready_for_render_review');
assert.equal(preflightReady.phase, 'preflight');
assert.ok(!preflightReady.reasons.some(reason => /visual review/.test(reason)),
    'pre-insertion checks do not claim a render review has happened');

const preflightWeak = auditAutoSceneComposition({
    phase: 'preflight',
    duration: 78,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 64, 2.8, 'Stat card', 'stat-grid'),
        layer('short-cta-text-0', 75, 2, 'CTA'),
    ],
});
assert.equal(preflightWeak.status, 'needs_review');
assert.ok(preflightWeak.reasons.some(reason => /story scenes/.test(reason)));
assert.ok(!preflightWeak.reasons.some(reason => /visual review/.test(reason)));

assert.equal(shouldRejectRenderedSceneReview({ status: 'reviewed', score: 54, findings: [] }), true,
    'very weak rendered results are rejected');
assert.equal(shouldRejectRenderedSceneReview({ status: 'reviewed', score: 74, findings: [{ severity: 'high' }] }), true,
    'a high-impact visible defect rejects a scene even when its aggregate score is higher');
assert.equal(shouldRejectRenderedSceneReview({ status: 'reviewed', score: 72, findings: [{ severity: 'medium' }] }), false,
    'medium findings stay flagged for review rather than silently discarded');
assert.equal(shouldRejectRenderedSceneReview({
    status: 'reviewed', score: 42, findings: [], unresolvedFindings: [],
    applied: [{ layerId: 'title-1', code: 'text overlaps subject' }],
}), false, 'a successful safe repair is kept even when the first-pass score was low');
assert.equal(shouldRejectRenderedSceneReview({
    status: 'reviewed', score: 82,
    findings: [{ severity: 'high' }], unresolvedFindings: [{ severity: 'high' }],
    applied: [{ layerId: 'title-1', code: 'another issue' }],
}), true, 'a high-impact issue still blocks when its repair was not applied');
assert.deepEqual(unresolvedVisualFindings([
    { severity: 'high', issue: 'title overlaps subject', fix: 'move title', edit: { nodeId: 'title-1', transform: { y: 25 } } },
    { severity: 'medium', issue: 'card stays too long', fix: 'shorten duration', edit: { nodeId: 'card-1', duration: 2 } },
], [{ layerId: 'title-1', code: 'title overlaps subject' }]), [
    { severity: 'medium', beat: undefined, issue: 'card stays too long', fix: 'shorten duration' },
], 'only findings with a successfully applied bounded edit are cleared');
const repairedReview = auditAutoSceneComposition({
    duration: 30,
    generatedLayers: [
        layer('short-hook-text-0', 0, 3, 'Hook'),
        layer('short-storyboard-1', 6, 3, 'Product detail', 'stat-grid'),
        layer('short-storyboard-2', 17, 3, 'Proof point', 'quote-card'),
        layer('short-cta-text-0', 28, 2, 'CTA'),
    ],
    visualReview: {
        status: 'reviewed', score: 62, findings: [], unresolvedFindings: [],
        applied: [{ layerId: 'hook-title', code: 'title overlaps subject' }],
    },
});
assert.equal(repairedReview.visualReviewScore, 62, 'keep the critic score transparent');
assert.equal(repairedReview.status, 'sampled_ok', 'the resolved visual finding no longer blocks the quality gate');
assert.equal(shouldRejectRenderedSceneReview({ status: 'unavailable', score: 0 }), false,
    'a temporary critic outage does not delete a user edit');

console.log('AUTO SCENE COMPOSITION QUALITY TESTS PASSED');
