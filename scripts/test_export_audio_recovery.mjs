// An export must not silently lose a video's source audio when a complex
// render path emits a video-only segment. Recover from the original source,
// while keeping intentional clip mutes intact.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_KEY ||= 'test';
process.env.SUPABASE_ANON_KEY ||= 'test';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const { restoreSegmentAudioIfMissing } = require('../jobs/exportProcessor.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibed-audio-recovery-'));
const source = path.join(tmp, 'source.mp4');
const silent = path.join(tmp, 'video-only.mp4');
const recovered = path.join(tmp, 'recovered.mp4');

function audioSamples(file) {
    return execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 20 });
}

try {
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source]);
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', source, '-an', '-c:v', 'copy', silent]);
    fs.copyFileSync(silent, recovered);

    assert.equal(await restoreSegmentAudioIfMissing(recovered, source, {
        id: 'camera-motion-clip', name: 'Talking head', type: 'video',
        start: 0, offset: 0, duration: 4, speed: 1, volume: 0.8,
    }, { tmpDir: tmp, audioBitrate: '128k', trackVolume: 1 }), true);

    const bytes = audioSamples(recovered);
    const secondsWithSignal = [];
    for (let second = 0; second < 4; second++) {
        let peak = 0;
        for (let i = second * 48000 * 2; i < (second + 1) * 48000 * 2 && i < bytes.length; i += 2) {
            peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)));
        }
        if (peak > 1000) secondsWithSignal.push(second);
    }
    assert.deepEqual(secondsWithSignal, [0, 1, 2, 3], 'source audio should be continuous across the recovered clip');

    fs.copyFileSync(silent, recovered);
    assert.equal(await restoreSegmentAudioIfMissing(recovered, source, {
        id: 'intentional-mute', name: 'Muted clip', type: 'video',
        start: 0, offset: 0, duration: 4, volume: 0, muted: true,
    }, { tmpDir: tmp, trackVolume: 1 }), false, 'an intentional clip mute must not be overridden');

    console.log('Export source-audio recovery: 2 passed, 0 failed');
} catch (error) {
    console.error('Export source-audio recovery failed:', error);
    process.exitCode = 1;
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
