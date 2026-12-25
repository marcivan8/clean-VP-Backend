import { chapterAnchorAt } from './chapterAnchors.js';
import stockAssetSafety from '../../../shared/stockAssetSafety.cjs';
const { isLicensedPlayableStock, timelineVideoEnd, clampStockInterval } = stockAssetSafety;
import useTimelineStore from '../store/useTimelineStore.js';
import { performSilenceRemoval, performFillerRemoval, performAudioDenoise, performAudioNormalization } from '../services/autoEditService.js';
import { ContentAnalyzer } from './ContentAnalyzer.js';
import { LongFormEditPlanner } from './LongFormEditPlanner.js';
import { authFetch } from '../utils/authFetch.js';
import { autoEmphasizeCaptions, clearAllEmphasis } from '../utils/captionEmphasis.js';
import { evaluateMotionCompatibility } from './AnimationCompatibilityEvaluator.js';
import { saveResumableJob, clearResumableJob, getResumableJob, remainingCommandsFrom } from './longFormJobMemory.js';
import { segmentScript } from './ScriptSegmenter.js';
import { clampToTimelineRange, wordsInTimelineRange } from '../timeline/targetRangeResolver.js';
import { mapFindingsToTimeline } from '../timeline/targetRangeResolver.js';
import { pollJobResult } from '../utils/jobPoller.js';
import { mergeColorGrade, normalizeColorGradeAdjustments } from './colorGradeUtils.js';
import { drawTemplate, templateSize, TEMPLATE_KINDS } from '../motion/TemplateGraphics.js';
import { hasIcon, iconFromText } from '../motion/IconLibrary.js';
import { applyPresetToClip } from '../motion/ClipAdapter.js';
import { checkToolApprovalReceipt, describeToolCapabilities, validateToolInvocation } from './ToolCapabilityCatalog.js';
import { effectRegistry } from '../effects/EffectRegistry.js';
import { isHandAppliableEffect } from '../effects/handAppliable.js';
import { PARAM_TYPES } from '../effects/EffectNode.js';
import { COMPONENT_IDS, COMPONENT_PRESETS } from '../motion/ComponentLibrary.js';
import { MOTION_PRESETS } from '../motion/MotionPresets.js';
import { VECTOR_ILLUSTRATIONS } from '../motion/VectorIllustrationLibrary.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { buildAssetManifest } from './AssetManifest.js';
import { planSourceMoments } from './SourceMomentPlanner.js';
import { validateMotionExpression } from '../motion/MotionExpression.js';
import { currentAutoRunId } from './autoRunContext.js';
import { formatTimelineCutReview } from './timelineCutReview.js';
import { getMainVideoTrackId } from '../timeline/rippleDelete.js';
import { buildTimelineHighlightClipPayload, findClipForTimelineRange, formatTimelineTime } from './timelineHighlight.js';

/**
 * The footage effects the AI may put on a clip.
 *
 * R166 added `invert`: it is in ClipEffectAdapter's GPU clip-effect map, the
 * export compositor renders it and TimelineVisualEffects approximates it in
 * preview, so it was renderable end to end and simply unreachable — the AI
 * could not name it and, until the effects panel was mounted, neither could a
 * hand. scripts/test_effects_panel_wiring.mjs now asserts this list covers
 * everything the panel offers, so the two surfaces cannot drift apart again.
 *
 * Deliberately NOT here:
 *   lut_apply       — has its own commands (apply_lut, recommend_luts) and its
 *                     own export path; two ways to set a LUT is how preview and
 *                     export came apart in R14/R16/R53/R56.
 *   smart_zoom, beat_sync, emotion_frame
 *                   — implemented in engines/AIEffects.js, which is reachable
 *                     only through the unmounted client WebGL runtime (R165).
 *   speed_change, audio_normalize, audio_denoise
 *                   — retiming and audio, with their own commands.
 */
const ROKA_FOOTAGE_EFFECT_TYPES = Object.freeze([
    'blur_gaussian', 'blur_radial', 'blur_motion', 'glow', 'vignette', 'rgb_split',
    'film_grain', 'glitch', 'color_grade', 'invert', 'shake', 'fade_in', 'fade_out',
]);
const ROKA_FOOTAGE_EFFECT_SET = new Set(ROKA_FOOTAGE_EFFECT_TYPES);
const ROKA_FOOTAGE_EFFECT_GUIDE = ROKA_FOOTAGE_EFFECT_TYPES.map(type => {
    const definition = effectRegistry.get(type);
    const params = Object.entries(definition?.params || {}).map(([key, param]) => {
        const range = Number.isFinite(Number(param.min)) && Number.isFinite(Number(param.max))
            ? ` ${param.min}–${param.max}` : '';
        const options = Array.isArray(param.options) ? ` (${param.options.join('|')})` : '';
        return `${key}${range}${options}`;
    }).join(', ');
    return `${type}: ${definition?.name || type}${params ? ` [${params}]` : ''}`;
}).join('; ');

/**
 * VideoEditorTools
 * Defines the available tools for the Autonomous Agent.
 * Follows the Command Pattern for Reversibility (Undo).
 *
 * FIX: longFormEdit() was generating a LongFormEditPlanner sub-plan and
 *      returning it with requiresApproval: true, but nothing in the pipeline
 *      picked up that inner plan and executed its steps. The video was left
 *      unchanged while the job reported success. Now the sub-plan is compiled
 *      and executed directly inside longFormEdit().
 */

const COLOR_WHEELS_TOOL_PROPERTIES = Object.fromEntries(['lift', 'gamma', 'gain', 'offset'].map(name => [name, {
    type: 'object', properties: {
        x: { type: 'number', minimum: -46, maximum: 46 },
        y: { type: 'number', minimum: -46, maximum: 46 },
        level: { type: 'number', minimum: -100, maximum: 100 },
    },
}]));
const COLOR_CURVES_TOOL_PROPERTIES = Object.fromEntries(['master', 'red', 'green', 'blue'].map(name => [name, {
    type: 'array', minItems: 2, maxItems: 16,
    items: { type: 'object', properties: {
        x: { type: 'number', minimum: 0, maximum: 1 },
        y: { type: 'number', minimum: 0, maximum: 1 },
    }, required: ['x', 'y'] },
}]));
const COLOR_SELECTIVE_TOOL_PROPERTIES = Object.fromEntries(['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'].map(name => [name, {
    type: 'object', properties: {
        hue: { type: 'number', minimum: -360, maximum: 360 },
        sat: { type: 'number', minimum: -100, maximum: 100 },
        lum: { type: 'number', minimum: -100, maximum: 100 },
    },
}]));

