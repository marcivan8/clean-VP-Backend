import { authFetch } from '../utils/authFetch.js';
import useTimelineStore from '../store/useTimelineStore.js';
import useAIStore from '../store/useAIStore.js';
import { STARTER_COMPONENTS } from '../design-studio/designSystem.js';
import { applyDesignOperations, buildComponentCatalog } from '../design-studio/designOperations.js';
import { captureSourceFrameCandidates } from '../design-studio/sourceFrameCapture.js';
import { buildOriginalVideoUrl, buildVideoUrls } from '../utils/captureProjectThumbnail.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { createDesignProject } from '../lib/designProjects.js';
import { designPlanBlocked, designTrialNotice, designUpgradePrompt, inspectBackgroundVisual, renderBackgroundVisualSvg } from './backgroundVisualDesign.js';
import { EventBus, EVENT_TYPES } from './EventBus.js';
import { getPlanAccessOrNull } from '../hooks/useUserPlan.js';
import { isFrenchUi } from '../utils/uiLanguage.js';
import { AI_OPS_LIMITS } from '../lib/planLimits.js';
import { DESIGN_REPAIR_PASSES, buildDesignRepairPrompt, getDesignQualityStatus, shouldKeepDesignCandidate, shouldRepairDesign } from './designQualityPolicy.js';

async function requestWithDeadline(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Design request timed out.')), timeoutMs);
    try { return await authFetch(url, { ...options, signal: controller.signal }); }
    finally { clearTimeout(timer); }
}

async function uploadImage(blob, filename) {
    const body = new FormData();
    body.append('image', blob, filename);
    const response = await authFetch('/api/assets/image', { method: 'POST', body });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.mediaUrl) throw new Error(data?.error || 'The design image could not be saved.');
    return data.mediaUrl;
}

function dataUrlToBlob(dataUrl) {
    const match = String(dataUrl || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) throw new Error('The selected video frame could not be prepared as an image.');
    const bytes = atob(match[2]);
    const buffer = new Uint8Array(bytes.length);
    for (let index = 0; index < bytes.length; index++) buffer[index] = bytes.charCodeAt(index);
    return new Blob([buffer], { type: match[1] });
}

async function makePreview(svg, format, layers = []) {
    if (typeof document !== 'undefined' && document.fonts) {
        const fontLoads = layers.filter(layer => layer?.type === 'text').map(layer => {
            const family = String(layer.fontFamily || 'Plus Jakarta Sans').split(',')[0].trim().replace(/^['"]|['"]$/g, '');
            return document.fonts.load(`${Number(layer.fontWeight) || 400} ${Number(layer.fontSize) || 48}px "${family}"`);
        });
        await Promise.allSettled(fontLoads);
        await document.fonts.ready;
    }
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('Could not render the design preview.')); });
    const canvas = document.createElement('canvas');
    canvas.width = format.w; canvas.height = format.h;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not render the design preview.');
    context.drawImage(image, 0, 0, format.w, format.h);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new Error('Could not export the design preview.');
    return blob;
}

async function makeReviewImageDataUrl(blob) {
    const image = new Image();
    image.src = URL.createObjectURL(blob);
    try {
        await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('Could not prepare the design for visual review.')); });
        const scale = Math.min(1, 1280 / image.width, 1280 / image.height);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Could not prepare the design for visual review.');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.78);
    } finally {
        URL.revokeObjectURL(image.src);
    }
}

async function reviewVisual(preview, brief, narrativeContext, format, designType, layers, brandKit) {
    const response = await requestWithDeadline('/api/ai/design-review', { method: 'POST', body: JSON.stringify({ preview, brief, narrativeContext, format, designType, layers, brandKit }) }, 8_000);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) throw new Error(data?.error || 'Visual review is unavailable.');
    return { ...data, score: Number(data.score) || 0, findings: Array.isArray(data.findings) ? data.findings : [] };
}

/** Say why nothing was made, and open the upgrade prompt. */
function refuseForPlan() {
    const prompt = designUpgradePrompt(isFrenchUi());
    useAIStore.getState().addLog({ id: `design-error-${Date.now()}`, type: 'assistant', message: prompt.message, timestamp: new Date().toLocaleTimeString() });
    EventBus.emit(EVENT_TYPES.QUOTA_EXCEEDED, prompt);
    return { success: false, upgradeRequired: 'pro' };
}

