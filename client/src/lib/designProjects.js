/**
 * designProjects.js — Design Studio projects saved in the user's account (R170).
 *
 * A design is an ordinary row of `projects`, marked by
 * `timeline_state.kind === 'design'` with the studio state under
 * `timeline_state.design`. No schema change: the dashboard reads the marker
 * through `kind:timeline_state->>kind` without loading the whole design.
 *
 * THE GUARD THAT MATTERS: the studio used to open on the last VIDEO project's
 * id when it had none of its own, and its autosave wrote
 * `{ metadata: { design_studio } }` as that project's whole timeline_state —
 * silently wiping the user's video edit. saveDesign() therefore refuses to
 * write to any row that is not already a design.
 */
import { supabase } from './supabaseClient.js';

export const DESIGN_KIND = 'design';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isCloudId = (id) => UUID.test(String(id || ''));

const FORMAT_ASPECT = { thumbnail: '16:9', social: '1:1', carousel: '4:5', product: '3:2', packaging: '2:3', ad: '4:5', print: '1:1.41', cover: '2:3', banner: '3:1', logo: '1:1', illustration: '3:2', infographic: '4:5', 'title-card': '16:9' };
export const aspectForFormat = (formatId, customFormat = null) => formatId === 'custom' && Number(customFormat?.w) > 0 && Number(customFormat?.h) > 0
    ? `${Math.round(Number(customFormat.w))}:${Math.round(Number(customFormat.h))}`
    : (FORMAT_ASPECT[formatId] || '16:9');

/** The saved shape. Unknown keys are dropped so a stray field cannot grow the row. */
export function designState(payload = {}) {
    return {
        kind: DESIGN_KIND,
        design: {
            layers: Array.isArray(payload.layers) ? payload.layers : [],
            selectedFormat: payload.selectedFormat || 'thumbnail',
            customFormat: payload.selectedFormat === 'custom' && Number.isFinite(Number(payload.customFormat?.w)) && Number.isFinite(Number(payload.customFormat?.h))
                ? { id: 'custom', label: String(payload.customFormat.label || 'Custom size').slice(0, 60), res: String(payload.customFormat.res || '').slice(0, 40), w: Math.max(256, Math.min(4096, Math.round(Number(payload.customFormat.w)))), h: Math.max(256, Math.min(4096, Math.round(Number(payload.customFormat.h)))), aspect: `${Math.round(Number(payload.customFormat.w))}/${Math.round(Number(payload.customFormat.h))}` }
                : null,
            brandKit: payload.brandKit || null,
            briefText: typeof payload.briefText === 'string' ? payload.briefText : '',
            customComponents: Array.isArray(payload.customComponents) ? payload.customComponents : [],
            mediaAssets: Array.isArray(payload.mediaAssets) ? payload.mediaAssets : [],
            // R190: carousel slides. `layers` above stays the active slide, so a
            // design saved before pages existed (or read by older code) still
            // opens on a real slide.
            ...(Array.isArray(payload.pages) && payload.pages.length > 0 ? {
                pages: payload.pages.slice(0, 20)
                    .filter(page => page && Array.isArray(page.layers))
                    .map(page => ({ id: String(page.id || '').slice(0, 60), name: String(page.name || '').slice(0, 40), layers: page.layers })),
                activePageId: typeof payload.activePageId === 'string' ? payload.activePageId.slice(0, 60) : null,
            } : {}),
            // The local copy's own time, so the editor can tell on opening whether
            // the browser holds a change the account never received.
            updatedAt: Number.isFinite(Number(payload.updatedAt)) && Number(payload.updatedAt) > 0 ? Number(payload.updatedAt) : Date.now(),
        },
    };
}

export const isDesignState = (state) => state && typeof state === 'object' && state.kind === DESIGN_KIND;

async function currentUserId() {
    const { data: { user } = {} } = await supabase.auth.getUser();
    return user?.id || null;
}

/** @returns {Promise<{ id: string } | { error: string }>} */
export async function createDesignProject(name, payload = {}) {
    const userId = await currentUserId();
    if (!userId) return { error: 'Sign in to create a design.' };
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled design';
    const state = designState(payload);
    const { data, error } = await supabase.from('projects').insert({
        user_id: userId,
        name: clean,
        timeline_state: state,
        aspect_ratio: aspectForFormat(state.design.selectedFormat, state.design.customFormat),
        duration: 0,
    }).select('id').single();
    if (error) {
        console.error('[designProjects] create failed:', error.message);
        return { error: 'The design could not be created. Try again.' };
    }
    return { id: data.id };
}

/**
 * @returns {Promise<{ name: string, design: object } | { error: string, notDesign?: boolean, missing?: boolean }>}
 */
