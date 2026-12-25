// Regression for captions across a multi-asset interview and source-time cuts.
// All four assets intentionally share a basename to prove words are selected
// by asset identity instead of whichever file most recently wrote that name.
import assert from 'node:assert/strict';
import { mapTranscriptToTimeline, listMainTrackSources } from '../client/src/timeline/transcriptMap.js';

const assets = Array.from({ length: 4 }, (_, i) => ({
    id: `asset-${i}`, type: 'video', name: 'interview.mov',
    gcsPath: `raw/user-${i}/interview.mov`,
}));
const transcriptsByAsset = Object.fromEntries(assets.map((asset, i) => [asset.id,
    Array.from({ length: 40 }, (_, n) => ({
        word: `speaker${i}-word${n}`, start: n + 0.1, end: n + 0.45,
    })),
]));
const legacyTranscripts = { 'interview.mov': transcriptsByAsset['asset-3'] };
const beforeClips = assets.map((asset, i) => ({
    id: `clip-${i}`, assetId: asset.id, type: 'video', start: i * 40, offset: 0, duration: 40, speed: 1,
}));
const tracks = clips => [{ id: 'track-default-video', type: 'video', clips }];

const before = mapTranscriptToTimeline({
    tracks: tracks(beforeClips), assets, transcripts: legacyTranscripts, transcriptsByAsset,
});
assert.equal(before.length, 160);
assert.deepEqual([...new Set(before.map(word => word.sourceAssetId))], assets.map(asset => asset.id));
assert.equal(before.filter(word => word.sourceAssetId === 'asset-0')[0].word, 'speaker0-word0');
assert.equal(before.filter(word => word.sourceAssetId === 'asset-3')[0].word, 'speaker3-word0');

// Simulate silence removal of source seconds 8–9 from each clip. The kept
// source ranges become two timeline placements with the later piece rippled.
let cursor = 0;
const afterClips = beforeClips.flatMap(clip => {
    const first = { ...clip, id: `${clip.id}-a`, start: cursor, duration: 8, offset: 0 };
    cursor += 8;
    const second = { ...clip, id: `${clip.id}-b`, start: cursor, duration: 31, offset: 9 };
    cursor += 31;
    return [first, second];
});
const after = mapTranscriptToTimeline({
    tracks: tracks(afterClips), assets, transcripts: legacyTranscripts, transcriptsByAsset,
});
assert.equal(after.length, 156);
for (const asset of assets) {
    const words = after.filter(word => word.sourceAssetId === asset.id);
    assert.equal(words.length, 39, `${asset.id} should keep its own 39 words`);
    assert.ok(words.every(word => word.word.startsWith(`speaker${assets.indexOf(asset)}-`)));
    assert.ok(!words.some(word => word.word.endsWith('word8')), 'the word inside the removed source second is absent');
}

// Select 100 stable pseudo-random captions from each mapping and check both
// identity and mapped timing against their source window to 0.3 s.
function checkHundred(mapped, placements) {
    let seed = 0x5eed1234;
    const random = () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 0x100000000);
    for (let i = 0; i < 100; i++) {
        const word = mapped[Math.floor(random() * mapped.length)];
        const placement = placements.find(clip => clip.assetId === word.sourceAssetId
            && word.start >= clip.start - 0.001 && word.start < clip.start + clip.duration);
        assert.ok(placement, `caption ${word.word} has a matching timeline placement`);
        const expected = placement.start + (word.srcStart - placement.offset) / (placement.speed || 1);
        assert.ok(Math.abs(word.start - expected) <= 0.3, `${word.word} is within 0.3s of its source mapping`);
        assert.ok(word.word.startsWith(`speaker${assets.findIndex(asset => asset.id === word.sourceAssetId)}-`));
    }
}
checkHundred(before, beforeClips);
checkHundred(after, afterClips);

const sources = listMainTrackSources(tracks(beforeClips), assets);
assert.equal(sources.length, 4, 'same-named assets remain distinct sources');
assert.deepEqual(sources.map(source => source.assetId), assets.map(asset => asset.id));

console.log('PASS: 100 sampled captions match their asset and mapped timing before and after cuts.');
