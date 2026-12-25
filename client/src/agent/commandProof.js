/** Per-command proof that an edit changed the kind of state it promised. */
const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().filter(key => typeof value[key] !== 'function')
        .map(key => [key, stable(value[key])]));
};
const encode = value => JSON.stringify(stable(value));
const clips = (state, types) => (state?.tracks || [])
    .filter(track => types.includes(track.type))
    .flatMap(track => (track.clips || []).map(clip => ({ trackId: track.id, type: track.type, clip })));
const placements = entries => entries.map(({ trackId, type, clip }) => ({
    trackId, type, id: clip.id, assetId: clip.assetId, start: clip.start, duration: clip.duration,
    offset: clip.offset, speed: clip.speed,
}));
const visualFields = clip => ({
    id: clip.id, assetId: clip.assetId, start: clip.start, duration: clip.duration,
    virtualCam: clip.virtualCam, frameCrop: clip.frameCrop, crop: clip.crop, transform: clip.transform,
    keyframes: clip.keyframes, animations: clip.animations, effects: clip.effects,
    colorGrade: clip.colorGrade, colorGrading: clip.colorGrading, grading: clip.grading,
    grade: clip.grade, lut: clip.lut, transition: clip.transition, layerMask: clip.layerMask,
    layerTarget: clip.layerTarget, backgroundRemoved: clip.backgroundRemoved, style: clip.style,
});
const cameraFields = clip => ({
    id: clip.id, assetId: clip.assetId, start: clip.start, duration: clip.duration,
    virtualCam: clip.virtualCam, frameCrop: clip.frameCrop, crop: clip.crop,
    transform: clip.transform, subjectAware: clip.subjectAware, layout: clip.layout,
    cameraMode: clip.cameraMode, framing: clip.framing, speakerTracking: clip.speakerTracking,
    tracking: clip.tracking, subjectPosition: clip.subjectPosition,
});
const layoutFields = (trackId, clip) => ({
    id: clip.id, trackId, start: clip.start, duration: clip.duration,
    position: clip.position,
    transformPosition: clip.transform?.position,
    transformX: clip.transform?.x,
    transformY: clip.transform?.y,
    layout: clip.layout,
    layoutPosition: clip.layoutPosition,
    pictureInPicture: clip.pictureInPicture,
});

export const COMMAND_PROOF_POLICY = {
    silence_removal: 'timeline', remove_filler_words: 'timeline', remove_repetition: 'timeline',
    crop_clip: 'camera', reset_crop: 'camera', detect_speakers: 'speaker', detect_scene: 'scene',
    split_by_speaker: 'visual', split_speakers: 'visual', apply_angle: 'camera', rhythm_zoom: 'motion', animate_automatically: 'motion',
    compose_motion: 'motion', apply_motion_effect_stack: 'motion', apply_motion_expression: 'motion',
    set_track_matte: 'motion', set_layer_parent: 'motion', set_vector_trim: 'motion',
    apply_aesthetic_preset: 'visual', remove_background: 'visual', sandwich_text: 'text',
    zoom_speaker: 'camera', track_speaker: 'camera', auto_captions: 'captions', translate_captions: 'captions',
    clear_captions: 'captions', emphasize_keywords: 'captions', clear_keywords: 'captions',
    layout_split_screen: 'layout', layout_picture_in_picture: 'layout', layout_fullscreen: 'camera', virtual_multicam: 'camera',
    sync_cutaways: 'visual', polish_short: 'composite', repurpose_shorts: 'shorts', extract_short: 'shorts',
    speaker_intro_cards: 'visual', apply_style_recipe: 'composite', add_template: 'visual', design_scene: 'visual',
    open_design_studio: 'result', open_saved_design: 'result', open_export_modal: 'result', open_planner: 'result',
    prepare_social_post: 'result', list_scheduled_posts: 'result',
    set_brand_kit: 'brand', storyboard_video: 'visual',
    place_contextual_illustrations: 'visual', add_motion_component: 'visual', add_text_overlay: 'text',
    normalize_audio: 'audio', denoise_audio: 'audio', enhance_audio: 'audio', align_audio_waveform: 'audio',
    interview_layout: 'camera', set_speaker_identity: 'speaker', edit_multicam_interview: 'camera',
    add_sticker: 'visual', add_shadow: 'visual', remove_shadow: 'visual', add_blur_zone: 'visual',
    remove_blur_zone: 'visual', add_sfx: 'sfx', addSFX: 'sfx', auto_sfx: 'sfx', adjust_volume: 'audio', color_grade: 'grade',
    apply_lut: 'grade', clear_lut: 'grade', recommend_luts: 'result', split_clip: 'timeline',
    remove_clip: 'timeline', set_clip_speed: 'timeline', add_transition: 'transition',
    set_aspect_ratio: 'aspect', organize_clips: 'timeline', undo_action: 'timeline', queue_export: 'result',
    create_video_from_assets: 'timeline', create_video_from_script: 'timeline', resume_failed_job: 'timeline',
    macro_multicam: 'camera', macro_clean_and_polish: 'composite',
    remove_speaker: 'timeline', semantic_cut: 'timeline',
    remove_repeated_takes: 'timeline', add_transitions_to_sections: 'transition',
    // API-engine action names are camelCase in the compiler's output.
    detectRepeatedTakes: 'timeline', silenceDetect: 'timeline', fillerDetect: 'timeline',
    audioDenoise: 'audio', audioEnhance: 'audio', audioNormalize: 'audio', autoCaptions: 'captions',
    // ENGINE.STORE commands reach this verifier with their executable action
    // name, not the registry's snake_case command id. Keep both names mapped
    // or a real edit is rolled back after execution for having no policy.
    addTransition: 'transition', setAspectRatio: 'aspect', addTextOverlay: 'text',
    addTemplateClip: 'visual', addMotionComponent: 'visual',
};

