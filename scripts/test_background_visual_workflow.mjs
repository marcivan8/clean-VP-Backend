import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { backgroundVisualRequest } from '../client/src/agent/backgroundVisualIntent.js';
import { designPlanBlocked, designTrialNotice, designUpgradePrompt, inspectBackgroundVisual, renderBackgroundVisualSvg } from '../client/src/agent/backgroundVisualDesign.js';
import { DESIGN_QUALITY_TARGET, DESIGN_REPAIR_PASSES, buildDesignRepairPrompt, getDesignQualityStatus, passesDesignReview, shouldKeepDesignCandidate, shouldRepairDesign } from '../client/src/agent/designQualityPolicy.js';

const require = createRequire(import.meta.url);
const { buildDesignCraftSkill, buildDesignCriticSkill } = require('../server/knowledge/engineCraftSkills.js');

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');

const thumbnail = backgroundVisualRequest('Create a thumbnail for this video in 1920x1080 with the title "Interview"');
assert.equal(thumbnail.visualKind, 'thumbnail');
assert.equal(thumbnail.useVideo, true);
assert.equal(thumbnail.w, 1920);
assert.equal(thumbnail.h, 1080);
assert.equal(thumbnail.customFormat.aspect, '1920/1080');

assert.equal(backgroundVisualRequest('Crée une illustration vectorielle d’une voiture').visualKind, 'illustration');
assert.equal(backgroundVisualRequest('Make a podcast cover').visualKind, 'cover');
assert.equal(backgroundVisualRequest('Design a logo for a coffee shop').visualKind, 'logo');
assert.equal(backgroundVisualRequest('Create an infographic from this video').visualKind, 'infographic');
assert.equal(backgroundVisualRequest('Create an Instagram story').visualKind, 'social');
assert.equal(backgroundVisualRequest('Create animated motion graphics for this edit'), null, 'motion requests stay on the motion path');
assert.equal(backgroundVisualRequest('Clean up this video and add captions'), null, 'video editing requests do not become static designs');

for (const edit of [
    'I want the logo blurred', 'make the logo smaller', 'make a 30 second short and a thumbnail',
    'make sure the banner does not cover my face', 'create a blur to hide the logo',
    'I need you to remove the sticker', 'make this graphic bigger', 'create chapters and a thumbnail',
]) assert.equal(backgroundVisualRequest(edit), null, `edit request is not a new design: ${edit}`);
for (const [ask, kind] of [
    ['give me a thumbnail', 'thumbnail'], ['make me a logo for my brand', 'logo'], ['I need a new channel banner', 'banner'],
    ['Fais-moi une miniature', 'thumbnail'], ['create a 1920x1080 thumbnail', 'thumbnail'], ['I want a chart of these numbers', 'infographic'],
]) assert.equal(backgroundVisualRequest(ask)?.visualKind, kind, ask);

const good = [
    { type: 'bg', fill: 'linear-gradient(135deg, #102030 0%, #456789 100%)' },
    { type: 'text', name: 'Title', x: 80, y: 120, w: 600, h: 140, text: 'INTERVIEW', fontSize: 96, fill: '#ffffff', textAlign: 'center', opacity: 90 },
    { type: 'vector', name: 'Accent', x: 80, y: 300, w: 300, h: 80, pathD: 'M 0 40 Q 150 0 300 40', fill: 'transparent', stroke: '#00e5ff', strokeWidth: 8 },
];
assert.deepEqual(inspectBackgroundVisual(good, { w: 1280, h: 720 }).valid, true);
assert.equal(inspectBackgroundVisual([{ type: 'bg', fill: '#000000' }], { w: 1280, h: 720 }).valid, false, 'a background alone is not a finished design');
assert.equal(inspectBackgroundVisual([{ type: 'text', x: 1400, y: 0, w: 300, h: 100, text: 'Off canvas' }], { w: 1280, h: 720 }).valid, false);
assert.equal(inspectBackgroundVisual([{ type: 'image', x: 0, y: 0, w: 300, h: 300 }], { w: 1280, h: 720 }).valid, false);

