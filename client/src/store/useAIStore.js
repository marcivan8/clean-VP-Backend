import { create } from 'zustand';
import { parseConversation } from '../agent/conversationPersistence.js';

// Monotonic counter stamped onto every log AND suggestion as they are created.
// ReasoningPanel merges the two collections into ONE chronological stream, and
// it can't sort on `timestamp` because that field is a locale-formatted
// 12-hour string ("3:45:12 PM") — not reliably comparable. A plain incrementing
// integer is unambiguous and never ties.
let _seqCounter = 0;
const nextSeq = () => ++_seqCounter;

const useAIStore = create((set) => ({
    isAnalyzing: false,
    logs: [],
    suggestions: [],
    contextualSuggestion: null,
    quickChips: ['Make it more dynamic', 'Clean it up', 'Add captions', 'Export for YouTube'],
    activeTab: 'media',

    // Actions
    setActiveTab: (tab) => set({ activeTab: tab }),
    // R181: ask the editor to SHOW a panel (on a phone that means opening the
    // bottom sheet on that tab; on desktop setting the tab is enough). IDELayout
    // reacts to `panelRequest`; `at` makes a repeated request for the same tab
    // still count.
    panelRequest: null,
    requestPanel: (tab) => set({ activeTab: tab, panelRequest: { tab, at: Date.now() } }),
    // Quick chips are refreshed from SuggestionEngine after every applied edit,
    // so they track the real project state instead of staying the fixed four
    // strings this store was initialised with.
    setQuickChips: (chips) => set(state =>
        Array.isArray(chips) && chips.length ? { quickChips: chips } : state
    ),

    // R157 — the judge's scores for the last analysed suggestion set, as
    // id → { confidence, why }, or null when no judgement was available.
    //
    // Kept in the store rather than passed down because the consumers are not
    // all in React: WorkflowController resolves the next action and the prompt
    // chips after every completed edit, outside the component tree, and
    // SuggestionEngine reads this by default so that path benefits without
    // threading an argument through it.
    judgeVerdicts: null,
    setJudgeVerdicts: (verdicts) => set(() => ({
        // A null is meaningful: it means "no judgement", and the blend treats
        // it as no opinion. Anything that is not a plain object is discarded
        // so a bad payload cannot poison the ranking.
        judgeVerdicts: (verdicts && typeof verdicts === 'object' && !Array.isArray(verdicts))
            ? verdicts
            : null,
    })),
    setIsAnalyzing: (status) => set((state) => ({
        isAnalyzing: status,
        // When a job finishes, mark pending step logs as done so they switch from
        // a spinner to a checkmark and stay visible as an execution trail.
        // When a new job starts (status=true) leave existing logs untouched.
        logs: status
            ? state.logs
            : state.logs.map(l => l.type === 'step' ? { ...l, done: true } : l),
    })),
    setContextualSuggestion: (suggestion) => set({ contextualSuggestion: suggestion }),

    addLog: (log) => set((state) => ({
        logs: [...state.logs, { ...log, _seq: log._seq ?? nextSeq(), _at: log._at ?? Date.now() }]
    })),

    updateLog: (id, patch) => set(state => ({
        logs: state.logs.map(log => log.id === id ? { ...log, ...patch, data: patch?.data ? { ...(log.data || {}), ...patch.data } : log.data } : log),
    })),

    resolveCommandSuggestion: (id, message) => set((state) => ({
        logs: state.logs.map(log => log.id === id
            ? { ...log, type: 'assistant', message, commandSuggestions: undefined, resolved: true }
            : log)
    })),

    addSuggestion: (suggestion) => set((state) => ({
        // The Brain card is a live recommendation, not a chat turn. Replace
        // the prior one so repeated project analyses don't stack command cards.
        suggestions: [
            ...state.suggestions.filter(existing => suggestion.type !== 'brain_advisory' || existing.type !== 'brain_advisory'),
            { ...suggestion, _seq: suggestion._seq ?? nextSeq(), _at: suggestion._at ?? Date.now() },
        ],
    })),

    clearSession: () => set({ logs: [], suggestions: [], isAnalyzing: false, contextualSuggestion: null }),
    // R105: put back the conversation saved with the project (or empty it when
    // the project has none). New messages must sort after the restored ones,
    // so the sequence counter jumps past the highest saved _seq.
    restoreConversation: (saved) => {
        const { logs, suggestions } = parseConversation(saved);
        const maxSeq = Math.max(0, ...logs.map(l => Number(l._seq) || 0), ...suggestions.map(x => Number(x._seq) || 0));
        if (maxSeq > _seqCounter) _seqCounter = maxSeq;
        set({ logs, suggestions, isAnalyzing: false, contextualSuggestion: null });
    },

    removeSuggestion: (id) => set((state) => ({
        suggestions: state.suggestions.filter(s => s.id !== id)
    })),

    clearClarificationLogs: () => set((state) => ({
        logs: state.logs.filter(log => !String(log.id || '').startsWith('clarification-')),
    })),
    resolveClarification: (id) => set((state) => ({
        logs: state.logs.map(log => String(log.id || '').startsWith('clarification-')
            && (!id || log.id === id)
            ? { ...log, data: { ...(log.data || {}), clarificationActive: false } }
            : log),
    })),

    // Mobile: Roka requests typed while the video is still uploading /
    // preparing wait here and run once it can play (agent/rokaPromptQueue.js).
    queuedPrompts: [],
    enqueuePrompt: (text) => set((state) => ({
        queuedPrompts: [...state.queuedPrompts, { id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), text }],
    })),
    shiftQueuedPrompt: () => {
        let first = null;
        set((state) => {
            if (state.queuedPrompts.length === 0) return state;
            first = state.queuedPrompts[0];
            return { queuedPrompts: state.queuedPrompts.slice(1) };
        });
        return first;
    },
    clearQueuedPrompts: () => set({ queuedPrompts: [] }),

    // Mobile: what the user did with an applied AI edit ('kept' | 'undone'),
    // by its task_complete log id, so the Roka bar card and the preview toast agree.
    // Caption generation over several videos (MediaExecutionEngine
    // _captionMainTrackSources): null, or { files: [{ key, name, state }] }
    // with state 'done' | 'running' | 'waiting' | 'failed'. Mobile Roka bar shows it.
    // Set when the server reports the monthly AI-operations cap ({ upgradeRequired }).
    // Mobile Roka bar shows a hint; it resets on reload (e.g. after checkout).
    // { name, at } while a picked video is being opened (probed) before its
    // upload starts; null otherwise. Drives the mobile "Opening" card.
    openingFile: null,
    setOpeningFile: (openingFile) => set({ openingFile }),
    aiOpsExhausted: null,
    setAiOpsExhausted: (aiOpsExhausted) => set({ aiOpsExhausted }),
    captionProgress: null,
    setCaptionProgress: (captionProgress) => set({ captionProgress }),

    // Mobile caption sheets: null | { kind: 'style' } | { kind: 'edit', placementId }
    mobileCaptionSheet: null,
    openMobileCaptionSheet: (kind, placementId = null) => set({ mobileCaptionSheet: { kind, placementId } }),
    closeMobileCaptionSheet: () => set({ mobileCaptionSheet: null }),

    // Mobile transcript sheet (MobileTranscriptSheet)
    mobileTranscriptOpen: false,
    setMobileTranscriptOpen: (open) => set({ mobileTranscriptOpen: !!open }),

    taskOutcomes: {},
    setTaskOutcome: (logId, outcome) => set((state) => ({ taskOutcomes: { ...state.taskOutcomes, [logId]: outcome } })),
}));

export default useAIStore;
