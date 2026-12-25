// R110: the desktop chat box (ChatComposer) - Tools menu, send/stop.
// node scripts/test_chat_composer.mjs
import assert from 'assert/strict';
import fs from 'fs';
import { createRequire } from 'node:module';

const log = console.log;
let failures = 0;
const check = async (name, fn) => {
    try { await fn(); log(`  ok  ${name}`); } catch (e) { failures++; log(`  FAIL ${name}: ${e.message}`); }
};
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);

const T = await import('../client/src/components/Assistant/composerTools.js');
const D = await import('../client/src/components/Assistant/assistantDocuments.js');
const { resolveCommand, COMMAND_BY_ID } = await import('../client/src/agent/CommandRegistry.js');

log('\n-- 1. Tools: every menu item is a real command --');
await check('each tool names a registry command that exists', () => {
    for (const tool of T.COMPOSER_TOOLS) assert.ok(COMMAND_BY_ID[tool.command], `${tool.id} -> ${tool.command}`);
});
await check('each prompt resolves to ITS command, with confidence and no ambiguity', () => {
    for (const tool of T.COMPOSER_TOOLS) {
        const r = resolveCommand(tool.prompt);
        assert.equal(r.match?.id, tool.command, `${tool.id}: "${tool.prompt}" went to ${r.match?.id}`);
        assert.equal(r.confidence, 'high', `${tool.id} confidence ${r.confidence}`);
        assert.equal(r.ambiguous, false, `${tool.id} ambiguous`);
    }
});
await check('groups: every tool belongs to exactly one, flattened in menu order', () => {
    const flat = T.TOOL_GROUPS.flatMap(g => g.tools);
    assert.deepEqual(flat.map(t => t.id), T.COMPOSER_TOOLS.map(t => t.id), 'COMPOSER_TOOLS is not the groups flattened');
    assert.equal(new Set(T.TOOL_GROUPS.map(g => g.id)).size, T.TOOL_GROUPS.length, 'duplicate group id');
    for (const g of T.TOOL_GROUPS) assert.ok(g.tools.length > 0, `empty group ${g.id}`);
});
await check('group headings exist in both locales', () => {
    for (const lang of ['en', 'fr']) {
        const a = JSON.parse(read(`../client/src/locales/${lang}/editor.json`)).assistant;
        for (const g of T.TOOL_GROUPS) assert.ok(a.toolGroup?.[g.id], `${lang} toolGroup.${g.id}`);
    }
});
// R116 - TOOL_GROUPS is no longer mounted (the composer's left button is
// Styles). The DATA checks below stay: the sentence-to-command pairing is the
// expensive part and it is what would rot silently if the menu came back.
// The menu-behaviour checks moved to the Styles menu, in section 1b.
await check('tool ids are unique and every one has an icon, in both locales', () => {
    assert.equal(new Set(T.COMPOSER_TOOLS.map(t => t.id)).size, T.COMPOSER_TOOLS.length);
    for (const lang of ['en', 'fr']) {
        const a = JSON.parse(read(`../client/src/locales/${lang}/editor.json`)).assistant;
        for (const k of ['tools', 'send', 'stop']) assert.ok(a[k], `${lang}.${k}`);
        for (const tool of T.COMPOSER_TOOLS) assert.ok(a.tool?.[tool.id], `${lang} tool.${tool.id}`);
    }
    // The icon map lived in ChatComposer and went with the Tools button in
    // R116. Every entry still declares an icon name, so the menu can be
    // remounted without picking them again.
    for (const tool of T.COMPOSER_TOOLS) assert.ok(tool.icon && typeof tool.icon === 'string', `no icon on ${tool.id}`);
});

log('\n-- 2. A tool never overwrites what was typed --');
const fakeEl = (value = '') => ({ value, setSelectionRange(a, b) { this.sel = [a, b]; } });
await check('empty box: the prompt, caret at the end', () => {
    const el = fakeEl(); assert.equal(T.insertPrompt(el, 'add captions'), true);
    assert.equal(el.value, 'add captions'); assert.deepEqual(el.sel, [12, 12]);
});
await check('typed text is kept; the prompt goes on a new line', () => {
    const el = fakeEl('make it punchy  '); T.insertPrompt(el, 'remove silences');
    assert.equal(el.value, 'make it punchy\nremove silences');
});
await check('no element or an empty prompt does nothing', () => {
    assert.equal(T.insertPrompt(null, 'x'), false);
    const el = fakeEl('keep'); assert.equal(T.insertPrompt(el, '   '), false); assert.equal(el.value, 'keep');
});

