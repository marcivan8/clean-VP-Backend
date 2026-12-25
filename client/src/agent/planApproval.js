const ACTION_LABELS = {
    remove_silences: 'Remove detected silences',
    silence_removal: 'Remove detected silences',
    remove_fillers: 'Remove detected filler words',
    remove_filler_words: 'Remove detected filler words',
    remove_repetition: 'Remove repeated takes',
    remove_repeated_takes: 'Remove repeated takes',
    auto_captions: 'Add captions',
    add_captions: 'Add captions',
    color_grade: 'Apply a colour grade',
    apply_lut: 'Apply a colour grade',
    virtual_multicam: 'Switch between speakers',
    macro_multicam: 'Switch between speakers',
    speaker_introduction_cards: 'Add speaker introduction cards',
    normalize_audio: 'Balance clip volume',
    denoise_audio: 'Reduce background noise',
    enhance_voice: 'Enhance speech clarity',
    enhance_audio: 'Enhance speech clarity',
    set_aspect_ratio: 'Set video format',
    add_transition: 'Add transitions',
    cut_segment: 'Cut the selected time range',
    split_clip: 'Split the selected clip',
    trim_clip: 'Trim the selected clip',
    trim_clip_start: 'Trim the start of the selected clip',
    trim_clip_end: 'Trim the end of the selected clip',
    long_form_edit: 'Edit the full video',
    add_text_overlay: 'Add text to the video',
    extract_short: 'Create a short video',
    create_video_from_assets: 'Build a video from selected media',
    cut_at_playhead: 'Cut the video at the playhead',
    cut_at_timestamp: 'Cut at the selected time',
    trim_clip: 'Trim the selected clip',
    remove_clip: 'Remove the selected clip',
    export_video: 'Export the video',
};

const ACTION_LABELS_FR = {
    remove_silences: 'Supprimer les silences détectés', silence_removal: 'Supprimer les silences détectés',
    remove_fillers: 'Supprimer les hésitations détectées', remove_filler_words: 'Supprimer les hésitations détectées',
    remove_repetition: 'Supprimer les prises répétées', remove_repeated_takes: 'Supprimer les prises répétées',
    auto_captions: 'Ajouter les sous-titres', add_captions: 'Ajouter les sous-titres',
    color_grade: 'Étalonner les couleurs', apply_lut: 'Étalonner les couleurs',
    virtual_multicam: 'Alterner entre les intervenants', macro_multicam: 'Alterner entre les intervenants',
    speaker_introduction_cards: 'Ajouter les fiches des intervenants', normalize_audio: 'Équilibrer le volume des clips',
    denoise_audio: 'Réduire le bruit de fond', enhance_voice: 'Améliorer la clarté de la voix', enhance_audio: 'Améliorer la clarté de la voix',
    set_aspect_ratio: 'Définir le format vidéo', add_transition: 'Ajouter des transitions',
    cut_segment: 'Couper la plage sélectionnée', split_clip: 'Scinder le clip sélectionné', trim_clip: 'Rogner le clip sélectionné',
    add_text_overlay: 'Ajouter du texte à la vidéo', extract_short: 'Créer une vidéo courte',
    create_video_from_assets: 'Créer une vidéo avec les médias sélectionnés',
    cut_at_playhead: 'Couper la vidéo à la tête de lecture',
    cut_at_timestamp: 'Couper à l’heure sélectionnée',
    trim_clip: 'Rogner le clip sélectionné',
    trim_clip_start: 'Rogner le début du clip sélectionné',
    trim_clip_end: 'Rogner la fin du clip sélectionné',
    long_form_edit: 'Monter la vidéo entière',
    remove_clip: 'Supprimer le clip sélectionné',
    export_video: 'Exporter la vidéo',
};

const canonicalAction = (value) => {
    const action = String(value || 'edit').trim();
    const aliases = {
        remove_fillers: 'remove_filler_words', remove_silences: 'silence_removal',
        remove_repetition: 'remove_repeated_takes', apply_lut: 'color_grade',
        macro_multicam: 'virtual_multicam', add_captions: 'auto_captions',
    };
    return aliases[action] || action;
};

function humanize(action) {
    return action.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim()
        .replace(/^./, (letter) => letter.toUpperCase());
}

function stepArgs(step) {
    return { ...(step?.parameters || {}), ...(step?.args || {}), ...step };
}

