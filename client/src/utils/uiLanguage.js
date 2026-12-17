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

export const isFrenchUi = () => uiLanguage() === 'fr';
