/**
 * server/brain/StoryIntelligence.js
 *
 * The STORY map (Sprint 6). One level above ProjectIntelligence.
 *
 *   media_assets         → "what is each clip?"            (R21/R38)
 *   project_intelligence → "what is this PROJECT?"         (R44)
 *   this file            → "does the CUT tell that story?" (R51)
 *
 * Everything before this reasons about the BIN — what footage exists. This
 * reasons about what the user actually ASSEMBLED: where the hook lands, where
 * the cut sags, whether the clip order delivers the through-line the project
 * map identified. Those are questions no per-clip or per-bin view can answer,
 * because they are properties of the SEQUENCE.
 *
 * THE RULES IT INHERITS, each from a bug already documented:
 *
 *  1. FINGERPRINTED ON THE CUT, not the bin (R29/R44). The bin changes on
 *     upload; the cut changes on every trim. Sharing the project map's
 *     fingerprint would mean either a stale story map or a GPT call per edit.
 *
 *  2. NO TRANSCRIPT ⇒ NO STORY MAP. Beats are a claim about meaning. Inferring
 *     them from clip durations alone is R30 exactly: a confident narrative read
 *     of content nobody looked at. Returns `insufficient_data` and writes a row
 *     saying so, rather than silently returning nothing (R38/R40's
 *     empty-vs-broken distinction).
 *
 *  3. NORMALISATION CONTAINS A WRONG ANSWER (R44). Beat names outside the
 *     vocabulary are clamped, timestamps outside the timeline are dropped, and
 *     clip ids the cut doesn't contain are discarded rather than stored — a
 *     hallucinated id handed to the Brain would be presented to the user as
 *     fact.
 *
 * Analysis only. This never mutates a timeline.
 */

'use strict';

const crypto = require('crypto');
const { storyMapStyleNote } = require('./editingStyles');

const { supabaseAdmin } = require('../../config/database');
const { getAIClient, isAIConfigured, resolveModel, resolveProvider, createGeminiChatCompletionWithFailover } = require('../../services/AIProvider');
const { repairAndParseJSON } = require('../../services/motionProvider');

/** Beat vocabulary. Closed, because the Brain switches on these. */
const BEATS = ['hook', 'setup', 'build', 'turn', 'payoff', 'outro', 'filler'];

const HOOK_STRENGTHS = ['strong', 'adequate', 'weak', 'absent'];
const SEVERITIES     = ['low', 'medium', 'high'];

// Strict JSON Schema Mode — same fix already applied to interviewRoutes.js's
// rhythm-zoom endpoint and EditorialBrain.js this session. deriveMap()'s loose
// `response_format: json_object` let Groq's small open-weight model produce
// JSON that satisfied the parser but not this file's own (much stricter)
// vocabulary — "Failed to validate JSON" 400s under load on real transcripts.
// Constrained decoding makes that structurally impossible instead of relying
// on prompt instructions the model can drift from. Shape matches exactly what
// normalizeMap() below reads — every optional field is a nullable type union
// (strict mode has no true "optional": every key must be in `required`).
const STORY_MAP_SCHEMA = {
    type: 'json_schema',
    json_schema: {
        name: 'story_map',
        strict: true,
        schema: {
            type: 'object',
            properties: {
                beats: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            beat:     { type: 'string', enum: BEATS },
                            startSec: { type: 'number' },
                            endSec:   { type: 'number' },
                            clipIds:  { type: 'array', items: { type: 'string' } },
                            summary:  { type: ['string', 'null'] },
                        },
                        required: ['beat', 'startSec', 'endSec', 'clipIds', 'summary'],
                        additionalProperties: false,
                    },
                },
                hook: {
                    type: 'object',
                    properties: {
                        atSec:    { type: ['number', 'null'] },
                        strength: { type: 'string', enum: HOOK_STRENGTHS },
                        note:     { type: ['string', 'null'] },
                    },
                    required: ['atSec', 'strength', 'note'],
                    additionalProperties: false,
                },
                sagWindows: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            startSec: { type: 'number' },
                            endSec:   { type: ['number', 'null'] },
                            reason:   { type: 'string' },
                            severity: { type: 'string', enum: SEVERITIES },
                        },
                        required: ['startSec', 'endSec', 'reason', 'severity'],
                        additionalProperties: false,
                    },
                },
                deliversThroughLine: { type: ['boolean', 'null'] },
                throughLineNote:     { type: ['string', 'null'] },
                issues: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            issue:      { type: 'string' },
                            severity:   { type: 'string', enum: SEVERITIES },
                            suggestion: { type: ['string', 'null'] },
                            atSec:      { type: ['number', 'null'] },
                        },
                        required: ['issue', 'severity', 'suggestion', 'atSec'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['beats', 'hook', 'sagWindows', 'deliversThroughLine', 'throughLineNote', 'issues'],
            additionalProperties: false,
        },
    },
};

