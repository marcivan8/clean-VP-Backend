import assert from 'node:assert/strict';
import fs from 'node:fs';
const { extractCaptionTargetLanguage: language } = await import('../client/src/agent/captionTargetLanguage.js');

const cases = {
    'add captions in French': 'fr', 'translate captions into spanish': 'es', 'add captions in Japanese please': 'ja',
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
console.log('Caption target language and re-export checks passed.');
