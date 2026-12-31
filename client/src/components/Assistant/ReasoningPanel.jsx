import React, { useRef, useEffect, useState, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Brain, Check, X, Activity, Loader2, Shield, Type, Undo2, ArrowRight } from 'lucide-react';
import useAIStore from '../../store/useAIStore';
import { useShallow } from 'zustand/react/shallow';
import useTimelineStore from '../../store/useTimelineStore';
import useJobStore, { JOB_STATES, TERMINAL_STATES } from '../../store/useJobStore';
import useEditStepsStore from '../../store/useEditStepsStore.js';
import { parseAgentCommand } from '../../services/autoEditService';
import classNames from 'classnames';
import { workflowController } from '../../agent/WorkflowController.js';
import { isNewTaskWhileClarifying } from '../../agent/clarificationRouting.js';
import { useBrain } from '../../hooks/useBrain.js';
import RokaMark from './RokaMark.jsx';
// R61 — motion behaviour for this card's caption style packs. See
// LEGACY_PACK_MOTION for why the mapping lives there rather than a second picker.
import { CAPTION_STYLES, FONT_STACK, captionPackUpdates, previewStyle, sampleParts } from './captionStylePacks.js';
import BrainPanel from '../BrainPanel.jsx';
import { useTranslation } from 'react-i18next';
import { enqueueIfVideoNotReady, drainPromptQueue } from '../../agent/rokaPromptQueue.js';
import ChatComposer from './ChatComposer.jsx';
import { withAssistantDocuments } from './assistantDocuments.js';
import { withAssistantMedia } from './assistantDocuments.js';
import AgentRunPresence from './AgentRunPresence.jsx';
import RokaWorkJournal from './RokaWorkJournal.jsx';
import { getProject, listProjects, updateProject } from '../../lib/projectsApi.js';
import { splitTimecodeText } from './timecodeLinks.js';
import { EventBus, EVENT_TYPES } from '../../agent/EventBus.js';
import { normalizeAssistantLogDetails, userFacingAssistantText } from './assistantLogDetails.js';

const RokaPlanApprovalCard = ({ approval, onAnswer }) => {
    const { t } = useTranslation('editor');
    const [selected, setSelected] = useState(() => (approval.planSteps || []).map(step => step.id));
    const estimated = approval.estimatedDuration || { lowerMinutes: 1, upperMinutes: 2 };
    // Retake review (MediaExecutionEngine._reviewRetakes) brings its own
    // wording: it is a list of findings to keep or drop, not an edit plan.
    const review = approval.kind === 'take_review';
    return (
        <section className="roka-action-card animate-in fade-in slide-in-from-bottom-2 duration-300" style={{ padding: 14, marginBottom: 10 }} aria-label="ROKA edit plan approval">
            <header style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 9 }}>
                <RokaMark size={17} />
                <strong style={{ fontSize: 13 }}>{review ? approval.title : t('approvalDialog.planTitle')}</strong>
                {!review && (
                    <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--fg-3)', textAlign: 'right' }}>
                        {t('approvalDialog.estimatedRangeMinutes', { min: estimated.lowerMinutes, max: estimated.upperMinutes })}
                    </span>
                )}
            </header>
            <p style={{ margin: '0 0 10px', fontSize: 12, color: 'var(--fg-2)', lineHeight: 1.45 }}>{review ? [approval.description, approval.intro].filter(Boolean).join(' ') : t('approvalDialog.planIntro')}</p>
            <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
                {approval.planSteps.map(step => (
                    <label key={step.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '7px 8px', borderRadius: 9, background: 'rgba(255,255,255,0.04)', fontSize: 12, lineHeight: 1.4 }}>
                        <input type="checkbox" checked={selected.includes(step.id)} onChange={event => setSelected(current => event.target.checked ? [...current, step.id] : current.filter(id => id !== step.id))} style={{ marginTop: 2, accentColor: 'var(--accent)' }} />
                        <span><b>{step.number}. {step.label}</b>{step.detail ? ` — ${step.detail}` : ''}</span>
                    </label>
                ))}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="vl-action-primary" disabled={!selected.length} onClick={() => onAnswer(true, selected)} style={{ flex: 1, minHeight: 38, opacity: selected.length ? 1 : .5 }}>{review && approval.applyLabel ? approval.applyLabel : t('approvalDialog.applySelected')}</button>
                <button type="button" className="vl-action-secondary" onClick={() => onAnswer(false)} style={{ minHeight: 38, padding: '0 12px' }}>{t('approvalDialog.notNow')}</button>
            </div>
        </section>
    );
};

const SUGGESTION_COMMANDS = Object.freeze({
    apply_lut: 'apply a LUT for a cinematic look',
    recommend_luts: 'recommend a colour grade',
    color_grade: 'make it cinematic',
    search_sfx: 'find sound effects',
    recommend_sfx: 'recommend sound effects',
    add_sfx: 'add sound effects',
    place_contextual_broll: 'add relevant B-roll or cutaways',
    rhythm_zoom: 'make it more dynamic',
    auto_captions: 'add captions',
    virtual_multicam: 'add virtual multicam',
});

function toCommandSuggestion(item) {
    const source = typeof item === 'string' ? { text: item } : item;
    if (!source || typeof source !== 'object') return null;
    const label = String(source.label || source.title || source.text || source.name || '').replace(/\*\*/g, '').trim();
    const rawCommand = String(source.command || source.action || '').trim();
    const command = SUGGESTION_COMMANDS[rawCommand] || (rawCommand && !rawCommand.includes('_') ? rawCommand : '') || label;
    if (!label || !command) return null;
    const detail = String(source.detail || source.reason || source.why || '').replace(/\s+/g, ' ').trim();
    return { label, command, ...(detail ? { detail } : {}) };
}

// --- Sub-components ---

// User's own message — right-aligned accent bubble
const UserMessageItem = ({ log }) => {
    const text = log.message.replace(/^You:\s*/i, '');
    return (
        <div className="flex justify-end mb-2 animate-in fade-in slide-in-from-bottom-2 duration-200">
            <div style={{
                background: 'color-mix(in oklch, var(--accent) 18%, rgba(255,255,255,0.08))',
                border: '0.5px solid color-mix(in oklch, var(--accent) 35%, transparent)',
                borderRadius: '10px 10px 3px 10px',
                padding: '8px 12px',
                maxWidth: '88%',
                fontFamily: 'var(--f-sans)',
                fontSize: 13,
                color: 'var(--fg)',
                lineHeight: 1.55,
            }}>
                {text}
            </div>
        </div>
    );
};

const AssistantLogItem = ({ log, onClarificationAnswer, onClarificationCancel }) => {
    const { t } = useTranslation('editor');
    const questions = Array.isArray(log.data?.questions) ? log.data.questions : [];
    const clarificationActive = log.data?.clarificationActive === true;
    return (
        <div className="roka-chat-message animate-in fade-in slide-in-from-bottom-2 duration-300">
            <div className="roka-chat-message__head">
                <RokaMark size={18} />
                <span>ROKA</span>
            </div>
            <p className="whitespace-pre-wrap">
                {splitTimecodeText(userFacingAssistantText(log.message)).map((part, index) => {
                    if (part.type !== 'timecode') return <React.Fragment key={index}>{part.value}</React.Fragment>;
                    const duration = Number(useTimelineStore.getState().duration) || 0;
                    if (duration > 0 && part.seconds > duration) return <React.Fragment key={index}>{part.value}</React.Fragment>;
                    return <button
                        key={`${part.seconds}-${index}`}
                        type="button"
                        className="roka-timecode-link"
                        title={`Jump to ${part.value}`}
                        aria-label={`Jump to ${part.value}`}
                        onClick={() => {
                            const store = useTimelineStore.getState();
                            store.setIsPlaying(false);
                            store.seek(part.seconds);
                        }}
                    >{part.value}</button>;
                })}
            </p>
            {clarificationActive && <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('assistant.clarificationActions')}>
                {questions.map((question, questionIndex) => <div key={`question-${questionIndex}`} className="w-full flex items-center gap-2 text-[11px]" style={{ color: 'var(--fg-2)' }}>
                    <span>{question?.question}</span>
                    {question?.previewRange?.end > question?.previewRange?.start && <button
                        type="button"
                        className="rounded-full px-2.5 py-1 shrink-0"
                        style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)', border: '1px solid color-mix(in oklch, var(--accent) 30%, transparent)', color: 'var(--accent)' }}
                        onClick={() => {
                            const store = useTimelineStore.getState();
                            store.setIsPlaying(false);
                            store.seek(question.previewRange.start);
                            store.setIsPlaying(true);
                            window.setTimeout(() => useTimelineStore.getState().setIsPlaying(false), Math.min(5000, Math.max(1000, (question.previewRange.end - question.previewRange.start) * 1000)));
                        }}
                    >{t('assistant.playSample', 'Play sample')}</button>}
                </div>)}
                {questions.flatMap((question, questionIndex) => {
                    const options = Array.isArray(question?.options) ? question.options : [];
                    return options.map((option, optionIndex) => {
                        const label = typeof option === 'string' ? option : String(option?.label ?? option?.text ?? option?.value ?? '');
                        const value = typeof option === 'string' ? option : (option?.value ?? option?.text ?? option?.label ?? '');
                        if (!label) return null;
                        return <button
                            key={`${questionIndex}-${optionIndex}`}
                            type="button"
                            className="rounded-full px-2.5 py-1 text-[11px] transition-colors"
                            style={{ background: 'color-mix(in oklch, var(--accent) 12%, transparent)', border: '1px solid color-mix(in oklch, var(--accent) 30%, transparent)', color: 'var(--accent)' }}
                            onClick={() => onClarificationAnswer?.(log, question, value, label)}
                        >{label}</button>;
                    });
                })}
                {questions.some(question => question?.allowTextReply || !Array.isArray(question?.options) || question.options.length === 0)
                    && <span className="text-[10px]" style={{ color: 'var(--fg-3)' }}>{t('assistant.clarificationReplyHint')}</span>}
                <button
                    type="button"
                    className="rounded-full px-2.5 py-1 text-[11px] transition-colors"
                    style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.12)', color: 'var(--fg-2)' }}
                    onClick={() => onClarificationCancel?.(log)}
                >{t('assistant.cancel')}</button>
            </div>}
        </div>
    );
};