log('\n-- 3. Wiring: the old behaviour survived the move --');
const rp = read('../client/src/components/Assistant/ReasoningPanel.jsx');
const cc = read('../client/src/components/Assistant/ChatComposer.jsx');
const css = read('../client/src/index.css');
await check('ReasoningPanel renders ChatComposer with the same input ref, send and stop', () => {
    assert.ok(/<ChatComposer[\s\S]*inputRef=\{inputRef\}[\s\S]*onSend=\{processCommand\}[\s\S]*onStop=\{cancelRun\}/.test(rp));
    assert.ok(!/<textarea/.test(rp), 'a second textarea would split the input');
});
await check('the in-feed Cancel and the stop button share one cancel path', () => {
    assert.equal((rp.match(/cancelCurrentJob\(\)/g) || []).length, 1);
    // The in-feed Cancel now lives in RokaWorkJournal, which gets cancelRun as onCancel.
    assert.ok(/<RokaWorkJournal[^>]*onCancel=\{cancelRun\}/.test(rp));
    assert.ok(/onClick=\{onCancel\}/.test(fs.readFileSync(new URL("../client/src/components/Assistant/RokaWorkJournal.jsx", import.meta.url), "utf8")));
});
await check('the textarea is uncontrolled and keeps the onboarding anchor', () => {
    assert.ok(/data-hint="assistant-input"/.test(cc));
    assert.ok(!/<textarea[^>]*\bvalue=/.test(cc), 'controlled textarea breaks suggestions that write .value');
});
await check('clip selection does not add controls or labels to the chat composer', () => {
    assert.ok(!/ContextChips|contextChipsFor|toggleClipSelection|selectedClipIds/.test(cc));
    assert.ok(!/chat-composer__chips|chat-composer__chip/.test(css));
});
await check('the Edit Captions shortcut is removed from the chat UI', () => {
    assert.ok(!/assistant\.editCaptions|hasCaptionClips|Persistent Edit Captions/.test(rp));
    for (const lang of ['en', 'fr']) {
        assert.equal(JSON.parse(read(`../client/src/locales/${lang}/editor.json`)).assistant.editCaptions, undefined);
    }
    assert.ok(!/chat-composer-float__caption/.test(css));
});
await check('the style picker is desktop-only; send is not', () => {
    assert.ok(/hidden md:flex[^"]*">\s*<EditingStylePicker/.test(cc));
    assert.ok(/text-\[16px\] md:text-sm/.test(cc), 'iOS zoom guard lost');
});
await check('send and stop are labelled', () => {
    for (const s of ['aria-label={t(\'assistant.send\')}', "aria-label={t('assistant.stop')}"]) {
        assert.ok(cc.includes(s), s);
    }
});
await check('composer floats over the feed while leaving scroll clearance for the last message', () => {
    assert.ok(/<aside className=\{classNames\("relative [^"]+"/.test(rp), 'panel must anchor the floating composer');
    assert.ok(/ref=\{scrollRef\} className="[^"]*overflow-y-auto[^\"]*pb-\[30rem\]/.test(rp), 'scroll feed needs bottom clearance');
    assert.ok(/<div className="chat-composer-float">[\s\S]*?<ChatComposer/.test(rp), 'composer must live in the floating overlay');
    assert.ok(/\.chat-composer-float\s*\{[^}]*position:\s*absolute;[^}]*pointer-events:\s*none;/.test(css), 'overlay must float without blocking feed interaction outside controls');
});
await check('reference documents are parsed locally and included in edit prompts', async () => {
    const file = Object.assign(new Blob(['A clear script brief']), { name: 'brief.md', lastModified: 1 });
    const parsed = await D.readAssistantDocument(file);
    assert.equal(parsed.name, 'brief.md');
    assert.equal(parsed.text, 'A clear script brief');
    assert.match(D.withAssistantDocuments('Add captions', [parsed]), /Add captions[\s\S]*--- brief\.md ---[\s\S]*A clear script brief/);
    assert.match(D.withAssistantDocuments('', [parsed], 'Use the brief'), /^Use the brief/);
    await assert.rejects(() => D.readAssistantDocument(Object.assign(new Blob(['%PDF']), { name: 'brief.pdf' })), /documentUnsupported/);
    assert.ok(/documents=\{referenceDocuments\}[\s\S]*onDocumentsChange=\{setReferenceDocuments\}/.test(rp));
    assert.ok(/withAssistantDocuments\([\s\S]*referenceDocuments/.test(rp));
});
await check('chat references use isolated storage and are never treated as editable source footage', () => {
    const cc = read('../client/src/components/Assistant/ChatComposer.jsx');
    const layout = read('../client/src/layouts/IDELayout.jsx');
    const uploadRoute = read('../routes/mediaAssetRoutes.js');
    process.env.SUPABASE_URL ||= 'http://127.0.0.1:54321';
    process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';
    process.env.SUPABASE_ANON_KEY ||= 'test-anon-key';
    const storageService = require('../services/StorageService.js');
    const proxyService = read('../client/src/services/proxyService.js');
    const engine = read('../client/src/agent/MediaExecutionEngine.js');
    const timelineStore = read('../client/src/store/useTimelineStore.js');
    const server = read('../index.js');
    assert.match(cc, /accept="[^"]*video\/\*,image\/\*"/);
    assert.match(cc, /file\.type\.startsWith\('video\/'\) \|\| file\.type\.startsWith\('image\/'\)/);
    assert.match(cc, /await onImportMedia\(mediaFiles\)/);
    assert.match(rp, /onImportMedia=\{async \(files\) =>/);
    assert.match(rp, /withAssistantMedia\(commandWithDocuments, referenceMedia/);
    assert.match(layout, /onImportMedia=\{async \(files\) => handleFileImport\(\{ target: \{ files \}, deferTimelinePlacement: true, referenceMaterial: true \}\)\}/);
    assert.match(layout, /assistantReference: Boolean\(e\.referenceMaterial\)/);
    assert.match(layout, /if \(e\.referenceMaterial\)[\s\S]*?ProxyService\.uploadReference\([\s\S]*?continue;/);
    assert.match(layout, /visualAnalysisRequested: !e\.referenceMaterial/);
    assert.match(proxyService, /\/api\/assets\/reference-upload-url/);
    assert.match(proxyService, /\/api\/assets\/complete-reference-upload/);
    assert.match(uploadRoute, /references\/\$\{userId\}\/\$\{assetId\}/);
    assert.match(uploadRoute, /is_reference: true/);
    assert.match(engine, /isReferenceAsset\(asset\)/);
    assert.match(engine, /value\.startsWith\('references\/'\)/);
    assert.match(timelineStore, /Ignored attempt to set an assistant reference as the editable source/);
    assert.match(timelineStore, /editableUploadPath\(projectData\.uploadedFilePath, updates\.assets\)/);
    assert.match(uploadRoute, /router\.post\('\/image', authenticateUser, upload\.single\('image'\)/);
    assert.equal(typeof storageService.uploadVideo, 'function', 'StorageService exports the uploadVideo static method');
    assert.match(uploadRoute, /const StorageService = require\('\.\.\/services\/StorageService\.js'\)/, 'the image route must import the class using its default CommonJS export');
    assert.doesNotMatch(uploadRoute, /const \{ StorageService \} = require\('\.\.\/services\/StorageService\.js'\)/, 'a named import would make the uploader undefined');
    assert.match(uploadRoute, /fileSize: 20 \* 1024 \* 1024/);
    assert.match(server, /app\.use\('\/api\/assets', uploadLimiter, require\('\.\/routes\/mediaAssetRoutes'\)\)/);
    const prompt = D.withAssistantMedia('edit it', [{ id: 'asset-1', name: 'rush.mp4', type: 'video' }]);
    assert.match(prompt, /edit it[\s\S]*rush\.mp4[\s\S]*asset-1/);
    assert.match(prompt, /guidance only \(not source footage\)[\s\S]*Do not place reference media on the timeline/);
});

await check('timeline shortcuts leave Ctrl+C/V and native editing keys to chat inputs', () => {
    const timeline = read('../client/src/components/Timeline/Timeline.jsx');
    const composer = read('../client/src/components/Assistant/ChatComposer.jsx');
    assert.match(timeline, /typingTarget\(document\.activeElement\) \|\| typingTarget\(e\.target\)/);
    assert.match(timeline, /\['INPUT', 'TEXTAREA', 'SELECT'\][\s\S]*node\.isContentEditable/);
    assert.match(composer, /event\.stopPropagation\(\)/);
    assert.doesNotMatch(composer, /event\.preventDefault\(\)/);
});

await check('local chat suggestions follow the selected French platform language', async () => {
    const parser = read('../client/src/agent/IntentParser.js');
    assert.match(parser, /static _buildCommandSuggestions\(prompt = ''\)[\s\S]*?const isFrench = responseLanguageForMessage\(prompt\) === 'fr' \|\| \(!prompt && isFrenchUi\(\)\)/);
    assert.match(parser, /Que souhaitez-vous modifier dans cette vidéo/);
    assert.match(parser, /Dynamiser le montage/);
        assert.match(parser, /Choisissez une action/);
});

await check('French locale is sent through both AI request paths and enforced server-side', () => {
    const parser = read('../client/src/agent/IntentParser.js');
    const planner = read('../client/src/agent/EditPlanner.js');
    const brainHook = read('../client/src/hooks/useBrain.js');
    const controller = read('../controllers/aiAgentController.js');
    const brain = read('../server/brain/EditorialBrain.js');
    const routes = read('../server/routes/brainRoutes.js');
    assert.match(parser, /responseLanguage: responseLanguageForMessage\(prompt\)/);
    assert.match(planner, /responseLanguage: intent\?\.responseLanguage \|\| responseLanguageForMessage/);
    assert.match(brainHook, /responseLanguage: uiLanguage\(\)/);
    assert.match(controller, /LANGUE DE RÉPONSE[\s\S]*Le français choisi dans les paramètres/);
    assert.match(controller, /languageInstruction = String\(responseLanguage/);
    assert.match(controller, /Write every user-facing plan field/);
    assert.match(brain, /responseLanguage[\s\S]*Write every user-facing response field/);
    assert.equal((routes.match(/responseLanguage: \/\^fr/g) || []).length, 2);
});

log(failures ? `\n${failures} FAILURES` : '\nALL CHAT COMPOSER TESTS PASSED');
process.exit(failures ? 1 : 0);
