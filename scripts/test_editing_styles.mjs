// R91: editing styles under the chat box (Normal / Auto), contextual cutaway
// wiring, the Reel short picker, and the Auto undo group.
// node scripts/test_editing_styles.mjs
import { register } from 'module';
register('./lib/clientLoaderHooks.mjs', import.meta.url);
import assert from 'assert/strict';
import fs from 'fs';

globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null; }, setItem(k, v) { this._m[k] = String(v); }, removeItem(k) { delete this._m[k]; } };
globalThis.window = globalThis; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {}; globalThis.innerWidth = 1200;
globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
const log = console.log; console.log = () => {}; console.warn = () => {}; console.info = () => {}; console.error = () => {};

let failures = 0;
const check = async (name, fn) => {
    try { await fn(); log(`  ok  ${name}`); } catch (e) { failures++; log(`  FAIL ${name}: ${e.message}`); }
};
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

const { default: S } = await import('../client/src/store/useTimelineStore.js');
const ES = await import('../client/src/agent/EditingStyles.js');
const { findBestShortWindow, splitSentences, rangesOutside } = await import('../client/src/agent/shortPicker.js');
const { STYLE_RECIPES } = await import('../client/src/motion/StyleRecipes.js');
const { TRANSITION_TYPES } = await import('../client/src/motion/TransitionFX.js');
const { IntentParser } = await import('../client/src/agent/IntentParser.js');
const { EditPlanner } = await import('../client/src/agent/EditPlanner.js');
const { ContextGenerator } = await import('../client/src/agent/ContextGenerator.js');
const { cacheActiveEditingSkills } = await import('../client/src/agent/EditingSkills.js');
const { runAutopilot, stopAutopilot } = await import('../client/src/agent/StyleAutopilot.js');
const { planInterviewPresentationCards, placeInterviewPresentationCards } = await import('../client/src/agent/interviewPresentationCards.js');

const tm = window.timelineManager;
function setTimeline(dur = 300, extra = {}) {
    tm.fromLegacyTracks([{ id: 'track-default-video', type: 'video', name: 'V', clips: [
        { id: 'v1', clipId: 'e1', assetId: 'a', type: 'video', name: 'IMG.MOV', start: 0, duration: dur, offset: 0, speed: 1 }] }]);
    S.setState({ tracks: tm.toLegacyTracks(), duration: dur, currentTime: 0, activeClipId: 'v1', past: [], future: [],
        uploadedFile: { name: 'IMG.MOV' }, assets: [{ id: 'a', type: 'video', name: 'IMG.MOV', duration: dur }], captions: [{ text: 'hello there', start: 0, end: 1 }], ...extra });
}
const plan = async (text) => {
    const intent = await IntentParser.parse(text);
    const p = await EditPlanner.generatePlan(intent);
    return { op: intent.operation, steps: p.plan?.steps || [] };
};

log('styles');
await check('an explicitly vertical short is created as a sidecar without changing the main ratio', async () => {
    setTimeline(180);
    const result = await plan('Fais un short vertical');
    assert.deepEqual(result.steps.map(step => step.action), ['extract_short'], JSON.stringify(result));
    assert.match(result.steps[0].reason, /Shorts panel/i);
    assert.match(result.steps[0].reason, /main edit unchanged/i);
});

