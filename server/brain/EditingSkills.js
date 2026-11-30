'use strict';

const EDITING_SKILLS = Object.freeze([
    {
        skillKey: 'story-first-edit',
        name: 'Story-first edit',
        summary: 'Shape the cut around the clearest idea and strongest spoken moment.',
        instructions: 'Read the transcript before choosing a hook or removing material. Preserve the speaker’s intended meaning and the recorded order unless the user asks for a restructure. Prefer cuts that strengthen clarity and momentum; do not shorten the whole video to a generic social length unless requested.',
    },
    {
        skillKey: 'clean-interview',
        name: 'Clean interview',
        summary: 'Make conversations clear and paced while preserving each speaker’s voice.',
        instructions: 'Keep speaker turns and reactions understandable. Remove only verified dead air, filler, and repeated takes; preserve meaningful pauses and complete words. Use restrained reframing and motion. Never invent a second camera angle or reaction shot when the source does not contain it.',
    },
    {
        skillKey: 'readable-captions',
        name: 'Readable captions',
        summary: 'Keep captions accurate, legible, well timed, and inside platform safe areas.',
        instructions: 'Use the verified transcript and timestamps. Keep each caption concise without changing what was said. Maintain strong contrast, safe margins, readable line lengths, and sensible line breaks. Emphasize only contextually important words; do not turn every caption into a headline.',
    },
    {
        skillKey: 'premium-motion-finish',
        name: 'Premium motion finish',
        summary: 'Add purposeful motion graphics that support the story and feel designed.',
        instructions: 'Use the motion graphics engine for a small, coherent visual system: establish hierarchy, align elements to a grid, stagger related entrances, use eased motion, and keep text readable for its full duration. Add labels or supporting graphics only when grounded in the transcript or footage. Avoid oversized generic titles, decoration without meaning, and motion that competes with the speaker.',
    },
]);

const MAX_SKILL_INSTRUCTIONS = 1600;

function normalizeSkill(row) {
    if (!row || typeof row !== 'object') return null;
    const name = String(row.name || '').trim().slice(0, 60);
    const summary = String(row.summary || '').trim().slice(0, 180);
    const instructions = String(row.instructions || '').trim().slice(0, MAX_SKILL_INSTRUCTIONS);
    if (!name || !instructions) return null;
    return {
        skillKey: String(row.skill_key || row.skillKey || '').slice(0, 80),
        name,
        summary,
        instructions,
        source: row.source === 'custom' ? 'custom' : 'built_in',
        active: row.is_active === true || row.active === true,
    };
}

function activeSkillPrompt(skills) {
    const normalized = (Array.isArray(skills) ? skills : []).map(normalizeSkill).filter(skill => skill?.active);
    if (!normalized.length) return '';
    return [
        'ACTIVE EDITING SKILLS — reusable user preferences for this project.',
        'Use these as guidance only where the user has not specified otherwise. User instructions, platform constraints, available tools, and factual evidence take priority. Do not claim a skill action succeeded unless the corresponding edit was actually executed.',
        ...normalized.map(skill => `\n${skill.name}${skill.summary ? ` — ${skill.summary}` : ''}\n${skill.instructions}`),
    ].join('\n');
}

module.exports = { EDITING_SKILLS, MAX_SKILL_INSTRUCTIONS, normalizeSkill, activeSkillPrompt };