/** Transcript characters below which any beat reading would be guesswork. */
const MIN_TRANSCRIPT_CHARS = 120;

// A single continuous clip can contain a complete spoken narrative. Give it a
// larger transcript window; multi-clip cuts stay bounded per clip.
const SINGLE_CLIP_TRANSCRIPT_CHARS = 12_000;
const MULTI_CLIP_TRANSCRIPT_CHARS = 1_000;

// Bound each model request while still covering every clip in a long edit.
const MAX_CLIPS_PER_STORY_BATCH = 40;

class StoryIntelligence {

    constructor({ openai = null } = {}) {
        // Injectable so the regression executes the real derivation logic
        // against a stub instead of reaching the network.
        this._openai = openai;
        this._inFlight = new Map();
    }

    // ── Fingerprint ──────────────────────────────────────────────────────────

    /**
     * Hash of the CUT. Deliberately different inputs from ProjectIntelligence's:
     * clip ORDER and DURATIONS are what a story reading depends on, and both are
     * invisible to a bin-level hash.
     *
     * Every field used by the derivation prompt is included: transcript text,
     * clip label/role, project through-line/type, platform and style. Any of
     * those changing can materially change the story reading.
     *
     * PURE. Executed directly by the regression.
     */
    computeCutFingerprint(clips = [], editingStyle = null, { projectMap = null, platform = null } = {}) {
        // NOTE the absence of .sort() — deliberate, and the key difference from
        // ProjectIntelligence.computeFingerprint(), which sorts because a bin is
        // a SET. A cut is a SEQUENCE: reordering the same clips is a different
        // cut and must produce a different hash. The explicit index below is
        // belt-and-braces on top of that.
        const validClips = (clips || []).filter(c => c && c.id);
        const transcriptLimit = validClips.length === 1
            ? SINGLE_CLIP_TRANSCRIPT_CHARS
            : MULTI_CLIP_TRANSCRIPT_CHARS;
        const parts = validClips
            .map((c, i) => [
                i,                                   // position IS the story
                c.id,
                Math.round((c.duration || 0) * 10),  // 100ms resolution
                c.name || null,
                c.role || null,
                (c.transcript || c.text || '').trim().slice(0, transcriptLimit),
            ]);
        const input = {
            clips: parts,
            editingStyle: editingStyle || null,
            platform: platform || null,
            projectType: projectMap?.project_type || null,
            throughLine: projectMap?.through_line || null,
        };
        return crypto.createHash('sha1').update(JSON.stringify(input)).digest('hex');
    }

    // ── Read ─────────────────────────────────────────────────────────────────

    /** Stored map, or null. Never throws. */
    async getMap(projectId, userId) {
        if (!projectId || !userId) return null;
        try {
            const { data, error } = await supabaseAdmin
                .from('story_intelligence')
                .select('*')
                .eq('project_id', projectId)
                .eq('user_id', userId)
                .maybeSingle();
            if (error) throw error;
            return data || null;
        } catch (err) {
            console.warn('[StoryIntelligence] getMap failed:', err.message);
            return null;
        }
    }

    // ── Derive + persist ─────────────────────────────────────────────────────

