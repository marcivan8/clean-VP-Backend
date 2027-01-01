// Retake removal quality round (2026-12-31): per-piece AI fallback, line-
// anchored quote matching, delivery tie-break, per-group review, one combined
// review for several recordings, gpt-4o-mini first. Runs the REAL detector and
// the REAL client helpers; the engine/route wiring is checked statically.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const det = require('../services/retakeDetector.js');
const src = await import('../client/src/agent/retakeSource.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`✓ ${name}`); } catch (e) { failures++; console.log(`✗ ${name}\n    ${e.message}`); }
}

/** Words from text: 0.35 s per word, `gaps` = {wordIndex: extra pause before it}. */
function speak(text, startAt = 0, gaps = {}) {
    const out = [];
    let t = startAt;
    text.split(/\s+/).filter(Boolean).forEach((word, i) => {
        t += gaps[i] || 0;
        out.push({ word, start: +t.toFixed(3), end: +(t + 0.3).toFixed(3) });
        t += 0.35;
    });
    return out;
}

console.log('\n1 · A failed piece falls back on its own');
await check('second piece fails → first piece keeps the AI groups, degraded says 1 of 2', async () => {
    const words = [
        ...speak('Today I want to tell you about. Today I want to tell you about my first company.', 0),
        ...speak('filler words that pad the transcript out '.repeat(10), 20),
    ];
    let call = 0;
    const r = await det.detectRetakes(words, {
        chunkWords: 40,
        complete: async (prompt) => {
            call++;
            if (call === 1) return JSON.stringify({ groups: [{ summary: 'intro', attempts: [
                { start: 0, text: 'Today I want to tell you about.' },
                { start: 2.45, text: 'Today I want to tell you about my first company.' },
            ], keep: 1, reason: 'complete' }] });
            throw new Error('429 rate limit');
        },
    });
    assert.equal(r.method, 'ai-partial');
    assert.ok(r.degraded && r.degraded.fellBack >= 1 && r.degraded.fellBack < r.degraded.pieces, JSON.stringify(r.degraded));
    assert.equal(r.groups.length, 1);
    assert.equal(r.groups[0].keptTake, 2);
});
await check('every piece fails → exact-only, and it says so', async () => {
    const words = speak('Today I want to tell you about. Today I want to tell you about my first company.');
    const r = await det.detectRetakes(words, { complete: async () => { throw new Error('down'); } });
    assert.match(r.method, /^fallback-exact/);
    assert.equal(r.degraded.fellBack, r.degraded.pieces);
});
await check('all pieces answered → method ai, no degraded note', async () => {
    const r = await det.detectRetakes(speak('one two three four five six'), { complete: async () => '{"groups":[]}' });
    assert.equal(r.method, 'ai');
    assert.equal(r.degraded, null);
});

console.log('\n2 · Matching finds an attempt late in a long line');
await check('a false start 5 s into its line is found from the line timestamp', async () => {
    // One 14-word line (no pause, no sentence end) whose last words are a false
    // start; the restart comes after a pause, on its own line.
    const line1 = 'so the reason we started this business was very simple and the market wanted';
    const words = [...speak(line1, 0, { 4: 0.25, 8: 0.25 }), ...speak('the market wanted something faster and cheaper.', 6.2)];
    const lines = det.buildLines(words);
    assert.ok(words[11].start - lines[0].start > 4, 'false start is more than 4 s after its line starts');
    const tokens = words.map(w => det.norm(w.word));
    const hit = det.alignQuote(words, tokens, 'the market wanted', lines[0].start, { lines });
    assert.ok(hit, 'found');
    assert.equal(hit.from, 11);
    const noLines = det.alignQuote(words, tokens, 'the market wanted', lines[0].start);
    assert.notEqual(noLines?.from, 11, 'the old time window alone could not reach it');
});

