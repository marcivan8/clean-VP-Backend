import React, { useEffect, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';

/** Real product footage used in place of each section's former mockup. */
export default function FeatureVideo({ src, label, className = '' }) {
    const ref = useRef(null);
    const reducedMotion = useReducedMotion();

    useEffect(() => {
        const video = ref.current;
        if (!video || reducedMotion) return undefined;
        if (!('IntersectionObserver' in window)) {
            video.play().catch(() => {});
            return undefined;
        }
        const observer = new IntersectionObserver(([entry]) => {
            if (entry.isIntersecting) video.play().catch(() => {});
            else video.pause();
        }, { rootMargin: '100px 0px', threshold: 0.1 });
        observer.observe(video);
        return () => observer.disconnect();
    }, [reducedMotion]);

    return (
        <div className={`vl-feature-video ${className}`}>
            <video
                ref={ref}
                src={src}
                muted
                loop
                playsInline
                controls={Boolean(reducedMotion)}
                preload="metadata"
                aria-label={label}
            />
        </div>
    );
}