await check('silence removal runs once per unique source and keeps its asset path even for a single source', () => {
    const clips = [
        { id: 'a1', assetId: 'asset-a', type: 'video', start: 0, offset: 0, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/a.mov' },
        { id: 'a2', assetId: 'asset-a', type: 'video', start: 30, offset: 30, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/a.mov?token=2' },
        { id: 'b1', assetId: 'asset-b', type: 'video', start: 60, offset: 0, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/b.mov' },
        { id: 'c1', assetId: 'asset-c', type: 'video', start: 90, offset: 0, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/c.mov' },
        { id: 'd1', assetId: 'asset-d', type: 'video', start: 120, offset: 0, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/d.mov' },
    ];
    tm.fromLegacyTracks([{ id: 'track-default-video', type: 'video', clips }]);
    S.setState({ tracks: tm.toLegacyTracks(), assets: [
        { id: 'asset-a', type: 'video', name: 'a.mov', gcsPath: 'raw/u/a.mov' },
        { id: 'asset-b', type: 'video', name: 'b.mov', gcsPath: 'raw/u/b.mov' },
        { id: 'asset-c', type: 'video', name: 'c.mov', gcsPath: 'raw/u/c.mov' },
        { id: 'asset-d', type: 'video', name: 'd.mov', gcsPath: 'raw/u/d.mov' },
    ] });
    const multi = EditPlanner.planSilenceRemoval('silence-multi', {});
    assert.equal(multi.steps.length, 4, 'four distinct sources make four detection jobs despite repeated timeline fragments');
    assert.deepEqual(multi.steps.map(step => step.asset_id), ['asset-a', 'asset-b', 'asset-c', 'asset-d']);
    assert.equal(multi.steps[0].file_path, 'raw/u/a.mov');
    tm.fromLegacyTracks([{ id: 'track-default-video', type: 'video', clips: [clips[2]] }]);
    S.setState({ tracks: tm.toLegacyTracks(), assets: [{ id: 'asset-b', type: 'video', name: 'b.mov', gcsPath: 'raw/u/b.mov' }], uploadedFile: { name: 'stale-last-import.mov' } });
    const single = EditPlanner.planSilenceRemoval('silence-single', {});
    assert.equal(single.steps[0].asset_id, 'asset-b');
    assert.equal(single.steps[0].file_path, 'raw/u/b.mov');
});

await check('source files re-imported under different asset ids are analyzed once', () => {
    const clips = [
        { id: 'same-1', assetId: 'asset-old', type: 'video', start: 0, offset: 0, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/same.mov?token=old' },
        { id: 'same-2', assetId: 'asset-new', type: 'video', start: 30, offset: 30, duration: 30, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/same.mov?token=new' },
        { id: 'other', assetId: 'asset-other', type: 'video', start: 60, offset: 0, duration: 20, speed: 1, sourceUrl: '/api/proxy/gcs-media/raw/u/other.mov' },
    ];
    tm.fromLegacyTracks([{ id: 'track-default-video', type: 'video', clips }]);
    S.setState({ tracks: tm.toLegacyTracks(), assets: [
        { id: 'asset-old', type: 'video', gcsPath: 'raw/u/same.mov' },
        { id: 'asset-new', type: 'video', gcsPath: 'raw/u/same.mov' },
        { id: 'asset-other', type: 'video', gcsPath: 'raw/u/other.mov' },
    ] });
    const steps = EditPlanner.planSilenceRemoval('dedupe-source', {} ).steps;
    assert.equal(steps.length, 2);
    assert.equal(steps[0].file_path, 'raw/u/same.mov');
    assert.deepEqual(steps[0].asset_ids, ['asset-old', 'asset-new']);
    assert.equal(steps[0].target_clip_count, 2);
    assert.equal(steps[1].file_path, 'raw/u/other.mov');
});
await check('explicitly named French filler phrases are carried to each detector step', () => {
    setTimeline(90);
    const intent = { intent: 'edit', operation: 'remove_filler_words', constraints: {}, originalPrompt: 'Enlève les fillers "en fait" et "du coup" quand ils ne servent à rien' };
    const result = EditPlanner.createPlan(intent, S.getState(), 'french-fillers');
    assert.deepEqual(result.steps[0].requested_fillers, ['en fait', 'du coup']);
});

await check('five styles, each pointing at a real recipe, transition and zoom preset', () => {
    assert.deepEqual(ES.EDITING_STYLE_IDS, ['vlog', 'talking_head', 'interview', 'podcast', 'reel']);
    for (const id of ES.EDITING_STYLE_IDS) {
        const s = ES.getEditingStyle(id);
        assert.ok(STYLE_RECIPES[s.recipeId], `${id} recipe`);
        assert.ok(TRANSITION_TYPES.includes(s.transition), `${id} transition`);
        assert.ok(['subtle', 'dynamic', 'cinematic'].includes(s.rhythmZoom), `${id} zoom`);
        assert.ok(s.guidance.length > 20 && s.guidance.length <= 300, `${id} guidance length (server caps at 300)`);
        if (['interview', 'podcast'].includes(id)) {
            if (id === 'podcast') {
                assert.match(s.guidance, /do not add decorative graphics or speaker cards/i);
                assert.equal(STYLE_RECIPES[s.recipeId].captionPack, 'podcast');
            } else {
                assert.match(s.guidance, /editable speaker introduction cards/i);
                assert.match(s.guidance, /only when the user explicitly names what and where/i);
            }
            assert.equal(STYLE_RECIPES[s.recipeId].broll, null);
            assert.equal(STYLE_RECIPES[s.recipeId].illustrations, null);
            assert.equal(STYLE_RECIPES[s.recipeId].numberPops, false);
        } else {
            assert.match(s.guidance, /b-roll/i, `${id} Normal-mode guidance should request style-appropriate cutaways`);
            assert.ok(STYLE_RECIPES[s.recipeId].broll, `${id} recipe must wire contextual cutaways in Normal and Auto edits`);
        }
    }
    assert.equal(ES.getEditingStyle('nope'), null);
    assert.equal(ES.normalizeEditingMode('auto'), 'auto');
    assert.equal(ES.normalizeEditingMode('x'), 'normal');
});
await check('non-conversation recipes can place transcript-matched vector illustrations', () => {
    for (const recipe of Object.values(STYLE_RECIPES).filter(item => !['interview', 'podcast'].includes(item.id))) {
        assert.ok(recipe.illustrations?.max > 0, `${recipe.id} has no illustration pass`);
    }
    const engine = read('../client/src/agent/MediaExecutionEngine.js');
    const tools = read('../client/src/agent/VideoEditorTools.js');
    assert.match(engine, /tools\.placeContextualIllustrations\(\{ max: recipe\.illustrations\.max \}\)/);
    assert.match(tools, /addTemplateClip\('icon'/);
    assert.match(tools, /applyPresetToClip\(clip, look\.motion/);
    assert.equal(STYLE_RECIPES.interview.illustrations, null, 'interview Auto should not add contextual decorative graphics');
    assert.equal(STYLE_RECIPES.podcast.illustrations, null, 'podcast Auto should not add contextual decorative graphics');
    assert.equal(STYLE_RECIPES.podcast.numberPops, false, 'podcast Auto should not add number graphics');
    assert.match(engine, /editingStyle === 'interview'[\s\S]*?placeInterviewPresentationCards/);
    assert.match(engine, /if \(!cleanConversationStyle\)[\s\S]*?animate_automatically/);
});
await check('generic requests and questions', () => {
    for (const t of ['edit it', 'Edit the video', 'go', '', 'monte la vidéo', 'vas-y', 'fais le montage']) assert.ok(ES.isGenericEditRequest(t), t);
    assert.ok(ES.isGenericEditRequest('I want to edit my video just like this reference video'));
    assert.ok(ES.isGenericEditRequest('Edit it like the reference video'));
    assert.ok(ES.isReferenceGuidedEditRequest('Edit it like the reference video'));
    assert.ok(ES.isGenericEditRequest('I want to edit my video just like this reference video\n\nReference media supplied by the user for guidance only (not source footage):\n- ref.mp4 (video, reference asset id: ref-1)'));
    assert.ok(ES.isGenericEditRequest('edit it\n\nReference media supplied by the user for guidance only (not source footage):\n- rush.mp4 (video, reference asset id: asset-1)'));
    assert.ok(ES.isGenericEditRequest('Edit my video.\n\nReference media supplied by the user for guidance only (not source footage):\n- rush.mp4 (video, reference asset id: asset-1)'));
    for (const t of ['cut the intro', 'edit it but keep the jokes']) assert.ok(!ES.isGenericEditRequest(t), t);
    for (const t of ['what is this video about?', 'why did you cut that', 'pourquoi tu as coupé']) assert.ok(ES.isQuestion(t), t);
    assert.ok(!ES.isQuestion('remove silences'));
});
await check('a named commercial song gets a rights note and royalty-free option, generic music does not', () => {
    const named = IntentParser.tryLocalFirst('Add the song Blinding Lights by The Weeknd');
    assert.equal(named?.operation, 'chat');
    assert.match(named.message, /copyrighted/i);
    assert.match(named.message, /royalty-free/i);
    assert.equal(IntentParser.tryLocalFirst('Add background music'), null);
    const french = IntentParser.tryLocalFirst('Ajoute la chanson Papaoutai de Stromae');
    assert.equal(french?.operation, 'chat');
    assert.match(french.message, /libre de droits/i);
});
await check('playbooks: cuts first, captions after them, levelling after cuts', () => {
    const keys = (id, req = 'edit it', facts = { hasTranscript: true }) => ES.buildAutopilotSteps(id, req, facts).map(s => s.key);
    // ROKA directs the creative pass instead of a fixed recipe. Interview and
    // podcast stay restrained by default; an explicit reference adds the
    // reference-led creative pass. Reel Pro Finish owns its own scene planner.
    assert.deepEqual(keys('talking_head'), ['cleanup', 'captions', 'creative', 'motion']);
    assert.deepEqual(keys('vlog'), ['silences', 'enhance', 'captions', 'creative', 'motion']);
    // Interview and podcast camera work is speaker driven; no generic animation pass.
    assert.deepEqual(keys('podcast'), ['cleanup', 'captions']);
    assert.deepEqual(keys('interview'), ['cleanup', 'captions', 'speaker_cards']);
    assert.deepEqual(keys('interview', 'edit it', { hasTranscript: true, hasVideoSource: true }), ['cleanup', 'multicam', 'captions', 'speaker_cards', 'grade']);
    assert.deepEqual(keys('reel'), ['short', 'vertical', 'cleanup', 'finish']);
    assert.deepEqual(keys('reel', 'go', {}), ['transcript', 'short', 'vertical', 'cleanup', 'finish']);
    const referenceSteps = ES.buildAutopilotSteps('reel', 'I want to edit my video just like this reference video', { hasTranscript: true, hasStyleReference: true });
    assert.equal(referenceSteps[0].key, 'short');
    assert.ok(referenceSteps.at(-1).prompt.includes('attached reference only as visual guidance'));
    assert.ok(/do not repeat a fixed template or style recipe/i.test(referenceSteps.at(-1).prompt));
    // A specific request runs ALONE ("animate" used to also run the clean up).
    assert.deepEqual(keys('interview', 'cut the intro'), ['request']);
    assert.deepEqual(keys('talking_head', 'animate it'), ['request']);
    assert.deepEqual(keys('podcast', 'remove the repetitions'), ['request']);
    assert.deepEqual(keys('interview', 'add a logo card at 00:12'), ['request']);
    assert.deepEqual(keys('podcast', 'add a lower third at 00:12'), ['request']);
    const interviewReference = ES.buildAutopilotSteps('interview', 'edit it like this reference', { hasTranscript: true, hasStyleReference: true }).map(step => step.prompt).join('\n');
    assert.match(interviewReference, /edit blueprint/i);
    assert.doesNotMatch(interviewReference, /speaker introduction cards/i);
    const podcastReference = ES.buildAutopilotSteps('podcast', 'edit it like this reference', { hasTranscript: true, hasStyleReference: true }).map(step => step.prompt).join('\n');
    assert.ok(!/speaker introduction cards/i.test(podcastReference));
    assert.deepEqual(keys('nope'), []);
    assert.deepEqual(keys('talking_head', 'edit it', { hasTranscript: false, visualOnly: true }), ['montage']);
    assert.deepEqual(keys('reel', 'edit it', { hasTranscript: false, visualOnly: true }), ['montage', 'vertical']);
});
await check('interview Auto detects one source despite late asset hydration and keeps existing angles untouched', () => {
    assert.equal(ES.hasSingleAngleInterviewSource(
        [{ type: 'video', assetId: 'asset-1' }, { type: 'video', assetId: 'asset-1' }],
        [],
    ), true, 'unknown asset metadata must not suppress the multicam step');
    assert.equal(ES.hasSingleAngleInterviewSource(
        [{ type: 'video', assetId: 'asset-1' }],
        [{ id: 'asset-1', type: 'video/mp4' }],
    ), true, 'MIME-style video asset types are eligible');
    assert.equal(ES.hasSingleAngleInterviewSource(
        [{ type: 'video', assetId: 'asset-1', virtualCam: { angle: 'wide' } }],
        [{ id: 'asset-1', type: 'video' }],
    ), false, 'already processed footage must not be split again');
});

await check('speaker cards require a confirmed name and only appear on that speaker close-up', () => {
    const planned = planInterviewPresentationCards({
        speakerMap: {
            SPEAKER_00: { role: 'interviewer', label: 'Interviewer', words: [{ word: 'hello', start: 5, end: 5.3 }] },
            SPEAKER_01: { role: 'guest', label: 'Guest', words: [{ word: 'thanks', start: 12, end: 12.3 }] },
        },
        videoClips: [
            { start: 0, duration: 7, offset: 0, speed: 1, virtualCam: { angle: 'wide', speaker: null } },
            { start: 2.9, duration: 2.7, offset: 2.9, speed: 1, virtualCam: { angle: 'speakerA', speaker: 'SPEAKER_00' } },
            { start: 7, duration: 10, offset: 10, speed: 1, virtualCam: { angle: 'wide', speaker: null } },
            { start: 9.4, duration: 3.2, offset: 12.4, speed: 1, virtualCam: { angle: 'speakerB', speaker: 'SPEAKER_01' } },
        ],
        duration: 17,
    });
    assert.deepEqual(planned, [], 'diarization roles and labels must never become on-screen identity text');
    const confirmed = planInterviewPresentationCards({
        speakerMap: {
            SPEAKER_00: { role: 'interviewer', label: 'Interviewer', confirmedName: 'Amina', nameConfirmed: true, identitySource: 'user', words: [{ word: 'hello', start: 5 }] },
            SPEAKER_01: { role: 'guest', label: 'Guest', name: 'Guest', words: [{ word: 'thanks', start: 12 }] },
        },
        videoClips: [
            { start: 2.9, duration: 2.7, offset: 2.9, speed: 1, virtualCam: { angle: 'speakerA', speaker: 'SPEAKER_00' } },
            { start: 9.4, duration: 3.2, offset: 12.4, speed: 1, virtualCam: { angle: 'speakerB', speaker: 'SPEAKER_01' } },
        ],
        duration: 17,
    });
    assert.deepEqual(confirmed.map(card => [card.name, card.role, card.start]), [['Amina', 'Host', 2.9]],
        'only the user-confirmed name is placed; a name-like label is still not confirmation');
    const placeholder = planInterviewPresentationCards({
        speakerMap: { spk: { name: '[Name of the person speaking]', nameConfirmed: true, identitySource: 'user', words: [{ word: 'hello', start: 0 }] } },
        videoClips: [{ start: 0, duration: 5, virtualCam: { angle: 'close', speaker: 'spk' } }],
        duration: 5,
    });
    assert.deepEqual(placeholder, [], 'bracketed and instructional placeholder text is never rendered');
    const named = planInterviewPresentationCards({
        speakerMap: { spk: { name: 'Amina', confirmedName: 'Amina', nameConfirmed: true, identitySource: 'user', jobTitleConfirmed: true, jobTitle: 'Founder', words: [{ word: 'welcome', start: 0 }] } },
        videoClips: [{ start: 0, duration: 10, offset: 0, speed: 1, virtualCam: { angle: 'close', speaker: 'spk' } }], duration: 10,
    });
    assert.deepEqual([named[0].name, named[0].role], ['Amina', 'Founder']);
    setTimeline(17, { editingStyle: 'interview', speakerMap: {
        SPEAKER_00: { role: 'interviewer', label: 'Interviewer', words: [{ word: 'hello', start: 5, end: 5.3 }] },
        SPEAKER_01: { role: 'guest', label: 'Guest', words: [{ word: 'thanks', start: 12, end: 12.3 }] },
    } });
    const liveTracks = S.getState().tracks.map(track => track.type === 'video' ? {
        ...track,
        clips: [
            { ...track.clips[0], id: 'v1a', start: 0, duration: 7, offset: 0, virtualCam: { angle: 'speakerA', speaker: 'SPEAKER_00' } },
            { ...track.clips[0], id: 'v1b', start: 7, duration: 10, offset: 7, virtualCam: { angle: 'speakerB', speaker: 'SPEAKER_01' } },
        ],
    } : track);
    S.setState({ tracks: liveTracks });
    assert.equal(placeInterviewPresentationCards(S).placed, 0, 'unconfirmed diarization labels must not create placeholder cards');
    assert.match(placeInterviewPresentationCards(S).skipped, /confirm each name/i);
    assert.equal(S.getState().setSpeakerIdentity('SPEAKER_00', { name: 'Amina', jobTitle: 'Founder' }), true);
    const placed = placeInterviewPresentationCards(S);
    assert.equal(placed.placed, 1);
    const cards = S.getState().tracks.flatMap(track => track.clips || []).filter(clip => clip.template?.kind === 'lower-third-minimal');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].template.params.name, 'Amina');
    assert.equal(cards.some(clip => /^(Interviewer|Guest|Speaker\s+\d+)$/i.test(clip.template.params.name)), false);
    assert.ok(cards.every(clip => clip.template.params.autoInterviewSpeakerId && clip.template.params.name && clip.template.params.role));
    assert.ok(cards.every(clip => clip.x === 40 && clip.duration <= 4.5));
    assert.equal(placeInterviewPresentationCards(S).placed, 0, 'rerunning the recipe must not duplicate auto speaker cards');
});
await check('pacing per style', () => {
    assert.ok(ES.stylePacing('podcast').minSilence > ES.stylePacing('talking_head').minSilence);
    assert.ok(ES.stylePacing('reel').minSilence <= 0.35);
    assert.equal(ES.stylePacing(null), null);
});

log('every playbook prompt reaches its command');
setTimeline();
const EXPECT = { captions: 'auto_captions', short: 'extract_short', vertical: 'set_aspect_ratio', silences: 'silence_removal', cleanup: 'long_form_edit', enhance: 'enhance_audio', animate: 'animate_automatically', finish: 'polish_short', recipe: 'apply_style_recipe', storyboard: 'storyboard_video', broll: 'place_contextual_broll' };
const seen = new Map();
for (const id of ES.EDITING_STYLE_IDS) for (const s of ES.buildAutopilotSteps(id, 'go', {})) if (EXPECT[s.key === 'transcript' ? 'captions' : s.key]) seen.set(s.prompt, EXPECT[s.key === 'transcript' ? 'captions' : s.key]);
for (const [prompt, op] of seen) {
    await check(`"${prompt}" → ${op}`, async () => {
        const r = await plan(prompt);
        assert.equal(r.op, op);
        assert.ok(r.steps.length > 0, 'planned');
    });
}
await check('reference-guided finish prompt routes directly to Pro Finish', async () => {
    const prompt = ES.buildAutopilotSteps('reel', 'I want to edit my video just like this reference video', {
        hasTranscript: true,
        hasStyleReference: true,
    }).at(-1).prompt;
    const result = await plan(prompt);
    assert.equal(result.op, 'polish_short');
    assert.ok(result.steps.length > 0);
});

log('short picker');
const W = (list) => list.map(([word, start, end]) => ({ word, start, end: end ?? start + 0.3 }));
function talk() {
    // 0-40 s: filler talk; 40-95 s: strong part with events; 95-150 s: more talk.
    const out = [];
    let t = 0;
    const sentence = (words, gapAfter = 0.9) => { for (const w of words) { out.push([w, t, t + 0.3]); t += 0.35; } out[out.length - 1][0] += '.'; t += gapAfter; };
    while (t < 40) sentence(['and', 'then', 'we', 'went', 'to', 'the', 'shop', 'again']);
    sentence(['here\'s', 'the', 'secret', 'nobody', 'tells', 'you', 'about', 'pricing']);
    while (t < 95) sentence(['charge', 'more', 'because', 'value', 'matters', 'more', 'than', 'cost']);
    while (t < 150) sentence(['so', 'anyway', 'we', 'packed', 'up', 'and', 'left', 'home']);
    return W(out);
}
const words = talk();
const events = [{ eventType: 'REVEAL', timelineTime: 41 }, { eventType: 'PUNCHLINE_DETECTED', timelineTime: 70 }, { eventType: 'EMPHASIS_MOMENT', timelineTime: 85 }];
await check('sentences split on pauses and punctuation', () => {
    const s = splitSentences(words);
    assert.ok(s.length > 10);
    assert.ok(s.every(x => x.end > x.start));
    assert.deepEqual(splitSentences(null), []);
});
await check('picks the hook window with the events, within bounds', () => {
    const w = findBestShortWindow(words, { events, target: 60 });
    assert.ok(w, 'found');
    const d = w.end - w.start;
    assert.ok(d >= 15 && d <= 60, `duration ${d}`);
    assert.ok(Math.abs(w.start - 40) < 2.5, `starts at the hook, got ${w.start}`);
    assert.equal(w.hookEvent, 'REVEAL');
    assert.ok(/secret/.test(w.text));
});
await check('never starts on a connector when a clean start exists', () => {
    const w = findBestShortWindow(words, { target: 30 });
    assert.ok(!/^(and|so)\b/i.test(w.text), w.text);
});
await check('too short a talk gives no window', () => {
    assert.equal(findBestShortWindow(W([['hi.', 0], ['bye.', 2]]), { target: 60 }), null);
    assert.equal(findBestShortWindow([], {}), null);
});
await check('rangesOutside keeps the window, padded', () => {
    const r = rangesOutside({ start: 40, end: 90 }, 150);
    assert.equal(r.length, 2);
    assert.ok(Math.abs(r[0][0] - 90.3) < 1e-9 && r[0][1] === 150);
    assert.ok(r[1][0] === 0 && Math.abs(r[1][1] - 39.85) < 1e-9);
    assert.deepEqual(rangesOutside({ start: 0, end: 149.9 }, 150), []);
    assert.deepEqual(rangesOutside(null, 100), []);
});

log('undo group');
await check('cuts inside a group: one undo restores timeline AND captions', () => {
    setTimeline(150, { captions: words });
    S.getState().addTemplateClip('counter', {}, { start: 1, select: false }); // an older history entry
    const beforePast = S.getState().past.length;
    const capsBefore = S.getState().captions;
    S.getState().beginHistoryGroup();
    try {
        S.getState().cutTimelineRanges([[100, 150], [0, 30]]);
        S.getState().cutTimelineRanges([[500, 600]]); // nothing to cut: drops its own snapshot
    } finally { S.getState().endHistoryGroup(); }
    assert.equal(S.getState().past.length, beforePast + 1, 'one step');
    const len = () => S.getState().tracks.find(t => t.type === 'video').clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    assert.ok(len() < 80, `cut to ${len()}`);
    S.getState().undo();
    assert.ok(Math.abs(len() - 150) < 0.01, `restored ${len()}`);
    assert.equal(S.getState().captions, capsBefore, 'captions restored');
    assert.equal(S.getState().past.length, beforePast, 'the older entry is still there');
});
await check('a group that changes nothing adds no undo step', () => {
    const n = S.getState().past.length;
    S.getState().beginHistoryGroup(); S.getState().endHistoryGroup();
    assert.equal(S.getState().past.length, n);
    assert.equal(S.getState()._historyGroupBase, null);
});
await check('a failed nested Auto job rolls back only its own work and preserves the rest of the run', () => {
    setTimeline(360);
    const countTemplates = () => S.getState().tracks.flatMap(track => track.clips || []).filter(clip => clip.type === 'template').length;
    const initialCount = countTemplates();
    const initialPast = S.getState().past.length;
    const store = S.getState();

    store.beginHistoryGroup(); // Auto run
    store.addTemplateClip('counter', { text: 'completed before retakes' }, { start: 5, select: false });
    S.getState().beginHistoryGroup(); // multi-command retake job
    S.getState().addTemplateClip('price-pop', { text: 'partial failed step' }, { start: 20, select: false });
    S.getState().cancelHistoryGroup();

    assert.equal(S.getState()._historyGroupDepth, 1, 'outer Auto group remains active');
    assert.equal(countTemplates(), initialCount + 1, 'only the failed job’s partial work was rolled back');
    S.getState().addTemplateClip('lower-third-minimal', { name: 'later motion layer', role: 'test' }, { start: 30, select: false });
    S.getState().endHistoryGroup();

    assert.equal(S.getState()._historyGroupDepth, 0);
    assert.equal(S.getState().past.length, initialPast + 1, 'the remaining Auto edits still form one undo step');
    assert.equal(countTemplates(), initialCount + 2, 'later Auto steps can continue after the failed nested job');
    S.getState().undo();
    assert.equal(countTemplates(), initialCount, 'one undo restores the state from before Auto');
});

log('store: style saved per project, mode never saved');
await check('save / load / new project', () => {
    setTimeline();
    S.getState().setEditingStyle('podcast');
    S.getState().setEditingMode('auto');
    const saved = S.getState().saveProject();
    assert.equal(saved.editingStyle, 'podcast');
    assert.equal('editingMode' in saved, false);
    S.getState().loadProject({ tracks: saved.tracks });
    assert.equal(S.getState().editingStyle, null, 'a project saved without a style opens with none');
    assert.equal(S.getState().editingMode, 'normal');
    S.getState().loadProject(saved);
    assert.equal(S.getState().editingStyle, 'podcast');
    S.getState().setEditingMode('weird');
    assert.equal(S.getState().editingMode, 'normal');
});

log('normal mode: the style fills what the request leaves open');
await check('defaults follow the style, explicit requests win', async () => {
    setTimeline();
    S.getState().setEditingStyle('reel');
    let r = await plan('make a short');
    // Shorts now have a 15-second floor and a 60-second ceiling; with no
    // explicit length the Reel style's own target (22 s) decides.
    assert.equal(r.steps[0].args.target, 22, 'a bare "make a short" follows the Reel style target');
    assert.equal(r.steps[0].args.max, 60, 'and may run up to the 60-second ceiling');
    assert.equal(r.steps[0].args.explicit, false, 'nothing explicit was asked for');
    r = await plan('make a 30 second short');
    assert.equal(r.steps[0].args.target, 30, 'an explicit length must win over the floor');
    assert.equal(r.steps[0].args.explicit, true, 'the explicit ask is not flagged for the engine');
    r = await plan('apply the style recipe');
    assert.equal(r.steps[0].args.recipeId, 'punchy');
    r = await plan('apply the podcast style recipe');
    assert.equal(r.steps[0].args.recipeId, 'podcast');
    S.getState().setEditingStyle('podcast');
    r = await plan('make it more dynamic');
    assert.equal(r.steps[0].style, 'subtle', 'generic zoom request: the style decides');
    r = await plan('make it punchy');
    assert.equal(r.steps[0].style, 'dynamic', 'named preset wins over the style');
    r = await plan('add a transition between all the clips');
    assert.equal(r.steps[0].type, 'dip');
    r = await plan('add a whip transition between all the clips');
    assert.equal(r.steps[0].type, 'whip-left');
    S.getState().setEditingStyle(null);
    r = await plan('make it punchy');
    assert.equal(r.steps[0].style, 'dynamic', 'unchanged without a style');
});
await check('LLM context carries the style', () => {
    S.getState().setEditingStyle('interview');
    const ctx = ContextGenerator.getStructuredContext();
    assert.equal(ctx.ProjectContext.editingStyle.id, 'interview');
    assert.ok(ctx.ProjectContext.editingStyle.guidance.includes('Interview'));
    S.getState().setEditingStyle(null);
    assert.equal(ContextGenerator.getStructuredContext().ProjectContext.editingStyle, null);
});

log('auto mode');
// Auto reports "no measurable change" when a step leaves the timeline as it
// found it, so runners that stand in for a real edit must change something.
const mutate = () => S.getState().addTemplateClip('counter', {}, { start: 2, select: false });
await check('runs the playbook in order as ONE undo step and reports skips', async () => {
    setTimeline(150, { captions: words });
    S.getState().setEditingStyle('talking_head');
    const prompts = [];
    const gradeDirections = [];
    const before = S.getState().past.length;
    const r = await runAutopilot('edit it', { run: async (p) => {
        prompts.push(p);
        if (p === 'Clean up the video') { S.getState().cutTimelineRanges([[140, 150]]); return { success: true, jobId: 'j1' }; }
        S.getState().addTemplateClip('counter', {}, { start: 2, select: false });
        return { success: true, jobId: 'j2' };
    }, reviewAndApplyColorGrade: async options => { gradeDirections.push(options.direction); return { success: true, changed: 1, reviewed: 2 }; } });
    assert.equal(prompts.length, 4);
    assert.deepEqual([prompts[0], prompts[1], prompts[3]], ['Clean up the video', 'Add captions', 'Animate automatically']);
    assert.equal(gradeDirections.length, 1, 'Auto invokes the visual footage-review grader');
    assert.match(gradeDirections[0], /^Apply a restrained, consistent color grade to every ungraded video clip/);
    assert.match(gradeDirections[0], /User direction: edit it/);
    assert.match(prompts[2], /^Storyboard the whole video\. ROKA Auto creative direction/);
    assert.equal(r.success, true); assert.equal(r.operation, 'auto_edit');
    assert.match(r.message, /Talking head/); assert.ok(r.details.done.includes('ROKA creative direction'));
    assert.equal(S.getState().past.length, before + 1);
    assert.equal(S.getState()._historyGroupDepth, 0);
});
await check('Reel Auto delegates captions and creative styling to one Pro Finish pass', async () => {
    setTimeline(40, { captions: words });
    S.getState().setEditingStyle('reel');
    const prompts = [];
    const gradeDirections = [];
    const r = await runAutopilot('edit it', { run: async prompt => { prompts.push(prompt); mutate(); return { success: true }; },
        reviewAndApplyColorGrade: async options => { gradeDirections.push(options.direction); return { success: true, changed: 1, reviewed: 2 }; } });
    assert.equal(prompts.length, 4);
    assert.match(gradeDirections[0], /^Apply a restrained, consistent color grade/);
    assert.deepEqual(prompts.slice(0, 3), [
        'Extract a short of the strongest moment',
        'Set the aspect ratio to 9:16',
        'Clean up the video',
    ]);
    assert.match(prompts[3], /^Pro finish for Instagram Reels\. ROKA Auto creative direction/);
    assert.equal(r.success, true);
});
await check('a weak Pro Finish composition is surfaced as needs-review, not complete', async () => {
    setTimeline(40, { captions: words });
    S.getState().setEditingStyle('reel');
    const r = await runAutopilot('edit it', { run: async prompt => /^Pro finish for Instagram Reels/.test(prompt)
        ? { success: true, details: { visualQuality: {
            status: 'needs_review', bodyScenes: 0, targetBodyScenes: 1,
            reasons: ['No transcript-led story scene was saved.'],
        } } }
        : (mutate(), { success: true }) });
    const finish = r.details?.report?.steps?.find(step => step.key === 'finish');
    assert.equal(r.details?.report?.status, 'partial');
    assert.equal(finish?.status, 'needs_review');
    assert.match(r.message, /No transcript-led story scene was saved/);
});
await check('reference-guided Reel Auto keeps reference media out of the source timeline', async () => {
    setTimeline(40, { captions: words, assets: [
        { id: 'source-video', type: 'video', name: 'source.mp4', userUploaded: true },
        { id: 'reference-video', type: 'video', name: 'reference.mp4', assistantReference: true, userUploaded: true },
    ] });
    S.getState().setEditingStyle('reel');
    const prompts = [];
    const r = await runAutopilot('I want to edit my video just like this reference video\n\nReference media supplied by the user for guidance only (not source footage):\n- reference.mp4 (video, reference asset id: reference-video)', {
        run: async prompt => { prompts.push(prompt); mutate(); return { success: true }; },
    });
    assert.equal(r.success, true);
    assert.ok(prompts.some(prompt => prompt.includes('attached reference only as visual guidance')));
    assert.ok(!prompts.some(prompt => /Create a video from the uploaded video clips/.test(prompt)));
});
await check('Auto mode builds from a video in the Media Bin and excludes a brand logo from source footage', async () => {
    S.setState({ tracks: [], assets: [
        { id: 'bin-video', type: 'video', name: 'event.mp4', userUploaded: true, url: '/media/event.mp4', duration: 12 },
        { id: 'bin-logo', type: 'image', name: 'brand-logo.png', userUploaded: true, assistantReference: true, url: '/media/logo.png' },
    ], captions: [], uploadedFile: null, past: [], future: [] });
    const prompts = [];
    const r = await runAutopilot('edit it\n\nReference media supplied by the user for guidance only (not source footage):\n- brand-logo.png (image, reference asset id: bin-logo)', {
        run: async prompt => { prompts.push(prompt); mutate(); return { success: true }; },
    });
    assert.equal(r.success, true);
    assert.match(prompts[0], /^Build an editable montage from the uploaded video clips only as the first stage of this request\./);
    // The logo may be named, but only as guidance: never as source footage.
    assert.ok(!/brand-logo/.test(prompts[0].split('Reference media supplied by the user for guidance only')[0]));
    assert.match(prompts[0], /Reference media is guidance only and must never be placed on the timeline/);
});
await check('no style picked: Talking head, said so; clarifications skipped; a throw does not stop the run', async () => {
    setTimeline(150, { captions: [] });
    S.getState().setEditingStyle(null);
    const prompts = [];
    const r = await runAutopilot('go', { run: async (p) => {
        prompts.push(p);
        if (p === 'Add captions') return { success: false, requiresClarification: true, jobId: 'x' };
        if (p === 'Animate automatically') throw new Error('boom');
        return { success: true };
    }, reviewAndApplyColorGrade: async () => ({ success: true, changed: 0, reviewed: 1 }) });
    assert.equal(prompts.length, 4);
    assert.match(r.message, /No style picked/);
    assert.match(r.message, /I need one more detail before I can finish this step/);
    assert.match(r.message, /boom/);
});
await check('stop ends the run after the current step', async () => {
    const prompts = [];
    const r = await runAutopilot('go', { styleId: 'vlog', run: async (p) => { prompts.push(p); stopAutopilot(); return { success: true }; } });
    assert.equal(prompts.length, 1);
    assert.match(r.message, /stopped/);
});
await check('nothing applied → success false', async () => {
    const r = await runAutopilot('go', { styleId: 'vlog', run: async () => ({ success: false, message: 'nope' }),
        reviewAndApplyColorGrade: async () => ({ success: false, message: 'nope' }) });
    assert.equal(r.success, false);
});
await check('French platform language localizes Auto plan labels and completion copy', async () => {
    localStorage.setItem('vibed_lang', 'fr');
    setTimeline(150, { captions: words });
    S.getState().setEditingStyle('talking_head');
    let plan = [];
    const r = await runAutopilot('edit it', { onPlan: value => { plan = value; }, run: async () => { mutate(); return { success: true }; },
        reviewAndApplyColorGrade: async () => ({ success: true, changed: 1, reviewed: 1 }) });
    assert.ok(plan.some(step => step.label === 'sous-titres'));
    assert.ok(plan.every(step => step.prompt === step.label), 'progress exposes clean labels, not internal execution prompts');
    assert.match(r.message, /Montage face caméra terminé/);
    assert.doesNotMatch(r.message, /Auto edit|color_grade|auto_captions|ROKA creative direction/i);
    localStorage.setItem('vibed_lang', 'en');
});

log('round 1 fixes');
const { sourceCoverage, packSegments } = await import('../client/src/agent/segmentPacking.js');
const { pickTransitionCuts } = await import('../client/src/motion/StyleRecipes.js');
const { fillFrameCrop } = await import('../client/src/motion/LayoutPresets.js');
await check('a second cut no longer re-opens the first one as gaps', () => {
    // After silence removal the clips show source 0-10, 15-30, 40-60 (35 s).
    const clips = [{ offset: 0, duration: 10 }, { offset: 15, duration: 15 }, { offset: 40, duration: 20 }];
    assert.deepEqual(sourceCoverage(clips), [[0, 10], [15, 30], [40, 60]]);
    // Filler pass: the server keeps the whole file minus a filler at 20-21.
    const { pieces, end } = packSegments([{ start: 0, duration: 20 }, { start: 21, duration: 39 }], clips, 0);
    assert.ok(Math.abs(end - 44) < 1e-9, `45 s shown minus the 1 s filler, got ${end}`);
    assert.ok(pieces.every((p, i) => i === 0 || Math.abs(p.outStart - (pieces[i - 1].outStart + pieces[i - 1].duration)) < 1e-9), 'no gaps');
    // Uncut clip: same as the old packing.
    const one = packSegments([{ start: 0, duration: 5 }, { start: 8, duration: 4 }], [{ offset: 0, duration: 12 }], 2);
    assert.deepEqual(one.pieces.map(p => p.outStart), [2, 7]);
    assert.equal(one.end, 11);
    // A reel cut to source 300-360: a later pass starts at 0, not at 250.
    const reel = packSegments([{ start: 0, duration: 100 }, { start: 101, duration: 400 }], [{ offset: 300, duration: 60 }], 0);
    assert.equal(reel.pieces[0].outStart, 0);
    assert.ok(Math.abs(reel.end - 60) < 1e-9);
});
await check('recipe transitions: scene changes, spaced jump cuts, capped', () => {
    const jump = Array.from({ length: 100 }, (_, i) => ({ id: 'c' + i, assetId: 'a', start: i * 3, duration: 3, offset: i * 3.4 }));
    const punchy = pickTransitionCuts(jump, STYLE_RECIPES.punchy);
    assert.ok(punchy.length > 5 && punchy.length <= 40, `punchy ${punchy.length}`);
    assert.equal(pickTransitionCuts(jump, STYLE_RECIPES.podcast).length, 0, 'podcast: no transition on jump cuts');
    const scenes = [{ id: 'a', assetId: 'x', start: 0, duration: 5, offset: 0 }, { id: 'b', assetId: 'y', start: 5, duration: 5, offset: 0 }, { id: 'c', assetId: 'y', start: 10, duration: 5, offset: 50 }];
    assert.deepEqual(pickTransitionCuts(scenes, STYLE_RECIPES.podcast), ['a', 'b']);
    assert.deepEqual(pickTransitionCuts(scenes, {}), []);
});
await check('9:16 crop is full height and follows the speaker', () => {
    const r = fillFrameCrop({ sourceAspect: 16 / 9, frameAspect: 9 / 16, bboxTrack: [{ t: 1, cx: 0.7, cy: 0.4, w: 0.2, h: 0.6 }], sourceStart: 0, duration: 5 });
    assert.equal(r.subjectAware, true); assert.equal(r.crop.cropH, 1);
    assert.ok(Math.abs(r.crop.cropW - (9 / 16) / (16 / 9)) < 1e-3);
    assert.ok(Math.abs(r.crop.cropX + r.crop.cropW / 2 - 0.7) < 1e-3, 'centred on the face');
    const c = fillFrameCrop({ sourceAspect: 16 / 9, frameAspect: 9 / 16 });
    assert.equal(c.subjectAware, false); assert.ok(Math.abs(c.crop.cropX + c.crop.cropW / 2 - 0.5) < 1e-3);
    assert.equal(fillFrameCrop({ sourceAspect: 9 / 16, frameAspect: 9 / 16 }), null, 'vertical video: nothing to crop');
});
await check('reframeToFrame crops on 9:16 and removes the crop on 16:9, one undo each', () => {
    setTimeline(30);
    S.setState({ assets: [{ id: 'a', type: 'video', name: 'IMG.MOV', duration: 30, resolution: { w: 1920, h: 1080 } }] });
    S.setState({ aspectRatio: '9:16' });
    const before = S.getState().past.length;
    const r = S.getState().reframeToFrame();
    assert.equal(r.reframed, 1);
    const cam = () => S.getState().tracks.find(t => t.type === 'video').clips[0].virtualCam;
    assert.equal(cam().reframe, '9:16'); assert.equal(cam().cropH, 1);
    assert.equal(S.getState().past.length, before + 1);
    S.setState({ aspectRatio: '16:9' });
    S.getState().reframeToFrame();
    assert.ok(!cam(), 'crop removed');
});
await check('undo restores the aspect ratio', () => {
    setTimeline(30);
    S.setState({ aspectRatio: '16:9' });
    S.getState().beginHistoryGroup();
    try { S.getState().setAspectRatio('9:16'); S.getState().addTemplateClip('counter', {}, { start: 1, select: false }); }
    finally { S.getState().endHistoryGroup(); }
    assert.equal(S.getState().aspectRatio, '9:16');
    S.getState().undo();
    assert.equal(S.getState().aspectRatio, '16:9');
    S.getState().redo();
    assert.equal(S.getState().aspectRatio, '9:16');
});
await check('silence pacing and zoom follow the style; explicit values win', async () => {
    setTimeline();
    S.getState().setEditingStyle('podcast');
    let r = await plan('Remove silences');
    assert.equal(r.steps[0].min_duration, 0.8); assert.equal(r.steps[0].padding, 0.15);
    r = await plan('clean it up and make it dynamic');
    assert.equal(r.steps.find(s => s.action === 'rhythm_zoom').style, 'subtle');
    assert.equal(r.steps.find(s => s.action === 'silence_removal').min_duration, 0.8);
    r = await plan('make it more dynamic');
    assert.equal(r.steps[0].style, 'subtle');
    r = await plan('add a cinematic zoom rhythm');
    assert.equal(r.steps[0].style, 'cinematic');
    S.getState().setEditingStyle('reel');
    r = await plan('Remove silences');
    assert.equal(r.steps[0].min_duration, 0.3);
    r = await plan('Set the aspect ratio to 9:16');
    assert.equal(r.steps[0].reframe_mode, 'face');
    S.getState().setEditingStyle(null);
    r = await plan('Remove silences');
    // 0.12 s: the floor that keeps a breath and protects word edges (2027-01-01).
    assert.equal(r.steps[0].min_duration, 0.5); assert.equal(r.steps[0].padding, 0.12);
    r = await plan('make it more dynamic');
    assert.equal(r.steps[0].style, 'dynamic');
    r = await plan('Set the aspect ratio to 9:16');
    assert.notEqual(r.steps[0].reframe_mode, 'face', 'no reframe outside the reel style');
});
await check('silence padding reaches the worker', () => {
    const cc = read('../client/src/agent/CommandCompiler.js');
    assert.ok(/padding_ms: Math\.round\(Number\(step\.padding\) \* 1000\)/.test(cc));
    const route = read('../routes/silenceRoutes.js');
    assert.ok(/Math\.min\(500, Math\.max\(0, Math\.round\(paddingMs\)\)\)/.test(route) && /duration,\s*padding_ms,/.test(route));
});
await check('no automatic rollback inside an undo group; Stop can abort; prompts wait during Auto', () => {
    assert.ok(/_historyGroupDepth > 0\) \{\s*console\.warn\('\[ValidationService\] Validation failed inside an undo group/.test(read('../client/src/agent/ValidationService.js')));
    const ej = read('../client/src/agent/EditJobManager.js');
    assert.equal((ej.match(/return this\.runPipeline\(/g) || []).length, 0);
    assert.ok((ej.match(/return await this\.runPipeline\(/g) || []).length >= 5);
    assert.ok(/if \(isAutopilotRunning\(\)\) \{/.test(read('../client/src/agent/WorkflowController.js')));
    const eng = read('../client/src/agent/MediaExecutionEngine.js');
    assert.ok(/rhythm-zoom'[\s\S]{0,400}signal: timeoutSignal\(/.test(eng));
    assert.ok(/animate-automatically'[\s\S]{0,300}signal: timeoutSignal\(/.test(eng));
    assert.ok(/packSegments\(validSegs, baseClips, effectiveRangeStart\)/.test(eng));
});
await check('talking styles anchor zoom on the face in preview', () => {
    assert.ok(/TALKING_STYLES\.has\(useTimelineStore\.getState\(\)\.editingStyle\)/.test(read('../client/src/agent/ZoomAnalyzer.js')));
    assert.ok(/\['talking_head', 'interview', 'podcast', 'reel'\]\.includes\(editingStyle\)/.test(read('../client/src/components/Player/VideoPlayer.jsx')));
});

log('wiring (static: these need the browser or the server)');
await check('Auto mode is routed in the workflow, questions excluded, Stop and timeout stop it', () => {
    const wc = read('../client/src/agent/WorkflowController.js');
    assert.ok(/const auto = !isQuestion\(userPrompt\)\s*&& \(editingMode === 'auto' \|\| isReferenceGuidedEditRequest\(userPrompt\)\)/.test(wc));
    assert.ok(/runAutopilot\(userPrompt\)/.test(wc));
    assert.ok(/cancelCurrentJob\(\) \{\s*stopAutopilot\(\)/.test(wc));
    assert.ok(/phase: 'prompt' \}\);\s*stopAutopilot\(\)/.test(wc));
});
await check('only Auto jobs skip the approval gate', () => {
    const ej = read('../client/src/agent/EditJobManager.js');
    assert.ok(/if \(options\?\.autoApprove\) this\.autoApproveJobs\.add\(jobId\)/.test(ej));
    assert.ok(/if \(!autoApproved && planFirst\)/.test(ej) && /planRequiresApproval \|\| shouldPlanFirst/.test(ej));
    assert.ok(!/processEditRequest\([^)]*autoApprove/.test(read('../client/src/components/Assistant/ReasoningPanel.jsx')));
});
await check('server keeps only a known style id and a capped guidance', () => {
    const c = read('../controllers/aiAgentController.js');
    assert.ok(/EDITING_STYLE_IDS\.includes\(proj\.editingStyle\.id\)/.test(c));
    assert.ok(/\.slice\(0, 300\)/.test(c));
});
await check('engine extract_short creates one Shorts-panel item without cutting the timeline', () => {
    const e = read('../client/src/agent/MediaExecutionEngine.js');
    const i = e.indexOf("case 'extract_short'");
    assert.ok(i > 0);
    // To the end of the case, not a fixed character count: R159 added the
    // judge call inside this handler and a 2500-char window silently stopped
    // short of the cut it is meant to be checking for.
    const end = e.indexOf("\n            case '", i + 10);
    assert.ok(end > i, 'the end of the extract_short case was not found');
    const body = e.slice(i, end);
    assert.ok(/action: 'repurpose_shorts'/.test(body));
    assert.ok(/count: 1/.test(body));
    assert.ok(/mainTimelineChanged: false/.test(body));
    assert.ok(!/cutTimelineRanges\(/.test(body));
});
await check('picker is in the desktop chat box, style syncs to the cloud', () => {
    const rp = read('../client/src/components/Assistant/ReasoningPanel.jsx');
    // R110: the picker moved into ChatComposer's desktop-only bar.
    const cc = read('../client/src/components/Assistant/ChatComposer.jsx');
    assert.ok(/<ChatComposer/.test(rp) && /hidden md:flex[^"]*">[\s\S]*?<EditingStylePicker/.test(cc));
    // R92 round B: the shorts list syncs in the same selector.
    assert.ok(/\(state\) => \[state\.tracks, state\.editingStyle(?:, state\.\w+)*\]/.test(read('../client/src/hooks/useSupabasePersistence.js')));
    for (const lang of ['en', 'fr']) {
        const j = JSON.parse(read(`../client/src/locales/${lang}/editor.json`)).editingStyles;
        for (const id of ES.EDITING_STYLE_IDS) assert.ok(j.names[id] && j.hints[id], `${lang} ${id}`);
        assert.ok(j.hints.none && j.autoPlaceholder && !/—/.test(JSON.stringify(j)), `${lang} copy`);
    }
});

log('active editing skills reach ROKA interpretation and local creative plans');
await check('skills survive normalization and are attached to rule-built scene plans', () => {
    const skill = { skillKey: 'test-premium', name: 'Premium motion', summary: 'Keep graphics coherent', instructions: 'Use a restrained visual system and readable text.', active: true };
    cacheActiveEditingSkills([skill]);
    const intent = IntentParser.validateAndNormalize({ operation: 'design_scene', confidence: 'HIGH' }, 'design a scene');
    assert.equal(intent.activeEditingSkills[0]?.name, 'Premium motion');
    const plan = EditPlanner.createPlan(intent, S.getState(), 'skill-test');
    EditPlanner.attachEditorialBrief(plan, intent, S.getState());
    assert.match(plan.steps[0].args.skillGuidance, /Premium motion/);
    assert.match(plan.editorialBrief.activeEditingSkills[0].instructions, /restrained visual system/);
    cacheActiveEditingSkills([]);
});
await check('chat interpretation and motion providers carry account-backed skill guidance', () => {
    const controller = read('../controllers/aiAgentController.js');
    const engine = read('../client/src/agent/MediaExecutionEngine.js');
    const motionRoutes = read('../server/routes/motionRoutes.js');
    const audioRoutes = read('../server/routes/audioEngineRoutes.js');
    assert.ok(/activeEditingSkills/.test(controller), 'parse-intent model context includes active skills');
    assert.ok(/skillGuidance: String\(args\.skillGuidance/.test(engine), 'execution sends skills to creative AI actions');
    assert.ok(/ACTIVE EDITING SKILLS/.test(motionRoutes), 'motion model prompt consumes skill instructions');
    assert.ok(/skillRequestsRestraint/.test(audioRoutes), 'rule-based automatic motion applies relevant restraint preferences');
});

await check('skill text never reaches the keyword-based planners', () => {
    const engine = read('../client/src/agent/MediaExecutionEngine.js');
    const provider = read('../services/motionProvider.js');
    const controller = read('../controllers/aiAgentController.js');
    assert.ok(!/\[[^\]]*skillGuidance[^\]]*\]\s*\.filter\(Boolean\)\.join/.test(engine + provider), 'a skill is never joined onto a brief');
    assert.ok(/planMotionFromBrief\(requestBrief/.test(engine) && !/planMotionFromBrief\(brief/.test(engine), 'offline motion reads only the request');
    assert.ok(!/args\.brief = /.test(controller), 'rule-built server plans keep the user brief');
});

log(failures ? `\n${failures} FAILURES` : '\nALL EDITING STYLE TESTS PASSED');
process.exit(failures ? 1 : 0);
