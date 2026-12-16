// Future SFX are delayed streams with leading silence. amix must not count
// those silent streams when setting the level of continuous dialogue/music.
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
const { buildAudioMixGraph } = require('../jobs/exportProcessor.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibed-source-audio-mix-'));
const base = path.join(tmp, 'dialogue.wav');
const sfx = path.join(tmp, 'sfx.wav');
const output = path.join(tmp, 'mixed.wav');

try {
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8,volume=0.2', '-c:a', 'pcm_s16le', base]);
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=48000:duration=0.12,volume=0.5', '-c:a', 'pcm_s16le', sfx]);
    const segments = Array.from({ length: 7 }, (_, index) => ({ path: sfx, startTime: index + 1 }));
    const graph = buildAudioMixGraph(segments, true);
    const args = ['-y', '-v', 'error', '-i', base];
    for (const segment of segments) args.push('-i', segment.path);
    args.push('-filter_complex', graph, '-map', '[aout]', '-c:a', 'pcm_s16le', output);
    execFileSync(ffmpeg, args);

    const pcm = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.2', '-t', '0.5', '-i', output, '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
    let peak = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    assert.ok(peak > 400, `dialogue before the first SFX was normalized down to near silence (peak ${peak})`);
    assert.match(graph, /normalize=0/, 'the mix graph must preserve authored base and SFX levels');
    console.log(`Source audio mix: passed (dialogue peak before first SFX: ${peak})`);
} catch (error) {
    console.error('Source audio mix failed:', error);
    process.exitCode = 1;
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