    /**
     * Ensure a current story map exists, deriving one only when the CUT changed.
     *
     * @param {Object}  args
     * @param {Array}   args.clips       - assembled clips IN TIMELINE ORDER:
     *                                     { id, name, start, duration, transcript, role }
     * @param {Object}  [args.projectMap] - the project_intelligence row, for through-line
     * @returns {Promise<Object|null>}
     */
    async ensureMap({ projectId, userId, clips = [], projectMap = null, platform = null, editingStyle = null }) {
        if (!projectId || !userId) return null;

        const ordered = [...(clips || [])]
            .filter(c => c && c.id)
            .sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

        const fingerprint = this.computeCutFingerprint(ordered, editingStyle, { projectMap, platform });
        const inFlightKey = `${projectId}:${fingerprint}`;
        if (this._inFlight.has(inFlightKey)) {
            return this._inFlight.get(inFlightKey);
        }

        const taskPromise = (async () => {
            const existing = await this.getMap(projectId, userId);

            if (existing && existing.fingerprint === fingerprint
                && (existing.status === 'ok' || existing.status === 'insufficient_data')) {
                // An unchanged cut with insufficient data is a stable result
                // too. Re-persisting it on every /analyze request only creates
                // duplicate logs and database writes; a changed cut fingerprint
                // will naturally retry once there is more timeline material.
                return existing;
            }

            // Rule 2: refuse rather than guess.
            const reason = this._insufficientReason(ordered);
            if (reason) {
                console.log(`[StoryIntelligence] project ${projectId}: ${reason} — not deriving`);
                return await this._persist({
                    projectId, userId, fingerprint,
                    clipCount: ordered.length,
                    analysedSec: this._totalDuration(ordered),
                    status: 'insufficient_data',
                    map: { through_line_note: reason },
                }).catch(() => existing || null);
            }

            try {
                const derived = await this.deriveMap({ clips: ordered, projectMap, platform, editingStyle });
                if (!derived) return existing || null;

                return await this._persist({
                    projectId, userId, fingerprint,
                    clipCount: ordered.length,
                    analysedSec: this._totalDuration(ordered),
                    status: 'ok',
                    map: derived,
                });
            } catch (err) {
                console.error(`[StoryIntelligence] derivation failed for ${projectId}:`, err.message);
                await this._persist({
                    projectId, userId, fingerprint,
                    clipCount: ordered.length,
                    analysedSec: this._totalDuration(ordered),
                    status: 'failed',
                    map: {},
                }).catch(() => {});
                return existing || null;
            }
        })();

        this._inFlight.set(inFlightKey, taskPromise);
        try {
            return await taskPromise;
        } finally {
            this._inFlight.delete(inFlightKey);
        }
    }

    /**
     * Why this cut can't be read as a story, or null if it can.
     * PURE — the regression executes it directly.
     */
    _insufficientReason(clips = []) {
        const transcriptChars = clips
            .reduce((n, c) => n + (c.transcript || c.text || '').trim().length, 0);
        if (transcriptChars < MIN_TRANSCRIPT_CHARS) {
            return 'no usable transcript on the timeline — beats would be guesswork';
        }
        return null;
    }

    _totalDuration(clips = []) {
        return Math.round(
            clips.reduce((n, c) => n + (c.duration || 0), 0) * 10
        ) / 10;
    }

    /** Analyze the complete cut in one or more bounded model requests. */
    async deriveMap({ clips = [], projectMap = null, platform = null, editingStyle = null }) {
        if (!clips.length) return null;

        if (!this._openai && !isAIConfigured({ capability: 'brain' })) {
            throw new Error('no AI provider configured — cannot derive a story map');
        }

        const openai = this._openai || getAIClient({ timeout: 60_000, capability: 'brain' });
        if (!openai) throw new Error('AI client unavailable');

        if (clips.length > MAX_CLIPS_PER_STORY_BATCH) {
            return this._deriveMapInBatches({ clips, projectMap, platform, editingStyle, openai });
        }

        const parsed = await this._requestStoryMap(openai, this.buildDerivationPrompt({ clips, projectMap, platform, editingStyle }));
        return this.normalizeMap(parsed, clips);
    }

    async _deriveMapInBatches({ clips, projectMap, platform, editingStyle, openai }) {
        const maps = [];
        let offsetSec = 0;
        for (let index = 0; index < clips.length; index += MAX_CLIPS_PER_STORY_BATCH) {
            const batch = clips.slice(index, index + MAX_CLIPS_PER_STORY_BATCH);
            const parsed = await this._requestStoryMap(openai, this.buildDerivationPrompt({
                clips: batch, projectMap, platform, editingStyle,
            }));
            const local = this.normalizeMap(parsed, batch);
            maps.push({ map: local, offsetSec });
            offsetSec += this._totalDuration(batch);
        }

        const shift = (value, offset) => value === null || value === undefined ? value : Math.round((value + offset) * 10) / 10;
        const hookCandidates = maps.map(({ map, offsetSec }) => ({
            atSec: shift(map.hook_at_sec, offsetSec),
            strength: map.hook_strength,
            note: map.hook_note,
        })).filter(hook => hook.atSec !== null && hook.strength !== 'absent');
        // A short-form hook is an opening event, so retain the first grounded
        // hook across the complete cut rather than letting later batches replace it.
        const hook = hookCandidates.sort((a, b) => a.atSec - b.atSec)[0]
            || { atSec: null, strength: 'absent', note: null };

        const merged = {
            beats: maps.flatMap(({ map, offsetSec }) => map.beats.map(beat => ({
                ...beat,
                startSec: shift(beat.startSec, offsetSec),
                endSec: shift(beat.endSec, offsetSec),
            }))),
            hook,
            sagWindows: maps.flatMap(({ map, offsetSec }) => map.sag_windows.map(sag => ({
                ...sag,
                startSec: shift(sag.startSec, offsetSec),
                endSec: shift(sag.endSec, offsetSec),
            }))),
            deliversThroughLine: maps.some(({ map }) => map.delivers_through_line === false)
                ? false
                : maps.every(({ map }) => map.delivers_through_line === true) ? true : null,
            throughLineNote: maps.map(({ map }) => map.through_line_note).filter(Boolean).join(' '),
            issues: maps.flatMap(({ map, offsetSec }) => map.issues.map(issue => ({
                ...issue,
                atSec: shift(issue.atSec, offsetSec),
            }))),
        };
        return this.normalizeMap(merged, clips);
    }

