'use strict';

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

function isRetryableProviderError(error) {
    const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
    return RETRYABLE_STATUSES.has(status)
        || /rate.?limit|quota|resource exhausted|temporarily unavailable|high demand|overloaded/i.test(String(error?.message || ''));
}

/** Use OpenAI for a transient failure from another configured hosted provider. */
async function createWithOpenAIFallback({ primaryClient, primaryProvider, primaryModel, openAIClient, openAIModel, payload, options } = {}) {
    try {
        const completion = await primaryClient.chat.completions.create({ ...payload, model: primaryModel }, options);
        return { completion, provider: primaryProvider, model: primaryModel, fallbackUsed: false };
    } catch (primaryError) {
        if (!primaryClient || primaryProvider === 'openai' || !openAIClient || !isRetryableProviderError(primaryError)) throw primaryError;
        console.warn(`[AIProvider] ${primaryProvider} ${primaryModel} failed (${primaryError.status || primaryError.message}); retrying with OpenAI ${openAIModel}`);
        const completion = await openAIClient.chat.completions.create({ ...payload, model: openAIModel }, options);
        return { completion, provider: 'openai', model: openAIModel, fallbackUsed: true };
    }
}

module.exports = { createWithOpenAIFallback, isRetryableProviderError };
