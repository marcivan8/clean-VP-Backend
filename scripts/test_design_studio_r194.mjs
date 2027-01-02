// R194 regression: Design Studio work is never lost to a full browser storage,
// text is wrapped with the real font, ROKA's frame search never stops a design,
// and keyword shortcuts only fire on one short command.
// Run: node scripts/test_design_studio_r194.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (p) => path.join(here, '..', 'client', 'src', p);
const read = (p) => fs.readFileSync(src(p), 'utf8');
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}`); } };
const section = (t) => console.log(`\n── ${t}`);

// ── 1. Which copy opens ────────────────────────────────────────────────────
section('1. The account copy is the reference; revisions, not clocks');
const { chooseOpeningCopy } = await import(pathToFileURL(src('design-studio/designLocalStore.js')).href);
const cloud = { layers: [{ id: 'background', type: 'bg' }, { id: 't', type: 'text', text: 'Account' }] };
const local = { layers: [{ id: 'background', type: 'bg' }, { id: 't', type: 'text', text: 'Unsaved' }] };
let r = chooseOpeningCopy({ design: local, dirty: true, baseRevision: 'rev-2' }, cloud, 'rev-2');
ok(r.pending && r.design === local, 'unsaved changes made on the revision the account still has open (and upload)');
r = chooseOpeningCopy({ design: local, dirty: true, baseRevision: 'rev-1' }, cloud, 'rev-2');
ok(!r.pending && r.design === cloud && r.stale === local, 'a copy made on an older revision does not open, it is kept as a version');
r = chooseOpeningCopy({ design: local, dirty: true, baseRevision: null }, cloud, 'rev-2');
ok(!r.pending && r.design === cloud, 'an old localStorage copy (no revision) never opens over the account, whatever its clock says');
r = chooseOpeningCopy({ design: local, dirty: false, baseRevision: 'rev-2' }, cloud, 'rev-2');
ok(!r.pending && r.design === cloud && !r.stale, 'a clean browser copy is ignored');
r = chooseOpeningCopy(null, cloud, 'rev-2');
ok(!r.pending && r.design === cloud, 'no browser copy: the account copy opens');

// ── 2. Storage ─────────────────────────────────────────────────────────────
section('2. No design in localStorage; handed over in memory');
const page = code(read('pages/DesignStudioPage.jsx'));
const store = read('design-studio/designLocalStore.js');
ok(!/localStorage\.(?:get|set)Item\(`vp_design_studio_/.test(page), 'the studio no longer reads or writes vp_design_studio_* in localStorage');
ok(/indexedDB\.open\(/.test(store) && /migrateLegacyCopies/.test(store) && /localStorage\.removeItem\(key\)/.test(store), 'old localStorage copies are moved to IndexedDB and removed');
ok(/initialDesign=\{state\.design\}/.test(page) && /const opened = initialDesign/.test(page) && (page.match(/const parsed = opened;/g) || []).length >= 5, 'the editor starts from the loaded design in memory');
ok(!/thumbnail_url: (?:preview|dataUrl)\b/.test(page), 'no data-URL preview is stored in the local design index');
ok(/tx\.onabort/.test(store) && /resolve\(null\)/.test(store), 'a refused browser write (quota) is caught and the save carries on');

section('3. Saving: revisions, the empty guard, versions');
const dp = code(read('lib/designProjects.js'));
ok(/revision: data\.updated_at/.test(dp) && /select\('id, updated_at'\)/.test(dp), 'load and save return the server revision');
ok(/query\.eq\('updated_at', guardRevision\)/.test(dp) && /saveDesignVersion\(projectId, current\.timeline_state\.design, 'other-save'\)/.test(dp), 'a save over a newer account copy first keeps that copy as a version');
ok(/count === 0 && designContentCount\(opened\) > 0 && !sessionHadContentRef\.current/.test(page) && /setSaveBlocked\(true\)/.test(page), 'an empty design is never saved over a design that opened with content');
ok(/'before-shrink'/.test(page) && /10 \* 60 \* 1000/.test(page), 'a version is kept every 10 minutes and before a save that removes most of the design');
ok(/expectedRevision: revisionRef\.current/.test(page) && /revisionRef\.current = result\.revision/.test(page), 'every save carries the revision it was made on and stores the new one');
ok(/listDesignVersions\(projectId\)/.test(page) && /'before-restore'/.test(page), 'versions can be listed and restored, the current screen kept first');
const migration = fs.readFileSync(path.join(here, '..', 'supabase', 'migrations', '20240019_design_versions.sql'), 'utf8');
ok(/create table if not exists public\.design_versions/.test(migration) && /enable row level security/.test(migration)
   && /p\.user_id = auth\.uid\(\)/.test(migration) && /limit 20/.test(migration), 'design_versions: owner-only RLS on an owned project, 20 kept per design');

// the real count helper, without the Supabase client
const dpSrc = read('lib/designProjects.js');
const countSrc = dpSrc.slice(dpSrc.indexOf('export function designContentCount'), dpSrc.indexOf('/**', dpSrc.indexOf('export function designContentCount')));
const designContentCount = new Function(`${countSrc.replace('export ', '')}; return designContentCount;`)();
ok(designContentCount({ layers: [{ type: 'bg', id: 'background' }] }) === 0, 'a background alone counts as empty');
ok(designContentCount({ layers: [], pages: [{ layers: [{ type: 'bg' }, { type: 'text' }] }, { layers: [{ type: 'image' }] }] }) === 2, 'content is counted across every slide');

// ── 4. Fonts ───────────────────────────────────────────────────────────────
section('4. Text is measured with the real font');
let ready = false;
const listeners = {};
globalThis.document = {
    fonts: { check: () => ready, load: async () => { ready = true; return []; }, addEventListener: (t, fn) => { listeners[t] = fn; } },
    createElement: () => ({ getContext: () => ({ font: '', measureText: (t) => ({ width: t.length * (ready ? 10 : 20) }) }) }),
};
const wrap = await import(pathToFileURL(src('design-studio/textWrap.js')).href + '?fonts');
const layer = { type: 'text', text: 'DESIGN IT.', fontSize: 40, fontFamily: 'Bebas Neue', w: 150 };
ok(wrap.wrapTextLayer(layer).length === 2, 'while the font loads, the fallback is wider and the text wraps');
ok(wrap.measureCacheSize() === 0, 'widths measured with the fallback font are not remembered');
let notified = 0;
wrap.subscribeFonts(() => { notified++; });
await wrap.loadFontsForLayers([layer]);
ok(notified === 1 && wrap.wrapTextLayer(layer).length === 1, 'once the font loads, listeners redraw and the text fits on one line');
ok(wrap.measureCacheSize() > 0, 'widths measured with the real font are cached');
ok(typeof listeners.loadingdone === 'function', 'any font finishing later also clears the cache');
const canvas = read('design-studio/components/InteractiveVectorCanvas.jsx');
ok(/subscribeFonts\(setFontVersion\)/.test(canvas) && /loadFontsForLayers\(layers\)/.test(canvas), 'the canvas loads the fonts its text uses and redraws');
delete globalThis.document;

// ── 5. ROKA: frames ────────────────────────────────────────────────────────
section('5. The video frame is asked for, and never stops a design');
const { asksForVideoFrame, isShortCommand } = await import(pathToFileURL(src('design-studio/briefConstraints.js')).href);
ok(!asksForVideoFrame('Design a launch carousel: "Thumbnails, carousels and calendar", white circle, pill buttons, a cover slide'), 'a design brief mentioning thumbnails and a cover does not search the video');
ok(!asksForVideoFrame('Make a YouTube thumbnail for my video about coffee'), 'a thumbnail request alone does not search the video');
ok(asksForVideoFrame('Use a frame from my video as the background'), '"a frame from my video" searches it');
ok(asksForVideoFrame('put a still of the interview behind the title'), '"a still of the interview" searches it');
ok(asksForVideoFrame('utilise une capture de la vidéo'), 'French works too');
const dir = code(read('design-studio/components/DesignStudioAiDirector.jsx'));
ok(/const wantsSourceFrame = build && asksForVideoFrame\(routeText\)/.test(dir), 'the director uses the explicit frame check');
ok(/catch \(frameError\)/.test(dir) && /frameNote = /.test(dir) && !/fail\('I could not read frames/.test(dir), 'a frame that fails is skipped and said, the design continues');
ok(!/await fetch\(selected\.image\)/.test(dir) && /dataUrlToBlob\(selected\.image\)/.test(dir), 'the frame is decoded without fetch (the CSP refuses data: URLs)');
ok(!/await \(await fetch\((?:shot|dataUrl|preview)\)\)/.test(page), 'no data: URL is fetched anywhere in the studio page');
const { dataUrlToBlob } = await import(pathToFileURL(src('design-studio/dataUrl.js')).href);
const blob = dataUrlToBlob(`data:image/png;base64,${Buffer.from('hello').toString('base64')}`);
ok(blob.size === 5 && blob.type === 'image/png', 'a base64 data URL decodes to the right bytes and type');
let threw = false; try { dataUrlToBlob('https://example.com/a.png'); } catch { threw = true; }
ok(threw, 'a non-data URL is refused by the decoder');

// ── 6. Shortcuts ───────────────────────────────────────────────────────────
section('6. Keyword shortcuts only for one short command');
ok(isShortCommand('add a white circle') && isShortCommand('size 56') && isShortCommand('make the title red'), 'short commands keep the instant path');
ok(!isShortCommand('Make a carousel with a dark background, a white circle top left, pill buttons and the headline "SAY IT!" at size 56'), 'a long brief with "white circle" and "size 56" goes to the AI');
ok(!isShortCommand('Add a white circle. Then change the headline to size 56.'), 'two sentences go to the AI');
ok(!isShortCommand('1. circle\n2. pill'), 'a list goes to the AI');
ok(isShortCommand('change the headline to "Thumbnails, carousels, calendars and much more"'), 'commas inside quoted copy do not count');
ok(/if \(!build && isShortCommand\(textToRun\)\)/.test(dir) && /if \(isShortCommand\(text\)\) \{\s*let local = null;\s*try \{ local = await executeDesignCommand/.test(dir), 'both the chat and the all-slides run gate the local parser');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
