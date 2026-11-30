const STORAGE_KEY = 'vibed.activeEditingSkills.v1';

export function readActiveEditingSkills() {
    try {
        const skills = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]');
        return Array.isArray(skills) ? skills.filter(skill => skill?.active && skill?.name && skill?.instructions).slice(0, 12) : [];
    } catch {
        return [];
    }
}

export function cacheActiveEditingSkills(skills) {
    try {
        const active = (Array.isArray(skills) ? skills : [])
            .filter(skill => skill?.active && skill?.name && skill?.instructions)
            .slice(0, 12)
            .map(skill => ({
                skillKey: String(skill.skillKey || skill.skill_key || '').slice(0, 80),
                name: String(skill.name).slice(0, 60),
                summary: String(skill.summary || '').slice(0, 180),
                instructions: String(skill.instructions).slice(0, 1600),
                active: true,
            }));
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(active));
    } catch (error) {
        console.warn('[EditingSkills] Could not cache active skills:', error?.message || error);
    }
}

export function activeSkillContext(skills = readActiveEditingSkills()) {
    if (!skills.length) return '';
    return [
        'ACTIVE EDITING SKILLS — reusable user preferences for this project.',
        'Use as guidance only where the user has not specified otherwise. The user request, platform limits, available tools, and evidence take priority.',
        ...skills.map(skill => `\n${skill.name}${skill.summary ? ` — ${skill.summary}` : ''}\n${skill.instructions}`),
    ].join('\n');
}

export { STORAGE_KEY as EDITING_SKILLS_STORAGE_KEY };