console.log('\n3 · Delivery breaks a tie the AI reported');
const tieWords = [
    ...speak('This is the moment everything changed for us.', 0),
    ...speak('This is euh the moment everything changed for us.', 5, { 3: 0.9, 5: 0.8 }),
];
const tieGroup = (tied) => [{ summary: 'moment', attempts: [
    { start: 0, text: 'This is the moment everything changed for us.' },
    { start: 5, text: 'This is euh the moment everything changed for us.' },
], keep: 1, ...(tied ? { tied: [0] } : {}), reason: 'last good take' }];
await check('tied: the cleaner earlier take is kept, and marked as picked on delivery', () => {
    const { groups, cuts } = det.groupsToCuts(tieWords, tieGroup(true), 60);
    assert.equal(groups[0].keptTake, 1);
    assert.equal(groups[0].deliveryPick, true);
    assert.ok(cuts[0].start >= 5 - 0.15 - 1e-6 && cuts[0].start > tieWords[7].end, 'the hesitant later take is the one cut');
});
await check('not tied: the AI pick (last take) stands', () => {
    const { groups } = det.groupsToCuts(tieWords, tieGroup(false), 60);
    assert.equal(groups[0].keptTake, 2);
    assert.equal(groups[0].deliveryPick, false);
});
await check('same words: the steadier voice wins, a near-equal score keeps the AI pick', () => {
    const w = [...speak('We built it in one weekend.', 0), ...speak('We built it in one weekend.', 4)];
    const values = new Array(80).fill(0.5);
    for (let i = 40; i < 80; i++) values[i] = i < 51 ? 0.9 : 0.15; // second take: the voice fades mid-sentence
    const g = [{ attempts: [{ start: 0, text: 'We built it in one weekend.' }, { start: 4, text: 'We built it in one weekend.' }], keep: 1, tied: [0] }];
    const shaky = det.groupsToCuts(w, g, 60, { loudness: { rate: 10, values } });
    assert.equal(shaky.groups[0].keptTake, 1);
    const flat = det.groupsToCuts(w, g, 60, { loudness: { rate: 10, values: new Array(80).fill(0.5) } });
    assert.equal(flat.groups[0].keptTake, 2);
});

console.log('\n4 · Groups match what is cut');
await check('groups carry ids in time order; every listed removal is in the cuts', async () => {
    const words = [
        ...speak('First idea here. First idea here and it is good.', 0),
        ...speak('Second point now. Second point now with detail.', 10),
    ];
    const r = await det.detectRetakes(words, { complete: async () => JSON.stringify({ groups: [
        { attempts: [{ start: 10, text: 'Second point now.' }, { start: 11.05, text: 'Second point now with detail.' }], keep: 1 },
        { attempts: [{ start: 0, text: 'First idea here.' }, { start: 1.05, text: 'First idea here and it is good.' }], keep: 1 },
    ] }) });
    assert.deepEqual(r.groups.map(g => g.id), ['g1', 'g2']);
    assert.ok(r.groups[0].kept.start < r.groups[1].kept.start);
    for (const g of r.groups) for (const c of g.removed) assert.ok(r.cuts.some(x => x.start <= c.start + 1e-6 && x.end >= c.end - 1e-6));
    assert.ok(r.duration > 0);
});

await check('a cut leaves a breath before the kept take and never touches its first word', () => {
    // dropped take, 0.8 s hesitation, kept take
    const w = [...speak('I started this company because.', 0), ...speak('I started this company because I was bored.', 2.55)];
    const { cuts, groups } = det.groupsToCuts(w, [{ attempts: [{ start: 0, text: 'I started this company because.' }, { start: 2.55, text: 'I started this company because I was bored.' }], keep: 1 }], 60);
    const keptStart = groups[0].kept.start;
    const breath = keptStart - cuts[0].end;
    assert.ok(breath >= 0.119 && breath <= 0.121, `breath ${breath.toFixed(3)} s`);
    assert.ok(cuts[0].end < keptStart, 'kept word untouched');
    assert.ok(Math.abs(cuts[0].start - 0) < 1e-6, 'starts at the very beginning (nothing before it)');
});
await check('before a dropped take a long pause is left to the silence step (cut reaches back 0.15 s at most)', () => {
    const w = [...speak('Intro line here.', 0), ...speak('So the plan is.', 4), ...speak('So the plan is simple.', 5.7)];
    const { cuts } = det.groupsToCuts(w, [{ attempts: [{ start: 4, text: 'So the plan is.' }, { start: 5.7, text: 'So the plan is simple.' }], keep: 1 }], 60);
    assert.ok(Math.abs(cuts[0].start - (4 - 0.15)) < 1e-6, `start ${cuts[0].start}`);
});

