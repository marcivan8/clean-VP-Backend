/**
 * ABTestPanel — generate, load, compare, and restore up to three variations.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Clapperboard, GitCompareArrows, Loader2, RotateCcw, Sparkles, Trash2, TrendingUp } from 'lucide-react';
import useTimelineStore from '../store/useTimelineStore.js';
import { getIterationModeForStyle, IterationEngine } from '../agent/IterationEngine.js';

export function ABTestPanel({ currentPrompt = '' }) {
    const { t } = useTranslation('editor');
    const variations = useTimelineStore(s => s.variations) || [];
    const activeVariationId = useTimelineStore(s => s.activeVariationId);
    const editingStyle = useTimelineStore(s => s.editingStyle);
    const captions = useTimelineStore(s => s.captions) || [];
    const mode = getIterationModeForStyle(editingStyle);
    const visibleVariations = variations.filter(v => !v.mode || v.mode === mode);
    const [isGenerating, setIsGenerating] = useState(false);
    const [prompt, setPrompt] = useState(currentPrompt);
    const [count, setCount] = useState(3);
    const [compareMode, setCompareMode] = useState(false);
    const [compareIds, setCompareIds] = useState([]);

    const handleGenerate = async () => {
        if (!mode || (mode === 'hooks' && captions.length === 0) || isGenerating) return;
        setIsGenerating(true);
        try {
            await IterationEngine.generateVariations(prompt.trim(), count);
        } catch (error) {
            console.error('[ABTestPanel] variation generation failed:', error.message);
        } finally {
            setIsGenerating(false);
        }
    };

    const handleLoad = (id) => {
        IterationEngine.loadVariation(id);
        useTimelineStore.getState().setActiveVariation(id);
    };

    const handleRestore = () => {
        IterationEngine.restoreOriginal();
        useTimelineStore.getState().setActiveVariation(null);
    };

    const handleClear = () => IterationEngine.clear();
    const toggleCompare = (id) => {
        setCompareIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : prev.length < 2 ? [...prev, id] : [prev[1], id]);
    };
    const comparison = compareMode && compareIds.length === 2
        ? IterationEngine.compareVariations(compareIds[0], compareIds[1])
        : null;
    const modeTitle = mode === 'hooks' ? t('iterationPanel.hookTitle') : mode === 'video' ? t('iterationPanel.videoTitle') : t('iterationPanel.title');
    const modeDescription = mode === 'hooks'
        ? captions.length ? t('iterationPanel.hookDescription') : t('iterationPanel.hookNeedsCaptions')
        : mode === 'video' ? t('iterationPanel.videoDescription') : t('iterationPanel.chooseStyle');

    return (
        <section id="ab-test-panel" className="variation-panel-shell">
            <header className="variation-panel-header">
                <div className="variation-panel-heading">
                    <span className="variation-panel-icon"><GitCompareArrows aria-hidden="true" /></span>
                    <div>
                        <span className="variation-panel-eyebrow">{t('iterationPanel.eyebrow')}</span>
                        <h3>{modeTitle}</h3>
                    </div>
                </div>
                {visibleVariations.length > 0 && (
                    <div className="variation-panel-header-actions">
                        <button type="button" onClick={() => setCompareMode(value => !value)} aria-pressed={compareMode} className={`vl-action-secondary variation-panel-compact ${compareMode ? 'is-active' : ''}`}>
                            <GitCompareArrows aria-hidden="true" /> {t('iterationPanel.compare')}
                        </button>
                        <button type="button" onClick={handleClear} className="vl-action-secondary variation-panel-compact" aria-label={t('iterationPanel.clear')}>
                            <Trash2 aria-hidden="true" /> {t('iterationPanel.clear')}
                        </button>
                    </div>
                )}
            </header>

            <p className="variation-panel-description">{modeDescription}</p>

            {mode === 'hooks' && (
                <label className="variation-panel-prompt-label">
                    <span className="studio-mono-label">{t('iterationPanel.direction')} <span>({t('iterationPanel.optional')})</span></span>
                    <textarea value={prompt} onChange={e => setPrompt(e.target.value)} placeholder={t('iterationPanel.directionPlaceholder')} className="variation-panel-prompt" />
                </label>
            )}

            <div className="variation-panel-generate-row">
                <span className="studio-mono-label">{t('iterationPanel.variations')}</span>
                <div className="variation-panel-count" role="group" aria-label={t('iterationPanel.numberOfVariations')}>
                    {[1, 2, 3].map(n => (
                        <button key={n} type="button" onClick={() => setCount(n)} aria-pressed={count === n} className={count === n ? 'is-active' : ''}>{n}</button>
                    ))}
                </div>
                <button id="ab-generate-btn" type="button" onClick={handleGenerate} disabled={isGenerating || !mode || (mode === 'hooks' && captions.length === 0)} className="vl-action-primary variation-panel-generate">
                    {isGenerating ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
                    {isGenerating ? t('iterationPanel.generating') : mode === 'hooks' ? t('iterationPanel.generateHooks') : mode === 'video' ? t('iterationPanel.generateVariations') : t('iterationPanel.chooseStyleShort')}
                </button>
            </div>

            <div className="variation-panel-list">
                {visibleVariations.length === 0 && !isGenerating && (
                    <div className="variation-panel-empty">
                        <Clapperboard aria-hidden="true" />
                        <strong>{t('iterationPanel.emptyTitle')}</strong>
                        <p>{mode === 'hooks' ? t('iterationPanel.emptyHooks') : mode === 'video' ? t('iterationPanel.emptyVideos') : t('iterationPanel.emptyChooseStyle')}</p>
                    </div>
                )}

                {isGenerating && <div className="variation-panel-loading"><Loader2 className="animate-spin" aria-hidden="true" /> {t('iterationPanel.building', { count })}</div>}

                {visibleVariations.length > 0 && activeVariationId && (
                    <button type="button" onClick={handleRestore} className="vl-action-secondary variation-panel-restore"><RotateCcw aria-hidden="true" /> {t('iterationPanel.restore')}</button>
                )}

                {visibleVariations.map((variation, index) => {
                    const isActive = activeVariationId === variation.id;
                    const isInCompare = compareIds.includes(variation.id);
                    return (
                        <article key={variation.id} className={`variation-card ${isActive ? 'is-active' : ''} ${isInCompare ? 'is-comparing' : ''}`}>
                            <div className="variation-card-topline">
                                <div className="variation-card-title-wrap">
                                    <span className="variation-card-index">{String(index + 1).padStart(2, '0')}</span>
                                    <div className="variation-card-title">
                                        <strong>{variation.name}</strong>
                                        {isActive && <span className="variation-card-status"><Check aria-hidden="true" /> {t('iterationPanel.active')}</span>}
                                    </div>
                                </div>
                                <div className="variation-card-score"><TrendingUp aria-hidden="true" /><strong>{variation.engagementScore ?? '—'}</strong><span>score</span></div>
                            </div>
                            {variation.description && <p className="variation-card-description">{variation.description}</p>}
                            <div className="variation-card-actions">
                                {!isActive
                                    ? <button type="button" onClick={() => handleLoad(variation.id)} className="vl-action-primary variation-card-load">{t('iterationPanel.useVersion')}</button>
                                    : <button type="button" onClick={handleRestore} className="vl-action-secondary variation-card-load">{t('iterationPanel.unloadVersion')}</button>}
                                {compareMode && (
                                    <button type="button" onClick={() => toggleCompare(variation.id)} aria-pressed={isInCompare} className={`vl-action-secondary variation-card-compare ${isInCompare ? 'is-active' : ''}`}>
                                        <GitCompareArrows aria-hidden="true" /> {isInCompare ? t('iterationPanel.selected') : t('iterationPanel.compare')}
                                    </button>
                                )}
                            </div>
                        </article>
                    );
                })}

                {comparison && (
                    <section className="variation-comparison" aria-label="Variation comparison">
                        <div className="variation-comparison-heading"><GitCompareArrows aria-hidden="true" /><strong>{t('iterationPanel.comparison')}</strong></div>
                        <div className="variation-comparison-grid">
                            {[
                                [t('iterationPanel.engagementChange'), `${comparison.engagementDelta > 0 ? '+' : ''}${comparison.engagementDelta}`],
                                [t('iterationPanel.leadingVersion'), comparison.winner],
                                [t('iterationPanel.clipsA'), comparison.clipCountA],
                                [t('iterationPanel.clipsB'), comparison.clipCountB],
                            ].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
                        </div>
                    </section>
                )}
            </div>
        </section>
    );
}

export default ABTestPanel;
