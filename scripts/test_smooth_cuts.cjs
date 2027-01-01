// Clean-up cuts were "rough" (2027-01-01): words clipped at the join, no
// breath between sentences, a click at hard cuts, hesitations left around
// fillers. This pins each fix against the REAL code, and checks the export
// fade with the bundled ffmpeg on real audio.
const assert = require('assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const FF = require('ffmpeg-static');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`✓ ${name}`); } catch (e) { failures++; console.log(`✗ ${name}\n    ${e.message}`); }
}

(async () => {
    console.log('\n1 · Silence cuts keep a breath and protect word edges');
    const styles = fs.readFileSync(path.join(__dirname, '../client/src/agent/EditingStyles.js'), 'utf8');
    await check('no editing style keeps less than 0.12 s around speech', () => {
        const pads = [...styles.matchAll(/pacing: \{ minSilence: [\d.]+, padding: ([\d.]+) \}/g)].map(m => Number(m[1]));
        assert.equal(pads.length, 5);
        assert.ok(pads.every(p => p >= 0.12), pads.join(','));
    });
    await check('the planner floors style padding at 0.12 s (an explicit value still wins)', () => {
        const planner = fs.readFileSync(path.join(__dirname, '../client/src/agent/EditPlanner.js'), 'utf8');
        assert.match(planner, /padding:\s+constraints\.padding\s+\|\| Math\.max\(0\.12, pace\?\.padding \|\| 0\.12\)/);
    });

    console.log('\n2 · Fillers take the pauses around them');
    const audio = require('../jobs/audioProcessor.js');
    const words = [
        { word: 'I', start: 0, end: 0.2 }, { word: 'um', start: 0.7, end: 0.9 },
        { word: 'think', start: 1.5, end: 1.8 }, { word: 'so', start: 4, end: 4.2 },
    ];
    await check('"I … um … think": the pauses go, a 0.12 s breath stays on each side', () => {
        const [c] = audio.widenFillerCuts([{ start: 0.7, end: 0.9 }], words);
        assert.ok(Math.abs(c.start - 0.32) < 1e-9 && Math.abs(c.end - 1.38) < 1e-9, JSON.stringify(c));
    });
    await check('a pause longer than 1 s next to a filler is left to the silence step', () => {
        const [c] = audio.widenFillerCuts([{ start: 0.7, end: 0.9 }], [words[0], words[1], { word: 'think', start: 2.5, end: 2.8 }]);
        assert.equal(c.end, 0.9);
        assert.ok(c.start < 0.7);
    });
    await check('a short pause is split in half, never reaching into a word', () => {
        const [c] = audio.widenFillerCuts([{ start: 1.0, end: 1.2 }], [{ word: 'a', start: 0, end: 0.9 }, { word: 'uh', start: 1.0, end: 1.2 }, { word: 'b', start: 1.3, end: 1.6 }]);
        assert.ok(Math.abs(c.start - 0.95) < 1e-9 && Math.abs(c.end - 1.25) < 1e-9, JSON.stringify(c));
    });
    await check('a long transcript is read in pieces; a failed piece falls back alone', async () => {
        const many = Array.from({ length: audio.FILLER_CHUNK_WORDS * 2 + 10 }, (_, i) => ({ word: i % 50 === 0 ? 'um' : `w${i}`, start: i * 0.4, end: i * 0.4 + 0.3 }));
        let calls = 0;
        const fake = { chat: { completions: { create: async () => {
            calls++;
            if (calls === 2) throw new Error('413 request too large');
            return { choices: [{ message: { content: '{"cuts":[]}' } }] };
        } } } };
        const cuts = await audio.gptSemanticFillerAnalysis(many, fake, 'en');
        assert.equal(calls, 3, 'three pieces');
        assert.ok(Array.isArray(cuts), 'not the all-failed null');
        const secondPiece = cuts.filter(c => c.start >= audio.FILLER_CHUNK_WORDS * 0.4 && c.start < audio.FILLER_CHUNK_WORDS * 2 * 0.4);
        assert.equal(secondPiece.length, 7, 'keyword fallback found the "um"s of the failed piece only');
    });

    console.log('\n3 · The export fades the sound at real cuts');
    const exp = require('../jobs/exportProcessor.js');
    await check('cut flags: other recording, jump in source time, speed change → cut; continuous → not', () => {
        const flags = exp.joinCutFlags([
            { assetId: 'A', offset: 0, duration: 2 }, { assetId: 'A', offset: 2, duration: 1 },   // continuous
            { assetId: 'A', offset: 5, duration: 1 },                                            // jump
            { assetId: 'B', offset: 6, duration: 1 },                                            // other file
            { assetId: 'B', offset: 7, duration: 1, speed: 2 },                                  // speed
        ]);
        assert.deepEqual(flags, [false, true, true, true]);
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoothcut-'));
    const seg = (name, freq) => {
        const out = path.join(tmp, name);
        execFileSync(FF, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=1`,
            '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', out]);
        return out;
    };
    // Level of the 5 ms right at the join, decoded as raw samples.
    const levelAtJoin = (file) => {
        const pcm = execFileSync(FF, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 64 << 20 });
        const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
        const at = 48000; // 1.0 s
        let peak = 0;
        for (let i = at - 120; i < at + 120; i++) peak = Math.max(peak, Math.abs(samples[i] || 0));
        let ref = 0;
        for (let i = 24000; i < 24240; i++) ref = Math.max(ref, Math.abs(samples[i] || 0));
        return peak / ref;
    };
    try {
        const a = seg('a.mp4', 440), b = seg('b.mp4', 660);
        const outCut = path.join(tmp, 'cut.mp4'), outFlat = path.join(tmp, 'flat.mp4');
        await exp.joinSegments([a, b], outCut, { tmpDir: tmp, durations: [1, 1], cuts: [true] });
        await exp.joinSegments([a, b], outFlat, { tmpDir: tmp, durations: [1, 1], cuts: [false] });
        const cutLevel = levelAtJoin(outCut), flatLevel = levelAtJoin(outFlat);
        await check(`at a real cut the sound dips to near silence (${cutLevel.toFixed(2)} of full level)`, () => assert.ok(cutLevel < 0.5));
        await check(`at a continuous join it does not (${flatLevel.toFixed(2)})`, () => assert.ok(flatLevel > 0.8));
        await check('the faded join keeps its exact sound length (2.000 s)', () => {
            const pcm = execFileSync(FF, ['-v', 'error', '-i', outCut, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 64 << 20 });
            const secs = pcm.length / 2 / 48000;
            assert.ok(Math.abs(secs - 2) < 0.03, `${secs.toFixed(3)} s`);
        });
    } catch (e) {
        failures++; console.log(`✗ real ffmpeg join\n    ${e.message}`);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    console.log('\n4 · Retakes use gpt-4o and look for reworded takes');
    const det = require('../services/retakeDetector.js');
    await check('lines sharing most of their meaningful words are listed as reworded candidates', () => {
        const lines = [
            { start: 0, end: 3, text: 'We grew really fast during the first year' },
            { start: 4, end: 7, text: 'Honestly the weather was nice' },
            { start: 8, end: 11, text: 'During our first year we grew really fast' },
        ];
        const pairs = det.findRewordedCandidates(lines);
        assert.equal(pairs.length, 1);
        assert.equal(pairs[0].a.start, 0); assert.equal(pairs[0].b.start, 8);
    });
    await check('the prompt carries those candidates and the reworded-retake instruction', () => {
        const mk = (t, s) => t.split(' ').map((w, i) => ({ word: w, start: s + i * 0.35, end: s + i * 0.35 + 0.3 }));
        const words = [...mk('We grew really fast during the first year.', 0), ...mk('During our first year we grew really fast.', 5)];
        const prompt = det.buildPrompt(words);
        assert.match(prompt, /same idea again in different words/i);
        assert.match(prompt, /0\.0s ↔ 5\.0s/);
    });
    await check('the route asks gpt-4o first', () => {
        const ctrl = fs.readFileSync(path.join(__dirname, '../controllers/aiAgentController.js'), 'utf8');
        assert.match(ctrl, /RETAKE_OPENAI_MODEL \|\| 'gpt-4o',/);
    });

    console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL SMOOTH-CUT CHECKS PASSED');
    process.exit(failures ? 1 : 0);
})();
