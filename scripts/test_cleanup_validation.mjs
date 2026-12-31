// A "clean up" whose steps all succeeded must not be failed afterwards by the
// whole-timeline check because of an overlap that was already in the project.
// The plan starts with remove_repeated_takes, which the check did not know,
// so it ran and reported "Finished steps have been kept. An edit step could
// not be completed." Runs the REAL ValidationService and the REAL message.
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ style: {}, getContext: () => null }) };

const out = console.log;
console.log = () => {}; console.warn = () => {}; console.info = () => {};
const ValidationModule = await import('../client/src/agent/ValidationService.js');
const ValidationService = ValidationModule.default || ValidationModule.ValidationService || ValidationModule.validationService;
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
const { safeFailureMessage, plainStepReason } = await import('../client/src/agent/EditJobManager.js');
let failed = 0;
const check = (name, ok) => { out(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

// A project with a pre-existing 2 s overlap on the main video track.
useTimelineStore.getState().loadProject({
    version: '1.2', duration: 30, assets: [{ id: 'A', type: 'video' }, { id: 'B', type: 'video' }],
    tracks: [{ id: 'v1', type: 'video', name: 'Video', clips: [
        { id: 'c1', assetId: 'A', start: 0, duration: 12, offset: 0, type: 'video', url: 'a.mov' },
        { id: 'c2', assetId: 'B', start: 10, duration: 10, offset: 0, type: 'video', url: 'b.mov' },
    ] }],
});
const executed = { success: true, results: [{ success: true, engine: 'api' }, { success: true, engine: 'api' }] };
const cleanPlan = { operation: 'long_form_edit', steps: [
    { action: 'remove_repeated_takes' }, { action: 'silence_removal' }, { action: 'remove_filler_words' }, { action: 'enhance_audio' },
] };
const v = await ValidationService.validate(cleanPlan, executed);
check('a clean-up is not failed by an overlap that was already there', v.success === true);
const other = await ValidationService.validate({ operation: 'split_clip', steps: [{ action: 'trim_clip' }] }, executed);
check('...other edits still run the whole-timeline check', other.success === false);
const retakesOnly = await ValidationService.validate({ operation: 'remove_repeated_takes', steps: [{ action: 'remove_repeated_takes' }] }, executed);
check('"remove repeated takes" alone is treated the same way', retakesOnly.success === true);

out('');
const step = { label: 'Removing filler words', reason: 'Filler removal was not applied: no clip of that recording is on the timeline.' };
check('a failure names its step and its plain reason',
    safeFailureMessage('x', 'en', true, { step }) === 'Finished steps have been kept. Removing filler words could not be completed. Filler removal was not applied: no clip of that recording is on the timeline. You can undo the edit or resume. Try again.');
check('a technical reason is hidden, the step is still named',
    safeFailureMessage('x', 'en', false, { step: { label: 'Removing silences', reason: 'HTTP 500 TypeError: cannot read x' } }) === 'Removing silences could not be completed. Try again.');
check('known causes keep their own sentence', /took too long/.test(safeFailureMessage('timed out', 'en', false, { step })));
check('French keeps the generic sentence (labels are English)', /n’a pas pu aboutir/.test(safeFailureMessage('x', 'fr', false, { step })));
check('plainStepReason rejects code-ish text', plainStepReason('silence_removal failed') === '' && plainStepReason('assetId missing here') === '' && plainStepReason('No clip of that recording is left.') !== '');

out(failed ? `\n${failed} FAILURE(S)` : '\nALL CLEAN-UP VALIDATION CHECKS PASSED');
process.exit(failed ? 1 : 0);
