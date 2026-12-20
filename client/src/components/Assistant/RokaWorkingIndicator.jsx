import React from 'react';
import RokaMark from './RokaMark.jsx';

/** ROKA's working cue, shared by the desktop and mobile chat: the mark in its working state. */
export default function RokaWorkingIndicator({ label, className = '' }) {
    return (
        <span
            className={`roka-working-indicator ${className}`.trim()}
            role={label ? 'status' : undefined}
            aria-label={label || undefined}
            aria-hidden={label ? undefined : true}
        >
            <RokaMark state="working" size={20} />
            {label && <span>{label}</span>}
        </span>
    );
}
