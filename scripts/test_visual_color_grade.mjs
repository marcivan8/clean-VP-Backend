import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MAX_COLOR_GRADE_SAMPLES, selectColorGradeSamples } from '../client/src/agent/colorGradeSampling.js';
import { reviewAndApplyColorGrade } from '../client/src/agent/visualColorGrade.js';

const clips = Array.from({ length: 20 }, (_, index) => ({
  track: { id: 'video-1', type: 'video' },
  clip: { id: `clip-${index}`, type: 'video', start: index * 10, duration: 10, assetId: `asset-${index % 2}` },
}));
const samples = selectColorGradeSamples(clips);
assert.equal(samples.length, MAX_COLOR_GRADE_SAMPLES, 'visual inspection is bounded to eight frames');
assert.equal(samples[0].clip.id, 'clip-0', 'sampling includes the opening');
assert.equal(samples.at(-1).clip.id, 'clip-19', 'sampling includes the ending');
assert.ok(samples.every((sample, index) => index === 0 || sample.clip.start > samples[index - 1].clip.start), 'samples cover the timeline in order');

const handGraded = { ...clips[1], clip: { ...clips[1].clip, grading: { _manuallyAdjusted: true } } };
assert.ok(!selectColorGradeSamples([clips[0], handGraded]).some(item => item.clip.id === 'clip-1'), 'manually graded clips are excluded');
assert.deepEqual(selectColorGradeSamples([{ clip: { type: 'image', duration: 2 } }]), [], 'still images are not sent as video grades');
assert.equal(selectColorGradeSamples(clips, 1).length, 1, 'sampling honors a lower configured cap');

const fakeStore = {
  tracks: [{ id: 'video-1', type: 'video', clips: [
    { id: 'clip-a', type: 'video', start: 0, duration: 10, assetId: 'asset-a' },
    { id: 'clip-manual', type: 'video', start: 10, duration: 10, assetId: 'asset-a', grading: { _manuallyAdjusted: true } },
    { id: 'clip-b', type: 'video', start: 20, duration: 10, assetId: 'asset-b' },
  ] }],
  currentTime: 7,
  duration: 30,
  isPlaying: true,
  seeks: [],
  seek(time) { this.seeks.push(time); },
  setIsPlaying(value) { this.isPlaying = value; },
};
globalThis.window = { requestAnimationFrame(callback) { callback(); } };
const applied = [];
let sentPayload;
const surface = { querySelectorAll() { return []; } };
const result = await reviewAndApplyColorGrade({
  style: 'interview', direction: 'Keep skin tones natural',
  dependencies: {
    getStore: () => fakeStore,
    surface,
    captureFrame: async () => 'data:image/jpeg;base64,ZmFrZQ==',
    fetch: async (_url, options) => {
      sentPayload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ summary: 'The indoor footage has a slight cool cast.', grades: [
        { beat: 1, confidence: 0.9, observation: 'Lift exposure slightly.', adjustments: { exposure: 5, contrast: 107 } },
        { beat: 2, confidence: 0.88, observation: 'Cool cast; warm gently.', adjustments: { temperature: 8 } },
      ] }) };
    },
    tool: { colorGradeClip(args) { applied.push(args); return { success: true }; } },
  },
});
assert.equal(result.success, true, 'visual color review completes and applies grades');
assert.equal(result.reviewed, 2, 'two representative clips were inspected');
assert.deepEqual(applied.map(item => item.clipId), ['clip-a', 'clip-b'], 'per-scene grades map to their timeline clips and preserve hand grading');
assert.deepEqual(applied[0].adjustments, { contrast: 107, exposure: 5 }, 'AI grade is normalized before application');
assert.equal(applied[0].markManual, false, 'AI-authored correction is not mislabeled as a hand-tuned grade');
assert.equal(sentPayload.reviewMode, 'color_grade', 'visual review uses its dedicated mode');
assert.equal(sentPayload.scene.colorGradeDirection, 'Keep skin tones natural', 'user grade direction reaches vision');
assert.equal(fakeStore.seeks.at(-1), 7, 'playhead is restored after sampling');
assert.equal(fakeStore.isPlaying, true, 'playback is restored after sampling');

