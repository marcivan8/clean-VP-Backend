'use strict';

/**
 * server/audio-engine/search/TaxonomyService.js
 *
 * Provides taxonomy-aware retrieval from the assets, sound_effects,
 * luts, presets, and stickers tables via Supabase.
 *
 * Methods are grouped by asset type:
 *   SFX     — getSFXByIntents, getSFXByEvent, getSFXByName
 *   LUT     — getLUTsByProfile, getLUTsByIntents, getLUTByName
 *   Preset  — getPresetsByType, getPresetsByIntents, getPresetByName
 *   Sticker — getStickersByKeywords, getStickersByKind, getStickerByName (R83)
 *   Generic — getAssetsByIds, incrementUseCount
 */

const { supabaseAdmin } = require('../../../config/database.js');
const { AssetType, PresetType } = require('../types.js');

// Words that say nothing about a sound. Text matching is by substring, so
// "for" or "sound" would match most of the catalog and hide intent results.
const SEARCH_FILLER_WORDS = new Set((
    'a an the and or of for to in on at with some my me this that when add find give need want '
    + 'sound sounds effect effects sfx audio noise '
    + 'un une le la les de du des pour avec et ou sur dans mon ma ajoute son bruit effet'
).split(' '));

class TaxonomyService {
    constructor() {
        this.db = supabaseAdmin;
    }

    // ── SFX ───────────────────────────────────────────────────────────────────

    /** Browse the active sound library when the SFX tab opens without a query. */
    async getPopularSFX(limit = 20) {
        try {
            const { data, error } = await this.db
                .from('assets')
                .select('*, sound_effects (*)')
                .eq('type', AssetType.SOUND_EFFECT)
                .eq('is_active', true)
                .order('use_count', { ascending: false })
                .order('display_name', { ascending: true })
                .limit(limit);

            if (error) throw error;
            return this._mergeSFX(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getPopularSFX]', err.message);
            return [];
        }
    }

    /**
     * Find sound effects by their actual title, description, category, or
     * indexed search keywords. Intent matches are handled separately and are
     * only used when this direct lookup has no hits.
     */
    async getSFXByKeywords(query, limit = 30) {
        const normalized = String(query || '').toLowerCase().trim();
        const tokens = [...new Set(normalized.match(/[\p{L}\p{N}]+/gu) || [])]
            .filter(token => token.length > 1 && !SEARCH_FILLER_WORDS.has(token))
            .slice(0, 8);
        if (!tokens.length) return [];

        // Keep PostgREST's OR expression safe and narrow. Indexed keywords
        // handle concepts; text fields cover catalog names and descriptions.
        const textTerms = tokens.map(token =>
            `display_name.ilike.%${token}%,name.ilike.%${token}%,description.ilike.%${token}%,category.ilike.%${token}%,sub_category.ilike.%${token}%`
        ).join(',');

        try {
            const base = () => this.db
                .from('assets')
                .select('*, sound_effects (*)')
                .eq('type', AssetType.SOUND_EFFECT)
                .eq('is_active', true);

            const [keywordResult, textResult] = await Promise.all([
                base().overlaps('search_keywords', tokens).limit(limit),
                base().or(textTerms).limit(limit),
            ]);
            if (keywordResult.error) throw keywordResult.error;
            if (textResult.error) throw textResult.error;

            const unique = new Map();
            for (const row of [...(keywordResult.data || []), ...(textResult.data || [])]) {
                if (!row?.id) continue;
                const name = `${row.display_name || ''} ${row.name || ''}`.toLowerCase();
                const description = `${row.description || ''} ${row.category || ''} ${row.sub_category || ''}`.toLowerCase();
                const keywords = (row.search_keywords || []).map(value => String(value).toLowerCase());
                const phraseHit = normalized.length > 2 && (name.includes(normalized) || keywords.includes(normalized));
                const nameHits = tokens.filter(token => name.includes(token)).length;
                const keywordHits = tokens.filter(token => keywords.some(keyword => keyword.includes(token))).length;
                const descriptionHits = tokens.filter(token => description.includes(token)).length;
                const score = (phraseHit ? 100 : 0) + nameHits * 12 + keywordHits * 8 + descriptionHits * 3;
                const merged = this._mergeSFX([row])[0];
                unique.set(row.id, { ...merged, _textMatchScore: score });
            }

            return [...unique.values()]
                .sort((a, b) => b._textMatchScore - a._textMatchScore || (b.use_count || 0) - (a.use_count || 0))
                .slice(0, limit);
        } catch (err) {
            console.error('[TaxonomyService.getSFXByKeywords]', err.message);
            return [];
        }
    }

