/**
 * The language the user picked for the platform ('fr' | 'en').
 *
 * Reads the same sources i18n's detector uses (localStorage `vibed_lang`, then
 * the browser language) WITHOUT importing i18n.js: that file imports the
 * locale JSON, which plain node (the regression scripts) cannot load, and the
 * agent modules that need only this answer are run under node.
 */
export function uiLanguage() {
    let lang = '';
    try { lang = globalThis.localStorage?.getItem?.('vibed_lang') || ''; } catch (_) { lang = ''; }
    if (!lang) lang = globalThis.navigator?.language || '';
    return /^fr(?:[-_]|$)/i.test(String(lang)) ? 'fr' : 'en';
}

/** Detect the language of a short user message for ROKA replies. If the
 * message is too short or mixed to classify safely, keep the platform locale. */
export function responseLanguageForMessage(message, fallback = uiLanguage()) {
    const text = String(message || '').toLocaleLowerCase();
    const frenchWords = (text.match(/\b(?:je|j'ai|j'aimerais|tu|vous|nous|le|la|les|des|du|un|une|et|mais|pour|dans|avec|sur|ce|cette|est|sont|fais|fait|ajoute|supprime|coupe|enl[eè]ve|mets|cr[eé]e|[eé]talonne|ajuste|am[ée]liore|retire|exporte|recherche|vid[eé]o|sous-titres|couleur|musique|chapitre|montage)\b/g) || []).length;
    const englishWords = (text.match(/\b(?:i|i'm|i've|you|we|the|a|an|and|but|for|in|with|on|this|is|are|make|add|remove|cut|edit|video|caption|color|music|chapter)\b/g) || []).length;
    if (/\b(?:supprime|enl[eè]ve|coupe|ajoute|cr[eé]e|[eé]talonne|traduis|exporte|fais|mets)\b/i.test(text) && englishWords === 0) return 'fr';
    if (/\b(?:remove|delete|trim|add|create|edit|export|translate|make)\b/i.test(text) && frenchWords === 0) return 'en';
    if (frenchWords >= 2 && (frenchWords > englishWords || /[àâçéèêëîïôùûüÿœ]/i.test(text))) return 'fr';
    if (englishWords >= 2 && englishWords > frenchWords) return 'en';
    return fallback === 'fr' ? 'fr' : 'en';
}

export const isFrenchUi = () => uiLanguage() === 'fr';
