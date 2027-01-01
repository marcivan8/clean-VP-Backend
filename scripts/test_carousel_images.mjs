// ROKA builds a carousel from the user's pictures and the facts in the request.
//   - "make a carousel…" in the Design Studio chat builds slides (not one design)
//   - pictures: Design Studio uploads + photos from the editor's media bin;
//     still frames from video clips ONLY when the request came from the editor chat
//   - every slide but the last takes a picture; short of pictures, ROKA asks
//     (Upload / fewer slides / continue) before building anything
//   - the AI analyses each picture once (same billed request) and that analysis is kept
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed++; };
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const R = await import('../client/src/design-studio/carouselRequest.js');
const C = await import('../client/src/design-studio/carousel.js');

// 1. Spotting the request
for (const t of ['Make a carousel about our new menu', 'crée un carrousel avec mes photos', 'a 5-slide LinkedIn post about the launch', 'Design an Instagram carousel'])
    check(`carousel request: "${t}"`, R.isCarouselRequest(t));
for (const t of ['make a thumbnail', 'add a slide', 'make the title bigger', '5 slides of text'])
    check(`not a carousel request: "${t}"`, !R.isCarouselRequest(t));
check('slide count read from the request', R.slideCountFromText('a 5-slide carousel') === 5 && R.slideCountFromText('carousel with eight slides') === 8 && R.slideCountFromText('carrousel de sept diapos') === 7);
check('slide count clamped to 3–10, 6 by default', R.slideCountFromText('carousel 40 slides') === 10 && R.slideCountFromText('2 slides carousel') === 3 && R.slideCountFromText('a carousel') === 6);
check('mentions of pictures are noticed', R.wantsImages('use my product photos') && R.wantsImages('avec mes images') && !R.wantsImages('about our pricing'));

// 2. Enough pictures?
const p6 = R.planCarouselImages({ slideCount: 6, have: 2, wanted: false });
check('every slide but the last needs a picture', p6.needed === 5 && p6.missing === 3 && p6.ask);
check('fewer slides is offered when it makes a real carousel', p6.fewerSlides === 3);
check('no fewer-slides option below 3 slides', R.planCarouselImages({ slideCount: 6, have: 1, wanted: true }).fewerSlides === null);
check('enough pictures: no question', !R.planCarouselImages({ slideCount: 6, have: 5, wanted: true }).ask);
const none = R.planCarouselImages({ slideCount: 6, have: 0, wanted: false });
check('no pictures and none asked for: text-only, no question', !none.ask && !none.useImages);
check('no pictures but asked for: ask', R.planCarouselImages({ slideCount: 4, have: 0, wanted: true }).ask);
const msg = R.missingImagesMessage(p6, { slideCount: 6 });
check('the question says how many are missing', /needs 5 pictures/.test(msg) && /I have 2 pictures/.test(msg) && /Upload 3 more/.test(msg) && /make 3 slides instead/.test(msg));
check('three choices: upload, fewer slides, continue', R.missingImagesActions(p6).map(a => a.id).join() === 'upload,fewer,continue');
check('only two choices when fewer slides is not possible', R.missingImagesActions(R.planCarouselImages({ slideCount: 6, have: 1, wanted: true })).map(a => a.id).join() === 'upload,continue');

// 3. Where pictures come from
const pics = R.listCarouselPictures({
    studioMedia: [{ id: 's1', name: 'Product', type: 'image', url: 'data:image/png;base64,AA', analysis: { description: 'A mug' } }, { id: 's2', type: 'image' }],
    timelineAssets: [
        { id: 'p1', name: 'team.jpg', type: 'image', url: 'blob:x' },
        { id: 'r1', name: 'ref.jpg', type: 'image', url: 'blob:y', role: 'reference' },
        { id: 'v1', name: 'interview.mp4', type: 'video', proxyUrl: '/p.mp4', duration: 60 },
    ],
});
check('Design Studio uploads and editor photos are both offered', pics.map(p => p.id).join() === 's1,bin-p1');
check('reference clips and pictures without a file are left out', !pics.some(p => p.id === 'bin-r1' || p.id === 's2'));
check('a saved analysis travels with the picture', pics[0].analysis?.description === 'A mug');
check('video clips can give up to 3 frames each', R.framesAvailable([{ id: 'v1', type: 'video' }, { id: 'v2', type: 'video' }]) === 6 && R.framesAvailable([{ id: 'p', type: 'image' }]) === 0);

