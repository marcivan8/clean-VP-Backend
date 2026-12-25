import { resolveCommand } from './CommandRegistry.js';

// A pending ROKA question accepts short answers ("yes", "both", "9:16")
// but must not capture a new request phrased conversationally ("I want a
// short", "Can you make captions?") instead of as an imperative.
const ACTION = '(?:write|draft|translate|edit|create|make|cut|trim|remove|delete|add|generate|design|clean|export|find|search|open|close|move|crop|zoom|caption|animate|build|summarize|summarise|explain|answer|schedule|publish|post|écris|ecris|rédige|redige|traduis|modifie|crée|créer|cree|creer|coupe|couper|retire|retirer|supprime|supprimer|ajoute|ajouter|génère|générer|genere|generer|dessine|dessiner|nettoie|nettoyer|exporte|exporter|trouve|trouver|cherche|chercher|ouvre|ouvrir|résume|résumer|resume|resumer|explique|expliquer|réponds|reponds|publie|publier|programme|fais|faire)';
const NEW_TASK_START = new RegExp(`^(?:please\\s+)?${ACTION}\\b`, 'i');
const NEW_TASK_REQUEST = new RegExp(`^(?:(?:i|we)\\s+(?:want|need|would like)\\s+to|i want|can you|could you|please can you|j['’]aimerais|je veux|je voudrais|peux[- ]tu|pourrais[- ]tu|est[- ]ce que tu peux)\\b[\\s\\S]*\\b${ACTION}\\b`, 'i');

export function isNewTaskWhileClarifying(text) {
    const request = String(text || '').trim().normalize('NFC');
    if (!request) return false;
    // Keep compact, answer-shaped replies available to the pending question
    // even when a value also resembles a command parameter or target.
    if (/^(?:yes|yeah|yep|no|nope|oui|non|les deux|both|both speakers|either|neither|9:16|16:9|1:1|4:5|4:3|\d+(?:\.\d+)?(?:s|sec|seconds?|secondes?)?|\d{1,2}:\d{2}(?::\d{2})?|(?:the |le |la |les |un |une )?(?:first|second|third|1st|2nd|3rd|premier|première|deuxième|troisième)\s+(?:clip|video|asset|fichier|plan))$/i.test(request)) return false;
    if (NEW_TASK_START.test(request) || NEW_TASK_REQUEST.test(request)) return true;
    // Try the same local registry used by the normal parser before treating a
    // non-imperative message as an answer. This catches requests like
    // “do a cleanup” that don't begin with one of the common imperative forms.
    if (resolveCommand(request).match) return true;
    // “Shorts” is a frequent terse request in this editor and should launch the
    // Shorts workflow even when the user omits an explicit verb.
    return /^(?:(?:i want|i need|j['’]aimerais|je veux|je voudrais)\s+)?(?:a |the |un |une |des |my |this )?shorts?(?:\s|$)/i.test(request)
        && !/^(?:the |le |la |les |un |une )?(?:first|second|third|1st|2nd|3rd|premier|première|deuxième|second|troisième)\s+(?:clip|video|asset|fichier|plan)\b/i.test(request);
}

export function formatClarificationForPrompt(answers) {
    if (typeof answers === 'string') return answers.trim();
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return String(answers ?? '').trim();
    return Object.entries(answers)
        .map(([key, value]) => {
            const label = key === 'answer' ? '' : `${key.replace(/[_-]+/g, ' ')}: `;
            const readableValue = value && typeof value === 'object'
                ? (value.label ?? value.value ?? value.text ?? '')
                : value;
            return `${label}${String(readableValue ?? '').trim()}`.trim();
        })
        .filter(Boolean)
        .join('; ');
}