export const TOOL_DEFINITIONS = [
    {
        name: 'search_uploaded_assets',
        description: 'Search the complete uploaded media bin by filename and existing analysis evidence (description, transcript, scene, tags). Use this before choosing rushes when the bin is large or the prompt names a topic. Read-only; returns matching asset IDs, roles, analysis status, confidence, and pagination so no asset is silently hidden.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Topic, spoken phrase, scene, person, filename, or visual description to match against stored metadata.' },
                roles: { type: 'array', items: { type: 'string', enum: ['source', 'reference', 'stock', 'generated', 'audio', 'document'] } },
                types: { type: 'array', items: { type: 'string' } },
                includeReferences: { type: 'boolean', description: 'Include reference-only assets for inspiration. They remain ineligible as timeline sources.' },
                offset: { type: 'number', description: 'Result offset for paging through more matches.' },
                limit: { type: 'number', description: 'Page size, maximum 50 (default 20).' },
            },
            required: ['query'],
        },
    },
    {
        name: 'locate_visual_targets',
        description: 'Search video assets in the media bin and on the timeline for a visible object, person, action, or event. Returns timestamped candidate ranges, highlights matches already on the timeline, and identifies unplaced rushes by asset name. This tool never edits the video.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'A concrete visible subject or event to find, such as a red car, a person waving, or a product being shown.' },
                assetId: { type: 'string', description: 'Optional asset ID to search instead of every video asset on the timeline.' },
            },
            required: ['query'],
        },
    },
    {
        name: 'apply_target_ranges',
        description: 'Apply an edit to reviewed visual target candidate ranges. Only call after the user explicitly confirms. Supports cutting selected matches or adding contextual B-roll inside them.',
        parameters: {
            type: 'object',
            properties: {
                targetIds: { type: 'array', items: { type: 'string' }, description: 'Candidate IDs from the visual target search. Omit to use all currently reviewed candidates.' },
                operation: { type: 'string', enum: ['cut', 'broll'], description: 'Cut the matched timeline ranges, or add contextual B-roll inside each one.' },
                confirmed: { type: 'boolean', description: 'True only when the user has explicitly confirmed applying the reviewed candidate ranges.' },
            },
            required: ['operation', 'confirmed'],
        },
    },
    {
        name: 'resume_failed_job',
        description: 'Continue the last incomplete edit using its saved remaining operations.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'add_transitions_to_sections',
        description: 'Apply transitions at chapter boundaries or across cuts on the main video track.',
        parameters: {
            type: 'object',
            properties: {
                type: { type: 'string', description: 'Transition type, such as fade.' },
                duration: { type: 'number', description: 'Transition duration in seconds.' },
                apply_at: { type: 'string', enum: ['section_boundaries', 'all_cuts'] },
            },
        },
    },
    // --- Editing Tools ---
    {
        name: "cut_clip",
        description: "Splits a clip into two parts at a specific time.",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "ID of the clip to split" },
                time: { type: "number", description: "Timestamp to split at (in seconds)" },
                trackId: { type: "string", description: "ID of the track containing the clip" }
            },
            required: ["clipId", "time", "trackId"]
        }
    },
    {
        name: "remove_clip",
        description: "Removes a clip from the timeline.",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "ID of the clip to remove" },
                trackId: { type: "string", description: "ID of the track containing the clip" }
            },
            required: ["clipId", "trackId"]
        }
    },
    {
        name: "move_clip",
        description: "Moves a clip to a new start time.",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "ID of the clip to move" },
                trackId: { type: "string", description: "ID of the track containing the clip" },
                newStart: { type: "number", description: "New start time (in seconds)" }
            },
            required: ["clipId", "trackId", "newStart"]
        }
    },
    {
        name: "set_clip_speed",
        description: "Changes the playback speed of a clip.",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "ID of the clip" },
                trackId: { type: "string", description: "ID of the track" },
                speed: { type: "number", description: "Playback speed (e.g., 0.5, 1.0, 2.0)" }
            },
            required: ["clipId", "trackId", "speed"]
        }
    },

    // --- AI & Audio Tools ---
    {
        name: "silence_removal",
        description: "Automatically detects and removes silent parts from the video.",
        parameters: {
            type: "object",
            properties: {
                threshold: { type: "string", description: "Silence threshold (default: -30dB)" }
            }
        }
    },
    {
        name: "remove_filler_words",
        description: "Automatically detects and removes filler words (ums, uhs) from the video.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "denoise_audio",
        description: "Removes background noise from the audio.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "normalize_audio",
        description: "Normalizes audio levels to standard loudness.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "sync_clips_to_beat",
        description: "Automatically cuts video clips at detected beat markers.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "auto_captions",
        description: "Generate timed captions. If the user names an output language (for example English), set targetLanguage to its supported code; language is the spoken-source detection setting and should stay auto unless the user explicitly names the spoken language.",
        parameters: {
            type: "object",
            properties: {
                language: { type: "string", description: "Spoken source language for transcription, or auto (default)." },
                targetLanguage: { type: "string", description: "Requested caption output language code: en, fr, es, de, it, pt, nl, ar, hi, ja, ko, zh, or uk." },
            }
        }
    },

    // --- Visual & Project Tools ---
    {
        name: "set_aspect_ratio",
        description: "Changes the project aspect ratio (e.g., '16:9', '9:16', '1:1').",
        parameters: {
            type: "object",
            properties: {
                ratio: { type: "string", enum: ["16:9", "9:16", "1:1"], description: "Target aspect ratio" }
            },
            required: ["ratio"]
        }
    },
    {
        name: "color_grade_clip",
        description: "Build a true, exportable per-clip color grade. Use adjustments for nuanced grading: brightness/contrast/saturation are percentages with neutral 100; hueRotate is degrees; temperature, tint, exposure, highlights, shadows, vibrance are -100 to 100. wheels has lift/gamma/gain/offset each with x/y (-46..46) and level (-100..100). curves accepts master/red/green/blue arrays of normalized x/y points (0..1). selective accepts reds/yellows/greens/cyans/blues/magentas with hue, sat, lum offsets. For a polished grade, balance exposure and white balance first, preserve highlight detail and natural skin, then shape contrast and add restrained saturation; use wheels/curves/HSL only when they serve the requested look. Send only requested changes; unmentioned adjustments are preserved. Use preset for a simple named look. Omit clipId to grade the selected video clip; target=all only when the user explicitly asks for all clips.",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "Target video clip ID; defaults to the selected clip." },
                trackId: { type: "string", description: "Track containing clipId, if supplied." },
                target: { type: "string", enum: ["selected", "all"], description: "Apply to the selected clip by default. Use all only when explicitly requested." },
                preset: { type: "string", enum: ["cinematic", "vibrant", "bw", "warm", "cool"], description: "Optional starting look. Prefer adjustments for a custom grade." },
                adjustments: {
                    type: "object",
                    properties: {
                        brightness: { type: "number", minimum: 0, maximum: 200 },
                        contrast: { type: "number", minimum: 0, maximum: 200 },
                        saturation: { type: "number", minimum: 0, maximum: 200 },
                        hueRotate: { type: "number", minimum: -180, maximum: 180 },
                        temperature: { type: "number", minimum: -100, maximum: 100 },
                        tint: { type: "number", minimum: -100, maximum: 100 },
                        exposure: { type: "number", minimum: -100, maximum: 100 },
                        highlights: { type: "number", minimum: -100, maximum: 100 },
                        shadows: { type: "number", minimum: -100, maximum: 100 },
                        vibrance: { type: "number", minimum: -100, maximum: 100 },
                        wheels: { type: "object", properties: COLOR_WHEELS_TOOL_PROPERTIES },
                        curves: { type: "object", properties: COLOR_CURVES_TOOL_PROPERTIES },
                        selective: { type: "object", properties: COLOR_SELECTIVE_TOOL_PROPERTIES },
                    },
                },
            },
        }
    },
    {
        name: "add_text_overlay",
        description: "Adds the supplied text verbatim at an explicit start time and position. A phrase after 'at/à' is the start time; 'for/pendant' is its duration. Position can be top, center, bottom, or lower_third. Optional color is a CSS color.",
        parameters: {
            type: "object",
            properties: {
                text: { type: "string", description: "Content of the text" },
                start: { type: "number", description: "Timeline start in seconds; use 'at 10 seconds' as start=10." },
                duration: { type: "number", description: "Duration in seconds; use 'for 10 seconds' as duration=10." },
                position: { type: "string", enum: ["top", "center", "bottom", "lower_third"] },
                color: { type: "string", description: "Text color, such as #FFFFFF or #7C3AED." },
            },
            required: ["text"]
        }
    },

    // --- Track Control Tools ---
    {
        name: "set_track_volume",
        description: "Sets the volume for a specific track.",
        parameters: {
            type: "object",
            properties: {
                trackId: { type: "string", description: "ID of the track" },
                volume: { type: "number", description: "Volume level (0.0 to 1.0)" }
            },
            required: ["trackId", "volume"]
        }
    },
    {
        name: "mute_track",
        description: "Mutes or unmutes a specific track.",
        parameters: {
            type: "object",
            properties: {
                trackId: { type: "string", description: "ID of the track" },
                muted: { type: "boolean", description: "True to mute, False to unmute" }
            },
            required: ["trackId", "muted"]
        }
    },

    // --- Playback Controls ---
    {
        name: "seek_to",
        description: "Moves the playhead to a specific time.",
        parameters: {
            type: "object",
            properties: {
                time: { type: "number", description: "Time in seconds" }
            },
            required: ["time"]
        }
    },
    {
        name: "undo_action",
        description: "Undoes the last action.",
        parameters: { type: "object", properties: {} }
    },

    // --- Long-Form Intelligence Engine Tools ---
    {
        name: "analyze_structure",
        description: "Shows the edited video's narrative structure in chat: analyzes its transcript, lists chapter names/topics with timeline time ranges, and identifies intro, body, conclusion and outro. Also refreshes transcript-grounded chapter markers on the timeline when story intelligence is sufficient. Use when the user asks for the video's outline, chapters, sections or structure.",
        parameters: {
            type: "object",
            properties: {
                platform: { type: "string", enum: ["youtube", "podcast", "tiktok", "instagram", null], description: "Target platform (affects edit mode selection)" },
                targetDuration: { type: "number", description: "Desired output duration in seconds (optional)" }
            }
        }
    },
    {
        name: "long_form_edit",
        description: "Generates and executes a complete edit plan for the current video, regardless of its duration. Uses content analysis to apply requested structure, captions, graphics, and animation. Executes all steps immediately.",
        parameters: {
            type: "object",
            properties: {
                editMode: { type: "string", enum: ["FULL_BUILD", "CLEAN_EDIT", "YOUTUBE_OPTIMIZED"], description: "Edit mode to apply" },
                platform: { type: "string", description: "Target platform" },
                targetDuration: { type: "number", description: "Desired output duration in seconds" }
            }
        }
    },
    {
        name: "reorder_segment",
        description: "Moves a clip or segment to a new position in the timeline for structural rebuilding (e.g., moving the hook to position 0).",
        parameters: {
            type: "object",
            properties: {
                clipId: { type: "string", description: "ID of the clip/placement to move" },
                trackId: { type: "string", description: "ID of the track containing the clip" },
                targetPosition: { type: "number", description: "Target start time in seconds (0 = beginning of timeline)" }
            },
            required: ["clipId", "trackId", "targetPosition"]
        }
    },

    // ── Asset Engine tools (Creative Asset Intelligence System) ────────────────
    {
        name: "search_assets",
        description: "Search the asset library (SFX, LUTs, presets) using a natural language query.",
        parameters: {
            type: "object",
            properties: {
                query:      { type: "string",  description: "Natural language search query" },
                assetTypes: { type: "array",   items: { type: "string" }, description: "Filter by asset types: SOUND_EFFECT, LUT, TEMPLATE" },
                limit:      { type: "number",  description: "Max results (default 10)" }
            },
            required: ["query"]
        }
    },
    {
        name: "search_sfx",
        description: "Search for sound effects (whoosh, impact, comedy, notification, etc.) by natural language.",
        parameters: {
            type: "object",
            properties: {
                query: { type: "string", description: "Describe the sound you need" },
                limit: { type: "number", description: "Max results (default 10)" }
            },
            required: ["query"]
        }
    },
    {
        name: "search_luts",
        description: "Search for color grade LUTs by style (cinematic, warm, cold, vintage, etc.).",
        parameters: {
            type: "object",
            properties: {
                query:         { type: "string",  description: "Style description" },
                cinematicOnly: { type: "boolean", description: "Only cinematic LUTs" },
                limit:         { type: "number",  description: "Max results (default 10)" }
            },
            required: ["query"]
        }
    },
    {
        name: "search_presets",
        description: "List or filter presets by type (COLOR_GRADE, CAPTION_STYLE, SOUND_SETTINGS, EXPORT_SETTINGS, FULL_EDIT).",
        parameters: {
            type: "object",
            properties: {
                presetType: { type: "string", description: "Preset type filter" },
                limit:      { type: "number", description: "Max results (default 10)" }
            }
        }
    },
    {
        name: 'search_motion_catalog',
        description: 'Search the editable motion design catalog available to ROKA: vector illustrations and treatments, graphic templates, motion components and animation presets. Use this to choose a fitting authored element before creating or placing it; this is a catalog lookup, not a recipe to apply.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Concept or visual to find, such as car, growth, quote, lower third, glow, or slide-up.' },
                category: { type: 'string', enum: ['all', 'illustration', 'template', 'component', 'animation'], description: 'Optional catalog section.' },
                limit: { type: 'number', description: 'Maximum results, default 12.' },
            },
        },
    },
    {
        name: "apply_lut",
        description: "Apply a color grade LUT to the project. Shows a CSS filter preview instantly; LUT is baked into export via FFmpeg.",
        parameters: {
            type: "object",
            properties: {
                lutId: { type: "string", description: "UUID of the LUT to apply" }
            },
            required: ["lutId"]
        }
    },
    {
        name: "add_template",
        description: "Add an animated graphic, vector icon/illustration, data visualization, social card, or title template at the playhead. Choose a kind from the full template catalogue. For kind 'icon', params.icon names a vector illustration and params.treatment can be solo, badge, frame, or burst.",
        parameters: { type: "object", properties: {
            kind: { type: "string", enum: TEMPLATE_KINDS },
            start: { type: "number", description: "Timeline start time in seconds. Use this when the user gives a timestamp such as 'at 5 seconds'." },
            duration: { type: "number", description: "How long the graphic remains on screen, in seconds." },
            x: { type: "number", minimum: 0, maximum: 100, description: "Horizontal placement as a percentage of frame width (0 left, 100 right)." },
            y: { type: "number", minimum: 0, maximum: 100, description: "Vertical placement as a percentage of frame height (0 top, 100 bottom)." },
            params: { type: "object", description: "Template-specific fields. For icon use icon (such as rocket, bulb, camera, growth, or heart), treatment (solo, badge, frame, burst), and accent. Examples: counter: label/value/total; price-pop: text/sub; quote-card: quote/attribution; icon-label: icon/text." }
        }, required: ["kind"] }
    },
    {
        name: "emphasize_keywords",
        description: "Highlight the key word of each caption (numbers, outcomes, emphatic words) in the caption style's emphasis look.",
        parameters: { type: "object", properties: { overwrite: { type: "boolean", description: "Also replace key words the user picked by hand" } } }
    },
    {
        name: "clear_keywords",
        description: "Remove key word emphasis from every caption.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "clear_lut",
        description: "Remove the current color grade LUT from the project.",
        parameters: { type: "object", properties: {} }
    },
    {
        name: "add_sfx",
        description: "Add a sound effect to the audio track at a specific timeline position.",
        parameters: {
            type: "object",
            properties: {
                sfxId:    { type: "string", description: "UUID of the SFX asset" },
                assetUrl: { type: "string", description: "Direct URL to the audio file (alternative to sfxId)" },
                atTime:   { type: "number", description: "Timeline position in seconds" },
                volume:   { type: "number", description: "Volume 0-1 (default 0.8)" },
                fadeIn:   { type: "number", description: "Fade-in duration in seconds" },
                fadeOut:  { type: "number", description: "Fade-out duration in seconds" },
                label:    { type: "string", description: "Display label" }
            }
        }
    },
    {
        name: "apply_preset",
        description: "Apply a named preset to the project. FULL_EDIT presets require approved=true (user must confirm).",
        parameters: {
            type: "object",
            properties: {
                presetId:  { type: "string",  description: "UUID of the preset" },
                projectId: { type: "string",  description: "Project ID (defaults to current project)" },
                approved:  { type: "boolean", description: "User has approved (required for FULL_EDIT presets)" }
            },
            required: ["presetId"]
        }
    },
    {
        name: "export_audio",
        description: "Export the project audio track as a standalone audio file (mp3, wav, aac, m4a). Triggers a browser download.",
        parameters: {
            type: "object",
            properties: {
                format:    { type: "string",  enum: ["mp3", "wav", "aac", "m4a"], description: "Output format" },
                bitrate:   { type: "string",  description: "Bitrate e.g. '192k' (ignored for wav)" },
                normalize: { type: "boolean", description: "Apply EBU R128 loudness normalisation" },
                trimStart: { type: "number",  description: "Start time in seconds" },
                trimEnd:   { type: "number",  description: "End time in seconds" }
            }
        }
    },
    {
        name: "recommend_sfx",
        description: "Fetch AI-recommended sound effects for the current project. Results appear in the Asset Panel.",
        parameters: {
            type: "object",
            properties: {
                limit: { type: "number", description: "Max recommendations (default 5)" }
            }
        }
    },
    {
        name: "recommend_luts",
        description: "Fetch AI-recommended LUT color grades for the current project.",
        parameters: {
            type: "object",
            properties: {
                limit: { type: "number", description: "Max recommendations (default 3)" }
            }
        }
    },
    {
        name: "recommend_presets",
        description: "Fetch AI-recommended editing presets for the current project and content type.",
        parameters: {
            type: "object",
            properties: {
                presetType: { type: "string", description: "Filter by preset type" },
                limit:      { type: "number", description: "Max recommendations (default 5)" }
            }
        }
    },
    {
        name: 'apply_zoom',
        description: 'Apply a manual zoom or punch-in to matching footage.',
        parameters: { type: 'object', properties: { clipId: { type: 'string' }, scale: { type: 'number' }, start: { type: 'number' }, duration: { type: 'number' } } },
    },
    {
        name: 'apply_smart_zoom',
        description: 'Find and apply speaker-aware smart zooms to the active footage.',
        parameters: { type: 'object', properties: { clipIds: { type: 'array', items: { type: 'string' } }, intensity: { type: 'number' } } },
    },
    { name: 'smart_cleanup', description: 'Analyze and clean the current edit using safe, verified timeline operations.', parameters: { type: 'object', properties: { removeSilence: { type: 'boolean' }, removeFillerWords: { type: 'boolean' } } } },
    { name: 'find_hook', description: 'Find the strongest opening hook in the current footage and place the playhead there.', parameters: { type: 'object', properties: {} } },
    { name: 'place_contextual_broll', description: 'Find relevant stock footage and place it over the matching spoken moments.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } } },
    { name: 'place_contextual_illustrations', description: 'Place motion graphics that illustrate the current narration.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } } },
    { name: 'fetch_stock_broll', description: 'Search stock footage for a described visual.', parameters: { type: 'object', properties: { query: { type: 'string' }, type: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] } },
    { name: 'remove_repetition', description: 'Detect and remove repeated takes or redundant phrases from the edit.', parameters: { type: 'object', properties: { threshold: { type: 'number' } } } },
    { name: 'reorder_clips', description: 'Reorder selected timeline clips according to the requested sequence.', parameters: { type: 'object', properties: { clipIds: { type: 'array', items: { type: 'string' } }, order: { type: 'array', items: { type: 'string' } } } } },
    { name: 'cut_segment', description: 'Cut a selected source or timeline range.', parameters: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, clipId: { type: 'string' } }, required: ['start', 'end'] } },
    { name: 'identify_quotable_moments', description: 'Analyze the transcript for strong quotable moments and return timestamped candidates.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } } },
    { name: 'create_video_from_script', description: 'Build a video from a supplied script using matched visual assets and motion design.', parameters: { type: 'object', properties: { script: { type: 'string' }, style: { type: 'string' }, includeImages: { type: 'boolean' } }, required: ['script'] } },
    { name: 'create_video_from_assets', description: 'Build an editable montage from user-uploaded Media Bin assets. Use assetManifest to classify each selected asset exactly once: baseAssetIds are primary speaking/story footage on Video Track 1; overlayAssetIds are graphic elements or intentional cutaways placed above it. When a reference is attached, use referenceStyle.referenceEditMap and referenceAudioSummary to map its main shot, overlay, caption, and overlay-text roles onto matching source moments. Match the reference composition rhythm and layer hierarchy while keeping its media off the timeline. Use source transcripts for source captions and speech; never copy unrelated reference captions as source dialogue. For each main video, choose evidence-backed sourceSegments in story order. Keep dialogue clips untransitioned unless the user explicitly asks for transitions. Validate all IDs and source ranges.', parameters: { type: 'object', properties: { assetIds: { type: 'array', items: { type: 'string' }, description: 'All selected editable source asset IDs. When assigning roles, list every selected ID exactly once across baseAssetIds and overlayAssetIds.' }, baseAssetIds: { type: 'array', items: { type: 'string' }, description: 'Selected primary story footage and supporting main-track shots, in timeline order.' }, overlayAssetIds: { type: 'array', items: { type: 'string' }, description: 'Selected graphics, logos, stickers, or deliberate cutaway footage to place on an overlay track.' }, overlayPlacements: { type: 'array', items: { type: 'object', properties: { assetId: { type: 'string' }, kind: { type: 'string', enum: ['graphic', 'cutaway'] }, start: { type: 'number' }, duration: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' }, scale: { type: 'number' }, layout: { type: 'string', enum: ['fullscreen', 'split', 'pip'] } }, required: ['assetId', 'kind'] }, description: 'Placement details for each overlay. Use graphic for persistent/small design elements; use cutaway for footage/photo inserts and set start/duration/layout.' }, reorder: { type: 'boolean' }, rebuildTimeline: { type: 'boolean' }, preserveSourceOrder: { type: 'boolean', description: 'For a long interview/podcast recorded as multiple files, place the complete files sequentially in recording order without interleaving or shortening them into montage windows.' }, includeImages: { type: 'boolean' }, style: { type: 'string' }, selectionBrief: { type: 'string' }, targetDuration: { type: 'number' }, sourceDuration: { type: 'number' }, shotDuration: { type: 'number' }, imageDuration: { type: 'number' }, speedFactor: { type: 'number' }, sourceSegments: { type: 'array', items: { type: 'object', properties: { assetId: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, reason: { type: 'string' } }, required: ['assetId', 'start', 'end'] } } } } },
    { name: 'layout_split_screen', description: 'Arrange the selected speaker and visual asset in a split-screen composition.', parameters: { type: 'object', properties: { clipId: { type: 'string' }, assetId: { type: 'string' }, ratio: { type: 'number' } } } },
    { name: 'layout_picture_in_picture', description: 'Place the selected visual asset in a picture-in-picture frame.', parameters: { type: 'object', properties: { clipId: { type: 'string' }, assetId: { type: 'string' }, position: { type: 'string' }, scale: { type: 'number' } } } },
    { name: 'layout_fullscreen', description: 'Show the selected visual asset full-frame for the requested range.', parameters: { type: 'object', properties: { clipId: { type: 'string' }, assetId: { type: 'string' }, start: { type: 'number' }, duration: { type: 'number' } } } },
    {
        name: 'open_design_studio',
        description: 'Open the Figma-class Design Studio for thumbnail creation, graphic design, multi-surface layouts, and asset generation.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'design_scene',
        description: 'Design and place a complete editable motion-graphics sequence from the user brief. When explicitly requested, create original 2D vector artwork or an original 3D scene from scratch, including animated objects and a cinematic camera move; use the validated scene generator, not stock footage or a fixed template. Use attached reference media as style guidance only, preserve source footage, adapt composition to the footage, and place the result as editable timeline clips.',
        parameters: { type: 'object', properties: { brief: { type: 'string', description: 'What the sequence should communicate and its intended tone.' }, as_compound: { type: 'boolean', description: 'Bundle the designed sequence into one draggable compound clip. Defaults to false; bundled text does not export yet.' } }, required: ['brief'] },
    },
    {
        name: 'add_motion_component',
        description: 'Add an editable After Effects class motion graphics component to the timeline, such as a title sequence, kinetic title, lower third, stat callout, quote card, or CTA. Include the actual copy and timing in params. Supports bundling as a unified compound clip.',
        parameters: {
            type: 'object',
            properties: {
                component: { type: 'string', enum: COMPONENT_IDS },
                preset: { type: 'string', description: 'A visual preset supported by the chosen component; omit to use its default.' },
                params: { type: 'object', description: 'Component content and layout values such as title, subtitle, label, stat, start, duration, x, and y.' },
                as_compound: { type: 'boolean', description: 'When true, packages the multi-layer motion graphic as a unified compound clip on the overlay track.' },
            },
            required: ['component'],
        },
    },
    {
        name: 'compose_motion',
        description: 'Write custom keyframe animation for existing titles, captions, stickers, shapes, images, or graphics from the user description. Honors selected targets and uses the motion composer with a validated library fallback.',
        parameters: { type: 'object', properties: { brief: { type: 'string', description: 'Describe the motion, target, and desired feel.' } }, required: ['brief'] },
    },
    {
        name: 'apply_motion_effect_stack',
        description: `Apply an ordered stack of supported footage effects to selected video or video under the playhead. Choose effects that serve the user's intent; don't add effects by default. Existing effects are preserved unless replaceExisting is true. Supported types and registry parameters: ${ROKA_FOOTAGE_EFFECT_GUIDE}.`,
        parameters: {
            type: 'object',
            properties: {
                clipId: { type: 'string', description: 'Optional exact timeline video clip ID. Otherwise targets selected video clips, then the video under the playhead.' },
                effects: { type: 'array', minItems: 1, items: { type: 'object', properties: {
                    type: { type: 'string', enum: [...ROKA_FOOTAGE_EFFECT_TYPES] },
                    params: { type: 'object', description: 'Effect parameters as plain values. Use the registry defaults when omitted.' },
                    startTime: { type: 'number', description: 'Optional project time in seconds when this effect starts.' },
                    endTime: { type: 'number', description: 'Optional project time in seconds when this effect ends.' },
                }, required: ['type'] } },
                replaceExisting: { type: 'boolean', description: 'Replace the current effect stack on target clips. Defaults to false.' },
            },
            required: ['effects'],
        },
    },
    {
        name: 'apply_motion_expression',
        description: 'Applies an After Effects motion expression (wiggle, loopOut pingpong, audioAmp bass, spring) to a transform channel of the target layer.',
        parameters: {
            type: 'object',
            properties: {
                clipId: { type: 'string', description: 'Target clip/layer ID. Defaults to selected clip or playhead layer.' },
                property: { type: 'string', enum: ['scale', 'rotation', 'x', 'y', 'opacity', 'blur'], description: 'Property channel to drive with the expression.' },
                expression: { type: 'string', description: 'Expression string (e.g. "wiggle(2, 8)", "1 + audioAmp(\'bass\') * 0.2", "loopOut(\'pingpong\')", "spring(time, 180, 14, 1)").' },
            },
            required: ['expression'],
        },
    },
    {
        name: 'set_track_matte',
        description: 'Configures an alpha or luminance track matte mask to cut out or reveal the target layer.',
        parameters: {
            type: 'object',
            properties: {
                clipId: { type: 'string', description: 'Target clip/layer ID to be masked.' },
                sourceLayerId: { type: 'string', description: 'Source matte layer ID acting as the stencil/cutout mask.' },
                mode: { type: 'string', enum: ['alpha', 'alpha-inverted', 'luma', 'luma-inverted'], description: 'Track matte evaluation mode.' },
            },
            required: ['mode'],
        },
    },
    {
        name: 'set_layer_parent',
        description: 'Links a child layer to a host parent layer so it tracks its transform with relative coordinates and cycle prevention.',
        parameters: {
            type: 'object',
            properties: {
                clipId: { type: 'string', description: 'Child clip/layer ID.' },
                parentId: { type: 'string', description: 'Parent layer ID to follow, or null to unlink.' },
            },
            required: [],
        },
    },
    {
        name: 'set_vector_trim',
        description: 'Configures or animates vector shape trim paths (trimStart, trimEnd, trimOffset) for kinetic draw-on strokes, outlines, or borders.',
        parameters: {
            type: 'object',
            properties: {
                clipId: { type: 'string', description: 'Target vector shape/graphic clip ID.' },
                trimStart: { type: 'number', description: 'Normalized start offset 0..1.' },
                trimEnd: { type: 'number', description: 'Normalized end offset 0..1.' },
                trimOffset: { type: 'number', description: 'Rotational offset in degrees 0..360.' },
                drawOn: { type: 'boolean', description: 'Whether to create keyframed draw-on stroke animation.' },
                drawOnDuration: { type: 'number', description: 'Duration of draw-on animation in seconds.' },
            },
            required: [],
        },
    },
    {
        name: 'apply_aesthetic_preset',
        description: 'Applies a complete creator aesthetic preset (Vox documentary, Ali Abdaal minimal, MrBeast hyper-retention, Iman Gadzhi dark luxury, Apple minimal showcase, Hormozi bold) across footage and motion graphics.',
        parameters: {
            type: 'object',
            properties: {
                preset: { type: 'string', enum: ['vox', 'ali_abdaal', 'mrbeast', 'iman_gadzhi', 'apple_minimal', 'hormozi'], description: 'Aesthetic look to apply.' },
                clipId: { type: 'string', description: 'Optional target footage clip ID, or all video clips if omitted.' },
            },
            required: ['preset'],
        },
    },
    {
        name: 'sync_audio_tracks',
        description: 'Synchronizes separate audio and video tracks or multiple camera recordings using automated acoustic waveform cross-correlation.',
        parameters: {
            type: 'object',
            properties: {
                refClipId: { type: 'string', description: 'Reference clip ID (e.g. camera audio scratch track)' },
                targetClipId: { type: 'string', description: 'Target clip ID to align (e.g. high quality lavalier mic or secondary angle)' },
                maxOffsetSec: { type: 'number', description: 'Maximum search offset window in seconds (default 30)' },
            },
            required: [],
        },
    },
    {
        name: 'auto_cut_multicam',
        description: 'Synchronizes camera angles and automatically cuts between host, guest, and wide shots based on speaker diarization.',
        parameters: {
            type: 'object',
            properties: {
                camAId: { type: 'string', description: 'Camera A (Host angle) clip ID' },
                camBId: { type: 'string', description: 'Camera B (Guest angle) clip ID' },
                wideId: { type: 'string', description: 'Optional wide 2-shot angle clip ID' },
            },
            required: [],
        },
    }
];

export const TOOL_CAPABILITIES = describeToolCapabilities(TOOL_DEFINITIONS);
const TOOL_DEFINITION_BY_NAME = new Map(TOOL_DEFINITIONS.map(definition => [definition.name, definition]));

// ── Shared segment→clip helpers (identifyQuotableMoments, findHook, analyzeStructure) ──
//
// "find the best part"/"find the hook" used to only move the playhead and
// report a timestamp in chat, while "best moments"/"highlight reel"
// (identifyQuotableMoments) created a real clip on a new Highlights track —
// same underlying request, two different outcomes depending on phrasing.
// Both paths now go through the same two pure helpers below so they produce
// the identical real timeline edit. A third helper does the equivalent for
// analyzeStructure's chapter markers. Kept pure (no store access) so they're
// unit-testable without a live Zustand store.

/**
 * Finds the clip that covers `srcTime` in SOURCE time (clip.offset/clip.start
 * plus clip.duration), not timeline position — the same convention
 * ZoomAnalyzer and identifyQuotableMoments already rely on for
 * post-silence-removal timelines, where timeline position has drifted from
 * source position after edits.
 * @param {Array<Object>} allClips
 * @param {number} srcTime
 * @returns {Object|undefined} the covering clip, or undefined if none covers it
 */
export function findCoveringClipBySourceTime(allClips, srcTime) {
    return allClips.find(c => {
        const srcStart = c.offset ?? c.start ?? 0;
        const srcEnd = srcStart + (c.duration || 0);
        return srcTime >= srcStart && srcTime <= srcEnd;
    });
}

/**
 * Builds the clip payload for extracting a segment [segStart, segEnd) of
 * `baseClip`'s source onto a new standalone clip — a copy of baseClip's
 * media fields, retimed to start at 0 on its own track and offset into the
 * source at segStart. Caller is responsible for state.addTrack/state.addClip;
 * kept pure so it's unit-testable without a live store.
 * @param {Object} baseClip
 * @param {number} segStart
 * @param {number} segEnd
 * @param {string} name
 * @returns {Object} a clip payload ready for state.addClip(trackId, payload)
 */
export function buildHighlightClipPayload(baseClip, segStart, segEnd, name) {
    const duration = Math.max(0.1, (segEnd ?? 0) - (segStart ?? 0));
    return {
        ...baseClip,
        id: `clip_quote_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        start: 0,
        duration,
        offset: segStart ?? 0,
        name,
    };
}

/**
 * Builds real chapter-marker clip payloads from the content-analysis
 * `structure.sections` array (`server/controllers/aiAgentController.js`
 * merges GPT's semantic sections with `viralEngine/structure.js`'s heuristic
 * `detectedSections` under this one key — both share the same
 * {start,end,topic,type} shape). Marker clips carry `type:'marker'` +
 * `isChapter:true` and no media fields —
 * `server/audio-engine/timeline/TimelineEventDetector.js` already reads
 * exactly this shape (`clip.isChapter || clip.type === 'marker'`) to emit
 * CHAPTER_START events for the R68 animation/SFX intelligence layer; nothing
 * anywhere ever wrote that shape before this, so that branch was permanently
 * dead. Caller is responsible for state.addTrack/state.addClip.
 * @param {Array<{start:number,end:number,topic?:string,type?:string}>} sections
 * @returns {Array<Object>} one clip payload per section
 */
function chapterRoleForSection(section, index, sectionCount, startsAtBeginning, endsAtTimelineEnd) {
    const type = String(section?.type || section?.role || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const topic = String(section?.topic || section?.title || section?.label || '').trim().toLowerCase();
    const descriptor = `${type} ${topic} ${String(section?.summary || section?.description || '').toLowerCase()}`;
    if (/^(?:hook|intro|introduction|opening|cold_open|setup|context)$/.test(type)
        || /\b(?:intro(?:duction)?|opening question|cold open|welcome|background context)\b/.test(descriptor)
        || (index === 0 && sectionCount > 1 && startsAtBeginning && /^(?:section|main|body|value)?$/.test(type))) return 'intro';
    if (/^(?:outro|closing|ending|wrap_up|sign_off)$/.test(type)
        || /\b(?:outro|closing remarks|wrap[ -]?up|sign[ -]?off|thanks for watching)\b/.test(descriptor)) return 'outro';
    if (/^(?:conclusion|summary|takeaway|cta|call_to_action)$/.test(type)
        || /\b(?:conclusion|key takeaways|final thoughts|to summarize|call to action)\b/.test(descriptor)) return 'conclusion';
    // Generic final sections are conclusions only when their text signals a
    // recap. Otherwise they stay chapters so we do not invent an outro.
    if (index === sectionCount - 1 && endsAtTimelineEnd
        && /\b(?:summary|takeaway|conclusion|final thoughts)\b/.test(descriptor)) return 'conclusion';
    return 'chapter';
}

export function buildChapterMarkerPayloads(sections, timelineDuration = null) {
    if (!Array.isArray(sections)) return [];
    const requestedDuration = Number(timelineDuration);
    const inferredDuration = sections.reduce((max, section) => Math.max(max, Number(section?.end) || 0), 0);
    const durationLimit = Number.isFinite(requestedDuration) && requestedDuration > 0
        ? requestedDuration
        : inferredDuration;
    const orderedSections = sections.map((section, sourceIndex) => {
        const rawStart = Number(section?.start);
        const rawEnd = Number(section?.end);
        if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd - rawStart < 3) return null;
        const start = Math.max(0, Math.min(durationLimit || rawEnd, rawStart));
        const end = Math.max(start, Math.min(durationLimit || rawEnd, rawEnd));
        if (end - start < 3) return null;
        return { section, sourceIndex, start, end };
    }).filter(Boolean).sort((a, b) => a.start - b.start || a.sourceIndex - b.sourceIndex);

    let chapterNumber = 0;
    return orderedSections.map(({ section, start: rawStart, end: rawEnd }, i) => {
        // Story analysis can leave uncovered gaps between sections or stop
        // before the end of the edited sequence. The chapter bands are a
        // continuous structure, so each section owns the interval up to the
        // next chapter and the final one runs to the timeline end.
        const start = i === 0 ? 0 : rawStart;
        const nextStart = orderedSections[i + 1]?.start;
        const end = Number.isFinite(nextStart)
            ? Math.max(start, nextStart)
            : Math.max(rawEnd, durationLimit || rawEnd);
        const duration = Math.max(0.1, end - start);
        if (duration < 0.1) return null;
        const sectionType = String(section?.type || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const topic = String(section?.topic || section?.title || section?.label || '').trim().slice(0, 100);
        const role = chapterRoleForSection(
            section,
            i,
            orderedSections.length,
            start <= 2,
            end >= (durationLimit || end) - 2,
        );
        if (role === 'chapter') chapterNumber += 1;
        const label = role === 'intro' ? (topic && !/^intro(?:duction)?$/i.test(topic) ? `Intro — ${topic}` : 'Intro')
            : role === 'outro' ? (topic && !/^(outro|closing|ending)$/i.test(topic) ? `Outro — ${topic}` : 'Outro')
                : role === 'conclusion' ? (topic && !/^(conclusion|summary|takeaway)$/i.test(topic) ? `Conclusion — ${topic}` : 'Conclusion')
                    : `Chapter ${chapterNumber}${topic ? ` — ${topic}` : ''}`;
        const markerColor = ({ intro: '#A855F7', chapter: '#3B82F6', outro: '#F59E0B', conclusion: '#10B981' })[role];
        return {
            id: `clip_chapter_${Date.now()}_${i}`,
            type: 'marker',
            isChapter: true,
            chapterRole: role,
            sectionType: sectionType || role,
            chapterNumber: role === 'chapter' ? chapterNumber : null,
            sectionIndex: i,
            sectionSummary: String(section?.summary || section?.description || '').trim().slice(0, 240) || null,
            markerColor,
            chapterSource: 'story-intelligence',
            start,
            duration,
            offset: 0,
            label,
            name: label,
        };
    }).filter(Boolean);
}

/**
 * Require a real, timestamped transcript and a minimally useful semantic
 * outline before putting chapter markers on the timeline. Local fallback
 * sections are deliberately excluded: they are clip boundaries, not story
 * intelligence.
 */
function hasSufficientChapterEvidence(transcript, sections, duration, timestampedWordCount) {
    const text = String(transcript?.text || '').trim();
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length < 20 || text.length < 100 || timestampedWordCount < 20 || !Array.isArray(sections)) return false;
    const maxDuration = Number(duration) || Infinity;
    const valid = sections.filter(section => {
        const start = Number(section?.start);
        const end = Number(section?.end);
        return Number.isFinite(start) && Number.isFinite(end) && start >= 0
            && end - start >= 3 && start < maxDuration && end <= maxDuration + 1
            && Boolean(String(section?.topic || section?.type || '').trim());
    });
    return valid.length >= 2;
}

// ── place_contextual_broll — matching helpers ───────────────────────────────
//
// Matches b-roll clips already on the timeline to moments in the spoken
// dialogue, using each clip's ALREADY-COMPUTED visual content profile
// (VisualAnalyzer, fetched via GET /api/brain/broll-profiles) against
// word-level transcript timestamps (state.captions). Deliberately no new
// LLM call — same "heuristic on existing signals" scope R68 established for
// AnimationKnowledgeGraph's semantic event detection, applied here to
// transcript-to-footage matching instead of transcript-to-animation timing.
// Kept as pure, unit-testable functions; only placeContextualBroll() itself
// touches the store/network.

const BROLL_STOPWORDS = new Set([
    'that', 'this', 'with', 'from', 'have', 'were', 'they', 'been', 'their',
    'what', 'when', 'where', 'which', 'about', 'would', 'could', 'should',
    'there', 'here', 'just', 'like', 'really', 'going', 'gonna', 'know',
    'thing', 'things', 'kind', 'sort', 'actually', 'basically', 'literally',
]);

const BROLL_MIN_SHARED_KEYWORDS   = 1;
const BROLL_WINDOW_SECONDS        = 6;    // sliding window of dialogue words to match against
const BROLL_DEFAULT_CUTAWAY_S     = 2.5;  // how long a cutaway stays on screen
const BROLL_MIN_SPACING_S         = 4;    // don't place two cutaways closer than this
const BROLL_COOLDOWN_S            = 12;   // don't reuse the SAME b-roll clip within this window
const BROLL_MAX_PLACEMENTS        = 8;

// A window within this many seconds of a real chapter-marker boundary
// (buildChapterMarkerPayloads' output, read back off the timeline — see
// extractChapterBoundaries below) is treated as a TOPIC TRANSITION, not just
// mid-sentence illustration. Transition matches get a scoring bonus (so a
// weaker keyword match at a real topic change can still beat a stronger one
// that isn't near one) and a longer cutaway, since a beat bridging one topic
// to the next reads better held a little longer than a quick illustrative cut.
// This never LOWERS the keyword bar below BROLL_MIN_SHARED_KEYWORDS — the
// same "don't act with false confidence" reasoning analyzeStructure's
// degraded-path already applies (R77) means proximity to a chapter boundary
// alone is never enough to justify a placement with zero real content match.
const BROLL_CHAPTER_PROXIMITY_S   = 5;
const BROLL_CHAPTER_SCORE_BONUS   = 2;
const BROLL_TRANSITION_CUTAWAY_S  = 3.5;

/**
 * Lowercases and splits free text into a keyword set — words longer than 4
 * chars, stopwords dropped. Same convention `viralEngine/structure.js`'s
 * `_inferTopic` already uses for topic inference, reused here for the
 * transcript-window <-> b-roll-profile overlap comparison.
 * @param {string} text
 * @returns {Set<string>}
 */
export function tokenizeForBrollMatch(text) {
    // R89: accents folded first, so French words ("journée", "été") are no
    // longer cut in two by the a-z split. Applied to both sides of the match.
    const folded = (text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const words = folded.split(/[^a-z0-9']+/).filter(w => w.length > 4 && !BROLL_STOPWORDS.has(w));
    return new Set(words);
}

// ─── R90 (to-do A6): beat-synced cutaways ───────────────────────────────────
// A cutaway used to start at the first word of its 6-second window, often a
// few seconds before the word it illustrates. With `wordSync`, it starts on
// the spoken word itself (a hair before, so the picture is there when the word
// lands). With `events` (reveal / punchline / emphasis moments from
// TimelineEventDetector, via the animate route), a match whose word sits on
// such a moment wins ties — never below the keyword bar, like the chapter bonus.
const BROLL_WORD_LEAD_S        = 0.08;
const BROLL_EVENT_SCORE_BONUS  = 1.5;
const BROLL_EVENT_BEFORE_S     = 0.4;   // event may land a little before the word
const BROLL_EVENT_AFTER_S      = 1.5;   // ...or shortly after it (peak after onset)

/** Events of interest for cutaways and pops. */
export const SYNC_EVENT_TYPES = ['REVEAL', 'PUNCHLINE_DETECTED', 'EMPHASIS_MOMENT'];

function eventNear(events, t) {
    if (!Array.isArray(events)) return null;
    for (const e of events) {
        const et = Number(e?.timelineTime);
        if (!Number.isFinite(et) || !SYNC_EVENT_TYPES.includes(e.eventType)) continue;
        if (et >= t - BROLL_EVENT_BEFORE_S && et <= t + BROLL_EVENT_AFTER_S) return e;
    }
    return null;
}

/**
 * Spoken numbers worth popping on screen: prices, percentages, counts with a
 * unit, and any number said on an emphasis/punchline/reveal moment.
 * Joins "15 to 20 euros" / "15 à 20 €" into one "15-20€".
 *
 * @param {Array<{word?:string,text?:string,start:number,end:number}>} words timeline time
 * @param {{events?:Array, minSpacing?:number, max?:number}} opts
 * @returns {Array<{start:number,end:number,text:string,event:string|null}>}
 */
export function findSpokenNumbers(words, opts = {}) {
    const ws = (Array.isArray(words) ? words : [])
        .map(w => ({ t: String(w?.word ?? w?.text ?? '').trim(), start: Number(w?.start), end: Number(w?.end) }))
        .filter(w => w.t && Number.isFinite(w.start));
    const CUR = { '€': '€', 'euro': '€', 'euros': '€', '$': '$', 'dollar': '$', 'dollars': '$', '£': '£', 'pound': '£', 'pounds': '£', '%': '%', 'percent': '%', 'pourcent': '%', 'pour-cent': '%' };
    const MAG = { 'k': 'K', 'mille': 'K', 'thousand': 'K', 'million': 'M', 'millions': 'M', 'm': 'M', 'billion': 'B', 'milliards': 'B', 'milliard': 'B' };
    const RANGE = new Set(['to', 'a', 'à', '-', 'et', 'and', 'or', 'ou']);
    const clean = (t) => t.toLowerCase().replace(/[.,!?;:"«»()]+$/g, '').replace(/^[("«]+/, '');
    const numOf = (t) => {
        const m = clean(t).match(/^([$€£]?)(\d[\d\s.,]*)(k|m|%|€|\$|£)?$/i);
        return m ? { pre: m[1] || '', n: m[2].replace(/[.,]$/, ''), post: (m[3] || '').toLowerCase() } : null;
    };
    const out = [];
    for (let i = 0; i < ws.length; i++) {
        const a = numOf(ws[i].t);
        if (!a) continue;
        let text = `${a.pre}${a.n}`;
        let unit = a.post === 'k' ? 'K' : a.post === 'm' ? 'M' : (a.post || a.pre || '');
        let end = ws[i].end;
        let j = i + 1;
        // Range: "15 to 20", "15-20"
        if (j + 1 < ws.length && RANGE.has(clean(ws[j].t)) && numOf(ws[j + 1].t) && ws[j + 1].start - ws[i].end < 1) {
            const b = numOf(ws[j + 1].t);
            text = `${text}-${b.n}`;
            unit = unit || (b.post === 'k' ? 'K' : b.post === 'm' ? 'M' : (b.post || b.pre || ''));
            end = ws[j + 1].end;
            j += 2;
        }
        // Following unit words: "euros", "percent", "thousand"
        for (let k = 0; k < 2 && j < ws.length && ws[j].start - end < 0.8; k++) {
            const w = clean(ws[j].t);
            if (MAG[w] && !/[KMB]$/.test(text)) { text += MAG[w]; end = ws[j].end; j++; continue; }
            if (CUR[w]) { unit = CUR[w]; end = ws[j].end; j++; continue; }
            break;
        }
        if (unit && !text.startsWith(unit) && !text.endsWith(unit)) text = ['$', '£'].includes(unit) ? `${unit}${text}` : `${text}${unit}`;
        const value = Number(String(a.n).replace(/[\s,]/g, ''));
        const ev = eventNear(opts.events, ws[i].start);
        const meaningful = !!unit || /[KMB]$/.test(text) || text.includes('-') || (Number.isFinite(value) && value >= 10 && !!ev);
        if (meaningful) out.push({ start: ws[i].start, end, text: text.replace(/\s+/g, ''), event: ev?.eventType || null });
        i = j - 1;
    }
    // Spacing: keep the strongest of any cluster (event first, then order).
    const minSpacing = Number(opts.minSpacing) > 0 ? Number(opts.minSpacing) : 4;
    const max = Number(opts.max) > 0 ? Number(opts.max) : 6;
    const picked = [];
    for (const n of [...out].sort((x, y) => (y.event ? 1 : 0) - (x.event ? 1 : 0) || x.start - y.start)) {
        if (picked.every(p => Math.abs(p.start - n.start) >= minSpacing)) picked.push(n);
        if (picked.length >= max) break;
    }
    return picked.sort((x, y) => x.start - y.start);
}

/**
 * Builds the keyword-tagged candidate list: b-roll profiles (from
 * GET /api/brain/broll-profiles) cross-referenced against assets ACTUALLY
 * present in the media bin (`state.assets`) — nothing can be cut to if it
 * was never imported at all. Deliberately checks the BIN, not the timeline:
 * `IDELayout.jsx`'s upload flow calls `addAssets(processedAssets)`
 * unconditionally for every uploaded file, but only auto-places a clip on
 * the timeline when exactly one file was uploaded — a multi-file upload (the
 * user's own vlog example: interview + walking/equipment/project shots
 * dropped in together) leaves every asset but the first sitting in the bin,
 * analysed and ready, with no clip anywhere yet. Checking `state.tracks`
 * here (as this used to) silently excluded all of them. `addOverlayClip`
 * itself never required a pre-existing clip — it builds the overlay clip
 * straight from the asset's own url/thumbnail/duration — so this was an
 * artificial restriction, not a real one. Profiles flagged `hasMainSpeaker`
 * are excluded outright (never cut TO the interview subject as a "cutaway"
 * from himself); everything else is treated as a broll candidate rather
 * than requiring `isBroll === true` specifically, since that field isn't
 * guaranteed populated on every asset.
 * @param {Array<Object>} profiles — from GET /api/brain/broll-profiles
 * @param {Array<Object>} assets — state.assets (the full media bin, placed or not)
 * @returns {Array<{assetId:string,name:string|null,keywords:Set<string>}>}
 */
export function buildBrollCandidates(profiles, assets) {
    if (!Array.isArray(profiles) || profiles.length === 0) return [];
    if (!Array.isArray(assets) || assets.length === 0) return [];

    const editableAssetsById = new Map();
    for (const asset of assets) {
        // References are inspiration/context, never timeline footage. Filter
        // them here as well as at placement time so they cannot rank as a
        // local cutaway candidate.
        if (asset?.id && !isReferenceAsset(asset)) {
            editableAssetsById.set(asset.id, asset);
        }
    }

    return profiles
        .filter(p => p && p.assetId && editableAssetsById.has(p.assetId))
        .filter(p => p.hasMainSpeaker !== true)
        .map(p => ({
            assetId: p.assetId,
            name: p.name || null,
            keywords: tokenizeForBrollMatch(
                [p.contentDescription, p.suggestedLabel, p.sceneType, p.locationType].filter(Boolean).join(' ')
            ),
        }))
        .filter(c => c.keywords.size > 0);
}

/**
 * Reads chapter-boundary timestamps off the timeline — clips with
 * `isChapter === true || type === 'marker'`, the exact shape
 * buildChapterMarkerPayloads() writes (R77) and TimelineEventDetector.js
 * already reads for its own CHAPTER_START event. Scans every track (chapter
 * markers live on a dedicated "Chapters" video track, but nothing here
 * assumes that name or position) so this keeps working even if that track
 * gets renamed or reordered.
 * @param {Array<Object>} tracks — state.tracks
 * @returns {number[]} sorted, de-duplicated boundary times in seconds
 */
export function extractChapterBoundaries(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return [];

    const boundaries = new Set();
    for (const track of tracks) {
        if (!track) continue;
        for (const clip of (track.clips || [])) {
            if (clip && (clip.isChapter === true || clip.type === 'marker') && typeof clip.start === 'number') {
                boundaries.add(clip.start);
            }
        }
    }
    return [...boundaries].sort((a, b) => a - b);
}

const CHAPTER_TITLE_CARD_DURATION_S = 2.5;
const CHAPTER_TITLE_MATCH_EPSILON_S = 0.5; // for the idempotency check below

/**
 * Like extractChapterBoundaries, but keeps each marker's own label too —
 * the "text overlay to transition to a different topic/chapter" the user
 * asked for reads that label as a title card, so it needs more than just
 * the timestamp. Reads the exact same clip shape (isChapter/type:'marker')
 * buildChapterMarkerPayloads (R77) writes.
 * @param {Array<Object>} tracks — state.tracks
 * @returns {Array<{start:number,label:string}>} sorted, de-duplicated by start (first wins)
 */
export function extractChapterMarkers(tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return [];

    const byStart = new Map();
    for (const track of tracks) {
        if (!track) continue;
        for (const clip of (track.clips || [])) {
            if (clip && (clip.isChapter === true || clip.type === 'marker') && typeof clip.start === 'number') {
                if (!byStart.has(clip.start)) {
                    byStart.set(clip.start, { start: clip.start, label: clip.label || clip.name || 'Chapter' });
                }
            }
        }
    }
    return [...byStart.values()].sort((a, b) => a.start - b.start);
}

/**
 * Builds a text-clip payload for one chapter-boundary title card — the
 * visual counterpart to a chapter marker, since markers themselves are
 * purely structural (R77: "not a chapters UI panel") and render nothing on
 * screen. Shares the same clip fields `useTimelineStore.addTextOverlay`
 * writes (id/start/duration/name/content/position/style/type) so it renders
 * through the exact same text-clip path captions and manual text overlays
 * already use — no new rendering logic.
 * @param {{start:number,label:string}} marker — one entry from extractChapterMarkers
 * @returns {Object} clip payload ready for state.addClip(textTrackId, payload)
 */
export function buildChapterTitleCardPayload(marker) {
    return {
        id: `clip_chaptertitle_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        type: 'text',
        start: marker.start,
        duration: CHAPTER_TITLE_CARD_DURATION_S,
        name: `Chapter Title — ${marker.label}`,
        content: marker.label,
        position: 'center',
    };
}


/**
 * Slides a BROLL_WINDOW_SECONDS window over the word-level transcript,
 * tokenizes each window's text, and scores it against every candidate's
 * keyword set by shared-keyword count — the same "how many distinctive
 * words overlap" idea `viralEngine/structure.js` already uses for
 * topic-shift detection, applied here to transcript<->b-roll matching
 * instead of transcript<->transcript. Enforces a minimum spacing between
 * ANY two placements and a longer cooldown before the SAME clip can be
 * reused, so one strongly-matching b-roll clip doesn't get cut in
 * repeatedly. Windows never overlap — each is consumed once, left to right.
 *
 * `chapterBoundaries` (extractChapterBoundaries' output) makes this
 * TRANSITION-aware: a window within BROLL_CHAPTER_PROXIMITY_S of a real
 * chapter boundary gets a scoring bonus (so it can win a tie against a
 * window with a marginally stronger keyword match elsewhere) and a longer
 * cutaway — a b-roll shot bridging into the next topic reads better held a
 * beat longer than a quick mid-sentence illustration. The bonus only breaks
 * ties between otherwise-valid candidates; it never substitutes for one —
 * BROLL_MIN_SHARED_KEYWORDS is still checked against the RAW (unboosted)
 * overlap, so a chapter boundary with no matching footage nearby still gets
 * nothing placed, same as R77's "don't act with false confidence" reasoning
 * for analyzeStructure's own degraded path.
 * @param {Array<{start:number,end?:number,word?:string,text?:string}>} words — state.captions
 * @param {Array<{assetId:string,name:string|null,keywords:Set<string>}>} candidates
 * @param {number[]} [chapterBoundaries] — extractChapterBoundaries(state.tracks)
 * @returns {Array<{timelineTime:number,duration:number,assetId:string,name:string|null,matchedKeywords:string[],isChapterTransition:boolean}>}
 */
export function matchTranscriptToBroll(words, candidates, chapterBoundaries = [], opts = {}) {
    const wordSync = !!opts.wordSync;
    const events = Array.isArray(opts.events) ? opts.events : null;
    if (!Array.isArray(words) || words.length === 0) return [];
    if (!Array.isArray(candidates) || candidates.length === 0) return [];

    const boundaries = Array.isArray(chapterBoundaries) ? chapterBoundaries : [];
    const isNearChapterBoundary = (t) => boundaries.some(b => Math.abs(t - b) <= BROLL_CHAPTER_PROXIMITY_S);

    const totalDuration = words.length > 0
        ? Math.max(0, (words[words.length - 1]?.end || words[words.length - 1]?.start || 0) - (words[0]?.start || 0))
        : 0;
    const dynamicMaxPlacements = Math.max(BROLL_MAX_PLACEMENTS, Math.min(100, Math.ceil(totalDuration / 12)));
    const maxPlacements = Number.isFinite(opts.maxPlacements) && opts.maxPlacements > 0
        ? opts.maxPlacements
        : dynamicMaxPlacements;

    const placements = [];
    const lastPlacedAt = new Map(); // assetId -> last timelineTime it was placed at
    let lastPlacementEnd = -Infinity;

    let i = 0;
    while (i < words.length) {
        const windowStart = words[i]?.start ?? 0;
        let j = i;
        const windowWords = [];
        const windowEntries = [];
        while (j < words.length && (words[j]?.start ?? 0) < windowStart + BROLL_WINDOW_SECONDS) {
            windowWords.push(words[j]?.word || words[j]?.text || '');
            windowEntries.push(words[j]);
            j++;
        }
        if (windowWords.length === 0) { i = j + 1; continue; }

        if (windowStart >= lastPlacementEnd + BROLL_MIN_SPACING_S) {
            const windowKeywords = tokenizeForBrollMatch(windowWords.join(' '));

            if (windowKeywords.size > 0) {
                const nearBoundary = isNearChapterBoundary(windowStart);
                let best = null;
                let bestOverlap = [];
                let bestScore = -1;
                let bestAnchor = windowStart;
                let bestEvent = null;
                for (const candidate of candidates) {
                    const lastUse = lastPlacedAt.get(candidate.assetId);
                    if (lastUse !== undefined && windowStart - lastUse < BROLL_COOLDOWN_S) continue; // still cooling down

                    const shared = [...windowKeywords].filter(w => candidate.keywords.has(w));
                    if (shared.length < BROLL_MIN_SHARED_KEYWORDS) continue; // never placed on the boundary bonus alone

                    // R90: the spoken word that carries the match, and
                    // whether it sits on a reveal/punchline/emphasis moment.
                    let anchor = null;
                    if (wordSync || events) {
                        const sharedSet = new Set(shared);
                        anchor = windowEntries.find(w => [...tokenizeForBrollMatch(w?.word || w?.text || '')].some(k => sharedSet.has(k))) || null;
                    }
                    const anchorTime = Number.isFinite(Number(anchor?.start)) ? Number(anchor.start) : windowStart;
                    const ev = events ? eventNear(events, anchorTime) : null;

                    const score = shared.length + (nearBoundary ? BROLL_CHAPTER_SCORE_BONUS : 0) + (ev ? BROLL_EVENT_SCORE_BONUS : 0);
                    if (score > bestScore) {
                        best = candidate;
                        bestOverlap = shared;
                        bestScore = score;
                        bestAnchor = anchorTime;
                        bestEvent = ev;
                    }
                }

                if (best) {
                    const duration = nearBoundary ? BROLL_TRANSITION_CUTAWAY_S : BROLL_DEFAULT_CUTAWAY_S;
                    const at = wordSync ? Math.max(windowStart, bestAnchor - BROLL_WORD_LEAD_S) : windowStart;
                    placements.push({
                        timelineTime: at,
                        duration,
                        assetId: best.assetId,
                        name: best.name,
                        matchedKeywords: bestOverlap,
                        isChapterTransition: nearBoundary,
                        ...(wordSync ? { wordTime: bestAnchor } : {}),
                        ...(bestEvent ? { event: bestEvent.eventType } : {}),
                    });
                    lastPlacedAt.set(best.assetId, at);
                    lastPlacementEnd = at + duration;
                    if (placements.length >= maxPlacements) break;
                }
            }
        }

        i = j; // advance past this window — windows never overlap
    }

    return placements;
}

/**
 * R126 - pick a layout preset (R88 LAYOUT_PRESETS) for an automatically
 * placed b-roll cutaway, based on signals already available at placement
 * time (the clip's duration, whether the speaker footage it covers has
 * a person segmentation track). Pure function, independently testable without
 * standing up the store.
 *
 * Returns null (no layout - the existing implicit default: the overlay
 * covers the whole frame as a plain cutaway) for anything short enough
 * that briefly hiding the speaker reads fine. Only a cutaway long enough
 * to leave the host "gone" for a while gets a layout that keeps them
 * visible - that's the actual problem the brief's "visual storytelling"
 * ask is pointing at, not a 1-2s cutaway.
 *
 * 'split' is only chosen when the covering base clip actually has
 * a subject track (`layerMask.bboxTrack`). applyLayout's own fallback
 * for 'split' without that data is centre-framed and not subject-aware - fine
 * for a user who clicked a button and can see/undo the result, too big a
 * visual gamble to apply silently inside an automatic plan. Without a subject
 * track, 'pip' is the safer automatic choice: it keeps the speaker visible
 * without depending on segmentation.
 *
 * @param {number} duration - the overlay clip's placed duration, seconds
 * @param {boolean} hasSubjectTrack - true when the covering base clip has layerMask.bboxTrack data
 * @returns {string|null} one of LAYOUT_PRESETS ('split'|'pip'), or null for "no layout"
 */
export const AUTO_LAYOUT_MIN_DURATION_S = 3.5;

export function decideAutoLayout(duration, hasSubjectTrack) {
    const d = Number(duration) || 0;
    if (d < AUTO_LAYOUT_MIN_DURATION_S) return null;
    return hasSubjectTrack ? 'split' : 'pip';
}

export class VideoEditorTools {
    // Always read fresh state — never cache a snapshot
    get store() {
        return useTimelineStore.getState();
    }

    // Helper: Robustly find track and clip
    resolveTrackAndClip(trackId, clipId) {
        console.log(`🔍 Resolving Track/Clip: trackId=${trackId}, clipId=${clipId}`);
        let track = this.store.tracks.find(t => t.id === trackId);
        if (!track) {
            console.log(`   Track ${trackId} not found directly. Searching by clipId...`);
            track = this.store.tracks.find(t => t.clips.some(c => c.id === clipId));
        }
        if (!track) {
            console.log(`   Track still not found. Defaulting to first video track.`);
            track = this.store.tracks.find(t => t.type === 'video');
        }

        if (!track) {
            console.error(`❌ Track Resolution Failed: Could not find track ${trackId} or any default.`);
            throw new Error(`Track ${trackId} not found.`);
        }
        console.log(`   Found Track: ${track.id} (${track.type})`);

        let clip = track.clips.find(c => c.id === clipId);

        if (!clip && track.clips.length > 0) {
            if (track.clips.length === 1) {
                console.log(`   Clip ${clipId} not found. Using the only available clip: ${track.clips[0].id}`);
                clip = track.clips[0];
            }
        }

        if (!clip) {
            console.error(`❌ Clip Resolution Failed: Could not find clip ${clipId} in track ${track.id}. Available clips:`, track.clips.map(c => c.id));
            throw new Error(`Clip ${clipId} not found.`);
        }
        console.log(`   Found Clip: ${clip.id}`);

        return { track, clip };
    }

    async execute(action, executionContext = {}) {
        console.log(`\n🔧 [VideoEditorTools] Executing Tool: ${action.name}`, JSON.stringify(action.args));

        // Let the operation return its specific, user-facing empty-script
        // message instead of the generic schema error for an empty string.
        if (action.name === 'create_video_from_script' && !String(action.args?.script || '').trim()) {
            return { success: false, message: 'No script text was given to build a video from.' };
        }

        const invocation = validateToolInvocation(TOOL_DEFINITION_BY_NAME.get(action.name), action.args || {});
        if (!invocation.success) return { success: false, error: invocation.error };
        // Approval is supplied by the trusted UI executor as a second
        // argument. Never accept it from the model-generated action payload.
        const approval = checkToolApprovalReceipt(action.name, executionContext?.approvalReceipt);
        if (!approval.ok) return { success: false, requiresApproval: approval.required, error: approval.reason };

        // Helper to get main filename
        const getFilename = () => {
            const state = useTimelineStore.getState();
            if (state.uploadedFile && state.uploadedFile.name) return state.uploadedFile.name;
            const videoTrack = state.tracks.find(t => t.type === 'video');
            if (videoTrack && videoTrack.clips.length > 0) return videoTrack.clips[0].name;
            throw new Error("No file found to process.");
        };

        switch (action.name) {
            case 'search_uploaded_assets': return this.searchUploadedAssets(action.args);
            case 'locate_visual_targets': return await this.locateVisualTargets(action.args, action.signal || null);
            case 'apply_target_ranges': return await this.applyTargetRanges(action.args);
            // Editing
            case 'cut_clip': return this.cutClip(action.args);
            case 'remove_clip': return this.removeClip(action.args);
            case 'move_clip': return this.moveClip(action.args);
            case 'set_clip_speed': return this.setClipSpeed(action.args);

            // AI / Audio
            case 'silence_removal': return await performSilenceRemoval(getFilename(), action.args?.threshold);
            case 'remove_filler_words': return await performFillerRemoval(getFilename());
            case 'denoise_audio': return await performAudioDenoise(getFilename());
            case 'normalize_audio': return await performAudioNormalization(getFilename());
            case 'sync_clips_to_beat': return this.syncClipsToBeats();
            case 'sync_audio_tracks':
            case 'align_audio_waveform': return await this.syncAudioTracks(action.args);
            case 'auto_cut_multicam':
            case 'edit_multicam_interview': return await this.autoCutMulticam(action.args);
            case 'auto_captions': {
                // Use the same timeline-aware caption pipeline as compiled chat
                // commands. The old helper only cached source transcript words,
                // so tool-routed requests silently ignored targetLanguage and
                // never created the styled caption clips the user asked for.
                const { MediaExecutionEngine } = await import('./MediaExecutionEngine.js');
                const engine = new MediaExecutionEngine();
                const controller = new AbortController();
                const signal = executionContext?.signal || controller.signal;
                return await engine.executeApiCall({
                    action: 'autoCaptions',
                    args: {
                        endpoint: '/api/captions/generate',
                        method: 'POST',
                        payload: {
                            filename: '$uploaded_file',
                            language: action.args?.language || 'auto',
                            ...(action.args?.targetLanguage ? { targetLanguage: action.args.targetLanguage } : {}),
                        },
                    },
                }, { signal });
            }
            case 'apply_zoom':        // alias — server fallback generates this for "zoom in/out"
            case 'apply_smart_zoom': return await this.applySmartZoom(action.args);

            // Visual / Project
            case 'set_aspect_ratio': return this.setAspectRatio(action.args);
            case 'color_grade_clip': return this.colorGradeClip(action.args);
            case 'add_text_overlay': return this.addTextOverlay(action.args);

            // Tracks
            case 'set_track_volume': return this.setTrackVolume(action.args);
            case 'mute_track': return this.muteTrack(action.args);

            // Playback
            case 'seek_to': return this.seekTo(action.args);
            case 'undo_action': return this.undo();

            // Long-Form Intelligence Engine
            case 'analyze_structure': return await this.analyzeStructure(action.args, action.signal);
            case 'long_form_edit': return await this.longFormEdit(action.args, action.signal);
            case 'resume_failed_job': return await this.resumeFailedJob();
            case 'smart_cleanup': return await this.smartCleanup(action.args, action.signal);
            case 'find_hook': return await this.findHook();
            case 'place_contextual_broll': return await this.placeContextualBroll(action.args, action.signal);
            case 'place_contextual_illustrations': return this.placeContextualIllustrations(action.args);
            case 'fetch_stock_broll': return await this.fetchStockBroll(action.args, action.signal);
            case 'remove_repetition': return await this.removeRepetition(action.args);
            case 'reorder_clips': return await this.reorderClips(action.args, action.signal);
            case 'reorder_segment': return this.reorderSegment(action.args);
            case 'cut_segment': return this.cutSegment(action.args);
            case 'identify_quotable_moments': return await this.identifyQuotableMoments(action.args);
            case 'add_transitions_to_sections': return await this.addTransitionsToSections(action.args);
            case 'create_video_from_script': return await this.createVideoFromScript(action.args, action.signal);
            case 'create_video_from_assets': return this.createVideoFromAssets(action.args);

            // Asset Engine — Creative Asset Intelligence System
            case 'search_assets':     return await this.searchAssets(action.args);
            case 'search_sfx':        return await this.searchSFX(action.args);
            case 'search_luts':       return await this.searchLUTs(action.args);
            case 'search_presets':    return await this.searchPresets(action.args);
            case 'search_motion_catalog': return this.searchMotionCatalog(action.args);
            case 'apply_lut':         return await this.applyLUT(action.args);
            case 'clear_lut':         return this.clearLUT(action.args);
            case 'emphasize_keywords': return await this.emphasizeKeywords(action.args);
            case 'add_template':              return this.addTemplate(action.args);
            case 'layout_split_screen':       return this.applyLayoutPreset('split', action.args);
            case 'layout_picture_in_picture': return this.applyLayoutPreset('pip', action.args);
            case 'layout_fullscreen':         return this.applyLayoutPreset('fullscreen', action.args);
            case 'open_design_studio': {
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: '/design' } }));
                }
                return { success: true, message: 'Opening Design Studio.' };
            }
            case 'design_scene': return await this.executeMotionEngineAction('design_scene', action.args, action.signal || null);
            case 'compose_motion': return await this.executeMotionEngineAction('compose_motion', action.args, action.signal || null);
            case 'add_motion_component': return this.addMotionComponent(action.args);
            case 'apply_motion_effect_stack': return this.applyMotionEffectStack(action.args);
            case 'apply_motion_expression':   return this.applyMotionExpression(action.args);
            case 'set_track_matte':           return this.setTrackMatte(action.args);
            case 'set_layer_parent':          return this.setLayerParent(action.args);
            case 'set_vector_trim':           return this.setVectorTrim(action.args);
            case 'apply_aesthetic_preset':    return this.applyAestheticPreset(action.args);
            case 'clear_keywords':     return this.clearKeywords(action.args);
            case 'add_sfx':           return this.addSFX(action.args);
            case 'apply_preset':      return await this.applyPreset(action.args);
            case 'export_audio':      return await this.exportAudio(action.args);
            case 'recommend_sfx':     return await this.recommendSFX(action.args);
            case 'recommend_luts':    return await this.recommendLUTs(action.args);
            case 'recommend_presets': return await this.recommendPresets(action.args);

            default:
                throw new Error(`Unknown tool: ${action.name}`);
        }
    }

    /** Search every uploaded item locally without putting the whole bin in an LLM prompt. */
    searchUploadedAssets({ query = '', roles = null, types = null, includeReferences = false, offset = 0, limit = 20 } = {}) {
        const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
        const normalizedQuery = normalize(query).trim();
        const terms = normalizedQuery.match(/[\p{L}\p{N}]{2,}/gu) || [];
        if (!terms.length) return { success: false, message: 'Give me a topic, phrase, filename, or scene to search for.' };
        const roleFilter = Array.isArray(roles) && roles.length ? new Set(roles.map(value => String(value).toLowerCase())) : null;
        const typeFilter = Array.isArray(types) && types.length ? new Set(types.map(value => String(value).toLowerCase())) : null;
        const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'video', 'clip', 'show', 'use', 'les', 'des', 'une', 'pour', 'avec', 'dans', 'sur', 'qui', 'que', 'est', 'aux', 'mes', 'mon']);
        const queryTerms = [...new Set(terms.filter(term => !stopWords.has(term)))];
        if (!queryTerms.length) return { success: false, message: 'Use a more specific topic, phrase, filename, or scene.' };
        const assets = (this.store.assets || []).filter(Boolean);
        const matches = [];
        assets.forEach((asset, index) => {
            const reference = isReferenceAsset(asset);
            const role = reference ? 'reference'
                : asset.provider || asset.isStock || asset.stockProvider ? 'stock'
                    : asset.generated || asset.isGenerated || asset.origin === 'generated' ? 'generated'
                        : ['document', 'pdf', 'text'].includes(String(asset.type || '').toLowerCase()) ? 'document'
                            : String(asset.type || '').toLowerCase() === 'audio' ? 'audio' : 'source';
            const type = String(asset.type || 'unknown').toLowerCase();
            if ((!includeReferences && reference) || (roleFilter && !roleFilter.has(role)) || (typeFilter && !typeFilter.has(type))) return;
            const nameText = normalize([asset.name, asset.filename, asset.file?.name].filter(Boolean).join(' '));
            const evidence = normalize([
                asset.name, asset.filename, asset.file?.name, asset.description, asset.content_description, asset.contentDescription,
                asset.visualAnalysis?.contentDescription, asset.visualAnalysis?.content_description, asset.visualAnalysis?.summary,
                asset.analysis?.contentDescription, asset.analysis?.content_description, asset.analysis?.summary,
                asset.suggestedLabel, asset.suggested_label, asset.scene_type, asset.sceneType,
                asset.camera_angle, asset.cameraAngle, asset.transcript_text, asset.transcriptText,
                asset.transcript, asset.tags, asset.keywords,
            ].filter(Boolean).map(value => Array.isArray(value) ? value.join(' ') : String(value)).join(' '));
            const hits = queryTerms.filter(term => evidence.includes(term));
            const exactNameMatch = !!normalizedQuery && nameText.includes(normalizedQuery);
            const matchRatio = hits.length / queryTerms.length;
            if (!exactNameMatch && (!hits.length || matchRatio < (queryTerms.length > 1 ? 0.5 : 1))) return;
            const score = (exactNameMatch ? queryTerms.length * 3 : 0) + hits.length
                + hits.filter(term => nameText.includes(term)).length * 2;
            const analysisStatus = String(asset.analysis_status || asset.analysisStatus || asset.visualAnalysis?.status || asset.analysis?.status || 'not_started').toLowerCase();
            matches.push({
                index, score,
                asset: {
                    id: String(asset.id || ''), name: asset.name || 'Untitled asset', type, role,
                    editable: !reference, analysisStatus,
                    matchConfidence: Number(matchRatio.toFixed(2)), exactNameMatch,
                    confidence: Number.isFinite(Number(asset.analysisConfidence ?? asset.confidence)) ? Number(asset.analysisConfidence ?? asset.confidence) : null,
                    duration: Number.isFinite(Number(asset.duration)) ? Number(asset.duration) : null,
                    evidence: String(asset.content_description || asset.contentDescription || asset.visualAnalysis?.contentDescription || asset.visualAnalysis?.content_description || asset.visualAnalysis?.summary || asset.analysis?.contentDescription || asset.analysis?.content_description || asset.analysis?.summary || asset.description || asset.transcript_text || asset.transcriptText || asset.suggestedLabel || '').replace(/[\r\n]+/g, ' ').slice(0, 240) || null,
                    matchedTerms: hits,
                },
            });
        });
        matches.sort((a, b) => b.score - a.score || a.index - b.index);
        const start = Math.max(0, Math.floor(Number(offset) || 0));
        const pageSize = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
        const results = matches.slice(start, start + pageSize).map(item => item.asset);
        const examples = results.slice(0, 6).map(asset =>
            '“' + asset.name + '”' + (asset.evidence ? ' — ' + asset.evidence.slice(0, 110) : ' (' + asset.analysisStatus + ' analysis)')
        );
        const unanalysedCount = assets.filter(asset => {
            const status = String(asset?.analysis_status || asset?.analysisStatus || asset?.visualAnalysis?.status || asset?.analysis?.status || '').toLowerCase();
            return !['done', 'complete', 'completed', 'analyzed', 'running', 'processing', 'pending', 'queued'].includes(status)
                && !(asset?.content_description || asset?.contentDescription || asset?.visualAnalysis || asset?.analysis);
        }).length;
        return {
            success: true,
            message: results.length
                ? 'Found ' + matches.length + ' matching asset(s) across all ' + assets.length + ' uploaded item(s); showing ' + (start + 1) + '–' + (start + results.length) + ': ' + examples.join('; ') + '.' + (start + results.length < matches.length ? ' More matches are available starting at result ' + (start + results.length + 1) + '.' : '')
                : 'No uploaded assets matched “' + String(query).trim() + '” across ' + assets.length + ' items.' + (unanalysedCount ? ' ' + unanalysedCount + ' asset(s) have no saved content analysis, so this metadata search could not verify what they show; use visual search for a subject in video footage.' : ''),
            details: { query: String(query).trim(), totalAssetsScanned: assets.length, totalMatches: matches.length, offset: start, limit: pageSize, hasMore: start + results.length < matches.length, nextOffset: start + results.length < matches.length ? start + results.length : null, results },
        };
    }

    // --- Tool Implementations ---

    async executeMotionEngineAction(action, args = {}, signal = null) {
        const { MediaExecutionEngine } = await import('./MediaExecutionEngine.js');
        const engine = new MediaExecutionEngine();
        return engine.executeStoreAction({ action, args }, signal ? { signal } : null);
    }

    addMotionComponent({ component, preset, params = {}, as_compound, asCompound } = {}) {
        if (!COMPONENT_IDS.includes(component)) {
            return { success: false, message: `Choose a supported motion component: ${COMPONENT_IDS.join(', ')}.` };
        }
        const state = useTimelineStore.getState();
        const previousIds = new Set((state.tracks || []).flatMap(track => (track.clips || []).map(clip => clip.id)));
        const shouldCompound = asCompound ?? as_compound ?? params.asCompound ?? params.as_compound ?? false;
        const result = state.addMotionComponent?.(component, preset, params, { asCompound: shouldCompound });
        if (!result?.success) return { success: false, message: result?.error || 'The motion component could not be created.' };
        const fresh = useTimelineStore.getState();
        const scenePresent = result.sceneId ? !!fresh.scenes?.[result.sceneId] : false;
        const addedClipIds = (fresh.tracks || []).flatMap(track => track.clips || []).filter(clip => !previousIds.has(clip.id)).map(clip => clip.id);
        const addedClipCount = addedClipIds.length;
        if (!scenePresent || addedClipCount < Number(result.clipCount || 0) || !(result.clipCount > 0)) {
            return { success: false, message: 'The component builder returned success, but no scene or timeline layers were found afterward.' };
        }
        return {
            success: true,
            message: `Added an editable ${component} motion composition${preset ? ` using the ${preset} look` : ''} ${shouldCompound ? 'as a unified compound clip' : `with ${result.clipCount || 0} layer${result.clipCount === 1 ? '' : 's'}`}.`,
            details: { sceneId: result.sceneId || null, groupId: result.groupId || null, clipCount: result.clipCount || 0, clipIds: addedClipIds, isCompound: shouldCompound, verified: true },
        };
    }

    applyMotionEffectStack({ clipId, target, effects, replaceExisting = false } = {}) {
        const requested = Array.isArray(effects) ? effects : [];
        if (!requested.length) return { success: false, message: 'Choose at least one footage effect to apply.' };

        const normalized = [];
        for (const [index, item] of requested.entries()) {
            const type = String(item?.type || '');
            const definition = effectRegistry.get(type);
            if (!ROKA_FOOTAGE_EFFECT_SET.has(type) || !definition || (!isHandAppliableEffect(type) && !['fade_in', 'fade_out'].includes(type))) {
                return { success: false, message: `The motion engine cannot apply “${type || `effect ${index + 1}`}” to footage in preview and export.` };
            }
            const supplied = item.params && typeof item.params === 'object' && !Array.isArray(item.params) ? item.params : {};
            for (const [key, value] of Object.entries(supplied)) {
                const schema = definition.params?.[key];
                if (!schema) return { success: false, message: `“${key}” is not a parameter of ${definition.name}.` };
                if ([PARAM_TYPES.FLOAT, PARAM_TYPES.INT, PARAM_TYPES.ANGLE].includes(schema.type)
                    && (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === PARAM_TYPES.INT && !Number.isInteger(value)))) {
                    return { success: false, message: `“${key}” must be a valid ${schema.type} value for ${definition.name}.` };
                }
                if (schema.type === PARAM_TYPES.BOOL && typeof value !== 'boolean') {
                    return { success: false, message: `“${key}” must be true or false for ${definition.name}.` };
                }
                if (schema.type === PARAM_TYPES.SELECT && !schema.options?.includes(value)) {
                    return { success: false, message: `“${key}” must be one of ${schema.options?.join(', ') || 'the supported options'} for ${definition.name}.` };
                }
                if (schema.type === PARAM_TYPES.COLOR && !(typeof value === 'string' || (Array.isArray(value) && [3, 4].includes(value.length) && value.every(channel => Number.isFinite(channel))))) {
                    return { success: false, message: `“${key}” must be a color for ${definition.name}.` };
                }
                if (typeof value === 'number' && (!Number.isFinite(value)
                    || (Number.isFinite(Number(schema.min)) && value < Number(schema.min))
                    || (Number.isFinite(Number(schema.max)) && value > Number(schema.max)))) {
                    return { success: false, message: `“${key}” is outside the supported range for ${definition.name}.` };
                }
            }
            if (item.startTime != null && (!Number.isFinite(Number(item.startTime)) || Number(item.startTime) < 0)) {
                return { success: false, message: `Effect ${definition.name} has an invalid start time.` };
            }
            if (item.endTime != null && (!Number.isFinite(Number(item.endTime)) || Number(item.endTime) <= Number(item.startTime ?? 0))) {
                return { success: false, message: `Effect ${definition.name} has an invalid end time.` };
            }
            normalized.push(effectRegistry.createConfig(type, {
                id: `roka-fx-${Date.now().toString(36)}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                params: supplied,
                ...(item.startTime != null ? { startTime: Number(item.startTime) } : {}),
                ...(item.endTime != null ? { endTime: Number(item.endTime) } : {}),
                enabled: true,
                order: index,
            }));
        }

        const state = useTimelineStore.getState();
        const videoTracks = (state.tracks || []).filter(track => track.type === 'video');
        const found = clipId
            ? videoTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip }))).filter(entry => entry.clip.id === clipId)
            : [];
        if (clipId && !found.length) return { success: false, message: 'That video clip is no longer on the timeline.' };
        let targets = found;
        if (!clipId && target === 'all') {
            targets = videoTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })));
        } else if (!clipId) {
            const selected = new Set(state.selectedClipIds || []);
            targets = videoTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                .filter(entry => selected.has(entry.clip.id));
            if (!targets.length) {
                const time = Number(state.currentTime) || 0;
                targets = videoTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                    .filter(({ clip }) => time >= (Number(clip.start) || 0) && time < (Number(clip.start) || 0) + (Number(clip.duration) || 0));
            }
        }
        if (!targets.length) return { success: false, message: 'Select a video clip or move the playhead over one before applying footage effects.' };

        state._saveHistory?.();
        const targetIds = targets.map(({ track, clip }) => ({ trackId: track.id, clipId: clip.id }));
        for (const { track, clip } of targets) {
            const nextEffects = replaceExisting ? [...normalized] : [...(clip.effects || []), ...normalized];
            state.updateClip(track.id, clip.id, { effects: nextEffects }, { skipHistory: true });
        }
        const refreshed = useTimelineStore.getState();
        const verified = targetIds.every(({ trackId, clipId: targetClipId }) => {
            const track = refreshed.tracks.find(candidate => candidate.id === trackId && candidate.type === 'video');
            const clip = track?.clips?.find(candidate => candidate.id === targetClipId);
            return !!clip && normalized.every(applied => (clip.effects || []).some(effect => effect.id === applied.id));
        });
        if (!verified) return { success: false, message: 'The effect stack did not persist on every target clip. The timeline may need a refresh.' };
        return {
            success: true,
            message: `Applied ${normalized.map(effect => effect.name).join(', ')} to ${targets.length} video clip${targets.length === 1 ? '' : 's'}. The effects are on the footage effect stack and can be adjusted or undone.`,
            details: { clipIds: targetIds.map(target => target.clipId), effects: normalized.map(({ id, type, name }) => ({ id, type, name })), verified: true },
        };
    }

    applyMotionExpression({ clipId, property = 'scale', expression, target } = {}) {
        const expr = String(expression || '').trim();
        if (!expr) return { success: false, message: 'Provide an expression to apply (e.g. "wiggle(2, 8)", "1 + audioAmp(\'bass\') * 0.2", "loopOut(\'pingpong\')").' };
        const validation = validateMotionExpression(expr);
        if (!validation.valid) {
            return { success: false, message: `The motion engine expression "${expr}" is invalid (${validation.reason || 'syntax error'}).` };
        }

        const state = useTimelineStore.getState();
        const nonAudioTracks = (state.tracks || []).filter(track => track.type !== 'audio');
        const allClips = nonAudioTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })));

        let targets = [];
        if (clipId) {
            targets = allClips.filter(entry => entry.clip.id === clipId || entry.clip.clipId === clipId);
            if (!targets.length) return { success: false, message: 'That clip is no longer on the timeline.' };
        } else if (target === 'all') {
            targets = allClips;
        } else {
            const selected = new Set(state.selectedClipIds || []);
            targets = allClips.filter(entry => selected.has(entry.clip.id) || (entry.clip.clipId && selected.has(entry.clip.clipId)));
            if (!targets.length) {
                const time = Number(state.currentTime) || 0;
                targets = allClips.filter(({ clip }) => time >= (Number(clip.start) || 0) && time < (Number(clip.start) || 0) + (Number(clip.duration) || 0));
            }
            if (!targets.length && allClips.length > 0) {
                targets = [allClips[0]];
            }
        }

        if (!targets.length) return { success: false, message: 'Select a clip or graphic before applying an expression.' };

        state._saveHistory?.();
        const targetIds = targets.map(({ track, clip }) => ({ trackId: track.id, clipId: clip.id }));
        for (const { track, clip } of targets) {
            const expressions = { ...(clip.expressions || {}), [property]: expr };
            state.updateClip(track.id, clip.id, { expressions }, { skipHistory: true });
        }

        const refreshed = useTimelineStore.getState();
        const verified = targetIds.every(({ trackId, clipId: id }) => {
            const track = refreshed.tracks.find(t => t.id === trackId);
            const clip = track?.clips?.find(c => c.id === id);
            return clip?.expressions?.[property] === expr;
        });
        if (!verified) return { success: false, message: 'Failed to persist the expression on target layers.' };

        return {
            success: true,
            message: `Applied expression "${expr}" to ${property} on ${targets.length} layer${targets.length === 1 ? '' : 's'}.`,
            details: { clipIds: targetIds.map(t => t.clipId), property, expression: expr, verified: true },
        };
    }

    setTrackMatte({ clipId, sourceLayerId, mode = 'alpha' } = {}) {
        const validModes = ['alpha', 'alpha-inverted', 'luma', 'luma-inverted'];
        const normalizedMode = validModes.includes(mode) ? mode : 'alpha';

        const state = useTimelineStore.getState();
        const visualTracks = (state.tracks || []).filter(track => track.type !== 'audio');
        const allClips = visualTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })));

        let targetEntry = null;
        if (clipId) {
            targetEntry = allClips.find(entry => entry.clip.id === clipId || entry.clip.clipId === clipId);
        } else {
            const selected = new Set(state.selectedClipIds || []);
            targetEntry = allClips.find(entry => selected.has(entry.clip.id) || (entry.clip.clipId && selected.has(entry.clip.clipId)));
            if (!targetEntry) {
                const time = Number(state.currentTime) || 0;
                targetEntry = allClips.find(({ clip }) => time >= (Number(clip.start) || 0) && time < (Number(clip.start) || 0) + (Number(clip.duration) || 0));
            }
            if (!targetEntry && allClips.length > 0) targetEntry = allClips[0];
        }
        if (!targetEntry) return { success: false, message: 'Select a target clip to apply the track matte to.' };

        let sourceEntry = null;
        if (sourceLayerId) {
            sourceEntry = allClips.find(entry => entry.clip.id === sourceLayerId || entry.clip.clipId === sourceLayerId);
            if (!sourceEntry) return { success: false, message: `Source matte layer "${sourceLayerId}" was not found.` };
        } else {
            sourceEntry = allClips.find(entry => entry.clip.id !== targetEntry.clip.id && entry.clip.clipId !== targetEntry.clip.clipId);
        }
        if (!sourceEntry) return { success: false, message: 'A second visual layer is required on the timeline to serve as the track matte mask.' };
        if (sourceEntry.clip.id === targetEntry.clip.id) return { success: false, message: 'A layer cannot be its own track matte.' };

        state._saveHistory?.();
        const matteConfig = { mode: normalizedMode, sourceLayerId: sourceEntry.clip.id };
        state.updateClip(targetEntry.track.id, targetEntry.clip.id, { trackMatte: matteConfig }, { skipHistory: true });

        const refreshed = useTimelineStore.getState();
        const updatedTrack = refreshed.tracks.find(t => t.id === targetEntry.track.id);
        const updatedClip = updatedTrack?.clips?.find(c => c.id === targetEntry.clip.id);
        const verified = updatedClip?.trackMatte?.mode === normalizedMode && updatedClip?.trackMatte?.sourceLayerId === sourceEntry.clip.id;
        if (!verified) return { success: false, message: 'Track matte failed to persist on target layer.' };

        return {
            success: true,
            message: `Configured ${normalizedMode} track matte on ${targetEntry.clip.name || targetEntry.clip.id} masked by ${sourceEntry.clip.name || sourceEntry.clip.id}.`,
            details: { targetClipId: targetEntry.clip.id, sourceLayerId: sourceEntry.clip.id, mode: normalizedMode, verified: true },
        };
    }

    setLayerParent({ clipId, parentId = null } = {}) {
        const state = useTimelineStore.getState();
        const visualTracks = (state.tracks || []).filter(track => track.type !== 'audio');
        const allClips = visualTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })));

        let targetEntry = null;
        if (clipId) {
            targetEntry = allClips.find(entry => entry.clip.id === clipId || entry.clip.clipId === clipId);
        } else {
            const selected = new Set(state.selectedClipIds || []);
            targetEntry = allClips.find(entry => selected.has(entry.clip.id) || (entry.clip.clipId && selected.has(entry.clip.clipId)));
            if (!targetEntry && allClips.length > 0) targetEntry = allClips[0];
        }
        if (!targetEntry) return { success: false, message: 'Select a layer to link to a parent.' };

        const targetId = targetEntry.clip.id;
        const targetParentId = parentId ? String(parentId).trim() : null;

        if (targetParentId) {
            if (targetParentId === targetId || targetParentId === targetEntry.clip.clipId) return { success: false, message: 'A layer cannot parent itself.' };
            const parentExists = allClips.some(entry => entry.clip.id === targetParentId || entry.clip.clipId === targetParentId);
            if (!parentExists) return { success: false, message: `Parent layer "${targetParentId}" was not found.` };

            const visited = new Set([targetId, targetEntry.clip.clipId].filter(Boolean));
            let curr = targetParentId;
            while (curr) {
                if (visited.has(curr)) {
                    return { success: false, message: `Cannot link layer "${targetId}" to "${targetParentId}": circular parent dependency detected.` };
                }
                visited.add(curr);
                const parentEntry = allClips.find(entry => entry.clip.id === curr || entry.clip.clipId === curr);
                curr = parentEntry?.clip?.parentId || null;
            }
        }

        state._saveHistory?.();
        state.updateClip(targetEntry.track.id, targetEntry.clip.id, { parentId: targetParentId }, { skipHistory: true });

        const refreshed = useTimelineStore.getState();
        const updatedTrack = refreshed.tracks.find(t => t.id === targetEntry.track.id);
        const updatedClip = updatedTrack?.clips?.find(c => c.id === targetId);
        const verified = updatedClip?.parentId === targetParentId;
        if (!verified) return { success: false, message: 'Failed to persist parent link.' };

        return {
            success: true,
            message: targetParentId
                ? `Linked layer ${targetEntry.clip.name || targetId} to parent ${targetParentId}. It will follow its position and scale.`
                : `Unlinked layer ${targetEntry.clip.name || targetId} from its parent.`,
            details: { clipId: targetId, parentId: targetParentId, verified: true },
        };
    }

    setVectorTrim({ clipId, trimStart = 0, trimEnd = 1, trimOffset = 0, drawOn = true, drawOnDuration = 1.2 } = {}) {
        const state = useTimelineStore.getState();
        const nonAudioTracks = (state.tracks || []).filter(track => track.type !== 'audio');
        const allClips = nonAudioTracks.flatMap(track => (track.clips || []).map(clip => ({ track, clip })));

        let targetEntry = null;
        if (clipId) {
            targetEntry = allClips.find(entry => entry.clip.id === clipId || entry.clip.clipId === clipId);
        } else {
            const selected = new Set(state.selectedClipIds || []);
            targetEntry = allClips.find(entry => selected.has(entry.clip.id) || (entry.clip.clipId && selected.has(entry.clip.clipId)));
            if (!targetEntry) {
                targetEntry = allClips.find(entry => ['shape', 'sticker', 'text', 'overlay', 'graphic'].includes(entry.clip.type || entry.track.type));
            }
            if (!targetEntry && allClips.length > 0) targetEntry = allClips[0];
        }
        if (!targetEntry) return { success: false, message: 'Select a vector shape, line, or graphic clip to trim.' };

        const start = Math.max(0, Math.min(1, Number(trimStart ?? 0)));
        const end = Math.max(0, Math.min(1, Number(trimEnd ?? 1)));
        const offset = Math.max(0, Math.min(360, Number(trimOffset ?? 0)));
        const duration = Math.max(0.2, Math.min(10, Number(drawOnDuration || 1.2)));

        state._saveHistory?.();
        const trimConfig = { trimStart: start, trimEnd: end, trimOffset: offset };
        const updates = { trim: trimConfig };

        if (drawOn) {
            const currentAnimations = Array.isArray(targetEntry.clip.animations) ? targetEntry.clip.animations : [];
            const drawOnAnim = {
                type: 'trim_path',
                startTime: 0,
                duration,
                easing: 'easeOutCubic',
                keyframes: [
                    { time: 0, properties: { trimEnd: 0 } },
                    { time: duration, properties: { trimEnd: end } },
                ],
            };
            updates.animations = [...currentAnimations.filter(a => a.type !== 'trim_path'), drawOnAnim];
        }

        state.updateClip(targetEntry.track.id, targetEntry.clip.id, updates, { skipHistory: true });

        const refreshed = useTimelineStore.getState();
        const updatedTrack = refreshed.tracks.find(t => t.id === targetEntry.track.id);
        const updatedClip = updatedTrack?.clips?.find(c => c.id === targetEntry.clip.id);
        const verified = updatedClip?.trim?.trimEnd === end;
        if (!verified) return { success: false, message: 'Failed to persist vector trim path.' };

        return {
            success: true,
            message: `Configured kinetic vector trim path (${(start * 100).toFixed(0)}% -> ${(end * 100).toFixed(0)}%) on ${targetEntry.clip.name || targetEntry.clip.id}.${drawOn ? ` Added ${duration}s draw-on animation.` : ''}`,
            details: { clipId: targetEntry.clip.id, trimStart: start, trimEnd: end, trimOffset: offset, drawOn, verified: true },
        };
    }

    applyAestheticPreset({ preset = 'vox', clipId } = {}) {
        const presets = {
            vox: {
                label: 'Vox Documentary',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: 0.04, contrast: 1.15, saturation: 0.82, temperature: 14 } },
                    { type: 'film_grain', params: { intensity: 0.16 } },
                    { type: 'vignette', params: { intensity: 0.22 } },
                ],
                textStyle: { fontFamily: 'Playfair Display, serif', color: '#F5F5F0', accentColor: '#FFD700' },
            },
            ali_abdaal: {
                label: 'Ali Abdaal Clean Minimal',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: 0.08, contrast: 1.08, saturation: 1.05, temperature: -4 } },
                    { type: 'vignette', params: { intensity: 0.1 } },
                ],
                textStyle: { fontFamily: 'Inter, sans-serif', color: '#FFFFFF', accentColor: '#3B82F6' },
            },
            mrbeast: {
                label: 'MrBeast Hyper-Retention',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: 0.1, contrast: 1.25, saturation: 1.3, temperature: 6 } },
                    { type: 'glow', params: { threshold: 0.8, intensity: 0.45, radius: 12 } },
                ],
                textStyle: { fontFamily: 'Montserrat, sans-serif', color: '#FFE600', accentColor: '#00F0FF', stroke: '#000000', strokeWidth: 3 },
            },
            iman_gadzhi: {
                label: 'Iman Gadzhi Dark Luxury',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: -0.06, contrast: 1.28, saturation: 0.88, temperature: 18 } },
                    { type: 'film_grain', params: { intensity: 0.2 } },
                    { type: 'vignette', params: { intensity: 0.32 } },
                    { type: 'glow', params: { threshold: 0.65, intensity: 0.6, radius: 20 } },
                ],
                textStyle: { fontFamily: 'Cinzel, serif', color: '#E6C280', accentColor: '#D4AF37' },
            },
            apple_minimal: {
                label: 'Apple Minimal Showcase',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: 0.05, contrast: 1.06, saturation: 1.0, temperature: 0 } },
                ],
                textStyle: { fontFamily: 'SF Pro Display, Inter, sans-serif', color: '#FFFFFF', accentColor: '#0071E3' },
            },
            hormozi: {
                label: 'Alex Hormozi Bold Punch',
                videoEffects: [
                    { type: 'color_grade', params: { brightness: 0.12, contrast: 1.35, saturation: 1.25, temperature: 0 } },
                ],
                textStyle: { fontFamily: 'Impact, Montserrat, sans-serif', color: '#00FF66', accentColor: '#FFFF00', stroke: '#000000', strokeWidth: 4 },
            },
        };

        const key = String(preset || '').toLowerCase().trim();
        const config = presets[key] || presets.vox;

        const state = useTimelineStore.getState();
        const videoTracks = (state.tracks || []).filter(t => t.type === 'video');
        const textTracks = (state.tracks || []).filter(t => t.type === 'text' || t.type === 'caption');

        let videoTargets = [];
        if (clipId) {
            videoTargets = videoTracks.flatMap(t => (t.clips || []).map(c => ({ track: t, clip: c }))).filter(e => e.clip.id === clipId || e.clip.clipId === clipId);
        } else {
            videoTargets = videoTracks.flatMap(t => (t.clips || []).map(c => ({ track: t, clip: c })));
        }

        const textTargets = textTracks.flatMap(t => (t.clips || []).map(c => ({ track: t, clip: c })));

        if (!videoTargets.length && !textTargets.length) {
            return { success: false, message: 'No video or text clips found on the timeline to style.' };
        }

        state._saveHistory?.();

        const normalizedEffects = config.videoEffects.map((item, index) => {
            return effectRegistry.createConfig(item.type, {
                id: `aesthetic-${key}-${Date.now().toString(36)}-${index}`,
                params: item.params,
                enabled: true,
                order: index,
            });
        });

        for (const { track, clip } of videoTargets) {
            state.updateClip(track.id, clip.id, { effects: normalizedEffects }, { skipHistory: true });
        }

        for (const { track, clip } of textTargets) {
            state.updateClip(track.id, clip.id, { ...config.textStyle }, { skipHistory: true });
        }

        return {
            success: true,
            message: `Applied ${config.label} aesthetic preset across ${videoTargets.length} video clip(s) and ${textTargets.length} typography layer(s).`,
            details: { preset: key, videoCount: videoTargets.length, textCount: textTargets.length, verified: true },
        };
    }

    cutClip({ clipId, time, trackId }) {
        let track = this.store.tracks.find(t => t.id === trackId);

        if (!track) {
            track = this.store.tracks.find(t => t.clips.some(c => c.id === clipId));
        }

        if (!track) {
            track = this.store.tracks.find(t => t.type === 'video');
            if (track) console.warn(`Tool: Track ${trackId} not found, defaulting to ${track.id}`);
        }

        if (!track) throw new Error(`Track ${trackId} not found and no default available.`);

        let clip = track.clips.find(c => c.id === clipId);

        if (!clip) {
            console.warn(`Tool: Clip ${clipId} not found. Searching for clip at time ${time}s...`);
            clip = track.clips.find(c => time >= c.start && time < c.start + c.duration);
        }

        if (!clip) throw new Error(`Clip ${clipId} not found and no clip exists at time ${time}s.`);

        const validTime = Math.max(clip.start + 0.01, Math.min(clip.start + clip.duration - 0.01, time));
        if (time !== validTime) time = validTime;

        this.store.splitClip(track.id, clip.id, time);
        return { success: true, message: `Split clip ${clip.id} at ${time}s` };
    }

    removeClip({ clipId, trackId }) {
        try {
            const { track, clip } = this.resolveTrackAndClip(trackId, clipId);
            this.store.removeClip(track.id, clip.id);
            return { success: true, message: `Removed clip ${clip.id}` };
        } catch (e) {
            throw e;
        }
    }

    moveClip({ clipId, trackId, newStart }) {
        const { track, clip } = this.resolveTrackAndClip(trackId, clipId);
        this.store.updateClip(track.id, clip.id, { start: newStart });
        return { success: true, message: `Moved clip ${clipId} to ${newStart}s` };
    }

    setClipSpeed({ clipId, trackId, speed }) {
        const { track, clip } = this.resolveTrackAndClip(trackId, clipId);
        this.store.setClipSpeed(track.id, clip.id, speed);
        return { success: true, message: `Set clip speed to ${speed}x` };
    }

    syncClipsToBeats() {
        this.store.syncClipsToBeats();
        return { success: true, message: "Synced clips to extracted beat markers." };
    }

    async syncAudioTracks(args = {}) {
        const store = this.store || useTimelineStore.getState();
        const { tracks } = store;
        const allClips = [];
        (tracks || []).forEach(t => (t.clips || []).forEach(c => allClips.push({ ...c, trackId: t.id })));

        let refClip = args.refClipId ? allClips.find(c => c.id === args.refClipId) : null;
        let targetClip = args.targetClipId ? allClips.find(c => c.id === args.targetClipId) : null;

        if (!refClip || !targetClip) {
            const videoClips = allClips.filter(c => c.type === 'video');
            const audioClips = allClips.filter(c => c.type === 'audio');

            if (audioClips.length > 0 && videoClips.length > 0) {
                refClip = videoClips[0];
                targetClip = audioClips[0];
            } else if (videoClips.length >= 2) {
                refClip = videoClips[0];
                targetClip = videoClips[1];
            }
        }

        if (!refClip || !targetClip) {
            return {
                success: false,
                message: 'Need at least two media clips on the timeline to synchronize audio.',
            };
        }

        const result = await store.alignClipsByAudio(refClip.id, targetClip.id, {
            maxOffsetSec: args.maxOffsetSec || 30,
        });

        return {
            success: true,
            offsetSeconds: result.offsetSeconds,
            confidence: result.confidence,
            method: result.method,
            message: `Synchronized "${targetClip.name || 'target'}" to "${refClip.name || 'reference'}" (offset: ${result.offsetSeconds > 0 ? '+' : ''}${result.offsetSeconds}s, confidence: ${Math.round(result.confidence * 100)}%).`,
        };
    }

    async autoCutMulticam(args = {}) {
        const store = this.store || useTimelineStore.getState();
        const { executeMultiCamAutoCut } = await import('./MultiCamDirector.js');

        const words = args.words || store.captions || [];
        const speakers = args.speakers || (store.speakers?.length ? store.speakers : ['SPEAKER_00', 'SPEAKER_01']);

        const result = await executeMultiCamAutoCut(store, {
            camAId: args.camAId,
            camBId: args.camBId,
            wideId: args.wideId,
            diarizedWords: words,
            speakers,
            speakerVisualMap: args.speakerVisualMap,
        });

        return result;
    }

    setAspectRatio({ ratio }) {
        this.store.setAspectRatio(ratio);
        return { success: true, message: `Set aspect ratio to ${ratio}` };
    }

    colorGradeClip({ clipId = null, trackId = null, preset = null, adjustments = null, target = 'selected', markManual = true } = {}) {
        try {
            const state = this.store;
            const presetGrades = {
                cinematic: { contrast: 112, saturation: 94, temperature: 4, highlights: -12, shadows: 8, vibrance: 6 },
                vibrant: { contrast: 108, saturation: 118, vibrance: 18 },
                bw: { saturation: 0 },
                warm: { temperature: 18, tint: 2 },
                cool: { temperature: -16, tint: -2 },
            };
            const requested = {
                ...(preset ? (presetGrades[preset] || {}) : {}),
                ...(adjustments || {}),
            };
            const normalized = normalizeColorGradeAdjustments(requested);
            const tracks = Array.isArray(state.tracks) ? state.tracks : [];
            let targets = [];

            if (target === 'all') {
                targets = tracks.flatMap(track => track.type === 'video'
                    ? (track.clips || []).filter(clip => clip.type === 'video').map(clip => ({ track, clip }))
                    : []);
            } else {
                let selected = null;
                if (clipId) {
                    for (const track of tracks) {
                        if (trackId && track.id !== trackId) continue;
                        const clip = (track.clips || []).find(item => item.id === clipId);
                        if (clip) { selected = { track, clip }; break; }
                    }
                } else if (state.activeClipId) {
                    for (const track of tracks) {
                        const clip = (track.clips || []).find(item => item.id === state.activeClipId);
                        if (clip) { selected = { track, clip }; break; }
                    }
                }
                if (!selected) {
                    const time = Number(state.currentTime) || 0;
                    for (const track of tracks) {
                        if (track.type !== 'video') continue;
                        const clip = (track.clips || []).find(item => time >= Number(item.start || 0)
                            && time < Number(item.start || 0) + Number(item.duration || 0));
                        if (clip) { selected = { track, clip }; break; }
                    }
                }
                if (!selected && !clipId) {
                    const only = tracks.flatMap(track => track.type === 'video'
                        ? (track.clips || []).map(clip => ({ track, clip })) : []);
                    if (only.length === 1) selected = only[0];
                }
                if (selected && (selected.track.type === 'video' || selected.clip.type === 'video')) targets = [selected];
            }

            if (!targets.length) {
                return { success: false, message: target === 'all'
                    ? 'There are no video clips on the timeline to grade.'
                    : 'Select a video clip or place the playhead over one before asking for a grade.' };
            }

            state.saveToHistory?.();
            for (const { track, clip } of targets) {
                const grading = mergeColorGrade(clip.grading || {}, normalized);
                if (markManual) grading._manuallyAdjusted = true;
                else delete grading._manuallyAdjusted;
                state.updateClip(track.id, clip.id, { grading }, { skipHistory: true });
            }
            const fields = Object.keys(normalized).filter(key => key !== '_manuallyAdjusted').join(', ');
            return {
                success: true,
                clipIds: targets.map(({ clip }) => clip.id),
                adjustmentKeys: Object.keys(normalized),
                message: `Applied ${preset ? `${preset} starting look plus ` : ''}${fields} grade to ${targets.length} video clip${targets.length === 1 ? '' : 's'}. Unspecified grade controls were preserved.`,
            };
        } catch (error) {
            console.error('[VideoEditorTools] colorGradeClip failed:', error);
            return { success: false, message: `Could not apply the color grade: ${error.message}` };
        }
    }

    addTextOverlay({ text, start, duration, position = 'center', color } = {}) {
        if (typeof text !== 'string' || !text.length) return { success: false, message: 'Text is required.' };
        const time = Number.isFinite(Number(start)) && Number(start) >= 0 ? Number(start) : this.store.currentTime;
        const seconds = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 5;
        const safePosition = ['top', 'center', 'bottom', 'lower_third'].includes(position) ? position : 'center';
        const beforeIds = new Set(this.store.tracks.flatMap(track => track.clips || []).map(clip => clip.id));
        this.store.addTextOverlay(text, safePosition, seconds, color ? { color } : undefined, null, time);
        const clipIds = this.store.tracks.flatMap(track => track.clips || []).filter(clip => !beforeIds.has(clip.id)).map(clip => clip.id);
        return clipIds.length
            ? { success: true, clipIds, message: `Added the exact text at ${time}s for ${seconds}s.` }
            : { success: false, message: 'The text layer was not created, so no change was made.' };
    }

    setTrackVolume({ trackId, volume }) {
        let track = this.store.tracks.find(t => t.id === trackId);
        if (!track) track = this.store.tracks.find(t => t.type === 'audio');
        if (!track) track = this.store.tracks[0];

        if (track) {
            this.store.updateTrackVolume(track.id, volume);
            return { success: true, message: `Set track ${track.id} volume to ${volume}` };
        }
        throw new Error("Track not found");
    }

    muteTrack({ trackId, muted }) {
        const track = this.store.tracks.find(t => t.id === trackId);
        if (track && track.muted !== muted) {
            this.store.toggleTrackMute(trackId);
            return { success: true, message: `Set track ${trackId} mute to ${muted}` };
        }
        return { success: true, message: `Track mute unchanged.` };
    }

    seekTo({ time }) {
        this.store.seek(time);
        return { success: true, message: `Seeked to ${time}s` };
    }

    undo() {
        this.store.undo();
        return { success: true, message: "Undid last action." };
    }

    // ─── SMART ZOOM (Ken Burns / Punch-in) ───────────────────────────────────

    async applySmartZoom(args = {}) {
        try {
            console.log('[VideoEditorTools] Executing apply_smart_zoom');
            const state = useTimelineStore.getState();
            
            // Gather all video clips
            const videoTracks = state.tracks.filter(t => t.type === 'video');
            const allClips = [];
            videoTracks.forEach(t => allClips.push(...t.clips));
            
            if (allClips.length === 0) {
                return { success: false, message: 'No video clips found to apply zoom to.' };
            }
            
            // Generate zoom events using ZoomAnalyzer
            const { ZoomAnalyzer } = await import('./ZoomAnalyzer.js');
            const events = await ZoomAnalyzer.generateZoomEvents(allClips);
            
            if (!events || events.length === 0) {
                 // Was `success: true` — a command that changed nothing reporting
                 // completion. The user asked for zooms and got none; that is a
                 // failure to communicate, not a success.
                 return {
                     success: false,
                     message: 'Smart zoom analysed the timeline but found no moments worth zooming on — nothing was changed.',
                 };
            }

            // Apply keyframes via the store. Count the clips that actually
            // received one: the old message reported `allClips.length` (every
            // clip on the timeline) regardless of how many the analyzer
            // targeted, so applying 2 keyframes on a 10-clip timeline claimed
            // "Applied smart zoom effects to 10 clips".
            const touchedClipIds = new Set();
            events.forEach(ev => {
                // ev: { clipId, time, scale, easing }
                state.addTransformKeyframe(ev.clipId, 'scale', ev.time, ev.scale, ev.easing);
                if (ev.clipId) touchedClipIds.add(ev.clipId);
            });

            return {
                success: true,
                message: `Applied ${events.length} zoom keyframe(s) across ${touchedClipIds.size} of ${allClips.length} clip(s).`
            };
            
        } catch (error) {
            console.error('[VideoEditorTools] applySmartZoom error:', error);
            return { success: false, message: `Failed to apply smart zoom: ${error.message}` };
        }
    }

    // ─── QUOTABLE MOMENTS (repurposing) ───────────────────────────────────────

    /**
     * Surfaces the best standalone segments for repurposing AND actually cuts
     * them out as separate clips, instead of only recording thresholds.
     *
     * FIX: LongFormEditPlanner's identify_quotable_moments step promised "the
     *      best standalone clips for repurposing" in its own approval message,
     *      but CommandCompiler compiled it as analysis-only — it wrote a
     *      `quotable_moments_config` computed value that nothing downstream
     *      ever read (confirmed: no other reference to that key anywhere in
     *      the codebase). The moments were identified and then discarded.
     *      This method is the actual consumer: it re-derives the same
     *      candidate list from ContentAnalyzer's cached segments and lands
     *      each one as a real, independently movable/exportable clip on a
     *      dedicated "Highlights" track, leaving the main edited timeline
     *      untouched.
     */
    async identifyQuotableMoments(args = {}) {
        try {
            console.log('[VideoEditorTools] Executing identify_quotable_moments');

            const {
                min_duration: minDuration = 15,
                max_duration: maxDuration = 90,
                min_importance: minImportance = 0.6,
                max_results: maxResults = 5,
            } = args;

            // Cached ContentAnalyzer results use source time and may represent
            // only the last analyzed asset. Re-analyze verified, per-asset words
            // after mapping them onto the assembled main-track timeline.
            const analysis = await ContentAnalyzer.analyzeTimeline();

            if (!analysis?.success || !analysis.segments?.length) {
                return {
                    success: false,
                    message: `Could not identify quotable moments: ${analysis?.error || 'no content analysis available'}`,
                    moments: [],
                };
            }

            const state = this.store;
            const mainTrackId = getMainVideoTrackId(state.tracks || []);
            const mainTrack = (state.tracks || []).find(track => track.id === mainTrackId);
            const allClips = (mainTrack?.clips || []).filter(clip => !clip?.isChapter && clip?.type !== 'marker');

            if (allClips.length === 0) {
                return { success: false, message: 'No video clips found to extract moments from.', moments: [] };
            }

            // Candidate segments: long enough, important enough, within bounds.
            const candidates = analysis.segments
                .filter(seg => {
                    const dur = (seg.end ?? 0) - (seg.start ?? 0);
                    return dur >= minDuration && dur <= maxDuration
                        && (seg.importance_score ?? 0) >= minImportance;
                })
                .sort((a, b) => (b.importance_score ?? 0) - (a.importance_score ?? 0));

            if (candidates.length === 0) {
                return {
                    success: true,
                    message: `Analysed the timeline but found no segment above the importance threshold (${minImportance}) in the ${minDuration}s–${maxDuration}s range — nothing extracted.`,
                    moments: [],
                };
            }

            // ContentAnalyzer.analyzeTimeline emits timeline-time ranges. Only
            // extract a candidate when one actual main-track clip contains the
            // full range; never attach an unmatched moment to the first clip.
            let highlightsTrackId = null;
            const moments = [];

            for (const seg of candidates) {
                if (moments.length >= maxResults) break;
                const baseClip = findClipForTimelineRange(allClips, seg.start, seg.end);
                if (!baseClip) continue;

                const label = formatTimelineTime(seg.start);
                const payload = buildTimelineHighlightClipPayload(
                    baseClip, seg.start, seg.end,
                    `Highlight (${label}) — ${seg.topic || seg.type || 'moment'}`
                );
                if (!payload) continue;
                if (!highlightsTrackId) highlightsTrackId = state.addTrack('video');
                state.addClip(highlightsTrackId, payload);

                moments.push({
                    start: seg.start,
                    end: seg.end,
                    duration: seg.end - seg.start,
                    importance: seg.importance_score ?? null,
                    topic: seg.topic || null,
                    reason: seg.is_cta ? 'cta' : seg.is_question ? 'question' : (seg.type || 'value'),
                    clipId: payload.id,
                });
            }

            if (moments.length === 0) {
                return {
                    success: false,
                    message: 'Found quotable segments but none overlapped a clip on the timeline — nothing extracted.',
                    moments: [],
                };
            }

            return {
                success: true,
                message: `Extracted ${moments.length} quotable moment(s) onto a new Highlights track: ${moments.map(moment => `[${formatTimelineTime(moment.start)}–${formatTimelineTime(moment.end)}]${moment.topic ? ` ${moment.topic}` : ''}`).join('; ')}. Select a timecode to jump to it.`,
                moments,
            };
        } catch (error) {
            console.error('[VideoEditorTools] identifyQuotableMoments error:', error);
            return { success: false, message: `Failed to identify quotable moments: ${error.message}`, moments: [] };
        }
    }

    // ── Long-Form Tool Implementations ───────────────────────────────────────

    /**
     * Run ContentAnalyzer and place real chapter markers on the timeline from
     * its detected sections, in addition to returning the analysis for chat.
     *
     * FIX: previously analysis-only — computed a segmented structure and
     * discarded it, the same "built but never wired" shape as R74's Gap 2
     * (identify_quotable_moments) before it was fixed. See the
     * buildChapterMarkerPayloads doc comment (module-level, above this
     * class) for why these markers are picked up automatically by the
     * existing R68 animation/SFX intelligence layer with no changes needed
     * there — it already reads exactly this clip shape.
     */
    async analyzeStructure({ platform = null, targetDuration = null } = {}, signal = null) {
        console.log('[VideoEditorTools] Running ContentAnalyzer...');
        const result = await ContentAnalyzer.analyze({ platform, targetDuration, signal });
        const transcript = ContentAnalyzer._buildTranscriptPayload(this.store);

        // ContentAnalyzer silently degrades to _localAnalysis() whenever the
        // backend call fails (401, timeout, no transcript). That fallback does
        // NOT analyse anything — it emits one placeholder segment per clip with
        // a hardcoded importance_score of 0.5, and its structure.sections is
        // never populated by a real analysis pass. Reporting "analysis
        // complete: 3 segments detected" over that is how every downstream
        // consumer (find_hook, remove_repetition, long_form_edit) inherited
        // false confidence in data that was never computed. Name it, and
        // don't place chapter markers from it either — same reasoning.
        if (result.success && result.localFallback) {
            return {
                success: true,
                degraded: true,
                message:
                    `Content analysis ran in offline fallback mode — the AI service was unreachable, ` +
                    `so segments are a rough per-clip split, not a semantic analysis. ` +
                    `Generate captions first, then re-run for a real breakdown.`,
                analysisResult: result,
                requiresApproval: true,
                chaptersCreated: 0,
            };
        }

        if (!result.success) {
            return {
                success: false,
                message: `Analysis failed: ${result.error}`,
                analysisResult: result,
                requiresApproval: true,
                chaptersCreated: 0,
            };
        }

        // `structure.sections` is what controllers/aiAgentController.js's
        // analyzeContentHandler actually merges GPT's semantic sections and
        // viralEngine/structure.js's heuristic detectedSections into (both
        // share the {start,end,topic,type} shape) — see
        // buildChapterMarkerPayloads' doc comment for the full trace.
        const chapters = await this.refreshChapterMarkersFromStory({
            analysis: result,
            transcript,
            historyAlreadyGrouped: false,
        });
        const chaptersCreated = chapters.chaptersCreated || 0;
        const sections = result.structure?.sections || [];

        const segmentCount = result.segments?.length || 0;
        const formatTime = seconds => {
            const value = Math.max(0, Math.floor(Number(seconds) || 0));
            return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
        };
        const outline = (chaptersCreated > 0 ? buildChapterMarkerPayloads(sections, Number(this.store.duration) || null) : [])
            .filter(section => Number.isFinite(Number(section.start)) && Number(section.duration) > 0)
            .map(section => `• ${section.label} (${formatTime(section.start)}–${formatTime(section.start + section.duration)})`);
        const message = chaptersCreated > 0
            ? `Edited video structure (${chaptersCreated} chapter markers placed):\n${outline.join('\n')}`
            : `Content analysis complete: ${segmentCount} segment(s) detected. There was not enough transcript-backed story structure to outline the edit reliably.`;

        return {
            success: true,
            message,
            analysisResult: result,
            requiresApproval: false,
            chaptersCreated,
        };
    }

    /**
     * Refresh the generated Chapters track from current transcript/story
     * intelligence. Only clips tagged as generated chapter markers are
     * replaced; user-authored markers and all other timeline content remain.
     */
    async refreshChapterMarkersFromStory({ analysis = null, transcript = null, signal = null, historyAlreadyGrouped = false } = {}) {
        const state = this.store;
        const transcriptPayload = transcript || ContentAnalyzer._buildTranscriptPayload(state);
        if (!String(transcriptPayload?.text || '').trim()) {
            return { success: true, skipped: true, chaptersCreated: 0, message: 'No transcript is available for chapter markers.' };
        }
        const timestampedWordCount = (state.captions || []).filter(word =>
            Number.isFinite(Number(word?.start)) && Number.isFinite(Number(word?.end)) && Number(word.end) > Number(word.start)
        ).length;

        // A transcript too thin to outline is refused BEFORE the model call:
        // the analysis counts as an AI operation and would be thrown away.
        const transcriptText = String(transcriptPayload.text).trim();
        if (!analysis && (timestampedWordCount < 20 || transcriptText.length < 100
            || transcriptText.split(/\s+/).length < 20)) {
            return { success: true, skipped: true, chaptersCreated: 0, message: 'Transcript is too short for reliable chapter markers.' };
        }
        const result = analysis || await ContentAnalyzer.analyze({ signal });
        if (!result?.success || result.localFallback) {
            return { success: true, skipped: true, chaptersCreated: 0, message: 'Story intelligence did not return a grounded chapter outline.' };
        }
        const sections = Array.isArray(result.structure?.sections) ? result.structure.sections : [];
        const duration = Number(state.duration) || (state.tracks || []).reduce((max, track) =>
            Math.max(max, ...(track.clips || []).map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0))), 0);
        if (!hasSufficientChapterEvidence(transcriptPayload, sections, duration, timestampedWordCount)) {
            return { success: true, skipped: true, chaptersCreated: 0, message: 'Transcript/story intelligence is not detailed enough to create reliable chapter markers.' };
        }
        if (signal?.aborted) return { success: false, skipped: true, chaptersCreated: 0, message: 'Chapter marker refresh was cancelled.' };

        const existingGenerated = (state.tracks || []).flatMap(track =>
            (track.clips || [])
                .filter(clip => clip.isChapter && (
                    clip.chapterSource === 'story-intelligence'
                    || (track.name === 'Chapters' && !clip.chapterSource)
                ))
                .map(clip => ({ trackId: track.id, clipId: clip.id }))
        );
        let track = (state.tracks || []).find(candidate =>
            (candidate.clips || []).some(clip => clip.isChapter && clip.chapterSource === 'story-intelligence')
        ) || (state.tracks || []).find(candidate => candidate.name === 'Chapters' && candidate.type === 'video');
        let openedGroup = false;
        if (!historyAlreadyGrouped && typeof state.beginHistoryGroup === 'function') {
            state.beginHistoryGroup();
            openedGroup = true;
        }
        try {
            for (const marker of existingGenerated) state.removeClip(marker.trackId, marker.clipId, { skipHistory: true, only: true });
            if (!track) {
                const trackId = state.addTrack('video', { skipHistory: true });
                state.renameTrack(trackId, 'Chapters');
                track = (this.store.tracks || []).find(candidate => candidate.id === trackId);
            }
            const trackId = track?.id;
            if (!trackId) return { success: false, skipped: true, chaptersCreated: 0, message: 'Could not create a Chapters track.' };
            const payloads = buildChapterMarkerPayloads(sections, duration);
            // Remember which source moment each marker points at, so later
            // edits reposition it without asking the model again.
            const tracksNow = this.store.tracks;
            for (const payload of payloads) {
                const anchor = chapterAnchorAt(tracksNow, payload.start);
                if (anchor) payload.metadata = { chapterAnchor: anchor };
            }
            for (const payload of payloads) state.addClip(trackId, payload, { skipHistory: true });
            return {
                success: true,
                skipped: false,
                chaptersCreated: payloads.length,
                message: `${payloads.length} chapter marker(s) refreshed from transcript story intelligence.`,
            };
        } finally {
            if (openedGroup) state.endHistoryGroup?.();
        }
    }

    /**
     * Generate a LongFormEditPlanner plan from cached ContentAnalyzer result
     * and execute all steps immediately.
     *
     * FIX: Previously returned requiresApproval: true and the inner plan, but
     *      nothing in EditJobManager or WorkflowController consumed that flag —
     *      so the video was always left unchanged. Now the sub-plan is compiled
     *      and executed directly here.
     */
    async longFormEdit({ editMode, platform, targetDuration, captionBrief = null, visualBrief = null } = {}, signal = null) {
        console.log('[VideoEditorTools] Building LongFormEditPlanner plan...');

        // Get or run content analysis — pass signal so the backend fetch is
        // cancelled if the outer 120 s tool timeout fires.
        let analysis = ContentAnalyzer.getCachedAnalysis();
        if (!analysis?.success) {
            console.log('[VideoEditorTools] No cached analysis. Running ContentAnalyzer first...');
            analysis = await ContentAnalyzer.analyze({ platform, targetDuration, signal });
        }

        // Bail out immediately if the caller timed out while we were analysing.
        if (signal?.aborted) {
            return { success: false, message: 'Cancelled (timed out during content analysis).' };
        }

        if (!analysis?.success) {
            return {
                success: false,
                message: `Content analysis failed: ${analysis?.error || 'unknown error'}`,
            };
        }

        // Override editMode if specified
        if (editMode) {
            analysis = { ...analysis, editMode };
        }

        // Generate the atomic step plan
        // R124: captionBrief threaded from IntentParser's validateAndNormalize
        // (via CaptionBriefParser) through EditPlanner → CommandCompiler → here.
        const plan = LongFormEditPlanner.generatePlan(analysis, { platform, targetDuration, captionBrief, visualBrief });

        if (!plan || plan.error) {
            return {
                success: false,
                message: plan?.error || 'Complete edit plan generation failed.',
                editPlan: plan,
            };
        }

        if (!plan.steps || plan.steps.length === 0) {
            return {
                success: true,
                message: '✓ No steps to execute for this edit mode.',
                editPlan: plan,
            };
        }

        console.log(`[VideoEditorTools] Executing complete edit plan: ${plan.step_count} steps`);

        // Dynamically import to avoid circular dependency issues at module load time
        const { CommandCompiler } = await import('./CommandCompiler.js');
        const { executeVerifiedEdit } = await import('./executeVerifiedEdit.js');

        const compileResult = CommandCompiler.compile(plan, useTimelineStore.getState());

        if (!compileResult.success && compileResult.commands.length === 0) {
            return {
                success: false,
                message: compileResult.error || 'Could not compile complete edit commands.',
                editPlan: plan,
            };
        }

        // Guard again — compilation can be slow on large plans.
        if (signal?.aborted) {
            return { success: false, message: 'Cancelled (timed out during plan compilation).' };
        }

        console.log(`[VideoEditorTools] Compiled ${compileResult.commands.length} commands — executing...`);

        // Pass signal into the inner execution so its poller is cancelled when
        // the outer 120 s timeout fires — prevents ghost _applySegmentsToTimeline
        // calls on an already-abandoned job.
        const verifiedEdit = await executeVerifiedEdit(compileResult.commands, plan, { signal });
        const executionResult = verifiedEdit.execution || { success: false, error: verifiedEdit.error, results: verifiedEdit.results || [] };

        // R131 — "the brain loses the flow after each task done": a failed
        // long-form edit used to vanish completely — nothing recorded which
        // steps never applied, so "continue" had nothing to continue. On
        // success, clear any earlier failure for this project (a user who
        // redid the whole edit manually shouldn't have a stale "continue"
        // offer sitting around); on failure, save exactly the commands that
        // never successfully ran so resumeFailedJob() can hand them straight
        // back to the execution engine without re-planning from scratch.
        const state = this.store;
        if (verifiedEdit.success) {
            clearResumableJob(state.projectId);
        } else {
            const remaining = remainingCommandsFrom(compileResult.commands, executionResult.results);
            saveResumableJob({
                projectId: state.projectId,
                planId: plan.plan_id,
                remainingCommands: remaining,
                failedMessage: executionResult.error,
                totalSteps: plan.step_count,
            });
        }

        return {
            success: verifiedEdit.success,
            message: verifiedEdit.success
                ? `✓ Complete edit applied — ${plan.step_count} steps completed.${formatTimelineCutReview(verifiedEdit.editReview)}`
                : `Complete edit failed verification: ${verifiedEdit.error || executionResult.error} — review the partial result before continuing.`,
            editPlan: plan,
            results: executionResult.results,
            ...(verifiedEdit.editReview ? { editReview: verifiedEdit.editReview } : {}),
            ...(verifiedEdit.validation ? { validation: verifiedEdit.validation } : {}),
            ...(verifiedEdit.partialResult ? { partialResult: true } : {}),
        };
    }

    /**
     * R131 — "continue" / "try again" / "resume the edit". Hands the exact
     * remaining compiled commands from the last failed/incomplete job
     * straight back to MediaExecutionEngine — no re-analysis, no
     * re-planning, no re-running of whatever already succeeded. If this
     * attempt still doesn't fully clear, the newly-remaining subset is
     * saved again so the user can say "continue" a second time.
     *
     * Known limitation (first slice, documented rather than engineered
     * around): the saved commands reference clip/track ids from the
     * timeline state at the time of the original failure. If the user
     * undid or otherwise changed the timeline before asking to continue,
     * some commands may now target something that moved or no longer
     * exists — the same risk as manually re-running any edit after
     * changing your mind about part of it in between.
     */
    async resumeFailedJob() {
        try {
            const state = this.store;
            const record = getResumableJob(state.projectId);
            if (!record) {
                return {
                    success: false,
                    message: 'There is nothing to continue — the last complete edit either finished successfully or nothing was recorded.',
                };
            }

            const { executeVerifiedEdit } = await import('./executeVerifiedEdit.js');
            const verifiedEdit = await executeVerifiedEdit(record.remainingCommands, {
                plan_id: record.planId,
                operation: 'resume_failed_job',
                steps: [],
            });
            const executionResult = verifiedEdit.execution || { success: false, error: verifiedEdit.error, results: verifiedEdit.results || [] };

            if (verifiedEdit.success) {
                clearResumableJob(state.projectId);
                return {
                    success: true,
                    message: `✓ Continued and finished the edit — ${record.remainingCommands.length} remaining step(s) applied.`,
                };
            }

            const stillRemaining = remainingCommandsFrom(record.remainingCommands, executionResult.results);
            if (stillRemaining.length === 0) {
                // Everything reported ran, but verifyExecution still failed the
                // job for some other reason — nothing concrete left to retry.
                clearResumableJob(state.projectId);
                return { success: false, message: `Still couldn't finish: ${executionResult.error}` };
            }
            saveResumableJob({
                projectId: state.projectId,
                planId: record.planId,
                remainingCommands: stillRemaining,
                failedMessage: executionResult.error,
                totalSteps: record.totalSteps,
            });
            return {
                success: false,
                message: `Still couldn't finish: ${executionResult.error} — ${stillRemaining.length} step(s) remain. Say "continue" again once that's fixed.`,
            };
        } catch (error) {
            console.error('[VideoEditorTools] resumeFailedJob error:', error);
            return { success: false, message: `Could not continue the edit: ${error.message}` };
        }
    }

    /**
     * Find the best hook from the cached content analysis.
     */
    async findHook() {
        let analysis = ContentAnalyzer.getCachedAnalysis();
        if (!analysis?.structure) {
            console.log('[VideoEditorTools] No cached analysis. Running ContentAnalyzer first...');
            analysis = await ContentAnalyzer.analyze();
        }

        const hook = analysis?.structure?.hookCandidate || analysis?.structure?.hook || null;

        // On the offline fallback path, `hookCandidate` is not a hook the model
        // picked — _localAnalysis() hardcodes it to the first 25 s of clip 0.
        // Announcing "Hook found at 0s–25s" for that is a confident-sounding
        // statement about an analysis that never ran.
        if (hook && analysis?.localFallback) {
            this.store.seek(hook.start);
            return {
                success: false,
                message:
                    `Couldn't analyse the content for a hook — the AI service was unreachable. ` +
                    `Playhead moved to the start of the first clip. ` +
                    `Generate captions first, then try again.`,
                hookCandidate: null,
            };
        }

        if (hook) {
            this.store.seek(hook.start);

            // Extract the hook segment onto a new Highlights track too — see
            // the module-level comment above findCoveringClipBySourceTime for
            // why. Reuses the exact same helpers identifyQuotableMoments uses
            // so both phrasings produce the identical real timeline edit.
            const state = this.store;
            const videoTracks = state.tracks.filter(t => t.type === 'video');
            const allClips = [];
            videoTracks.forEach(t => allClips.push(...t.clips));

            const baseClip = findCoveringClipBySourceTime(allClips, hook.start) || allClips[0] || null;
            let highlightClipId = null;

            if (baseClip) {
                const highlightsTrackId = state.addTrack('video');
                const label = `${Math.floor(hook.start / 60)}m${String(Math.floor(hook.start % 60)).padStart(2, '0')}s`;
                const payload = buildHighlightClipPayload(baseClip, hook.start, hook.end, `Hook (${label})`);
                highlightClipId = payload.id;
                state.addClip(highlightsTrackId, payload);
            }

            return {
                success: true,
                message: highlightClipId
                    ? `Hook found at ${hook.start.toFixed(0)}s–${hook.end.toFixed(0)}s — extracted onto a new Highlights track.`
                    : `Hook found at ${hook.start.toFixed(0)}s–${hook.end.toFixed(0)}s`,
                hookCandidate: hook,
                clipId: highlightClipId,
            };
        }

        return {
            success: false,
            message: 'No hook candidate found even after analysis.',
            hookCandidate: null,
        };
    }

    /**
     * Matches b-roll from the media BIN — video clips AND still images
     * alike, whether or not already dragged onto a track — to moments in the
     * spoken dialogue, using each one's stored visual content profile
     * (VisualAnalyzer) against word-level transcript timestamps, and is aware
     * of real chapter-marker boundaries (R77) so a match landing right at a
     * topic change gets treated as a TRANSITION cut rather than just
     * mid-sentence illustration. Places each match as a full-frame overlay
     * clip (the 'overlay' track already composites above the base track in
     * both preview and export, per R59/R60) at that exact moment — audio
     * keeps rolling from the base clip underneath while the b-roll visually
     * takes over, the standard documentary "cutaway" shape. Also places a
     * short text title card at each real chapter boundary, reusing the
     * chapter's own label — chapter markers themselves render nothing on
     * screen (R77: purely structural), so this is what actually shows a
     * transition to the next topic, the text half of "illustrate or
     * transition to a different topic/chapter".
     *
     * Deliberately does NOT call a new LLM — the matching is pure keyword
     * overlap between the transcript and data already computed by the
     * upload-time VisualAnalyzer pass (video AND, as of this feature, still
     * images — see MediaIntelligencePipeline.analyzeImageAsset()), fetched
     * fresh here since nothing client-side stores it (GET /api/brain/
     * broll-profiles is the missing read path this needed). The title cards
     * reuse the chapter labels the same GPT-4o/heuristic structure pass
     * already produced — no new generation of any kind.
     */
    async placeContextualBroll(args = {}, signal = null) {
        try {
            const state = this.store;
            const autoMode = Boolean(currentAutoRunId());
            const selectedRange = args.targetRange || state.selectedTimelineRange;
            const targetStart = Number(selectedRange?.start);
            const targetEnd = Number(selectedRange?.end);
            const hasTargetRange = Number.isFinite(targetStart) && Number.isFinite(targetEnd) && targetEnd > targetStart;
            const allWords = state.captions;
            const words = wordsInTimelineRange(allWords, hasTargetRange ? { start: targetStart, end: targetEnd } : null);

            if (!Array.isArray(words) || words.length === 0) {
                return {
                    success: false,
                    message: hasTargetRange
                        ? 'No transcript words fall inside the selected range, so I could not match b-roll to that part.'
                        : 'No transcript found — generate captions first, then try matching b-roll again.',
                    placements: [],
                };
            }

            const projectId = state.projectId || null;
            let profiles = [];
            // Local asset matching is optional. Auto mode still searches the
            // user's media bin, but never substitutes provider stock footage
            // if analysis is unavailable or no local match exists.
            if (projectId) {
                try {
                    const response = await authFetch(`/api/brain/broll-profiles?projectId=${encodeURIComponent(projectId)}`, { signal });
                    if (response.ok) profiles = (await response.json())?.profiles || [];
                    else console.warn(`[VideoEditorTools] b-roll profiles unavailable (${response.status})`);
                } catch (profileError) {
                    if (signal?.aborted) throw profileError;
                    console.warn('[VideoEditorTools] b-roll profile lookup failed:', profileError.message);
                }
            }

            // Checked against the media BIN, not the timeline — see
            // buildBrollCandidates' doc comment. A match can now be an asset
            // the user imported but never dragged onto a track yet.
            // Recipes and generic contextual matches use footage already in
            // the project, never stock assets (even if a stock search result
            // was previously added to the bin). Stock needs its own explicit
            // approval path in the Assets panel.
            const includeApprovedStock = args.stockApproved === true;
            const candidateAssets = (state.assets || []).filter(asset => includeApprovedStock
                || (!asset?.provider && !asset?.isStock && !asset?.stockProvider && String(asset?.role || '').toLowerCase() !== 'stock'));
            let candidates = buildBrollCandidates(profiles, candidateAssets);
            const preferredAssetIds = new Set((Array.isArray(args.preferredAssetIds) ? args.preferredAssetIds : []).filter(Boolean));
            if (preferredAssetIds.size > 0) {
                const preferred = candidates.filter(candidate => preferredAssetIds.has(candidate.assetId));
                // A visual-profile suggestion is a ranking hint, not a hard
                // dependency: if an asset was removed after analysis, keep the
                // normal transcript matcher available for the remaining bin.
                if (preferred.length > 0) candidates = preferred;
            }
            const chapterBoundaries = extractChapterBoundaries(state.tracks).filter(t =>
                !hasTargetRange || (t >= targetStart && t <= targetEnd)
            );

            // An explicitly approved stock call may continue with no local candidates.
            if (candidates.length === 0 && args.stockApproved !== true) {
                return {
                    success: true,
                    message: 'No analyzed local b-roll matched the dialogue. I left the timeline unchanged; review stock suggestions in Assets before adding any stock footage.',
                    placements: [],
                    titleCardsCreated: 0,
                };
            }

            // Which of those candidates are already sitting on a track, BEFORE
            // any placement below — used only to report how many were newly
            // pulled in from the bin, not to gate anything.
            const alreadyOnTimeline = new Set();
            (state.tracks || []).forEach(t => (t.clips || []).forEach(c => { if (c?.assetId) alreadyOnTimeline.add(c.assetId); }));
            // R90 (A6): `wordSync` starts each cutaway on the word it
            // illustrates; `events` favours reveal/punchline/emphasis moments;
            // `layout` ('fullscreen' | 'split' | 'pip') frames it (R88 presets).
            // R126: `autoLayout` instead decides a layout PER MATCH via
            // decideAutoLayout() (duration + subject-track availability) —
            // used instead of `layout` when the caller wants automatic
            // variety rather than one fixed preset applied to every cutaway.
            // `layout` wins if both are set, so existing callers are unaffected.
            const baseTrackForLayout = args.autoLayout
                ? (state.tracks || []).find(t => t.type === 'video' && (t.clips || []).length > 0)
                : null;
            const hasSubjectTrackAt = (t) => {
                if (!baseTrackForLayout) return false;
                const covering = (baseTrackForLayout.clips || []).find(c => {
                    const s = Number(c.start) || 0;
                    const e = s + (Number(c.duration) || 0);
                    return t >= s && t < e;
                });
                return !!(covering?.layerMask?.bboxTrack?.length);
            };
            const matches = matchTranscriptToBroll(words, candidates, chapterBoundaries, {
                wordSync: !!args.wordSync,
                events: Array.isArray(args.events) ? args.events : null,
            });

            // A selected interval is an explicit content target. Keep generated
            // cutaways inside it even when a matcher proposes a longer hold.
            let scopedMatches = hasTargetRange ? matches.flatMap(match => {
                const interval = clampToTimelineRange(match.timelineTime, match.duration, { start: targetStart, end: targetEnd }, 0.5);
                return interval ? [{ ...match, timelineTime: interval.start, duration: interval.duration }] : [];
            }) : matches;
            const maxPlacements = Number.isFinite(Number(args.maxPlacements)) && Number(args.maxPlacements) > 0
                ? Math.min(6, Math.floor(Number(args.maxPlacements))) : Infinity;
            scopedMatches = scopedMatches.slice(0, maxPlacements);

            for (const match of scopedMatches) {
                const asset = (state.assets || []).find(a => a.id === match.assetId);
                if (!asset) continue;
                const live = useTimelineStore.getState();
                const matchDuration = Math.min(match.duration, Number(asset.duration) > 0 ? asset.duration : match.duration);
                const interval = clampStockInterval(
                    match.timelineTime,
                    matchDuration,
                    timelineVideoEnd(live),
                    hasTargetRange ? { start: targetStart, end: targetEnd } : null,
                );
                if (!interval) continue;
                // Re-running must not stack a second copy of the same cutaway.
                const dup = (live.tracks || []).some(t => t.type === 'overlay' && (t.clips || []).some(c =>
                    c.assetId === asset.id && Math.abs((Number(c.start) || 0) - interval.start) < 0.5));
                if (dup) continue;
                const trackId = live.addOverlayClip(asset, {
                    start: interval.start,
                    duration: interval.duration,
                    kind: asset.type === 'image' ? 'image' : 'video',
                    x: 50,
                    y: 50,
                    scale: 4,
                });
                const layoutToApply = args.layout
                    || (args.autoLayout ? decideAutoLayout(interval.duration, hasSubjectTrackAt(interval.start)) : null)
                    // Unframed stock video inherits its source dimensions (often
                    // 16:9), so it ignores the project's 9:16/1:1 canvas in the
                    // preview. Fullscreen is the correct default cutaway; the
                    // explicit automatic split/PiP choices still take priority.
                    || 'fullscreen';
                if (layoutToApply && trackId) {
                    const placed = (useTimelineStore.getState().tracks.find(t => t.id === trackId)?.clips || [])
                        .find(c => c.assetId === asset.id && Math.abs((Number(c.start) || 0) - interval.start) < 0.01);
                    if (placed) useTimelineStore.getState().applyLayout(trackId, placed.id, layoutToApply);
                }
            }

            // ── Chapter-transition title cards ──────────────────────────────
            // Text overlay half of "illustrate or transition to a different
            // topic/chapter" — chapter markers (R77) are purely structural and
            // render nothing on screen, so a real chapter transition currently
            // has no on-screen text at all. Idempotent: re-running this command
            // (e.g. after importing more footage) must not stack a second title
            // card on top of one already placed for the same chapter.
            let titleCardsCreated = 0;
            const chapterMarkers = extractChapterMarkers(state.tracks);
            if (chapterMarkers.length > 0) {
                const existingTextClips = [];
                (state.tracks || []).forEach(t => { if (t.type === 'text') existingTextClips.push(...(t.clips || [])); });

                const newMarkers = chapterMarkers.filter(m => !existingTextClips.some(c =>
                    typeof c.start === 'number' &&
                    Math.abs(c.start - m.start) < CHAPTER_TITLE_MATCH_EPSILON_S &&
                    c.content === m.label
                ));

                if (newMarkers.length > 0) {
                    let titleTrackId = (state.tracks || []).find(t => t.type === 'text' && t.name === 'Chapter Titles')?.id || null;
                    if (!titleTrackId) {
                        titleTrackId = state.addTrack('text');
                        state.renameTrack(titleTrackId, 'Chapter Titles');
                    }
                    for (const marker of newMarkers) {
                        state.addClip(titleTrackId, buildChapterTitleCardPayload(marker));
                        titleCardsCreated++;
                    }
                }
            }

            // Fill dialogue moments that local footage did not cover. Before
            // this pass ran only when ZERO local matches existed, so one
            // local cutaway suppressed every Vecteezy result for the rest of
            // the edit.
            const stock = await this._fetchStockBrollFallback(words, chapterBoundaries, signal, scopedMatches, hasTargetRange ? { start: targetStart, end: targetEnd } : null, Number.isFinite(maxPlacements) ? Math.max(0, maxPlacements - scopedMatches.length) : undefined, args.stockApproved === true);
            if (stock.inserted > 0) {
                return {
                    success: true,
                    message: `Placed ${scopedMatches.length} local b-roll cutaway(s) and ${stock.inserted} stock cutaway(s)${hasTargetRange ? ` inside ${targetStart.toFixed(1)}–${targetEnd.toFixed(1)}s` : ''}${stock.provider ? ` from ${stock.provider}` : ''}.`,
                    placements: [...scopedMatches, ...stock.placements],
                    titleCardsCreated,
                    fromStock: stock.inserted,
                    provider: stock.provider,
                };
            }

            if (scopedMatches.length === 0 && titleCardsCreated === 0) {
                return {
                    success: true,
                    message: hasTargetRange
                        ? `No b-roll matched the selected ${targetStart.toFixed(1)}–${targetEnd.toFixed(1)}s segment closely enough, and ${stock.reason || 'no stock footage could be fetched either'} — nothing placed.`
                        : `Found analyzed b-roll but none matched a moment in the dialogue closely enough, and ${stock.reason || 'no stock footage could be fetched either'} — nothing placed.`,
                    placements: [],
                    titleCardsCreated: 0,
                };
            }

            const transitionCount = scopedMatches.filter(m => m.isChapterTransition).length;
            const newlyImportedCount = scopedMatches.filter(m => !alreadyOnTimeline.has(m.assetId)).length;

            const notes = [];
            if (transitionCount > 0) notes.push(`${transitionCount} placed as chapter-transition bridges`);
            if (newlyImportedCount > 0) notes.push(`${newlyImportedCount} pulled in from the media bin`);
            if (titleCardsCreated > 0) notes.push(`${titleCardsCreated} chapter title card(s) added`);
            const notesText = notes.length > 0 ? ` (${notes.join('; ')})` : '';

            return {
                success: true,
                message: `✓ Placed ${scopedMatches.length} b-roll cutaway(s) matched to the dialogue${hasTargetRange ? ` inside ${targetStart.toFixed(1)}–${targetEnd.toFixed(1)}s` : ''}${notesText}.`,
                placements: scopedMatches,
                titleCardsCreated,
            };
        } catch (error) {
            console.error('[VideoEditorTools] placeContextualBroll error:', error);
            return { success: false, message: `Failed to place contextual b-roll: ${error.message}`, placements: [], titleCardsCreated: 0 };
        }
    }

    /**
     * Stock-footage fill for placeContextualBroll: pull context-aware
     * suggestions from the configured provider (Vecteezy or Pexels) — the
     * exact pass services/BrollSuggesterService.js runs for the Asset
     * Panel's "Suggest b-roll" button (POST /api/stock/suggest-broll) — and
     * place them directly, the same way AssetPanel.handleApproveBrollSuggestion
     * does when a person clicks Approve on a suggestion card. It is called by
     * explicit b-roll actions, style recipes, and complete-build plans; those
     * edit flows already apply automatically, so these contextual suggestions
     * are inserted directly instead of waiting for a separate approval click.
     *
     * Never throws: a missing API key, a 503 from the backend, or zero
     * results all just mean "nothing to place from stock either" — the
     * caller still reports the real reason placement failed.
     *
     * @param {Array} words transcript words (state.captions)
     * @param {Array<number>} chapterBoundaries
     * @param {AbortSignal|null} signal
     * @param {Array<Object>} [existingPlacements] local cutaways to avoid overlapping
     * @param {{start:number,end:number}|null} [targetRange] clamp placements to this timeline segment
     * @returns {Promise<{inserted:number, placements:Array, provider?:string, reason?:string}>}
     */
    async _fetchStockBrollFallback(words, chapterBoundaries, signal = null, existingPlacements = [], targetRange = null, maxSuggestions = 6, stockApproved = false) {
        // Stock is never inserted by an automatic recipe or an implicit
        // contextual match. The Asset panel proposal cards are the approval
        // surface; this path is retained only for an explicitly approved call.
        if (!stockApproved) {
            return { inserted: 0, placements: [], reason: 'stock footage needs explicit approval in the Assets panel' };
        }
        if (currentAutoRunId()) {
            return { inserted: 0, placements: [], reason: 'stock media is disabled in Auto mode; only project footage is used' };
        }
        try {
            const response = await authFetch('/api/stock/suggest-broll', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ words, chapters: chapterBoundaries, maxSuggestions: Math.max(0, Math.min(6, Number(maxSuggestions) || 0)) }),
                signal,
            });
            if (!response.ok) {
                if (response.status === 402) return { inserted: 0, placements: [], reason: 'stock footage is available on Creator and Pro plans' };
                if (response.status === 503) return { inserted: 0, placements: [], reason: 'stock footage search is not configured' };
                const errText = await response.text().catch(() => '');
                return { inserted: 0, placements: [], reason: `stock footage search failed (${errText || response.status})` };
            }
            const { suggestions = [], provider: responseProvider = null } = await response.json();
            if (suggestions.length === 0) {
                return { inserted: 0, placements: [], reason: 'no matching stock footage was found' };
            }

            const placements = [];
            for (const suggestion of suggestions.slice(0, Math.max(0, Number(maxSuggestions) || 0))) {
                const asset = suggestion.asset;
                if (!isLicensedPlayableStock(asset)) continue;
                const live = useTimelineStore.getState();
                const proposedStart = Math.max(0, Number(suggestion.timelineTime) || 0);
                const proposedDuration = Number(suggestion.duration) > 0 ? Number(suggestion.duration) : Number(asset.duration) || 3.5;
                const interval = clampStockInterval(proposedStart, proposedDuration, timelineVideoEnd(live), targetRange);
                if (!interval) continue;
                const { start, duration } = interval;
                const end = start + duration;
                const overlaps = (otherStart, otherDuration) => {
                    const otherAt = Number(otherStart) || 0;
                    const otherEnd = otherAt + (Number(otherDuration) || 0);
                    return start < otherEnd && end > otherAt;
                };
                if ((existingPlacements || []).some(p => overlaps(p.timelineTime, p.duration))) continue;
                const alreadyPlaced = (live.tracks || []).some(t => t.type === 'overlay' && (t.clips || []).some(c =>
                    c.type === 'video' && overlaps(c.start, c.duration)));
                if (alreadyPlaced) continue;
                const exists = (live.assets || []).some(a => a.id === asset.id);
                if (!exists) live.addAssets?.([asset]);
                const trackId = live.addOverlayClip(asset, {
                    scale: 4, x: 50, y: 50,
                    start,
                    duration,
                    kind: 'video',
                    transitions: suggestion.transitions,
                    behindSubject: suggestion.speakerLayout === 'behind_speaker',
                });
                if (trackId) {
                    const placed = (useTimelineStore.getState().tracks.find(t => t.id === trackId)?.clips || [])
                        .find(c => c.assetId === asset.id && Math.abs((Number(c.start) || 0) - start) < 0.01);
                    if (placed) useTimelineStore.getState().applyLayout(trackId, placed.id, 'fullscreen');
                }
                if (trackId) placements.push({
                    assetId: asset.id,
                    timelineTime: start,
                    duration,
                    source: asset.provider || responseProvider || 'stock',
                });
            }
            return {
                inserted: placements.length,
                placements,
                provider: placements[0]?.source || responseProvider || null,
                reason: placements.length ? undefined : 'stock suggestions overlapped with existing cutaways',
            };
        } catch (error) {
            console.error('[VideoEditorTools] stock b-roll fallback error:', error);
            return { inserted: 0, placements: [], reason: `stock footage search failed (${error.message})` };
        }
    }

    /** Locate visible targets in timestamped frame samples and mark their timeline ranges for review. */
    async locateVisualTargets({ query, assetId } = {}, signal = null) {
        const targetQuery = String(query || '').trim();
        if (!targetQuery) return { success: false, message: 'Describe the visible object, person, or event to find.' };
        const state = this.store;
        const isVideoType = type => !type || /^video(?:\/|$)/i.test(String(type));
        const binVideoAssets = (state.assets || []).filter(asset =>
            asset?.id && isVideoType(asset.type) && !asset.isProxying && asset.uploadPhase !== 'uploading'
        );
        const timelineAssetIds = [...new Set((state.tracks || [])
            .filter(t => t.type === 'video' || t.type === 'overlay')
            .flatMap(t => (t.clips || []).map(c => c.assetId).filter(Boolean)))];
        const assetIds = assetId
            ? [assetId]
            : [...new Set([...binVideoAssets.map(asset => asset.id), ...timelineAssetIds])];
        if (assetIds.length === 0) return { success: false, message: 'Add a video to the media bin before searching its visual content.' };

        const selectedRange = state.selectedTimelineRange;
        const searchableAssetIds = assetIds;
        const results = [];
        const failures = [];
        // Bound concurrent analysis work, but scan the complete bin. A fixed
        // first-N slice silently hid later rushes from ROKA's edit decisions.
        const batchSize = 6;
        for (let offset = 0; offset < searchableAssetIds.length; offset += batchSize) {
            const batch = searchableAssetIds.slice(offset, offset + batchSize);
            const jobs = await Promise.all(batch.map(async id => {
                const asset = (state.assets || []).find(a => a.id === id);
                if (!isVideoType(asset?.type)) return null;
                try {
                    const response = await authFetch('/api/brain/locate-target', {
                        method: 'POST',
                        body: JSON.stringify({ assetId: id, query: targetQuery }),
                        signal,
                    });
                    if (!response.ok) {
                        const details = await response.json().catch(() => ({}));
                        throw new Error(details.error || `Could not start visual search (${response.status}).`);
                    }
                    const { jobId } = await response.json();
                    return { asset, jobId };
                } catch (error) {
                    if (signal?.aborted) throw error;
                    failures.push({ assetId: id, assetName: asset?.name || null, error: error.message });
                    return null;
                }
            }));
            const batchResults = await Promise.all(jobs.filter(Boolean).map(async ({ asset, jobId }) => {
                try {
                    const result = await pollJobResult(jobId, signal, 600_000);
                    return { assetId: asset?.id || null, assetName: asset?.name || null, ...(result || {}) };
                } catch (error) {
                    if (signal?.aborted) throw error;
                    failures.push({ assetId: asset?.id || null, assetName: asset?.name || null, error: error.message });
                    return null;
                }
            }));
            results.push(...batchResults.filter(Boolean));
        }
        const sourceFindings = results.flatMap(result => (result.ranges || []).map(hit => ({
            ...hit,
            assetId: result.assetId,
            assetName: result.assetName,
            label: targetQuery,
        })));
        const timelineFindings = [];
        const assetFindings = [];
        sourceFindings.forEach((finding, index) => {
            const placements = mapFindingsToTimeline([finding], state.tracks);
            if (placements.length) {
                placements.forEach((hit, placementIndex) => timelineFindings.push({
                    ...hit,
                    id: `${hit.assetId}-${hit.clipId}-${index}-${placementIndex}`,
                    query: targetQuery,
                    reviewRequired: true,
                }));
            } else {
                assetFindings.push({
                    ...finding,
                    id: `asset-${finding.assetId}-${index}`,
                    query: targetQuery,
                    reviewRequired: true,
                });
            }
        });
        if (selectedRange?.end > selectedRange?.start) {
            const scopedTimelineFindings = timelineFindings.filter(hit =>
                hit.timelineStart < selectedRange.end && hit.timelineEnd > selectedRange.start
            );
            useTimelineStore.getState().setTargetFindings(scopedTimelineFindings);
        } else {
            useTimelineStore.getState().setTargetFindings(timelineFindings);
        }
        useTimelineStore.getState().setAssetTargetFindings(assetFindings);

        const allCandidates = [
            ...timelineFindings.map(hit => ({
                id: hit.id, assetId: hit.assetId, assetName: hit.assetName,
                start: hit.timelineStart, end: hit.timelineEnd, timebase: 'timeline',
                confidence: hit.confidence, evidence: hit.evidence,
            })),
            ...assetFindings.map(hit => ({
                id: hit.id, assetId: hit.assetId, assetName: hit.assetName,
                start: hit.sourceStart, end: hit.sourceEnd, timebase: 'source',
                confidence: hit.confidence, evidence: hit.evidence,
            })),
        ];
        const metadataSearch = this.searchUploadedAssets({ query: targetQuery, limit: 10 });
        const metadataMatches = metadataSearch?.success === true
            ? (metadataSearch.details?.results || []).map(asset => ({
                id: asset.id, name: asset.name, type: asset.type, role: asset.role,
                analysisStatus: asset.analysisStatus, matchConfidence: asset.matchConfidence,
                evidence: asset.evidence, matchedTerms: asset.matchedTerms,
            }))
            : [];
        const describeTime = seconds => {
            const value = Math.max(0, Number(seconds) || 0);
            const minutes = Math.floor(value / 60);
            return `${String(minutes).padStart(2, '0')}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
        };
        const summary = allCandidates.slice(0, 8).map(hit =>
            `${hit.assetName || hit.assetId} at ${describeTime(hit.start)}${hit.timebase === 'timeline' ? '' : ' (source)'}`
        );
        const metadataSummary = metadataMatches.slice(0, 6).map(asset =>
            `“${asset.name}”${asset.evidence ? ` (${asset.evidence.slice(0, 100)})` : ''}`
        );

        return {
            success: results.length > 0 || metadataMatches.length > 0,
            message: allCandidates.length || metadataMatches.length
                ? `${allCandidates.length ? `Found ${allCandidates.length} timestamped candidate moment(s) for “${targetQuery}”${summary.length ? `: ${summary.join('; ')}` : ''}.` : `No confident timestamped video moments were found for “${targetQuery}”.`}${metadataSummary.length ? ` Saved analysis also matches these asset(s): ${metadataSummary.join('; ')}.` : ''}${assetFindings.length ? ' Unplaced video matches are marked on their media-bin cards.' : ''}${timelineFindings.length ? ' Timeline matches are highlighted for review.' : ''}${failures.length ? ` ${failures.length} video asset(s) could not be analyzed.` : ''}`
                : failures.length === results.length
                    ? `Visual search could not analyze any of the ${searchableAssetIds.length} video assets.`
                    : `No confident visual matches for “${targetQuery}” were found in the sampled frames.${failures.length ? ` ${failures.length} asset(s) could not be analyzed.` : ''}`,
            details: {
                query: targetQuery,
                scannedAssets: results.map(r => ({ id: r.assetId, name: r.assetName, sampleInterval: r.sampleInterval })),
                candidates: allCandidates,
                metadataMatches,
                note: 'Frame-sampled matches are suggestions. Review the highlighted ranges before applying edits.',
                scannedAssetCount: results.length,
                requestedAssetCount: searchableAssetIds.length,
                ...(failures.length ? { failures } : {}),
            },
        };
    }

    async applyTargetRanges({ targetIds = null, operation, confirmed = false } = {}) {
        if (confirmed !== true) return { success: false, message: 'Review the highlighted ranges and confirm before I apply this edit.' };
        const state = useTimelineStore.getState();
        const wanted = Array.isArray(targetIds) && targetIds.length ? new Set(targetIds) : null;
        const findings = (state.targetFindings || []).filter(hit => !wanted || wanted.has(hit.id));
        if (findings.length === 0) return { success: false, message: 'There are no reviewed visual target ranges to apply. Find targets first, then select the candidate ranges.' };

        if (operation === 'cut') {
            const cutCount = state.cutTimelineRanges(findings.map(hit => [hit.timelineStart, hit.timelineEnd]));
            if (!cutCount) return { success: false, message: 'The selected target ranges no longer overlap editable video clips.' };
            const removedIds = new Set(findings.map(hit => hit.id));
            useTimelineStore.getState().setTargetFindings((state.targetFindings || []).filter(hit => !removedIds.has(hit.id)));
            return { success: true, message: `Cut ${cutCount} reviewed target range(s) in one undoable edit.`, details: { cutCount } };
        }

        if (operation === 'broll') {
            const placements = [];
            for (const hit of findings) {
                const result = await this.placeContextualBroll({
                    targetRange: { start: hit.timelineStart, end: hit.timelineEnd },
                    wordSync: true,
                });
                if (result?.placements?.length) placements.push(...result.placements);
            }
            return {
                success: placements.length > 0,
                message: placements.length
                    ? `Added ${placements.length} contextual B-roll cutaway(s) inside the reviewed target ranges.`
                    : 'No contextual B-roll matched those reviewed ranges closely enough.',
                details: { placements },
            };
        }
        return { success: false, message: 'Choose a supported target operation: cut or broll.' };
    }

    /**
     * "find stock footage of X" — fetches directly from the configured stock
     * provider (Vecteezy when enabled, otherwise Pexels; not matched
     * against existing dialogue/moments; see placeContextualBroll for that)
     * and drops the top result on a B-Roll track at the playhead.
     * @param {{query?: string}} args
     * @param {AbortSignal|null} signal
     */
    async fetchStockBroll({ query } = {}, signal = null) {
        if (currentAutoRunId()) {
            return { success: false, message: 'Stock footage is disabled in Auto mode. Add footage to the project media bin to use it in an automatic edit.' };
        }
        const q = String(query || '').trim();
        if (!q) return { success: false, message: 'No search query given for stock footage.' };

        const state = this.store;
        try {
            const params = new URLSearchParams({ query: q, type: 'video', page: '1', perPage: '5' });
            const response = await authFetch(`/api/stock/search?${params.toString()}`, { signal });
            if (!response.ok) {
                if (response.status === 402) {
                    const { EventBus, EVENT_TYPES } = await import('./EventBus.js');
                    EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, {
                        reason: 'paid_feature',
                        feature: 'stock',
                        message: 'Stock footage is available on Creator and Pro plans.',
                        upgradeRequired: 'creator',
                    });
                    return { success: false, message: 'Stock footage is available on Creator and Pro plans. Please upgrade to unlock.' };
                }
                if (response.status === 503) {
                    return { success: false, message: 'Stock footage search is not configured on the server.' };
                }
                const errText = await response.text().catch(() => '');
                return { success: false, message: `Stock footage search failed: ${errText || response.status}` };
            }
            const data = await response.json();
            const results = data?.results || [];
            if (results.length === 0) {
                return { success: false, message: `No stock footage found for "${q}". Try a broader or different search term.` };
            }

            const asset = results[0];
            const exists = (state.assets || []).some(a => a.id === asset.id);
            if (!exists) state.addAssets?.([asset]);

            const selectedRange = state.selectedTimelineRange;
            const hasTargetRange = Number.isFinite(Number(selectedRange?.start))
                && Number.isFinite(Number(selectedRange?.end))
                && Number(selectedRange.end) > Number(selectedRange.start);
            const interval = clampToTimelineRange(
                hasTargetRange ? Number(selectedRange.start) : (Number(state.currentTime) || 0),
                Number(asset.duration) || 4,
                hasTargetRange ? selectedRange : null,
                0.5,
            );
            if (!interval) {
                return { success: false, message: 'The selected range is too short for this stock clip.' };
            }

            const trackId = state.addOverlayClip(asset, {
                scale: 4, x: 50, y: 50,
                start: interval.start,
                duration: interval.duration,
                kind: 'video',
            });
            if (trackId) {
                const placed = (useTimelineStore.getState().tracks.find(t => t.id === trackId)?.clips || [])
                    .find(c => c.assetId === asset.id && Math.abs((Number(c.start) || 0) - interval.start) < 0.01);
                if (placed) useTimelineStore.getState().applyLayout(trackId, placed.id, 'fullscreen');
            }

            const providerLabel = (asset.provider === 'vecteezy' || data?.provider === 'vecteezy') ? 'Vecteezy' : 'Pexels';
            const creditLabel = asset.attribution?.photographer || asset.photographer || asset.user?.name || `${providerLabel} Contributor`;

            return {
                success: !!trackId,
                message: trackId
                    ? `✓ Added stock footage for "${q}" (${providerLabel}, credit: ${creditLabel})${hasTargetRange ? ` to ${interval.start.toFixed(1)}–${(interval.start + interval.duration).toFixed(1)}s` : ''}.`
                    : `Found stock footage for "${q}" but could not place it on a track.`,
                details: { query: q, assetId: asset.id, provider: asset.provider || data?.provider || 'vecteezy', ...(hasTargetRange ? { timelineRange: [interval.start, interval.start + interval.duration] } : {}) },
            };
        } catch (error) {
            console.error('[VideoEditorTools] fetchStockBroll error:', error);
            return { success: false, message: `Failed to fetch stock footage: ${error.message}` };
        }
    }

    /**
     * Remove repetitive / low-value segments from the timeline.
     */
    async removeRepetition({ importance_threshold = 0.3 } = {}) {
        let analysis = ContentAnalyzer.getCachedAnalysis();
        if (!analysis?.segments) {
            console.log('[VideoEditorTools] No cached analysis. Running ContentAnalyzer first...');
            analysis = await ContentAnalyzer.analyze();
        }

        if (!analysis?.segments) {
            return { success: false, message: 'Content analysis failed. Cannot remove repetition.' };
        }

        // LEGACY PATH. EditPlanner.planRemoveRepetition now routes "remove
        // repetition" to `remove_repeated_takes` (embedding similarity +
        // GPT-4o arbitration via /api/ai/detect-repeated-takes), which operates
        // on transcript spans and can re-segment a single clip. This function
        // remains only for older plans and direct tool calls.
        //
        // It cannot work on _localAnalysis() output: that fallback hardcodes
        // EVERY segment to `importance_score: 0.5, type: VALUE`, so the filter
        // below matches nothing, 100% of the time. It used to return
        // `success: true` with "Removed 0 low-value segment(s)" — a command
        // reporting completion over a completely untouched timeline, which is
        // exactly how a user concludes the product doesn't work.
        if (analysis.localFallback) {
            return {
                success: false,
                message:
                    'Repetition removal needs a real content analysis, but the AI service was unreachable ' +
                    '(the offline fallback has no importance scores to work from). ' +
                    'Generate captions first, then try again.',
                removedCount: 0,
            };
        }

        const lowValueSegs = analysis.segments.filter(
            s => s.importance_score < importance_threshold || s.type === 'filler'
        );

        if (lowValueSegs.length === 0) {
            return {
                success: false,
                message: `Nothing scored below the ${importance_threshold} importance threshold — no segments were removed.`,
                removedCount: 0,
            };
        }

        let removedCount = 0;
        for (const seg of lowValueSegs) {
            try {
                this.cutSegment({ start: seg.start, end: seg.end });
                removedCount++;
            } catch (e) {
                console.warn(`[VideoEditorTools] Could not cut segment ${seg.start}–${seg.end}:`, e.message);
            }
        }

        // Every cut threw. The timeline is unchanged — say so.
        if (removedCount === 0) {
            return {
                success: false,
                message: `Found ${lowValueSegs.length} low-value segment(s) but none could be cut — the timeline is unchanged.`,
                removedCount: 0,
            };
        }

        return {
            success: true,
            message: `Removed ${removedCount} low-value segment(s).`,
            removedCount,
        };
    }

    /**
     * Move a clip to a new timeline position (for narrative reordering).
     */
    reorderSegment({ clipId, trackId, targetPosition }) {
        const store = this.store;
        useTimelineStore.getState()._saveHistory?.();

        const { track, clip } = this.resolveTrackAndClip(trackId, clipId);

        const shiftAmount = clip.duration;
        const clipsToShift = track.clips
            .filter(c => c.id !== clip.id && c.start >= targetPosition)
            .sort((a, b) => a.start - b.start);

        store.updateClip(track.id, clip.id, { start: targetPosition }, { skipHistory: true });

        clipsToShift.forEach(c => {
            store.updateClip(track.id, c.id, { start: c.start + shiftAmount }, { skipHistory: true });
        });

        return {
            success: true,
            message: `Moved clip "${clip.name}" to position ${targetPosition.toFixed(1)}s`,
        };
    }

    /**
     * Semantic cleanup: maps each timeline clip to its transcript text, asks GPT to
     * identify false starts, word-level repetitions, and non-speech content, then
     * removes those clips and re-packs the timeline with no gaps.
     */
    async smartCleanup(args = {}, signal = null) {
        console.log('[VideoEditorTools] Running smart cleanup...');
        const store = useTimelineStore.getState();

        const videoTrack = store.tracks?.find(t => t.type === 'video');
        if (!videoTrack || videoTrack.clips.length === 0) {
            return { success: false, message: 'No video clips on the timeline to analyze.' };
        }

        const clips = [...videoTrack.clips].sort((a, b) => a.start - b.start);
        const basename = (p) => (p || '').split(/[\\/]/).pop();

        // Map each clip to its transcript text using the per-file transcripts map.
        // Each clip has an assetId; the asset's name gives the file basename which
        // keys into store.transcripts. Words are filtered by the clip's source offset.
        const clipsWithText = clips.map((clip, index) => {
            const asset     = store.assets?.find(a => a.id === clip.assetId);
            const assetBase = basename(asset?.name || clip.sourceUrl || '');

            // Prefer per-file original transcript (source timestamps) → filter by offset.
            // Fall back to store.captions (timeline-derived) → filter by timeline position.
            let words;
            const origWords = store.transcripts?.[assetBase];
            if (origWords?.length > 0) {
                const offset = clip.offset || 0;
                words = origWords.filter(w =>
                    (w.start ?? 0) >= offset - 0.05 &&
                    (w.end   ?? 0) <= offset + clip.duration * (clip.speed || 1) + 0.05
                );
            } else {
                words = (store.captions || []).filter(w =>
                    (w.start ?? 0) >= clip.start - 0.05 &&
                    (w.end   ?? 0) <= clip.start + clip.duration + 0.05
                );
            }

            return {
                index,
                id:       clip.id,
                duration: clip.duration,
                text:     words.map(w => w.word || w.content || w.text || '').filter(Boolean).join(' ').trim(),
            };
        });

        const hasText = clipsWithText.some(c => c.text.length > 2);
        if (!hasText) {
            return {
                success: false,
                message: 'No transcript available for semantic analysis. Run auto-captions first or wait for transcription to complete.',
            };
        }

        const { authFetch } = await import('../utils/authFetch.js');
        const response = await authFetch('/api/ai/smart-cleanup', {
            method: 'POST',
            body:   JSON.stringify({ clips: clipsWithText }),
            signal,
        });

        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error(`Smart cleanup API error: ${err.error || response.statusText}`);
        }

        const result = await response.json();
        const removeIds = new Set(result.removeClipIds || []);

        if (removeIds.size === 0) {
            return {
                success: true,
                message: '✓ Semantic analysis complete — the timeline is already clean, nothing to remove.',
            };
        }

        // Safety guard: refuse to remove all clips or more than 50% of the timeline.
        // This prevents ambiguous commands like "clean up" from wiping the whole edit.
        if (removeIds.size >= clips.length) {
            return {
                success: false,
                message: `⚠️ Smart cleanup would remove all ${clips.length} clips — this is likely not what you intended. Please be more specific: for example, "remove the false starts" or "cut the repeated sections".`,
            };
        }

        if (removeIds.size > Math.floor(clips.length * 0.5)) {
            return {
                success: false,
                message: `⚠️ Smart cleanup wants to remove ${removeIds.size} of ${clips.length} clips (more than half). Please be more specific about what to clean up, for example: "remove the silences" or "cut the repeated sentences".`,
            };
        }

        // Remove identified clips
        const freshStore = useTimelineStore.getState();
        const freshTrack = freshStore.tracks?.find(t => t.id === videoTrack.id);
        if (freshTrack) {
            for (const clipId of removeIds) {
                try { freshStore.removeClip(freshTrack.id, clipId); }
                catch (e) { console.warn(`[VideoEditorTools] Could not remove clip ${clipId}:`, e.message); }
            }
        }

        // Re-pack: assign sequential start times so there are no gaps
        const packedStore = useTimelineStore.getState();
        const packedTrack = packedStore.tracks?.find(t => t.id === videoTrack.id);
        if (packedTrack) {
            const remaining = [...packedTrack.clips].sort((a, b) => a.start - b.start);
            let cursor = 0;
            for (const clip of remaining) {
                if (Math.abs(clip.start - cursor) > 0.01) {
                    packedStore.updateClip(packedTrack.id, clip.id, { start: cursor }, { skipHistory: true });
                }
                cursor += clip.duration;
            }
        }

        return {
            success: true,
            message: `✓ Removed ${removeIds.size} of ${clips.length} segments. ${result.reasoning || ''}`,
        };
    }

    /**
     * Reorder timeline clips semantically using the transcript and user prompt.
     * Sends per-clip text to /api/ai/reorder-clips, applies the returned ordering.
     */
    async reorderClips(args = {}, signal = null) {
        const { prompt: userPrompt } = args;
        if (!userPrompt) return { success: false, message: 'A prompt describing how to reorder is required.' };

        const store = useTimelineStore.getState();
        const videoTrack = store.tracks?.find(t => t.type === 'video');
        if (!videoTrack || videoTrack.clips.length < 2) {
            return { success: false, message: 'Need at least 2 clips on the timeline to reorder.' };
        }

        const clips = [...videoTrack.clips].sort((a, b) => a.start - b.start);
        const basename = (p) => (p || '').split(/[\\/]/).pop();

        const clipsWithText = clips.map((clip, index) => {
            const asset     = store.assets?.find(a => a.id === clip.assetId);
            const assetBase = basename(asset?.name || clip.sourceUrl || '');
            const origWords = store.transcripts?.[assetBase];
            let words;
            if (origWords?.length > 0) {
                const offset = clip.offset || 0;
                words = origWords.filter(w => (w.start ?? 0) >= offset - 0.05 && (w.end ?? 0) <= offset + clip.duration * (clip.speed || 1) + 0.05);
            } else {
                words = (store.captions || []).filter(w => (w.start ?? 0) >= clip.start - 0.05 && (w.end ?? 0) <= clip.start + clip.duration + 0.05);
            }
            return { index, id: clip.id, duration: clip.duration, text: words.map(w => w.word || w.content || '').filter(Boolean).join(' ').trim() };
        });

        const hasText = clipsWithText.some(c => c.text.length > 2);
        if (!hasText) {
            return { success: false, message: 'No transcript available for semantic reordering. Run auto-captions or remove silences first.' };
        }

        const { authFetch } = await import('../utils/authFetch.js');
        const response = await authFetch('/api/ai/reorder-clips', {
            method: 'POST',
            body: JSON.stringify({ clips: clipsWithText, prompt: userPrompt }),
            signal,
        });

        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            throw new Error(`Reorder API error: ${err.error || response.statusText}`);
        }

        const result = await response.json();
        const newOrder = result.newOrder || [];
        if (newOrder.length === 0) return { success: false, message: 'Could not determine a new order.' };

        // Apply new order: re-assign start times in sequence
        const freshStore = useTimelineStore.getState();
        const freshTrack = freshStore.tracks?.find(t => t.id === videoTrack.id);
        if (!freshTrack) return { success: false, message: 'Video track not found.' };

        const clipById = Object.fromEntries(freshTrack.clips.map(c => [c.id, c]));

        // The order the clips are ALREADY in. If the model returns this same
        // sequence (common when it decides the current cut is fine), applying it
        // is a no-op — and reporting "✓ Reordered N clips" over an unchanged
        // timeline is the failure mode that makes users conclude the AI is
        // broken. Compare before touching anything.
        const currentOrder = freshTrack.clips
            .slice()
            .sort((a, b) => a.start - b.start)
            .map(c => c.id);
        const resolvedOrder = newOrder.filter(id => clipById[id]);

        if (resolvedOrder.length === 0) {
            // Every id the model returned is unknown to this track — previously
            // the `if (!clip) continue` loop swallowed this entirely and still
            // claimed success.
            return {
                success: false,
                message: 'The reorder result did not match any clips on the timeline — nothing was changed.',
            };
        }

        const isUnchanged =
            resolvedOrder.length === currentOrder.length &&
            resolvedOrder.every((id, i) => id === currentOrder[i]);

        if (isUnchanged) {
            return {
                success: false,
                message: `The clips are already in that order — nothing was changed.${result.reasoning ? ` ${result.reasoning}` : ''}`,
            };
        }

        let moved = 0;
        let cursor = 0;
        for (const id of resolvedOrder) {
            const clip = clipById[id];
            const newStart = cursor;
            if (Math.abs((clip.start ?? 0) - newStart) > 0.001) moved++;
            freshStore.updateClip(freshTrack.id, id, { start: newStart }, { skipHistory: false });
            cursor += clip.duration;
        }

        const skipped = newOrder.length - resolvedOrder.length;
        return {
            success: true,
            message: `✓ Reordered ${resolvedOrder.length} clips (${moved} moved).` +
                     `${skipped > 0 ? ` ${skipped} unknown clip id(s) ignored.` : ''}` +
                     `${result.reasoning ? ` ${result.reasoning}` : ''}`,
        };
    }

    /**
     * Cut out a time range from the timeline.
     */
    cutSegment({ start, end }) {
        const store = this.store;
        if (!Number.isFinite(Number(start)) || !Number.isFinite(Number(end)) || Number(end) <= Number(start)) {
            return { success: false, message: 'The cut range must have a valid start before its end.' };
        }
        if (!store.tracks?.some(track => track.type === 'video')) return { success: false, message: 'No video track found' };
        if (typeof store.cutTimelineRange !== 'function') return { success: false, message: 'Timeline range cutting is unavailable; nothing was changed.' };
        const changed = store.cutTimelineRange(Number(start), Number(end));
        return changed
            ? { success: true, message: `Cut ${Number(start).toFixed(1)}s–${Number(end).toFixed(1)}s and rippled the timeline.` }
            : { success: false, message: `No timeline media overlaps ${Number(start).toFixed(1)}s–${Number(end).toFixed(1)}s; nothing was changed.` };
    }

    // ── Asset Engine Implementations ───────────────────────────────────────────
    // All use dynamic import for audioEngineAPI to keep the initial bundle lean.

    async searchAssets({ query = '', assetTypes = null, limit = 10 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        return audioEngineAPI.searchAssets(query, { assetTypes, limit });
    }

    async searchSFX({ query = '', limit = 10 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        return audioEngineAPI.searchAssets(query, { assetTypes: ['SOUND_EFFECT'], limit });
    }

    async searchLUTs({ query = '', cinematicOnly = false, limit = 10 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        return audioEngineAPI.searchLUTs(query, { cinematicOnly, limit });
    }

    async searchPresets({ presetType = null, limit = 10 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        return audioEngineAPI.listPresets(presetType, limit);
    }

    /** Search the authored motion graphics vocabulary without applying a fixed recipe. */
    searchMotionCatalog({ query = '', category = 'all', limit = 12 } = {}) {
        const needle = String(query || '').trim().toLowerCase();
        const take = Math.max(1, Math.min(50, Math.floor(Number(limit) || 12)));
        const kinds = {
            illustration: VECTOR_ILLUSTRATIONS.map(item => ({
                type: 'illustration', id: item.id, name: item.name, category: item.category,
                icon: item.icon, treatment: item.treatment, background: item.background,
                description: `Editable ${item.treatment} vector illustration of ${item.name.split(' · ')[0]}.`,
            })),
            template: TEMPLATE_KINDS.map(id => ({ type: 'template', id, name: id.replaceAll('-', ' ') })),
            component: COMPONENT_IDS.map(id => ({
                type: 'component', id, name: id.replace(/([a-z])([A-Z])/g, '$1 $2'),
                presets: Object.keys(COMPONENT_PRESETS[id] || {}),
            })),
            animation: Object.entries(MOTION_PRESETS).map(([id, preset]) => ({
                type: 'animation', id, name: preset.label || id.replaceAll('-', ' '),
            })),
        };
        const sections = category === 'all' ? Object.keys(kinds) : [category];
        const matches = sections.flatMap(section => kinds[section] || [])
            .filter(item => !needle || [item.id, item.name, item.category, item.description, item.icon, item.treatment, ...(item.presets || [])]
                .filter(Boolean).join(' ').toLowerCase().includes(needle));
        const results = matches.slice(0, take);
        return {
            success: true,
            query: needle,
            category,
            total: matches.length,
            results,
            message: results.length ? `Found ${results.length} motion catalog item(s).` : 'No motion catalog items matched that search.',
        };
    }

    /**
     * Apply a LUT to the project.
     * Stores lutId in Zustand state (no store action needed — setState is always valid).
     * Fetches CSS preview filter for immediate visual feedback.
     */
    /**
     * FIX (R75): this used to only set `projectLUTId` + a CSS-filter preview
     * — the exact bug AssetPanel.jsx's own header comment already documented
     * as fixed for the MANUAL button ("applying a LUT only set projectLUTId +
     * a CSS filter. Nothing in the app has ever written clip.grading — yet
     * VideoPlayer reads it every frame"). The AI-executable version was never
     * updated to match, so an AI-triggered "make it warmer" produced a
     * visibly weaker/different look than clicking Apply, and export (which
     * reads per-clip `grading`, not the CSS preview) wouldn't reflect it at
     * all. Now computes the identical grade via the shared
     * client/src/utils/lutGrading.js formula and writes it per clip, exactly
     * like AssetPanel.jsx's handleLUTApply.
     *
     * @param {object}  args
     * @param {string}  [args.lutId] — resolved id, when already known
     * @param {string}  [args.query] — mood/style text ("warm cinematic") to
     *   resolve via search when lutId isn't given — this is how typed
     *   requests like "apply a warm lut" reach a real LUT: CommandCompiler
     *   can't resolve a query to an id itself (no I/O allowed there), so
     *   VideoEditorTools does the search-then-apply here at execution time.
     * @param {boolean} [args.applyToAll=false] — when true, overwrite even
     *   clips the user has manually graded (grading._manuallyAdjusted). By
     *   default those are left untouched, matching the manual UI's guard —
     *   only apply to all when the user explicitly asked for that.
     */
    async applyLUT({ lutId, query = '', applyToAll = false, clipId = null } = {}) {
        if (!lutId && !query) return { success: false, message: 'lutId or query is required' };
        try {
            const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
            const { lutToGrading }   = await import('../utils/lutGrading.js');

            let lut = null;
            if (lutId) {
                lut = await audioEngineAPI.getLUT(lutId);
                if (!lut) return { success: false, message: `LUT ${lutId} not found` };
            } else {
                const { luts = [] } = await audioEngineAPI.searchLUTs(query, { limit: 1 });
                if (!luts.length) {
                    return { success: false, message: `No LUT found matching "${query}" — try a different description.` };
                }
                lut = luts[0];
                lutId = lut.id;
            }

            const cssFilter = lut.cssFilterPreview || lut.css_filter_preview
                || await audioEngineAPI.getLUTPreview(lutId);
            const grading = lutToGrading(lut);

            const state = this.store;
            let touched = 0;
            let skipped = 0;
            for (const track of (state.tracks || [])) {
                if (track.type !== 'video') continue;
                for (const clip of (track.clips || [])) {
                    if (!applyToAll && clipId && clip.id !== clipId && clip.clipId !== clipId) continue;
                    if (!applyToAll && clip.grading?._manuallyAdjusted) { skipped++; continue; }
                    state.updateClip?.(track.id, clip.id, { grading });
                    touched++;
                }
            }

            // Project-level LUT is used only for an all-clips request. A
            // selected-clip grade stays on that clip's renderer-backed data.
            if (applyToAll) useTimelineStore.setState({ projectLUTId: lutId, projectLUTFilter: cssFilter });

            const skippedNote = skipped > 0
                ? ` (left ${skipped} manually-graded clip(s) untouched — say "apply to all clips" to override)`
                : '';
            return {
                success: touched > 0,
                message: `✓ Applied "${lut.display_name || lut.name || lutId}" to ${touched} clip(s)${skippedNote}.`,
                lutId, cssFilter, touched, skipped,
            };
        } catch (error) {
            console.error('[VideoEditorTools] applyLUT error:', error);
            return { success: false, message: `Failed to apply LUT: ${error.message}` };
        }
    }

    /**
     * @param {object}  args
     * @param {boolean} [args.applyToAll=false] — same manually-adjusted guard as applyLUT().
     */
    /**
     * R88 — keyword emphasis on every caption (rules, then LLM for unsure ones).
     * R30: reports failure when nothing changed instead of claiming success.
     */
    async emphasizeKeywords({ overwrite = false } = {}) {
        try {
            const hasCaptions = (this.store.tracks || []).some(t => t.type === 'text' && (t.clips || []).length > 0);
            if (!hasCaptions) return { success: false, message: 'There are no captions to highlight yet. Add captions first.' };
            const r = await autoEmphasizeCaptions({ useLLM: true, overwrite: !!overwrite, source: 'assistant' });
            if (r.updated === 0) {
                const why = r.skippedUser > 0
                    ? `the captions already have key words you picked by hand (${r.skippedUser})`
                    : 'every caption already has its key words, or none had a clear one';
                return { success: false, message: `No caption changed: ${why}.` };
            }
            const llm = r.llmPicked > 0 ? ` (${r.llmPicked} decided by the assistant)` : '';
            return { success: true, message: `Key words highlighted on ${r.updated} caption(s)${llm}.`, updated: r.updated };
        } catch (error) {
            console.error('[VideoEditorTools] emphasizeKeywords error:', error);
            return { success: false, message: `Could not highlight key words: ${error.message}` };
        }
    }

    /**
     * R90 (A6) — a number/price pop on each spoken number worth showing
     * (findSpokenNumbers), starting on the word. Skips numbers that already
     * have a pop within a second, so re-running adds only what is new.
     */
    placeNumberPops({ events = null, max = 6 } = {}) {
        try {
            const state = useTimelineStore.getState();
            const numbers = findSpokenNumbers(state.captions, { events, max });
            if (numbers.length === 0) return { success: true, placed: 0, message: 'No prices, percentages or key numbers were spoken.' };
            let placed = 0;
            for (const n of numbers) {
                const live = useTimelineStore.getState();
                const dup = (live.tracks || []).some(t => t.type === 'overlay' && (t.clips || []).some(c =>
                    c.type === 'template' && c.template?.kind === 'price-pop' && Math.abs((Number(c.start) || 0) - n.start) < 1));
                if (dup) continue;
                const r = live.addTemplateClip('price-pop', { text: n.text }, { start: Math.max(0, n.start - 0.1), duration: 1.6, y: 30, select: false });
                if (r?.success) placed++;
            }
            return { success: true, placed, message: placed > 0 ? `${placed} number pop(s) placed on the spoken numbers.` : 'Every spoken number already has a pop.' };
        } catch (error) {
            console.error('[VideoEditorTools] placeNumberPops error:', error);
            return { success: false, placed: 0, message: `Could not place number pops: ${error.message}` };
        }
    }

    /** Add sparse, transcript-matched vector accents using the active style. */
    placeContextualIllustrations({ max = 3 } = {}) {
        try {
            const state = useTimelineStore.getState();
            const style = state.editingStyle || 'talking_head';
            const styles = {
                reel: { treatment: 'burst', background: 'radial-burst', accent: '#FFE500', motion: 'stkr-bounce-soft', x: 82, y: 24 },
                vlog: { treatment: 'badge', background: 'gradient-orb', accent: '#FF3B5C', motion: 'stkr-float-up', x: 80, y: 22 },
                talking_head: { treatment: 'frame', background: 'glass-panel', accent: '#FFE500', motion: 'stkr-float-up', x: 82, y: 24 },
                interview: { treatment: 'solo', background: 'soft-glow', accent: '#E8C27A', motion: 'stkr-float-up', x: 80, y: 24 },
                podcast: { treatment: 'solo', background: 'soft-glow', accent: '#E8C27A', motion: 'stkr-float-up', x: 80, y: 24 },
            };
            const look = styles[style] || { treatment: 'frame', background: 'glass-panel', accent: '#00E5FF', motion: 'stkr-float-up', x: 82, y: 24 };
            const calm = style === 'podcast' || style === 'interview';
            const cap = Math.max(0, Math.min(calm ? 2 : 5, Math.floor(Number(max) || 0)));
            if (!cap) return { success: true, placed: 0, message: 'No illustration slots requested.' };
            const words = (state.captions || []).map(word => ({
                text: String(word?.word || word?.text || '').trim(),
                start: Number(word?.start),
                end: Number(word?.end),
            })).filter(word => word.text && Number.isFinite(word.start) && Number.isFinite(word.end));
            if (!words.length) return { success: true, placed: 0, message: 'No transcript is available for contextual illustrations.' };

            const existing = (state.tracks || []).flatMap(track => track.type === 'overlay' ? (track.clips || []) : [])
                .filter(clip => clip.type === 'template' && clip.template?.kind === 'icon');
            const selected = [];
            for (let i = 0; i < words.length && selected.length < cap; i += 2) {
                const sample = words.slice(i, i + 5);
                if (!sample.length) continue;
                const phrase = sample.map(word => word.text).join(' ');
                const icon = iconFromText(phrase);
                const start = sample[0].start;
                if (!icon || start < 0 || selected.some(item => item.icon === icon && Math.abs(item.start - start) < 8)) continue;
                if (existing.some(clip => clip.template.params?.icon === icon && Math.abs((Number(clip.start) || 0) - start) < 3)) continue;
                selected.push({ icon, start });
            }

            let placed = 0;
            for (const [index, item] of selected.entries()) {
                const live = useTimelineStore.getState();
                const duration = Math.min(calm ? 2.2 : 2.6, Math.max(0.6, (Number(live.duration) || item.start + 2.2) - item.start));
                const r = live.addTemplateClip('icon', {
                    icon: item.icon,
                    treatment: look.treatment,
                    background: look.background,
                    accent: look.accent,
                }, {
                    start: item.start,
                    duration,
                    x: index % 2 ? 18 : look.x,
                    y: look.y,
                    select: false,
                    skipHistory: true,
                });
                if (!r?.success) continue;
                const current = useTimelineStore.getState();
                const clip = current.tracks.find(track => track.id === r.trackId)?.clips?.find(itemClip => itemClip.id === r.clipId);
                if (clip) {
                    const updates = applyPresetToClip(clip, look.motion, { intensity: calm ? 0.28 : 0.52 });
                    if (Object.keys(updates).length) current.updateClip(r.trackId, r.clipId, updates, { skipHistory: true });
                }
                placed++;
            }
            return { success: true, placed, message: placed ? `${placed} contextual vector illustration(s) added.` : 'No transcript phrases matched the illustration library.' };
        } catch (error) {
            console.error('[VideoEditorTools] placeContextualIllustrations error:', error);
            return { success: false, placed: 0, message: `Could not add contextual illustrations: ${error.message}` };
        }
    }

    /** R89 / Creative Suite — drop an animated template at the playhead with style compatibility check. */
    addTemplate({ kind, params = {}, start, duration, x, y } = {}) {
        try {
            const textRequired = {
                'editorial-title': 'headline', 'framed-headline': 'headline', '3d-title': 'text',
                'lower-third-minimal': 'name', 'quote-card': 'quote', 'cta-banner': 'text',
            };
            if (textRequired[kind] && !String(params?.[textRequired[kind]] || '').trim()) {
                return { success: false, message: `This ${kind.replaceAll('-', ' ')} needs its requested text before it can be placed.` };
            }
            if (kind === 'step-card') {
                const steps = String(params?.steps || '').split(/[,|\n]/).map(value => value.trim()).filter(Boolean);
                if (steps.length !== 3) return { success: false, message: 'A three point card needs exactly three point labels before it can be placed.' };
            }
            if (kind === 'data-counter' && (String(params?.value ?? '').trim() === '' || !Number.isFinite(Number(params?.value)))) {
                return { success: false, message: 'A number card needs a numeric value before it can be placed.' };
            }
            if (kind === 'icon' && !hasIcon(params?.icon)) {
                return { success: false, message: 'Choose a supported vector icon before placing the illustration.' };
            }
            if (kind === 'icon-row') {
                const icons = String(params?.icons || '').split(',').map(value => value.trim()).filter(Boolean);
                if (icons.length < 2 || icons.some(icon => !hasIcon(icon))) return { success: false, message: 'Choose at least two supported vector icons for the icon row.' };
            }
            const state = useTimelineStore.getState();
            const currentStyle = state.editingStyle || 'talking_head';
            const evalResult = evaluateMotionCompatibility(currentStyle, 'template', kind, params);
            const finalParams = evalResult.adaptedParams || params;

            const options = {
                ...(Number.isFinite(Number(start)) && Number(start) >= 0 ? { start: Number(start) } : {}),
                ...(Number(duration) > 0 ? { duration: Number(duration) } : {}),
                ...(Number.isFinite(Number(x)) ? { x: Math.max(0, Math.min(100, Number(x))) } : {}),
                ...(Number.isFinite(Number(y)) ? { y: Math.max(0, Math.min(100, Number(y))) } : {}),
            };
            const r = state.addTemplateClip(kind, finalParams, options);
            if (!r?.success) return { success: false, message: r?.error || 'The template could not be added.' };
            const placed = useTimelineStore.getState().tracks.find(track => track.id === r.trackId)?.clips?.find(clip => clip.id === r.clipId);
            if (!placed?.template || placed.template.kind !== kind || !(Number(placed.duration) > 0)) {
                return { success: false, message: 'The graphic was not found on the timeline after placement, so it was not counted as complete.' };
            }
            const resolvedDuration = Number(placed.duration);
            const size = templateSize(kind, placed.template.params);
            const renderCheck = this.verifyTemplateRender(kind, placed.template.params, resolvedDuration, size);
            const ratioParts = String(useTimelineStore.getState().aspectRatio || '16:9').match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
            const frameAspect = ratioParts ? Number(ratioParts[1]) / Number(ratioParts[2]) : 16 / 9;
            const widthFraction = Math.max(0, Number(placed.scale) || 0) * 0.25;
            const heightFraction = widthFraction * (Number(size.h) / Math.max(1, Number(size.w))) / frameAspect;
            const geometryVerified = Number(placed.x) - widthFraction * 50 >= 0
                && Number(placed.x) + widthFraction * 50 <= 100
                && Number(placed.y) - heightFraction * 50 >= 0
                && Number(placed.y) + heightFraction * 50 <= 100;
            if ((renderCheck.checked && !renderCheck.visible) || !geometryVerified) {
                useTimelineStore.getState().removeClip(r.trackId, r.clipId);
                return { success: false, message: renderCheck.checked && !renderCheck.visible
                    ? 'The graphic did not produce visible pixels in the shared renderer, so it was removed.'
                    : 'The graphic would extend outside the video frame, so it was removed.' };
            }
            const names = {
                'counter': 'Flip counter', 'price-pop': 'Number pop', 'logo-card': 'Logo card', 'code-window': 'Code window',
                'line-graph': 'Line graph', 'circular-meter': 'Circular meter', 'data-counter': 'Data counter',
                'film-grain': 'Film grain', 'vhs-glitch': 'VHS glitch', 'light-leak': 'Light leak',
                'lower-third-minimal': 'Lower third', 'location-badge': 'Location badge',
                'retention-progress-bar': 'Retention progress bar', 'quote-card': 'Quote card',
            };
            const label = names[kind] || 'Template';
            const appliedStart = Number.isFinite(Number(start)) && Number(start) >= 0 ? Number(start) : Number(state.currentTime) || 0;
            const appliedDuration = Number(duration) > 0 ? Number(duration) : (kind === 'code-window' ? 5 : 3);
            const styleNote = (!evalResult.compatible || evalResult.verdict === 'caution')
                ? ` [Style notice: ${evalResult.reason}]`
                : '';
            return {
                success: true,
                message: `${label} added at ${appliedStart.toFixed(2)}s for ${appliedDuration.toFixed(2)}s.${styleNote}`,
                clipId: r.clipId,
                clipIds: [r.clipId],
                details: { verified: true, visibleLayer: true, renderedVisible: renderCheck.checked ? renderCheck.visible : null, renderPreflightAvailable: renderCheck.checked, geometryVerified: true, renderedPixels: renderCheck.pixels, start: placed.start, duration: placed.duration, trackId: r.trackId },
                compatibility: evalResult,
            };
        } catch (error) {
            console.error('[VideoEditorTools] addTemplate error:', error);
            return { success: false, message: `Could not add the template: ${error.message}` };
        }
    }

    /** Render a midpoint through the same canvas drawing function used by preview and export. */
    verifyTemplateRender(kind, params, duration, size = templateSize(kind, params)) {
        if (typeof drawTemplate !== 'function') return { checked: false, visible: false, pixels: 0 };
        const canvas = typeof document !== 'undefined'
            ? document.createElement('canvas')
            : typeof OffscreenCanvas !== 'undefined'
                ? new OffscreenCanvas(Math.max(1, Math.round(Number(size.w) || 1)), Math.max(1, Math.round(Number(size.h) || 1)))
                : null;
        if (!canvas) return { checked: false, visible: false, pixels: 0 };
        canvas.width = Math.max(1, Math.min(1600, Math.round(Number(size.w) || 1)));
        canvas.height = Math.max(1, Math.min(1600, Math.round(Number(size.h) || 1)));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return { checked: false, visible: false, pixels: 0 };
        try {
            drawTemplate(context, kind, params, Math.max(0.01, duration * 0.55), duration);
            const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
            let pixels = 0;
            for (let i = 3; i < data.length; i += 4) if (data[i] > 16) pixels++;
            return { checked: true, visible: pixels >= 12, pixels };
        } catch (error) {
            console.warn('[VideoEditorTools] template render preflight failed:', error);
            return { checked: false, visible: false, pixels: 0 };
        }
    }

    /**
     * R88 — apply a layout preset to an overlay video/image: the selected one
     * if it is on the overlay track, otherwise the one under the playhead.
     */
    applyLayoutPreset(preset) {
        try {
            const state = useTimelineStore.getState();
            const overlays = (state.tracks || []).filter(t => t.type === 'overlay')
                .flatMap(t => (t.clips || []).filter(c => c.type === 'video' || c.type === 'image').map(c => ({ track: t, clip: c })));
            if (overlays.length === 0) {
                return { success: false, message: 'There is no b-roll or image on the overlay track to lay out. Add one first.' };
            }
            const t = state.currentTime || 0;
            const target = overlays.find(o => o.clip.id === state.activeClipId)
                || overlays.find(o => t >= o.clip.start && t < o.clip.start + o.clip.duration)
                || null;
            if (!target) {
                return { success: false, message: 'Select the b-roll clip (or move the playhead over it) to choose which one to lay out.' };
            }
            const r = state.applyLayout(target.track.id, target.clip.id, preset);
            if (!r?.success) return { success: false, message: r?.error || 'Layout could not be applied.' };
            const names = { split: 'Split screen', pip: 'Picture in picture', fullscreen: 'Full-screen cutaway' };
            const subject = preset === 'split'
                ? (r.subjectAware ? ' The speaker is framed from the detected subject.' : ' The speaker is framed from the centre; run "separate speaker" first for subject-aware framing.')
                : '';
            return { success: true, message: `${names[preset]} applied to "${target.clip.name || 'the clip'}".${subject}` };
        } catch (error) {
            console.error('[VideoEditorTools] applyLayoutPreset error:', error);
            return { success: false, message: `Could not apply the layout: ${error.message}` };
        }
    }

    /**
     * R130 — "add_transitions_to_sections" was compiled (CommandCompiler.js)
     * and dispatched (MediaExecutionEngine.js's shared VideoEditorTools
     * case) for both long-form edit modes since the action was first added,
     * but had no case in this class's execute() switch at all — every call
     * threw "Unknown tool: add_transitions_to_sections" and the whole
     * long-form edit failed on this one step (reported by the user with a
     * screenshot: a 2-step reel edit failed outright on exactly this error).
     * This is the implementation that was always meant to be here.
     *
     * `apply_at`:
     *   'section_boundaries' — only the cuts that land on an actual chapter
     *      marker (extractChapterBoundaries — the same R77 markers
     *      placeContextualBroll's title cards use), for YOUTUBE_OPTIMIZED's
     *      "smooth transitions between main content sections" ask. No
     *      chapter markers on the timeline is reported as a failure, not a
     *      silent no-op (see scripts/test_no_silent_noop.js's contract).
     *   'all_cuts' (default, and FULL_BUILD's own choice) — every cut on the
     *      base video track, for a jump-cut-heavy rebuild that needs
     *      something smoothing every one of them.
     */
    async addTransitionsToSections(args = {}) {
        try {
            const state = this.store;
            const type = args.type || 'fade';
            const duration = Number(args.duration) > 0 ? Number(args.duration) : 0.5;
            const applyAt = args.apply_at || 'all_cuts';

            const videoTrack = (state.tracks || []).find(t => t.type === 'video' && (t.clips || []).length > 0);
            if (!videoTrack) {
                return { success: false, message: 'There is no video track to add transitions to.' };
            }
            const clips = [...videoTrack.clips].sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
            if (clips.length < 2) {
                return { success: false, message: 'Only one clip on the timeline — nothing to transition between.' };
            }

            let targets;
            if (applyAt === 'section_boundaries') {
                const boundaries = extractChapterBoundaries(state.tracks);
                if (boundaries.length === 0) {
                    return {
                        success: false,
                        message: 'No chapter/section boundaries found on the timeline — run content analysis first, or ask for transitions at every cut instead.',
                    };
                }
                const BOUNDARY_MATCH_EPSILON_S = 0.3;
                targets = clips.filter((c, i) => i > 0
                    && boundaries.some(b => Math.abs((Number(c.start) || 0) - b) <= BOUNDARY_MATCH_EPSILON_S));
                if (targets.length === 0) {
                    return { success: false, message: 'No cuts line up with a chapter boundary closely enough to attach a transition.' };
                }
            } else if (applyAt === 'semantic_boundaries') {
                // 'semantic_boundaries': only apply transitions to genuine scene shifts,
                // topic changes, or cutaways. Dialogue jump cuts within the same source material
                // are preserved clean without transitions.
                const boundaries = extractChapterBoundaries(state.tracks);
                const BOUNDARY_MATCH_EPSILON_S = 0.3;
                const overlayClips = (state.tracks || []).filter(t => t.type === 'overlay').flatMap(t => t.clips || []);

                targets = clips.filter((n, i) => {
                    if (i === 0) return false;
                    const c = clips[i - 1];
                    const cutTime = Number(n.start) || 0;
                    const speed = Number(c.speed) > 0 ? Number(c.speed) : 1;
                    const cSrcEnd = (Number(c.offset) || 0) + (Number(c.duration) || 0) * speed;
                    const nOffset = Number(n.offset) || 0;

                    // 1. Different asset/camera take
                    if ((c.assetId || null) !== (n.assetId || null)) return true;
                    // 2. Out of order footage
                    if (nOffset < cSrcEnd - 0.05) return true;
                    // 3. Jump > 10s in the source (completely different scene/take)
                    if (nOffset - cSrcEnd > 10) return true;
                    // 4. Chapter boundary
                    if (boundaries.some(b => Math.abs(cutTime - b) <= BOUNDARY_MATCH_EPSILON_S)) return true;
                    // 5. B-roll cutaway entry/exit
                    if (overlayClips.some(oc => Math.abs((Number(oc.start) || 0) - cutTime) < 0.35 || Math.abs(((Number(oc.start) || 0) + (Number(oc.duration) || 0)) - cutTime) < 0.35)) return true;

                    // Dialogue jump cut within same take: keep clean
                    return false;
                });

                if (targets.length === 0) {
                    return {
                        success: true,
                        message: 'Dialogue jump-cuts were kept clean without transitions — no major scene shifts or chapter boundaries required transitions.',
                        count: 0,
                    };
                }
            } else {
                targets = clips.slice(1);
            }

            // One undo step for the whole batch, not one per clip — addTransition
            // itself calls _saveHistory() per call, which without this would turn
            // "add transitions" into N separate undos.
            useTimelineStore.getState().beginHistoryGroup();
            try {
                targets.forEach((c) => { useTimelineStore.getState().addTransition(c.id, type, duration); });
            } finally {
                useTimelineStore.getState().endHistoryGroup();
            }

            return {
                success: true,
                message: `Added ${type} transition(s) (${duration}s) to ${targets.length} cut(s).`,
                count: targets.length,
                type,
                duration,
            };
        } catch (error) {
            console.error('[VideoEditorTools] addTransitionsToSections error:', error);
            return { success: false, message: `Could not add transitions: ${error.message}` };
        }
    }

    /** Build a visual montage from uploaded media when no narration is needed. */
    createVideoFromAssets(args = {}) {
        const initial = useTimelineStore.getState();
        const isChapterMarker = clip => clip?.isChapter === true || clip?.type === 'marker';
        const isChapterTrack = track => /chapters?/i.test(String(track?.name || ''))
            || ((track?.clips || []).length > 0 && (track.clips || []).every(isChapterMarker));
        // Chapter bands are stored as marker clips on a legacy video track,
        // but they are timeline metadata rather than footage. Never treat
        // that track as the source sequence or as already placed bin media.
        const allVisualTrackClips = (initial.tracks || []).filter(track => track.type === 'video' && !isChapterTrack(track))
            .flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
            .filter(({ clip }) => ['video', 'image'].includes(clip.type))
            .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));
        const chapterTrackAssetIds = new Set((initial.tracks || []).filter(isChapterTrack)
            .flatMap(track => (track.clips || []).filter(clip => ['video', 'image'].includes(clip.type))
                .map(clip => String(clip.assetId || clip.sourceAssetId || '')).filter(Boolean)));
        const uploadedVisuals = (initial.assets || []).filter(asset =>
            ['video', 'image'].includes(String(asset.type || '').toLowerCase())
            && !asset.provider && !asset.isStock && !asset.stockProvider
            && !asset.isGenerated && asset.generated !== true
            && !isReferenceAsset(asset)
            && (asset.userUploaded || asset.file || /^asset-/.test(String(asset.id)))
        );
        const videoAssets = uploadedVisuals.filter(asset => String(asset.type || '').toLowerCase() === 'video');
        const allowedAssets = args.includeImages === false ? videoAssets : uploadedVisuals;
        const requestedIds = Array.isArray(args.assetIds)
            ? [...new Set(args.assetIds.map(id => String(id || '').trim()).filter(Boolean))]
            : [];
        const assetById = new Map(allowedAssets.map(asset => [String(asset.id), asset]));
        const missingIds = requestedIds.filter(id => !assetById.has(id));
        if (missingIds.length) {
            return { success: false, message: `I couldn't find ${missingIds.length} selected source asset(s) in this project's editable Media Bin. No reference or stock media was placed.` };
        }
        const sourceAssets = requestedIds.length
            ? requestedIds.map(id => assetById.get(id))
            : allowedAssets;
        const suggestedUseById = new Map(buildAssetManifest(sourceAssets).map(asset => [asset.id, asset.suggestedUse]));
        const selectedIdSet = new Set(sourceAssets.map(asset => String(asset.id)));
        const requestedBaseIds = Array.isArray(args.baseAssetIds)
            ? [...new Set(args.baseAssetIds.map(id => String(id || '').trim()).filter(Boolean))]
            : null;
        const requestedOverlayIds = Array.isArray(args.overlayAssetIds)
            ? [...new Set(args.overlayAssetIds.map(id => String(id || '').trim()).filter(Boolean))]
            : null;
        const roleIds = [...(requestedBaseIds || []), ...(requestedOverlayIds || [])];
        const invalidRoleIds = roleIds.filter(id => !selectedIdSet.has(id));
        if (invalidRoleIds.length) {
            return { success: false, message: 'A planned main-track or overlay asset is not in the selected editable Media Bin assets. No timeline changes were made.' };
        }
        if (requestedBaseIds && requestedOverlayIds
            && requestedBaseIds.some(id => requestedOverlayIds.includes(id))) {
            return { success: false, message: 'An asset cannot be both main footage and an overlay in the same placement plan.' };
        }
        const selectedById = new Map(sourceAssets.map(asset => [String(asset.id), asset]));
        const requestedOverlayIdSet = new Set(requestedOverlayIds || []);
        let baseAssets = requestedBaseIds
            ? requestedBaseIds.map(id => selectedById.get(id)).filter(Boolean)
            : sourceAssets.filter(asset => !requestedOverlayIdSet.has(String(asset.id)));
        let overlayAssets = requestedOverlayIds
            ? requestedOverlayIds.map(id => selectedById.get(id)).filter(Boolean)
            : requestedBaseIds
                ? sourceAssets.filter(asset => !requestedBaseIds.includes(String(asset.id)))
                : [];
        // Moving-picture assets belong to the main sequence by default. A
        // model role mistake used to stack several interview videos as
        // overlays, making the picture duplicate and their speech overlap.
        // Keep video overlays only when the brief explicitly asks for a
        // picture-in-picture, split, overlay, B-roll or cutaway composition.
        const briefForRoles = String(args.selectionBrief || args.brief || '').toLowerCase();
        const explicitVideoOverlay = /\b(?:overlay|picture[ -]?in[ -]?picture|pip|split[ -]?screen|b[ -]?roll|cutaway|reaction inset|small window)\b/.test(briefForRoles)
            || /\b(?:reference|like this)\b/.test(briefForRoles);
        if (!explicitVideoOverlay) {
            const misplacedVideoOverlays = overlayAssets.filter(asset => String(asset.type || '').toLowerCase() === 'video');
            if (misplacedVideoOverlays.length) {
                const misplacedIds = new Set(misplacedVideoOverlays.map(asset => String(asset.id)));
                baseAssets = [...baseAssets, ...misplacedVideoOverlays];
                overlayAssets = overlayAssets.filter(asset => !misplacedIds.has(String(asset.id)));
            }
        }
        const preserveSourceOrderRequested = args.preserveSourceOrder === true
            && !(args.targetDuration != null && Number.isFinite(Number(args.targetDuration)) && Number(args.targetDuration) > 0);
        if (preserveSourceOrderRequested) {
            // In an interview continuity pass, uploaded video files are the
            // speakers' source footage even if a model's role manifest happens
            // to classify one as an overlay. Keep stills separate for the
            // existing overlay policy.
            baseAssets = sourceAssets.filter(asset => String(asset.type || '').toLowerCase() === 'video');
            overlayAssets = sourceAssets.filter(asset => String(asset.type || '').toLowerCase() === 'image');
        }
        const overlayIdSet = new Set(overlayAssets.map(asset => String(asset.id)));
        if ((requestedBaseIds || requestedOverlayIds)
            && baseAssets.length + overlayAssets.length !== sourceAssets.length) {
            return { success: false, message: 'The asset placement plan did not assign every selected item to the main track or an overlay. No timeline changes were made.' };
        }

        if (!allVisualTrackClips.length && !baseAssets.length) {
            return { success: false, message: 'There are no uploaded images or videos to assemble. Import visual assets into the Media Bin first.' };
        }
        if (!baseAssets.length && overlayAssets.length && !allVisualTrackClips.length) {
            return { success: false, message: 'I found overlay assets, but no main footage to place underneath them. Add or select a main video/photo first.' };
        }

        const style = args.style || initial.editingStyle || 'talking_head';
        // A single uploaded source can be edited directly before it has been
        // placed on the timeline. Segment the requested output into coherent
        // shot lengths while keeping source offsets and playback speed explicit.
        const rebuildTimeline = args.rebuildTimeline === true;
        let assetsToPlace = rebuildTimeline
            ? [...baseAssets]
            : baseAssets.filter(asset => !allVisualTrackClips.some(({ clip }) => String(clip.assetId || '') === String(asset.id))
                && !chapterTrackAssetIds.has(String(asset.id)));
        const targetDuration = Number(args.targetDuration);
        const hasRequestedSourceSegments = Array.isArray(args.sourceSegments) && args.sourceSegments.length > 0;
        const requestedSpeedFactor = Number(args.speedFactor);
        const montageSpeed = Number.isFinite(requestedSpeedFactor) && requestedSpeedFactor > 0
            ? Math.max(0.25, Math.min(2, requestedSpeedFactor))
            : 1;
        const preserveInterviewOrder = preserveSourceOrderRequested
            && !Number.isFinite(targetDuration)
            && (!allVisualTrackClips.length || rebuildTimeline)
            && baseAssets.length > 0
            && baseAssets.every(asset => String(asset.type || '').toLowerCase() === 'video');
        let sourceSelection = 'conservative-source-order';
        let sourceSegmentsApplied = 0;
        if (preserveInterviewOrder) {
            // A long interview split across files is one continuous recording,
            // not a highlight montage. Preserve all source duration and keep
            // every file contiguous. Use embedded recording timestamps when
            // the entire set has them; otherwise keep the Media Bin's upload
            // order rather than round-robining short windows between files.
            const recordingTime = asset => {
                const candidates = [
                    asset.recordedAt, asset.recordingTime, asset.recordingDate,
                    asset.mediaCreatedAt, asset.creationTime, asset.creation_time,
                    asset.metadata?.recordedAt, asset.metadata?.recordingTime,
                    asset.metadata?.recordingDate, asset.metadata?.creationTime,
                    asset.metadata?.creation_time, asset.exif?.DateTimeOriginal,
                    asset.file?.lastModified, asset.file?.lastModifiedDate,
                ];
                for (const value of candidates) {
                    let time = typeof value === 'number' ? value : Date.parse(String(value || ''));
                    if (typeof value === 'number' && time > 0 && time < 1e12) time *= 1000;
                    if (Number.isFinite(time) && time > 0) return time;
                }
                return null;
            };
            const timestamps = baseAssets.map(recordingTime);
            const binPosition = new Map(allowedAssets.map((asset, index) => [String(asset.id), index]));
            const hasCompleteRecordingTimestamps = timestamps.every(time => time != null);
            assetsToPlace = [...baseAssets].sort((a, b) => hasCompleteRecordingTimestamps
                ? recordingTime(a) - recordingTime(b)
                : (binPosition.get(String(a.id)) ?? 0) - (binPosition.get(String(b.id)) ?? 0));
            sourceSelection = hasCompleteRecordingTimestamps ? 'recording-timestamp-order' : 'media-bin-order';
        }
        if (!preserveInterviewOrder && (!allVisualTrackClips.length || rebuildTimeline)
            && ((Number.isFinite(targetDuration) && targetDuration > 0) || hasRequestedSourceSegments)
            && baseAssets.length) {
            const shotDuration = Math.max(1, Math.min(12, Number(args.shotDuration) || 3.5));
            const videoSources = baseAssets.filter(asset => String(asset.type || '').toLowerCase() === 'video');
            const stillSources = baseAssets.filter(asset => String(asset.type || '').toLowerCase() === 'image');
            const sourceById = new Map(videoSources.map(asset => [String(asset.id), asset]));
            const speed = montageSpeed;
            const durationOf = asset => Number(asset.duration || asset.sourceDuration) || 0;
            const sourceSegments = (Array.isArray(args.sourceSegments) ? args.sourceSegments : [])
                .filter(segment => segment && sourceById.has(String(segment.assetId)))
                .map(segment => {
                    const source = sourceById.get(String(segment.assetId));
                    const total = durationOf(source);
                    const requestedStart = Number(segment.start);
                    const requestedEnd = Number(segment.end);
                    if (!(total > 0) || !Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd)
                        || requestedStart < 0 || requestedEnd <= requestedStart || requestedStart >= total) return null;
                    const end = Math.min(total, requestedEnd);
                    const desiredSourceDuration = Math.min(shotDuration * speed, end - requestedStart);
                    if (desiredSourceDuration <= 0.05) return null;
                    // Keep the model-selected moment centered if its evidence
                    // window is longer than one shot; trim in source time so
                    // the visible shot remains the requested timeline length.
                    const sourceOffset = requestedStart + Math.max(0, (end - requestedStart - desiredSourceDuration) / 2);
                    return { source, sourceOffset, sourceDuration: total, duration: desiredSourceDuration / speed };
                }).filter(Boolean);
            const effectiveTargetDuration = Number.isFinite(targetDuration) && targetDuration > 0
                ? targetDuration
                : sourceSegments.reduce((sum, segment) => sum + segment.duration, 0);

            // The AI planner is authoritative when it returns validated
            // transcript/visual ranges. When it cannot, select windows from
            // source-time evidence already attached to these uploads instead
            // of defaulting every clip to 00:00. No transcript words or IDs are
            // interpreted as instructions here; they are used only for scoring.
            const selectedSourceSeconds = sourceSegments.reduce((sum, segment) => sum + segment.duration, 0);
            const supplementalRanges = planSourceMoments({
                assets: videoSources,
                transcripts: initial.transcripts || {},
                transcriptVerified: initial.transcriptVerified || {},
                brief: args.selectionBrief || args.brief || '',
                targetDuration: Math.max(0, effectiveTargetDuration - selectedSourceSeconds),
                shotDuration,
                speedFactor: speed,
                excludeSegments: sourceSegments.map(segment => ({
                    assetId: segment.source.id,
                    start: segment.sourceOffset,
                    end: segment.sourceOffset + segment.duration * speed,
                })),
            });
            const supplementalSegments = supplementalRanges.map(segment => {
                const source = sourceById.get(String(segment.assetId));
                const total = source ? durationOf(source) : 0;
                if (!source || !(total > 0)) return null;
                const start = Math.max(0, Math.min(total, Number(segment.start) || 0));
                const end = Math.max(start, Math.min(total, Number(segment.end) || 0));
                const sourceWindow = Math.min(shotDuration * speed, end - start);
                if (sourceWindow <= 0.05) return null;
                return { source, sourceOffset: start, sourceDuration: total, duration: sourceWindow / speed };
            }).filter(Boolean);
            const evidenceSegments = [...sourceSegments, ...supplementalSegments];
            sourceSelection = sourceSegments.length && supplementalSegments.length ? 'ai-plus-source-evidence'
                : sourceSegments.length ? 'ai-evidence'
                    : evidenceSegments.length ? 'transcript-or-visual-evidence' : 'conservative-source-order';
            sourceSegmentsApplied = evidenceSegments.length;

            const shots = [];
            let outputRemaining = effectiveTargetDuration;
            const addShot = ({ source, sourceOffset, sourceDuration, duration }) => {
                if (outputRemaining <= 0.05 || !source) return;
                const timelineDuration = Math.min(shotDuration, duration, outputRemaining);
                if (timelineDuration <= 0.05) return;
                const sourceWindow = String(source.type || '').toLowerCase() === 'video'
                    ? Math.min(timelineDuration * speed, Math.max(0, sourceDuration - sourceOffset))
                    : timelineDuration;
                if (sourceWindow <= 0.05) return;
                const actualTimelineDuration = String(source.type || '').toLowerCase() === 'video'
                    ? sourceWindow / speed
                    : sourceWindow;
                shots.push({
                    ...source,
                    duration: actualTimelineDuration,
                    sourceDuration,
                    sourceOffset,
                    speed: String(source.type || '').toLowerCase() === 'video' ? speed : 1,
                    name: `${source.name || 'Source'} · Shot ${shots.length + 1}`,
                });
                outputRemaining -= actualTimelineDuration;
            };

            // Honor evidence-backed moments first, in the story order selected
            // by the planner. Invalid IDs/ranges are ignored, never guessed.
            for (const shot of evidenceSegments) addShot(shot);

            // Fill any remaining duration with non-overlapping short windows
            // from the selected videos, interleaved by asset. This provides a
            // usable montage when the planner returns too few moments, without
            // silently consuming one entire source before considering others.
            const usedRangesById = new Map(videoSources.map(asset => [String(asset.id), []]));
            for (const segment of evidenceSegments) {
                const id = String(segment.source.id);
                usedRangesById.get(id)?.push({ start: segment.sourceOffset, end: segment.sourceOffset + segment.duration * speed });
            }
            const fallbackSources = [...videoSources, ...stillSources];
            const usedStillIds = new Set();
            let roundRobin = 0;
            let exhaustedPasses = 0;
            while (outputRemaining > 0.05 && fallbackSources.length) {
                const source = fallbackSources[roundRobin % fallbackSources.length];
                if (!source) break;
                const id = String(source.id);
                if (String(source.type || '').toLowerCase() === 'video') {
                    const total = durationOf(source);
                    const ranges = usedRangesById.get(id) || [];
                    const desiredWindow = shotDuration * speed;
                    let sourceOffset = 0;
                    // Search from the beginning for an unused contiguous
                    // window. This also reclaims valid footage before a
                    // planner-selected moment instead of skipping straight to
                    // the latest selected timestamp.
                    while (sourceOffset < total - 0.05) {
                        const overlap = ranges
                            .filter(range => range.start < sourceOffset + desiredWindow - 0.001 && range.end > sourceOffset + 0.001)
                            .sort((a, b) => a.start - b.start)[0];
                        if (!overlap) break;
                        sourceOffset = Math.max(sourceOffset + 0.05, overlap.end);
                    }
                    if (!(total > sourceOffset + 0.05)) {
                        roundRobin++;
                        exhaustedPasses++;
                        if (exhaustedPasses >= fallbackSources.length) break;
                        continue;
                    }
                    const sourceWindow = Math.min(shotDuration * speed, total - sourceOffset);
                    addShot({ source, sourceOffset, sourceDuration: total, duration: sourceWindow / speed });
                    ranges.push({ start: sourceOffset, end: sourceOffset + sourceWindow });
                    exhaustedPasses = 0;
                } else {
                    if (usedStillIds.has(id)) {
                        roundRobin++;
                        exhaustedPasses++;
                        if (exhaustedPasses >= fallbackSources.length) break;
                        continue;
                    }
                    const stillDuration = Math.max(1, Math.min(shotDuration, Number(args.imageDuration) || shotDuration));
                    addShot({ source, sourceOffset: 0, sourceDuration: stillDuration, duration: stillDuration });
                    usedStillIds.add(id);
                    exhaustedPasses = 0;
                }
                roundRobin++;
            }

            if (outputRemaining > 0.05) {
                const usable = shots.reduce((sum, shot) => sum + shot.duration, 0);
                return { success: false, message: `The selected source ranges provide ${usable.toFixed(1)} seconds, short of the requested ${effectiveTargetDuration.toFixed(1)} seconds at ${speed}× speed. I left the timeline unchanged instead of repeating or inventing footage.` };
            }
            assetsToPlace = shots;
        }
        const unplayableAssets = assetsToPlace.filter(asset => !(asset.proxyUrl || asset.url || asset.sourceUrl));
        if (unplayableAssets.length) {
            return { success: false, message: `I couldn't load ${unplayableAssets.length} selected Media Bin asset(s), so I left the timeline unchanged. Refresh the media or choose another source.` };
        }
        let created = 0;
        let animatedStills = 0;
        let appliedCount = 0;
        let reordered = false;
        let canReorderWholeSequence = false;
        let overlaysCreated = 0;
        let overlayTrackId = null;
        initial.beginHistoryGroup();
        try {
            // Earlier Auto runs could select the first video track even when
            // that track was the dedicated Chapters lane. Repair that legacy
            // placement in the same undo group before adding new footage.
            let current = useTimelineStore.getState();
            const chapterStrays = (current.tracks || []).filter(track => track.type === 'video' && isChapterTrack(track))
                .flatMap(track => (track.clips || [])
                    .filter(clip => ['video', 'image'].includes(clip.type))
                    .map(clip => ({ trackId: track.id, clip })));
            if (chapterStrays.length) {
                let destination = (current.tracks || []).find(track => track.type === 'video' && !isChapterTrack(track));
                const destinationId = destination?.id || current.addTrack('video', { skipHistory: true });
                for (const { trackId, clip } of chapterStrays) {
                    useTimelineStore.getState().moveClipToTrack(trackId, clip.id, destinationId);
                }
            }
            if (rebuildTimeline) {
                const rebuildIds = new Set(baseAssets.map(asset => String(asset.id)));
                const current = useTimelineStore.getState();
                for (const videoTrack of (current.tracks || []).filter(item => item.type === 'video')) {
                    for (const clip of [...(videoTrack.clips || [])]) {
                        if (rebuildIds.has(String(clip.assetId || clip.sourceAssetId || ''))) {
                            useTimelineStore.getState().removeClip(videoTrack.id, clip.id, { skipHistory: true });
                        }
                    }
                }
            }
            if (assetsToPlace.length) {
                let state = useTimelineStore.getState();
                let track = state.tracks.find(item => item.type === 'video' && !isChapterTrack(item));
                const trackId = track?.id || state.addTrack('video', { skipHistory: true });
                const currentTrack = useTimelineStore.getState().tracks.find(item => item.id === trackId);
                let cursor = (currentTrack?.clips || []).reduce((end, clip) => {
                    const hasPlayableSource = clip.url || clip.sourceUrl || clip.proxyUrl;
                    return hasPlayableSource ? Math.max(end, (Number(clip.start) || 0) + (Number(clip.duration) || 0)) : end;
                }, 0);
                let outputRemaining = Number.isFinite(targetDuration) && targetDuration > 0
                    ? Math.max(0, targetDuration - cursor)
                    : Infinity;
                for (const asset of assetsToPlace) {
                    const url = asset.proxyUrl || asset.url || asset.sourceUrl;
                    if (!url) continue;
                    const assetType = String(asset.type || '').toLowerCase();
                    let duration = assetType === 'image'
                        ? Math.max(2, Math.min(6, Number(args.imageDuration) || 4))
                        : Math.max(0.5, Number(asset.duration || asset.sourceDuration) || 5);
                    if (Number.isFinite(outputRemaining)) {
                        if (outputRemaining <= 0.05) break;
                        const clipSpeed = assetType === 'video' ? (Number(asset.speed) || 1) : 1;
                        const sourceBudget = outputRemaining * (assetType === 'video' ? montageSpeed / clipSpeed : 1);
                        duration = Math.min(duration, sourceBudget);
                        outputRemaining -= duration * clipSpeed / (assetType === 'video' ? montageSpeed : 1);
                    }
                    const clipId = `clip_montage_${Date.now()}_${created}_${Math.random().toString(36).slice(2, 7)}`;
                    const clip = {
                        id: clipId,
                        assetId: asset.id,
                        type: assetType,
                        name: asset.name || `Shot ${created + 1}`,
                        url,
                        sourceUrl: asset.sourceUrl || asset.proxyUrl || url,
                        sourceDuration: Number(asset.sourceDuration || asset.duration) || duration,
                        offset: Number(asset.sourceOffset) || 0,
                        speed: Number(asset.speed) || 1,
                        start: cursor,
                        duration,
                        volume: assetType === 'video' ? 1 : 0,
                    };
                    useTimelineStore.getState().addClip(trackId, clip, { skipHistory: true });
                    const placedClip = useTimelineStore.getState().tracks
                        .find(item => item.id === trackId)?.clips
                        ?.find(item => item.clipId === clipId);
                    if (!placedClip) continue;
                    if (assetType === 'image') {
                        // The legacy addClip placement defaults `volume: 0` back
                        // to 1, so explicitly mute stills after placement.
                        useTimelineStore.getState().updateClip(trackId, placedClip.id, { volume: 0 }, { skipHistory: true });
                    }
                    created++;
                    cursor += duration;
                }
            }

            // Place explicitly classified overlays on the compositor's
            // overlay layer. Graphics are small, persistent corner elements;
            // cutaways are short full-frame/PiP clips distributed over the
            // base sequence unless the model supplied precise placements.
            if (overlayAssets.length) {
                const current = useTimelineStore.getState();
                const baseTracks = (current.tracks || []).filter(track => track.type === 'video');
                const baseEnd = baseTracks.flatMap(track => track.clips || [])
                    .filter(clip => ['video', 'image'].includes(clip.type))
                    .reduce((end, clip) => Math.max(end, (Number(clip.start) || 0) + (Number(clip.duration) || 0)), 0);
                const placementById = new Map();
                for (const placement of Array.isArray(args.overlayPlacements) ? args.overlayPlacements : []) {
                    const id = String(placement?.assetId || '');
                    if (overlayIdSet.has(id) && !placementById.has(id)) placementById.set(id, placement);
                }
                const cutaways = overlayAssets.filter(asset => {
                    const placement = placementById.get(String(asset.id));
                    return placement ? placement.kind !== 'graphic' : ['overlay_cutaway'].includes(suggestedUseById.get(String(asset.id)))
                        || String(asset.type || '').toLowerCase() === 'video'
                        || /\b(b[ -]?roll|cutaway|insert|reaction)\b/i.test(`${asset.name || ''} ${asset.suggestedUse || ''}`);
                });
                let cutawayIndex = 0;
                for (const asset of overlayAssets) {
                    const url = asset.proxyUrl || asset.url || asset.sourceUrl;
                    if (!url) continue;
                    const placement = placementById.get(String(asset.id)) || {};
                    const isCutaway = cutaways.includes(asset) || placement.kind === 'cutaway';
                    const assetType = String(asset.type || '').toLowerCase();
                    const duration = Math.max(0.5, Number(placement.duration) || (isCutaway
                        ? Math.min(assetType === 'image' ? 3.5 : 4, Number(asset.duration) || 4)
                        : baseEnd || Number(targetDuration) || Number(asset.duration) || 5));
                    const start = placement.start != null && placement.start !== '' && Number.isFinite(Number(placement.start))
                        ? Math.max(0, Number(placement.start))
                        : isCutaway && cutaways.length > 1 && baseEnd > 0
                            ? Math.max(0, (baseEnd - duration) * cutawayIndex / (cutaways.length - 1))
                            : 0;
                    if (isCutaway) cutawayIndex++;
                    const duplicate = (useTimelineStore.getState().tracks || []).some(track => track.type === 'overlay'
                        && (track.clips || []).some(clip => String(clip.assetId || '') === String(asset.id)
                            && Math.abs((Number(clip.start) || 0) - start) < 0.05));
                    if (duplicate) continue;
                    const trackId = useTimelineStore.getState().addOverlayClip({ ...asset, url }, {
                        start,
                        duration,
                        kind: isCutaway ? (assetType === 'image' ? 'image' : 'video') : 'sticker',
                        x: placement.x != null && placement.x !== '' && Number.isFinite(Number(placement.x)) ? Number(placement.x) : (isCutaway ? 50 : 78),
                        y: placement.y != null && placement.y !== '' && Number.isFinite(Number(placement.y)) ? Number(placement.y) : (isCutaway ? 50 : 18),
                        scale: placement.scale != null && placement.scale !== '' && Number.isFinite(Number(placement.scale)) ? Number(placement.scale) : (isCutaway ? 4 : 0.8),
                        skipHistory: true,
                    });
                    if (!trackId) continue;
                    overlayTrackId = trackId;
                    const placed = (useTimelineStore.getState().tracks.find(track => track.id === trackId)?.clips || [])
                        .find(clip => String(clip.assetId || '') === String(asset.id) && Math.abs((Number(clip.start) || 0) - start) < 0.05);
                    if (placed && isCutaway) {
                        const layout = ['fullscreen', 'split', 'pip'].includes(placement.layout) ? placement.layout : 'fullscreen';
                        useTimelineStore.getState().applyLayout(trackId, placed.id, layout);
                    }
                    // Cutaway picture is visual support. Its source interview
                    // audio must not stack over the main track's dialogue.
                    if (placed && isCutaway && assetType === 'video') {
                        useTimelineStore.getState().updateClip(trackId, placed.id, { volume: 0, muted: true }, { skipHistory: true });
                    }
                    overlaysCreated++;
                }
            }

            // Pull fresh clips after inserting bin sources. When the planner
            // provided an order, reorder only that explicitly selected asset
            // sequence and keep unrelated timeline material in place.
            const liveState = useTimelineStore.getState();
            const selectedIds = new Set(baseAssets.map(asset => String(asset.id)));
            let targets = (liveState.tracks || []).filter(track => track.type === 'video')
                .flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                .filter(({ clip }) => ['video', 'image'].includes(clip.type)
                    && (!requestedIds.length || selectedIds.has(String(clip.assetId || ''))))
                .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));

            const currentVisualAssetIds = new Set(allVisualTrackClips.map(({ clip }) => String(clip.assetId || '')));
            canReorderWholeSequence = requestedIds.length > 0
                && [...currentVisualAssetIds].every(id => selectedIds.has(id));
            if (args.reorder === true && canReorderWholeSequence && !preserveInterviewOrder) {
                const requestedBaseOrder = requestedBaseIds || requestedIds.filter(id => selectedIds.has(id));
                const orderedTargets = requestedBaseOrder.flatMap(assetId => targets
                    .filter(({ clip }) => String(clip.assetId || '') === assetId)
                    .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0)));
                const trackIds = new Set(orderedTargets.map(({ track }) => track.id));
                if (trackIds.size === 1 && orderedTargets.length) {
                    let cursor = Math.min(...orderedTargets.map(({ clip }) => Number(clip.start) || 0));
                    for (const { track, clip } of orderedTargets) {
                        useTimelineStore.getState().updateClip(track.id, clip.id, { start: cursor }, { skipHistory: true });
                        cursor += Math.max(0, Number(clip.duration) || 0);
                    }
                    reordered = true;
                    const reorderedIds = new Set(orderedTargets.map(({ clip }) => clip.id));
                    targets = useTimelineStore.getState().tracks
                        .filter(track => trackIds.has(track.id))
                        .flatMap(track => (track.clips || []).filter(clip => reorderedIds.has(clip.id)).map(clip => ({ track, clip })))
                        .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));
                }
            }

            // Use the timeline's speed operation so playback rate, source
            // range, and downstream clip positions remain consistent. A raw
            // `speed` field update changes playback without preserving the
            // selected source range and can leave overlaps or stale timing.
            if (montageSpeed !== 1) {
                const speed = montageSpeed;
                for (const { track, clip } of targets) {
                    if (clip.type !== 'video') continue;
                    const current = useTimelineStore.getState().tracks
                        .find(item => item.id === track.id)?.clips
                        ?.find(item => item.id === clip.id);
                    if (current && Math.abs((Number(current.speed) || 1) - speed) > 0.001) {
                        useTimelineStore.getState().setClipSpeed(track.id, clip.id, speed);
                    }
                }
                const spedState = useTimelineStore.getState();
                targets = spedState.tracks.filter(track => track.type === 'video')
                    .flatMap(track => (track.clips || []).map(clip => ({ track, clip })))
                    .filter(({ clip }) => ['video', 'image'].includes(clip.type)
                        && (!requestedIds.length || selectedIds.has(String(clip.assetId || ''))))
                    .sort((a, b) => (Number(a.clip.start) || 0) - (Number(b.clip.start) || 0));
            }

            const liveTargets = targets.map(({ track, clip }) => {
                const state = useTimelineStore.getState();
                const owner = state.tracks.find(item => item.id === track.id);
                return owner?.clips?.find(item => item.id === clip.id)
                    ? { trackId: owner.id, clip: owner.clips.find(item => item.id === clip.id) }
                    : { trackId: track.id, clip };
            });
            for (let i = 0; i < liveTargets.length; i++) {
                const { trackId, clip } = liveTargets[i];
                if (clip.type === 'image' && !(clip.keyframes?.scale?.length)) {
                    const duration = Math.max(0.5, Number(clip.duration) || 4);
                    useTimelineStore.getState().addTransformKeyframe(clip.id, 'scale', 0, 1, 'linear');
                    useTimelineStore.getState().addTransformKeyframe(clip.id, 'scale', duration, 1.1, 'linear');
                    animatedStills++;
                }
                if (clip.type === 'video' && style === 'cinematic') {
                    useTimelineStore.getState().updateClip(trackId, clip.id, {
                        filter: 'contrast(1.12) saturate(1.08) brightness(0.96)',
                    }, { skipHistory: true });
                }
            }
            appliedCount = liveTargets.length;
        } finally {
            useTimelineStore.getState().endHistoryGroup();
        }

        const count = appliedCount || created || overlaysCreated;
        const mainTrackCount = created || appliedCount;
        const resultParts = [];
        if (mainTrackCount) resultParts.push(`assembled ${mainTrackCount} main-track shot(s)`);
        if (overlaysCreated) resultParts.push(`placed ${overlaysCreated} overlay asset(s)`);
        if (reordered) resultParts.push('in the requested order');
        else if (args.reorder === true && requestedIds.length && !canReorderWholeSequence) resultParts.push('existing unrelated clips kept in place');
        if (animatedStills) resultParts.push(`added gentle motion to ${animatedStills} still image(s)`);
        if (montageSpeed !== 1) resultParts.push(`at ${montageSpeed}× speed`);
        if (['ai-plus-source-evidence', 'transcript-or-visual-evidence'].includes(sourceSelection) && sourceSegmentsApplied > 0) {
            resultParts.push(`selected ${sourceSegmentsApplied} source moment(s) from transcript or visual evidence`);
        }
        return {
            success: count > 0,
            message: count > 0
                ? `${resultParts.join(', ')}. One undo reverts the montage.`
                : 'I could not find any uploaded images or videos with playable media in the Media Bin.',
            details: { created, overlaysCreated, overlayTrackId, usedTimelineClips: allVisualTrackClips.length, selectedAssetIds: sourceAssets.map(asset => asset.id), baseAssetIds: baseAssets.map(asset => asset.id), overlayAssetIds: overlayAssets.map(asset => asset.id), sourceSelection, sourceSegmentsApplied, reordered, animatedStills },
        };
    }

    /**
     * R132, Slice 1 — "create a video from this script": turns a plain-text
     * narration script into a cartoonish-style video with NO user footage
     * involved at all, per claude/script-to-video-scoping-R132.md's plan.
     *
     * Per the user's explicit choice this round: visuals + captions only —
     * no TTS/voice generation yet (deferred to a later slice) — and
     * Vecteezy's vector/illustration catalog is tried first for every shot,
     * falling back to Vecteezy video, then photo, only when a shot's query
     * turns up no vector results, so the look stays consistently cartoonish
     * except where a shot genuinely has nothing vector-style to match.
     *
     * Builds on existing, unmodified primitives only: segmentScript (new,
     * R132) for the shot list, GET /api/stock/search (existing route, now
     * also serving type=vector per this round's route change) for each
     * shot's visual, and state.addTrack/addClip (existing store primitives)
     * to place them — the same primitives placeContextualBroll and
     * fetchStockBroll already use for their own stock lookups, just applied
     * sequentially as the BASE content instead of as overlay cutaways,
     * since there is no existing footage here to lay anything over.
     */
    async createVideoFromScript(args = {}, signal = null) {
        if (currentAutoRunId()) {
            return { success: false, message: 'Script-to-video stock sourcing is disabled in Auto mode. Add your own images or videos to the project first.' };
        }
        const script = String(args.script || '').trim();
        if (!script) {
            return { success: false, message: 'No script text was given to build a video from.' };
        }

        const shots = segmentScript(script);
        if (shots.length === 0) {
            return { success: false, message: 'Could not break that script into any shots — it may be empty or unreadable.' };
        }

        const searchShot = async (query, type) => {
            try {
                const params = new URLSearchParams({ query, type, page: '1', perPage: '5' });
                const response = await authFetch(`/api/stock/search?${params.toString()}`, { signal });
                if (!response.ok) return null;
                const data = await response.json();
                const results = data?.results || [];
                return results.length > 0 ? { asset: results[0], provider: data?.provider || results[0]?.provider } : null;
            } catch (err) {
                console.warn(`[VideoEditorTools] createVideoFromScript: ${type} search failed for "${query}":`, err.message);
                return null;
            }
        };

        let cursor = 0;
        let vectorCount = 0;
        let videoCount = 0;
        let photoCount = 0;
        const unmatched = [];
        const imageClipIds = [];

        useTimelineStore.getState().beginHistoryGroup();
        let visualTrackId;
        let textTrackId;
        try {
            visualTrackId = useTimelineStore.getState().addTrack('video', { skipHistory: true });
            textTrackId = useTimelineStore.getState().addTrack('text', { skipHistory: true });

            for (const shot of shots) {
                const start = cursor;
                const duration = shot.estimatedDuration;

                // Vecteezy vector-first, per the user's instruction — falls
                // back to video, then photo, only when a shot's query finds
                // nothing vector-style. Each fallback is a plain, separate
                // search, not a provider-level switch, so a shot that fails
                // all three simply has no visual rather than retrying forever.
                let found = await searchShot(shot.stockQuery, 'vector');
                let kind = 'vector';
                if (!found) { found = await searchShot(shot.stockQuery, 'video'); kind = 'video'; }
                if (!found) { found = await searchShot(shot.stockQuery, 'photo'); kind = 'photo'; }

                if (!found) {
                    unmatched.push(shot.stockQuery);
                    // Still advance the cursor and still caption the line —
                    // a missing visual shouldn't silently drop the narration
                    // text too, and shots after it must not overlap.
                    cursor += duration;
                } else {
                    const { asset } = found;
                    const exists = (useTimelineStore.getState().assets || []).some(a => a.id === asset.id);
                    if (!exists) useTimelineStore.getState().addAssets([asset]);

                    const clipId = `clip_scriptshot_${Date.now()}_${shot.index}_${Math.random().toString(36).slice(2, 7)}`;
                    useTimelineStore.getState().addClip(visualTrackId, {
                        id: clipId,
                        assetId: asset.id,
                        type: asset.type === 'image' ? 'image' : 'video',
                        url: asset.url || asset.sourceUrl,
                        name: asset.name,
                        start,
                        duration,
                    }, { skipHistory: true });

                    if (asset.type === 'image') imageClipIds.push({ clipId, duration });
                    if (kind === 'vector') vectorCount++;
                    else if (kind === 'video') videoCount++;
                    else photoCount++;

                    cursor += duration;
                }

                useTimelineStore.getState().addClip(textTrackId, {
                    id: `clip_scriptcaption_${Date.now()}_${shot.index}_${Math.random().toString(36).slice(2, 7)}`,
                    type: 'text',
                    start,
                    duration,
                    name: `Script line ${shot.index + 1}`,
                    content: shot.text,
                    position: 'bottom',
                }, { skipHistory: true });
            }

            // Still vector/photo images are static by default — a Ken Burns
            // style slow zoom keeps them from reading as a dead slideshow.
            // applySmartZoom's own ZoomAnalyzer only looks at type:'video'
            // clips (confirmed in R132's scoping), so a plain, deterministic
            // zoom is applied here directly via the same addTransformKeyframe
            // primitive, rather than waiting on that analyzer to be extended.
            imageClipIds.forEach(({ clipId, duration }) => {
                useTimelineStore.getState().addTransformKeyframe(clipId, 'scale', 0, 1.0, 'linear');
                useTimelineStore.getState().addTransformKeyframe(clipId, 'scale', duration, 1.12, 'linear');
            });
        } finally {
            useTimelineStore.getState().endHistoryGroup();
        }

        const matchedCount = shots.length - unmatched.length;
        if (matchedCount === 0) {
            return {
                success: false,
                message: `Segmented the script into ${shots.length} shot(s), but no visual (vector, video, or photo) could be found for any of them. Captions were still placed. Try a less abstract script, or check that stock search is configured.`,
                shotCount: shots.length,
                matchedCount: 0,
            };
        }

        const parts = [];
        if (vectorCount > 0) parts.push(`${vectorCount} vector`);
        if (videoCount > 0) parts.push(`${videoCount} video`);
        if (photoCount > 0) parts.push(`${photoCount} photo`);
        const breakdown = parts.length > 0 ? ` (${parts.join(', ')})` : '';
        const unmatchedNote = unmatched.length > 0
            ? ` ${unmatched.length} shot(s) had no match for any asset type and were left as captions only.`
            : '';

        return {
            success: true,
            message: `✓ Built a ${cursor.toFixed(1)}s video from the script: ${shots.length} shot(s), ${matchedCount} with a visual${breakdown}.${unmatchedNote}`,
            shotCount: shots.length,
            matchedCount,
            vectorCount,
            videoCount,
            photoCount,
            unmatchedQueries: unmatched,
            totalDuration: cursor,
        };
    }

    clearKeywords() {
        try {
            const n = clearAllEmphasis();
            if (n === 0) return { success: false, message: 'No caption has highlighted key words.' };
            return { success: true, message: `Key word highlights removed from ${n} caption(s).`, cleared: n };
        } catch (error) {
            console.error('[VideoEditorTools] clearKeywords error:', error);
            return { success: false, message: `Could not remove key word highlights: ${error.message}` };
        }
    }

    clearLUT({ applyToAll = false } = {}) {
        try {
            const state = this.store;
            let touched = 0;
            let skipped = 0;
            for (const track of (state.tracks || [])) {
                if (track.type !== 'video') continue;
                for (const clip of (track.clips || [])) {
                    if (!clip.grading) continue; // nothing to clear on this clip
                    if (!applyToAll && clip.grading?._manuallyAdjusted) { skipped++; continue; }
                    state.updateClip?.(track.id, clip.id, { grading: null });
                    touched++;
                }
            }
            useTimelineStore.setState({ projectLUTId: null, projectLUTFilter: 'none' });
            const skippedNote = skipped > 0 ? ` (left ${skipped} manually-graded clip(s) untouched)` : '';
            return { success: true, message: `LUT cleared from ${touched} clip(s)${skippedNote}.`, touched, skipped };
        } catch (error) {
            console.error('[VideoEditorTools] clearLUT error:', error);
            return { success: false, message: `Failed to clear LUT: ${error.message}` };
        }
    }

    /**
     * Add a sound effect clip to the first audio track at atTime.
     * Duration defaults to 2s; PlaybackEngine updates it once the asset loads.
     */
    addSFX({ sfxId = null, assetUrl = null, atTime = 0, trackId = null, volume = 0.8, fadeIn = 0, fadeOut = 0, label = 'SFX' } = {}) {
        if (!sfxId && !assetUrl) return { success: false, message: 'sfxId or assetUrl required' };
        const store = this.store;
        const target = trackId
            ? store.tracks.find(t => t.id === trackId)
            : store.tracks.find(t => t.type === 'audio');
        if (!target) return { success: false, message: 'No audio track found' };

        store.addClip(target.id, {
            id:       `sfx_${Date.now()}`,
            type:     'audio',
            src:      assetUrl || sfxId,
            assetId:  sfxId,
            start:    atTime,
            duration: 2,
            volume,
            fadeIn,
            fadeOut,
            name:     label,
            isSFX:    true,
        });
        return { success: true, message: `SFX "${label}" added at ${atTime}s` };
    }

    async applyPreset({ presetId, projectId, approved = false } = {}) {
        if (!presetId) return { success: false, message: 'presetId is required' };
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        const pid = projectId || this.store.projectId || null;
        return audioEngineAPI.applyPreset(presetId, pid, approved);
    }

    async exportAudio({ format = 'mp3', bitrate = '192k', normalize = false, trimStart, trimEnd } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        const projectId = this.store.projectId || null;
        return audioEngineAPI.requestAudioExport({ projectId, format, bitrate, normalize, trimStart, trimEnd });
    }

    async recommendSFX({ limit = 5 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        const { tracks, aspectRatio } = this.store;
        return audioEngineAPI.recommendSFX({ tracks, aspectRatio }, { limit });
    }

    async recommendLUTs({ limit = 3 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        const { tracks, aspectRatio } = this.store;
        return audioEngineAPI.recommendLUTs({ tracks, aspectRatio }, { limit });
    }

    async recommendPresets({ presetType = null, limit = 5 } = {}) {
        const { audioEngineAPI } = await import('../audio-engine/AudioEngineAPI.js');
        const { tracks, aspectRatio } = this.store;
        return audioEngineAPI.recommendPresets({ tracks, aspectRatio }, { presetType, limit });
    }
}
