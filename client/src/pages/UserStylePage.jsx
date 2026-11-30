/**
 * client/src/pages/UserStylePage.jsx
 *
 * "Your Style" — shows the user what the Editorial Brain has learned about them.
 *
 * Data source: GET /api/brain/profile
 *
 * Surfaces:
 *   - Pace preference (derived from avg_cut_rate)
 *   - Typical platform
 *   - Common workflow (top commands)
 *   - Preferred sounds
 *   - Favorite LUT (most-applied color grade)
 *   - Favorite preset
 *   - Skill level
 *   - Pattern flags (removes silences, adds captions, adds music)
 *
 * Controls:
 *   - "Reset my style data" → DELETE /api/brain/profile/reset
 *   - "Export my data"      → GET /api/brain/profile/export (download JSON)
 */

import React, { useState, useEffect, useCallback } from 'react';
import { authFetch } from '../utils/authFetch.js';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Check, Plus, Sparkles, Trash2 } from 'lucide-react';
import { cacheActiveEditingSkills } from '../agent/EditingSkills.js';
import './workspace-pages.css';

// Same "back to projects" control as the Planner, on every state of the page.
function BackToProjects() {
    const navigate = useNavigate();
    const { t } = useTranslation('dashboard');
    return (
        <button
            type="button"
            onClick={() => navigate('/dashboard')}
            className="style-back-link"
            style={{ background: 'transparent', border: 'none', color: 'var(--fg-2, #b4b4c4)', fontSize: 13, padding: '4px 0', marginBottom: 12, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: 'inherit' }}
        >
            <ArrowLeft size={14} /> {t('planner.back', 'Projects')}
        </button>
    );
}

// ── Design tokens ─────────────────────────────────────────────────────────────

