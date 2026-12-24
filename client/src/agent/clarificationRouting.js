// A pending ROKA question accepts short answers ("yes", "both", "9:16")
// but must not capture a new imperative request sent later in the chat.
const NEW_TASK_START = /^(?:please\s+)?(?:write|draft|translate|edit|create|make|cut|trim|remove|delete|add|generate|design|clean|export|find|search|open|close|move|crop|zoom|caption|animate|build|summarize|summarise|explain|answer|schedule|publish|post|écris|ecris|rédige|redige|traduis|modifie|crée|cree|coupe|retire|supprime|ajoute|génère|genere|dessine|nettoie|exporte|trouve|cherche|ouvre|résume|resume|explique|réponds|reponds|publie|programme)\b/i;

export function isNewTaskWhileClarifying(text) {
    return NEW_TASK_START.test(String(text || '').trim().normalize('NFC'));
}
