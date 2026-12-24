/**
 * client/src/agent/EditRecap.js
 *
 * R92 round B: a recap of what the AI did to the project, why, and what it
 * changed. Pure (no store, no network).
 *
 * Before R92 the ledger kept only the operation name and the chat message,
 * and "what did you do?" answered from an in-memory list whose every entry
 * read "Planning: <op>" (no reasons, lost on reload). Now each finished edit
 * records:
 *   - what: the operation and its result message;
 *   - why:  the plan's reasons (or the operation's description);
 *   - impact: measured before/after facts (length, cuts, captions, layers,
 *     sounds, framing), plus what that means for the viewer.
 * The ledger is saved with the project, so the recap survives a reload, and
 * the Brain receives the same entries as context.
 */

const LABELS = {
    silence_removal: 'Removed silences', remove_filler_words: 'Removed filler words', remove_repetition: 'Removed repeated takes',
    long_form_edit: 'Cleaned up the video', compound_clean_dynamic: 'Cleaned up and added zoom rhythm', enhance_audio: 'Enhanced the voice',
    denoise_audio: 'Reduced background noise', normalize_audio: 'Levelled the audio', auto_captions: 'Added captions',
    rhythm_zoom: 'Added a zoom rhythm', animate_automatically: 'Animated the key moments', compose_motion: 'Wrote custom motion',
    add_motion_component: 'Added a motion composition', apply_motion_effect_stack: 'Applied footage effects', design_scene: 'Designed a motion graphics scene',
    apply_style_recipe: 'Applied a style recipe', add_transition: 'Added transitions', add_template: 'Added an animated graphic',
    add_sfx: 'Added sound effects', remove_background: 'Changed the background', set_aspect_ratio: 'Changed the frame',
    extract_short: 'Created a short in the Shorts tab', repurpose_shorts: 'Picked shorts for each platform',
    auto_edit: 'Ran the Auto edit', color_grade: 'Colour graded the video', apply_lut: 'Applied a colour look',
    sync_cutaways: 'Placed cutaways and number pops', zoom_speaker: 'Framed the speaker', track_speaker: 'Tracked the speaker',
};

const STYLE_NAMES = { vlog: 'Vlog', talking_head: 'Talking head', interview: 'Interview', podcast: 'Podcast', reel: 'Reel' };

/** What a viewer gets from each kind of change. */
const VIEWER_EFFECT = {
    shorter: 'tighter pacing, fewer reasons to scroll away',
    captions: 'it works with the sound off, which is how most people first watch',
    voice: 'clearer, even sound at standard loudness',
    motion: 'more visual energy on the moments that matter',
    sound: 'transitions and pops feel punchier',
    frame: 'fills a phone screen',
    shorts: 'more chances to be discovered on each platform',
    background: 'the person stands out from the background',
};

