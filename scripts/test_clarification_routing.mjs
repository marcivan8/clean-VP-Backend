import assert from 'node:assert/strict';
import { formatClarificationForPrompt, isNewTaskWhileClarifying } from '../client/src/agent/clarificationRouting.js';

for (const request of [
    'Create a short from this video',
    'I want to make a short',
    'Can you find the best shorts?',
    'Je veux créer un short',
    'Fais-moi des shorts',
    'Find short clips from the current edit',
]) {
    assert.equal(isNewTaskWhileClarifying(request), true, `new request was captured as a clarification answer: ${request}`);
}

for (const answer of ['yes', 'oui', 'both speakers', '9:16', 'the second clip', 'le deuxième clip']) {
    assert.equal(isNewTaskWhileClarifying(answer), false, `valid clarification answer was treated as a new request: ${answer}`);
}

const readable = formatClarificationForPrompt({ source_asset: { label: 'Interview A' }, answer: 'the second clip' });
assert.equal(readable, 'source asset: Interview A; the second clip');
assert.doesNotMatch(readable, /\{|\}|"answer"|Clarification answers:/,
    'clarification replies are presented as readable prompt text, never raw JSON');

console.log('Clarification routing passed: new requests replace stale questions, answers continue, replies stay readable.');
