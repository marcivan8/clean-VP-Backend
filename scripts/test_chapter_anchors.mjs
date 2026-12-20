/** Chapter markers follow their source moment after edits, with no AI call. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chapterAnchorAt, planChapterRemap } from '../client/src/agent/chapterAnchors.js';

const clip = (id, start, duration, offset, extra = {}) => ({ id, type: 'video', assetId: 'a', start, duration, offset, ...extra });
const marker = (id, start, duration, time) => ({ id, type: 'marker', isChapter: true, start, duration, metadata: { chapterAnchor: { source: 'a', time } } });
const timeline = (footage, markers) => [{ id: 'v', type: 'video', clips: footage }, { id: 'c', type: 'video', clips: markers }];
const markers = [marker('m1', 0, 20, 0), marker('m2', 20, 20, 20), marker('m3', 40, 20, 40)];

// Untouched timeline: nothing to write.
assert.deepEqual(planChapterRemap(timeline([clip('x', 0, 60, 0)], markers)), { moves: [], drops: [], renames: [] });
assert.deepEqual(chapterAnchorAt(timeline([clip('x', 0, 60, 0)], []), 25), { source: 'a', time: 25 });

// 10s cut from the middle of chapter 1: later chapters move 10s earlier.
let plan = planChapterRemap(timeline([clip('x', 0, 5, 0), clip('y', 5, 45, 15)], markers));
assert.deepEqual(plan.moves.map(m => [m.clipId, m.start, m.duration]), [['m1', 0, 10], ['m2', 10, 20], ['m3', 30, 20]]);
assert.equal(plan.drops.length, 0);

// The whole of chapter 2 cut out: it collapses onto chapter 3 and is dropped.
plan = planChapterRemap(timeline([clip('x', 0, 20, 0), clip('y', 20, 20, 40)], markers));
assert.deepEqual(plan.drops.map(d => d.clipId), ['m2']);

// The end trimmed off: the chapter that lived there is dropped.
plan = planChapterRemap(timeline([clip('x', 0, 35, 0)], markers));
assert.deepEqual(plan.drops.map(d => d.clipId), ['m3']);

// Double speed halves the positions.
plan = planChapterRemap(timeline([clip('x', 0, 30, 0, { speed: 2 })], markers));
assert.deepEqual(plan.moves.map(m => m.start), [0, 10, 20]);

// Hand-made markers and an empty timeline are left alone.
assert.deepEqual(planChapterRemap(timeline([clip('x', 0, 5, 0)], [{ id: 'h', type: 'marker', start: 30, duration: 2 }])), { moves: [], drops: [], renames: [] });
assert.deepEqual(planChapterRemap(timeline([], markers)), { moves: [], drops: [], renames: [] });

// A dropped chapter renumbers the ones after it.
const numbered = markers.map((m, i) => ({ ...m, chapterRole: 'chapter', chapterNumber: i + 1, label: `Chapter ${i + 1} — t${i + 1}` }));
plan = planChapterRemap(timeline([clip('x', 0, 20, 0), clip('y', 20, 20, 40)], numbered));
assert.deepEqual(plan.renames.map(r => [r.clipId, r.label]), [['m3', 'Chapter 2 — t3']]);

// Wiring: repositioning is arithmetic; the model is only asked for a FIRST
// outline, in the long-talk styles, when no chapter exists.
const engine = fs.readFileSync(new URL('../client/src/agent/MediaExecutionEngine.js', import.meta.url), 'utf8');
assert.match(engine, /planChapterRemap\(currentState\.tracks\)/);
assert.match(engine, /AUTO_CHAPTER_STYLES = new Set\(\['podcast', 'interview', 'talking_head'\]\)/);
assert.match(engine, /eligibleStyle && hasTranscript && !hasAnyChapter/);
const tools = fs.readFileSync(new URL('../client/src/agent/VideoEditorTools.js', import.meta.url), 'utf8');
assert.match(tools, /payload\.metadata = \{ chapterAnchor: anchor \}/);

assert.match(tools, /if \(!analysis && \(timestampedWordCount < 20[\s\S]{0,300}await ContentAnalyzer\.analyze/);

console.log('ALL CHAPTER ANCHOR CHECKS PASSED');
