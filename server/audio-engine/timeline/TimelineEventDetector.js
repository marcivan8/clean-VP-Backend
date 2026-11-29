'use strict';

/**
 * server/audio-engine/timeline/TimelineEventDetector.js
 *
 * Analyses a timeline state snapshot and emits TimelineEvent objects.
 *
 * Detects:
 *   HARD_CUT     — adjacent clips with no gap/overlap
 *   SOFT_CUT     — adjacent clips with short crossfade
 *   ZOOM_IN/OUT  — clips with zoom metadata
 *   SILENCE_START/END — silence segments from prior analysis
 *   TEXT_APPEARS  — text/caption clips appearing
 *   B_ROLL_START  — secondary video clips starting
 *   SCENE_CHANGE  — large visual jump between clips
 *   AUDIO_PEAK    — audio track peak markers
 *   CHAPTER_START — marker clips (clip.isChapter || clip.type==='marker'
 *                    on a video-type track; created by
 *                    VideoEditorTools.analyzeStructure() from detected
 *                    content sections — this detector only consumes them)
 *   SPEAKER_CHANGE — diarization speaker changes
 *
 *   REVEAL           — caption/text wording that reads as a reveal, or a big
 *                       push-in following a pause (R68 — heuristic, no LLM call)
 *   PUNCHLINE_DETECTED — a silence gap immediately followed by a loud audio
 *                       peak — the setup/pause/payoff shape of a punchline
 *   EMPHASIS_MOMENT   — a standalone loud audio peak not already claimed as
 *                       a punchline
 *   EMOTIONAL_BEAT    — a soft-cut/silence gap covered by caption wording
 *                       that reads as emotionally weighted
 *
 * These four (plus CHAPTER_START, retargeted below) are documented in
 * AnimationKnowledgeGraph.js as the semantic events the "AI Animation
 * Intelligence" feature (R68/R79) acts on — this file only detects them
 * (and, for CHAPTER_START, points them at the right clip); it does not
 * decide what animation or SFX to apply.
 *
 * Detection is synchronous and runs in O(n) over clips.
 */

const { TimelineEventType } = require('../types.js');

// ── Constants ──────────────────────────────────────────────────────────────────

const HARD_CUT_GAP_MS      = 80;   // ≤ 80ms gap between clips = hard cut
const SOFT_CUT_DURATION_MS = 600;  // ≤ 600ms crossfade = soft cut
const SILENCE_THRESHOLD_S  = 0.25; // gap in seconds counted as silence gap

// R68 semantic-event heuristic thresholds. All heuristics run against
// signals this file already computes or that already exist on clips —
// no LLM call, per the confirmed "heuristic-based on existing signals" scope.
const PUNCHLINE_PEAK_WINDOW_S = 1.2;  // silence→peak gap read as comedic timing
const PUNCHLINE_PEAK_DB       = -8;   // peak loudness above this counts
const EMPHASIS_PEAK_DB        = -4;   // standalone peak this loud reads as emphasis
const REVEAL_ZOOM_THRESHOLD   = 1.3;  // a push bigger than plain ZOOM_IN's 1.05 reads as a reveal
const EMOTIONAL_SILENCE_S     = 1.0;  // a pause this long, near matching wording, reads as a beat

// A pause in the SPEECH this long (from word timings) counts as a silence.
// Gaps between clips are rare once a video has been cleaned up (clips are
// packed back to back), so without the words no pause, and therefore no
// punchline or emotional beat, could ever be found.
const SPEECH_PAUSE_S = 0.5;

// Whole-word match that works with accented letters (\b treats "é" as a
// non-word character, so /\bdécouvrez\b/ never matched French).
const wordsRegex = (alternatives) =>
    new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'iu');

// English + French. Apostrophes are normalised to ' before matching.
const REVEAL_KEYWORDS = wordsRegex([
    "reveal(?:ing|ed)?", 'introduc(?:e|ing)', "here'?s", 'check (?:this|it) out', 'behold',
    'unveil(?:ing|ed)?', 'presenting', 'meet the', 'watch this', 'the secret', 'the truth is',
    'voici', 'je vous présente', 'découvr(?:ez|ir|e)', 'regardez(?: bien| ça)?', 'le secret',
    'la vérité', 'révél(?:er|e|é|ation)', 'dévoil(?:er|e|é)', 'vous allez voir',
]);
const EMOTIONAL_KEYWORDS = wordsRegex([
    'love', 'miss(?:ed|ing)?', 'sorry', 'goodbye', 'remember', 'thank you', 'proud', 'hurts?', 'heart', 'cry(?:ing)?',
    "je t'aime", 'aime(?:r|z)?', 'amour', 'manque(?:s|r)?', 'désolée?', 'pardon', 'au revoir', 'adieu',
    'souviens', 'souvenirs?', 'merci', 'fière?', 'cœur', 'coeur', 'pleur(?:e|er|é|s)?', 'larmes?', 'triste',
]);

