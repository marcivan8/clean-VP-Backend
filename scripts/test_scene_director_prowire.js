/**
 * scripts/test_scene_director_prowire.js
 *
 *   node scripts/test_scene_director_prowire.js
 *
 * R102 — the full SceneDirector (composeSceneFromBrief), auto-triggered from
 * polishShort()'s hook + a new CTA-outro layer, instead of only ever
 * reachable through the manual "design_scene" command. Verifies:
 *   1. With no scenePlan, polishShort behaves EXACTLY as before (single
 *      static title, no CTA) — the new path is additive, never a
 *      regression when AI is unavailable.
 *   2. With a real scenePlan, the hook becomes a multi-beat AI-directed
 *      sequence, and a CTA outro appears near the end when the plan has one.
 *   3. SceneDirector's own "never invent claims" rule is respected: a
 *      scenePlan with no usable text produces no placeholder beats.
 *   4. A short too brief to fit both a hook and a CTA skips the CTA rather
 *      than overlapping it with the hook.
 */

'use strict';

let failures = 0;
const check = (name, cond, detail) => {
    if (cond) console.log(`  ✓ ${name}`);
    else { failures++; console.error(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`); }
};

const BASE_PROFILE = { id: 'tiktok', hookSeconds: 1.5, safeZone: { top: 0.12, bottom: 0.18, left: 0.06, right: 0.06 }, captionY: 70, sfx: 'full' };
const FULL_LAYERS = { title: true, cta: true, captions: true, camera: true, numbers: true, graphics: true };

const builtFor = (duration) => ({
    tracks: [{ id: 'track-video', type: 'video', name: 'Video', clips: [{ id: 'v1', type: 'video', start: 0, duration }] }],
    duration,
    aspectRatio: '9:16',
});

const idsOf = (tracks, prefix) => tracks.flatMap(t => t.clips || []).filter(c => String(c.id || '').startsWith(prefix)).map(c => c.id);

async function main() {
    const { polishShort } = await import('../client/src/agent/shortPolish.js');

    // ── 1. No scenePlan: unchanged single-title behaviour, no CTA ──────────
    {
        const result = polishShort(builtFor(20), BASE_PROFILE, {
            words: [{ word: 'Here', start: 0.1 }, { word: 'is', start: 0.3 }, { word: 'a', start: 0.4 }, { word: 'great', start: 0.5 }, { word: 'tip', start: 0.7 }],
            events: [], plan: { headline: 'A clear useful tip' }, layers: FULL_LAYERS,
        });
        const hookTextLayers = result.tracks.flatMap(track => track.clips || [])
            .filter(clip => String(clip.id || '').startsWith('short-hook-') && (clip.content || clip.template?.params?.text));
        check('no scenePlan -> exactly one visible hook copy layer', hookTextLayers.length === 1,
            `got ${JSON.stringify(hookTextLayers.map(clip => clip.id))}`);
        check('no scenePlan -> no CTA clips', idsOf(result.tracks, 'short-cta-').length === 0);
        check('no scenePlan -> applied lists "hook title" (not "AI-directed")', result.applied.some(a => a === 'hook title'));
    }

    // ── 2. Real scenePlan: multi-beat hook + CTA outro ──────────────────────
    {
        const scenePlan = {
            title: 'This Changes Everything', points: ['Saves you three hours a week'], cta: 'Follow for more',
            beats: [{ kind: 'intro', text: 'This Changes Everything' }, { kind: 'cta', text: 'Follow for more' }],
        };
        const result = polishShort(builtFor(20), BASE_PROFILE, {
            words: [{ word: 'This', start: 0.1 }],
            events: [],
            scenePlan, layers: FULL_LAYERS,
        });
        const hookTexts = idsOf(result.tracks, 'short-hook-text-');
        const ctaLayers = idsOf(result.tracks, 'short-cta-');
        check('scenePlan -> hook produces at least one designed text layer', hookTexts.length >= 1, JSON.stringify(hookTexts));
        check('scenePlan -> applied mentions "AI-directed" hook sequence', result.applied.some(a => /AI-directed/.test(a)), JSON.stringify(result.applied));
        check('scenePlan -> CTA outro produced', ctaLayers.length >= 1, JSON.stringify(ctaLayers));
        check('scenePlan -> applied mentions "cta outro"', result.applied.includes('cta outro'), JSON.stringify(result.applied));

        // The CTA clip must sit near the END of the short, not collide with the hook.
        const ctaClip = result.tracks.flatMap(t => t.clips).find(c => ctaLayers.includes(c.id));
        check('CTA clip starts in the back half of the short', Number(ctaClip?.start) > 10, `start=${ctaClip?.start}`);
    }

    // ── 3. scenePlan with nothing usable -> no placeholder beats ────────────
    {
        const result = polishShort(builtFor(20), BASE_PROFILE, {
            words: [{ word: 'Hello', start: 0.1 }, { word: 'world', start: 0.3 }],
            events: [],
            scenePlan: { title: '', points: [], cta: '' }, layers: FULL_LAYERS,
        });
        check('empty scenePlan -> falls back to the plain single title (no "YOUR HEADLINE")',
            !result.tracks.some(t => (t.clips || []).some(c => /YOUR HEADLINE|YOUR CALL TO ACTION/i.test(String(c.content || c.name || '')))));
        check('empty scenePlan -> no CTA clips (no cta text to show)', idsOf(result.tracks, 'short-cta-').length === 0);
    }

    // ── 4. Too short for hook + CTA both -> CTA is skipped, not overlapped ──
    {
        const scenePlan = { title: 'Quick Tip', points: [], cta: 'Follow for more' };
        const result = polishShort(builtFor(2.0), BASE_PROFILE, {
            words: [{ word: 'Quick', start: 0.1 }],
            events: [],
            scenePlan, layers: FULL_LAYERS,
        });
        check('very short short -> no CTA clip emitted (would overlap the hook)',
            idsOf(result.tracks, 'short-cta-').length === 0,
            JSON.stringify(idsOf(result.tracks, 'short-cta-')));
    }

    // ── 5. Portrait talking-head hook protects the speaker and captions ────
    {
        const built = builtFor(20);
        built.tracks[0].clips[0].layerMask = {
            bboxTrack: [{ t: 0, cx: 0.5, cy: 0.55, w: 0.5, h: 0.8 }],
        };
        built.tracks.push({
            id: 'track-captions', type: 'text', name: 'Captions',
            clips: [{ id: 'short-caption-0', type: 'text', start: 0, duration: 2.9, y: 70, fontSize: 48, content: 'A generated caption' }],
        });
        const result = polishShort(built, BASE_PROFILE, {
            words: [
                { word: 'La', start: 0.1 }, { word: 'peur,', start: 0.3 },
                { word: 'il', start: 0.5 }, { word: 'y', start: 0.6 },
                { word: 'a', start: 0.7 }, { word: 'le', start: 0.8 }, { word: 'doute', start: 1 },
            ],
            events: [],
            scenePlan: { source: 'ai-scene-plan', tone: 'editorial', beats: [{ kind: 'intro', text: 'La peur, il y a le doute', motion: { enter: 'slam-in' } }] },
            layers: { title: true, cta: true, captions: true, camera: true, numbers: true, graphics: true },
        });
        const hook = result.tracks.flatMap(track => track.clips || []).find(clip => String(clip.id).startsWith('short-hook-text-'));
        const caption = result.tracks.flatMap(track => track.clips || []).find(clip => clip.id === 'short-caption-0');
        const frameHeight = 1920;
        const titleHeightPct = Number(hook?.fontSize || 0) * (String(hook?.content || '').split('\n').length || 1) * 1.08 / frameHeight * 100;
        const captionHeightPct = Number(caption?.fontSize || 48) * 1.35 / frameHeight * 100;
        check('portrait hook moves into lower band, clear of tracked head area', Number(hook?.y) > 45,
            `hook y=${hook?.y}`);
        check('portrait hook leaves a visible gap above overlapping captions',
            Number(hook?.y) + titleHeightPct <= Number(caption?.y) - captionHeightPct - 0.8,
            `hook y=${hook?.y}, title height=${titleHeightPct}, caption y=${caption?.y}`);
    }

    // With no face/person track, the conservative talking-head guard still
    // avoids putting the opening headline across the common upper-center face.
    {
        const result = polishShort(builtFor(20), BASE_PROFILE, {
            words: [{ word: 'A', start: 0.1 }, { word: 'clear', start: 0.3 }, { word: 'message', start: 0.5 }],
            events: [], plan: { headline: 'A clear message' }, layers: FULL_LAYERS,
        });
        const hook = result.tracks.flatMap(track => track.clips || [])
            .find(clip => String(clip.id || '').startsWith('short-hook-') && (clip.content || clip.template?.params?.text));
        check('untracked portrait fallback keeps hook below the upper-center face band', Number(hook?.y) >= 55,
            `hook y=${hook?.y}`);
    }

    // Scene-plan moments are merged with transcript moments and spread over
    // the whole Reel, while unsupported model copy is filtered out.
    {
        const phrases = [
            ['The first change saved hours for every customer', 12],
            ['Then we doubled the value with a better process', 34],
            ['The result was more trust and fewer mistakes', 58],
        ];
        const words = phrases.flatMap(([phrase, start]) => phrase.split(' ').map((word, index) => ({
            word, start: start + index * 0.24, end: start + index * 0.24 + 0.2,
        })));
        const scenePlan = {
            source: 'hybrid-ai', tone: 'editorial',
            beats: [{ kind: 'intro', text: 'A better process' }],
            timedMoments: [
                ...phrases.map(([text, start]) => ({ kind: 'point', text, start, end: start + 3 })),
                { kind: 'quote', text: 'We earned 90 million overnight', start: 45, end: 48 },
            ],
        };
        const result = polishShort(builtFor(78), BASE_PROFILE, {
            words, events: [], scenePlan, layers: FULL_LAYERS,
        });
        const scenes = result.tracks.flatMap(track => track.clips || [])
            .filter(clip => String(clip.id || '').startsWith('short-storyboard-'));
        const starts = scenes.map(clip => Number(clip.start)).sort((a, b) => a - b);
        check('scene planner adds transcript-grounded supporting graphics from the scene plan', scenes.length >= 3,
            `count=${scenes.length}; applied=${JSON.stringify(result.applied)}`);
        check('supporting scenes cover early, middle, and late sections', starts.length >= 3 && starts[0] < 20 && starts[1] > 25 && starts.at(-1) > 50,
            `starts=${JSON.stringify(starts)}`);
        check('unsupported scene-plan copy never reaches a graphic',
            !scenes.some(clip => JSON.stringify(clip.template?.params || {}).includes('90 million')));
    }

    console.log('');
    if (failures > 0) {
        console.error(`${failures} FAILED`);
        process.exit(1);
    }
    console.log('ALL SCENE DIRECTOR PRO-FINISH WIRING TESTS PASSED');
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
