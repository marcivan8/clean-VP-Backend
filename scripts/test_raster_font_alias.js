// A font drawn in one render must not leak into the next: the canvas font
// registry is process-wide, and a worker serves many exports.
// node scripts/test_raster_font_alias.js
'use strict';
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { loadImage, createCanvas } = require('@napi-rs/canvas');
const { prepareRasterCaptions } = require('../server/compositor/RasterCaptionCompiler.js');

const FONTS = path.join(__dirname, '..', 'client', 'public', 'fonts');
const widthWith = async (file) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raster-font-'));
    try {
        const out = prepareRasterCaptions([{
            clipId: 'c', text: 'HELLO WORLD', tokens: ['HELLO', 'WORLD'], outputStart: 0, outputEnd: 1,
            style: { fontFamily: 'x', fontSize: 80, color: '#ffffff' },
            geometry: [{ t: 0, x: 50, y: 50, scale: 1, opacity: 1, glow: 0, rotation: 0 }],
            raster: { layout: { widthFrac: 1, align: 'center', lineHeight: 1.2, wordGap: 'space' }, font: { weight: 'normal', style: 'normal' }, effects: [] },
        }], { tmpDir, frameWidth: 1920, frameHeight: 1080, pxScale: 1, resolveFont: () => path.join(FONTS, file) });
        assert.equal(out.skipped.length, 0, JSON.stringify(out.skipped));
        const png = fs.readdirSync(tmpDir).find(f => f.endsWith('.png'));
        assert.ok(png, 'no image written');
        // Width of the drawn glyphs; the image size alone follows the metrics.
        const img = await loadImage(fs.readFileSync(path.join(tmpDir, png)));
        const ctx = createCanvas(img.width, img.height).getContext('2d');
        ctx.drawImage(img, 0, 0);
        const { data } = ctx.getImageData(0, 0, img.width, img.height);
        let min = img.width, max = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 128) { const x = ((i - 3) / 4) % img.width; min = Math.min(min, x); max = Math.max(max, x); }
        return max - min;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
};
(async () => {
    const inter = await widthWith('Inter-Regular.ttf');
    const anton = await widthWith('Anton-Regular.ttf');
    assert.ok(Math.abs(inter - anton) > 20, `the second render reused the first render's font (${inter}px vs ${anton}px)`);
    assert.equal(await widthWith('Inter-Regular.ttf'), inter, 'the same font must render the same way again');
    console.log('✓ each render uses the font it asked for, whatever was rendered before it');
})().catch(err => { console.error(err.message); process.exit(1); });