/** The words of a text/caption clip, whichever field holds them (captions made by the app use `content`). */
function clipText(clip) {
    return String(clip?.text || clip?.content || clip?.caption || clip?.name || '').replace(/[’‘]/g, "'");
}

class TimelineEventDetector {
    /**
     * Detect all timeline events from a project state snapshot.
     *
     * @param {Object} projectState — lightweight snapshot from ContextEngine/useBrain
     * @returns {import('../types').TimelineEvent[]}  detected events
     */
    detect(projectState) {
        const events = [];
        const tracks = projectState?.tracks || [];

        for (const track of tracks) {
            if (!track) continue;

            const clips = track.clips || [];
            const type  = track.type || 'video';

            if (type === 'video') {
                this._detectVideoEvents(clips, track, events);
            } else if (type === 'audio') {
                this._detectAudioEvents(clips, track, events);
            } else if (type === 'text') {
                this._detectTextEvents(clips, track, events);
            }
        }

        // Pauses in the speech itself (timeline-time words, sent by the
        // animate command as projectState.words).
        this._detectSpeechPauses(projectState?.words, events);

        // R68 — semantic events derive from the structural events + clip
        // wording above, so they run as a second pass once those exist.
        this._detectSemanticEvents(tracks, events, projectState?.words);

        // R79 — a CHAPTER_START event's clipId, as detected in
        // _detectVideoEvents above, is the structural marker clip (R77) —
        // isChapter/type:'marker', rendered nowhere (see this class's own
        // CHAPTER_START doc comment at the top of the file). Nothing visible
        // can animate off that id. Retarget onto the real visible chapter
        // title-card clip (R78-followup) when one has been placed.
        this._retargetChapterEventsToTitleCards(tracks, events);

        // Sort by timeline position
        events.sort((a, b) => a.timelineTime - b.timelineTime);
        return events;
    }