    async _requestStoryMap(openai, prompt) {
        const isGroq = resolveProvider({ capability: 'brain' }) === 'groq';
        const callPayload = {
            // R84 missed this call site (same bug as ProjectIntelligence.js) —
            // hardcoded 'gpt-4o' 404s under AI_PROVIDER=groq/gemini. Route
            // through resolveModel() like every other real call site does.
            model:           resolveModel('gpt-4o', 'brain'),
            messages:        [{ role: 'user', content: prompt }],
            response_format: STORY_MAP_SCHEMA,
            temperature:     0.2,
            max_tokens:      3000,
            // Structured extraction, not open-ended reasoning — cap the
            // model's internal thinking so it spends the token budget on the
            // schema fields, not on deliberating. Groq-only: 'reasoning_effort'
            // is a gpt-oss-specific field other providers' APIs don't expect.
            ...(isGroq ? { reasoning_effort: 'low' } : {}),
        };

        let completion;

        if (!completion) {
            if (!openai) {
                throw new Error('AI client unavailable');
            }
            try {
                completion = await openai.chat.completions.create(callPayload);
            } catch (callErr) {
            const isRateLimit = callErr.status === 429 || callErr.status === 413 || /rate limit|tpm|tokens per minute|request too large/i.test(callErr.message);
            const isTruncated = callErr.status === 400 && /max completion tokens|max_tokens|truncated|missing properties|validate json/i.test(callErr.message);

            // Failover to Gemini FIRST on TPM limits, rate limits, or schema/truncation issues
            if ((isRateLimit || isTruncated) && (process.env.GEMINI_API_KEY || isAIConfigured({ provider: 'gemini' }))) {
                try {
                    const geminiAi = getAIClient({ provider: 'gemini', capability: 'chat' });
                    if (geminiAi) {
                        console.warn('[StoryIntelligence] Rate limits / truncation reached on primary model; failing over to Gemini...');
                        completion = await createGeminiChatCompletionWithFailover(geminiAi, {
                            messages: [{ role: 'user', content: prompt }],
                            response_format: STORY_MAP_SCHEMA,
                            temperature: 0.2,
                            max_tokens: 3500,
                        });
                    }
                } catch (geminiErr) {
                    console.warn('[StoryIntelligence] Gemini failover failed:', geminiErr.message);
                }
            }

            if (!completion && (isRateLimit || isTruncated) && isGroq) {
                const groqFallbacks = ['llama-3.3-70b-versatile', 'openai/gpt-oss-20b'].filter(m => m !== callPayload.model);
                for (const fallbackModel of groqFallbacks) {
                    try {
                        console.warn(`[StoryIntelligence] Primary Groq model failed (${callErr.message}); trying fallback "${fallbackModel}"...`);
                        const fallbackPayload = {
                            ...callPayload,
                            model: fallbackModel,
                            max_tokens: 1500,
                            response_format: { type: 'json_object' },
                        };
                        delete fallbackPayload.reasoning_effort;
                        completion = await openai.chat.completions.create(fallbackPayload);
                        break;
                    } catch (fbErr) {
                        console.warn(`[StoryIntelligence] Fallback model "${fallbackModel}" failed:`, fbErr.message);
                    }
                }
            }

            if (!completion && (process.env.GEMINI_API_KEY || isAIConfigured({ provider: 'gemini' }))) {
                try {
                    const geminiAi = getAIClient({ provider: 'gemini', capability: 'chat' });
                    if (geminiAi) {
                        console.warn('[StoryIntelligence] Rate limits reached on primary model; failing over to Gemini...');
                        completion = await createGeminiChatCompletionWithFailover(geminiAi, {
                            messages: [{ role: 'user', content: prompt }],
                            response_format: STORY_MAP_SCHEMA,
                            temperature: 0.2,
                            max_tokens: 3500,
                        });
                    }
                } catch (geminiErr) {
                    console.warn('[StoryIntelligence] Gemini failover failed:', geminiErr.message);
                }
            }
            if (!completion) throw callErr;
        }
    }

        const raw = completion?.choices?.[0]?.message?.content;
        if (!raw) throw new Error('model returned no content');

        const parsed = repairAndParseJSON(raw);
        if (parsed?.data) return parsed.data;

        try { return JSON.parse(raw); }
        catch { throw new Error('model returned malformed JSON'); }
    }