/** Small, serializable facts scoped to what one command is allowed to change. */
export function captureCommandProofState(state = {}) {
    const video = clips(state, ['video']);
    const text = clips(state, ['text']);
    const overlays = clips(state, ['overlay']);
    const audio = clips(state, ['audio', 'music']);
    // Graphic commands may create a dedicated layer type (for example a
    // template/motion layer) rather than an `overlay` clip. Include every
    // layer in visual proof so a valid add is not rolled back as a no-op.
    const allVisual = clips(state, (state?.tracks || []).map(track => track.type));
    const av = [...video, ...audio];
    const byId = list => list.map(({ trackId, type, clip }) => ({ trackId, type, clip: stable(clip) }));
    const snapshot = {
        timeline: encode(placements([...video, ...text, ...overlays, ...audio])),
        visual: encode({ clips: byId(allVisual), scenes: state.scenes || {} }),
        // Camera proof intentionally excludes effects, grades and transitions:
        // those cannot prove that framing or a layout was applied.
        camera: encode({ clips: [...video, ...overlays].map(({ trackId, clip }) => ({ trackId, ...cameraFields(clip) })) }),
        layout: encode([...video, ...overlays]
            .filter(({ clip }) => clip.position != null || clip.transform?.position != null
                || clip.transform?.x != null || clip.transform?.y != null || clip.layoutPosition != null)
            .map(({ trackId, clip }) => layoutFields(trackId, clip))),
        motion: encode({ clips: [...video, ...text, ...overlays].map(({ trackId, type, clip }) => ({ trackId, type, ...visualFields(clip) })), scenes: state.scenes || {} }),
        text: encode(byId([...text, ...overlays].filter(({ clip }) =>
            typeof clip.content === 'string' || typeof clip.text === 'string' || typeof clip.title === 'string'
        ))),
        captions: encode(text.map(({ trackId, clip }) => ({ trackId, id: clip.id, start: clip.start, duration: clip.duration, content: clip.content, text: clip.text, words: clip.words, style: clip.style, animations: clip.animations, keyframes: clip.keyframes }))),
        sfx: encode(audio.filter(({ clip }) => clip.isSFX || clip.kind === 'sfx' || clip.sfxCue).map(({ trackId, clip }) => ({ trackId, clip: stable(clip) }))),
        audio: encode({ clips: av.map(({ trackId, type, clip }) => ({ trackId, type, id: clip.id, start: clip.start, duration: clip.duration, offset: clip.offset, volume: clip.volume, gain: clip.gain, muted: clip.muted, audioEffects: clip.audioEffects, effects: clip.effects, assetId: clip.assetId })), assets: (state.assets || []).map(asset => ({ id: asset.id, url: asset.url, processedUrl: asset.processedUrl, enhancedUrl: asset.enhancedUrl, audioEffects: asset.audioEffects })) }),
        grade: encode({ projectLUTId: state.projectLUTId, clips: video.map(({ trackId, clip }) => ({ trackId, id: clip.id, effects: clip.effects, colorGrade: clip.colorGrade, colorGrading: clip.colorGrading, grading: clip.grading, grade: clip.grade, lut: clip.lut })) }),
        transition: encode(video.map(({ trackId, clip }) => ({ trackId, id: clip.id, transition: clip.transition, start: clip.start, duration: clip.duration }))),
        shorts: encode(state.shorts || []),
        aspect: encode(state.aspectRatio),
        speaker: encode({ speakerMap: state.speakerMap || {}, diarizationByAsset: state.diarizationByAsset || {} }),
        scene: encode(state.sceneAnalysisByAsset || {}),
        brand: encode(state.brandKit || null),
    };
    snapshot.composite = encode(Object.fromEntries(['timeline', 'visual', 'motion', 'text', 'captions', 'sfx', 'grade', 'transition', 'aspect', 'audio'].map(key => [key, snapshot[key]])));
    return snapshot;
}

