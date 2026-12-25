import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Film, LayoutDashboard, Palette, CalendarDays } from 'lucide-react';
import Logo from './Logo.jsx';
import './WorkspaceNavigation.css';

const ITEMS = [
    { path: '/dashboard', label: 'Projects', Icon: LayoutDashboard },
    { path: '/design', label: 'Design Studio', Icon: Palette },
    { path: '/planner', label: 'Planner', Icon: CalendarDays },
    { path: '/style', label: 'ROKA’s memory', Icon: Film },
];

/** Shared workspace navigation for the dashboard's adjacent workspaces. */
export default function WorkspaceNavigation({ active = '', compact = false, embedded = false }) {
    const navigate = useNavigate();
    const location = useLocation();
    const { t } = useTranslation('common');
    const current = active || location.pathname;
    return (
        <nav className={`workspace-navigation${compact ? ' workspace-navigation--compact' : ''}${embedded ? ' workspace-navigation--embedded' : ''}`} aria-label={t('workspace.navigation', 'Workspace navigation')}>
            {!embedded && <button type="button" className="workspace-navigation__brand" onClick={() => navigate('/')} aria-label="VIBED home">
                <Logo size={21} variant="gradient" /><span>VIBED</span>
            </button>}
            <div className="workspace-navigation__links">
                {ITEMS.map(({ path, label, Icon }) => {
                    const selected = current === path;
                    return <button key={path} type="button" aria-current={selected ? 'page' : undefined} className={`workspace-navigation__link${selected ? ' is-active' : ''}`} onClick={() => {
                        window.dispatchEvent(new CustomEvent('vibed:navigate', { detail: { to: path } }));
                        navigate(path);
                    }}>
                        <Icon size={15} aria-hidden="true" /><span>{t(`workspace.${path.slice(1)}`, label)}</span>
                    </button>;
                })}
            </div>
        </nav>
    );
}
