import React from 'react';

/**
 * ROKA's mark: "The Clip" (design direction B, chosen 2026-12-20).
 * A timeline clip with trim handles (cyan body, violet inside) whose two
 * pause-button bars are its eyes.
 *
 * States, all calm (motion is CSS in index.css, `.roka-mark*`, and stops
 * under prefers-reduced-motion):
 *   idle     eyes open, a slow blink every few seconds
 *   working  eyes squeeze and the body stretches a little, on a 1.6 s loop
 *   done     eyes become a smile (still)
 *
 * Decorative by default (aria-hidden). Pass `label` when the mark is the
 * only thing that says what ROKA is doing.
 */
export const ROKA_MARK_STATES = ['idle', 'working', 'done'];

export default function RokaMark({ state = 'idle', size = 16, label, className = '' }) {
    const s = ROKA_MARK_STATES.includes(state) ? state : 'idle';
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
            <g className="roka-mark__body">
                <rect x="1" y="1" width="98" height="74" rx="24" fill="#00E5FF" />
                <rect x="15" y="8" width="70" height="60" rx="12" fill="#8A2BE2" />
            </g>
            {s === 'done' ? (
                <g className="roka-mark__smile" stroke="#FFFFFF" strokeWidth="9" strokeLinecap="round">
                    <path d="M28 46 q7 -14 14 0" />
                    <path d="M58 46 q7 -14 14 0" />
                </g>
            ) : (
                <g className="roka-mark__eyes" fill="#FFFFFF">
                    <rect x="33" y="20" width="12" height="36" rx="6" />
                    <rect x="55" y="20" width="12" height="36" rx="6" />
                </g>
            )}
        </svg>
    );
}
