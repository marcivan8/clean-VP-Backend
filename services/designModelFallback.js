'use strict';

function statusOf(error) {
    return Number(error?.status ?? error?.statusCode ?? error?.response?.status) || 0;
}

function canRetryWithSecondProvider(error) {
    const status = statusOf(error);
    return status === 413 || status === 429 || status >= 500
        || error?.code === 'DESIGN_UNREADABLE_RESPONSE';
}

function parseProviderJSON(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { return JSON.parse(text); } catch (_) {
        const start = text.indexOf('{'), end = text.lastIndexOf('}');
        if (start < 0 || end <= start) return null;
        try { return JSON.parse(text.slice(start, end + 1)); } catch (_) { return null; }
    }
}

/** Try one configured secondary provider for payload, quota, outage, or unreadable-output failures. */
async function runDesignModelWithFallback({ providers = [], payload, maxTokens, temperature, validateData } = {}) {
    const candidates = providers.filter(item => item?.client && item?.provider && item?.model).slice(0, 2);
    if (!candidates.length) throw new Error('No configured design provider is available.');
    let lastError;
    for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        try {
            const completion = await candidate.client.chat.completions.create({
                ...payload, model: candidate.model, max_tokens: maxTokens, temperature,
            });
            const raw = completion?.choices?.[0]?.message?.content;
            const data = parseProviderJSON(raw);
            if (!data || typeof data !== 'object' || Array.isArray(data) || (validateData && !validateData(data))) {
                const error = new Error('The design provider returned an unreadable answer.');
                error.code = 'DESIGN_UNREADABLE_RESPONSE';
                throw error;
            }
            return { data, provider: candidate.provider, model: candidate.model, fallbackUsed: index > 0 };
        } catch (error) {
            lastError = error;
            if (index >= candidates.length - 1 || !canRetryWithSecondProvider(error)) throw error;
        }
    }
    throw lastError || new Error('Design generation failed.');
}

module.exports = { runDesignModelWithFallback, canRetryWithSecondProvider, parseProviderJSON };