const S = {
    page: {
        minHeight:  '100vh',
        background: 'var(--bg, #09090d)',
        color:      'var(--fg, #f0f0f5)',
        fontFamily: 'var(--f-sans, Geist, system-ui, sans-serif)',
        padding:    '36px 24px 80px',
        boxSizing:  'border-box',
    },
    inner: {
        maxWidth:  1080,
        margin:    '0 auto',
    },
    accentBar: {
        height:     2,
        background: 'linear-gradient(90deg, var(--accent, #8a2be2), var(--accent-2, #00e5ff), transparent)',
        marginBottom: 22,
        borderRadius: 2,
    },
    heading: {
        fontFamily: 'var(--f-display)',
        fontSize:   40,
        fontWeight: 700,
        letterSpacing: '-0.03em',
        marginBottom: 8,
        color:      'var(--fg, #f0f0f5)',
    },
    subheading: {
        fontSize:   15,
        color:      'var(--fg-3, #666)',
        marginBottom: 24,
        lineHeight: 1.5,
    },
    card: {
        background:   'rgba(255,255,255,.055)',
        border:       '1px solid rgba(255,255,255,.11)',
        borderRadius: 18,
        padding:      '22px 24px',
        marginBottom: 0,
        boxShadow:    'var(--ds-shadow-card)',
    },
    cardTitle: {
        fontSize:     11,
        fontWeight:   700,
        letterSpacing: '0.08em',
        textTransform: 'uppercase',
        color:         'var(--accent-2, #a88bff)',
        marginBottom:  18,
    },
    row: {
        display:       'flex',
        justifyContent: 'space-between',
        alignItems:    'center',
        paddingBottom: 10,
        borderBottom:  '1px solid rgba(255,255,255,0.08)',
        marginBottom:  12,
    },
    rowLast: {
        display:       'flex',
        justifyContent: 'space-between',
        alignItems:    'center',
    },
    rowLabel: {
        fontSize:  13,
        color:     'var(--fg-3, #888)',
        minWidth:  140,
    },
    rowValue: {
        fontSize:  14,
        fontWeight: 500,
        color:     'var(--fg, #f0f0f5)',
        textAlign: 'right',
    },
    badge: {
        display:      'inline-block',
        padding:      '2px 8px',
        borderRadius: 999,
        fontSize:     12,
        fontWeight:   600,
        background:   'color-mix(in oklch, var(--accent, #00e5ff) 14%, transparent)',
        border:       '0.5px solid color-mix(in oklch, var(--accent, #00e5ff) 28%, transparent)',
        color:        'var(--accent, #00e5ff)',
    },
    pill: {
        display:      'inline-flex',
        alignItems:   'center',
        gap:          5,
        padding:      '7px 12px',
        borderRadius: 20,
        fontSize:     12,
        fontWeight:   500,
        marginRight:  6,
        marginBottom: 4,
    },
    pillOn: {
        background: 'color-mix(in oklch, var(--accent-2, #00e5ff) 12%, transparent)',
        border:     '1px solid color-mix(in oklch, var(--accent-2, #00e5ff) 28%, transparent)',
        color:      'var(--accent-2, #00e5ff)',
    },
    pillOff: {
        background: 'rgba(255,255,255,0.045)',
        border:     '1px solid rgba(255,255,255,0.09)',
        color:      'var(--fg-3, #666)',
    },
    emptyState: {
        padding:   '28px 0',
        textAlign: 'center',
        fontSize:  13,
        color:     'var(--fg-3, #666)',
        lineHeight: 1.7,
    },
    btnDanger: {
        minHeight:    52,
        padding:      '0 24px',
        borderRadius: 999,
        border:       '1px solid rgba(255,60,60,0.35)',
        background:   'rgba(255,60,60,0.08)',
        color:        '#ff6b6b',
        fontSize:     15,
        fontWeight:   600,
        cursor:       'pointer',
        fontFamily:   'var(--f-sans)',
    },
    btnSecondary: {
        minHeight:    52,
        padding:      '0 24px',
        borderRadius: 999,
        border:       '1px solid rgba(255,255,255,0.16)',
        background:   'rgba(255,255,255,0.09)',
        color:        'var(--fg, #f0f0f5)',
        fontSize:     15,
        fontWeight:   600,
        cursor:       'pointer',
        fontFamily:   'var(--f-sans)',
    },
    divider: {
        height:  '0.5px',
        background: 'rgba(255,255,255,0.06)',
        margin:  '28px 0',
    },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function skillLabel(level) {
    const map = { beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };
    return map[level] || level;
}

function platformLabel(p) {
    const map = {
        tiktok:           'TikTok',
        youtube_long:     'YouTube Long-form',
        youtube_shorts:   'YouTube Shorts',
        instagram_reels:  'Instagram Reels',
        linkedin:         'LinkedIn',
        podcast:          'Podcast',
    };
    return map[p] || p;
}

function workflowLabel(cmd) {
    // Prettify raw command strings
    return cmd
        .replace(/_/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function UserStylePage() {
    const [profile,   setProfile]   = useState(null);
    const [loading,   setLoading]   = useState(true);
    const [error,     setError]     = useState(null);
    const [resetting, setResetting] = useState(false);
    const [resetDone, setResetDone] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [skillCatalog, setSkillCatalog] = useState([]);
    const [installedSkills, setInstalledSkills] = useState([]);
    const [skillsLoading, setSkillsLoading] = useState(true);
    const [skillsError, setSkillsError] = useState(null);
    const [savingSkill, setSavingSkill] = useState(null);
    const [showCreateSkill, setShowCreateSkill] = useState(false);
    const [skillForm, setSkillForm] = useState({ name: '', summary: '', instructions: '' });

    const loadProfile = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const res  = await authFetch('/api/brain/profile');
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to load profile');
            setProfile(data);
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    }, []);

    const loadSkills = useCallback(async () => {
        setSkillsLoading(true);
        setSkillsError(null);
        try {
            const response = await authFetch('/api/brain/skills');
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not load editing skills.');
            setSkillCatalog(Array.isArray(data.catalog) ? data.catalog : []);
            setInstalledSkills(Array.isArray(data.installed) ? data.installed : []);
            cacheActiveEditingSkills(data.active || []);
        } catch (err) {
            setSkillsError(err.message);
        } finally {
            setSkillsLoading(false);
        }
    }, []);

    useEffect(() => { loadProfile(); loadSkills(); }, [loadProfile, loadSkills]);

    const refreshSkills = useCallback(async () => {
        const response = await authFetch('/api/brain/skills');
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not update editing skills.');
        setSkillCatalog(Array.isArray(data.catalog) ? data.catalog : []);
        setInstalledSkills(Array.isArray(data.installed) ? data.installed : []);
        cacheActiveEditingSkills(data.active || []);
    }, []);

    const installSkill = useCallback(async (skillKey) => {
        setSavingSkill(skillKey);
        setSkillsError(null);
        try {
            const response = await authFetch('/api/brain/skills/install', {
                method: 'POST',
                body: JSON.stringify({ skillKey }),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not install this skill.');
            await refreshSkills();
        } catch (err) {
            setSkillsError(err.message);
        } finally {
            setSavingSkill(null);
        }
    }, [refreshSkills]);

    const toggleSkill = useCallback(async (skill) => {
        setSavingSkill(skill.skillKey);
        setSkillsError(null);
        try {
            const response = await authFetch(`/api/brain/skills/${encodeURIComponent(skill.skillKey)}`, {
                method: 'PATCH',
                body: JSON.stringify({ active: !skill.active }),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not update this skill.');
            await refreshSkills();
        } catch (err) {
            setSkillsError(err.message);
        } finally {
            setSavingSkill(null);
        }
    }, [refreshSkills]);

    const uninstallSkill = useCallback(async (skill) => {
        setSavingSkill(skill.skillKey);
        setSkillsError(null);
        try {
            const response = await authFetch(`/api/brain/skills/${encodeURIComponent(skill.skillKey)}`, { method: 'DELETE' });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not uninstall this skill.');
            await refreshSkills();
        } catch (err) {
            setSkillsError(err.message);
        } finally {
            setSavingSkill(null);
        }
    }, [refreshSkills]);

    const createSkill = useCallback(async (event) => {
        event.preventDefault();
        setSavingSkill('create');
        setSkillsError(null);
        try {
            const response = await authFetch('/api/brain/skills/custom', {
                method: 'POST',
                body: JSON.stringify(skillForm),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not create this skill.');
            setSkillForm({ name: '', summary: '', instructions: '' });
            setShowCreateSkill(false);
            await refreshSkills();
        } catch (err) {
            setSkillsError(err.message);
        } finally {
            setSavingSkill(null);
        }
    }, [refreshSkills, skillForm]);

    const startSkillFromHabits = useCallback(() => {
        const habits = [];
        if (profile?.patterns?.removeSilences) habits.push('When cleaning up a video, remove only verified dead air and filler while preserving meaningful pauses and complete words.');
        if (profile?.patterns?.addsCaptions) habits.push('When captions are relevant, keep them faithful to the transcript, readable, and safely inside the frame.');
        if (profile?.patterns?.addsMusic) habits.push('When music supports the edit, choose a restrained bed that does not compete with speech.');
        if (profile?.commonWorkflow?.length) habits.push(`My commonly used edit operations are ${profile.commonWorkflow.map(workflowLabel).join(', ')}. Prefer these only when they fit the current request and footage.`);
        setSkillForm({
            name: 'My editing defaults',
            summary: 'A reusable ROKA skill based on my editing history.',
            instructions: habits.join('\n\n') || 'Use my established editing preferences when relevant, while following the current request and evidence from the footage.',
        });
        setShowCreateSkill(true);
    }, [profile]);

    const handleReset = useCallback(async () => {
        if (!window.confirm('This will permanently delete your learned style data. Your projects will not be affected. Continue?')) return;
        setResetting(true);
        try {
            const res = await authFetch('/api/brain/profile/reset', { method: 'DELETE' });
            if (!res.ok) throw new Error('Reset failed');
            setResetDone(true);
            setProfile(null);
        } catch (err) {
            setError(err.message);
        } finally {
            setResetting(false);
        }
    }, []);

    const handleExport = useCallback(async () => {
        setExporting(true);
        try {
            const res  = await authFetch('/api/brain/profile/export');
            const blob = await res.blob();
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href     = url;
            a.download = 'vibed-style-data.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 10000);
        } catch (err) {
            setError(err.message);
        } finally {
            setExporting(false);
        }
    }, []);

    // ── Render states ─────────────────────────────────────────────────────────

    if (loading) {
        return (
            <div className="vibed-style-page" style={S.page}>
                <div style={S.inner}>
                    <div style={S.accentBar} />
                    <BackToProjects />
                    <div style={{ ...S.emptyState, paddingTop: 60 }}>Loading your style data…</div>
                </div>
            </div>
        );
    }

    if (resetDone) {
        return (
            <div className="vibed-style-page" style={S.page}>
                <div style={S.inner}>
                    <div style={S.accentBar} />
                    <BackToProjects />
                    <h1 style={S.heading}>Your Style</h1>
                    <div style={S.emptyState}>
                        Your style data has been deleted.<br />
                        Vibed will start learning your preferences again from your next edit.
                    </div>
                </div>
            </div>
        );
    }

    const hasData = profile?.dataAvailable;

    return (
        <div className="vibed-style-page" style={S.page}>
            <div style={S.inner}>
                {/* Top accent bar */}
                <div style={S.accentBar} />
                    <BackToProjects />

                <header className="style-hero">
                    <div>
                        <div className="style-eyebrow">YOUR CREATIVE PROFILE</div>
                        <h1 style={S.heading}>Your Style</h1>
                        <p style={S.subheading}>
                            Vibed learns your editing preferences over time and uses them to give
                            you better suggestions. Here's what it knows about you.
                        </p>
                    </div>
                    <div className="style-learning-badge"><span /> {hasData ? 'Personalization active' : 'Learning from your edits'}</div>
                </header>

                {error && <div role="alert" className="style-skill-error">{error} You can still manage your ROKA skills below.</div>}

                {!hasData ? (
                    <div className="style-empty-card" style={{ ...S.card, ...S.emptyState }}>
                        No data yet — your style will appear here after a few editing sessions.
                    </div>
                ) : (
                    <div className="style-insights-grid">
                        {/* ── Editing style ───────────────────────────────── */}
                        <div className="style-insight-card style-primary-card" style={S.card}>
                            <div style={S.cardTitle}>Editing Style</div>
                            <p className="style-card-intro">A snapshot of the creative choices that shape your edits.</p>

                            <div style={S.row}>
                                <span style={S.rowLabel}>Pace preference</span>
                                <span style={S.rowValue}>{profile.pacePreference}</span>
                            </div>

                            <div style={S.row}>
                                <span style={S.rowLabel}>Typical platform</span>
                                <span style={S.rowValue}>{platformLabel(profile.typicalPlatform)}</span>
                            </div>

                            <div style={S.row}>
                                <span style={S.rowLabel}>Skill level</span>
                                <span style={{ ...S.rowValue }}>
                                    <span style={S.badge}>{skillLabel(profile.skillLevel)}</span>
                                </span>
                            </div>

                            <div style={S.rowLast}>
                                <span style={S.rowLabel}>Content type</span>
                                <span style={S.rowValue}>
                                    {profile.contentType?.replace(/_/g, ' ') || 'Unknown'}
                                </span>
                            </div>
                        </div>

                        {/* ── Common workflow ─────────────────────────────── */}
                        {profile.commonWorkflow?.length > 0 && (
                            <div className="style-insight-card" style={S.card}>
                                <div style={S.cardTitle}>Common Workflow</div>
                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                    {profile.commonWorkflow.map((cmd, i) => (
                                        <span key={i} style={{ ...S.pill, ...S.pillOn }}>
                                            {i + 1}. {workflowLabel(cmd)}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* ── Pattern flags ────────────────────────────────── */}
                        <div className="style-insight-card" style={S.card}>
                            <div style={S.cardTitle}>Editing Patterns</div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                {[
                                    { label: 'Removes silences', on: profile.patterns?.removeSilences },
                                    { label: 'Adds captions',    on: profile.patterns?.addsCaptions },
                                    { label: 'Adds music',       on: profile.patterns?.addsMusic },
                                ].map(p => (
                                    <span
                                        key={p.label}
                                        style={{ ...S.pill, ...(p.on ? S.pillOn : S.pillOff) }}
                                    >
                                        {p.on ? '✓' : '—'} {p.label}
                                    </span>
                                ))}
                            </div>
                        </div>

                        {/* ── Favorites ────────────────────────────────────── */}
                        {(profile.favoriteLUT || profile.favoritePreset || profile.preferredSounds?.length > 0) && (
                            <div className="style-insight-card" style={S.card}>
                                <div style={S.cardTitle}>Favorites</div>

                                {profile.favoriteLUT && (
                                    <div style={S.row}>
                                        <span style={S.rowLabel}>Preferred LUT</span>
                                        <span style={S.rowValue}>
                                            {profile.favoriteLUT.name}{' '}
                                            <span style={{ color: 'var(--fg-3)', fontWeight: 400, fontSize: 11 }}>
                                                (used {profile.favoriteLUT.useCount}×)
                                            </span>
                                        </span>
                                    </div>
                                )}

                                {profile.favoritePreset && (
                                    <div style={profile.preferredSounds?.length ? S.row : S.rowLast}>
                                        <span style={S.rowLabel}>Favorite preset</span>
                                        <span style={S.rowValue}>
                                            {profile.favoritePreset.name}{' '}
                                            <span style={{ color: 'var(--fg-3)', fontWeight: 400, fontSize: 11 }}>
                                                (used {profile.favoritePreset.useCount}×)
                                            </span>
                                        </span>
                                    </div>
                                )}

                                {profile.preferredSounds?.length > 0 && (
                                    <div style={S.rowLast}>
                                        <span style={S.rowLabel}>Favorite sounds</span>
                                        <span style={S.rowValue}>
                                            {profile.preferredSounds.join(', ')}
                                        </span>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}

                <section className="style-skills-section" aria-labelledby="editing-skills-title">
                    <header className="style-skills-header">
                        <div>
                            <div style={S.cardTitle}>ROKA skills</div>
                            <h2 id="editing-skills-title" style={{ margin: '0 0 8px', fontSize: 26, letterSpacing: '-0.025em', color: 'var(--fg, #f0f0f5)' }}>
                                Editing habits that travel with you
                            </h2>
                            <p style={{ margin: 0, color: 'var(--fg-3, #8b8b98)', lineHeight: 1.6, maxWidth: 700 }}>
                                Install a skill or write your own. Enabled skills guide ROKA’s planning across projects; your request and the footage always come first.
                            </p>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            {hasData && (
                                <button type="button" className="style-secondary-button" onClick={startSkillFromHabits}>
                                    <Sparkles size={15} /> Build from my habits
                                </button>
                            )}
                            <button type="button" className="style-primary-button" onClick={() => { setSkillForm({ name: '', summary: '', instructions: '' }); setShowCreateSkill(value => !value); }}>
                                <Plus size={16} /> Create a skill
                            </button>
                        </div>
                    </header>

                    {skillsError && <div role="alert" className="style-skill-error">{skillsError}</div>}
                    {skillsLoading ? (
                        <div style={{ ...S.emptyState, padding: 20 }}>Loading your skill library…</div>
                    ) : (
                        <>
                            {installedSkills.length > 0 && (
                                <div className="style-skills-group">
                                    <div className="style-skills-group-title">Installed · {installedSkills.length}</div>
                                    <div className="style-skill-grid">
                                        {installedSkills.map(skill => (
                                            <article className="style-skill-card" key={skill.skillKey}>
                                                <div className="style-skill-card-top">
                                                    <div className="style-skill-icon"><Sparkles size={18} /></div>
                                                    <span className={`style-skill-state ${skill.active ? 'is-active' : ''}`}>
                                                        {skill.active ? 'Enabled' : 'Paused'}
                                                    </span>
                                                </div>
                                                <h3>{skill.name}</h3>
                                                <p>{skill.summary || 'Custom editing instructions for ROKA.'}</p>
                                                <details>
                                                    <summary>View instructions</summary>
                                                    <div className="style-skill-instructions">{skill.instructions}</div>
                                                </details>
                                                <div className="style-skill-actions">
                                                    <button type="button" className={skill.active ? 'style-secondary-button' : 'style-primary-button'} disabled={savingSkill === skill.skillKey} onClick={() => toggleSkill(skill)}>
                                                        {skill.active ? 'Pause skill' : <><Check size={15} /> Enable skill</>}
                                                    </button>
                                                    <button type="button" className="style-icon-button" aria-label={`Uninstall ${skill.name}`} title="Uninstall skill" disabled={savingSkill === skill.skillKey} onClick={() => uninstallSkill(skill)}>
                                                        <Trash2 size={16} />
                                                    </button>
                                                </div>
                                            </article>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {skillCatalog.filter(skill => !skill.installed).length > 0 && (
                                <div className="style-skills-group">
                                    <div className="style-skills-group-title">Skill library</div>
                                    <div className="style-skill-grid">
                                        {skillCatalog.filter(skill => !skill.installed).map(skill => (
                                            <article className="style-skill-card" key={skill.skillKey}>
                                                <div className="style-skill-card-top">
                                                    <div className="style-skill-icon"><Sparkles size={18} /></div>
                                                    <span className="style-skill-state">VIBED skill</span>
                                                </div>
                                                <h3>{skill.name}</h3>
                                                <p>{skill.summary}</p>
                                                <details>
                                                    <summary>What this skill guides</summary>
                                                    <div className="style-skill-instructions">{skill.instructions}</div>
                                                </details>
                                                <div className="style-skill-actions">
                                                    <button type="button" className="style-primary-button" disabled={savingSkill === skill.skillKey} onClick={() => installSkill(skill.skillKey)}>
                                                        <Plus size={15} /> {savingSkill === skill.skillKey ? 'Installing…' : 'Install skill'}
                                                    </button>
                                                </div>
                                            </article>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </>
                    )}

                    {showCreateSkill && (
                        <form className="style-create-skill" onSubmit={createSkill}>
                            <div>
                                <div style={S.cardTitle}>New custom skill</div>
                                <p style={{ margin: '-8px 0 18px', color: 'var(--fg-3, #8b8b98)', fontSize: 13, lineHeight: 1.5 }}>
                                    Describe a repeatable editing preference. ROKA will use it as guidance, not as a replacement for your request.
                                </p>
                            </div>
                            <label>
                                Skill name
                                <input required maxLength={60} value={skillForm.name} onChange={event => setSkillForm(form => ({ ...form, name: event.target.value }))} placeholder="e.g. Founder interview style" />
                            </label>
                            <label>
                                Short description
                                <input maxLength={180} value={skillForm.summary} onChange={event => setSkillForm(form => ({ ...form, summary: event.target.value }))} placeholder="When should ROKA use this?" />
                            </label>
                            <label>
                                Editing instructions <span>{skillForm.instructions.length}/1600</span>
                                <textarea required maxLength={1600} rows={5} value={skillForm.instructions} onChange={event => setSkillForm(form => ({ ...form, instructions: event.target.value }))} placeholder="Tell ROKA what to preserve, what to prioritize, and what to avoid…" />
                            </label>
                            <div className="style-skill-actions">
                                <button type="button" className="style-secondary-button" onClick={() => setShowCreateSkill(false)}>Cancel</button>
                                <button type="submit" className="style-primary-button" disabled={savingSkill === 'create' || !skillForm.name.trim() || !skillForm.instructions.trim()}>
                                    <Check size={15} /> {savingSkill === 'create' ? 'Creating…' : 'Create and enable'}
                                </button>
                            </div>
                        </form>
                    )}
                </section>

                {/* ── Controls ──────────────────────────────────────────────── */}
                <div className="style-settings-divider" style={S.divider} />

                <div className="style-actions" style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <button
                        style={S.btnDanger}
                        onClick={handleReset}
                        disabled={resetting}
                    >
                        {resetting ? 'Deleting…' : 'Reset my style data'}
                    </button>
                    <button
                        className="style-export-button"
                        style={S.btnSecondary}
                        onClick={handleExport}
                        disabled={exporting}
                    >
                        {exporting ? 'Exporting…' : 'Export my data'}
                    </button>
                </div>

                <p style={{ marginTop: 12, fontSize: 11, color: 'var(--fg-3)', lineHeight: 1.6 }}>
                    Resetting deletes your learned preferences and suggestion history.
                    Your projects and uploaded assets are not affected.
                    Export gives you a copy of all stored data (GDPR Article 20).
                </p>
            </div>
        </div>
    );
}
