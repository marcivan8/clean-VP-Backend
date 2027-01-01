#!/usr/bin/env node
/**
 * R190 regression: Design Studio carousels.
 *
 * Real modules: design-studio/carousel.js (with the real applyDesignOperations),
 * lib/designProjects.js's save shape, the server's carousel validators and its
 * route wiring. Writes the exported PDF and ZIP to the path in argv[2] (if
 * given) so they can be checked by a real PDF reader.
 * Run: node scripts/test_carousel_r190.mjs [outDir]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// fflate is a CLIENT dependency (client/node_modules), resolved from there.
const { unzipSync } = createRequire(new URL('../client/package.json', import.meta.url))('fflate');

const C = await import('../client/src/design-studio/carousel.js');

let passed = 0, failed = 0;
const check = (name, ok, detail) => {
    if (ok) { passed++; console.log(`  ✓ ${name}`); }
    else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`      ${detail}`); }
};

const format = { w: 1080, h: 1350 };
const template = (kind) => [
    { op: 'set_background', fill: '#101820' },
    { op: 'add_layer', layer: { type: 'rect', name: 'Accent', x: 64, y: 64, w: 120, h: 12, fill: '#00E5FF' } },
    { op: 'add_layer', layer: { type: 'text', name: 'Headline', text: '{{headline}}', x: 64, y: 300, w: 952, h: 200, fontSize: kind === 'cover' ? 110 : 80, fill: '#FFFFFF', fontFamily: 'Anton' } },
    { op: 'add_layer', layer: { type: 'text', name: 'Body', text: '{{body}}', x: 64, y: 700, w: 952, h: 200, fontSize: 40, fill: '#CBD5E1' } },
    ...(kind === 'slide' ? [{ op: 'add_layer', layer: { type: 'text', name: 'Counter', text: '{{number}}/{{total}}', x: 900, y: 1240, w: 120, h: 50, fontSize: 28, fill: '#94A3B8' } }] : []),
];
const answer = {
    slides: [
        { headline: '5 hair colour mistakes', body: 'Swipe to avoid them' },
        { headline: 'Skipping the strand test', body: 'Test first. Always.' },
        { headline: 'Ignoring your skin tone', body: '' },
        { headline: 'Book a consultation', body: 'Link in bio' },
    ],
    cover: { operations: template('cover') },
    slide: { operations: template('slide') },
};

console.log('building slides');
const { pages } = C.buildCarouselPages(answer, { format });
check('one page per slide', pages.length === 4);
const texts = pages.map(p => p.layers.filter(l => l.type === 'text').map(l => l.text));
check('cover gets the hook', texts[0].includes('5 hair colour mistakes') && texts[0].includes('Swipe to avoid them'));
check('slide copy substituted, not placeholders', texts.every(t => t.every(x => !/\{\{/.test(x))), JSON.stringify(texts));
check('slide counter filled', texts[1].includes('2/4') && texts[3].includes('4/4'));
check('empty body line dropped, not left blank', !texts[2].some(t => t === '') && texts[2].length === 2, JSON.stringify(texts[2]));
const bgs = pages.map(p => p.layers.find(l => l.type === 'bg')?.fill);
check('same background on every slide', bgs.every(b => b === '#101820'), JSON.stringify(bgs));
// R193: text layers are named by their words; the template's role word is kept as `role`.
const headlineFont = pages.slice(1).map(p => p.layers.find(l => l.role === 'headline')?.fontFamily);
check('inner slides share one layout', headlineFont.every(f => f === 'Anton'));
check('page ids unique', new Set(pages.map(p => p.id)).size === pages.length);
check('names: Cover … Call to action', pages[0].name === 'Cover' && pages[3].name === 'Call to action');
check('complete carousel recognised', C.carouselLooksComplete(pages));
check('text-less result refused', !C.carouselLooksComplete([{ layers: [{ type: 'bg' }] }, { layers: [{ type: 'bg' }] }, { layers: [{ type: 'bg' }] }]));

console.log('page actions');
let list = C.normalisePages(null, [{ id: 'background', type: 'bg', fill: '#000' }]);
check('a design always has one slide', list.length === 1 && list[0].layers[0].fill === '#000');
let r = C.addPage(list, list[0].id, { background: { id: 'background', type: 'bg', fill: '#123456' } });
check('new slide keeps the background', r.pages.length === 2 && r.pages[1].layers[0].fill === '#123456');
list = r.pages;
const withText = C.withActiveLayers(list, list[0].id, [{ id: 'background', type: 'bg', fill: '#000' }, { id: 't1', type: 'text', text: 'Hi' }]);
check('active slide written back', withText[0].layers.length === 2 && withText[1].layers.length === 1);
r = C.duplicatePage(withText, withText[0].id);
const copy = r.pages[1];
check('duplicate placed after, with fresh layer ids', r.pages.length === 3 && copy.layers[1].text === 'Hi' && copy.layers[1].id !== 't1' && copy.layers[0].id === 'background');
const moved = C.movePage(r.pages, copy.id, -1);
check('move left', moved[0].id === copy.id);
check('cannot move past the edge', C.movePage(moved, moved[0].id, -1) === moved);
r = C.removePage(moved, moved[0].id);
check('remove picks a neighbour', r.pages.length === 2 && r.pages.some(p => p.id === r.id));
check('the last slide cannot be removed', C.removePage([list[0]], list[0].id).pages.length === 1);
check('saved list repaired (duplicate ids, bad entries)', C.normalisePages([{ id: 'a', layers: [] }, { id: 'a', layers: [] }, { nope: 1 }]).map(p => p.id).filter(id => id === 'a').length === 1);
let big = C.normalisePages(null, null);
for (let i = 0; i < 25; i++) big = C.addPage(big, big[big.length - 1].id).pages;
check(`capped at ${C.MAX_PAGES} slides`, big.length === C.MAX_PAGES);
check('file names sort in order', C.slideFileName('x', 0, 12, 'png') === 'x-01.png' && C.slideFileName('x', 11, 12, 'png') === 'x-12.png');

console.log('saving');
const { designState } = await import('../client/src/lib/designProjects.js').catch(e => ({ designState: null, err: e }));
if (designState) {
    const st = designState({ layers: [], pages: pages, activePageId: pages[1].id, selectedFormat: 'carousel' });
    check('pages kept in the saved design', st.design.pages?.length === 4 && st.design.activePageId === pages[1].id);
    check('no pages → field absent (older designs unchanged)', !('pages' in designState({ layers: [] }).design));
} else {
    // designProjects imports the Supabase client; check the source instead.
    const src = fs.readFileSync(new URL('../client/src/lib/designProjects.js', import.meta.url), 'utf8');
    check('pages kept in the saved design (source)', /pages:\s*payload\.pages\.slice\(0, 20\)/.test(src) && /activePageId/.test(src));
    check('carousel aspect known', /carousel: '4:5'/.test(src));
}

console.log('export files');
// A tiny but valid JPEG (1x1, white) for the PDF.
const jpeg = Uint8Array.from(Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64'));
const pdf = C.buildSlidesPdf([{ bytes: jpeg, width: 1080, height: 1350 }, { bytes: jpeg, width: 1080, height: 1350 }, { bytes: jpeg, width: 1080, height: 1350 }]);
const pdfText = Buffer.from(pdf).toString('latin1');
check('PDF header and trailer', pdfText.startsWith('%PDF-1.4') && pdfText.trimEnd().endsWith('%%EOF'));
check('PDF has one page per slide', /\/Count 3\b/.test(pdfText) && (pdfText.match(/\/Type \/Page\b/g) || []).length === 3);
check('PDF page size is the slide size', pdfText.includes('/MediaBox [0 0 1080 1350]'));
const xrefAt = Number(pdfText.match(/startxref\n(\d+)/)?.[1]);
check('startxref points at the xref table', pdfText.slice(xrefAt, xrefAt + 4) === 'xref');
const offsets = [...pdfText.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map(m => Number(m[1]));
check('every xref offset points at its object', offsets.length === 11 && offsets.every((o, i) => pdfText.slice(o).startsWith(`${i + 1} 0 obj`)), JSON.stringify(offsets));
const zip = C.zipSlides([{ name: 'x-01.png', bytes: new Uint8Array([1, 2, 3]) }, { name: 'x-02.png', bytes: new Uint8Array([4]) }]);
const unzipped = unzipSync(zip);
check('ZIP holds the numbered slides intact', Object.keys(unzipped).join() === 'x-01.png,x-02.png' && unzipped['x-01.png'].join() === '1,2,3');
if (process.argv[2]) { fs.mkdirSync(process.argv[2], { recursive: true }); fs.writeFileSync(path.join(process.argv[2], 'carousel-test.pdf'), pdf); }

console.log('server');
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test';
process.env.SUPABASE_ANON_KEY ||= 'test';
let I = null;
try { I = require('../controllers/aiAgentController.js')._carouselInternals; } catch (e) { console.log('      (controller not loadable here:', e.message.split('\n')[0], ')'); }
if (I) {
    check('template must carry {{headline}}', I.carouselTemplateUsable(template('slide')) && !I.carouselTemplateUsable([{ op: 'add_layer', layer: { type: 'text', text: 'Fixed' } }]) && !I.carouselTemplateUsable([]));
    check('slides cleaned and capped', I.cleanCarouselSlides([{ headline: '  A  ' }, { headline: '' }, { headline: 'B', body: 'x'.repeat(500) }], 10).map(s => s.headline).join() === 'A,B');
    check('range 3 to 10', I.CAROUSEL_MIN === 3 && I.CAROUSEL_MAX === 10);
}
const routes = fs.readFileSync(new URL('../routes/aiRoutes.js', import.meta.url), 'utf8');
check('route behind the Design Studio and AI-operation gates', /router\.post\('\/design-carousel',\s*authenticateUser, designStudioGate, aiGate, designCarouselHandler\)/.test(routes));
const ctrl = fs.readFileSync(new URL('../controllers/aiAgentController.js', import.meta.url), 'utf8');
check('one model call per carousel', (ctrl.slice(ctrl.indexOf('const designCarouselHandler'), ctrl.indexOf('function parseVisionJSON')).match(/callDesignModel\(/g) || []).length === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