const fallbackApplied = [];
const fallbackResult = await reviewAndApplyColorGrade({
  style: 'interview', direction: 'Use a warm, natural look',
  dependencies: {
    getStore: () => ({ ...fakeStore, isPlaying: false, seek() {}, setIsPlaying() {} }),
    surface: { querySelectorAll() { return []; } },
    captureFrame: async () => { throw new Error('Canvas is not readable.'); },
    tool: { colorGradeClip(args) { fallbackApplied.push(args); return { success: true }; } },
  },
});
assert.equal(fallbackResult.success, true, 'a capture failure still applies the requested look');
assert.equal(fallbackResult.visuallyChecked, false, 'the result says the fallback was not visually checked');
assert.match(fallbackResult.message, /could not be checked/i, 'the user is told the visual check was unavailable');
assert.deepEqual(fallbackApplied.map(item => item.clipId), ['clip-a', 'clip-b'], 'fallback look reaches every ungraded timeline clip');
assert.deepEqual(fallbackApplied[0].adjustments, { temperature: 12, tint: 1 }, 'fallback respects the requested warm look');

const noSurfaceApplied = [];
const noSurfaceResult = await reviewAndApplyColorGrade({
  direction: 'cinematic',
  dependencies: {
    getStore: () => ({ ...fakeStore, isPlaying: false, seek() {}, setIsPlaying() {} }),
    surface: null,
    tool: { colorGradeClip(args) { noSurfaceApplied.push(args); return { success: true }; } },
  },
});
assert.equal(noSurfaceResult.success, true, 'missing preview surface does not block applying a look');
assert.deepEqual(noSurfaceApplied[0].adjustments, { contrast: 108, saturate: 96, temperature: 2, highlights: -8, shadows: 5 }, 'the requested cinematic look is used without frame review');

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const auto = read('../client/src/agent/StyleAutopilot.js');
const grader = read('../client/src/agent/visualColorGrade.js');
const route = read('../server/routes/motionRoutes.js');
const planner = read('../client/src/agent/EditPlanner.js');
const compiler = read('../client/src/agent/CommandCompiler.js');
const engine = read('../client/src/agent/MediaExecutionEngine.js');
const validator = read('../client/src/agent/ValidationService.js');
const server = read('../index.js');
const videoPlayer = read('../client/src/components/Player/VideoPlayer.jsx');
assert.match(auto, /opts\.reviewAndApplyColorGrade \|\| reviewAndApplyColorGrade/, 'Auto routes its grade step through visual review and supports a testable injected grader');
assert.match(auto, /step\.key === 'grade'/, 'the Auto grade stage uses the visual-grade path');
assert.match(grader, /captureReviewFrame/, 'the grade path captures actual player pixels');
assert.match(grader, /reviewMode: 'color_grade'/, 'grade review sends a dedicated visual-review mode');
assert.match(grader, /tool\.colorGradeClip\(/, 'vision recommendations are applied to timeline clips');
assert.match(grader, /markManual: false/, 'visual Auto grades remain distinguishable from user-authored grades');
assert.match(grader, /visuallyChecked: false/, 'fallback grading reports that no visual check was completed');
assert.match(server, /'wasm-unsafe-eval'/, 'the production CSP permits MediaPipe WebAssembly compilation');
assert.match(videoPlayer, /crossOrigin="anonymous"/, 'the native preview video opts into CORS before its source is loaded');
assert.match(route, /reviewMode === 'color_grade'/, 'the vision endpoint has a color-grade review branch');
assert.match(route, /const bounded = Math\.max\(min, Math\.min\(max, value\)\)/, 'model-authored grade values are bounded server-side');
assert.match(route, /return res\.json\(\{ mode: 'color_grade', summary:/, 'the endpoint returns sanitized, structured grade results');
assert.match(planner, /action: 'visual_color_grade'/, 'a plain grade request is planned as visual review, not a guessed LUT');
assert.match(compiler, /'reviewColorGrade'/, 'the command compiles to the visual grader');
assert.match(engine, /case 'reviewColorGrade'/, 'the edit engine invokes the visual grader');
assert.match(validator, /case 'visual_color_grade'/, 'the result is verified as a completed visual review');

console.log('Visual color-grade checks passed: timeline sampling, manual-grade preservation, pixel capture, vision routing, bounded output, and clip application.');