    /**
     * SILENCE_START / SILENCE_END for every pause of SPEECH_PAUSE_S or more
     * between consecutive words. Words are timeline time. No-op without words.
     * @private
     */
    _detectSpeechPauses(words, events) {
        if (!Array.isArray(words) || words.length < 2) return;
        const ws = words
            .map(w => ({ start: Number(w?.start), end: Number(w?.end) }))
            .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end))
            .sort((a, b) => a.start - b.start);
        for (let i = 0; i < ws.length - 1; i++) {
            const gap = ws[i + 1].start - ws[i].end;
            if (gap < SPEECH_PAUSE_S) continue;
            events.push({ eventType: TimelineEventType.SILENCE_START, timelineTime: ws[i].end, clipId: null, trackId: null, metadata: { durationS: gap, via: 'speech' } });
            events.push({ eventType: TimelineEventType.SILENCE_END, timelineTime: ws[i + 1].start, clipId: null, trackId: null, metadata: { durationS: gap, via: 'speech' } });
        }
    }

    // ── Semantic events (R68 — AI Animation Intelligence) ─────────────────────

    /**
     * Detect REVEAL, PUNCHLINE_DETECTED, EMPHASIS_MOMENT and EMOTIONAL_BEAT
     * purely from signals already present on `events` (silence gaps, audio
     * peaks, soft cuts), `tracks`, and `speechWords` (caption/transcript
     * wording, zoom). No LLM
     * call — every check here is a threshold or keyword match against data
     * this detector or an earlier analysis pass already produced.
     * @private
     */
    _detectSemanticEvents(tracks, events, speechWords = []) {
        const silenceEnds  = events.filter(e => e.eventType === TimelineEventType.SILENCE_END);
        const silenceStarts = events.filter(e => e.eventType === TimelineEventType.SILENCE_START);
        const audioPeaks   = events.filter(e => e.eventType === TimelineEventType.AUDIO_PEAK);

        // Flatten text/caption clips once — several heuristics below need to
        // ask "is there wording near time T", so build the lookup up front
        // rather than re-scanning tracks per candidate.
        const textClips = [];
        for (const track of tracks) {
            if (!track || track.type !== 'text') continue;
            for (const clip of (track.clips || [])) {
                if (!clip) continue;
                const start = clip.startTime || clip.start || 0;
                const end   = clip.endTime || clip.end || (start + (clip.duration || 0));
                const text  = clipText(clip);
                textClips.push({ clip, start, end, text });
            }
        }

        // Captions are optional timeline layers. The editor also keeps the
        // authoritative ASR transcript separately as timed words, so use it
        // as semantic evidence too. Otherwise "animate" only found reveals
        // after captions had already been placed. Each phrase is grounded in
        // the original transcript and targets the visible video clip at its
        // timestamp; no text is generated here.
        const transcript = (Array.isArray(speechWords) ? speechWords : [])
            .map(word => ({
                start: Number(word?.start),
                end: Number(word?.end),
                text: String(word?.word ?? word?.text ?? word?.content ?? '').replace(/[’‘]/g, "'").trim(),
            }))
            .filter(word => Number.isFinite(word.start) && Number.isFinite(word.end) && word.end >= word.start && word.text)
            .sort((a, b) => a.start - b.start);
        const transcriptEvidence = [];
        const videoClips = (tracks || [])
            .filter(track => track?.type === 'video')
            .flatMap(track => (track.clips || []).map(clip => ({ track, clip })));
        for (let i = 0; i < transcript.length; i++) {
            let phrase = '';
            const target = videoClips.find(({ clip }) => {
                const start = Number(clip?.startTime ?? clip?.start ?? 0);
                const end = Number(clip?.endTime ?? clip?.end ?? (start + Number(clip?.duration || 0)));
                return transcript[i].start >= start - 0.05 && transcript[i].start < end + 0.001;
            });
            for (let j = i; j < Math.min(transcript.length, i + 8); j++) {
                if (j > i && transcript[j].start - transcript[j - 1].end > 0.8) break;
                phrase = `${phrase} ${transcript[j].text}`.trim();
                if (target) transcriptEvidence.push({
                    clip: target.clip,
                    trackId: target.track.id || null,
                    start: transcript[i].start,
                    end: transcript[j].end,
                    text: phrase,
                    via: 'transcript',
                });
                // Stop at sentence punctuation so a phrase cannot cross into
                // a semantically unrelated sentence.
                if (/[.!?…]$/.test(transcript[j].text)) break;
            }
        }
        const textEvidence = [
            ...textClips.map(({ clip, start, end, text }) => ({ clip, trackId: null, start, end, text, via: 'keyword' })),
            ...transcriptEvidence,
        ];

        // ── PUNCHLINE_DETECTED / EMPHASIS_MOMENT — both read off audio peaks ──
        // A peak that lands shortly after a silence gap has the setup/pause/
        // payoff shape of a punchline. A peak that's just loud on its own,
        // with no preceding pause, reads as emphasis instead. Each peak is
        // claimed by at most one of the two so they never double-fire.
        for (const peak of audioPeaks) {
            const db = peak.metadata?.db;
            if (typeof db !== 'number') continue;

            const precedingSilence = silenceEnds.find(s =>
                peak.timelineTime >= s.timelineTime &&
                (peak.timelineTime - s.timelineTime) <= PUNCHLINE_PEAK_WINDOW_S
            );

            if (precedingSilence && db >= PUNCHLINE_PEAK_DB) {
                events.push({
                    eventType:    TimelineEventType.PUNCHLINE_DETECTED,
                    timelineTime: peak.timelineTime,
                    clipId:       peak.clipId,
                    trackId:      peak.trackId,
                    metadata:     { db, silenceGapS: peak.timelineTime - precedingSilence.timelineTime },
                });
            } else if (db >= EMPHASIS_PEAK_DB) {
                events.push({
                    eventType:    TimelineEventType.EMPHASIS_MOMENT,
                    timelineTime: peak.timelineTime,
                    clipId:       peak.clipId,
                    trackId:      peak.trackId,
                    metadata:     { db },
                });
            }
        }

        // ── REVEAL — reveal-coded wording, or a big push-in ────────────────
        for (const { clip, trackId, start, text, via } of textEvidence) {
            if (REVEAL_KEYWORDS.test(text)) {
                const eventTime = start;
                const duplicate = events.some(e => e.eventType === TimelineEventType.REVEAL && Math.abs(e.timelineTime - eventTime) < 0.35 && e.clipId === (clip.id || null));
                if (duplicate) continue;
                events.push({
                    eventType:    TimelineEventType.REVEAL,
                    timelineTime: eventTime,
                    clipId:       clip.id || null,
                    trackId,
                    metadata:     { via, text: text.slice(0, 100) },
                });
            }
        }
        for (const track of tracks) {
            if (!track || track.type !== 'video') continue;
            for (const clip of (track.clips || [])) {
                if (!clip) continue;
                const zoom = clip.zoom || clip.zoomLevel || null;
                if (zoom && zoom >= REVEAL_ZOOM_THRESHOLD) {
                    events.push({
                        eventType:    TimelineEventType.REVEAL,
                        timelineTime: clip.startTime || clip.start || 0,
                        clipId:       clip.id || null,
                        trackId:      track.id || null,
                        metadata:     { via: 'push-in', zoomLevel: zoom },
                    });
                }
            }
        }

        // ── EMOTIONAL_BEAT — a real pause covered by emotionally-coded wording ──
        for (const silence of silenceStarts) {
            const durationS = silence.metadata?.durationS;
            if (typeof durationS !== 'number' || durationS < EMOTIONAL_SILENCE_S) continue;

            const nearbyWording = textEvidence.find(({ start, end, text }) =>
                EMOTIONAL_KEYWORDS.test(text) &&
                start <= silence.timelineTime + 0.5 &&
                end   >= silence.timelineTime - 2.0
            );
            if (nearbyWording) {
                events.push({
                    eventType:    TimelineEventType.EMOTIONAL_BEAT,
                    timelineTime: silence.timelineTime,
                    clipId:       nearbyWording.clip.id || null,
                    trackId:      nearbyWording.trackId || silence.trackId,
                    metadata:     { durationS, text: nearbyWording.text.slice(0, 100) },
                });
            }
        }
    }

    /**
     * R79 — retarget CHAPTER_START events from R77's invisible structural
     * marker clip onto R78-followup's real visible title-card TEXT clip
     * (placed on a track named exactly "Chapter Titles"), when one exists
     * at (approximately) the same timestamp.
     *
     * Same 0.5s epsilon R78-followup's own idempotency check uses when
     * deciding a title card already exists for a given boundary, so this
     * agrees with what actually placed the card rather than inventing a
     * second notion of "close enough".
     *
     * The original marker clip id is preserved under
     * `event.metadata.markerClipId` rather than discarded — useful for
     * debugging and for any caller that still wants the structural id.
     * Events are mutated in place; nothing here changes their count or
     * order.
     * @private
     */
    _retargetChapterEventsToTitleCards(tracks, events) {
        const titleTrack = (tracks || []).find(t => t?.type === 'text' && t?.name === 'Chapter Titles');
        if (!titleTrack) return;
        const titleClips = titleTrack.clips || [];
        if (titleClips.length === 0) return;

        for (const event of events) {
            if (event.eventType !== TimelineEventType.CHAPTER_START) continue;

            const card = titleClips.find(c => Math.abs((c.start ?? 0) - event.timelineTime) <= 0.5);
            if (!card?.id) continue;

            event.metadata = { ...(event.metadata || {}), markerClipId: event.clipId };
            event.clipId  = card.id;
            event.trackId = titleTrack.id || null;
        }
    }

    // ── Video track ────────────────────────────────────────────────────────────

    /** @private */
    _detectVideoEvents(clips, track, events) {
        for (let i = 0; i < clips.length; i++) {
            const clip = clips[i];
            if (!clip) continue;

            const startTime = (clip.startTime || clip.start || 0);
            const endTime   = (clip.endTime   || clip.end   || startTime + (clip.duration || 0));

            // Clip start
            events.push({
                eventType:    TimelineEventType.CLIP_START,
                timelineTime: startTime,
                clipId:       clip.id || null,
                trackId:      track.id || null,
                metadata:     { clipName: clip.name || null },
            });

            // Chapter / marker
            if (clip.isChapter || clip.type === 'marker') {
                events.push({
                    eventType:    TimelineEventType.CHAPTER_START,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { label: clip.label || null },
                });
            }

            // B-roll (secondary video track)
            if (track.isSecondary || track.role === 'b-roll') {
                events.push({
                    eventType:    TimelineEventType.B_ROLL_START,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     {},
                });
            }

            // Zoom in/out
            const zoom = clip.zoom || clip.zoomLevel || null;
            if (zoom && zoom > 1.05) {
                events.push({
                    eventType:    TimelineEventType.ZOOM_IN,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { zoomLevel: zoom },
                });
            }
            if (zoom && zoom < 0.95) {
                events.push({
                    eventType:    TimelineEventType.ZOOM_OUT,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { zoomLevel: zoom },
                });
            }

            // Scene change (detect via analysis metadata on clip)
            if (clip.isSceneChange || clip.sceneChangeScore > 0.7) {
                events.push({
                    eventType:    TimelineEventType.SCENE_CHANGE,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { score: clip.sceneChangeScore || 1 },
                });
            }

            // Cut detection (comparing with previous clip)
            if (i > 0) {
                const prev    = clips[i - 1];
                const prevStart = prev.startTime || prev.start || 0;
                const prevEnd   = prev.endTime || prev.end
                    || (prevStart + (prev.duration || 0));
                const gapMs   = (startTime - prevEnd) * 1000;

                if (Math.abs(gapMs) <= HARD_CUT_GAP_MS) {
                    events.push({
                        eventType:    TimelineEventType.HARD_CUT,
                        timelineTime: startTime,
                        clipId:       clip.id || null,
                        trackId:      track.id || null,
                        metadata:     { gapMs },
                    });
                } else if (gapMs > HARD_CUT_GAP_MS && gapMs <= SOFT_CUT_DURATION_MS) {
                    events.push({
                        eventType:    TimelineEventType.SOFT_CUT,
                        timelineTime: startTime,
                        clipId:       clip.id || null,
                        trackId:      track.id || null,
                        metadata:     { gapMs },
                    });
                }
            }

            // Loudness peaks of the clip's own sound. The editor attaches them to
            // the VIDEO clip (the video carries the speech); only audio tracks
            // were read before, so punchlines/emphasis never fired.
            for (const peak of (clip.peaks || clip.audioPeaks || [])) {
                events.push({
                    eventType:    TimelineEventType.AUDIO_PEAK,
                    timelineTime: startTime + (Number(peak?.offset) || 0),
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { db: peak?.db ?? peak?.level ?? null },
                });
            }

            // Silence gap (gap after this clip, before next)
            if (i < clips.length - 1) {
                const next     = clips[i + 1];
                const nextStart = (next.startTime || next.start || 0);
                const gapS      = nextStart - endTime;
                if (gapS > SILENCE_THRESHOLD_S) {
                    events.push({
                        eventType:    TimelineEventType.SILENCE_START,
                        timelineTime: endTime,
                        clipId:       null,
                        trackId:      track.id || null,
                        metadata:     { durationS: gapS },
                    });
                    events.push({
                        eventType:    TimelineEventType.SILENCE_END,
                        timelineTime: nextStart,
                        clipId:       null,
                        trackId:      track.id || null,
                        metadata:     { durationS: gapS },
                    });
                }
            }
        }
    }

    // ── Audio track ────────────────────────────────────────────────────────────

    /** @private */
    _detectAudioEvents(clips, track, events) {
        for (const clip of clips) {
            if (!clip) continue;
            const startTime = clip.startTime || clip.start || 0;

            // Speaker change (from diarization metadata)
            if (clip.speakerChange || clip.speaker !== clips[0]?.speaker) {
                events.push({
                    eventType:    TimelineEventType.SPEAKER_CHANGE,
                    timelineTime: startTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { speaker: clip.speaker || null },
                });
            }

            // Audio peak markers
            const peaks = clip.peaks || clip.audioPeaks || [];
            for (const peak of peaks) {
                const peakTime = startTime + (peak.offset || 0);
                events.push({
                    eventType:    TimelineEventType.AUDIO_PEAK,
                    timelineTime: peakTime,
                    clipId:       clip.id || null,
                    trackId:      track.id || null,
                    metadata:     { db: peak.db || peak.level || null },
                });
            }
        }
    }

    // ── Text / caption track ───────────────────────────────────────────────────

    /** @private */
    _detectTextEvents(clips, track, events) {
        for (const clip of clips) {
            if (!clip) continue;
            const startTime = clip.startTime || clip.start || 0;

            const eventType = (clip.type === 'caption' || clip.isCaption)
                ? TimelineEventType.CAPTION_APPEARS
                : TimelineEventType.TEXT_APPEARS;

            events.push({
                eventType,
                timelineTime: startTime,
                clipId:       clip.id || null,
                trackId:      track.id || null,
                metadata:     {
                    text: clipText(clip).slice(0, 100),
                },
            });
        }
    }
}

// Singleton
const timelineEventDetector = new TimelineEventDetector();
module.exports = { TimelineEventDetector, timelineEventDetector };
