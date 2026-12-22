import React from 'react';

/**
 * ROKA's mark: "The Clip" (design direction B, chosen 2026-12-20).
 * A timeline clip with trim handles (cyan body, violet inside) whose two
 * pause-button bars are its eyes.
 *
 * Identity states, all calm (motion is CSS in index.css and stops under
 * prefers-reduced-motion): listening, reading, cutting, done, needs-you.
 * The old idle and working state names remain aliases for compatibility.
 *
 * Decorative by default (aria-hidden). Pass `label` when the mark is the
 * only thing that says what ROKA is doing.
 */
const ROKA_MARK_STATES = ['idle', 'working', 'listening', 'reading', 'cutting', 'done', 'needs-you'];

export default function RokaMark({ state = 'idle', size = 16, label, className = '' }) {
    const requestedState = ROKA_MARK_STATES.includes(state) ? state : 'idle';
    // Keep the original API working while exposing the five identity states.
    const s = requestedState === 'idle' ? 'listening' : requestedState === 'working' ? 'reading' : requestedState;
    const width = Math.max(8, Number(size) || 16);
    const height = Math.round(width * 0.76);
    return (
        <svg
            className={`roka-mark roka-mark--${s} ${className}`.trim()}
            width={width}
            height={height}
            viewBox="0 0 100 76"
            fill="none"
            role={label ? 'img' : undefined}
            aria-label={label || undefined}
            aria-hidden={label ? undefined : true}
            focusable="false"
        >
            {s !== 'cutting' && (
                <g className="roka-mark__body">
                    <rect x="1" y="1" width="98" height="74" rx="24" fill="#00E5FF" />
                    <rect x="15" y="8" width="70" height="60" rx="12" fill="#8A2BE2" />
                </g>
            )}
            {s === 'cutting' ? (
                <g className="roka-mark__cut-pieces">
                    <g className="roka-mark__cut-left">
                        <rect x="1" y="1" width="44" height="74" rx="23" fill="#00E5FF" />
                        <rect x="9" y="8" width="32" height="60" rx="12" fill="#8A2BE2" />
                        <rect x="25" y="20" width="10" height="36" rx="5" fill="#FFFFFF" />
                    </g>
                    <g className="roka-mark__cut-right">
                        <rect x="55" y="1" width="44" height="74" rx="23" fill="#00E5FF" />
                        <rect x="59" y="8" width="32" height="60" rx="12" fill="#8A2BE2" />
                        <rect x="65" y="20" width="10" height="36" rx="5" fill="#FFFFFF" />
                    </g>
                </g>
            ) : s === 'done' ? (
                <g className="roka-mark__smile" stroke="#FFFFFF" strokeWidth="9" strokeLinecap="round">
                    <path d="M28 46 q7 -14 14 0" />
                    <path d="M58 46 q7 -14 14 0" />
                </g>
            ) : s === 'needs-you' ? (
                <g className="roka-mark__eyes roka-mark__eyes--needs-you" fill="#FFFFFF">
                    <rect x="33" y="17" width="12" height="38" rx="6" />
                    <rect x="55" y="37" width="12" height="18" rx="6" />
                </g>
            ) : (
                <g className={`roka-mark__eyes roka-mark__eyes--${s}`} fill="#FFFFFF">
                    <rect x="33" y="20" width="12" height="36" rx="6" />
                    <rect x="55" y="20" width="12" height="36" rx="6" />
                </g>
            )}
        </svg>
    );
}
