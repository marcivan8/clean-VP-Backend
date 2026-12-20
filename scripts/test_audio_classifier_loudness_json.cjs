'use strict';

const assert = require('node:assert/strict');
const { parseLoudnormStats } = require('../server/brain/media/AudioClassifier');

const summary = `ffmpeg diagnostic: {"warning":"decoder fallback"}\n[Parsed_loudnorm_0 @ 0x123]\n{\n  "input_i" : "-23.40",\n  "input_tp" : "-1.10",\n  "input_lra" : "5.20",\n  "input_thresh" : "-33.10",\n  "target_offset" : "0.00"\n}\ntrailing log text`;
assert.deepEqual(parseLoudnormStats(summary), {
    integratedLoudness: -23.4,
    loudnessRange: 5.2,
    truePeak: -1.1,
    threshold: -33.1,
});

assert.equal(parseLoudnormStats('ffmpeg failed before loudnorm produced a summary'), null);
assert.deepEqual(parseLoudnormStats('prefix {"input_i": "not-a-number"}'), {
    integratedLoudness: null,
    loudnessRange: null,
    truePeak: null,
    threshold: null,
});

console.log('✓ loudnorm JSON is isolated from brace-delimited FFmpeg diagnostics and malformed stats are safe');