console.log('\n5 · Client helpers');
await check('all groups ticked → same kept segments as the server', async () => {
    const words = [
        ...speak('First idea here. First idea here and it is good.', 0),
        ...speak('Second point now. Second point now with detail.', 10),
    ];
    const r = await det.detectRetakes(words, { duration: 20, complete: async () => JSON.stringify({ groups: [
        { attempts: [{ start: 0, text: 'First idea here.' }, { start: 1.05, text: 'First idea here and it is good.' }], keep: 1 },
        { attempts: [{ start: 10, text: 'Second point now.' }, { start: 11.05, text: 'Second point now with detail.' }], keep: 1 },
    ] }) });
    const all = src.activeSegmentsForGroups(r.groups, r.groups.map(g => g.id), r.duration);
    assert.deepEqual(all.activeSegments.map(s => [s.start.toFixed(3), s.end.toFixed(3)]), r.activeSegments.map(s => [s.start.toFixed(3), s.end.toFixed(3)]));
    const one = src.activeSegmentsForGroups(r.groups, ['g2'], r.duration);
    assert.equal(one.removedRanges.length, 1);
    assert.ok(one.removedRanges[0].start >= 10 - 0.15 - 1e-6, 'only the second group is cut');
    assert.equal(src.activeSegmentsForGroups(r.groups, [], 20).activeSegments.length, 1, 'nothing ticked → whole video kept');
});
await check('loudness track: 50 peaks/s → 10 values/s, max of each window', () => {
    const peaks = Array.from({ length: 500 }, (_, i) => (i % 5 === 0 ? -0.8 : 0.1));
    const l = src.retakeLoudness({ waveformsByAsset: { a1: { peaks, duration: 10 } } }, 'a1');
    assert.equal(l.rate, 10);
    assert.equal(l.values.length, 100);
    assert.equal(l.values[0], 0.8);
    assert.equal(src.retakeLoudness({ waveformsByAsset: {} }, 'a1'), null);
});
await check('review steps: one per group, keyed by recording, labelled with the file', () => {
    const t = src.makeRetakeT(null);
    const steps = src.retakeReviewSteps([
        { id: 'g1', takes: 3, keptTake: 3, kept: { text: 'Hello there' }, removed: [{ start: 0, end: 2 }] },
        { id: 'g2', takes: 2, keptTake: 1, deliveryPick: true, kept: { text: 'Bye' }, removed: [{ start: 5, end: 6 }] },
    ], t, { key: 'f1', source: 'interview-part2.mov' });
    assert.deepEqual(steps.map(s => s.id), ['f1:g1', 'f1:g2']);
    assert.match(steps[0].label, /3 takes of “Hello there”: keeping take 3, removing 2\.0 s/);
    assert.equal(steps[0].detail, 'interview-part2.mov');
    assert.equal(steps[1].detail, 'interview-part2.mov · picked on delivery');
});
await check('degraded note: some parts vs all', () => {
    const t = src.makeRetakeT(null);
    assert.equal(src.retakeDegradedNote(null, t), '');
    assert.match(src.retakeDegradedNote({ pieces: 4, fellBack: 1 }, t), /1 of 4 parts/);
    assert.match(src.retakeDegradedNote({ pieces: 2, fellBack: 2 }, t), /only word-for-word/);
});