const round1 = n => Math.round((Number(n) || 0) * 10) / 10;
const fingerprintString = value => {
    const text = String(value || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${hash >>> 0}`;
};

/** Countable facts about a timeline, for before/after comparison. */
export function timelineFacts(state = {}) {
    const tracks = Array.isArray(state.tracks) ? state.tracks : [];
    const end = tracks.reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
    const of = type => tracks.filter(t => t.type === type).flatMap(t => t.clips || []);
    const video = of('video');
    const text = of('text');
    const overlay = of('overlay');
    const audio = tracks.filter(t => t.type === 'audio' || t.type === 'music').flatMap(t => t.clips || []);
    // Keep a compact per-clip fingerprint so the completion report can state
    // how many clips actually changed, including operations such as colour,
    // audio and framing adjustments that do not alter the clip count.
    const clipGroups = new Map();
    for (const track of tracks) {
        for (const clip of track.clips || []) {
            if (!clip?.id) continue;
            const type = track.type || clip.type || 'other';
            const relevant = {
                type,
                start: clip.start,
                duration: clip.duration,
                offset: clip.offset,
                speed: clip.speed,
                assetId: clip.assetId,
                urlFingerprint: fingerprintString(clip.url),
                sourceUrlFingerprint: fingerprintString(clip.sourceUrl),
                text: clip.text,
                content: clip.content,
                words: type === 'text' ? clip.words : undefined,
                volume: clip.volume,
                gain: clip.gain,
                audioEffects: clip.audioEffects,
                effects: clip.effects,
                colorGrade: clip.colorGrade,
                colorGrading: clip.colorGrading,
                grading: clip.grading,
                lut: clip.lut,
                grade: clip.grade,
                crop: clip.crop,
                transform: clip.transform,
                keyframes: clip.keyframes,
                animations: clip.animations,
                transition: clip.transition,
                layerMask: clip.layerMask,
                layerTarget: clip.layerTarget,
                backgroundRemoved: clip.backgroundRemoved,
                virtualCam: clip.virtualCam,
                style: clip.style,
                isSFX: clip.isSFX,
            };
            // Cleanup can split one source clip into many timeline placements.
            // Grouping those pieces by source keeps the report about media
            // actually treated, rather than counting every generated segment.
            const sourceId = clip.assetId || clip.sourceId || clip.originalClipId || clip.id;
            const groupId = `${type}:${sourceId}`;
            if (!clipGroups.has(groupId)) clipGroups.set(groupId, { type, clips: [] });
            clipGroups.get(groupId).clips.push(relevant);
        }
    }
    const clipFingerprints = Object.fromEntries([...clipGroups.entries()].map(([id, group]) => [
        id,
        { type: group.type, value: JSON.stringify(group.clips.sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0))) },
    ]));
    const assetFingerprints = Object.fromEntries((Array.isArray(state.assets) ? state.assets : [])
        .filter(asset => asset?.id)
        .map(asset => [asset.id, JSON.stringify({
            name: asset.name,
            url: /^data:|^blob:/i.test(String(asset.url || '')) ? null : asset.url,
            proxyUrl: /^data:|^blob:/i.test(String(asset.proxyUrl || '')) ? null : asset.proxyUrl,
            processedUrl: asset.processedUrl,
            enhancedUrl: asset.enhancedUrl,
            duration: asset.duration,
        })]));
    const chapterFingerprints = Object.fromEntries((Array.isArray(state.chapters) ? state.chapters : [])
        .filter(chapter => chapter?.id)
        .map(chapter => [chapter.id, JSON.stringify({ start: chapter.start, end: chapter.end, title: chapter.title, color: chapter.color })]));
    return {
        duration: round1(end),
        videoClips: video.length,
        timelineClips: tracks.reduce((sum, track) => sum + (track.clips || []).length, 0),
        captionClips: text.filter(c => Array.isArray(c.words) || String(c.clipId || c.id || '').startsWith('caption-') || c.style === 'subtitle').length,
        textClips: text.length,
        overlayClips: overlay.length,
        sfxClips: audio.filter(c => c.isSFX).length,
        transitions: video.filter(c => c.transition?.type).length,
        animatedLayers: [...text, ...overlay].filter(c => Array.isArray(c.animations) && c.animations.length > 0).length,
        mattedClips: video.filter(c => c.layerTarget === 'background').length,
        aspectRatio: state.aspectRatio || null,
        shorts: Array.isArray(state.shorts) ? state.shorts.length : 0,
        clipFingerprints,
        assetFingerprints,
        chapterFingerprints,
    };
}

/** Measured change between two timelineFacts. */
export function editImpact(before, after) {
    if (!before || !after) return null;
    const d = (k) => (Number(after[k]) || 0) - (Number(before[k]) || 0);
    const changedClips = { video: 0, text: 0, overlay: 0, audio: 0, other: 0 };
    const addedClips = { video: 0, text: 0, overlay: 0, audio: 0, other: 0 };
    const removedClips = { video: 0, text: 0, overlay: 0, audio: 0, other: 0 };
    const beforeClips = before.clipFingerprints || {};
    const afterClips = after.clipFingerprints || {};
    for (const id of new Set([...Object.keys(beforeClips), ...Object.keys(afterClips)])) {
        const oldClip = beforeClips[id];
        const newClip = afterClips[id];
        if (!oldClip && !newClip) continue;
        const type = newClip?.type || oldClip?.type || 'other';
        const bucket = type === 'music' ? 'audio' : type;
        const key = bucket in changedClips ? bucket : 'other';
        if (!oldClip) addedClips[key] += 1;
        else if (!newClip) removedClips[key] += 1;
        else if (oldClip.value !== newClip.value) changedClips[key] += 1;
    }
    const changedAssets = changedFingerprintCount(before.assetFingerprints, after.assetFingerprints);
    const changedChapters = changedFingerprintCount(before.chapterFingerprints, after.chapterFingerprints);
    return {
        durationBefore: before.duration,
        durationAfter: after.duration,
        secondsRemoved: round1(Math.max(0, before.duration - after.duration)),
        cutsAdded: Math.max(0, d('videoClips')),
        videoClipsAdded: Math.max(0, d('videoClips')),
        videoClipsRemoved: Math.max(0, -d('videoClips')),
        timelineClipsAdded: Math.max(0, d('timelineClips')),
        timelineClipsRemoved: Math.max(0, -d('timelineClips')),
        captionsAdded: d('captionClips'),
        overlaysAdded: d('overlayClips'),
        sfxAdded: d('sfxClips'),
        transitionsAdded: d('transitions'),
        animatedAdded: d('animatedLayers'),
        mattedAdded: d('mattedClips'),
        shortsAdded: d('shorts'),
        captionsRemoved: Math.max(0, -d('captionClips')),
        overlaysRemoved: Math.max(0, -d('overlayClips')),
        sfxRemoved: Math.max(0, -d('sfxClips')),
        changedClips,
        addedClips,
        removedClips,
        clipsTreated: Math.max(Math.abs(d('timelineClips')), Object.values(changedClips).reduce((sum, count) => sum + count, 0)
            + Object.values(addedClips).reduce((sum, count) => sum + count, 0)
            + Object.values(removedClips).reduce((sum, count) => sum + count, 0)),
        changedAssets,
        changedChapters,
        aspectChanged: before.aspectRatio !== after.aspectRatio ? { from: before.aspectRatio, to: after.aspectRatio } : null,
    };
}

function changedFingerprintCount(before = {}, after = {}) {
    return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])]
        .filter(id => before?.[id] !== after?.[id]).length;
}

/** Whether the editor state contains any measured result from an edit. */
export function hasMeasuredTimelineChange(before, after) {
    const impact = editImpact(before, after);
    if (!impact) return false;
    return impact.secondsRemoved > 0.001
        || impact.cutsAdded > 0
        || impact.videoClipsRemoved > 0
        || impact.timelineClipsAdded > 0
        || impact.timelineClipsRemoved > 0
        || impact.clipsTreated > 0
        || impact.captionsAdded !== 0
        || impact.overlaysAdded !== 0
        || impact.sfxAdded !== 0
        || impact.transitionsAdded > 0
        || impact.animatedAdded > 0
        || impact.mattedAdded !== 0
        || impact.shortsAdded !== 0
        || Boolean(impact.aspectChanged)
        || impact.changedAssets > 0
        || impact.changedChapters > 0
        || Object.values(impact.changedClips || {}).some(count => count > 0);
}

function fmtTime(s) {
    const n = Math.max(0, Math.round(Number(s) || 0));
    return n >= 60 ? `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}` : `${n} s`;
}

/** One sentence of measured impact, plus what it means for the viewer. */
export function impactText(impact, language = 'en') {
    if (!impact) return null;
    const hasChange = Number(impact.secondsRemoved) > 0.001
        || Number(impact.cutsAdded) > 0 || Number(impact.captionsAdded) !== 0
        || Number(impact.overlaysAdded) !== 0 || Number(impact.sfxAdded) !== 0
        || Number(impact.transitionsAdded) > 0 || Number(impact.animatedAdded) > 0
        || Number(impact.mattedAdded) !== 0 || Number(impact.shortsAdded) !== 0
        || Boolean(impact.aspectChanged) || Number(impact.changedAssets) > 0
        || Number(impact.changedChapters) > 0 || Number(impact.clipsTreated) > 0;
    if (!hasChange) return null;
    const french = String(language || '').toLowerCase().startsWith('fr');
    const countText = (count, singular, plural = `${singular}s`) => `${count} ${Number(count) === 1 ? singular : plural}`;
    const parts = [];
    const effects = new Set();
    if (impact.secondsRemoved >= 0.5) {
        const pct = impact.durationBefore > 0 ? Math.round((impact.secondsRemoved / impact.durationBefore) * 100) : 0;
        parts.push(french
            ? `${round1(impact.secondsRemoved)} s de moins (${round1(impact.secondsRemoved)} s retirées ; ${fmtTime(impact.durationBefore)} à ${fmtTime(impact.durationAfter)}, -${pct} %)`
            : `${round1(impact.secondsRemoved)} s shorter (${round1(impact.secondsRemoved)} s removed; ${fmtTime(impact.durationBefore)} to ${fmtTime(impact.durationAfter)}, -${pct}%)`);
        effects.add('shorter');
    } else parts.push(french ? '0 s retirée' : '0 s removed');
    if (impact.videoClipsAdded > 0) parts.push(french ? countText(impact.videoClipsAdded, 'segment vidéo ajouté', 'segments vidéo ajoutés') : countText(impact.videoClipsAdded, 'video segment added', 'video segments added'));
    if (impact.videoClipsRemoved > 0) parts.push(french ? countText(impact.videoClipsRemoved, 'segment vidéo retiré', 'segments vidéo retirés') : countText(impact.videoClipsRemoved, 'video segment removed', 'video segments removed'));
    if (impact.captionsAdded > 0) { parts.push(french ? countText(impact.captionsAdded, 'ligne de sous-titres ajoutée', 'lignes de sous-titres ajoutées') : countText(impact.captionsAdded, 'caption line added', 'caption lines added')); effects.add('captions'); }
    if (impact.transitionsAdded > 0) parts.push(french ? countText(impact.transitionsAdded, 'transition ajoutée', 'transitions ajoutées') : countText(impact.transitionsAdded, 'transition added', 'transitions added'));
    if (impact.overlaysAdded > 0) { parts.push(french ? countText(impact.overlaysAdded, 'graphisme ajouté', 'graphismes ajoutés') : countText(impact.overlaysAdded, 'graphic added', 'graphics added')); effects.add('motion'); }
    if (impact.animatedAdded > 0) { parts.push(french ? countText(impact.animatedAdded, 'calque animé ajouté', 'calques animés ajoutés') : countText(impact.animatedAdded, 'animated layer added', 'animated layers added')); effects.add('motion'); }
    if (impact.sfxAdded > 0) { parts.push(french ? countText(impact.sfxAdded, 'effet sonore ajouté', 'effets sonores ajoutés') : countText(impact.sfxAdded, 'sound effect added', 'sound effects added')); effects.add('sound'); }
    if (impact.mattedAdded > 0) { parts.push(french ? `arrière-plan modifié sur ${countText(impact.mattedAdded, 'clip')}` : `background changed on ${countText(impact.mattedAdded, 'clip')}`); effects.add('background'); }
    if (impact.shortsAdded > 0) { parts.push(french ? countText(impact.shortsAdded, 'short prêt à exporter', 'shorts prêts à exporter') : countText(impact.shortsAdded, 'short ready to export', 'shorts ready to export')); effects.add('shorts'); }
    if (impact.captionsRemoved > 0) parts.push(french ? countText(impact.captionsRemoved, 'ligne de sous-titres retirée', 'lignes de sous-titres retirées') : countText(impact.captionsRemoved, 'caption line removed', 'caption lines removed'));
    if (impact.overlaysRemoved > 0) parts.push(french ? countText(impact.overlaysRemoved, 'graphisme retiré', 'graphismes retirés') : countText(impact.overlaysRemoved, 'graphic removed', 'graphics removed'));
    if (impact.sfxRemoved > 0) parts.push(french ? countText(impact.sfxRemoved, 'effet sonore retiré', 'effets sonores retirés') : countText(impact.sfxRemoved, 'sound effect removed', 'sound effects removed'));
    const fingerprintAdds = Object.values(impact.addedClips || {}).reduce((sum, count) => sum + count, 0);
    const itemsAdded = Math.max(fingerprintAdds, impact.timelineClipsAdded || 0,
        Math.max(0, impact.captionsAdded) + Math.max(0, impact.overlaysAdded)
        + Math.max(0, impact.sfxAdded) + Math.max(0, impact.transitionsAdded)
        + Math.max(0, impact.shortsAdded) + Math.max(0, impact.videoClipsAdded));
    parts.push(french
        ? `${itemsAdded} élément${itemsAdded === 1 ? '' : 's'} ajouté${itemsAdded === 1 ? '' : 's'}, ${impact.clipsTreated} clip${impact.clipsTreated === 1 ? '' : 's'} traité${impact.clipsTreated === 1 ? '' : 's'}`
        : `${itemsAdded} item${itemsAdded === 1 ? '' : 's'} added, ${impact.clipsTreated} timeline clip${impact.clipsTreated === 1 ? '' : 's'} treated`);
    const changed = impact.changedClips || {};
    const clipParts = [
        ['video', changed.video, french ? 'clip vidéo source modifié' : 'video source clip changed', french ? 'clips vidéo source modifiés' : 'video source clips changed'],
        ['audio', changed.audio, french ? 'clip audio source modifié' : 'audio source clip changed', french ? 'clips audio source modifiés' : 'audio source clips changed'],
        ['text', changed.text, french ? 'clip texte modifié' : 'text clip changed', french ? 'clips texte modifiés' : 'text clips changed'],
        ['overlay', changed.overlay, french ? 'clip graphique modifié' : 'graphic clip changed', french ? 'clips graphiques modifiés' : 'graphic clips changed'],
    ].filter(([, count]) => Number(count) > 0)
        .map(([, count, label, plural]) => countText(count, label, plural));
    if (clipParts.length) parts.push(...clipParts);
    if (impact.aspectChanged) { parts.push(french ? `format ${impact.aspectChanged.from || '?'} vers ${impact.aspectChanged.to || '?'}` : `frame ${impact.aspectChanged.from || '?'} to ${impact.aspectChanged.to || '?'}`); if (impact.aspectChanged.to === '9:16') effects.add('frame'); }
    if (parts.length === 0) return null;
    const why = [...effects].map(e => french ? ({
        shorter: 'un rythme plus serré, moins de raisons de faire défiler',
        captions: 'la vidéo reste compréhensible sans le son',
        motion: 'plus d’énergie visuelle aux moments importants',
        sound: 'des transitions et accents plus percutants',
        frame: 'remplit l’écran du téléphone',
        shorts: 'plus de possibilités de découverte sur chaque plateforme',
        background: 'la personne se détache du décor',
    }[e]) : VIEWER_EFFECT[e]).filter(Boolean);
    return `${parts.join(', ')}${why.length ? (french ? `. Pour le public : ${why.join('; ')}` : `. For the viewer: ${why.join('; ')}`) : ''}.`;
}

/** Build a ledger entry for a finished edit. */
export function ledgerEntry({ op, message = null, reasons = [], description = null, before = null, after = null, style = null } = {}) {
    if (!op) return null;
    const impact = editImpact(before, after);
    const why = (Array.isArray(reasons) ? reasons : []).filter(Boolean).map(String);
    const uniqueWhy = [...new Set(why)].slice(0, 4);
    return {
        op,
        at: Date.now(),
        summary: message ? String(message).slice(0, 400) : null,
        why: uniqueWhy.length ? uniqueWhy.join('; ') : (description || null),
        impact,
        impactText: impactText(impact),
        style: style || null,
    };
}

/** Add a measured timeline delta to the command's completion sentence. */
export function measuredCompletionMessage(message, before, after, language = 'en') {
    const measured = impactText(editImpact(before, after), language);
    const base = String(message || '').trim();
    if (!measured) return String(language).toLowerCase().startsWith('fr')
        ? 'Aucun changement mesurable n’a été appliqué à la timeline.'
        : 'No measurable change was applied to the timeline.';
    if (base && base.toLowerCase().includes(measured.toLowerCase())) return base;
    const prefix = String(language).toLowerCase().startsWith('fr') ? 'Résultat mesuré :' : 'Measured result:';
    return `${base ? `${base} ` : ''}${prefix} ${measured}`;
}

/** "What did you do?" — the whole ledger, in order, with why and impact. */
export function buildRecap(ledger, { style = null, facts = null } = {}) {
    const entries = (Array.isArray(ledger) ? ledger : []).filter(e => e && e.op && e.op !== 'chat');
    if (entries.length === 0) return 'Nothing has been edited in this project yet. Ask for a clean up, captions or an Auto edit and I will keep a record here.';
    const head = style && STYLE_NAMES[style] ? `Here is what I did, editing as a ${STYLE_NAMES[style]}:` : 'Here is what I did:';
    const lines = entries.slice(-20).map((e, i) => {
        const label = LABELS[e.op] || String(e.op).replace(/_/g, ' ');
        const why = e.why ? ` Why: ${String(e.why).replace(/\.$/, '')}.` : '';
        const impact = e.impactText ? ` Impact: ${e.impactText}` : (e.summary ? ` Result: ${String(e.summary).slice(0, 160)}` : '');
        return `${i + 1}. ${label}.${why}${impact}`;
    });
    const first = entries.find(e => e.impact && Number.isFinite(Number(e.impact.durationBefore)));
    let overall = '';
    if (first && facts && Number.isFinite(Number(facts.duration))) {
        const from = Number(first.impact.durationBefore);
        const to = Number(facts.duration);
        if (from > 0 && Math.abs(from - to) >= 0.5) {
            const pct = Math.round(((from - to) / from) * 100);
            overall = `\nOverall: ${fmtTime(from)} to ${fmtTime(to)} (${pct >= 0 ? '-' : '+'}${Math.abs(pct)}%)`;
        } else overall = `\nOverall: ${fmtTime(to)} long`;
        const extras = [];
        if (facts.captionClips) extras.push(`${facts.captionClips} caption lines`);
        if (facts.sfxClips) extras.push(`${facts.sfxClips} sound effects`);
        if (facts.animatedLayers) extras.push(`${facts.animatedLayers} animated layers`);
        if (facts.shorts) extras.push(`${facts.shorts} shorts ready`);
        if (extras.length) overall += `, ${extras.join(', ')}`;
        overall += '.';
    }
    const more = entries.length > 20 ? `\n(${entries.length - 20} earlier edits not shown.)` : '';
    return `${head}\n${lines.join('\n')}${overall}${more}`;
}

/** Compact entries for the Brain's prompt. */
export function ledgerForBrain(ledger, limit = 8) {
    return (Array.isArray(ledger) ? ledger : []).filter(e => e && e.op).slice(-limit)
        .map(e => ({ op: e.op, why: e.why ? String(e.why).slice(0, 160) : null, impact: e.impactText ? String(e.impactText).slice(0, 200) : null }));
}

export default { timelineFacts, editImpact, impactText, ledgerEntry, buildRecap, ledgerForBrain };
