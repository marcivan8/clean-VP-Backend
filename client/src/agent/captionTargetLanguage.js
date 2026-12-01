const LANGUAGE_ALIASES = Object.freeze({
    english: 'en', anglais: 'en', ang: 'en',
    french: 'fr', français: 'fr', francaise: 'fr', francais: 'fr',
    spanish: 'es', español: 'es', espanol: 'es',
    german: 'de', deutsch: 'de', allemand: 'de',
    italian: 'it', italiano: 'it', italien: 'it',
    portuguese: 'pt', português: 'pt', portugues: 'pt',
    dutch: 'nl', nederlands: 'nl', néerlandais: 'nl',
    arabic: 'ar', العربية: 'ar',
    hindi: 'hi', हिन्दी: 'hi',
    japanese: 'ja', 日本語: 'ja',
    korean: 'ko', 한국어: 'ko',
    chinese: 'zh', 中文: 'zh', ukrainian: 'uk', українська: 'uk',
    // French names, for requests typed in French.
    espagnol: 'es', portugais: 'pt', neerlandais: 'nl', arabe: 'ar',
    japonais: 'ja', 'coréen': 'ko', coreen: 'ko', chinois: 'zh', ukrainien: 'uk',
});

/** Return a supported translation target only when the prompt clearly names one. */
export function extractCaptionTargetLanguage(prompt) {
    const text = String(prompt || '').normalize('NFC').trim();
    if (!text) return null;
    const names = Object.keys(LANGUAGE_ALIASES).sort((a, b) => b.length - a.length)
        .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const match = text.match(new RegExp(
        `\\b(?:in|into|to|en|translated\\s+(?:in|into|to|en)|translate(?:d)?\\s+(?:the\\s+)?(?:captions?|subtitles?)\\s+(?:in|into|to|en))\\s+(${names.join('|')})(?=$|[\\s.,!?;:])`,
        'iu',
    ));
    if (!match) return null;
    return LANGUAGE_ALIASES[match[1].toLocaleLowerCase()]
        || LANGUAGE_ALIASES[match[1]]
        || null;
}