const TaskCompletionCard = ({ log }) => {
    const { t } = useTranslation('editor');
    const [dismissed, setDismissed] = useState(false);
    const [rejecting, setRejecting] = useState(false);
    const stepsApplied   = log.data?.stepsApplied   ?? 0;
    const preTaskHistoryLen = log.data?.preTaskHistoryLen ?? 0;
    const editDescription   = log.data?.editDescription;
    const { actionSteps, reportSteps } = normalizeAssistantLogDetails(log.data?.details);
    const qualitySteps = reportSteps.map(step => step?.details?.quality).filter(item => item?.checked);
    const hasCheckedQuality = qualitySteps.length > 0;

    if (dismissed) return null;

    const handleAccept = () => setDismissed(true);
    const handleReject = () => {
        setRejecting(true);
        // Re-read state on every iteration — `undo()` returns a NEW store state
        // object (Zustand's `set` is immutable), so a `store` reference captured
        // once before the loop never reflects the shrinking `past` array. That
        // stale read made the while condition permanently true whenever there
        // were steps to reject, hanging the tab in an infinite undo loop and
        // making the Reject button appear completely broken.
        let guard = 0;
        while (useTimelineStore.getState().past.length > preTaskHistoryLen && guard < 1000) {
            useTimelineStore.getState().undo();
            guard++;
        }
        setRejecting(false);
        setDismissed(true);
    };

    return (
        <div className="roka-action-card roka-action-card--success animate-in fade-in slide-in-from-bottom-2 duration-300">
            <div className="roka-action-card__head">
                <span className="roka-action-card__icon roka-action-card__icon--roka"><RokaMark state="done" size={18} /></span>
                <span className="roka-action-card__eyebrow">{t('assistant.editApplied')}</span>
                {stepsApplied > 0 && <span className="roka-action-card__count">{t('assistant.editsCount', { count: stepsApplied })}</span>}
            </div>
            <div className="roka-action-card__body">
                <p className="roka-action-card__title">
                    {userFacingAssistantText(log.message)}
                </p>
                {editDescription && (
                    <p className="roka-action-card__description">
                        {editDescription}
                    </p>
                )}

                {/* Details list (compound ops etc) */}
                {hasCheckedQuality && (() => {
                    const quality = qualitySteps[qualitySteps.length - 1];
                    if (!quality) return null;
                    const repairs = quality.repairs?.length || 0;
                    const issues = quality.issues?.length || 0;
                    const captions = quality.captions;
                    const finish = reportSteps.find(step => step?.key === 'finish')?.details;
                    const capabilities = finish?.capabilities;
                    const sceneQuality = finish?.visualQuality;
                    const storyboard = finish?.quality?.storyboard;
                    const unavailable = [capabilities?.broll, capabilities?.soundEffects]
                        .filter(item => item?.status === 'unavailable').length;
                    return (
                        <div className="roka-action-card__quality">
                            <div style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--fg-2)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                                Auto edit check
                            </div>
                            <div className="mt-1" style={{ fontFamily: 'var(--f-sans)', fontSize: 12, color: issues ? '#fbbf24' : 'var(--fg-2)' }}>
                                {issues ? `${issues} title layout issue${issues === 1 ? '' : 's'} need review` : 'Title layout checked'}
                                {repairs > 0 ? ` · ${repairs} title${repairs === 1 ? '' : 's'} adjusted to fit` : ''}
                                {captions?.checked ? ` · captions ${Math.round((Number(captions.coverage) || 0) * 100)}% covered` : ''}
                                {finish?.sceneSource === 'local-fallback' ? ' · transcript-led scene direction' : ''}
                                {finish?.sceneComposer?.status === 'used' ? ` · ${finish.sceneComposer.compositions.length} designed scene${finish.sceneComposer.compositions.length === 1 ? '' : 's'}` : ''}
                                {storyboard?.planned > 0 ? ` · story composition ${storyboard.placed}/${storyboard.planned} placed${storyboard.rejected ? `, ${storyboard.rejected} rejected by layout QA` : ''}` : ''}
                                {sceneQuality?.status === 'needs_review' ? ` · scene quality needs review (${sceneQuality.bodyScenes || 0}/${sceneQuality.targetBodyScenes || 0} supporting scenes)` : ''}
                                {sceneQuality?.status === 'sampled_ok' ? ` · scene quality check ${sceneQuality.score}/100` : ''}
                                {unavailable ? ` · ${unavailable} media service${unavailable === 1 ? '' : 's'} unavailable` : ''}
                            </div>
                            {sceneQuality?.status === 'needs_review' && sceneQuality.reasons?.length > 0 && (
                                <div className="mt-1" style={{ fontFamily: 'var(--f-sans)', fontSize: 11, color: '#fbbf24' }}>
                                    {sceneQuality.reasons.slice(0, 3).join(' ')}
                                </div>
                            )}
                            {capabilities && (
                                <div className="mt-1" style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-3)' }}>
                                    B-roll {capabilities.broll?.placed || 0}/{capabilities.broll?.requested || 0} · SFX {capabilities.soundEffects?.placed || 0}/{capabilities.soundEffects?.requested || 0}
                                </div>
                            )}
                        </div>
                    );
                })()}
                {actionSteps.some(step => step?.action || step?.result?.message || step?.error) && (
                    <ul className="mb-3 space-y-1">
                        {actionSteps.filter(step => step?.action || step?.result?.message || step?.error).map((step, i) => (
                            <li key={i} className="flex items-start gap-2"
                                style={{ fontFamily: 'var(--f-mono)', fontSize: 11, color: 'var(--fg-2)' }}>
                                <span style={{ color: step.status === 'success' ? '#34d399' : '#fbbf24' }}>
                                    {step.status === 'success' ? '✓' : '•'}
                                </span>
                                <span>{userFacingAssistantText(step.action)}{step.result?.message ? ` — ${userFacingAssistantText(step.result.message)}` : ''}</span>
                            </li>
                        ))}
                    </ul>
                )}

                {stepsApplied > 0 ? (
                    <div className="roka-action-card__buttons">
                        <button onClick={handleAccept} className="vl-action-primary roka-action-card__keep">
                            <Check size={15} /> {t('assistant.keep')}
                        </button>
                        <button onClick={handleReject} disabled={rejecting} className="vl-action-secondary roka-action-card__undo">
                            <Undo2 size={15} /> {rejecting ? t('assistant.undoing') : t('assistant.undo')}
                        </button>
                    </div>
                ) : (
                    <button onClick={handleAccept} className="vl-action-secondary roka-action-card__ok">
                        {t('assistant.ok')}
                    </button>
                )}
            </div>
        </div>
    );
};

const CommandSuggestionsCard = ({ log, onChoose, onDismiss }) => {
    const { t } = useTranslation('editor');
    const items = Array.isArray(log.commandSuggestions) ? log.commandSuggestions : [];
    const cleanupProposal = String(log.id || '').startsWith('upload-cleanup-proposal-');
    return (
        <section className="roka-command-suggestions animate-in fade-in slide-in-from-bottom-2 duration-300" aria-label={cleanupProposal ? t('assistant.cleanupProposal', 'Cleanup proposal') : 'ROKA command suggestions'}>
            <header className="roka-command-suggestions__header">
                <span>ROKA <i /> {cleanupProposal ? t('assistant.cleanupProposal', 'CLEANUP PROPOSAL') : 'SUGGESTED COMMANDS'}</span>
                <button type="button" onClick={() => onDismiss(log)} aria-label="Dismiss suggestions" title="Dismiss suggestions">
                    <X size={15} />
                </button>
            </header>
            <p className="roka-command-suggestions__intro">{userFacingAssistantText(log.message)}</p>
            <div className="roka-command-suggestions__list">
                {items.slice(0, 3).map((item, index) => {
                    const command = typeof item === 'string' ? item : item.command || item.label;
                    const label = typeof item === 'string' ? item : item.label || command;
                    const detail = typeof item === 'string' ? '' : item.detail;
                    return (
                        <div className="roka-command-suggestions__item" key={`${command}-${index}`}>
                            <div className="roka-command-suggestions__copy">
                                <span>{label}</span>
                                {detail && <small>{detail}</small>}
                            </div>
                            <button type="button" onClick={() => onChoose(log, { command, label })} aria-label={`Run ${label}`}>
                                {cleanupProposal ? t('assistant.apply', 'Apply') : t('assistant.run', 'Run')} <ArrowRight size={14} />
                            </button>
                        </div>
                    );
                })}
            </div>
            <button type="button" className="roka-command-suggestions__dismiss" onClick={() => onDismiss(log)}>Not now</button>
        </section>
    );
};

