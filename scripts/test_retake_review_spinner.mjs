// The retake review pauses ROKA's "working" state while the card waits for an
// answer. After Apply or Not now the clean-up goes on, so the state must come
// back; it used to stay on "Ready" for the rest of the job. Stop keeps it off.
// Runs the REAL engine method against the REAL AI store and event bus.
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ style: {}, getContext: () => null }) };

const out = console.log;
console.log = () => {}; console.warn = () => {}; console.info = () => {};
const { mediaExecutionEngine } = await import('../client/src/agent/MediaExecutionEngine.js');
const { default: useAIStore } = await import('../client/src/store/useAIStore.js');
const { EventBus, EVENT_TYPES } = await import('../client/src/agent/EventBus.js');
console.log = out;

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };
const steps = [{ id: 'a:g1', label: 'one' }, { id: 'a:g2', label: 'two' }];

async function review(answer) {
    useAIStore.getState().setIsAnalyzing(true);
    const ctrl = new AbortController();
    let request = null;
    const off = EventBus.on(EVENT_TYPES.APPROVAL_REQUIRED, (p) => { request = p; });
    const pending = mediaExecutionEngine._reviewRetakes(steps, ctrl.signal);
    off?.();
    const whileWaiting = useAIStore.getState().isAnalyzing;
    if (answer === 'apply') EventBus.emit(EVENT_TYPES.APPROVAL_GRANTED, { jobId: request.jobId, selectedStepIds: ['a:g2'] });
    if (answer === 'deny') EventBus.emit(EVENT_TYPES.APPROVAL_DENIED, { jobId: request.jobId });
    if (answer === 'stop') ctrl.abort();
    const value = await pending;
    return { whileWaiting, after: useAIStore.getState().isAnalyzing, value, request };
}

const a = await review('apply');
check('the card has one checkbox per retake', a.request?.kind === 'take_review' && a.request.planSteps?.length === 2);
check('ROKA shows "Ready" while the card waits', a.whileWaiting === false);
check('after Apply, ROKA shows it is working again', a.after === true);
check('...and only the ticked retake is returned', JSON.stringify(a.value) === '["a:g2"]');
const d = await review('deny');
check('after Not now, ROKA shows it is working again (the clean-up goes on)', d.after === true && d.value === null);
const s = await review('stop');
check('after Stop, it stays off', s.after === false && s.value === null);

console.log(failed ? `\n${failed} FAILURE(S)` : '\nALL RETAKE REVIEW SPINNER CHECKS PASSED');
process.exit(failed ? 1 : 0);