    /**
     * Fetch SFX assets that match one or more EditingIntent values.
     * Ordered by use_count desc (popularity).
     *
     * @param {string[]} intents  — EditingIntent values
     * @param {number}   [limit=10]
     * @returns {Promise<Object[]>}
     */
    async getSFXByIntents(intents, limit = 10) {
        if (!intents?.length) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`
                    *,
                    sound_effects (*)
                `)
                .eq('type', AssetType.SOUND_EFFECT)
                .eq('is_active', true)
                .overlaps('editing_intents', intents)
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergeSFX(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getSFXByIntents]', err.message);
            return [];
        }
    }

    /**
     * Fetch SFX compatible with a specific TimelineEventType.
     *
     * @param {string}  eventType  — TimelineEventType value
     * @param {number}  [limit=5]
     * @returns {Promise<Object[]>}
     */
    async getSFXByEvent(eventType, limit = 5) {
        if (!eventType) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`
                    *,
                    sound_effects!inner (*)
                `)
                .eq('type', AssetType.SOUND_EFFECT)
                .eq('is_active', true)
                .contains('sound_effects.compatible_timeline_events', [eventType])
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergeSFX(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getSFXByEvent]', err.message);
            return [];
        }
    }

    /**
     * Fetch a single SFX by its slug name.
     *
     * @param {string} name
     * @returns {Promise<Object|null>}
     */
    async getSFXByName(name) {
        if (!name) return null;

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, sound_effects (*)`)
                .eq('name', name)
                .eq('type', AssetType.SOUND_EFFECT)
                .single();

            if (error || !data) return null;
            const merged = this._mergeSFX([data]);
            return merged[0] || null;
        } catch (err) {
            console.error('[TaxonomyService.getSFXByName]', err.message);
            return null;
        }
    }

    // ── LUTs ──────────────────────────────────────────────────────────────────

    /**
     * Fetch LUTs matching a warmth/contrast/saturation profile using the
     * search_luts_by_profile RPC.
     *
     * @param {{
     *   warmthMin?: number, warmthMax?: number,
     *   contrastMin?: number, contrastMax?: number,
     *   saturationMin?: number, saturationMax?: number,
     *   cinematicOnly?: boolean,
     * }} profile
     * @param {number} [limit=5]
     * @returns {Promise<Object[]>}
     */
    async getLUTsByProfile(profile = {}, limit = 5) {
        try {
            const { data, error } = await this.db.rpc('search_luts_by_profile', {
                warmth_min:      profile.warmthMin      ?? -5,
                warmth_max:      profile.warmthMax      ??  5,
                contrast_min:    profile.contrastMin    ?? -5,
                contrast_max:    profile.contrastMax    ??  5,
                saturation_min:  profile.saturationMin  ?? -5,
                saturation_max:  profile.saturationMax  ??  5,
                cinematic_only:  profile.cinematicOnly  ?? false,
                limit_count:     limit,
            });

            if (error) throw error;
            return data || [];
        } catch (err) {
            console.error('[TaxonomyService.getLUTsByProfile]', err.message);
            return [];
        }
    }

    /**
     * Fetch LUTs matching EditingIntent values.
     *
     * @param {string[]} intents
     * @param {number}   [limit=5]
     * @returns {Promise<Object[]>}
     */
    async getLUTsByIntents(intents, limit = 5) {
        if (!intents?.length) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, luts (*)`)
                .eq('type', AssetType.LUT)
                .eq('is_active', true)
                .overlaps('editing_intents', intents)
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergeLUTs(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getLUTsByIntents]', err.message);
            return [];
        }
    }

    /**
     * Fetch a single LUT by slug name.
     *
     * @param {string} name
     * @returns {Promise<Object|null>}
     */
    async getLUTByName(name) {
        if (!name) return null;

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, luts (*)`)
                .eq('name', name)
                .eq('type', AssetType.LUT)
                .single();

            if (error || !data) return null;
            const merged = this._mergeLUTs([data]);
            return merged[0] || null;
        } catch (err) {
            console.error('[TaxonomyService.getLUTByName]', err.message);
            return null;
        }
    }

    // ── Presets ───────────────────────────────────────────────────────────────

    /**
     * Fetch presets filtered by PresetType.
     *
     * @param {string}  presetType — PresetType value
     * @param {number}  [limit=5]
     * @returns {Promise<Object[]>}
     */
    async getPresetsByType(presetType, limit = 5) {
        if (!presetType) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, presets!inner (*)`)
                .eq('is_active', true)
                .eq('presets.preset_type', presetType)
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergePresets(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getPresetsByType]', err.message);
            return [];
        }
    }

    /**
     * Fetch presets matching EditingIntent values.
     *
     * @param {string[]} intents
     * @param {string|null} [presetTypeFilter]  — optional PresetType filter
     * @param {number}     [limit=5]
     * @returns {Promise<Object[]>}
     */
    async getPresetsByIntents(intents, presetTypeFilter = null, limit = 5) {
        if (!intents?.length) return [];

        try {
            let query = this.db
                .from('assets')
                .select(`*, presets (*)`)
                .eq('is_active', true)
                .overlaps('editing_intents', intents);

            if (presetTypeFilter) {
                query = query.eq('presets.preset_type', presetTypeFilter);
            }

            const { data, error } = await query
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergePresets(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getPresetsByIntents]', err.message);
            return [];
        }
    }

    /**
     * Fetch a single preset by slug name.
     *
     * @param {string} name
     * @returns {Promise<Object|null>}
     */
    async getPresetByName(name) {
        if (!name) return null;

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, presets (*)`)
                .eq('name', name)
                .single();

            if (error || !data) return null;
            const merged = this._mergePresets([data]);
            return merged[0] || null;
        } catch (err) {
            console.error('[TaxonomyService.getPresetByName]', err.message);
            return null;
        }
    }

    /**
     * Fetch a single preset by UUID.
     *
     * @param {string} id
     * @returns {Promise<Object|null>}
     */
    async getPresetById(id) {
        if (!id) return null;

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, presets (*)`)
                .eq('id', id)
                .single();

            if (error || !data) return null;
            const merged = this._mergePresets([data]);
            return merged[0] || null;
        } catch (err) {
            console.error('[TaxonomyService.getPresetById]', err.message);
            return null;
        }
    }

    // ── Stickers (icons/emoji — R83) ──────────────────────────────────────────

    /**
     * Fetch stickers (icons/emoji) whose search_keywords overlap the given
     * keywords — the same `overlaps()` shape getSFXByIntents/getPresetsByIntents
     * already use, just against `search_keywords` (free-text concepts, e.g.
     * "money", "warning", "love") rather than `editing_intents` (mood/genre),
     * since a sticker is picked for WHAT it depicts, not the edit's overall feel.
     *
     * @param {string[]} keywords
     * @param {?('icon'|'emoji')} [kindFilter] — restrict to one sticker_kind
     * @param {number} [limit=10]
     * @returns {Promise<Object[]>}
     */
    async getStickersByKeywords(keywords, kindFilter = null, limit = 10) {
        if (!keywords?.length) return [];

        try {
            let query = this.db
                .from('assets')
                .select(`*, stickers!inner (*)`)
                .eq('type', AssetType.STICKER)
                .eq('is_active', true)
                .overlaps('search_keywords', keywords);

            if (kindFilter) {
                query = query.eq('stickers.sticker_kind', kindFilter);
            }

            const { data, error } = await query
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergeStickers(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getStickersByKeywords]', err.message);
            return [];
        }
    }

    /**
     * Fetch stickers of a single kind ('icon' or 'emoji'), most-used first.
     * Useful for a browse/picker UI rather than a keyword search.
     *
     * @param {'icon'|'emoji'} kind
     * @param {number} [limit=20]
     * @returns {Promise<Object[]>}
     */
    async getStickersByKind(kind, limit = 20) {
        if (!kind) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, stickers!inner (*)`)
                .eq('type', AssetType.STICKER)
                .eq('is_active', true)
                .eq('stickers.sticker_kind', kind)
                .order('use_count', { ascending: false })
                .limit(limit);

            if (error) throw error;
            return this._mergeStickers(data || []);
        } catch (err) {
            console.error('[TaxonomyService.getStickersByKind]', err.message);
            return [];
        }
    }

    /**
     * Fetch a single sticker by slug name (e.g. "icon-heart", "emoji-fire").
     *
     * @param {string} name
     * @returns {Promise<Object|null>}
     */
    async getStickerByName(name) {
        if (!name) return null;

        try {
            const { data, error } = await this.db
                .from('assets')
                .select(`*, stickers (*)`)
                .eq('name', name)
                .eq('type', AssetType.STICKER)
                .single();

            if (error || !data) return null;
            const merged = this._mergeStickers([data]);
            return merged[0] || null;
        } catch (err) {
            console.error('[TaxonomyService.getStickerByName]', err.message);
            return null;
        }
    }

    // ── Generic ───────────────────────────────────────────────────────────────

    /**
     * Fetch multiple assets by their UUIDs.
     *
     * @param {string[]} ids
     * @returns {Promise<Object[]>}
     */
    async getAssetsByIds(ids) {
        if (!ids?.length) return [];

        try {
            const { data, error } = await this.db
                .from('assets')
                .select('*')
                .in('id', ids);

            if (error) throw error;
            return data || [];
        } catch (err) {
            console.error('[TaxonomyService.getAssetsByIds]', err.message);
            return [];
        }
    }

    /**
     * Increment use_count for an asset.
     * Fire-and-forget — does not throw.
     *
     * @param {string} assetId
     */
    async incrementUseCount(assetId) {
        if (!assetId) return;
        this.db.rpc('increment_asset_use_count', { asset_id: assetId }).catch(err => {
            console.warn('[TaxonomyService.incrementUseCount]', err.message);
        });
    }

    // ── Private merge helpers ─────────────────────────────────────────────────

    /**
     * Flatten Supabase joined rows (assets + sound_effects sub-object) into flat objects.
     * @private
     */
    _mergeSFX(rows) {
        return (rows || []).filter(Boolean).map(row => {
            const sfx = Array.isArray(row.sound_effects)
                ? row.sound_effects[0]
                : row.sound_effects;
            const { sound_effects: _ignored, ...base } = row;
            return { ...base, ...(sfx || {}) };
        });
    }

    /**
     * Flatten joined rows (assets + luts sub-object).
     * @private
     */
    _mergeLUTs(rows) {
        return (rows || []).filter(Boolean).map(row => {
            const lut = Array.isArray(row.luts) ? row.luts[0] : row.luts;
            const { luts: _ignored, ...base } = row;
            return {
                ...base,
                ...(lut || {}),
                // Always expose cssFilterPreview at top level
                cssFilterPreview: lut?.css_filter_preview || null,
            };
        });
    }

    /**
     * Flatten joined rows (assets + presets sub-object).
     * @private
     */
    _mergePresets(rows) {
        return (rows || []).filter(Boolean).map(row => {
            const preset = Array.isArray(row.presets) ? row.presets[0] : row.presets;
            const { presets: _ignored, ...base } = row;
            return { ...base, ...(preset || {}) };
        });
    }

    /**
     * Flatten joined rows (assets + stickers sub-object).
     * @private
     */
    _mergeStickers(rows) {
        return (rows || []).filter(Boolean).map(row => {
            const sticker = Array.isArray(row.stickers) ? row.stickers[0] : row.stickers;
            const { stickers: _ignored, ...base } = row;
            return { ...base, ...(sticker || {}) };
        });
    }
}

module.exports = { TaxonomyService };