export async function createBackgroundVisual(request) {
    const ai = useAIStore.getState();
    ai.setIsAnalyzing(true);
    const timeline = useTimelineStore.getState();
    const { prompt, ...format } = request;
    try {
        // Before any frame capture, upload or AI call.
        const access = await getPlanAccessOrNull();
        if (designPlanBlocked(access)) return refuseForPlan();
        // The trial runs on Creator's operations cap (R188), so say what this costs.
        if (access?.plan === 'free' && access.trialActive) {
            ai.addLog({ id: `design-usage-${Date.now()}`, type: 'info', message: designTrialNotice({ french: isFrenchUi(), useVideo: request.useVideo, limit: AI_OPS_LIMITS.creator }), timestamp: new Date().toLocaleTimeString() });
        }

        let selected = null;
        let media = [];
        let sourceFrameContext = '';
        if (request.useVideo) {
            const clips = (timeline.tracks || []).filter(track => track?.type === 'video').flatMap(track => track.clips || []).filter(clip => clip?.assetId);
            const playhead = Number(timeline.currentTime) || 0;
            const clip = clips.find(item => playhead >= Number(item.start || 0) && playhead < Number(item.start || 0) + Number(item.duration || item.sourceDuration || 0)) || clips[0];
            const asset = (timeline.assets || []).find(item => item?.id === clip?.assetId && String(item?.type || '').toLowerCase() === 'video' && !isReferenceAsset(item));
            let candidates = [];
            const frameUrls = [...new Set([buildOriginalVideoUrl(asset), ...buildVideoUrls(asset)].filter(Boolean))];
            for (const url of frameUrls) {
                candidates = await captureSourceFrameCandidates(url, { start: Number(clip?.sourceStart ?? clip?.offset ?? clip?.trimStart ?? 0), duration: Number(clip?.sourceDuration ?? clip?.duration ?? 0) });
                if (candidates.length) break;
            }
            if (!candidates.length) throw new Error(`I could not read a frame from the current edit for this ${format.label}. Make sure a video clip is on the timeline and try again.`);
            selected = [...candidates].sort((a, b) => b.clarity - a.clarity)[0];
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    const response = await requestWithDeadline('/api/ai/design-source-frame', { method: 'POST', body: JSON.stringify({ prompt, frames: candidates.map(({ time, image, clarity }) => ({ time, image, clarity })) }) }, 10_000);
                    const choice = await response.json().catch(() => null);
                    if (response.ok && choice?.success && Number.isInteger(choice.bestIndex) && candidates[choice.bestIndex]) {
                        selected = candidates[choice.bestIndex];
                        break;
                    }
                } catch (error) {
                    if (attempt === 1) console.warn('[BackgroundVisual] using sharpest frame after two selection attempts:', error.message);
                }
            }
            const frameUrl = await uploadImage(dataUrlToBlob(selected.image), `design-source-${Date.now()}.jpg`);
            const frameAsset = { id: `source-frame-${Date.now()}`, name: 'Selected frame from current video', url: frameUrl, type: 'image', origin: 'design-studio-source-frame' };
            media = [...media.filter(item => item.id !== frameAsset.id).slice(-19), frameAsset];
            sourceFrameContext = `Use the image asset ${frameAsset.id} as a relevant focal image in a ${format.w}x${format.h} ${format.label}. Do not add the reference video itself as a timeline clip.`;
        }
        const designFormat = { w: format.w, h: format.h, id: format.id, designType: request.visualKind || request.id };
        const response = await requestWithDeadline('/api/ai/design-copilot', { method: 'POST', body: JSON.stringify({
            prompt, mode: 'build', layers: [], format: designFormat, designType: request.visualKind || request.id,
            brandKit: timeline.brandKit || null,
            catalog: buildComponentCatalog(STARTER_COMPONENTS), media: media.map(({ id, name }) => ({ id, name })),
            sourceFrameContext,
            // The design model needs the pixels to honor requests about which
            // person is prominent and where text can sit. The media id alone
            // is not visual context.
            sourceFrameImage: selected?.image || null,
            sourceNarrativeContext: (timeline.captions || []).map(word => word?.word || word?.text || '').join(' ').slice(0, 1800),
        }) }, 24_000);
        const data = await response.json().catch(() => null);
        if (response.status === 402 && data?.error === 'DESIGN_STUDIO_PRO') return refuseForPlan();
        if (!response.ok || !data?.success) throw new Error(data?.message || data?.error || `ROKA could not create the ${format.label}. Try again.`);
        let result = applyDesignOperations([], data.operations, { components: STARTER_COMPONENTS, media, format: designFormat, mode: 'build' });
        let check = inspectBackgroundVisual(result.layers, format);
        if (!result.applied || !check.valid) {
            const reason = [...check.issues, ...result.skipped].slice(0, 6).join('; ');
            throw new Error(`ROKA could not build a complete ${format.label}${reason ? `: ${reason}` : ''}. Please add more detail and try again.`);
        }
        const selectedFrameAsset = media.find(item => item.origin === 'design-studio-source-frame');
        let layers = selectedFrameAsset
            ? result.layers.map(layer => layer.type === 'image' ? { ...layer, src: selectedFrameAsset.url } : layer)
            : result.layers;
        if (selectedFrameAsset && !layers.some(layer => layer.type === 'image')) layers.unshift({ id: `source-frame-${Date.now()}`, name: 'Video frame', type: 'image', origin: 'design-studio-source-frame', src: selectedFrameAsset.url, x: 0, y: 0, w: format.w, h: format.h, opacity: 100 });
        const frameImage = selected?.image || null;
        const getPreviewBlob = candidateLayers => makePreview(renderBackgroundVisualSvg(candidateLayers, frameImage, format), format, candidateLayers);
        let previewBlob = await getPreviewBlob(layers);
        let visualReview = null;
        let reviewFailed = false;
        try {
            const narrativeContext = (timeline.captions || []).map(word => word?.word || word?.text || '').join(' ').slice(0, 1800);
            const designType = request.visualKind || request.id;
            const brandKit = timeline.brandKit || null;
            visualReview = await reviewVisual(await makeReviewImageDataUrl(previewBlob), prompt, narrativeContext, designFormat, designType, layers, brandKit);
            for (let pass = 1; pass <= DESIGN_REPAIR_PASSES && shouldRepairDesign(visualReview); pass++) {
                try {
                    const repairPrompt = buildDesignRepairPrompt({ visualKind: designType, review: visualReview, previousScore: visualReview.score, brandKit });
                    const repairResponse = await requestWithDeadline('/api/ai/design-copilot', { method: 'POST', body: JSON.stringify({
                        prompt: repairPrompt, mode: 'edit', layers, format: designFormat, designType,
                        brandKit,
                        catalog: buildComponentCatalog(STARTER_COMPONENTS), media: media.map(({ id, name }) => ({ id, name })),
                        sourceFrameContext, sourceNarrativeContext: narrativeContext,
                    }) }, 18_000);
                    const repairData = await repairResponse.json().catch(() => null);
                    if (repairResponse.ok && repairData?.success) {
                        const refined = applyDesignOperations(layers, repairData.operations, { components: STARTER_COMPONENTS, media, format: designFormat, mode: 'edit' });
                        const refinedCheck = inspectBackgroundVisual(refined.layers, format);
                        if (refined.applied && refinedCheck.valid) {
                            const refinedBlob = await getPreviewBlob(refined.layers);
                            const refinedReview = await reviewVisual(await makeReviewImageDataUrl(refinedBlob), prompt, narrativeContext, designFormat, designType, refined.layers, brandKit);
                            if (shouldKeepDesignCandidate(visualReview, refinedReview)) {
                                result = refined;
                                layers = refined.layers;
                                previewBlob = refinedBlob;
                                visualReview = refinedReview;
                                check = refinedCheck;
                            }
                        }
                    }
                } catch (repairError) {
                    console.warn('[BackgroundVisual] design refinement unavailable:', repairError.message);
                }
            }
        } catch (reviewError) {
            reviewFailed = true;
            console.warn('[BackgroundVisual] visual review unavailable:', reviewError.message);
        }
        const projectName = `${format.title} · ${prompt.slice(0, 72)}`.slice(0, 120);
        const previewUrl = await uploadImage(previewBlob, `design-preview-${Date.now()}.jpg`);
        const project = await createDesignProject(projectName, { selectedFormat: format.id, customFormat: format.customFormat, layers, mediaAssets: media, brandKit: timeline.brandKit || null, briefText: prompt });
        if (!project?.id) throw new Error(project?.error || `The editable ${format.label} could not be saved.`);
        const qualityStatus = getDesignQualityStatus(visualReview, reviewFailed);
        const qualityNote = qualityStatus === 'unreviewed' ? ' Visual review was unavailable; this is an unchecked draft.'
            : qualityStatus === 'needs-review' ? ` Visual check: ${visualReview.score}/100 after up to ${DESIGN_REPAIR_PASSES} repair passes. This is still a draft and needs review${visualReview.findings[0]?.fix ? `: ${visualReview.findings[0].fix}` : '.'}`
                : ` Visual check: ${visualReview.score}/100; it passed review.`;
        const skippedNote = result.skipped.length ? ` Some requested design details could not be applied: ${result.skipped.slice(0, 2).join(', ')}.` : '';
        const resultMessage = qualityStatus === 'needs-review'
            ? `Saved an editable ${format.title.toLowerCase()} draft, but it did not pass the quality check.`
            : qualityStatus === 'unreviewed'
                ? `Saved an editable ${format.title.toLowerCase()} draft, but the quality check could not run.`
                : `${data.message || `${format.title} created.`} It is saved as an editable Design Studio project.`;
        ai.addLog({ id: `design-result-${Date.now()}`, type: 'design_result', message: `${resultMessage}${qualityNote}${skippedNote}`, timestamp: new Date().toLocaleTimeString(), data: { designPreviewUrl: previewUrl, designProjectId: project.id, backgroundDesign: true, qualityScore: visualReview?.score ?? null, qualityStatus, qualitySummary: visualReview?.summary || '', placementRequested: Boolean(request.placementRequested), placementStartSeconds: request.placementStartSeconds, position: request.position, assetClipKind: request.assetClipKind, assetLabel: format.title } });
        return { success: true };
    } catch (error) {
        ai.addLog({ id: `design-error-${Date.now()}`, type: 'assistant', message: error?.message || 'I could not create that design. Please try again.', timestamp: new Date().toLocaleTimeString() });
        return { success: false };
    } finally {
        useAIStore.getState().setIsAnalyzing(false);
    }
}