export async function loadDesign(projectId) {
    if (!isCloudId(projectId)) return { error: 'Not a saved design.', missing: true };
    const { data, error } = await supabase.from('projects').select('id, name, timeline_state, updated_at').eq('id', projectId).maybeSingle();
    if (error) return { error: error.message };
    if (!data) return { error: 'This design was not found.', missing: true };
    if (!isDesignState(data.timeline_state)) return { error: 'This project is a video project, not a design.', notDesign: true };
    // R194: `revision` is the SERVER's updated_at. It decides which copy is
    // newer; a browser clock never does.
    return { name: data.name, design: data.timeline_state.design || {}, revision: data.updated_at || null };
}

/**
 * Save the studio state. Refuses (and says so) unless the row is a design:
 * the filter on `timeline_state->>kind` makes the database itself the guard,
 * so a video project can never be overwritten from here, whatever id arrives.
 *
 * R194: `expectedRevision` is the account revision this design was loaded or
 * last saved at. When the account has moved on since (another tab or device
 * saved), the account's copy is first kept as a version, then this save goes
 * through: nothing is lost, and the user's current screen wins.
 * @returns {Promise<{ ok: boolean, revision?: string|null, conflict?: boolean }>}
 */
export async function saveDesign(projectId, payload, name, { expectedRevision = null } = {}) {
    if (!isCloudId(projectId)) return { ok: false };
    const state = designState(payload);
    const updates = {
        timeline_state: state,
        aspect_ratio: aspectForFormat(state.design.selectedFormat, state.design.customFormat),
        updated_at: new Date().toISOString(),
    };
    if (name !== undefined) updates.name = String(name).trim().slice(0, 120) || 'Untitled design';
    const write = (guardRevision) => {
        let query = supabase.from('projects').update(updates).eq('id', projectId).eq('timeline_state->>kind', DESIGN_KIND);
        if (guardRevision) query = query.eq('updated_at', guardRevision);
        return query.select('id, updated_at');
    };
    let { data, error } = await write(expectedRevision);
    if (error) { console.error('[designProjects] save failed:', error.message); return { ok: false }; }
    let conflict = false;
    if ((!data || data.length === 0) && expectedRevision) {
        // Either the account moved on, or the row is not a design any more.
        const { data: current, error: readError } = await supabase.from('projects')
            .select('timeline_state, updated_at').eq('id', projectId).maybeSingle();
        if (readError) { console.error('[designProjects] save check failed:', readError.message); return { ok: false }; }
        if (!current || !isDesignState(current.timeline_state)) { console.error('[designProjects] save matched no design row; nothing written'); return { ok: false }; }
        conflict = true;
        console.warn('[designProjects] the account copy changed since it was opened; keeping it as a version before saving');
        await saveDesignVersion(projectId, current.timeline_state.design, 'other-save');
        ({ data, error } = await write(null));
        if (error) { console.error('[designProjects] save failed:', error.message); return { ok: false }; }
    }
    // R38: an update that matched no row is not an error, and must not read as saved.
    if (!data || data.length === 0) { console.error('[designProjects] save matched no design row; nothing written'); return { ok: false }; }
    return { ok: true, revision: data[0].updated_at || null, conflict };
}

/** Content layers (anything but the background) across every slide. */
export function designContentCount(design = {}) {
    const pages = Array.isArray(design?.pages) && design.pages.length ? design.pages : [{ layers: design?.layers }];
    return pages.reduce((n, page) => n + (Array.isArray(page?.layers) ? page.layers.filter(l => l && l.type !== 'bg' && l.id !== 'background').length : 0), 0);
}

/**
 * R194: previous versions, kept in `design_versions` (the 20 newest per
 * design; a trigger prunes older ones). Failing to keep a version is logged
 * and never stops a save.
 * @param {'autosave'|'before-restore'|'other-save'|'browser-copy'|'before-shrink'} reason
 */
export async function saveDesignVersion(projectId, design, reason = 'autosave') {
    if (!isCloudId(projectId) || !design || typeof design !== 'object') return false;
    try {
        const userId = await currentUserId();
        if (!userId) return false;
        const clean = designState(design).design;
        const { error } = await supabase.from('design_versions').insert({
            project_id: projectId,
            user_id: userId,
            design: clean,
            reason: String(reason).slice(0, 40),
            layer_count: designContentCount(clean),
            slide_count: Array.isArray(clean.pages) ? clean.pages.length : 1,
        });
        if (error) { console.warn('[designProjects] version not kept:', error.message); return false; }
        return true;
    } catch (error) {
        console.warn('[designProjects] version not kept:', error?.message || error);
        return false;
    }
}

/** Newest first, without the designs themselves. */
export async function listDesignVersions(projectId) {
    if (!isCloudId(projectId)) return [];
    const { data, error } = await supabase.from('design_versions')
        .select('id, reason, layer_count, slide_count, created_at')
        .eq('project_id', projectId).order('created_at', { ascending: false }).limit(20);
    if (error) { console.warn('[designProjects] versions unavailable:', error.message); return []; }
    return data || [];
}

export async function loadDesignVersion(projectId, versionId) {
    const { data, error } = await supabase.from('design_versions')
        .select('design').eq('project_id', projectId).eq('id', versionId).maybeSingle();
    if (error || !data) return null;
    return data.design || null;
}
