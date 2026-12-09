import assert from 'node:assert/strict';
import fs from 'node:fs';
const { extractCaptionTargetLanguage: language } = await import('../client/src/agent/captionTargetLanguage.js');

const cases = {
    'add captions in French': 'fr', 'translate captions into spanish': 'es', 'add captions in Japanese please': 'ja',
    'add captions in english': 'en', 'add english captions': 'en', 'add English subtitles': 'en',
    'add French captions': 'fr', 'add subtitles Spanish': 'es', 'add German captions': 'de',
    'add Italian subtitles': 'it', 'add Portuguese captions': 'pt', 'add Dutch captions': 'nl',
    'add Arabic subtitles': 'ar', 'add Hindi captions': 'hi', 'add Japanese captions': 'ja',
    'add Korean subtitles': 'ko', 'add Chinese captions': 'zh', 'add Ukrainian subtitles': 'uk',
    'ajoute des sous-titres en français': 'fr', 'ajoute des sous-titres en anglais': 'en',
    'traduis les sous-titres en espagnol': 'es', 'mets des sous-titres en arabe': 'ar', 'sous-titres en chinois': 'zh',
    'sous-titres en portugais': 'pt', 'sous-titres en japonais': 'ja', 'sous-titres en coréen': 'ko',
    'sous-titres en néerlandais': 'nl', 'sous-titres en ukrainien': 'uk',
    'add captions': null, 'add captions to the French interview': null,
};
for (const [prompt, expected] of Object.entries(cases)) assert.equal(language(prompt), expected, prompt);

// The phone sheet must always offer a way back to the options after an export.
const sheet = fs.readFileSync(new URL('../client/src/components/MobileExportSheet.jsx', import.meta.url), 'utf8');
assert.match(sheet, /if \(view === 'done'\) setShowOptions\(true\);/, 'closing the finished view resets the sheet');
assert.match(sheet, /<MobileSheet[^>]*onClose=\{handleClose\}/, 'the sheet closes through that reset');
const tools = fs.readFileSync(new URL('../client/src/agent/VideoEditorTools.js', import.meta.url), 'utf8');
assert.match(tools, /action:\s*'autoCaptions'[\s\S]*?action\.args\?\.targetLanguage[\s\S]{0,80}targetLanguage/, 'tool-routed captions preserve the requested output language');
assert.match(tools, /endpoint:\s*'\/api\/captions\/generate'/, 'tool-routed captions use the timeline caption pipeline');
console.log('Caption target language and re-export checks passed.');
