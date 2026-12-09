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
    const language = `(${names.join('|')})`;
    const boundary = String.raw`(?=$|[^\p{L}\p{N}])`;
    const captionTerm = String.raw`(?:closed\s+)?(?:captions?|subtitles?|sous[\s-]?titres?|légendes|legendes)`;
    // Accept both common word orders: “captions in English” and “English
    // captions”. The language still has to be explicitly tied to a caption or
    // subtitle request, so incidental phrases such as “captions for a French
    // interview” do not accidentally choose French as the output language.
    const patterns = [
        new RegExp(String.raw`\b(?:in|into|to|en|translated\s+(?:in|into|to|en)|translate(?:d)?\s+(?:the\s+)?${captionTerm}\s+(?:in|into|to|en))\s+${language}${boundary}`, 'iu'),
        new RegExp(String.raw`(?:^|[^\p{L}\p{N}])${language}\s+${captionTerm}${boundary}`, 'iu'),
        new RegExp(String.raw`${captionTerm}\s+(?:(?:in|into|to|en)\s+)?${language}${boundary}`, 'iu'),
    ];
    const match = patterns.map(pattern => text.match(pattern)).find(Boolean);
    if (!match) return null;
    // Group one is the language in all patterns (including the caption-first
    // pattern); use locale-neutral casing so aliases resolve consistently.
    return LANGUAGE_ALIASES[match[1].toLowerCase()]
        || LANGUAGE_ALIASES[match[1]]
        || null;
}
