import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getProjectTimelineWords, buildTimecodedTranscript, sampleTranscriptAcrossTimeline } from '../client/src/brain/projectTranscript.js';
import { splitTimecodeText } from '../client/src/components/Assistant/timecodeLinks.js';
import { buildTimelineHighlightClipPayload, findClipForTimelineRange } from '../client/src/agent/timelineHighlight.js';

const state = {
    assets: [
        { id: 'asset-a', name: 'first.mov', gcsPath: 'raw/user/first.mov', type: 'video' },
        { id: 'asset-b', name: 'second.mov', gcsPath: 'raw/user/second.mov', type: 'video' },
    ],
    tracks: [{ id: 'main', type: 'video', clips: [
        { id: 'clip-a', assetId: 'asset-a', start: 0, offset: 0, duration: 12 },
        { id: 'clip-b', assetId: 'asset-b', start: 12, offset: 0, duration: 12 },
    ] }],
    transcripts: {
        'first.mov': [{ word: 'opening', start: 0, end: 1 }, { word: 'middle', start: 6, end: 7 }],
        'second.mov': [{ word: 'guest-answer', start: 0.5, end: 1.5 }, { word: 'closing', start: 8, end: 9 }],
        'unverified.mov': [{ word: 'must-not-appear', start: 0, end: 1 }],
    },
    transcriptVerified: { 'first.mov': true, 'second.mov': true, 'unverified.mov': false },
    captions: [{ word: 'last-clip-only', start: 0, end: 1 }],
};

const mapped = getProjectTimelineWords(state);
assert.deepEqual(mapped.map(word => word.word), ['opening', 'middle', 'guest-answer', 'closing']);
assert.deepEqual(mapped.map(word => word.start), [0, 6, 12.5, 20]);
assert.ok(!mapped.some(word => word.word.includes('must-not') || word.word.includes('last-clip')));
const noVerifiedMultiClip = getProjectTimelineWords({
    ...state,
    transcripts: {},
    transcriptVerified: {},
    captions: [{ word: 'misleading-last-file-caption', start: 0, end: 1 }],
});
assert.deepEqual(noVerifiedMultiClip, [], 'an unverified global caption must not be assigned across multiple assets');

const all = Array.from({ length: 12 }, (_, i) => ({ word: `phrase${i}`, start: i * 30 + 1, end: i * 30 + 2 }));
const transcript = buildTimecodedTranscript(all, { duration: 360, windowSeconds: 30, maxChars: 2000 });
assert.match(transcript, /^\[00:01\]/);
assert.match(transcript, /\[02:31\]/);
assert.match(transcript, /\[05:31\]/);
assert.match(buildTimecodedTranscript([
    { word: 'host', speaker: 'Host', start: 0, end: 1 },
    { word: 'guest', speaker: 'Guest', start: 1, end: 2 },
], { duration: 2 }), /Host: host Guest: guest/);

const parts = splitTimecodeText('Intro [00:12], answer at [12:34], wrap at 01:02:03.');
assert.deepEqual(parts.filter(part => part.type === 'timecode').map(part => part.seconds), [12, 754, 3723]);
assert.ok(splitTimecodeText('There are 12 clips and 5 speakers.').every(part => part.type === 'text'));
const sample = sampleTranscriptAcrossTimeline(Array.from({ length: 1000 }, (_, i) => ({ word: `w${i}`, start: i })), 120, 10);
assert.equal(sample.length, 120);
assert.equal(sample[0].word, 'w0');
assert.ok(Number(sample.at(-1).start) > 980, 'the caption sample includes the end of the project');
assert.ok(sample.some(word => Number(word.start) > 450 && Number(word.start) < 550), 'the caption sample includes the middle of the project');

const contextSource = fs.readFileSync(new URL('../server/brain/ContextEngine.js', import.meta.url), 'utf8');
const promptSource = fs.readFileSync(new URL('../server/brain/EditorialBrain.js', import.meta.url), 'utf8');
const panelSource = fs.readFileSync(new URL('../client/src/components/Assistant/ReasoningPanel.jsx', import.meta.url), 'utf8');
const analyzerSource = fs.readFileSync(new URL('../client/src/agent/ContentAnalyzer.js', import.meta.url), 'utf8');
const toolsSource = fs.readFileSync(new URL('../client/src/agent/VideoEditorTools.js', import.meta.url), 'utf8');
assert.match(contextSource, /timelineTranscript:\s*typeof state\.timelineTranscript/);
assert.match(promptSource, /TIMECODED TRANSCRIPT ACROSS THE EDITED PROJECT/);
assert.match(panelSource, /store\.seek\(part\.seconds\)/);
assert.match(analyzerSource, /static async analyzeTimeline\(/);
assert.match(toolsSource, /ContentAnalyzer\.analyzeTimeline\(\)/);
assert.doesNotMatch(toolsSource.slice(toolsSource.indexOf('async identifyQuotableMoments'), toolsSource.indexOf('// ── Long-Form Tool Implementations')), /\|\| allClips\[0\]/);
const coveringClip = findClipForTimelineRange([
    { id: 'early', start: 0, duration: 10, offset: 4 },
    { id: 'late', start: 10, duration: 20, offset: 100, speed: 2 },
], 12, 16);
assert.equal(coveringClip.id, 'late');
assert.equal(findClipForTimelineRange([{ start: 0, duration: 10 }], 8, 12), null, 'a highlight is not mapped across a cut to the wrong clip');
const highlight = buildTimelineHighlightClipPayload(coveringClip, 12, 16, 'Guest answer');
assert.equal(highlight.start, 0);
assert.equal(highlight.duration, 4);
assert.equal(highlight.offset, 104);

console.log('Brain project context: multi-clip mapping, whole-timeline timecodes, and clickable time parsing passed.');
