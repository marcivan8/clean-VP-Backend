import { useEffect } from 'react';

/**
 * R195: a popup menu closes on Escape and on a press anywhere outside it
 * (the Download menu stayed open; it only closed when the mouse left it).
 * `ref` wraps the menu AND the button that opens it, so pressing the button
 * toggles instead of closing and reopening.
 */
export function useDismiss(open, close, ref) {
    useEffect(() => {
        if (!open) return undefined;
        const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } };
        const onPointer = (event) => {
            const root = ref?.current;
            if (root && event.target instanceof Node && root.contains(event.target)) return;
            close();
        };
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('pointerdown', onPointer, true);
        return () => {
            window.removeEventListener('keydown', onKey, true);
            window.removeEventListener('pointerdown', onPointer, true);
        };
    }, [open, close, ref]);
}