function detailForSteps(steps, language) {
    const argsList = steps.map(stepArgs);
    const explicitCount = argsList.reduce((sum, args) => {
        const value = args.removedCount ?? args.silenceCount ?? args.fillerCount ?? args.count;
        return sum + (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
    }, 0);
    const explicitSeconds = argsList.reduce((sum, args) => {
        const value = args.removedSeconds ?? args.removedDurationSeconds;
        return sum + (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);
    }, 0);
    if (explicitCount || explicitSeconds) {
        const parts = [];
        if (explicitCount) parts.push(language === 'fr'
            ? `${Math.round(explicitCount)} ${explicitCount === 1 ? 'élément' : 'éléments'}`
            : `${Math.round(explicitCount)} ${explicitCount === 1 ? 'item' : 'items'}`);
        if (explicitSeconds) parts.push(language === 'fr' ? `${explicitSeconds.toFixed(1)} s` : `${explicitSeconds.toFixed(1)} s`);
        return parts.join(', ');
    }

    const ranges = argsList.map(args => ({ start: args.start ?? args.startTime, end: args.end ?? args.endTime }))
        .filter(range => Number.isFinite(Number(range.start)) && Number.isFinite(Number(range.end)));
    if (ranges.length === 1) return language === 'fr'
        ? `De ${Number(ranges[0].start).toFixed(1)} s à ${Number(ranges[0].end).toFixed(1)} s`
        : `From ${Number(ranges[0].start).toFixed(1)} s to ${Number(ranges[0].end).toFixed(1)} s`;
    if (ranges.length > 1) return language === 'fr' ? `${ranges.length} plages sélectionnées` : `${ranges.length} selected time ranges`;

    const targets = new Set();
    for (const args of argsList) {
        const target = args.asset_id ?? args.assetId ?? args.clip_id ?? args.clipId;
        if (target !== undefined && target !== null && String(target).trim()) targets.add(String(target));
        for (const item of Array.isArray(args.assetIds) ? args.assetIds : []) targets.add(String(item));
        for (const item of Array.isArray(args.clipIds) ? args.clipIds : []) targets.add(String(item));
    }
    if (targets.size > 1) return language === 'fr' ? `Sur ${targets.size} clips` : `Across ${targets.size} clips`;
    if (argsList.some(args => args.target === 'all' || args.clip_id === '$ALL_CLIPS')) return language === 'fr' ? 'Sur tous les clips' : 'Across all clips';
    return '';
}

/** Collapse per-asset implementation steps into the small set of actions a user approved. */
export function presentPlanSteps(steps = [], language = 'en', operation = null) {
    const operationKey = String(operation || '').trim();
    const hasActionLabel = language === 'fr' ? ACTION_LABELS_FR[operationKey] : ACTION_LABELS[operationKey];
    const oneUserAction = !!hasActionLabel && operationKey !== 'long_form_edit';
    const groups = new Map();
    (Array.isArray(steps) ? steps : []).forEach((step, index) => {
        const action = String(step?._commandOperation || (oneUserAction ? operationKey : canonicalAction(step?.action || step?.command || 'edit')));
        const key = action;
        const group = groups.get(key) || { action, steps: [], firstIndex: index };
        group.steps.push({ step, index });
        groups.set(key, group);
    });

    return [...groups.values()].map((group, index) => {
        const labels = language === 'fr' ? ACTION_LABELS_FR : ACTION_LABELS;
        const label = labels[group.action] || (language === 'fr' ? humanize(group.action) : humanize(group.action));
        const ids = group.steps.map(({ step, index: sourceIndex }) => String(step?.step_id || step?.stepId || `step_${sourceIndex + 1}`));
        const reasons = [...new Set(group.steps.map(({ step }) => String(step?.reason || '').trim()).filter(Boolean))];
        // Planner reasons may be English prose. Keep them out of French UI
        // unless they are represented by a translated action label.
        const explanation = language === 'fr' ? '' : (reasons.find(reason =>
            reason.toLowerCase() !== label.toLowerCase()
            && !/(?:\b(?:api|provider|endpoint|command|engine|gpt|openai)\b|apply_lut|asset[-_ ]?id|^[a-z0-9_]+$)/i.test(reason)
        ) || '');
        return {
            id: `action_${group.action}_${index + 1}`,
            sourceStepIds: ids,
            number: index + 1,
            label,
            detail: detailForSteps(group.steps.map(item => item.step), language),
            explanation,
        };
    });
}

export function selectPlanSteps(plan, selectedIds) {
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];
    const selected = new Set((Array.isArray(selectedIds) ? selectedIds : []).map(String));
    const presentation = presentPlanSteps(steps, 'en', plan?.operation);
    const selectedRawIds = new Set(presentation
        .filter(action => selected.has(action.id))
        .flatMap(action => action.sourceStepIds));
    const keptSteps = steps.filter((step, index) => selectedRawIds.has(String(step?.step_id || step?.stepId || `step_${index + 1}`)));
    return { ...plan, steps: keptSteps, step_count: keptSteps.length };
}

/** Conservative wall-clock range based on project length and the planned work. */
export function estimatePlanDuration(steps = [], timelineSeconds = 0) {
    const safeSteps = Array.isArray(steps) ? steps : [];
    const duration = Math.max(0, Number(timelineSeconds) || 0);
    const heavy = safeSteps.some(step => /silence|filler|repeated|repetition|cleanup|long_form|transcript|caption/i.test(String(step?.action || '')));
    const seconds = 25 + safeSteps.length * 12 + duration * (heavy ? 0.18 : 0.015);
    const lowerMinutes = Math.max(1, Math.ceil(seconds / 60));
    const upperMinutes = Math.max(lowerMinutes + 1, Math.ceil((seconds * 1.8) / 60));
    return { lowerMinutes, upperMinutes };
}