// 4. Building the slides with pictures
const tpl = (extra = []) => [
    { op: 'set_background', fill: '#101010' },
    { op: 'add_layer', layer: { type: 'image', mediaId: '{{image}}', x: 0, y: 0, w: 1080, h: 800 } },
    { op: 'add_layer', layer: { type: 'text', text: '{{headline}}', x: 64, y: 860, w: 950, h: 120, fontSize: 64 } },
    { op: 'add_layer', layer: { type: 'text', text: '{{body}}', x: 64, y: 1000, w: 950, h: 120, fontSize: 32 } },
    { op: 'add_layer', layer: { type: 'text', text: '{{number}}/{{total}}', x: 900, y: 1260, w: 120, h: 40, fontSize: 24 } },
    ...extra,
];
const plain = [{ op: 'add_layer', layer: { type: 'text', text: 'PLAIN {{headline}}', x: 64, y: 400, w: 950, h: 200, fontSize: 64 } }];
const answer = {
    slides: [{ headline: 'Cover', imageId: 'a' }, { headline: 'Idea one', body: 'b', imageId: 'b' }, { headline: 'Idea two', imageId: null }, { headline: 'Follow us', imageId: null }],
    cover: { operations: tpl() }, slide: { operations: tpl() }, plain: { operations: plain },
};
const media = [{ id: 'a', url: 'data:image/jpeg;base64,AAA', name: 'A' }, { id: 'b', url: 'data:image/jpeg;base64,BBB', name: 'B' }];
const { pages } = C.buildCarouselPages(answer, { format: { w: 1080, h: 1350 }, media });
const imgs = pg => pg.layers.filter(l => l.type === 'image');
check('the cover gets its picture', imgs(pages[0]).length === 1 && imgs(pages[0])[0].src === media[0].url);
check('a content slide gets its picture', imgs(pages[1])[0]?.src === media[1].url);
check('a slide without a picture uses the text-only layout', imgs(pages[2]).length === 0 && pages[2].layers.some(l => /^PLAIN Idea two/.test(l.text || '')));
check('the last slide has no picture', imgs(pages[3]).length === 0);
const stray = C.buildCarouselPages({ ...answer, slides: [{ headline: 'X', imageId: 'zzz' }, { headline: 'Y' }, { headline: 'Z' }] }, { format: { w: 1080, h: 1350 }, media });
check('an id that is not the user’s picture is never placed', stray.pages.every(pg => imgs(pg).length === 0));
const textOnly = C.buildCarouselPages({ slides: [{ headline: 'A' }, { headline: 'B' }, { headline: 'C' }], cover: { operations: tpl() }, slide: { operations: tpl() } }, { format: { w: 1080, h: 1350 } });
check('a text-only carousel still builds (no plain template, image slot dropped)', textOnly.pages.length === 3 && textOnly.pages.every(pg => imgs(pg).length === 0) && C.carouselLooksComplete(textOnly.pages));