const DesignResultCard = ({ log }) => {
    const projectId = useTimelineStore(state => state.projectId);
    const [busy, setBusy] = useState(false);
    const [choice, setChoice] = useState('');
    const [error, setError] = useState('');
    const [previewOpen, setPreviewOpen] = useState(false);
    const [projects, setProjects] = useState([]);
    const [selectedProjectId, setSelectedProjectId] = useState(projectId || '');
    const previewUrl = log.data?.designPreviewUrl;
    const designProjectId = log.data?.designProjectId;
    useEffect(() => {
        if (!previewOpen) return undefined;
        const closeOnEscape = event => {
            if (event.key === 'Escape') setPreviewOpen(false);
        };
        window.addEventListener('keydown', closeOnEscape);
        return () => window.removeEventListener('keydown', closeOnEscape);
    }, [previewOpen]);
    const openInStudio = () => {
        if (!designProjectId) return;
        window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: `/design?projectId=${encodeURIComponent(designProjectId)}` } }));
    };

    useEffect(() => {
        let cancelled = false;
        listProjects().then(rows => {
            if (cancelled) return;
            const videoProjects = (Array.isArray(rows) ? rows : []).filter(row => !row.isDesign);
            setProjects(videoProjects);
            setSelectedProjectId(current =>
                videoProjects.some(row => row.id === current) ? current
                    : videoProjects.some(row => row.id === projectId) ? projectId
                        : videoProjects[0]?.id || ''
            );
        }).catch(loadError => {
            console.warn('[DesignResultCard] Could not load destination projects:', loadError);
        });
        return () => { cancelled = true; };
    }, [projectId]);

    const addToTimeline = async () => {
        if (!selectedProjectId || !previewUrl || busy) return;
        setBusy(true);
        setError('');
        const assetId = `design-chat-${Date.now()}`;
        try {
            const selectedProject = projects.find(project => project.id === selectedProjectId);
            if (!selectedProject || selectedProject.isDesign) throw new Error('Choose a saved video project.');
            const asset = {
                id: assetId,
                name: log.data?.assetLabel || 'Design Studio graphic',
                type: 'image',
                sourceUrl: previewUrl,
                url: previewUrl,
                thumbnail: previewUrl,
                duration: 5,
            };
            if (selectedProjectId === projectId) {
                const timeline = useTimelineStore.getState();
                const historyLength = timeline.past.length;
                timeline.addAssets([asset]);
                const position = log.data?.position || {};
                const start = Number.isFinite(log.data?.placementStartSeconds) ? log.data.placementStartSeconds : undefined;
                timeline.addOverlayClip(asset, { kind: log.data?.assetClipKind || 'sticker', duration: 5, ...(start === undefined ? {} : { start }), ...(Number.isFinite(position.x) ? { x: position.x } : {}), ...(Number.isFinite(position.y) ? { y: position.y } : {}) });
                const current = useTimelineStore.getState();
                const payload = current.saveProject?.();
                if (!payload || !await updateProject(selectedProjectId, payload)) {
                    let undoGuard = 0;
                    while (useTimelineStore.getState().past.length > historyLength && undoGuard < 4) {
                        useTimelineStore.getState().undo();
                        undoGuard++;
                    }
                    useTimelineStore.getState().removeAsset(assetId);
                    setError('The graphic could not be saved to this project.');
                    return;
                }
            } else {
                const row = await getProject(selectedProjectId);
                const payload = row?.timeline_state;
                if (!payload || payload.kind === 'design') throw new Error('This video project could not be loaded.');
                const tracks = Array.isArray(payload.tracks) ? payload.tracks : [];
                let overlayTrack = tracks.find(track => track.type === 'overlay');
                const nextTracks = tracks.slice();
                if (!overlayTrack) {
                    const overlayLayers = tracks.filter(track => track.type === 'overlay');
                    const order = overlayLayers.length
                        ? Math.min(...overlayLayers.map(track => Number(track.order) || 0)) - 1
                        : 0;
                    overlayTrack = {
                        id: `track-design-${Date.now()}`,
                        name: 'Overlay Track 1',
                        type: 'overlay',
                        order,
                        clips: [],
                    };
                    nextTracks.push(overlayTrack);
                }
                const requestedStart = log.data?.placementStartSeconds;
                const start = Number.isFinite(requestedStart) ? requestedStart : 0;
                const overlayClip = {
                    id: `clip-${assetId}`,
                    type: log.data?.assetClipKind || 'sticker',
                    assetId,
                    name: asset.name,
                    url: previewUrl,
                    sourceUrl: previewUrl,
                    thumbnail: previewUrl,
                    metadata: {},
                    start,
                    duration: asset.duration,
                    offset: 0,
                    speed: 1,
                    volume: 1,
                    x: Number.isFinite(log.data?.position?.x) ? log.data.position.x : 78,
                    y: Number.isFinite(log.data?.position?.y) ? log.data.position.y : 18,
                    scale: 1,
                    rotation: 0,
                    opacity: 1,
                };
                const updatedTracks = nextTracks.map(track => track.id === overlayTrack.id
                    ? { ...track, clips: [...(Array.isArray(track.clips) ? track.clips : []), overlayClip] }
                    : track);
                const updatedPayload = {
                    ...payload,
                    tracks: updatedTracks,
                    assets: [...(Array.isArray(payload.assets) ? payload.assets : []), asset],
                };
                if (!await updateProject(selectedProjectId, updatedPayload)) {
                    throw new Error('The graphic could not be saved to this project.');
                }
            }
            setChoice('added');
        } catch (saveError) {
            setError(saveError.message || 'The graphic could not be added to the timeline.');
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
        <section className="mb-3 overflow-hidden rounded-xl" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.12)' }}>
            {previewUrl && <button type="button" onClick={() => setPreviewOpen(true)} className="block w-full cursor-zoom-in border-0 p-0" aria-label="Open generated design preview full size" title="View full size">
                <img src={previewUrl} alt="Generated design preview. Select to view full size." className="block w-full" style={{ maxHeight: 280, objectFit: 'contain', background: 'rgba(0,0,0,0.2)' }} />
            </button>}
            <div className="p-3">
                <p className="mb-3 text-xs leading-relaxed" style={{ color: 'var(--fg-2)' }}>{log.message}</p>
                {log.data?.qualityStatus === 'needs-review' && <p className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-200" role="status">Visual check {log.data.qualityScore}/100. Review the draft before using it.</p>}
                {log.data?.qualityStatus === 'unreviewed' && <p className="mb-3 rounded-lg border border-slate-400/20 bg-slate-400/5 px-2.5 py-2 text-[11px]" style={{ color: 'var(--fg-2)' }} role="status">Visual review did not run. This draft has not been quality checked.</p>}
                {choice ? (
                    <p className="text-xs" style={{ color: 'var(--accent, #00E5FF)' }}>{choice === 'added' ? `Added to ${projects.find(project => project.id === selectedProjectId)?.name || 'the selected project'}’s timeline.` : choice === 'kept' ? `${log.data?.assetLabel || 'Design'} kept. You can reopen it in Design Studio any time.` : `Opening the editable ${String(log.data?.assetLabel || 'design').toLowerCase()} in Design Studio.`}</p>
                ) : (
                    <div className="flex flex-col items-start gap-2">
                        {(!log.data?.backgroundDesign || log.data?.placementRequested) && <label className="flex w-full flex-col gap-1 text-[11px]" style={{ color: 'var(--fg-2)' }}>
                            <span>Save to video project</span>
                            <select
                                value={selectedProjectId}
                                onChange={event => setSelectedProjectId(event.target.value)}
                                disabled={busy || projects.length === 0}
                                className="w-full rounded-lg px-2 py-2 text-xs"
                                style={{ background: 'rgba(0,0,0,0.28)', color: 'var(--fg)', border: '1px solid rgba(255,255,255,0.14)' }}
                            >
                                {projects.length === 0 && <option value="">No saved video projects</option>}
                                {projects.map(project => <option key={project.id} value={project.id}>{project.name}{project.id === projectId ? ' (open)' : ''}</option>)}
                            </select>
                        </label>}
                        <div className="flex flex-wrap gap-2">
                            {(!log.data?.backgroundDesign || log.data?.placementRequested) && <button type="button" onClick={addToTimeline} disabled={!selectedProjectId || busy || !previewUrl} className="vl-action-primary rounded-full px-3 py-1.5 text-[11px]" title={!selectedProjectId ? 'Choose a saved video project first' : selectedProjectId === projectId ? 'Add as an overlay at the playhead' : 'Add as an overlay at the start of the selected project'}>
                                {busy ? 'Adding…' : 'Add to timeline'}
                            </button>}
                            <button type="button" onClick={() => setChoice('kept')} className="vl-action-secondary rounded-full px-3 py-1.5 text-[11px]">
                                Keep
                            </button>
                            {designProjectId && <button type="button" onClick={() => { setChoice('editing'); openInStudio(); }} className="vl-action-secondary rounded-full px-3 py-1.5 text-[11px]">Edit</button>}
                        </div>
                    </div>
                )}
                {error && <p role="alert" className="mt-2 text-[11px] text-amber-300">{error}</p>}
            </div>
        </section>
        {previewOpen && previewUrl && createPortal(
            <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/90 p-3 sm:p-8" role="presentation" onClick={() => setPreviewOpen(false)}>
                <div role="dialog" aria-modal="true" aria-label="Generated design full-size preview" className="relative flex max-h-full max-w-full items-center justify-center" onClick={event => event.stopPropagation()}>
                    <button type="button" onClick={() => setPreviewOpen(false)} aria-label="Close full-size preview" className="absolute right-2 top-2 z-10 rounded-full border border-white/25 bg-black/70 p-2 text-white hover:bg-black" style={{ lineHeight: 0 }}>
                        <X size={20} />
                    </button>
                    <img src={previewUrl} alt="Generated design preview, full size" className="block max-h-[92vh] max-w-[96vw] object-contain" />
                </div>
            </div>,
            document.body,
        )}
        </>
    );
};

