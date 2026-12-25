import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'node:assert/strict';
import { normalizeAssistantLogDetails, userFacingAssistantText } from '../client/src/components/Assistant/assistantLogDetails.js';

const legacySteps = [{ action: 'auto_captions', status: 'success', result: { message: 'Added captions' } }];
const legacy = normalizeAssistantLogDetails(legacySteps);
assert.deepEqual(legacy.actionSteps, legacySteps, 'legacy saved detail arrays remain readable');
assert.deepEqual(legacy.reportSteps, [], 'legacy arrays have no Auto report steps');

const autoDone = [{ action: 'cleanup', status: 'success' }];
const autoReportSteps = [{ key: 'finish', details: { quality: { checked: true, score: 92 } } }];
const auto = normalizeAssistantLogDetails({ styleId: 'interview', done: autoDone, report: { steps: autoReportSteps } });
assert.deepEqual(auto.actionSteps, autoDone, 'Auto object details expose their completed action list');
assert.deepEqual(auto.reportSteps, autoReportSteps, 'Auto report details expose quality steps');

assert.deepEqual(normalizeAssistantLogDetails({ done: true, report: { steps: null } }), { actionSteps: [], reportSteps: [] },
    'malformed historical payloads render as empty details instead of throwing');

globalThis.localStorage = { getItem: key => key === 'vibed_lang' ? 'en' : null };
const english = userFacingAssistantText('ASSISTANT.EDITAPPLIED: clear_captions, virtual_multicam, apply_aesthetic_preset asset-abc-123 SPEAKER_00; video segments added');
assert.match(english, /Edit applied/);
assert.match(english, /Remove captions/);
assert.match(english, /Virtual multicamera/);
assert.match(english, /Apply visual style/);
assert.doesNotMatch(english, /asset-[a-z0-9-]+|SPEAKER_00|video segments added/i);
globalThis.localStorage = { getItem: key => key === 'vibed_lang' ? 'fr' : null };
assert.match(userFacingAssistantText('clear_captions virtual_multicam'), /Supprimer les sous-titres.*Multi-caméra virtuelle/);

console.log('Saved ROKA message checks passed: legacy/Auto payloads and user-facing labels.');