function hasResultEvidence(result) {
    if (!result || typeof result !== 'object') return false;
    return ['result', 'details', 'data', 'asset', 'suggestions', 'items', 'jobId', 'output', 'clipIds', 'updatedClipCount', 'applied', 'inserted', 'navigationRequested']
        .some(key => {
            const value = result[key];
            return Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' ? Object.keys(value).length > 0 : value !== undefined && value !== null && value !== false;
        });
}

export function verifyCommandProof(action, before, after, result, language = 'en', context = {}) {
    const policy = COMMAND_PROOF_POLICY[String(action || '')];
    if (!policy) return { ok: false, policy: null, reason: 'No command proof policy is registered.' };
    if (policy === 'result') return { ok: hasResultEvidence(result), policy, reason: 'No measurable result was returned.' };
    const changed = before?.[policy] !== after?.[policy];
    // An SFX action is proven only by an added sound, not by moving or
    // changing an existing one. Compare IDs because an auto pass can replace
    // an earlier generated cue while keeping the same number of clips.
    const oldSfxIds = new Set(parse(before?.sfx).map(item => item.clip?.id).filter(Boolean));
    const addedSfx = parse(after?.sfx).filter(item => item.clip?.id && !oldSfxIds.has(item.clip.id)).length;
    // Audio processing can return an exact per-asset report when a browser
    // preview URL is unavailable. A positive processed count is required.
    const reportHasCount = Number.isFinite(Number(result?.updatedClipCount)) && Number(result.updatedClipCount) > 0
        || Number.isFinite(Number(result?.processedCount)) && Number(result.processedCount) > 0;
    const requestedRatio = normalizeAspectRatio(context?.requestedRatio);
    const resultingRatio = normalizeAspectRatio(parse(after?.aspect, null));
    const alreadyAtRequestedRatio = policy === 'aspect' && requestedRatio && resultingRatio === requestedRatio;
    const transitionVerified = policy === 'transition' && result?.details?.verified === true
        && Number(result.details.count) > 0;
    const ok = policy === 'sfx' ? addedSfx > 0
        : changed || (policy === 'audio' && reportHasCount) || alreadyAtRequestedRatio || transitionVerified;
    return {
        ok, policy, reason: ok ? null : 'The expected project state did not change.',
        summary: ok ? summarizeProof(policy, before, after, result, addedSfx, language, { requestedRatio, alreadyAtRequestedRatio }) : null,
    };
}

function normalizeAspectRatio(value) {
    if (typeof value !== 'string') return null;
    const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const width = Number(match[1]), height = Number(match[2]);
    return width > 0 && height > 0 ? `${width}:${height}` : null;
}

function parse(value, fallback = []) {
    try { return JSON.parse(value || 'null') ?? fallback; } catch (_) { return fallback; }
}
function time(seconds) {
    const safe = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}
