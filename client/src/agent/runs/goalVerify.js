/**
 * client/src/agent/runs/goalVerify.js — the verify step: check the finished
 * shorts against the goal's success criteria (R176b, layer 2). Pure.
 *
 * Judged on the FINISHED timelines, not on what was asked of the pipeline:
 * a short is "under 60 s" when its built timeline is, "captioned" when it has
 * caption clips with text, "on brand" when the brand accent is on something
 * in it. Only criteria the request set are checked; the rest are not judged.
 */

const LENGTH_TOLERANCE_S = 0.5;

function isCaptionTrack(track) {
    return track?.type === 'text' && track.id !== 'track-short-title' && !/title|cta/i.test(String(track.id || ''));
}

function normalizedWords(value) {
    return String(value || '').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

/** Check rendered caption words against this short's own selected passage. */
export function captionTranscriptMatch(built) {
    const source = (Array.isArray(built?.words) ? built.words : [])
        .flatMap(w => normalizedWords(w?.word ?? w?.text));
    const captionClips = (Array.isArray(built?.tracks) ? built.tracks : [])
        .filter(isCaptionTrack).flatMap(t => t.clips || []);
    const captions = captionClips.flatMap(c => normalizedWords(c?.content ?? c?.text
        ?? (Array.isArray(c?.words) ? c.words.map(w => w?.word ?? w?.text).join(' ') : '')));
    if (!source.length || !captions.length) return null;
    let cursor = 0;
    let matched = 0;
    for (const token of captions) {
        const found = source.indexOf(token, cursor);
        if (found >= 0) {
            matched += 1;
            cursor = found + 1;
        }
    }
    const ratio = matched / captions.length;
    return { matched, total: captions.length, ratio, ok: ratio >= 0.9 };
}

/** Facts about one finished short. Exported for the test. */
export function shortFacts(built, brand) {
    const tracks = Array.isArray(built?.tracks) ? built.tracks : [];
    const captionClips = tracks.filter(isCaptionTrack).flatMap(t => t.clips || [])
        .filter(c => String(c?.content ?? c?.text ?? '').trim() || (Array.isArray(c?.words) && c.words.length));
    let branded = null;
    const accent = String(brand?.accent || '').toLowerCase();
    if (accent) {
        let json = '';
        try { json = JSON.stringify(tracks).toLowerCase(); } catch { json = ''; }
        branded = json.includes(accent);
    }
    return {
        duration: Number(built?.duration) || 0,
        captions: captionClips.length,
        branded,
        captionTranscriptMatch: captionTranscriptMatch(built),
    };
}

/**
 * @param {object} criteria  goal.criteria after the plan was approved
 * @param {Array<{shortId:string, platform:string, facts:{duration:number, captions:number, branded:boolean|null}}>} results
 * @param {{ hasBrandKit?: boolean, finishedCount?: number, expectedKeptCount?: number, droppedCount?: number }} [ctx]
 * @returns {{ met: boolean, checks: Array<{id:string, ok:boolean, detail:string}> }}
 */
export function verifyShorts(criteria = {}, results = [], ctx = {}) {
    const checks = [];
    // Shorts finished before a reload count toward the total too.
    const n = Math.max(results.length, Number(ctx.finishedCount) || 0);
    const add = (id, ok, detail) => checks.push({ id, ok: !!ok, detail });

    if (criteria.count != null) {
        const expected = Number.isFinite(Number(ctx.expectedKeptCount))
            ? Math.max(0, Number(ctx.expectedKeptCount)) : criteria.count;
        const droppedNote = Number(ctx.droppedCount) > 0
            ? `; ${Number(ctx.droppedCount)} dropped short${Number(ctx.droppedCount) === 1 ? '' : 's'} excluded from this check` : '';
        add('count', n >= expected, n >= expected
            ? `${n} kept short${n === 1 ? '' : 's'} finished${droppedNote}`
            : `${n} of the ${expected} kept shorts were finished${droppedNote}`);
    } else {
        add('count', n > 0, `${n} short${n === 1 ? '' : 's'} finished`);
    }

    if (criteria.maxSeconds) {
        const over = results.filter(r => r.facts.duration > criteria.maxSeconds + LENGTH_TOLERANCE_S);
        add('length', over.length === 0, over.length === 0
            ? `every short is under ${criteria.maxSeconds} s (longest ${Math.round(Math.max(0, ...results.map(r => r.facts.duration)))} s)`
            : `${over.length} short${over.length === 1 ? ' is' : 's are'} over ${criteria.maxSeconds} s (${over.map(r => `${Math.round(r.facts.duration)} s`).join(', ')})`);
    }

    if (criteria.captions === true) {
        const bare = results.filter(r => !(r.facts.captions > 0));
        add('captions', bare.length === 0, bare.length === 0
            ? 'every short has captions'
            : `${bare.length} short${bare.length === 1 ? ' has' : 's have'} no captions (the video may have no transcript yet)`);
    } else if (criteria.captions === false) {
        const captioned = results.filter(r => r.facts.captions > 0);
        add('captions', captioned.length === 0, captioned.length === 0 ? 'no captions, as asked' : `${captioned.length} short(s) still carry captions`);
    }

    const checkedCaptions = results.filter(r => r.facts.captionTranscriptMatch);
    if (checkedCaptions.length) {
        const mismatched = checkedCaptions.filter(r => r.facts.captionTranscriptMatch.ok !== true);
        add('caption_source', mismatched.length === 0,
            mismatched.length === 0
                ? `captions were checked against each short's selected speech passage (${checkedCaptions.length} checked)`
                : `${mismatched.length} short${mismatched.length === 1 ? '' : 's'} has captions that do not match its selected speech passage`);
    }

    if (criteria.brand) {
        if (!ctx.hasBrandKit) {
            add('brand', false, 'no brand kit is set for this project, so there were no brand colours to apply');
        } else {
            const off = results.filter(r => r.facts.branded !== true);
            add('brand', off.length === 0, off.length === 0 ? 'the brand colours are on every short' : `${off.length} short(s) do not show the brand colours`);
        }
    }

    if (criteria.platforms && criteria.platforms.length) {
        const wrong = results.filter(r => !criteria.platforms.includes(r.platform));
        add('platforms', wrong.length === 0, wrong.length === 0
            ? `made for ${criteria.platforms.join(', ')}`
            : `${wrong.length} short(s) are set for another platform`);
    }

    return { met: checks.every(c => c.ok), checks };
}

export default { verifyShorts, shortFacts, captionTranscriptMatch };
