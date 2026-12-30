// A recording cut into several pieces with other clips between them. The
// clean-up used to pack every kept part in one run (overlapping the clips in
// between); the first in-place fix then moved its own new clips a second time,
// because the store gives added clips new ids. Production saw both as
// "An edit step could not be completed". This runs the REAL engine.
import { register } from 'node:module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ style: {}, getContext: () => null }) };

let failed = 0;
const out = console.log;
const check = (name, ok) => { out(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };
console.log = () => {}; console.warn = () => {}; console.info = () => {};
const { mediaExecutionEngine } = await import('../client/src/agent/MediaExecutionEngine.js');
const { default: useTimelineStore } = await import('../client/src/store/useTimelineStore.js');
const { findIntroducedTimelineIntegrityIssues, snapshotTimelineIntegrityState } = await import('../client/src/agent/timelineIntegrityDelta.js');

const mk = (id, assetId, start, duration, offset) => ({ id, assetId, start, duration, offset, type: 'video', sourceUrl: `${assetId}.mov`, url: `${assetId}.mov`, name: id });
const kept = [{ start: 0, duration: 10 }, { start: 15, duration: 15 }, { start: 40, duration: 15 }];
function run({ select = [] } = {}) {
    useTimelineStore.getState().loadProject({
        version: '1.2', duration: 70,
        assets: [{ id: 'A', type: 'video' }, { id: 'B', type: 'video' }, { id: 'C', type: 'video' }],
        tracks: [{ id: 'v1', type: 'video', name: 'Video', clips: [
            mk('A1', 'A', 0, 20, 0), mk('B', 'B', 20, 10, 0), mk('A2', 'A', 30, 20, 40), mk('A3', 'A', 50, 10, 20), mk('C', 'C', 60, 10, 0),
        ] }],
    });
    if (select.length) useTimelineStore.setState({ selectedClipIds: select });
    const before = snapshotTimelineIntegrityState(useTimelineStore.getState());
    const result = mediaExecutionEngine._applySegmentsToTimeline(kept, 'take', null, 'A');
    const state = useTimelineStore.getState();
    const clips = [...state.tracks[0].clips].sort((a, b) => a.start - b.start);
    return { result, clips, issues: findIntroducedTimelineIntegrityIssues(before, snapshotTimelineIntegrityState(state)) };
}

const a = run();
const b2 = run({ select: ['A1', 'B'] });
console.log = out;

check('the clean-up is applied in place', a.result.applied && a.result.inPlace);
check('...with no overlap or gap on the main video', a.issues.length === 0);
check('...the clip in between keeps its place in the order', a.clips.map(c => c.assetId).join('') === 'AABAAC');
check('...and moves left by what the piece before it lost', Math.abs(a.clips.find(c => c.id === 'B').start - 15) < 1e-6);
check('...later clips move left by everything removed before them', Math.abs(a.clips.find(c => c.id === 'C').start - 50) < 1e-6);
check('...each kept part sits right after the previous clip', a.clips.every((c, i) => i === 0 || Math.abs(c.start - (a.clips[i - 1].start + a.clips[i - 1].duration)) < 1e-6));
check('a selected clip that is not being cut survives the clean-up', b2.clips.some(c => c.id === 'B') && b2.issues.length === 0);

out(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