function summarizeProof(policy, before, after, result, addedSfx = 0, language = 'en', context = {}) {
    const french = String(language || '').toLowerCase().startsWith('fr');
    if (policy === 'timeline') {
        const duration = snapshot => {
            const video = parse(snapshot?.timeline).filter(item => item.type === 'video');
            return video.reduce((sum, item) => sum + Math.max(0, Number(item.duration) || 0), 0);
        };
        const from = duration(before), to = duration(after);
        const fromClips = parse(before?.timeline).filter(item => item.type === 'video').length;
        const toClips = parse(after?.timeline).filter(item => item.type === 'video').length;
        return Math.abs(from - to) >= 0.5
            ? (french ? `Temps total des clips vidéo vérifié : ${time(from)} → ${time(to)} (${fromClips} → ${toClips} clips).` : `Verified total video clip time: ${time(from)} → ${time(to)} (${fromClips} → ${toClips} video clips).`)
            : (french ? `Changement de timeline vérifié (${fromClips} → ${toClips} clips vidéo).` : `Verified timeline change (${fromClips} → ${toClips} video clips).`);
    }
    if (policy === 'sfx') {
        return french ? `Ajout vérifié : ${addedSfx} effet${addedSfx === 1 ? ' sonore' : 's sonores'}.` : `Verified ${addedSfx} sound effect${addedSfx === 1 ? '' : 's'} added.`;
    }
    if (policy === 'captions') {
        const oldItems = parse(before?.captions), newItems = parse(after?.captions);
        const oldById = new Map(oldItems.map(item => [item.id, encode(item)]));
        const changedCount = newItems.filter(item => oldById.get(item.id) !== encode(item)).length
            + oldItems.filter(item => !newItems.some(next => next.id === item.id)).length;
        return french ? `Modification vérifiée : ${changedCount} légende${changedCount === 1 ? '' : 's'}.` : `Verified ${changedCount} caption${changedCount === 1 ? '' : 's'} changed.`;
    }
    if (policy === 'camera') return french ? 'Recadrage ou mouvement de caméra vérifié.' : 'Verified camera framing or layout changed.';
    if (policy === 'layout') return french ? 'Positions des intervenants vérifiées pour la disposition demandée.' : 'Verified speaker positions changed for the requested layout.';
    if (policy === 'composite') return french ? 'Modification demandée vérifiée dans le projet.' : 'Verified the requested edit changed the project.';
    if (policy === 'grade') return french ? 'Étalonnage des couleurs vérifié.' : 'Verified color grade changed.';
    if (policy === 'transition') {
        const oldItems = parse(before?.transition), newItems = parse(after?.transition);
        const oldById = new Map(oldItems.map(item => [item.id, encode(item.transition)]));
        const changedCount = newItems.filter(item => oldById.get(item.id) !== encode(item.transition)).length;
        if (changedCount === 0 && result?.details?.verified === true) return french
            ? `Transitions déjà présentes et vérifiées sur ${result.details.count} coupe${Number(result.details.count) === 1 ? '' : 's'}.`
            : `Verified ${result.details.count} transition${Number(result.details.count) === 1 ? '' : 's'} on the timeline.`;
        return french
            ? `Transition${changedCount === 1 ? '' : 's'} vérifiée${changedCount === 1 ? '' : 's'} : ${changedCount} coupe${changedCount === 1 ? '' : 's'}.`
            : `Verified ${changedCount} transition${changedCount === 1 ? '' : 's'} on ${changedCount} cut${changedCount === 1 ? '' : 's'}.`;
    }
    if (policy === 'aspect') {
        if (context.alreadyAtRequestedRatio) return french
            ? `Le format ${context.requestedRatio} était déjà défini.`
            : `Aspect ratio was already set to ${context.requestedRatio}.`;
        return french ? 'Format d’image vérifié.' : 'Verified aspect ratio changed.';
    }
    if (policy === 'audio') return french ? 'Réglage audio ou audio traité vérifié.' : 'Verified audio settings or processed audio changed.';
    return french ? 'Modification du projet vérifiée.' : 'Verified project change.';
}

export function unverifiedCommandMessage(action, language = 'en') {
    const french = String(language || '').toLowerCase().startsWith('fr');
    const name = String(action || 'edit').replace(/[_-]+/g, ' ');
    return french
        ? `Je n’ai pas pu confirmer que « ${name} » a été appliqué : le changement attendu n’apparaît pas dans le projet.`
        : `I couldn't confirm that ${name} was applied: the expected change is not present in the project.`;
}