const LogItem = ({ log, onChooseSuggestion, onDismissSuggestion, onClarificationAnswer, onClarificationCancel }) => {
    const { t } = useTranslation('editor');
    if (log.type === 'design_result')   return <DesignResultCard log={log} />;
    if (log.type === 'assistant')       return <AssistantLogItem log={log} onClarificationAnswer={onClarificationAnswer} onClarificationCancel={onClarificationCancel} />;
    if (log.type === 'command_suggestions') return <CommandSuggestionsCard log={log} onChoose={onChooseSuggestion} onDismiss={onDismissSuggestion} />;
    if (log.type === 'task_complete')   return <TaskCompletionCard log={log} />;
    if (log.type === 'caption_styles')  return <CaptionStylesCard log={log} />;
    // User's own typed command — right-aligned bubble
    if (log.id?.startsWith('user-') || log.message?.startsWith('You:'))
        return <UserMessageItem log={log} />;

    const isSuccess = log.type === 'success';
    const isWarning = log.type === 'warning';
    const isAgent   = log.id?.startsWith('agent-');
    const actionSteps = normalizeAssistantLogDetails(log.data?.details).actionSteps;

    return (
        <div className="flex gap-2.5 animate-in fade-in slide-in-from-bottom-2 duration-300 mb-1">
            <div className="flex flex-col items-center pt-1.5 shrink-0">
                <div className={classNames(
                    "w-1.5 h-1.5 rounded-full shrink-0",
                    isSuccess ? "bg-green-400" : isWarning ? "bg-orange-400" : "bg-blue-400"
                )} />
                <div className="w-px flex-1 bg-white/10 mt-1" />
            </div>
            <div className="pb-3 w-full min-w-0">
                <div className="flex items-center gap-2 mb-1">
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--fg-3)' }}>{log.timestamp}</span>
                    {isSuccess && <span style={{ fontSize: 10, color: '#34d399', fontWeight: 600 }}>{t('assistant.detected')}</span>}
                    {isAgent && log.data?.thought && <span style={{ fontSize: 10, color: '#a78bfa', fontWeight: 700 }}>{t('assistant.aiPlan')}</span>}
                </div>
                <p style={{ fontFamily: 'var(--f-sans)', fontSize: 12, color: 'var(--fg-2)', lineHeight: 1.55, whiteSpace: 'pre-wrap', margin: 0 }}>
                    {userFacingAssistantText(log.message)}
                </p>

                {/* Rich Agent Data */}
                {log.data && (
                    <div className="mt-2 rounded-lg p-2.5" style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)' }}>
                        {log.data.thought && (
                            <div className="mb-2 pb-2" style={{ borderBottom: '0.5px solid rgba(255,255,255,0.07)', fontStyle: 'italic', fontSize: 11, color: '#c4b5fd', lineHeight: 1.5 }}>
                                "{log.data.thought}"
                            </div>
                        )}
                        {actionSteps.some(active => active?.action || active?.result?.message || active?.error) && (
                            <ul className="space-y-1">
                                {actionSteps.filter(active => active?.action || active?.result?.message || active?.error).map((active, i) => (
                                    <li key={i} className="flex items-start gap-2" style={{ fontSize: 11 }}>
                                        <span style={{ color: active.status === 'success' ? '#34d399' : '#fbbf24' }}>
                                            {active.status === 'success' ? '✓' : '•'}
                                        </span>
                                        <span style={{ color: 'var(--fg-2)' }}>
                                            <span style={{ fontWeight: 600, color: 'var(--fg)' }}>{userFacingAssistantText(active.action)}</span>
                                            {active.result?.message && <span style={{ opacity: 0.7 }}> — {userFacingAssistantText(active.result.message)}</span>}
                                            {active.error && <span style={{ color: '#fbbf24' }}> — {userFacingAssistantText(active.error)}</span>}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {log.data.issues && log.data.issues.length > 0 && (
                            <div className="mt-2 rounded-md p-2" style={{ background: 'rgba(251,146,60,0.1)', color: '#fb923c', fontSize: 11 }}>
                                <strong>⚠ Issues:</strong>
                                <ul className="list-disc list-inside mt-1" style={{ opacity: 0.85 }}>
                                    {log.data.issues.map((issue, idx) => <li key={idx}>{userFacingAssistantText(issue)}</li>)}
                                </ul>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};


const AgentPlanCard = ({ suggestion, onAccept, onReject }) => {
    const { t } = useTranslation('editor');
    const { thought, actions } = suggestion.data;

    return (
        <div
            className="rounded-xl mb-4 overflow-hidden animate-in fade-in zoom-in-95 duration-500"
            style={{
                background: 'color-mix(in oklch, var(--violet) 8%, rgba(255,255,255,0.03))',
                border: '0.5px solid color-mix(in oklch, var(--violet) 30%, transparent)',
            }}
        >
            {/* Top accent bar */}
            <div className="h-px w-full" style={{ background: 'linear-gradient(90deg, var(--violet), var(--accent))' }} />

            <div className="p-3">
                {/* Header */}
                <div className="flex items-center gap-2 mb-3">
                    <div
                        className="p-1 rounded"
                        style={{ background: 'color-mix(in oklch, var(--violet) 18%, transparent)', border: '0.5px solid color-mix(in oklch, var(--violet) 32%, transparent)' }}
                    >
                        <Brain className="w-3 h-3" style={{ color: 'var(--violet)' }} />
                    </div>
                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--violet)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>
                        {t('assistant.rokaPlan')}
                    </span>
                </div>

                <div className="mb-3">
                    <div
                        className="mb-2 pl-2 text-[11px] leading-relaxed"
                        style={{ fontStyle: 'italic', color: 'var(--fg-3)', borderLeft: '1.5px solid color-mix(in oklch, var(--violet) 40%, transparent)' }}
                    >
                        "{thought}"
                    </div>
                    <div className="rounded-lg p-2 max-h-32 overflow-y-auto" style={{ background: 'rgba(0,0,0,0.3)', border: '0.5px solid rgba(255,255,255,0.06)' }}>
                        <ul className="space-y-1">
                            {(Array.isArray(actions) ? actions : []).map((action, i) => (
                                <li key={i} className="flex items-center gap-2" style={{ fontSize: 11, color: 'var(--fg-2)' }}>
                                    <span style={{ fontFamily: 'var(--f-mono)', color: 'var(--accent)' }}>[{action.name}]</span>
                                    <span className="truncate">{JSON.stringify(action.args)}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </div>

                <div className="flex gap-2">
                    <button
                        onClick={() => onAccept(suggestion)}
                        className="vl-action-primary flex-1"
                        style={{ minHeight: 38, padding: '0 12px', fontSize: 12 }}
                    >
                        <Check className="w-3 h-3" /> {t('assistant.approvePlan')}
                    </button>
                    <button
                        onClick={() => onReject(suggestion.id)}
                        className="flex-1 text-xs py-1.5 rounded-md transition-all flex items-center justify-center gap-1"
                        style={{ background: 'rgba(255,255,255,0.05)', border: '0.5px solid rgba(255,255,255,0.1)', color: 'var(--fg-3)' }}
                        onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.09)'; e.currentTarget.style.color = 'var(--fg)'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.05)'; e.currentTarget.style.color = 'var(--fg-3)'; }}
                    >
                        <X className="w-3 h-3" /> {t('assistant.revise')}
                    </button>
                </div>
            </div>
        </div>
    );
};


const SuggestionCard = ({ suggestion, onAccept, onReject }) => {
    const { t } = useTranslation('editor');
    return (
        <div
            className="rounded-xl p-3 mb-3 animate-in fade-in zoom-in-95 duration-500"
            style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.09)' }}
        >
            <div className="flex items-center gap-2 mb-2">
                <RokaMark size={16} />
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>
                    {suggestion.type || t('assistant.suggestion')}
                </span>
            </div>

            <p className="leading-relaxed mb-3" style={{ fontFamily: 'var(--f-sans)', fontSize: 12, color: 'var(--fg-2)' }}>
                {suggestion.message || suggestion.label || t('assistant.applyThisSuggestion')}
            </p>

            <div className="flex gap-2">
                <button
                    onClick={() => onAccept(suggestion)}
                    className="flex-1 text-xs py-1.5 rounded-md transition-all font-semibold flex items-center justify-center gap-1"
                    style={{
                        background: 'color-mix(in oklch, var(--accent) 18%, transparent)',
                        border: '0.5px solid color-mix(in oklch, var(--accent) 35%, transparent)',
                        color: 'var(--accent)',
                    }}
                    onMouseEnter={e => { e.currentTarget.style.background = 'color-mix(in oklch, var(--accent) 26%, transparent)'; }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'color-mix(in oklch, var(--accent) 18%, transparent)'; }}
                >
                    <Check className="w-3 h-3" /> {t('assistant.apply')}
                </button>
                <button
                    onClick={() => onReject(suggestion.id)}
                    className="flex-1 text-xs py-1.5 rounded-md transition-all flex items-center justify-center gap-1"
                    style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.08)', color: 'var(--fg-3)' }}
                    onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.09)'; e.currentTarget.style.color = 'var(--fg)'; }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.04)'; e.currentTarget.style.color = 'var(--fg-3)'; }}
                >
                    <X className="w-3 h-3" /> {t('assistant.dismiss')}
                </button>
            </div>
        </div>
    );
};

// Next-action chips shown after a command completes.
// Each suggestion is a standalone button that submits itself as a command.
const NextActionsCard = ({ suggestion, onAccept, onReject }) => {
    const { t } = useTranslation('editor');
    const items = (suggestion.data?.suggestions || []).slice(0, 1);
    if (items.length === 0) return null;
    return (
        <div
            className="rounded-xl p-3 mb-2 animate-in fade-in slide-in-from-bottom-2 duration-300"
            style={{ background: 'rgba(255,255,255,0.04)', border: '0.5px solid rgba(255,255,255,0.1)' }}
        >
            <div className="flex items-center gap-1.5 mb-2.5">
                <RokaMark size={16} />
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>
                    {t('assistant.whatsNext')}
                </span>
                <button
                    onClick={() => onReject(suggestion.id)}
                    style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--fg-3)', padding: 2 }}
                >
                    <X style={{ width: 10, height: 10 }} />
                </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {items.map((item, i) => (
                    <button
                        key={i}
                        onClick={() => onAccept(suggestion, item)}
                        style={{
                            width: '100%', textAlign: 'left', padding: '8px 10px',
                            borderRadius: 8, cursor: 'pointer',
                            background: 'rgba(255,255,255,0.05)',
                            border: '0.5px solid rgba(255,255,255,0.08)',
                            color: 'var(--fg-2)', fontFamily: 'var(--f-sans)', fontSize: 12,
                            transition: 'all 0.15s',
                        }}
                        onMouseEnter={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.09)'; e.currentTarget.style.color = 'var(--fg)'; e.currentTarget.style.borderColor = 'rgba(255,255,255,0.14)'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.05)'; e.currentTarget.style.color = 'var(--fg-2)'; e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)'; }}
                    >
                        {item}
                    </button>
                ))}
            </div>
        </div>
    );
};