console.log('\n6 · Wiring');
const ctrl = read('controllers/aiAgentController.js');
const engine = read('client/src/agent/MediaExecutionEngine.js');
await check('route: gpt-4o first, then the chat provider, then Gemini; cut-off answers move on', () => {
    const chainFn = ctrl.slice(ctrl.indexOf('function retakeProviders()'), ctrl.indexOf('async function retakeComplete'));
    const iOpen = chainFn.indexOf("provider: 'openai'"), iPrim = chainFn.indexOf('primary !== \'openai\''), iGem = chainFn.indexOf("provider: 'gemini'");
    assert.ok(iOpen > 0 && iOpen < iPrim && iPrim < iGem, 'order openai → primary → gemini');
    assert.match(chainFn, /RETAKE_OPENAI_MODEL \|\| 'gpt-4o'/);
    assert.match(ctrl, /finish_reason === 'length'\) throw/);
    assert.match(ctrl, /loudness: cleanLoudness\(loudness\)/);
    assert.match(ctrl, /degraded:\s+result\.degraded/);
});
await check('route: the old 8-second-window code is gone', () => {
    assert.doesNotMatch(ctrl, /function buildWindows|function levenshteinDuplicates|function cosineSimilarity/);
    assert.doesNotMatch(ctrl, /Segment words into overlapping 8-second windows/);
});
await check('several recordings: detect all, ONE review, then cut only ticked groups', () => {
    const multi = engine.slice(engine.indexOf('const sources = listMainTrackSources(store.tracks, store.assets);'), engine.indexOf("if (endpoint === '/api/ai/detect-repeated-takes') {\n            const source = resolveRetakeSource"));
    const iDetect = multi.indexOf('found.push('), iReview = multi.indexOf('this._reviewRetakes('), iApply = multi.indexOf('this._applySegmentsToTimeline(');
    assert.ok(iDetect > 0 && iDetect < iReview && iReview < iApply, 'detect → review → apply');
    assert.equal((multi.match(/this\._reviewRetakes\(/g) || []).length, 1, 'one card');
    assert.match(multi, /activeSegmentsForGroups\(/);
    assert.match(multi, /source: f\.source\.name/);
});
await check('one recording: ticked subset is re-cut, speech safety checks what is actually cut', () => {
    const single = engine.slice(engine.indexOf("if (command.action === 'detectRepeatedTakes') {"), engine.indexOf('// ── 7. Auto captions'));
    assert.ok(single.indexOf('this._reviewRetakes(') < single.indexOf('validateSpeechCutSafety('), 'review before the safety check');
    assert.match(single, /plannedRemovedSegments: plannedRemoved/);
    assert.match(single, /retakeDegradedNote\(/);
    assert.match(engine, /resolvedPayload\.loudness = loudness/);
});
await check('review uses the chat card checkboxes and returns ticked ids', () => {
    const fnAt = engine.indexOf('_reviewRetakes(steps, signal) {');
    const fn = engine.slice(fnAt, engine.indexOf('_applySegmentsToTimeline(segments', fnAt));
    assert.match(fn, /planSteps: steps\.map/);
    assert.match(fn, /selectedStepIds/);
    const card = read('client/src/components/Assistant/ReasoningPanel.jsx');
    assert.match(card, /approval\.kind === 'take_review'/);
    assert.match(card, /approval\.applyLabel/);
});
await check('locales: new retake strings in en and fr', () => {
    for (const lang of ['en', 'fr']) {
        const r = JSON.parse(read(`client/src/locales/${lang}/editor.json`)).retakes;
        for (const k of ['deliveryPick', 'degradedAll', 'degradedSome', 'reviewIntro', 'applySelected']) assert.ok(r[k], `${lang}.${k}`);
    }
});

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL RETAKE QUALITY CHECKS PASSED');
process.exit(failures ? 1 : 0);