    /**
     * Build the prompt. PURE, so the regression can assert on what the model is
     * actually asked — including that it must not invent beats for clips whose
     * content it cannot see.
     */
    buildDerivationPrompt({ clips = [], projectMap = null, platform = null, editingStyle = null }) {
        const styleNote = storyMapStyleNote(editingStyle);
        const transcriptLimit = clips.length === 1
            ? SINGLE_CLIP_TRANSCRIPT_CHARS
            : MULTI_CLIP_TRANSCRIPT_CHARS;
        let cursor = 0;
        const lines = clips.map((c, i) => {
            const start = Math.round(cursor * 10) / 10;
            cursor += (c.duration || 0);
            const transcript = (c.transcript || c.text || '').trim().slice(0, transcriptLimit);
            return [
                `${i + 1}. [${start}s–${Math.round(cursor * 10) / 10}s] id:${c.id}` +
                    ` "${c.name || 'untitled'}"${c.role ? ` (role: ${c.role})` : ''}`,
                transcript ? `     says: "${transcript}"` : '     says: (no transcript for this clip)',
            ].join('\n');
        }).join('\n');

        const throughLine = projectMap?.through_line
            ? `"${projectMap.through_line}"`
            : '(not established)';
        const projectType = projectMap?.project_type && projectMap.project_type !== 'unknown'
            ? projectMap.project_type
            : 'unknown';

        const singleClipGuidance = clips.length === 1
            ? `This is ONE continuous clip. Read the spoken transcript itself as a
narrative: identify its opening hook, setup, development, turn and payoff/outro
when the words support them. Do not claim that visual cuts or scene changes
occurred. The transcript has no word-level timecodes, so estimate beat positions
coarsely from their order across the clip duration; do not imply frame accuracy.

`
            : '';

        return `You are a senior editor reviewing an ASSEMBLED cut — not raw footage.

${singleClipGuidance}The clips below are in the exact order they play. Your job is to say whether
this SEQUENCE works as a story, and where it doesn't.

━━━ THE PROJECT ━━━
Type:         ${projectType}
Through-line: ${throughLine}
Platform:     ${platform || 'not specified'}${styleNote ? `
${styleNote}` : ''}
Total length: ${this._totalDuration(clips)}s across ${clips.length} clip(s)

━━━ THE CUT, IN ORDER ━━━
${lines}

━━━ HOW TO READ IT ━━━
• The HOOK is whatever makes someone keep watching. Say where it actually lands
  in seconds — if the strongest opening line is at 0:40, that is the finding,
  not "add a hook".
• A SAG is a stretch where nothing changes: no new information, no shift in
  energy, no visual change. Give real start/end seconds.
• Judge whether the order DELIVERS the through-line above. A cut can contain
  every needed piece and still bury the point.
• Only describe clips you can actually see content for. For a clip marked
  "(no transcript for this clip)" you may use its position and duration, but do
  NOT characterise what it says or shows.
• An empty issues list is a valid answer for a cut that works. Do not
  manufacture problems to fill the section.
• Every issue must point at a time in the cut, so the user can go look at it.

Return ONLY valid JSON:
{
  "beats": [
    { "beat": ${JSON.stringify(BEATS)}, "startSec": 0, "endSec": 0,
      "clipIds": ["<id>"], "summary": "<one sentence>" }
  ],
  "hook": { "atSec": 0, "strength": ${JSON.stringify(HOOK_STRENGTHS)}, "note": "<one sentence>" },
  "sagWindows": [
    { "startSec": 0, "endSec": 0, "reason": "<why it sags>", "severity": "low|medium|high" }
  ],
  "deliversThroughLine": true,
  "throughLineNote": "<one sentence on how the ORDER serves or buries the point>",
  "issues": [
    { "issue": "<what's wrong with this cut>", "severity": "low|medium|high",
      "suggestion": "<what to do>", "atSec": 0 }
  ]
}`;
    }