// --- Main Panel ---

// --- Main Panel ---

const UPLOAD_STEPS = ['uploading', 'processing', 'ready'];

const UploadStatusCard = ({ asset }) => {
    const { t } = useTranslation('editor');
    const UPLOAD_STEP_LABELS = {
        uploading: t('assistant.uploadUploading'),
        processing: t('assistant.uploadProcessing'),
        ready: t('assistant.uploadReady'),
    };
    const phase = asset.uploadPhase || 'uploading';
    const phaseIdx = UPLOAD_STEPS.indexOf(phase);

    return (
        <div className="rounded-lg p-3 mb-3 border" style={{ background: 'rgba(0,0,0,0.3)', borderColor: 'var(--line)' }}>
            <div className="flex items-center justify-between mb-2.5">
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                    {UPLOAD_STEP_LABELS[phase]}…
                </span>
                <Loader2 className="w-3 h-3 animate-spin" style={{ color: 'var(--accent)' }} />
            </div>
            {/* Step bar */}
            <div className="flex items-center gap-1 mb-2">
                {UPLOAD_STEPS.map((s, i) => (
                    <React.Fragment key={s}>
                        <div className="flex items-center gap-1">
                            <span className="w-1.5 h-1.5 rounded-full transition-all" style={{ background: i <= phaseIdx ? 'var(--accent)' : 'rgba(255,255,255,0.15)' }} />
                            <span style={{ fontFamily: 'var(--f-mono)', fontSize: 8, color: i <= phaseIdx ? 'var(--fg-2)' : 'var(--fg-4)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                                {UPLOAD_STEP_LABELS[s]}
                            </span>
                        </div>
                        {i < UPLOAD_STEPS.length - 1 && (
                            <div className="flex-1 h-px mx-1" style={{ background: i < phaseIdx ? 'var(--accent)' : 'rgba(255,255,255,0.1)' }} />
                        )}
                    </React.Fragment>
                ))}
            </div>
            {/* Animated progress bar */}
            <div className="h-px w-full rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.08)' }}>
                <div
                    className="h-full rounded-full transition-all duration-1000"
                    style={{
                        width: phase === 'uploading' ? '35%' : phase === 'processing' ? '70%' : '100%',
                        background: 'var(--accent)',
                        boxShadow: '0 0 6px var(--accent)'
                    }}
                />
            </div>
            {/* What's actually happening — explains the "processing" step rather
                than leaving it as an opaque spinner. This is the only thing the
                assistant panel should say while a proxy is generating; the real,
                content-aware insight comes once uploadPhase reaches 'ready' (see
                the asset_added advisory trigger below). */}
            {phase === 'processing' && (
                <div className="mt-2" style={{ fontFamily: 'var(--f-sans)', fontSize: 10, color: 'var(--fg-3)', lineHeight: 1.4 }}>
                    {t('assistant.uploadProcessingDetail')}
                </div>
            )}
            {/* GCS trust note */}
            <div className="flex items-center gap-1.5 mt-2">
                <Shield className="w-2.5 h-2.5 shrink-0" style={{ color: 'var(--fg-4)' }} />
                <span style={{ fontFamily: 'var(--f-sans)', fontSize: 9, color: 'var(--fg-4)' }}>
                    {t('assistant.securelyUploaded')}
                </span>
            </div>
        </div>
    );
};

// Caption style presets: components/Assistant/captionStylePacks.js (shared with mobile).

const CaptionStylesCard = ({ log }) => {
    const { t } = useTranslation('editor');
    const [applied, setApplied] = useState(null);
    const applyStyle = (style) => {
        // R116 - one builder, one apply path (captionStylePacks.js). This used
        // to loop `updateClip` per clip, which meant no transaction: undoing a
        // style change took one undo PER CAPTION, and a failure halfway left
        // half the captions restyled. `applyCaptionStyleToAll` is one
        // transaction with a rollback, and it is what mobile already used.
        const updates = captionPackUpdates(style);
        if (!updates) return;
        if (!useTimelineStore.getState().applyCaptionStyleToAll(updates)) return;
        setApplied(style.id);
        useAIStore.getState().setActiveTab('captions');
    };

    return (
        <div
            className="roka-caption-styles animate-in fade-in slide-in-from-bottom-2 duration-300"
        >
            {/* Header */}
            <div className="flex items-center gap-2 mb-3">
                <div style={{
                    width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                    background: 'linear-gradient(135deg, #00E5FF 0%, #8A2BE2 100%)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                    <Type style={{ color: '#fff', width: 9, height: 9 }} />
                </div>
                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>
                    {t('assistant.captionStyle')}
                </span>
                <span className="roka-caption-styles__count">{t('assistant.captionStyleCount', { count: CAPTION_STYLES.length })}</span>
            </div>
            <p className="roka-caption-styles__description">{t('assistant.captionStyleDescription')}</p>
            <div className="roka-caption-styles__selection" aria-live="polite">
                {applied
                    ? t('assistant.captionStyleApplied', { name: CAPTION_STYLES.find(style => style.id === applied)?.name || '' })
                    : t('assistant.captionStylePrompt')}
            </div>

            {/* Style cards */}
            <div className="roka-caption-styles__rail" role="group" aria-label={t('assistant.captionStyleOptions')}>
                {CAPTION_STYLES.map(style => {
                    const isActive = applied === style.id;
                    return (
                        <button
                            key={style.id}
                            onClick={() => applyStyle(style)}
                            className="roka-caption-styles__option flex-shrink-0 transition-all"
                            aria-label={t('assistant.applyCaptionStyle', { name: style.name, font: style.fontLabel })}
                            aria-pressed={isActive}
                            style={{
                                width: 128,
                                minWidth: 128,
                                borderRadius: 10,
                                padding: 0,
                                border: 'none',
                                cursor: 'pointer',
                                background: isActive
                                    ? 'linear-gradient(135deg, #00E5FF 0%, #8A2BE2 100%)'
                                    : 'rgba(255,255,255,0.06)',
                                boxShadow: isActive ? '0 0 12px rgba(0,229,255,0.2)' : 'none',
                                transform: isActive ? 'scale(1.04)' : 'scale(1)',
                                transition: 'all 0.2s cubic-bezier(.22,.61,.36,1)',
                            }}
                        >
                            {/* Inner card */}
                            <div style={{
                                margin: isActive ? 1.5 : 1,
                                borderRadius: isActive ? 8.5 : 9,
                                background: isActive ? '#0a0a0c' : '#111114',
                                border: isActive ? 'none' : '0.5px solid rgba(255,255,255,0.08)',
                                overflow: 'hidden',
                                textAlign: 'center',
                            }}>
                                {/* Video-like preview area */}
                                <div style={{
                                    height: 58,
                                    background: 'linear-gradient(160deg, #1a1a2e 0%, #0d0d1a 100%)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    padding: '0 6px',
                                    position: 'relative',
                                    overflow: 'hidden',
                                }}>
                                    {/* Subtle video scanline texture */}
                                    <div style={{
                                        position: 'absolute', inset: 0,
                                        backgroundImage: 'repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(0,0,0,0.08) 2px, rgba(0,0,0,0.08) 4px)',
                                        pointerEvents: 'none',
                                    }} />
                                    {/* R116 - one preview, shared with the mobile sheet
                                        and the chat box's Styles menu, so the same pack
                                        cannot look like three different packs. */}
                                    <span style={{ ...previewStyle(style, 22), position: 'relative', zIndex: 1 }}>
                                        {sampleParts(style).map((part, i) => <span key={i} style={part.size !== 1 ? { fontSize: `${part.size}em` } : undefined}>{part.text}</span>)}
                                    </span>
                                    {isActive && <span className="roka-caption-styles__selected-mark" aria-hidden="true"><Check size={11} /></span>}
                                </div>
                                {/* Style name + font label + tag */}
                                <div style={{ padding: '7px 7px 8px', textAlign: 'left' }}>
                                    <div style={{
                                        fontFamily: 'var(--f-mono)',
                                        fontSize:   9,
                                        color:      isActive ? '#00E5FF' : 'var(--fg-3)',
                                        letterSpacing: '0.07em',
                                        textTransform: 'uppercase',
                                        lineHeight: 1.35,
                                        transition: 'color 0.2s',
                                    }}>
                                        {style.name}
                                    </div>
                                    <div style={{
                                        fontFamily: FONT_STACK(style.font),
                                        fontWeight: style.weight,
                                        fontStyle:  style.style || 'normal',
                                        fontSize:   9,
                                        color:      isActive ? 'rgba(0,229,255,0.88)' : 'var(--fg-2)',
                                        lineHeight: 1.4,
                                        transition: 'color 0.2s',
                                        whiteSpace: 'nowrap',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                    }}>
                                        {style.fontLabel}
                                    </div>
                                    <div style={{
                                        fontFamily: 'var(--f-mono)',
                                        fontSize:   8,
                                        color:      isActive ? 'rgba(0,229,255,0.72)' : 'var(--fg-3)',
                                        letterSpacing: '0.05em',
                                        lineHeight: 1.4,
                                        transition: 'color 0.2s',
                                    }}>
                                        {style.tag}
                                    </div>
                                </div>
                            </div>
                        </button>
                    );
                })}
            </div>
        </div>
    );
};

const ReasoningPanel = ({ className, onImportMedia }) => {
    const { t } = useTranslation('editor');
    const { logs, isAnalyzing, setIsAnalyzing, addLog, resolveCommandSuggestion, contextualSuggestion, quickChips, setActiveTab } = useAIStore();
    // R91: Auto mode changes the input hint (EditingStylePicker below the box);
    // a style change re-reads the project for the Brain (effect below).
    const editingMode = useTimelineStore(s => s.editingMode);
    const editingStyle = useTimelineStore(s => s.editingStyle);
    const autoEditReports = useTimelineStore(s => s.autoEditReports);
    const lastAutoEdit = Array.isArray(autoEditReports) ? autoEditReports[autoEditReports.length - 1] : null;
    const { uploadedFile, assets, projectId } = useTimelineStore(useShallow(state => ({
        uploadedFile:  state.uploadedFile,
        assets:        state.assets,
        projectId:     state.projectId,
    })));

    const scrollRef = useRef(null);
    const editStepsRevision = useEditStepsStore(state => `${state.jobId || ''}:${state.steps.length}:${state.steps[state.steps.length - 1]?.state || ''}`);
    const [referenceDocuments, setReferenceDocuments] = useState([]);
    const [referenceMedia, setReferenceMedia] = useState([]);
    const [planApprovals, setPlanApprovals] = useState([]);

    useEffect(() => {
        const remove = (payload) => setPlanApprovals(current => current.filter(item => item.jobId !== payload?.jobId));
        const offRequired = EventBus.on(EVENT_TYPES.APPROVAL_REQUIRED, payload => {
            if (!Array.isArray(payload?.planSteps) || !payload.jobId) return;
            setPlanApprovals(current => current.some(item => item.jobId === payload.jobId) ? current : [...current, payload]);
        });
        const offGranted = EventBus.on(EVENT_TYPES.APPROVAL_GRANTED, remove);
        const offDenied = EventBus.on(EVENT_TYPES.APPROVAL_DENIED, remove);
        const offCancelled = EventBus.on(EVENT_TYPES.JOB_CANCELLED, remove);
        return () => { offRequired?.(); offGranted?.(); offDenied?.(); offCancelled?.(); };
    }, []);

    const answerPlanApproval = useCallback((approval, granted, selectedStepIds) => {
        if (granted) EventBus.emit(EVENT_TYPES.APPROVAL_GRANTED, { jobId: approval.jobId, selectedStepIds, approvedAt: Date.now() });
        else EventBus.emit(EVENT_TYPES.APPROVAL_DENIED, { jobId: approval.jobId, reason: 'User chose not now', deniedAt: Date.now() });
    }, []);

    useEffect(() => { setReferenceDocuments([]); setReferenceMedia([]); }, [projectId]);

    // The conversation is ROKA's chat. Internal operation updates and
    // suggestion cards stay out of the visible stream.
    const visibleFeedItems = useMemo(() => logs.filter(item => item.type !== 'step'), [logs]);

    // Keep the newest result visible after each completed message or action.
    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }, [visibleFeedItems, editStepsRevision]);

    const proxying = assets.filter(a => a.isProxying);
    const isEmpty = visibleFeedItems.length === 0 && !isAnalyzing;

    // ... imports
    // ... imports removed


    // ... (existing helper components)

    // --- Editorial Brain ---
    // The Brain used to re-interpret every typed command with its own separate
    // GPT-4o call (see git history) — a second, independent guess at the same
    // input that could disagree with the real pipeline below, and whose
    // "execution" never actually touched the timeline. It now reports completed
    // analysis in ROKA's chat and keeps only its processing cue in BrainPanel.
    const {
        analyzeProject,
        sendFeedback:   brainSendFeedback,
        isProcessing:   brainIsProcessing,
        lastResponse:   brainLastResponse,
    } = useBrain();

    // An Auto run can record several successful edit operations in quick
    // succession. Re-analyzing after each one spent the shared AI request
    // budget on nearly identical project snapshots and could hit the server's
    // per-IP limiter. Coalesce edit and style changes into one trailing
    // advisory after the user has had a moment to continue editing.
    const analysisDebounceTimerRef = useRef(null);
    const scheduleEditAnalysis = useCallback(() => {
        if (analysisDebounceTimerRef.current) clearTimeout(analysisDebounceTimerRef.current);
        analysisDebounceTimerRef.current = setTimeout(() => {
            analysisDebounceTimerRef.current = null;
            analyzeProject('edit_applied');
        }, 8000);
    }, [analyzeProject]);
    useEffect(() => () => {
        if (analysisDebounceTimerRef.current) clearTimeout(analysisDebounceTimerRef.current);
    }, []);

    // Advisory trigger: analyze once per project load ("project_opened").
    //
    // GUARD: if the user's very first action after opening is dropping a
    // file, this effect used to fire immediately — before the upload could
    // possibly have landed — giving a content-free "start by uploading
    // footage" advisory at the exact moment the UploadStatusCard below is
    // already showing that an upload IS in progress. Two contradictory
    // messages, one of them stale on arrival. If any asset is actively
    // proxying right now, skip the analysis call here (still mark the ref,
    // so the asset_added effect below — which correctly waits for uploads to
    // settle — is allowed to fire) and let THAT be the project's first real
    // advisory once the footage is actually ready to talk about. A project
    // reopened with already-settled clips (not proxying) is unaffected —
    // this only defers the truly-empty-at-this-instant case.
    const analyzedProjectRef = useRef(null);
    useEffect(() => {
        if (!projectId || analyzedProjectRef.current === projectId) return;
        analyzedProjectRef.current = projectId;
        if (assets.some(a => a.isProxying)) return;
        analyzeProject('project_opened');
    }, [projectId, analyzeProject, assets]);

    // R91: picking another editing style changes what the Brain should advise
    // (no b-roll push for a podcast, no hook-first reorder for a vlog). Re-read
    // the project once the choice settles; the first value (project load) is
    // skipped, the project_opened analysis above already covers it.
    const lastStyleRef = useRef(undefined);
    useEffect(() => {
        if (lastStyleRef.current === undefined) { lastStyleRef.current = editingStyle; return undefined; }
        if (lastStyleRef.current === editingStyle) return undefined;
        lastStyleRef.current = editingStyle;
        if (!projectId || analyzedProjectRef.current !== projectId) return undefined;
        scheduleEditAnalysis();
        return undefined;
    }, [editingStyle, projectId, scheduleEditAnalysis]);

    // Analyze when a new asset finishes uploading ("asset_added").
    // Tracks the count of non-proxying assets so it only fires once per new asset,
    // not on every proxy-progress re-render. Seeded with the CURRENT count (not 0)
    // so re-opening a project that already has clips doesn't immediately double-fire
    // this right after the project_opened effect above.
    // DEBOUNCED: uploading several files completed one proxy at a time, and each
    // completion fired its own analyzeProject('asset_added') — so the Brain ran
    // N times and, because it was looking at a bin that was still filling up,
    // returned essentially the same generic answer each time instead of reading
    // the whole bin together. Now the timer resets on every new arrival and only
    // fires once the uploads have settled, so one analysis sees ALL the footage.
    const lastReadyAssetCountRef = useRef(assets.filter(a => !a.isProxying).length);
    const assetSettleTimerRef = useRef(null);
    useEffect(() => {
        const readyCount = assets.filter(a => !a.isProxying).length;
        const stillProxying = assets.some(a => a.isProxying);
        const isNewAsset = readyCount > lastReadyAssetCountRef.current;
        lastReadyAssetCountRef.current = readyCount;

        if (!isNewAsset || !projectId || analyzedProjectRef.current !== projectId) return;

        // Reset the window on each arrival; don't analyse while uploads are in flight.
        if (assetSettleTimerRef.current) clearTimeout(assetSettleTimerRef.current);
        assetSettleTimerRef.current = setTimeout(async () => {
            assetSettleTimerRef.current = null;
            const st = useTimelineStore.getState();
            if (st.assets?.some(a => a.isProxying)) return; // still busy — a later arrival will re-arm

            // The upload analysis includes the latest timeline and style, so
            // it supersedes any queued post-edit refresh.
            if (analysisDebounceTimerRef.current) clearTimeout(analysisDebounceTimerRef.current);
            analysisDebounceTimerRef.current = null;

            const out = await analyzeProject('asset_added');

            // SINGLE VOICE: the Brain is the assistant. IDELayout no longer posts
            // its own "I've got your N clips ready" message, so this is the only
            // safety net — a minimal factual note if the Brain returned nothing
            // (no API key, network failure). It deliberately doesn't give advice,
            // so it can never contradict the Brain.
            const r = out?.response || {};
            const spoke = !!(r.message || r.insight || (r.suggestions || []).length || (r.warnings || []).length);
            if (!spoke) {
                const mediaCount = (st.assets || []).filter(a => ['video', 'image'].includes((a.type || '').toLowerCase()) && !a.assistantReference).length;
                if (mediaCount > 0) {
                    addLog({
                        id: 'bin-ready-' + Date.now(),
                        type: 'assistant',
                        message: t('assistant.analysisFallbackBrief'),
                        timestamp: new Date().toLocaleTimeString(),
                    });
                }
            }
        }, stillProxying ? 4000 : 1200);

        return () => {
            if (assetSettleTimerRef.current) clearTimeout(assetSettleTimerRef.current);
        };
    }, [assets, projectId, analyzeProject, t]);

    // Re-analyze after edits settle. Auto runs can record
    // several successful operations; scheduleEditAnalysis coalesces the burst
    // into one request using the latest edit ledger and timeline.
    const editCount = useTimelineStore(s => (s.editHistory || []).length);
    const lastAnalyzedEditCountRef = useRef(editCount);
    useEffect(() => {
        if (editCount <= lastAnalyzedEditCountRef.current) {
            lastAnalyzedEditCountRef.current = editCount;
            return;
        }
        lastAnalyzedEditCountRef.current = editCount;
        // Same reasoning as the project_opened guard above: an edit applied
        // while a DIFFERENT asset (e.g. the second file of a multi-import) is
        // still proxying re-analyzes a media bin that's still filling in —
        // this trigger was the one left unguarded when that fix landed, and
        // it reproduces the identical "generic pass vs. real pass, shown out
        // of context" mismatch via a different door. asset_added already
        // fires its own analysis once the upload actually settles, so
        // skipping here (rather than queueing a retry) loses nothing.
        if (projectId && !assets.some(a => a.isProxying)) scheduleEditAnalysis();
    }, [editCount, projectId, assets, scheduleEditAnalysis]);

    // Run queued requests (above) once the video is ready and Roka is free.
    // Mirrors MobileAIBar's wiring — without this, a prompt queued on desktop
    // while the video is still preparing would never run.
    useEffect(() => {
        const run = () => { drainPromptQueue(t); };
        const offTimeline = useTimelineStore.subscribe(run);
        const offAI = useAIStore.subscribe(run);
        run();
        return () => { offTimeline(); offAI(); };
    }, [t]);

    // Send one concise ROKA chat reply for each completed analysis.
    const lastBrainKeyRef = useRef(null);
    useEffect(() => {
        if (!brainLastResponse) return;
        const r = brainLastResponse.response || {};
        const commandSuggestions = (Array.isArray(r.suggestions) ? r.suggestions : [])
            .map(toCommandSuggestion)
            .filter(Boolean)
            .slice(0, 3);
        const candidates = [r.message, r.insight, r.summary, commandSuggestions.length ? null : r.suggestions?.[0], r.warnings?.[0]]
            .map(value => {
                const text = typeof value === 'string' ? value : value?.reason || value?.message || value?.text || value?.label;
                return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
            })
            .filter(Boolean);
        const fullBrief = [...new Set(candidates)].slice(0, 2).join(' ');
        const brief = fullBrief.length > 320 ? `${fullBrief.slice(0, 317).trimEnd()}…` : fullBrief;
        if (!brief && !commandSuggestions.length) return;

        // De-dupe unrelated re-renders, not completed analyses. Text and
        // proposal IDs can be identical across valid re-analyses, so use the
        // hook's monotonic response identity when available.
        const key = brainLastResponse.responseRevision != null
            ? `${projectId || ''}:${brainLastResponse.responseRevision}`
            : brainLastResponse.sessionId
                ? `${projectId || ''}:${brainLastResponse.sessionId}:${brief}`
                : `${projectId || ''}:${brief}`;
        if (lastBrainKeyRef.current === key) return;
        lastBrainKeyRef.current = key;

        addLog({
            id: `brain-brief-${Date.now()}`,
            type: commandSuggestions.length ? 'command_suggestions' : 'assistant',
            message: brief || 'I’ve finished reviewing the project. Choose a next step below.',
            commandSuggestions: commandSuggestions.length ? commandSuggestions : undefined,
            timestamp: new Date().toLocaleTimeString(),
        });
    }, [brainLastResponse, projectId, addLog]);

    // --- Command Handling Logic ---
    const inputRef = useRef(null);
    const lastSubmitRef = useRef(0);

    const commandText = (value) => {
        if (typeof value === 'string') return value.trim();
        if (!value || typeof value !== 'object') return '';
        for (const key of ['command', 'prompt', 'text', 'content', 'message', 'request', 'label']) {
            if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
        }
        return '';
    };

    const answerClarification = (log, question, value, label = value) => {
        if (workflowController.getState() !== 'clarifying') return;
        const answer = question?.parameter ? { [question.parameter]: value } : { answer: value };
        useAIStore.getState().resolveClarification?.(log?.id);
        addLog({
            id: 'user-' + Date.now(),
            timestamp: new Date().toLocaleTimeString(),
            type: 'info',
            message: `You: ${label}`,
        });
        workflowController.submitClarification(answer);
    };

    const cancelClarification = (log) => {
        if (!workflowController.cancelClarification()) return;
        useAIStore.getState().resolveClarification?.(log?.id);
        addLog({
            id: 'clarification-cancelled-' + Date.now(),
            timestamp: new Date().toLocaleTimeString(),
            type: 'info',
            message: t('assistant.operationCancelled'),
        });
    };

    const processCommand = async (commandOverride = null, { logUserMessage = true } = {}) => {
        const input = inputRef.current;
        if (!input) return;
        const typedCommand = commandOverride == null ? commandText(input.value) : commandText(commandOverride);
        if (commandOverride != null && !typedCommand) {
            addLog({
                id: `agent-invalid-command-${Date.now()}`,
                timestamp: new Date().toLocaleTimeString(),
                type: 'warning',
                message: 'I could not read that edit request. Please send it again as text.',
            });
            return;
        }
        if (!typedCommand && referenceDocuments.length === 0 && referenceMedia.length === 0) return;
        const commandWithDocuments = commandOverride == null ? withAssistantDocuments(
            typedCommand,
            referenceDocuments,
            t('assistant.documentDefaultPrompt')
        ) : typedCommand;
        const command = commandOverride == null
            ? withAssistantMedia(commandWithDocuments, referenceMedia, t('assistant.mediaDefaultPrompt'))
            : commandWithDocuments;

        // Dedup guard: ignore if same message submitted < 300 ms ago
        const now = Date.now();
        if (now - lastSubmitRef.current < 300) return;
        lastSubmitRef.current = now;

        input.value = '';

        if (logUserMessage) {
            addLog({
                id: 'user-' + now,
                timestamp: new Date().toLocaleTimeString(),
                type: 'info',
                message: `You: ${typedCommand || (referenceDocuments.length ? t('assistant.documentDefaultPrompt') : t('assistant.mediaDefaultPrompt'))}`
                    + ([...referenceDocuments, ...referenceMedia].length
                        ? `\n${t('assistant.referencesLabel', { defaultValue: 'References' })}: ${[...referenceDocuments, ...referenceMedia].map(item => item.name).join(', ')}`
                        : '')
            });
        }

        // Keep the composer live during a long edit. New requests are queued
        // behind the current run instead of being dropped or interrupting it.
        if (useAIStore.getState().isAnalyzing) {
            useAIStore.getState().enqueuePrompt(command);
            addLog({
                id: 'queued-' + now,
                type: 'assistant',
                message: t('assistant.requestQueued'),
                timestamp: new Date().toLocaleTimeString(),
            });
            return;
        }

        // Continue a pending question only when the message looks like an
        // answer. Everything else retires that question and goes through the
        // normal parser as a fresh request, including conversational phrasing
        // such as "I want a short" or "Can you make captions?".
        const wfState = workflowController.getState();
        if (wfState === 'clarifying') {
            if (!isNewTaskWhileClarifying(command)) {
                useAIStore.getState().resolveClarification?.();
                workflowController.submitClarification({ answer: command });
                return;
            }
            useAIStore.getState().resolveClarification?.();
            workflowController.cancelClarification();
        }

        setIsAnalyzing(true);
        const { uploadedFile, tracks, assets: mediaBin } = useTimelineStore.getState();
        const hasClips = tracks?.some(t => t.clips?.length > 0);
        const hasVisualAssets = (mediaBin || []).some(asset => ['video', 'image'].includes(asset.type) && !asset.assistantReference);

        if (!uploadedFile && !hasClips && !hasVisualAssets && !command.toLowerCase().includes('sample')) {
            addLog({
                id: 'agent-err-' + now,
                timestamp: new Date().toLocaleTimeString(),
                type: 'warning',
                message: t('assistant.noFileSelected')
            });
            setIsAnalyzing(false);
            return;
        }

        // Video still uploading / preparing → Roka queues the request and runs
        // it once the video can play (agent/rokaPromptQueue.js), instead of running
        // against an asset with no usable duration yet (which read as a bogus
        // "duration mismatch, please clarify"). Desktop used to skip this check
        // entirely and hit that failure directly; the drain effect below is what
        // actually re-runs the queued prompt once the video is ready.
        if (enqueueIfVideoNotReady(command, t)) {
            setIsAnalyzing(false);
            return;
        }

        try {
            workflowController.processUserPrompt(command);
        } catch (err) {
            setIsAnalyzing(false);
            console.error(err);
            addLog({
                id: 'agent-crash-' + now,
                timestamp: new Date().toLocaleTimeString(),
                type: 'warning',
                message: t('assistant.rokaError', { message: err.message })
            });
        }
    };

    const handleChooseCommandSuggestion = (log, option) => {
        const label = option?.label || option?.command || 'that edit';
        resolveCommandSuggestion(log.id, `I’ll run “${label}” now.`);
        processCommand(option?.command || label, { logUserMessage: false });
    };
    const handleDismissCommandSuggestion = (log) => {
        resolveCommandSuggestion(log.id, 'No change made. Tell me what you would like to do next.');
    };

    // Shared by every BrainPanel instance (the in-feed advisories and the
    // processing-state one). Tapping a suggestion chip is a one-click "accept"
    // gesture — it must run the command through the real pipeline, not just
    // fill the input box and wait for Enter.
    const handleBrainCommand = (text) => {
        processCommand(text);
    };

    const handleKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            processCommand();
        }
    };

    // One cancel path for the in-feed "Cancel" and the composer's stop button.
    const cancelRun = () => {
        workflowController.cancelCurrentJob();
        setIsAnalyzing(false);
        addLog({
            id: 'cancelled-' + Date.now(),
            type: 'info',
            message: t('assistant.operationCancelled'),
            timestamp: new Date().toLocaleTimeString()
        });
    };

    return (
        <aside className={classNames("relative w-full h-full border-l border-border bg-card flex flex-col shadow-[-4px_0_15px_-3px_rgba(0,0,0,0.1)]", className)}>
            {/* Header */}
            <div className="roka-chat-header">
                <div className="roka-chat-header__brand" aria-label="ROKA assistant">
                    <span className="roka-chat-header__mark"><RokaMark state={isAnalyzing ? 'reading' : 'listening'} size={25} /></span>
                    <span className="roka-chat-header__wordmark">ROKA</span>
                </div>
                <div className="flex items-center gap-2">
                    {isAnalyzing && <Activity className="w-3 h-3 text-white/70 animate-pulse" />}
                    <div className={classNames(
                        "text-[10px] px-2 py-0.5 rounded-full border transition-colors",
                        isAnalyzing ? "bg-white/10 text-white/80 border-white/15" : "border-white/10"
                    )}
                    style={isAnalyzing ? {} : { background: 'rgba(255,255,255,0.06)', color: 'var(--fg-2)' }}>
                        {isAnalyzing ? t('assistant.rokaWorking') : t('assistant.ready')}
                    </div>
                </div>
            </div>

            {/* Scrollable Content */}
            <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-3 pb-[30rem] space-y-2 relative scroll-smooth">
                {/* Upload progress cards */}
                {proxying.map(asset => (
                    <UploadStatusCard key={asset.id} asset={asset} />
                ))}

                <AgentRunPresence />

                {/* Empty state with contextual suggestion + quick chips */}
                {isEmpty && proxying.length === 0 && (
                    <div className="flex flex-col gap-4 pt-4 pb-2">
                        {lastAutoEdit && (
                            <div className="rounded-xl p-3" style={{ background: 'color-mix(in oklch, var(--accent) 7%, rgba(255,255,255,0.03))', border: '0.5px solid color-mix(in oklch, var(--accent) 22%, transparent)' }}>
                                <div className="flex items-center gap-1.5 mb-2">
                                    <RokaMark size={16} />
                                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>Last Auto edit</span>
                                </div>
                                <div className="flex items-center justify-between gap-3">
                                    <span style={{ fontFamily: 'var(--f-sans)', fontSize: 12, color: 'var(--fg-2)' }}>
                                        {String(lastAutoEdit.styleId || 'Auto').replace(/[_-]+/g, ' ')} style · {lastAutoEdit.steps?.filter(step => step.status === 'complete').length || 0} steps completed
                                    </span>
                                    <button
                                        onClick={() => {
                                            const state = useTimelineStore.getState();
                                            state.setEditingStyle?.(lastAutoEdit.styleId || null);
                                            state.setEditingMode?.('auto');
                                            if (inputRef.current) { inputRef.current.value = 'Edit it'; inputRef.current.focus(); }
                                        }}
                                        className="shrink-0 px-2.5 py-1 rounded-md text-[10px] transition-opacity hover:opacity-80"
                                        style={{ background: 'color-mix(in oklch, var(--accent) 16%, transparent)', border: '0.5px solid color-mix(in oklch, var(--accent) 30%, transparent)', color: 'var(--accent)', fontFamily: 'var(--f-mono)' }}
                                    >
                                        Reuse setup
                                    </button>
                                </div>
                            </div>
                        )}
                        {contextualSuggestion ? (
                            <div className="rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.05)', border: '0.5px solid rgba(255,255,255,0.1)' }}>
                                <div className="flex items-center gap-1.5 mb-2">
                                    <RokaMark size={16} />
                                    <span style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.12em' }}>{t('assistant.tryThis')}</span>
                                </div>
                                <button
                                    onClick={() => { if (inputRef.current) { inputRef.current.value = contextualSuggestion; inputRef.current.focus(); } }}
                                    className="text-left w-full"
                                    style={{ fontFamily: 'var(--f-sans)', fontSize: 13, color: 'var(--fg)', lineHeight: 1.55 }}
                                >
                                    "{contextualSuggestion}"
                                </button>
                            </div>
                        ) : (
                            <div className="flex flex-col items-center gap-2 py-6 opacity-50">
                                <Brain className="w-8 h-8" style={{ color: 'var(--fg-3)' }} />
                                <span style={{ fontFamily: 'var(--f-mono)', fontSize: 10, color: 'var(--fg-2)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{t('assistant.ready')}</span>
                            </div>
                        )}
                        {/* Quick chips */}
                        <div>
                            <span className="block mb-2" style={{ fontFamily: 'var(--f-mono)', fontSize: 9, color: 'var(--fg-2)', textTransform: 'uppercase', letterSpacing: '0.1em' }}>{t('assistant.quickActions')}</span>
                            <div className="flex flex-wrap gap-1.5">
                                {quickChips.map(chip => (
                                    <button
                                        key={chip}
                                        onClick={() => { if (inputRef.current) { inputRef.current.value = chip; inputRef.current.focus(); } }}
                                        className="px-2.5 py-1 rounded-full text-[10px] transition-colors"
                                        style={{ background: 'rgba(255,255,255,0.07)', border: '0.5px solid rgba(255,255,255,0.12)', color: 'var(--fg-2)', fontFamily: 'var(--f-sans)' }}
                                        onMouseEnter={e => { e.currentTarget.style.color = 'var(--fg)'; e.currentTarget.style.background = 'rgba(255,255,255,0.11)'; }}
                                        onMouseLeave={e => { e.currentTarget.style.color = 'var(--fg-2)'; e.currentTarget.style.background = 'rgba(255,255,255,0.07)'; }}
                                    >
                                        {chip}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                )}

                {visibleFeedItems.map(item => <LogItem
                    key={item.id}
                    log={item}
                    onChooseSuggestion={handleChooseCommandSuggestion}
                    onDismissSuggestion={handleDismissCommandSuggestion}
                    onClarificationAnswer={answerClarification}
                    onClarificationCancel={cancelClarification}
                />)}

                {planApprovals.map(approval => <RokaPlanApprovalCard key={approval.jobId} approval={approval} onAnswer={(granted, selected) => answerPlanApproval(approval, granted, selected)} />)}

                <RokaWorkJournal logs={logs} active={isAnalyzing} onCancel={cancelRun} />

                {/* Editorial Brain — CONTENT is no longer rendered here.
                    Each advisory is pushed into the chronological feed above the
                    moment it arrives (see the brainLastResponse effect), so it sits
                    where it actually happened instead of always below the whole
                    conversation. This instance now only shows the "thinking"
                    state — BrainPanel returns null when it has no content and
                    isn't processing. */}
                <BrainPanel
                    brainOutput={null}
                    isProcessing={brainIsProcessing}
                    onSendCommand={handleBrainCommand}
                    onSendFeedback={brainSendFeedback}
                />
            </div>

            {/* Floating composer stays above the conversation while the feed scrolls. */}
            <div className="chat-composer-float">
                {/* Input Area (R110: ChatComposer) */}
                <div className="pointer-events-auto">
                    <ChatComposer
                        inputRef={inputRef}
                        busy={isAnalyzing}
                        placeholder={isAnalyzing ? t('assistant.rokaWorking') : editingMode === 'auto' ? t('editingStyles.autoPlaceholder') : contextualSuggestion ? t('assistant.tryPlaceholder', { suggestion: contextualSuggestion }) : t('assistant.tellRokaPlaceholder')}
                        onKeyDown={handleKeyDown}
                        onSend={processCommand}
                        onStop={cancelRun}
                        newlineHint={t('assistant.newlineHint')}
                        documents={referenceDocuments}
                        onDocumentsChange={setReferenceDocuments}
                        mediaAttachments={referenceMedia}
                        onMediaAttachmentsChange={setReferenceMedia}
                        onImportMedia={async (files) => {
                            const imported = await onImportMedia?.(files);
                            return Array.isArray(imported) ? imported : [];
                        }}
                    />
                </div>
            </div>

        </aside>
    );
};

export default ReasoningPanel;
