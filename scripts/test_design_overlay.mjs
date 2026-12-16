import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const { applyDesignOperations } = await import('../client/src/design-studio/designOperations.js');

assert.match(read('../client/src/pages/DesignStudioPage.jsx'), /data-design-studio-overlay/);
for (const p of ['../client/src/layouts/IDELayout.jsx', '../client/src/components/Timeline/Timeline.jsx']) {
    assert.match(read(p), /querySelector\('\[data-design-studio-overlay\]'\)\) return;/, `${p} must ignore shortcuts under the Design Studio overlay`);
}
console.log('✓ editor shortcuts are ignored while Design Studio is open over it');

const result = applyDesignOperations([], [{ op: 'add_layer', layer: { type: 'vector', x: 0, y: 0, w: 100, h: 100, pathD: 'M 0 0 L 100 0 L 50 100 Z', fill: '#23B5A5' } }]);
const layers = result.layers || result.next;
const vector = layers.find(l => l.type === 'vector');
assert.ok(vector, 'the vector layer was added');
assert.equal(vector.stroke, 'transparent', 'a vector with no stroke gets no default cyan outline');
console.log('✓ stroke-less AI vectors have no outline');
