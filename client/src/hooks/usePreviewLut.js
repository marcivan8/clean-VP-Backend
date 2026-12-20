import { useEffect, useState } from 'react';
import { audioEngineAPI } from '../audio-engine/AudioEngineAPI.js';
import { hasPreviewLut, parseCube, setPreviewLut } from '../revideo/lutShader.js';

/**
 * Load the selected project LUT for the preview. Returns its id once an
 * uploaded .cube is ready, otherwise null (library LUTs grade through the clip).
 */
export function usePreviewLut(lutId) {
    const [ready, setReady] = useState(null);
    useEffect(() => {
        if (!lutId || hasPreviewLut(lutId)) return undefined;
        let cancelled = false;
        (async () => {
            try {
                const text = await audioEngineAPI.getLUTCube(lutId);
                if (!text) return;
                setPreviewLut(lutId, parseCube(text));
                if (!cancelled) setReady(lutId); // re-render now that it is registered
            } catch (err) {
                console.warn('[usePreviewLut] LUT preview unavailable:', err.message);
            }
        })();
        return () => { cancelled = true; };
    }, [lutId]);
    return lutId && (ready === lutId || hasPreviewLut(lutId)) ? lutId : null;
}
