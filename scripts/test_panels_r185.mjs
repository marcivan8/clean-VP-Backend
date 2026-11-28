// scripts/test_panels_r185.mjs — R185: the Animation panel's template editor
// no longer crashes the editor, and the Effects panel puts effects ON THE CLIP
// (where the preview and the export read them). Runs the REAL hook against
// the REAL store.
import { register } from 'node:module';
register('./lib/jsxLoaderHooks.mjs', import.meta.url);
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = globalThis.window || globalThis;
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || ((cb) => setTimeout(() => cb(0), 0));

console.log('\n§1 the template editor (Animation panel)');
{
    const src = read('client/src/components/TemplatePanel.jsx');
    const editor = src.slice(src.indexOf('TemplateEditor'));
    const decl = editor.indexOf('const objects3d =');
    const firstUse = editor.search(/objects3d\[/);
    ok(decl !== -1 && decl < firstUse, "objects3d is declared before the effects that read it during render (reading it earlier crashed the editor)");
    ok(!/onClick=\{add3D(Camera|Light)Keyframe\}/.test(src) && /onClick=\{\(\) => add3DCameraKeyframe\(\)\}/.test(src), 'the camera and light keyframe buttons do not pass the click event in as the keyframe value');
}

console.log('\n§2 effects go on the clip');
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = () => {}; console.warn = () => {}; console.error = () => {};
const { default: React } = await import('../client/node_modules/react/index.js');
const { renderToStaticMarkup } = await import('../client/node_modules/react-dom/server.js');
const { default: store } = await import('../client/src/store/useTimelineStore.js');
const H = await import('../client/src/hooks/useClipEffects.js');
console.log = quiet.log; console.warn = quiet.warn; console.error = quiet.error;
{
    ok(H.canAddEffect('vignette') && H.canAddEffect('blur_gaussian') && H.canAddEffect('fade_in'), 'footage looks and fades can be added by hand');
    ok(!H.canAddEffect('lut_apply') && !H.canAddEffect('smart_zoom') && !H.canAddEffect('nope'), 'effects with no live render path cannot (same rule as the AI)');
    const tracks = [
        { id: 'v', type: 'video', clips: [{ id: 'cv', type: 'video', start: 0, duration: 10, effects: [{ id: 'b', order: 1 }, { id: 'a', order: 0 }] }] },
        { id: 't', type: 'text', clips: [{ id: 'ct', type: 'text', start: 0, duration: 2 }] },
    ];
    ok(H.findVideoClip(tracks, 'cv')?.track.id === 'v' && H.findVideoClip(tracks, 'ct') === null, 'only video clips take footage effects');
    ok(H.orderedEffects(tracks[0].clips[0]).map(e => e.id).join() === 'a,b', 'effects are listed in stack order');

    store.getState().loadProject({ tracks: [{ id: 'v1', type: 'video', name: 'Video', clips: [{ id: 'clip-1', type: 'video', start: 0, duration: 10, offset: 0, url: '/p.mp4' }] }], duration: 10 });
    Object.assign(store.getInitialState(), { tracks: store.getState().tracks }); // server render reads the creation state
    let api = null;
    const Probe = () => { api = H.useClipEffects('clip-1'); return null; };
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    renderToStaticMarkup(React.createElement(Probe));
    console.log = quiet.log; console.warn = quiet.warn; console.error = quiet.error;
    const clipFx = () => (store.getState().tracks[0].clips[0].effects || []);
    ok(api?.isVideoClip === true, 'the hook finds the selected video clip');
    const added = api.addEffect('vignette');
    ok(added && clipFx().map(e => e.type).join() === 'vignette', 'adding writes the effect onto clip.effects (it used to go to engine entities nothing rendered)');
    ok(clipFx()[0].params?.intensity && 'value' in clipFx()[0].params.intensity, 'with the registry config shape the renderer and the AI use');
    api.addEffect('blur_gaussian');
    api.updateEffectParams(added.id, { intensity: 0.9 });
    ok(clipFx().find(e => e.id === added.id).params.intensity.value === 0.9 && clipFx().find(e => e.id === added.id).params.intensity.max != null, 'a setting changes its value and keeps its range');
    api.toggleEffect(added.id, false);
    ok(clipFx().find(e => e.id === added.id).enabled === false, 'an effect can be switched off');
    api.addKeyframe(added.id, 'intensity', 2.5, 0.2);
    ok(clipFx().find(e => e.id === added.id).keyframes?.intensity?.[0]?.time === 2.5, 'keyframes are stored at the project playhead');
    const blurId = clipFx().find(e => e.type === 'blur_gaussian').id;
    api.reorderEffects([blurId, added.id]);
    ok(clipFx().map(e => e.type).join() === 'blur_gaussian,vignette' && clipFx().every((e, i) => e.order === i), 'reordering changes the stack order');
    api.removeEffect(blurId);
    ok(clipFx().map(e => e.type).join() === 'vignette', 'removing takes it off the clip');
    store.getState().undo();
    ok(clipFx().length === 2, 'each change is one undo step');
    ok(api.addEffect('lut_apply') === null && clipFx().length === 2, 'an effect without a live render path is refused, nothing written');
}

console.log('\n§3 wiring');
{
    const panel = read('client/src/components/Effects/EffectsPanel.jsx');
    ok(/useClipEffects\(targetId\)/.test(panel) && !/useEffects\(targetId/.test(panel), 'the Effects panel reads and writes the clip, not the engine entities');
    ok(/<AddEffectMenu inline onAdd=\{handleAddEffect\} \/>/.test(panel), 'the effects are shown inline, one tap to add');
    ok(/onApplyPreset=\{applyPreset\}/.test(panel) && /if \(onApplyPreset\) \{ onApplyPreset\(presetId\); return; \}/.test(read('client/src/components/Effects/PresetBrowser.jsx')), 'presets land on the clip too');
    for (const l of ['en', 'fr']) {
        const e = JSON.parse(read(`client/src/locales/${l}/editor.json`)).effects;
        ok(e.selectVideoClip && e.tapToAddHint, `${l}: the panel text exists`);
    }
}

console.log(`\n${'─'.repeat(60)}\nPanels R185: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