const svg = renderBackgroundVisualSvg(good, null, { w: 1280, h: 720 });
assert.match(svg, /<linearGradient/);
assert.match(svg, /INTERVIEW/);
assert.match(svg, /rotate\(0/);
assert.match(svg, /<path d="M 0 40 Q 150 0 300 40"/);

const workflow = source('../client/src/agent/WorkflowController.js');
assert.match(workflow, /backgroundVisualRequest\(request\)/);
assert.match(workflow, /void createBackgroundVisual\(visualRequest\)/);
const builder = source('../client/src/agent/backgroundThumbnail.js');
assert.match(builder, /\/api\/ai\/design-copilot/);
assert.match(builder, /\/api\/ai\/design-review/);
assert.match(builder, /inspectBackgroundVisual/);
assert.match(builder, /createDesignProject\(/);
assert.match(builder, /type: 'design_result'/);
const card = source('../client/src/components/Assistant/ReasoningPanel.jsx');
assert.match(card, /Keep/);
assert.match(card, /Edit/);
assert.match(card, /Add to timeline/);
const prompt = source('../controllers/aiAgentController.js');
assert.match(prompt, /Design category:/);
assert.match(prompt, /infographics and diagrams must be easy to scan/);
const routes = source('../routes/aiRoutes.js');
assert.match(routes, /router\.post\('\/design-copilot',\s*authenticateUser,\s*designStudioGate,\s*aiGate,/);
assert.match(routes, /router\.post\('\/design-review',\s*authenticateUser,\s*designStudioGate,\s*aiGate,/);

const thumbnailCraft = buildDesignCraftSkill({ format: { id: 'thumbnail', w: 1280, h: 720 }, brief: 'Show both speakers and title INTERVIEW', brandKit: { name: 'Test', accent: '#00E5FF' } });
assert.match(thumbnailCraft, /320x180 browse preview/);
assert.match(thumbnailCraft, /faces and hands/);
assert.match(thumbnailCraft, /exact title, subject count, or layout/);
assert.match(buildDesignCriticSkill({ brief: 'Interview thumbnail', format: { w: 1280, h: 720 }, designType: 'thumbnail' }), /Thumbnail-specific review/);

assert.equal(DESIGN_QUALITY_TARGET, 82);
assert.equal(DESIGN_REPAIR_PASSES, 2);
assert.equal(passesDesignReview({ score: 82, findings: [] }), true);
assert.equal(passesDesignReview({ score: 81, findings: [] }), false);
assert.equal(passesDesignReview({ score: 94, findings: [{ severity: 'high' }] }), false, 'high-severity defects fail even when the numeric score is high');
assert.equal(shouldRepairDesign({ score: 42, findings: [{ severity: 'high' }] }), true);
assert.equal(getDesignQualityStatus({ score: 42, findings: [] }), 'needs-review');
assert.equal(getDesignQualityStatus({ score: 90, findings: [] }), 'reviewed');
assert.equal(getDesignQualityStatus(null, true), 'unreviewed');
assert.equal(shouldKeepDesignCandidate({ score: 42, findings: [{ severity: 'high' }] }, { score: 61, findings: [] }), true);
assert.equal(shouldKeepDesignCandidate({ score: 82, findings: [] }, { score: 76, findings: [] }), false);
const repairPrompt = buildDesignRepairPrompt({ visualKind: 'thumbnail', review: { score: 42, summary: 'Title is tiny', findings: [{ severity: 'high', area: 'type', issue: 'Title is unreadable', fix: 'Increase title size' }] }, previousScore: 42, brandKit: { name: 'Test', accent: '#00E5FF' } });
assert.match(repairPrompt, /320x180/);
assert.match(repairPrompt, /Increase title size/);
assert.match(repairPrompt, /#00E5FF/);
assert.match(builder, /brandKit: timeline\.brandKit \|\| null/);
assert.match(builder, /for \(let pass = 1; pass <= DESIGN_REPAIR_PASSES/);
assert.match(builder, /did not pass the quality check/);
assert.match(builder, /still a draft and needs review/);
assert.match(builder, /createDesignProject\(projectName, \{[^}]*brandKit: timeline\.brandKit/s);
assert.match(builder, /designType, layers, brandKit/);
assert.match(prompt, /brandKit = null/);
assert.match(prompt, /Do not score 82 or above if a headline is hard to read/);

assert.equal(designPlanBlocked({ plan: 'free', trialActive: false }), true);
assert.equal(designPlanBlocked({ plan: 'creator', trialActive: false }), true);
assert.equal(designPlanBlocked({ plan: 'pro', trialActive: false }), false);
assert.equal(designPlanBlocked({ plan: 'free', trialActive: true }), false, 'the free trial opens Design Studio');
assert.equal(designPlanBlocked(null), false, 'a failed plan lookup never locks a Pro user out');
assert.equal(designUpgradePrompt(false).feature, 'designStudio');
assert.equal(designUpgradePrompt(true).upgradeRequired, 'pro');
assert.ok(builder.indexOf('designPlanBlocked(access)') < builder.indexOf('await captureSourceFrameCandidates('), 'the plan is checked before any capture or upload');

assert.match(designTrialNotice({ french: false, useVideo: true, limit: 100 }), /up to 6 of your trial’s 100 AI operations/);
assert.match(designTrialNotice({ french: true, useVideo: false, limit: 100 }), /jusqu’à 5 des 100/);
assert.match(builder, /access\?\.plan === 'free' && access\.trialActive[\s\S]*?designTrialNotice/, 'only trial accounts get the usage note');
for (const lang of ['en', 'fr']) {
    const pricing = JSON.parse(source(`../client/src/locales/${lang}/landing.json`)).pricing;
    assert.match(pricing.plans.free.features.join(' '), /Design Studio/, `${lang}: the trial line includes Design Studio`);
}

console.log('✓ background visual intent, safety, rendering, QA and chat handoff are wired');
