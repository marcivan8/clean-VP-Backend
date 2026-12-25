import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
globalThis.localStorage = { _m: {}, getItem(key) { return this._m[key] ?? null; }, setItem(key, value) { this._m[key] = String(value); }, removeItem(key) { delete this._m[key]; } };
const { IntentParser } = await import('../client/src/agent/IntentParser.js');

const cases = [
    ['Enlève les silences et ajoute des sous-titres', 'Remove silences and add subtitles'],
    ['Enlève le silence puis ajoute les sous-titres', 'Remove silence then add subtitles'],
    ['Supprime les silences et génère des sous-titres', 'Delete silences and generate subtitles'],
    ['Supprime le silence, crée des sous-titres', 'Delete silence, create subtitles'],
    ['Retire les silences et mets des sous-titres', 'Remove silences and add subtitles'],
    ['Retire le silence puis génère les sous-titres', 'Remove silence then generate subtitles'],
    ['Coupe les silences et ajoute les sous-titres', 'Cut silences and add subtitles'],
    ['Coupe le silence, ajoute des sous-titres', 'Cut silence, add subtitles'],
    ['Élimine les silences et crée les sous-titres', 'Eliminate silences and create subtitles'],
    ['Enlève les pauses et ajoute des sous-titres', 'Remove pauses and add subtitles'],
    ['Supprime les pauses puis mets des sous-titres', 'Remove pauses then add subtitles'],
    ['Retire les pauses et crée des sous-titres', 'Remove pauses and create subtitles'],
    ['Coupe les pauses, génère des sous-titres', 'Cut pauses, generate subtitles'],
    ['Enlève les temps morts et ajoute les sous-titres', 'Remove dead air and add subtitles'],
    ['Supprime les temps morts puis génère des sous-titres', 'Remove dead air then generate subtitles'],
    ['Enlever les silences et ajouter des sous-titres', 'Remove silences and add subtitles'],
    ['Supprimer les silences puis créer des sous-titres', 'Delete silences then create subtitles'],
    ['Retirer les silences, mettre des sous-titres', 'Remove silences, add subtitles'],
    ['Couper les silences et générer des sous-titres', 'Cut silences and generate subtitles'],
    ['Enlève les silences et ensuite ajoute des captions', 'Remove silences and then add captions'],
];

const expected = ['silence_removal', 'auto_captions'];
for (const [french, english] of cases) {
    const frenchResult = IntentParser.tryCompoundRegistry(french);
    const englishResult = IntentParser.tryCompoundRegistry(english);
    assert.equal(frenchResult?.operation, 'multi_command', `French request did not split: ${french}; result=${JSON.stringify(frenchResult)}`);
    assert.equal(englishResult?.operation, 'multi_command', `English request did not split: ${english}`);
    assert.deepEqual(frenchResult.commands.map(command => command.operation), expected, `Unexpected French actions: ${french}`);
    assert.deepEqual(englishResult.commands.map(command => command.operation), expected, `Unexpected English actions: ${english}`);
    assert.deepEqual(
        frenchResult.commands.map(command => command.operation),
        englishResult.commands.map(command => command.operation),
        `Language mismatch for pair: ${french}`,
    );
}

const unsupportedTail = IntentParser.tryCompoundRegistry('Enlève les silences et fais une action inconnue');
assert.equal(unsupportedTail?._deferToAI, true,
    'partially understood compound requests should be delegated whole to the AI parser');
const unsupportedConnector = IntentParser.tryCompoundRegistry('Enlève les silences tout en ajoutant des sous-titres');
assert.equal(unsupportedConnector?._deferToAI, true,
    'compound requests that the local splitter cannot segment should be delegated whole to the AI parser');

console.log(`French compound intent equivalence passed: ${cases.length} French/English pairs plus both AI fallback paths.`);