// 5. The server
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test';
process.env.SUPABASE_ANON_KEY ||= 'test';
const quiet = console.log; console.log = () => {};
let I = null;
try { I = require('../controllers/aiAgentController.js')._carouselInternals; } catch (e) { quiet('      (controller not loadable:', e.message.split('\n')[0], ')'); }
console.log = quiet;
if (I) {
    const thumb = 'data:image/jpeg;base64,' + 'A'.repeat(40);
    const cleaned = I.cleanCarouselImages([
        { id: 'a', name: 'Mug', kind: 'upload', thumb },
        { id: 'a', name: 'dupe' },
        { id: 'bad id!', name: 'x' },
        { id: 'f1', kind: 'frame', thumb: 'javascript:alert(1)', analysis: { description: 'A man talking', bestUse: 'cover', textSafeArea: 'left', colors: ['#112233', 'red'] } },
    ]);
    check('server: duplicate and malformed ids dropped', cleaned.map(i => i.id).join() === 'a,f1');
    check('server: only real image data is accepted as a thumbnail', cleaned[0].thumb === thumb && cleaned[1].thumb === null);
    check('server: a saved analysis is kept and cleaned', cleaned[1].analysis?.bestUse === 'cover' && cleaned[1].analysis.colors.join() === '#112233');
    check('server: at most 16 pictures', I.cleanCarouselImages(Array.from({ length: 30 }, (_, i) => ({ id: `i${i}` }))).length === 16);
    const assigned = I.assignCarouselImages([{ imageId: 'a' }, { imageId: 'a' }, { imageId: 'nope' }, { imageId: 'f1' }], cleaned);
    check('server: each picture used once, unknown ids dropped, last slide none', assigned.map(s => s.imageId).join() === 'a,,,' );
    check('server: template must carry the {{image}} slot when pictures are used', I.carouselTemplateHasImage(tpl()) && !I.carouselTemplateHasImage(plain));
    const promptWith = I.carouselPrompt({ format: { w: 1080, h: 1350 }, slideCount: 4, brief: 'Launch: 20% off until May 3', images: cleaned });
    check('server: the prompt lists the pictures with what they show', /IMAGES/.test(promptWith) && /id f1/.test(promptWith) && /A man talking/.test(promptWith) && /"plain"/.test(promptWith));
    check('server: the prompt keeps the facts and forbids invented ones', /20% off until May 3/.test(promptWith) && /Never invent statistics, prices/.test(promptWith));
    check('server: no picture section without pictures', !/IMAGES \(/.test(I.carouselPrompt({ format: {}, slideCount: 4, brief: 'x', images: [] })));
    const nothingToDo = await I.analyzeCarouselImages([{ id: 'x', analysis: { description: 'done' }, thumb }]);
    check('server: a picture already analysed is not sent to the vision model', Object.keys(nothingToDo).length === 0);
}
const ctrl = read('controllers/aiAgentController.js');
const handler = ctrl.slice(ctrl.indexOf('const designCarouselHandler'), ctrl.indexOf('function parseVisionJSON'));
check('server: still one design-model call per carousel', (handler.match(/callDesignModel\(/g) || []).length === 1);
check('server: analysis runs inside the same request and is returned', /analyzeCarouselImages\(offered\)/.test(handler) && /analyses,/.test(handler));
check('server: route still behind the AI-operation gate', /router\.post\('\/design-carousel',\s*authenticateUser, designStudioGate, aiGate, designCarouselHandler\)/.test(read('routes/aiRoutes.js')));

// 6. Wiring
const director = read('client/src/design-studio/components/DesignStudioAiDirector.jsx');
check('chat: a carousel request goes to the carousel builder', /if \(onGenerateCarousel && isCarouselRequest\(textToRun\)(?: && [^{]+)?\) \{/.test(director));
check('chat: video frames only for a request from the editor', /const frameCount = fromEditor \? framesAvailable\(timelineAssets\) : 0;/.test(director) && /fromEditor && frameCount > 0/.test(director));
check('chat: the editor flag applies to the handed-over request only', /handleExecute\(prompt, null, \{ fromEditor: initialPromptFromEditor \}\)/.test(director));
check('chat: short of pictures it asks and builds nothing', /if \(plan\.ask && !proceed\) \{[\s\S]{0,400}missingImagesMessage[\s\S]{0,700}return;/.test(director));
check('chat: upload, fewer slides and continue are handled', /choice === 'upload'/.test(director) && /choice === 'fewer'/.test(director) && /proceed: true/.test(director));
check('chat: after an upload it checks the pictures again', /setRerunAfterUpload\(true\)/.test(director) && /runCarousel\(\{ \.\.\.pending, proceed: false \}\)/.test(director));
const page = read('client/src/pages/DesignStudioPage.jsx');
check('page: pictures are sent with the request', /images,\n\s*\}\),/.test(page));
check('page: analyses are kept on the pictures, used editor pictures kept in the design', /analyses\[item\.id\] \? \{ \.\.\.item, analysis: analyses\[item\.id\] \}/.test(page) && /usedImageIds\.includes\(item\.id\)/.test(page));
check('page: the chat gets the carousel builder and the editor flag', /onGenerateCarousel=\{handleGenerateCarousel\}/.test(page) && /initialPromptFromEditor=\{rokaSource === 'editor'\}/.test(page));
check('page: handed-over requests keep up to 1800 characters of facts', (page.match(/get\('rokaPrompt'\) \|\| ''\)\.slice\(0, 1800\)/g) || []).length === 2 && /initialPrompt\.slice\(0, 1800\)/.test(page));
check('page: the editor flag survives creating the design project', /if \(rokaSource\) params\.set\('rokaSource', rokaSource\)/.test(page));
const wf = read('client/src/agent/WorkflowController.js');
check('editor chat: a carousel request opens Design Studio, marked as from the editor', /carr\?ousels\?/.test(wf) && /fromEditor: true/.test(wf) && /url\.searchParams\.set\('rokaSource', 'editor'\)/.test(wf));
check('editor chat: words like "video" or "frames" do not keep a carousel in the editor', wf.indexOf('carr?ousels?') < wf.indexOf('const asksForVideoWork'));
check('multi-step runs from the editor mark Design Studio steps too', /set\('rokaSource', 'editor'\)/.test(read('client/src/agent/runs/platformWorkflowRuntime.js')));

const strip = read('client/src/design-studio/components/SlideStrip.jsx');
check('the slide strip no longer has its own text-only "Make a carousel" form', !/Make a carousel<|Generate carousel|onGenerate/.test(strip) && !/onGenerate=/.test(page));
check('the slide strip keeps PNG and PDF export', /onExport\('zip'\)/.test(strip) && /onExport\('pdf'\)/.test(strip));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
