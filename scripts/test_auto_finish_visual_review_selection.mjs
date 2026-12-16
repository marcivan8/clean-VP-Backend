import assert from 'node:assert/strict';
import { selectAutoFinishReviewLayers } from '../client/src/agent/autoFinishVisualReviewSelection.js';

const layer = (id, start, name = id, type = 'overlay', templateKind = '') => ({
    track: { id: `track-${id}`, type, name },
    clip: { id, start, duration: 2, name, template: templateKind ? { kind: templateKind } : undefined },
});

const input = [
    layer('short-hook-gfx-0', 0, 'Animated background', 'overlay', 'gradient-wash'),
    layer('short-hook-gfx-1', 0, 'underline', 'overlay', 'underline'),
    layer('short-hook-text-0', 0, 'Hook', 'text'),
    layer('short-storyboard-early', 12, 'Opening proof', 'overlay', 'stat-grid'),
    layer('short-storyboard-middle', 34, 'Key point', 'overlay', 'quote-card'),
    layer('short-storyboard-late', 59, 'Final point', 'overlay', 'step-card'),
    layer('short-dashboard-speaker-beat-3', 40, 'Speaker footage', 'video'),
    layer('short-cta-text-0', 75, 'Outro', 'text'),
];

const selected = selectAutoFinishReviewLayers(input, 4);
const ids = selected.map(item => item.clip.id);
assert.deepEqual(ids, [
    'short-hook-text-0',
    'short-storyboard-early',
    'short-storyboard-late',
    'short-cta-text-0',
]);
assert.ok(!ids.includes('short-hook-gfx-0') && !ids.includes('short-hook-gfx-1'), 'decorative hook parts must not consume review samples');
assert.ok(selected.length <= 4, 'review sampling must stay bounded');

console.log('AUTO FINISH VISUAL REVIEW SELECTION TESTS PASSED');
