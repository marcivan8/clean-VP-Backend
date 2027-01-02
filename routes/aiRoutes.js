const express = require('express');
const router = express.Router();
const {
    chatAgentHandler,
    agentPlanHandler,
    parseIntentHandler,
    generatePlanHandler,
    analyzeContentHandler,
    smartCleanupHandler,
    reorderClipsHandler,
    detectRepeatedTakesHandler,
    designCopilotHandler,
    designChecklistHandler,
    designSourceFrameHandler,
    designReviewHandler,
    designVariationsHandler,
    designCarouselHandler,
} = require('../controllers/aiAgentController');
const { authenticateUser } = require('../middleware/auth');
const { aiGate, requirePlan } = require('../middleware/usageGate');

// Design Studio is a Pro feature (R104). Checked before aiGate so a refused
// request does not use up an AI operation.
const designStudioGate = requirePlan('pro', { code: 'DESIGN_STUDIO_PRO', feature: 'Design Studio', openDuringTrial: true });

router.post('/chat',               authenticateUser, aiGate, chatAgentHandler);
router.post('/agent-plan',         authenticateUser, aiGate, agentPlanHandler);
router.post('/parse-intent',       authenticateUser, aiGate, parseIntentHandler);
router.post('/generate-plan',      authenticateUser, aiGate, generatePlanHandler);
router.post('/analyze-content',    authenticateUser, aiGate, analyzeContentHandler);
router.post('/smart-cleanup',      authenticateUser, aiGate, smartCleanupHandler);
router.post('/reorder-clips',      authenticateUser, aiGate, reorderClipsHandler);
router.post('/detect-repeated-takes', authenticateUser, aiGate, detectRepeatedTakesHandler);
router.post('/design-copilot',     authenticateUser, designStudioGate, aiGate, designCopilotHandler);
router.post('/design-checklist',   authenticateUser, designStudioGate, aiGate, designChecklistHandler); // R196 step 3
router.post('/design-source-frame', authenticateUser, designStudioGate, aiGate, designSourceFrameHandler);
router.post('/design-review',        authenticateUser, designStudioGate, aiGate, designReviewHandler);
router.post('/design-variations',  authenticateUser, designStudioGate, aiGate, designVariationsHandler); // R170
router.post('/design-carousel',    authenticateUser, designStudioGate, aiGate, designCarouselHandler); // R190: one billed op for the whole set

module.exports = router;