    /**
     * Coerce a model response into the stored shape.
     *
     * PURE. This is where a plausible-but-wrong narrative read stops: beats
     * outside the vocabulary are clamped, clip ids not in the cut are DROPPED
     * (a hallucinated id would otherwise be shown to the user as fact), and
     * timestamps outside the timeline are discarded rather than stored.
     */
    normalizeMap(parsed, clips = []) {
        const p = parsed || {};
        const validIds = new Set(clips.map(c => c && c.id).filter(Boolean));
        const totalSec = this._totalDuration(clips);

        const str = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;
        const sec = (v) => {
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) return null;
            // A timestamp past the end of the cut is not a real finding.
            return n > totalSec + 1 ? null : Math.round(n * 10) / 10;
        };

        const beats = Array.isArray(p.beats)
            ? p.beats
                .filter(b => b && BEATS.includes(b.beat))
                .map(b => ({
                    beat:     b.beat,
                    startSec: sec(b.startSec) ?? 0,
                    endSec:   sec(b.endSec) ?? 0,
                    clipIds:  Array.isArray(b.clipIds)
                        ? b.clipIds.filter(id => validIds.has(id))
                        : [],
                    summary:  str(b.summary),
                }))
            : [];

        const hook = p.hook || {};
        const sagWindows = Array.isArray(p.sagWindows)
            ? p.sagWindows
                .filter(s => s && str(s.reason) && sec(s.startSec) !== null)
                .map(s => ({
                    startSec: sec(s.startSec),
                    endSec:   sec(s.endSec) ?? sec(s.startSec),
                    reason:   str(s.reason),
                    severity: SEVERITIES.includes(s.severity) ? s.severity : 'medium',
                }))
            : [];

        const issues = Array.isArray(p.issues)
            ? p.issues
                .filter(i => i && str(i.issue))
                .map(i => ({
                    issue:      str(i.issue),
                    severity:   SEVERITIES.includes(i.severity) ? i.severity : 'medium',
                    suggestion: str(i.suggestion),
                    atSec:      sec(i.atSec),
                }))
            : [];

        return {
            beats,
            hook_at_sec:   sec(hook.atSec),
            hook_strength: HOOK_STRENGTHS.includes(hook.strength) ? hook.strength : 'absent',
            hook_note:     str(hook.note),
            sag_windows:   sagWindows,
            delivers_through_line:
                typeof p.deliversThroughLine === 'boolean' ? p.deliversThroughLine : null,
            through_line_note: str(p.throughLineNote),
            issues,
        };
    }

    // ── Private ──────────────────────────────────────────────────────────────

    async _persist({ projectId, userId, fingerprint, clipCount, analysedSec, status, map }) {
        const row = {
            project_id:   projectId,
            user_id:      userId,
            beats:        map.beats        ?? [],
            hook_at_sec:  map.hook_at_sec  ?? null,
            hook_strength: map.hook_strength ?? null,
            hook_note:    map.hook_note    ?? null,
            sag_windows:  map.sag_windows  ?? [],
            delivers_through_line: map.delivers_through_line ?? null,
            through_line_note:     map.through_line_note     ?? null,
            issues:       map.issues       ?? [],
            fingerprint,
            status,
            clip_count:   clipCount,
            analysed_sec: analysedSec,
            derived_at:   new Date().toISOString(),
            updated_at:   new Date().toISOString(),
        };

        // upsert, never .update() — an update matching zero rows reports NO
        // error in PostgREST, the mechanism that left media_assets empty (R38).
        const { data, error } = await supabaseAdmin
            .from('story_intelligence')
            .upsert(row, { onConflict: 'project_id' })
            .select()
            .maybeSingle();

        if (error) {
            console.error('[StoryIntelligence] persist failed:', error.message);
            throw error;
        }

        console.log(
            `[StoryIntelligence] project ${projectId}: story ${status} ` +
            `(${clipCount} clip(s), hook ${row.hook_strength || 'n/a'}` +
            `${row.hook_at_sec !== null ? ` @${row.hook_at_sec}s` : ''}, ` +
            `${(row.sag_windows || []).length} sag(s), ${(row.issues || []).length} issue(s))`
        );
        return data || row;
    }
}

module.exports = { StoryIntelligence, BEATS, HOOK_STRENGTHS };
