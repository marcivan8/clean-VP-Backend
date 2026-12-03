import MasterClock from './MasterClock';
import RingBuffer from './RingBuffer';
import { EffectPipeline, EffectRenderer, GPUEffectEngine } from '../effects';
import { createGpuClipEffectConfigs, createGpuClipEffectGraph } from '../effects/ClipEffectAdapter.js';
import { mapSourceIntervalToTimelineSegments, mapSourceTimeToTimeline, mapTimelineTimeToRate, mapTimelineTimeToSource } from '../timeline/retimeMap.js';
import { resampleMonoPcm } from './audioResample.js';
import { handleWebGLContextLost, handleWebGLContextRestored } from './webglContextLifecycle.js';
import { audioEngineAPI } from '../audio-engine/AudioEngineAPI.js';

/**
 * Playback State Machine
 * IDLE       - No media loaded, engine waiting.
 * PRELOADING - Media URL set, decoding initial buffers.
 * READY      - Buffers filled (≥300ms audio, ≥1 video frame), can play.
 * PLAYING    - Clock running, frames rendering, audio streaming.
 * PAUSED     - Clock stopped, buffers held, resumption possible.
 * ERROR      - Unrecoverable error, requires user action.
 */
/**
 * CONTAIN fit: how much to shrink the full-screen quad so the source keeps its
 * own aspect ratio inside the output frame.
 *
 * Returns { x, y } NDC scale factors, at most one of which is < 1 — the other
 * axis fills the frame and the shrunk one gets the letterbox/pillarbox bars.
 *
 * PURE and exported so the geometry can be verified without a WebGL context;
 * this is the one piece of the fix that is testable headlessly, and it is the
 * piece that decides whether the picture is right.
 *
 * `cropW`/`cropH` are the UV crop region (R14 virtual multicam). Cropping
 * changes the VISIBLE aspect, so the fit must be computed from the cropped
 * shape — otherwise a cropped angle is letterboxed for its uncropped shape.
 *
 * Degrades to identity (fill, i.e. the pre-fix behaviour) whenever the inputs
 * are unknown, so an unmeasured source can never make the frame collapse.
 */
export function computeContainFit({
    sourceAspect, cropW = 1, cropH = 1, frameWidth, frameHeight,
} = {}) {
    const IDENTITY = { x: 1, y: 1 };

    if (!Number.isFinite(sourceAspect) || sourceAspect <= 0) return IDENTITY;
    if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight)) return IDENTITY;
    if (frameWidth <= 0 || frameHeight <= 0) return IDENTITY;

    const w = Number.isFinite(cropW) && cropW > 0 ? cropW : 1;
    const h = Number.isFinite(cropH) && cropH > 0 ? cropH : 1;

    // Aspect of what is actually SAMPLED, not of the whole source file.
    const visibleAspect = sourceAspect * (w / h);
    const frameAspect   = frameWidth / frameHeight;

    if (!Number.isFinite(visibleAspect) || visibleAspect <= 0) return IDENTITY;

    if (visibleAspect > frameAspect) {
        // Source is WIDER than the frame → full width, bars top and bottom.
        return { x: 1, y: frameAspect / visibleAspect };
    }
    if (visibleAspect < frameAspect) {
        // Source is TALLER than the frame → full height, bars left and right.
        // This is the 9:16-in-a-16:9-project case that was being upscaled ~3x.
        return { x: visibleAspect / frameAspect, y: 1 };
    }
    return IDENTITY; // exact match — fills the frame, no bars
}

const COLOR_CURVE_SAMPLES = 64;
const IDENTITY_COLOR_CURVE = Float32Array.from({ length: COLOR_CURVE_SAMPLES }, (_, i) => i / (COLOR_CURVE_SAMPLES - 1));

function sampleColorCurve(points) {
    if (!Array.isArray(points) || points.length < 2) return new Float32Array(IDENTITY_COLOR_CURVE);
    const sorted = points
        .map(point => ({ x: Number(point?.x), y: Number(point?.y) }))
        .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
        .map(point => ({ x: Math.max(0, Math.min(1, point.x)), y: Math.max(0, Math.min(1, point.y)) }))
        .sort((a, b) => a.x - b.x);
    if (sorted.length < 2) return new Float32Array(IDENTITY_COLOR_CURVE);

    const slopes = sorted.slice(0, -1).map((point, i) => {
        const next = sorted[i + 1];
        return next.x <= point.x ? 0 : (next.y - point.y) / (next.x - point.x);
    });
    const tangents = new Array(sorted.length).fill(0);
    tangents[0] = slopes[0] || 0;
    tangents[sorted.length - 1] = slopes[slopes.length - 1] || 0;
    for (let i = 1; i < sorted.length - 1; i++) {
        tangents[i] = slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2;
    }

    const samples = new Float32Array(COLOR_CURVE_SAMPLES);
    for (let i = 0; i < COLOR_CURVE_SAMPLES; i++) {
        const x = i / (COLOR_CURVE_SAMPLES - 1);
        let segment = 0;
        while (segment < sorted.length - 2 && sorted[segment + 1].x < x) segment++;
        const p0 = sorted[segment], p1 = sorted[segment + 1];
        const width = p1.x - p0.x;
        if (width <= 0) { samples[i] = p0.y; continue; }
        const t = Math.max(0, Math.min(1, (x - p0.x) / width));
        const t2 = t * t, t3 = t2 * t;
        const value = (2 * t3 - 3 * t2 + 1) * p0.y
            + (t3 - 2 * t2 + t) * width * tangents[segment]
            + (-2 * t3 + 3 * t2) * p1.y
            + (t3 - t2) * width * tangents[segment + 1];
        samples[i] = Math.max(0, Math.min(1, value));
    }
    return samples;
}

const PlaybackState = {
    IDLE: 'IDLE',
    PRELOADING: 'PRELOADING',
    READY: 'READY',
    PLAYING: 'PLAYING',
    PAUSED: 'PAUSED',
    ERROR: 'ERROR'
};

// Preload thresholds
const PRELOAD_AUDIO_MS = 300;    // Minimum 300ms audio buffered
const PRELOAD_VIDEO_FRAMES = 1;  // At least 1 video frame decoded
const LOOKAHEAD = 2.0;           // Audio lookahead in seconds

/**
 * PlaybackEngine.js
 * The Director that coordinates the Clock, the Buffer, and the Screen.
 * Implements strict state machine for production-correct playback.
 */
class PlaybackEngine {
    constructor(canvas, options = {}) {
        this.canvas = canvas;

        // === STATE MACHINE ===
        this._state = PlaybackState.IDLE;
        this.onStateChange = options.onStateChange || (() => { });

        // --- Texture Store for Video Frames ---
        this.gl = canvas.getContext('webgl2', { alpha: false, preserveDrawingBuffer: true });
        if (!this.gl) {
            console.error('[PlaybackEngine] WebGL2 not supported, falling back to experimental-webgl');
            this.gl = canvas.getContext('experimental-webgl', { alpha: false, preserveDrawingBuffer: true });
        }

        if (!this.gl) {
            throw new Error('[PlaybackEngine] WebGL not supported. Color grading requires WebGL.');
        }

        this.initGL();

        // Components
        this.clock = new MasterClock();
        this.buffer = new RingBuffer(150); // Increased buffer to ~2.5s (60fps) to handle fast decoding

        // Config
        this.driftTolerance = options.driftTolerance || 0.05; // 50ms tolerance
        this.audioSources = []; // Active audio nodes

        // Callbacks
        this.onTick = options.onTick || (() => { }); // External subscriber (e.g. Store Update)
        this.onAudioLevels = options.onAudioLevels || (() => { }); // Volume Metering
        this.onWaveformUpdate = options.onWaveformUpdate || (() => { }); // Waveform Data
        this.onError = options.onError || (() => { }); // Error callback
        this.onWarning = options.onWarning || (() => { });
        this.onRecovered = options.onRecovered || (() => { });
        this.onMetadata = options.onMetadata || (() => { }); // Video dimensions callback
        this._metadataEmitted = false; // Fire onMetadata only once per media load
        this._effectPreviewFailed = false;
        this._webglContextLost = false;
        this._webglContextErrorReported = false;
        this._handleWebGLContextLost = this.handleWebGLContextLost.bind(this);
        this._handleWebGLContextRestored = this.handleWebGLContextRestored.bind(this);
        this.canvas?.addEventListener?.('webglcontextlost', this._handleWebGLContextLost, false);
        this.canvas?.addEventListener?.('webglcontextrestored', this._handleWebGLContextRestored, false);

        // Loop State
        this.rafId = null;
        this.lastFrameRendered = null; // Debug info
        this._lastRenderedTimestamp = null;
        this.currentUrl = null; // Cache URL for resume

        // Perf counters
        this._lastTickNotify = 0;  // Throttle onTick to ~12fps so React re-renders don't flood main thread
        this._playGeneration = 0;  // Incremented on every play()/pause() to abort stale preload awaits

        // Set the instant handleWorkerMessage() receives ANYTHING from the worker
        // (a LOG line, a config error, a real frame — doesn't matter which). Used
        // by play()'s preload timeout below to tell "the worker is alive and just
        // running slowly" apart from "the worker never started at all" — e.g. a
        // module Worker whose top-level `import * as MP4Box from './libs/...'`
        // throws/fails to resolve on some WebKit/iOS Safari versions, which is a
        // known class of bug where the failure never reaches `worker.onerror`
        // either. Without this distinction the old code treated both cases
        // identically: wait 5s, then "start anyway" straight into PLAYING with an
        // empty buffer — permanently black, with no error ever raised, because
        // silence from a worker that's simply behind and silence from a worker
        // that never booted look the same from the outside.
        this._workerEverResponded = false;

        this.gradingParams = {
            brightness: 1.0,
            contrast: 1.0,
            saturation: 1.0,
            hueRotate: 0.0,
            temperature: 0.0,
            tint: 0.0,
            exposure: 0.0,
            highlights: 0.0,
            shadows: 0.0,
            vibrance: 0.0,
            wheelLift: [0, 0, 0, 0],
            wheelGamma: [0, 0, 0, 0],
            wheelGain: [0, 0, 0, 0],
            wheelOffset: [0, 0, 0, 0],
            // Selective (R, Y, G, C, B, M)
            selectiveRes: [0, 0, 0, 0, 0, 0], // H, S, L deltas for each? 
            // Simplified: We pass arrays. 
            // Uniform structure:
            // u_selectiveHue: float[6]
            // u_selectiveSat: float[6]
            // u_selectiveLum: float[6]
            selectiveHue: new Float32Array(6).fill(0),
            selectiveSat: new Float32Array(6).fill(0),
            selectiveLum: new Float32Array(6).fill(0),
            curveMaster: new Float32Array(IDENTITY_COLOR_CURVE),
            curveRed: new Float32Array(IDENTITY_COLOR_CURVE),
            curveGreen: new Float32Array(IDENTITY_COLOR_CURVE),
            curveBlue: new Float32Array(IDENTITY_COLOR_CURVE)
        };

        // Initialize Worker
        this.worker = new Worker(new URL('./VideoWorker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = this.handleWorkerMessage.bind(this);
        this.worker.onerror = (e) => {
            console.error('[PlaybackEngine] Worker Error:', e.message, e.filename, e.lineno);
            this.setState(PlaybackState.ERROR);
            this.onError({ type: 'worker_crash', message: e.message || 'Video worker crashed' });
        };

        // Cache for Audio Params (to avoid spamming Worklet)
        this.paramCache = {};

        // Audio Gain (Volume)
        this.gainNode = this.clock.audioCtx.createGain();
        this.gainNode.connect(this.clock.audioCtx.destination);
        this.gainNode.gain.value = 1.0;

        // Track Store (Decoded AudioBuffers)
        this.decodedTracks = new Map(); // Map<id, { buffer: AudioBuffer, playHead: number }>

        // Initialize Audio Context & Worklet
        this.initAudio();

        // Bind loop once so requestAnimationFrame doesn't create a new function object at 60fps
        this._boundLoop = this.loop.bind(this);

        console.log('[PlaybackEngine] Initialized with WebGL2');

        // === EFFECTS ENGINE INTEGRATION ===
        this.effectsEnabled = options.effectsEnabled ?? true;
        this.effectsPipeline = null;
        this.effectsRenderer = null;
        this.gpuEffectEngine = null;
        this.activePlacements = []; // Set by TimelineStateManager
        this.effectSourceClipId = null;
        this.clipEffectTargetId = null;
        this.clipEffectPlacement = null;
        this.clipEffectIds = [];
        this.clipEffectSignature = '';

        // Audio Streaming Queue (Flow Control)
        this.audioQueue = [];
        this.timelineRetimeMap = null;

        if (this.effectsEnabled) {
            this.initEffectsEngine();
        }
    }

    /**
     * Initialize the effects rendering pipeline
     */
    initEffectsEngine() {
        try {
            // Create GPU effect engine with our WebGL context
            this.gpuEffectEngine = new GPUEffectEngine(this.gl);

            // Create effect pipeline
            this.effectsPipeline = new EffectPipeline({
                gpuEngine: this.gpuEffectEngine,
                lutPreviewProvider: lutId => audioEngineAPI.getLUTPreview(lutId),
                onPreviewWarning: warning => this.onWarning(warning),
                onEffectChange: (change) => {
                    if (change?.type === 'preview_ready') {
                        this.renderCurrentFrame();
                        return;
                    }
                    console.log('[PlaybackEngine] Effect changed:', change.type);
                }
            });

            // Create effect renderer  
            this.effectsRenderer = new EffectRenderer({
                gl: this.gl,
                pipeline: this.effectsPipeline,
                onProgress: (progress) => {
                    console.log('[PlaybackEngine] Render progress:', progress);
                }
            });

            console.log('[PlaybackEngine] Effects engine initialized');
        } catch (e) {
            console.error('[PlaybackEngine] Failed to initialize effects engine:', e);
            this.effectsEnabled = false;
            this.onWarning({
                type: 'gpu_effect_engine_init_failed',
                message: 'GPU effects are unavailable in this preview. Video playback will continue without them.',
                detail: e?.message || String(e),
                recoverable: true,
            });
        }
    }

    initGL() {
        const gl = this.gl;

        // Vertex Shader — supports UV sub-region sampling for virtual multicam crop.
        // u_cropOffset and u_cropSize define the sub-region of the video texture to show:
        //   full frame:     offset=(0,0)  size=(1,1)
        //   left 60%:       offset=(0,0)  size=(0.6,1)
        //   right 60%:      offset=(0.4,0) size=(0.6,1)
        // The final v_texCoord is clamped to [0,1] by CLAMP_TO_EDGE texture params.
        const vsSource = `#version 300 es
        in vec2 a_position;
        in vec2 a_texCoord;
        out vec2 v_texCoord;
        uniform vec2 u_cropOffset; // (x, y) UV start of crop region
        uniform vec2 u_cropSize;   // (w, h) UV size of crop region

        // ── Aspect fit (CONTAIN) + user transform ────────────────────────────
        // u_fitScale shrinks the quad on whichever axis is over-long so the
        // source keeps its own aspect ratio inside the output frame, leaving
        // letterbox/pillarbox bars on the other axis.
        //
        // This did not exist before: gl_Position was a plain vec4(a_position, ...), a
        // FIXED full-screen quad, so the source was always stretched to fill the
        // whole buffer no matter what shape either one was. Switching a 9:16
        // project to 16:9 therefore blew the source up ~3x to cover the new
        // width — visibly soft, with the top and bottom of frame cropped away —
        // while EXPORT letterboxed correctly via
        // force_original_aspect_ratio=decrease,pad=... . Preview and export
        // disagreed because they never shared this logic. See CLAUDE.md R53.
        //
        // u_userScale / u_userOffset compose ON TOP, so a user who wants the
        // CapCut behaviour (resize/reposition the source inside the frame) gets
        // it multiplicatively rather than by replacing the fit — the same
        // compose-don't-stack rule R16 established for crop vs zoom.
        uniform vec2 u_fitScale;   // (sx, sy) <= 1 on the letterboxed axis
        uniform vec2 u_userScale;  // user resize, default (1,1)
        uniform vec2 u_userOffset; // user reposition in NDC, default (0,0)

        void main() {
            vec2 pos = a_position * u_fitScale * u_userScale + u_userOffset;
            gl_Position = vec4(pos, 0.0, 1.0);
            v_texCoord = u_cropOffset + a_texCoord * u_cropSize;
        }`;

        // Fragment Shader (Color Grading)
        // HSL Conversion Logic included
        const fsSource = `#version 300 es
        precision mediump float;
        
        in vec2 v_texCoord;
        uniform sampler2D u_image;
        
        // Global Grading
        uniform float u_brightness;
        uniform float u_contrast;
        uniform float u_saturation;
        uniform float u_hueRotate; // Degrees

        // Extended Tone & Balance
        uniform float u_temperature;
        uniform float u_tint;
        uniform float u_exposure;
        uniform float u_highlights;
        uniform float u_shadows;
        uniform float u_vibrance;

        // Color Wheels (Lift, Gamma, Gain, Offset)
        uniform vec4 u_wheelLift;
        uniform vec4 u_wheelGamma;
        uniform vec4 u_wheelGain;
        uniform vec4 u_wheelOffset;

        // Selective Grading Arrays [R, Y, G, C, B, M]
        uniform float u_selHue[6]; // Hue shift per range
        uniform float u_selSat[6]; // Saturation shift per range
        uniform float u_selLum[6]; // Lightness shift per range
        uniform vec4 u_curveMaster[16];
        uniform vec4 u_curveRed[16];
        uniform vec4 u_curveGreen[16];
        uniform vec4 u_curveBlue[16];

        out vec4 outColor;

        // --- HSL Helper Functions ---
        vec3 rgb2hcv(vec3 c) {
            vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0);
            vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
            vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
            float d = q.x - min(q.w, q.y);
            float e = 1.0e-10;
            return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
        }

        vec3 rgb2hsl(vec3 c) {
            vec3 hcv = rgb2hcv(c);
            float L = hcv.z - hcv.y * 0.5;
            float S = hcv.y / (1.0 - abs(L * 2.0 - 1.0) + 1.0e-10);
            return vec3(hcv.x, S, L);
        }

        vec3 hsl2rgb(vec3 c) {
            vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
            return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
        }

        float sampleCurve(float value, vec4 curve[16]) {
            float position = clamp(value, 0.0, 1.0) * 63.0;
            int low = int(floor(position));
            int high = min(low + 1, 63);
            return mix(curve[low / 4][low % 4], curve[high / 4][high % 4], fract(position));
        }

        // --- Main ---
        void main() {
            vec4 color = texture(u_image, v_texCoord);
            vec3 rgb = color.rgb;

            // 1. Convert to HSL
            vec3 hsl = rgb2hsl(rgb);
            float h = hsl.x; // 0.0 - 1.0
            float s = hsl.y;
            float l = hsl.z;

            // 2. Selective Grading
            // Weights for 6 ranges. H is 0-1. 
            // R=0/1, Y=0.16, G=0.33, C=0.5, B=0.66, M=0.83
            
            // We use gaussian-like weights based on distance
            float wR = max(0.0, 1.0 - abs(h - 0.0) * 6.0) + max(0.0, 1.0 - abs(h - 1.0) * 6.0); // Wrap around
            float wY = max(0.0, 1.0 - abs(h - 0.166) * 6.0);
            float wG = max(0.0, 1.0 - abs(h - 0.333) * 6.0);
            float wC = max(0.0, 1.0 - abs(h - 0.5) * 6.0);
            float wB = max(0.0, 1.0 - abs(h - 0.666) * 6.0);
            float wM = max(0.0, 1.0 - abs(h - 0.833) * 6.0);

            // Apply Selective Shifts (Weighted)
            float dH = wR*u_selHue[0] + wY*u_selHue[1] + wG*u_selHue[2] + wC*u_selHue[3] + wB*u_selHue[4] + wM*u_selHue[5];
            float dS = wR*u_selSat[0] + wY*u_selSat[1] + wG*u_selSat[2] + wC*u_selSat[3] + wB*u_selSat[4] + wM*u_selSat[5];
            float dL = wR*u_selLum[0] + wY*u_selLum[1] + wG*u_selLum[2] + wC*u_selLum[3] + wB*u_selLum[4] + wM*u_selLum[5];

            h = mod(h + dH + u_hueRotate / 360.0, 1.0);
            s = clamp(s + dS, 0.0, 1.0);
            l = clamp(l + dL, 0.0, 1.0);
            
            // Convert back to RGB for Global Ops (could do global in HSL too but contrast/bright typically RGB)
            rgb = hsl2rgb(vec3(h, s, l));

            // Extended Tone & Balance
            rgb.r += u_temperature * 0.12;
            rgb.b -= u_temperature * 0.12;
            rgb.g += u_tint * 0.12;
            rgb.r -= u_tint * 0.06;
            rgb.b -= u_tint * 0.06;

            rgb *= exp2(u_exposure * 2.0);

            float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
            float highWeight = smoothstep(0.5, 1.0, lum);
            float shadowWeight = 1.0 - smoothstep(0.0, 0.5, lum);
            rgb += rgb * (u_highlights * 0.5) * highWeight;
            rgb += (1.0 - rgb) * (u_shadows * 0.5) * shadowWeight;

            // 3-Way Color Wheels: Lift, Gamma, Gain, Offset
            vec3 liftVec = u_wheelLift.rgb + vec3(u_wheelLift.w);
            rgb = rgb + liftVec * (1.0 - rgb) * 0.5;

            vec3 gainVec = vec3(1.0) + (u_wheelGain.rgb + vec3(u_wheelGain.w)) * 0.5;
            rgb = rgb * max(vec3(0.0), gainVec);

            vec3 gammaVec = vec3(1.0) - (u_wheelGamma.rgb + vec3(u_wheelGamma.w)) * 0.5;
            gammaVec = max(vec3(0.1), gammaVec);
            rgb = pow(clamp(rgb, 0.0, 1.0), gammaVec);

            vec3 offsetVec = u_wheelOffset.rgb + vec3(u_wheelOffset.w);
            rgb = rgb + offsetVec * 0.5;

            // Vibrance
            float maxC = max(rgb.r, max(rgb.g, rgb.b));
            float minC = min(rgb.r, min(rgb.g, rgb.b));
            float sat = maxC - minC;
            float vibFactor = u_vibrance * (1.0 - sat);
            float lumVib = dot(rgb, vec3(0.299, 0.587, 0.114));
            rgb = mix(vec3(lumVib), rgb, 1.0 + vibFactor);

            // 3. Global Adjustments
            
            // Brightness
            rgb *= u_brightness;
            rgb = clamp(rgb, 0.0, 1.0);

            // Contrast
            rgb = (rgb - 0.5) * u_contrast + 0.5;
            rgb = clamp(rgb, 0.0, 1.0);

            // Saturation (Luma based)
            float gray = dot(rgb, vec3(0.299, 0.587, 0.114));
            rgb = mix(vec3(gray), rgb, u_saturation);

            rgb = vec3(
                sampleCurve(sampleCurve(rgb.r, u_curveMaster), u_curveRed),
                sampleCurve(sampleCurve(rgb.g, u_curveMaster), u_curveGreen),
                sampleCurve(sampleCurve(rgb.b, u_curveMaster), u_curveBlue)
            );

            outColor = vec4(clamp(rgb, 0.0, 1.0), color.a);
        }`;

        // Compile
        const vs = this.createShader(gl, gl.VERTEX_SHADER, vsSource);
        const fs = this.createShader(gl, gl.FRAGMENT_SHADER, fsSource);
        this.program = this.createProgram(gl, vs, fs);

        // Look up locations (cached once — never call getUniformLocation inside the render loop)
        this.loc = {
            position:   gl.getAttribLocation(this.program,  "a_position"),
            texCoord:   gl.getAttribLocation(this.program,  "a_texCoord"),
            image:      gl.getUniformLocation(this.program, "u_image"),      // sampler — was called every frame!
            brightness: gl.getUniformLocation(this.program, "u_brightness"),
            contrast:   gl.getUniformLocation(this.program, "u_contrast"),
            saturation: gl.getUniformLocation(this.program, "u_saturation"),
            hueRotate:  gl.getUniformLocation(this.program, "u_hueRotate"),
            temperature: gl.getUniformLocation(this.program, "u_temperature"),
            tint:        gl.getUniformLocation(this.program, "u_tint"),
            exposure:    gl.getUniformLocation(this.program, "u_exposure"),
            highlights:  gl.getUniformLocation(this.program, "u_highlights"),
            shadows:     gl.getUniformLocation(this.program, "u_shadows"),
            vibrance:    gl.getUniformLocation(this.program, "u_vibrance"),
            wheelLift:   gl.getUniformLocation(this.program, "u_wheelLift"),
            wheelGamma:  gl.getUniformLocation(this.program, "u_wheelGamma"),
            wheelGain:   gl.getUniformLocation(this.program, "u_wheelGain"),
            wheelOffset: gl.getUniformLocation(this.program, "u_wheelOffset"),
            selHue:     gl.getUniformLocation(this.program, "u_selHue"),
            selSat:     gl.getUniformLocation(this.program, "u_selSat"),
            selLum:     gl.getUniformLocation(this.program, "u_selLum"),
            curveMaster: gl.getUniformLocation(this.program, "u_curveMaster"),
            curveRed: gl.getUniformLocation(this.program, "u_curveRed"),
            curveGreen: gl.getUniformLocation(this.program, "u_curveGreen"),
            curveBlue: gl.getUniformLocation(this.program, "u_curveBlue"),
            // Virtual-multicam crop uniforms
            cropOffset: gl.getUniformLocation(this.program, "u_cropOffset"),
            cropSize:   gl.getUniformLocation(this.program, "u_cropSize"),
            // Aspect-fit + user transform
            fitScale:   gl.getUniformLocation(this.program, "u_fitScale"),
            userScale:  gl.getUniformLocation(this.program, "u_userScale"),
            userOffset: gl.getUniformLocation(this.program, "u_userOffset"),
        };

        // Default crop = full frame
        this.cropParams = { x: 0, y: 0, w: 1, h: 1 };

        // Default fit = fill (identity). Replaced the moment source dimensions
        // are known — see setSourceAspect(). Identity here means a source whose
        // aspect matches the frame renders exactly as before this change.
        this.fitScale   = { x: 1, y: 1 };
        this.userScale  = { x: 1, y: 1 };
        this.userOffset = { x: 0, y: 0 };
        this._sourceAspect = null;

        // Setup Buffers (Quad)
        this.positionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
        // Full screen quad currently (Clip space -1 to 1)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
            -1, -1,
            1, -1,
            -1, 1,
            -1, 1,
            1, -1,
            1, 1,
        ]), gl.STATIC_DRAW);

        this.texCoordBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer);
        // Texture coords (0 to 1), flipped Y usually for video?
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
            0, 1,
            1, 1,
            0, 0,
            0, 0,
            1, 1,
            1, 0,
        ]), gl.STATIC_DRAW);

        // Texture Object
        this.texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }

    createShader(gl, type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            console.error(gl.getShaderInfoLog(shader));
            gl.deleteShader(shader);
            return null;
        }
        return shader;
    }

    createProgram(gl, vs, fs) {
        const program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            console.error(gl.getProgramInfoLog(program));
            return null;
        }
        return program;
    }

    // --- Public API ---

    resize(width, height) {
        if (!this.canvas) return;
        this.canvas.width = width;
        this.canvas.height = height;
        this.gl.viewport(0, 0, width, height);
        // The frame aspect just changed, so the contain-fit is stale.
        this._recomputeFit();
    }

    setQuality(quality) {
        if (!this.worker) return;
        console.log(`[PlaybackEngine] Setting Quality to: ${quality}`);
        this.worker.postMessage({ type: 'SET_QUALITY', payload: { quality } });
    }

    clearCanvas() {
        if (!this.gl) return;
        this.gl.clearColor(0, 0, 0, 1);
        this.gl.clear(this.gl.COLOR_BUFFER_BIT);
        this.currentUrl = null; // Clear cached URL so resume works correctly
    }

    // === STATE MACHINE HELPERS ===

    get state() {
        return this._state;
    }

    setState(newState) {
        if (this._state === newState) return;
        const prevState = this._state;
        this._state = newState;
        console.log(`[PlaybackEngine] State: ${prevState} -> ${newState}`);
        this.onStateChange(newState, prevState);
    }

    /**
     * Get buffer statistics for UI/debug overlay
     */
    getBufferStats() {
        // Audio queue estimate: Each chunk is ~23ms at 48kHz/1024 samples
        // More accurate: sum durations
        const audioBufferMs = this.audioQueue.reduce((sum, chunk) => sum + (chunk.duration * 1000 || 0), 0);
        const videoFramesQueued = this.buffer.size;

        return {
            audioBufferMs,
            videoFramesQueued,
            state: this._state,
            clockTime: this.clock.getCurrentTime(),
            isPlaying: this.clock.isPlaying
        };
    }

    /**
     * Check if preload conditions are met
     */
    isPreloadComplete() {
        const stats = this.getBufferStats();
        return stats.audioBufferMs >= PRELOAD_AUDIO_MS && stats.videoFramesQueued >= PRELOAD_VIDEO_FRAMES;
    }

    /**
     * Start playback with proper preload gating.
     * If buffers are not ready, transitions to PRELOADING and waits.
     * @param {string} url - Optional media URL
     */
    async play(url) {
        if (url) {
            // Only reset _metadataEmitted when loading a genuinely different URL.
            // play() is called every tick (60fps) from the VideoPlayer useEffect because
            // currentTime is in its dependency array.  Resetting the flag here (before the
            // PLAYING guard) caused onMetadata → resize() → canvas.width = X to fire on
            // every incoming frame, clearing the WebGL canvas each tick and producing
            // black flashes between frames (the "quality degrades on play" bug).
            if (url !== this.currentUrl) {
                this._metadataEmitted = false; // Only reset for a genuinely new URL
            }
            this.currentUrl = url;
        }
        const targetUrl = url || this.currentUrl;

        // Guard: no URL available → nothing to play
        if (!targetUrl) {
            console.warn('[PlaybackEngine] play() called without URL and no currentUrl cached. Ignoring.');
            return;
        }

        // Ensure Audio is Initialized (User Interaction Context)
        if (!this.audioInitialized) {
            try {
                await this.initAudio();
            } catch (e) {
                console.error('[PlaybackEngine] Audio init failed:', e);
                this.setState(PlaybackState.ERROR);
                this.onError({ type: 'audio_blocked', message: 'Audio initialization blocked. Click to enable.' });
                return;
            }
        }

        // Resume audio context (required for user gesture)
        if (this.clock.audioCtx.state === 'suspended') {
            await this.clock.audioCtx.resume(); // ← attendre AVANT clock.play()
        }

        // If already playing, do nothing
        if (this._state === PlaybackState.PLAYING) return;

        // If already preloading this URL, don't stack a second preload loop — just wait
        if (this._state === PlaybackState.PRELOADING) return;

        // Generation stamp: pause() increments this, so any preload started before
        // a pause() call will see the mismatch and bail without starting playback.
        const myGeneration = ++this._playGeneration;

        // If we have a new URL or buffers are empty, go to PRELOADING
        const needsPreload = !this.isPreloadComplete();

        if (needsPreload) {
            this.setState(PlaybackState.PRELOADING);
            console.log('[PlaybackEngine] Preloading buffers...');

            // Reset per-attempt: only messages received for THIS load attempt count.
            this._workerEverResponded = false;

            // Start decoding
            this.worker.postMessage({
                type: 'START_GENERATING',
                payload: { startTime: this.mapTimelineTimeToSource(this.clock.getCurrentTime()), url: targetUrl }
            });

            // Wait for preload with timeout
            const preloadTimeout = 5000; // 5 seconds max
            const startTime = Date.now();

            const timedOutWithNoResponse = await new Promise((resolve) => {
                const checkPreload = () => {
                    // Bail immediately if a newer play()/pause() call superseded us
                    if (myGeneration !== this._playGeneration || this.isDestroyed) {
                        resolve(false);
                        return;
                    }
                    if (this.isPreloadComplete()) {
                        resolve(false);
                    } else if (Date.now() - startTime > preloadTimeout) {
                        // Zero messages of ANY kind (not even a LOG line) after 5s means
                        // the worker itself almost certainly never booted — module Worker
                        // construction/import failures on some WebKit/iOS builds don't
                        // reliably fire worker.onerror, so this timeout is the only signal
                        // we get. A worker that HAS been talking to us (partial buffer,
                        // still filling) is a different, legitimate case — keep the old
                        // "start anyway" leniency for that one.
                        resolve(!this._workerEverResponded);
                    } else {
                        setTimeout(checkPreload, 50);
                    }
                };
                checkPreload();
            });

            // If we were superseded (pause() was called, or a new play() arrived), abort
            if (myGeneration !== this._playGeneration || this.isDestroyed) return;

            if (timedOutWithNoResponse) {
                console.error('[PlaybackEngine] Worker never responded — pipeline failed to start');
                this.setState(PlaybackState.ERROR);
                this.onError({
                    type: 'worker_unresponsive',
                    message: 'Video pipeline failed to start on this device/browser (no response from decoder worker).',
                });
                return;
            }

            if (!this.isPreloadComplete()) {
                console.warn('[PlaybackEngine] Preload timeout, starting anyway with partial buffer');
            }

            this.setState(PlaybackState.READY);
        }

        // Final generation check before committing to PLAYING
        if (myGeneration !== this._playGeneration || this.isDestroyed) return;

        // Now start playback
        this.setState(PlaybackState.PLAYING);
        await this.clock.play(); // maintenant l'ancre sera correcte
        this.startLoop();
        console.log('[PlaybackEngine] Playing from', this.clock.getCurrentTime().toFixed(2) + 's');
    }

    pause() {
        // Also abort a PRELOADING state: increment generation so the preload await exits
        if (this._state !== PlaybackState.PLAYING && this._state !== PlaybackState.PRELOADING) return;

        this._playGeneration++; // Signals any in-flight play() preload to abort
        this.setState(PlaybackState.PAUSED);
        this.clock.pause();
        this.stopLoop();
        this.worker.postMessage({ type: 'STOP' });
    }

    /**
     * Loads a URL into the worker without starting the clock/loop.
     * Useful for updating state when paused (e.g. Undo/Redo/Clip Swap).
     */
    load(url) {
        if (!url || url === this.currentUrl) return;
        this.currentUrl = url;
        this._metadataEmitted = false; // Reset so onMetadata fires for new media

        console.log('[PlaybackEngine] Loading URL (Paused):', url);
        // We use START_GENERATING to serve the frame at current time, 
        // but we keep the clock paused and don't start the RAF loop.
        this.worker.postMessage({
            type: 'START_GENERATING',
            payload: { startTime: this.mapTimelineTimeToSource(this.clock.getCurrentTime()), url }
        });
    }

    seek(time) {
        this.stopAudio(); // Clear pending audio
        this.clock.seek(time);

        // On seek, we must flush the buffer because old frames are invalid
        this.buffer.clear((frame) => {
            if (frame.close) frame.close(); // WebCodecs cleanup
        });
        this.audioQueue = []; // Clear pending audio chunks

        // Signal Producer (Worker) to seek
        this.worker.postMessage({ type: 'SEEK', payload: { time: this.mapTimelineTimeToSource(time) } });
        console.log(`[PlaybackEngine] Seeked to ${time}, Buffer flushed.`);
    }

    setTimelineRetimeMap(map) {
        this.timelineRetimeMap = map || null;
        if (this.currentUrl) this.seek(this.clock.getCurrentTime());
    }

    mapTimelineTimeToSource(time) {
        return mapTimelineTimeToSource(this.timelineRetimeMap, time);
    }

    // New Color API
    setGrading(params) {
        // params: { brightness, contrast, saturate, hueRotate, selective: { reds: {h,s,l}, ... } }
        if (!params) return;

        const readValue = (value, fallback) => {
            if (value == null || value === '') return fallback;
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : fallback;
        };
        const readPercent = value => Math.max(0, Math.min(200, readValue(value, 100)));

        // Global
        // Zero is a valid authored value (black, no contrast, or grayscale),
        // so use nullish/finite defaults rather than `value || default`.
        // Keep preview limits identical to color_grade's export compiler.
        this.gradingParams.brightness = readPercent(params.brightness) / 100.0;
        this.gradingParams.contrast = readPercent(params.contrast) / 100.0;
        this.gradingParams.saturation = readPercent(params.saturate ?? params.saturation) / 100.0;
        this.gradingParams.hueRotate = Math.max(-180, Math.min(180, readValue(params.hueRotate, 0)));

        // Selective
        // Map keys to index: Red:0, Yellow:1, Green:2, Cyan:3, Blue:4, Magenta:5
        const ranges = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'];

        const selHue = new Float32Array(6);
        const selSat = new Float32Array(6);
        const selLum = new Float32Array(6);

        // Always reset or overwrite. 
        // Logic: new Float32Array is all zeros (Defaults).
        // If params.selective exists, we fill it. If not, it stays zeros (Clean Reset).
        if (params.selective) {
            ranges.forEach((key, idx) => {
                const p = params.selective[key];
                if (p) {
                    selHue[idx] = readValue(p.hue ?? p.h, 0) / 360.0;
                    selSat[idx] = readValue(p.sat ?? p.s, 0) / 100.0;
                    selLum[idx] = readValue(p.lum ?? p.l, 0) / 100.0;
                }
            });
        }

        this.gradingParams.selectiveHue = selHue;
        this.gradingParams.selectiveSat = selSat;
        this.gradingParams.selectiveLum = selLum;

        const curves = params.curves || {};
        this.gradingParams.curveMaster = sampleColorCurve(curves.master);
        this.gradingParams.curveRed = sampleColorCurve(curves.red);
        this.gradingParams.curveGreen = sampleColorCurve(curves.green);
        this.gradingParams.curveBlue = sampleColorCurve(curves.blue);

        // Extended Tone & Balance
        const readClamp = (value, min, max, fallback = 0) => {
            const v = readValue(value, fallback);
            return Math.max(min, Math.min(max, v));
        };
        this.gradingParams.temperature = readClamp(params.temperature, -100, 100, 0) / 100.0;
        this.gradingParams.tint = readClamp(params.tint, -100, 100, 0) / 100.0;
        this.gradingParams.exposure = readClamp(params.exposure, -100, 100, 0) / 100.0;
        this.gradingParams.highlights = readClamp(params.highlights, -100, 100, 0) / 100.0;
        this.gradingParams.shadows = readClamp(params.shadows, -100, 100, 0) / 100.0;
        this.gradingParams.vibrance = readClamp(params.vibrance, -100, 100, 0) / 100.0;

        // Color Wheels conversion (puck coords x,y in range -46..46, level in -100..100)
        const parseWheel = (wheel) => {
            if (!wheel) return [0, 0, 0, 0];
            const x = readValue(wheel.x, 0) / 46.0;
            const y = readValue(wheel.y, 0) / 46.0;
            const lvl = readClamp(wheel.level, -100, 100, 0) / 100.0;
            const dist = Math.hypot(x, y);
            if (dist < 1e-4) return [0, 0, 0, lvl];
            const normDist = Math.min(1, dist);
            const angle = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
            const rad = angle * Math.PI / 180;
            const r = Math.cos(rad) * normDist;
            const g = Math.cos(rad - 2 * Math.PI / 3) * normDist;
            const b = Math.cos(rad - 4 * Math.PI / 3) * normDist;
            return [r, g, b, lvl];
        };

        if (params.wheels) {
            this.gradingParams.wheelLift = parseWheel(params.wheels.lift);
            this.gradingParams.wheelGamma = parseWheel(params.wheels.gamma);
            this.gradingParams.wheelGain = parseWheel(params.wheels.gain);
            this.gradingParams.wheelOffset = parseWheel(params.wheels.offset);
        } else {
            this.gradingParams.wheelLift = [0, 0, 0, 0];
            this.gradingParams.wheelGamma = [0, 0, 0, 0];
            this.gradingParams.wheelGain = [0, 0, 0, 0];
            this.gradingParams.wheelOffset = [0, 0, 0, 0];
        }
    }

    // Deprecated but compatible
    setFilter(filter) {
        // ...
        console.warn("[PlaybackEngine] setFilter is deprecated for WebGL engine. Use setGrading.");
    }

    registerScopeListener(callback) {
        this.scopeListener = callback;
    }

    unregisterScopeListener() {
        this.scopeListener = null;
    }

    setMasterVolume(value) {
        if (this.gainNode) {
            // value 0.0 to 2.0+
            this.gainNode.gain.value = value;
        }
    }

    /**
     * Set the UV crop region for the current frame.
     * Used by the virtual-multicam feature to simulate close shots by cropping
     * to the left or right half of the video texture.
     *
     * @param {number} x - Left edge of crop region in UV space [0,1]
     * @param {number} y - Top edge of crop region in UV space  [0,1]
     * @param {number} w - Width of crop region in UV space     [0,1]
     * @param {number} h - Height of crop region in UV space    [0,1]
     *
     * Full frame: setCrop(0, 0, 1, 1)  (default)
     * Left 60%:   setCrop(0, 0, 0.6, 1)
     * Right 60%:  setCrop(0.4, 0, 0.6, 1)
     */
    setCrop(x = 0, y = 0, w = 1, h = 1) {
        this.cropParams = { x, y, w, h };
        // The visible aspect changes when a crop narrows the sampled region, so
        // the fit has to be recomputed — otherwise a cropped multicam angle
        // would be letterboxed for its UNCROPPED shape. See R16 on composing
        // crop with scale rather than applying them independently.
        this._recomputeFit();
    }

    /**
     * Tell the engine the source's natural pixel dimensions.
     * Called when video metadata arrives, and whenever the active clip changes.
     */
    setSourceAspect(width, height) {
        this._sourceAspect = (width > 0 && height > 0) ? (width / height) : null;
        this._recomputeFit();
    }

    /**
     * User resize / reposition of the source inside the output frame.
     * scale 1 = fitted (letterboxed); >1 zooms in past the frame edges.
     * offset is in NDC, so (0,0) is centred and (1,0) is one half-frame right.
     */
    setUserTransform({ scale = 1, offsetX = 0, offsetY = 0 } = {}) {
        const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
        this.userScale  = { x: s, y: s };
        this.userOffset = {
            x: Number.isFinite(offsetX) ? offsetX : 0,
            y: Number.isFinite(offsetY) ? offsetY : 0,
        };
    }

    /** Recompute the contain-fit from the current source aspect, crop and buffer. */
    _recomputeFit() {
        const bufW = this.canvas?.width  || 0;
        const bufH = this.canvas?.height || 0;
        this.fitScale = computeContainFit({
            sourceAspect: this._sourceAspect,
            cropW: this.cropParams?.w ?? 1,
            cropH: this.cropParams?.h ?? 1,
            frameWidth:  bufW,
            frameHeight: bufH,
        });
    }

    // === EFFECTS API ===

    /**
     * Get the effects pipeline for external manipulation
     */
    getEffectsPipeline() {
        return this.effectsPipeline;
    }

    /**
     * Get the effects renderer
     */
    getEffectsRenderer() {
        return this.effectsRenderer;
    }

    /**
     * Add an effect to a placement
     * @param {object} effectConfig - Effect configuration
     */
    addEffect(effectConfig) {
        if (!this.effectsPipeline) return null;
        return this.effectsPipeline.addEffect(effectConfig);
    }

    /**
     * Remove an effect
     * @param {string} effectId - Effect ID to remove
     */
    removeEffect(effectId) {
        if (!this.effectsPipeline) return false;
        return this.effectsPipeline.removeEffect(effectId);
    }

    /**
     * Update active placements for effect rendering
     * Called by TimelineStateManager when placements change
     * @param {object[]} placements - Active placement objects
     */
    setActivePlacements(placements) {
        this.activePlacements = placements || [];
    }

    /**
     * Identify the clip represented by decoded frames so placement effects
     * from unrelated layers are not applied to its texture.
     */
    setEffectSourceClipId(clipId) {
        const nextClipId = clipId || null;
        if (nextClipId !== this.effectSourceClipId) this._lastRenderedTimestamp = null;
        this.effectSourceClipId = nextClipId;
    }

    /**
     * Route shader-backed footage effects through the same graph as timeline
     * effects. CSS remains responsible for effects without a matching shader;
     * mapped effects use their actual preview algorithms.
     */
    setClipEffects(clipId, effects = [], placement = {}, effectGraph = null) {
        if (!this.effectsPipeline) return false;
        const graphPayload = createGpuClipEffectGraph(clipId, effectGraph, effects, placement);
        const configs = createGpuClipEffectConfigs(clipId, effects, placement);
        const signature = JSON.stringify({ clipId, configs, graphPayload, startTime: placement.startTime, duration: placement.duration });
        if (signature === this.clipEffectSignature) return true;

        for (const effectId of this.clipEffectIds) this.effectsPipeline.removeEffect(effectId);
        this.clipEffectIds = [];
        this.clipEffectSignature = signature;
        const hasPreviewEffects = graphPayload?.nodes?.length || configs.length;
        this.clipEffectTargetId = hasPreviewEffects ? clipId : null;
        this.clipEffectPlacement = hasPreviewEffects ? {
            id: clipId,
            clipId,
            startTime: Number(placement.startTime) || 0,
            duration: Math.max(0, Number(placement.duration) || 0),
        } : null;

        if (graphPayload?.nodes?.length) {
            const graph = this.effectsPipeline.replaceTargetGraph(clipId, graphPayload);
            this.clipEffectIds = graph ? [...graph.nodes.keys()] : [];
            return true;
        }

        // Clear a graph installed by the prior active clip before rebuilding a
        // normal stack. This avoids stale branch nodes surviving clip changes.
        this.effectsPipeline.replaceTargetGraph(clipId, null);

        for (const config of configs) {
            const effect = this.effectsPipeline.addEffect(config);
            this.clipEffectIds.push(effect.id);
        }
        return true;
    }

    supportsClipEffectPreview() {
        return Boolean(this.effectsEnabled && this.effectsPipeline && this.effectsRenderer);
    }

    getSupportedClipEffectTypes() {
        return this.gpuEffectEngine?.getSupportedEffects?.() || [];
    }

    /**
     * Enable/disable effects processing
     */
    setEffectsEnabled(enabled) {
        this.effectsEnabled = enabled;
        if (!enabled && this._effectPreviewFailed) {
            this._effectPreviewFailed = false;
            this.onWarning({ type: 'gpu_effect_preview_recovered', recoverable: true });
        }
        if (enabled && !this.effectsPipeline) {
            this.initEffectsEngine();
        }
    }

    /**
     * Get effect processing metrics
     */
    getEffectsMetrics() {
        return this.effectsRenderer?.getMetrics() || null;
    }

    // --- Frame Ingestion (Producer Interface) ---

    /**
     * Request that the very next incoming frame is rendered immediately,
     * even while the clock is paused. Useful after crop or grading changes
     * so the paused preview reflects the new visual parameters right away.
     * Pair with engine.seek(time) to request a fresh frame from the worker.
     */
    renderOnce() {
        this._wantOneRender = true;
    }

    handleWorkerMessage(e) {
        this._workerEverResponded = true;
        const { type, payload } = e.data;
        if (type === 'LOG') {
            // The worker overrides its own console.log/error to postMessage
            // here instead (Worker-context console output doesn't otherwise
            // reach the page's devtools console the same way). This handler
            // used to only recognize NEW_FRAME/AUDIO_DATA, so every one of
            // those messages — including every decoder/demuxer error — was
            // silently dropped, never printed anywhere. Forward it to the
            // real console so worker-side failures are actually visible.
            const fn = payload?.level === 'error' ? console.error : console.log;
            fn(`[Worker]`, payload?.msg, payload?.data ?? '');
            return;
        }
        if (type === 'PIPELINE_ERROR') {
            console.error('[PlaybackEngine] Pipeline error:', payload?.stage, payload?.message);
            this.setState(PlaybackState.ERROR);
            this.onError({ type: payload?.stage || 'pipeline', message: payload?.message || 'Playback failed' });
            return;
        }
        if (type === 'NEW_FRAME') {
            // Fire onMetadata once when we get the first frame with dimensions
            if (!this._metadataEmitted && payload.width && payload.height) {
                this._metadataEmitted = true;
                this.onMetadata(payload.width, payload.height);
            }
            this.pushFrame(payload.data, payload.timestamp);
            // If a one-shot render was requested (e.g. after crop change while paused),
            // render the frame immediately without waiting for the RAF loop.
            if (this._wantOneRender) {
                this._wantOneRender = false;
                const candidate = this.buffer.peek();
                if (candidate) {
                    this.render(candidate);
                    const consumed = this.buffer.pop();
                    if (consumed?.data?.close) consumed.data.close();
                }
            }
        } else if (type === 'AUDIO_DATA') {
            // Forward Waveform Data if present
            if (payload.peaks && this.onWaveformUpdate) {
                // this.onWaveformUpdate(payload.peaks, payload.timestamp, payload.duration);
            }

            // QUEUE AUDIO FOR STREAMING (Flow Control)
            if (payload.buffers && payload.buffers.length > 0) {
                const rawStart = Number(payload.timestamp) || 0;
                const rawDuration = Math.max(0, Number(payload.duration) || 0);
                const map = this.timelineRetimeMap;
                const sourceStart = Math.max(rawStart, map?.sourceOffset ?? rawStart);
                const sourceEnd = Math.min(rawStart + rawDuration,
                    map?.segments?.length ? map.segments[map.segments.length - 1].sourceEnd : rawStart + rawDuration);
                if (sourceEnd <= sourceStart) return;
                const sampleData = resampleMonoPcm(
                    payload.buffers[0], payload.sampleRate, this.clock.audioCtx.sampleRate
                );
                const durationScale = rawDuration > 0 ? sampleData.length / rawDuration : 0;
                const sourceIntervals = mapSourceIntervalToTimelineSegments(map, sourceStart, sourceEnd);
                for (const interval of sourceIntervals) {
                    const startSample = Math.max(0, Math.min(sampleData.length,
                        Math.round((interval.sourceStart - rawStart) * durationScale)));
                    const endSample = Math.max(startSample, Math.min(sampleData.length,
                        Math.round((interval.sourceEnd - rawStart) * durationScale)));
                    if (endSample <= startSample) continue;
                    this.audioQueue.push({
                        trackId: 'video_main',
                        data: sampleData.slice(startSample, endSample),
                        timestamp: interval.timelineStart,
                        duration: Math.max(0, interval.timelineEnd - interval.timelineStart),
                    });
                }
            }
        }
    }

    // Initialize Audio Context & Worklet
    async initAudio() {
        if (this.audioInitialized) return;

        // Ensure Context is Running (User Gesture Requirement)
        if (this.clock.audioCtx.state === 'suspended') {
            try {
                // DON'T resume here, wait for explicit call. 
                // Just warn.
                console.log('[PlaybackEngine] AudioContext suspended. Call resumeAudio() on user gesture.');
            } catch (e) {
                console.error(e);
            }
        }

        try {
            await this.clock.audioCtx.audioWorklet.addModule('/AudioProcessor.js');

            // Check if we were destroyed while waiting
            if (this.isDestroyed || this.clock.audioCtx.state === 'closed') {
                if (this.isDestroyed) {
                    console.log('[PlaybackEngine] AudioWorklet init aborted (Engine destroyed)');
                } else {
                    console.warn('[PlaybackEngine] AudioContext closed during init. Aborting Worklet creation.');
                }
                return;
            }

            this.audioNode = new AudioWorkletNode(this.clock.audioCtx, 'vp-audio-processor');
            this.audioNode.port.onmessage = this.handleAudioMessage.bind(this);
            this.audioNode.connect(this.gainNode);
            console.log('[PlaybackEngine] AudioWorklet Initialized');
            this.audioInitialized = true;

            // Re-sync any tracks that were loaded while audio was down
            this.decodedTracks.forEach((track, trackId) => {
                this.audioNode.port.postMessage({
                    type: 'INIT_TRACK',
                    payload: { trackId, bufferSize: 48000 * 5 }
                });
            });

        } catch (e) {
            if (this.clock.audioCtx.state === 'closed') {
                console.warn('[PlaybackEngine] AudioContext closed. Ignoring init error.');
            } else {
                console.error('[PlaybackEngine] Failed to load AudioWorklet:', e);
            }
        }
    }

    // Call this on "Play" button click
    async resumeAudio() {
        if (this.clock.audioCtx.state === 'suspended') {
            await this.clock.audioCtx.resume();
            console.log('[PlaybackEngine] AudioContext Resumed');
        }
        if (!this.audioInitialized) {
            await this.initAudio();
        }
    }

    handleAudioMessage(e) {
        const { type, payload } = e.data;
        if (type === 'VOLUME_LEVELS') {
            this.onAudioLevels(payload);
        }
    }

    // --- Audio Loader (Thread A) ---

    async loadAudioTrack(trackId, url) {
        if (!url || this.decodedTracks.has(trackId)) return;

        try {
            console.log(`[PlaybackEngine] Decoding Track ${trackId}`);

            const response = await fetch(url);
            const arrayBuffer = await response.arrayBuffer();
            const audioBuffer = await this.clock.audioCtx.decodeAudioData(arrayBuffer);

            // Store for streaming
            this.decodedTracks.set(trackId, {
                buffer: audioBuffer,
                playHead: 0, // Where we are in the source file
                lastScheduleTime: -1 // Last timeline time we pushed data for
            });

            // Extract Waveforms for Audio Tracks (Since they use Web Audio Decode, not VideoWorker)
            // We can do it here directly!
            // 256 samples per peak?
            const channel = audioBuffer.getChannelData(0);
            const SAMPLES_PER_PEAK = 256;
            const peakCount = Math.ceil(channel.length / SAMPLES_PER_PEAK);
            const peaks = new Float32Array(peakCount);

            for (let i = 0; i < peakCount; i++) {
                let max = 0;
                const start = i * SAMPLES_PER_PEAK;
                const end = Math.min(start + SAMPLES_PER_PEAK, channel.length);
                for (let j = start; j < end; j++) {
                    const abs = Math.abs(channel[j]);
                    if (abs > max) max = abs;
                }
                peaks[i] = max;
            }

            // Send to Subscriber immediately
            if (this.onWaveformUpdate) {
                // How do we match TrackId to AssetId?
                // The Caller (UI) knows. We pass TrackId.
                this.onWaveformUpdate(peaks, 0, audioBuffer.duration, trackId);
            }


            // Init in Worklet
            if (this.audioNode) {
                this.audioNode.port.postMessage({
                    type: 'INIT_TRACK',
                    payload: { trackId, bufferSize: 48000 * 5 } // 5s Buffer
                });
            }

            console.log(`[PlaybackEngine] Ready ${trackId}: ${audioBuffer.duration.toFixed(2)}s`);

        } catch (e) {
            console.error(`[PlaybackEngine] Decode Error ${trackId}:`, e);
        }
    }

    setTrackVolume(trackId, volume) {
        if (this.audioNode) {
            this.audioNode.port.postMessage({ type: 'SET_VOLUME', payload: { trackId, volume } });
        }
    }

    setMute(trackId, muted) {
        if (this.audioNode) {
            this.audioNode.port.postMessage({ type: 'SET_MUTE', payload: { trackId, muted } });
        }
    }

    setSolo(trackId, solo) {
        if (this.audioNode) {
            this.audioNode.port.postMessage({ type: 'SET_SOLO', payload: { trackId, solo } });
        }
    }

    // --- Audio Scheduler (The Feeder) ---
    // Called every frame (60fps) to keep Worklet buffers full
    // --- Audio Scheduler (The Feeder) ---
    updateTrackMetadata(tracks) {
        this.tracksMetadata = tracks;
    }

    // Called every frame (60fps) to keep Worklet buffers full AND update parameters
    feedAudio(masterTime) {
        if (!this.audioNode) return;

        const videoRate = mapTimelineTimeToRate(this.timelineRetimeMap, masterTime);
        this.audioNode.port.postMessage({
            type: 'SET_PLAYBACK_RATE',
            payload: {
                trackId: 'video_main',
                rate: videoRate,
                maintainPitch: this.timelineRetimeMap?.maintainPitch !== false,
            },
        });

        // --- 1. Stream Cached Audio Chunks (Flow Control) ---
        // Feed queue -> Worklet (Keep ~2s buffered)
        // Worklet Buffer is 5s. We keep it topped up but not overflowing.
        // We don't have backpressure signal from Worklet yet, so we assume:
        // If chunk.timestamp is > masterTime + 5s, HOLD.
        // If chunk.timestamp < masterTime - 1s, DROP (too late).

        // Auto-init track if needed
        if (!this.videoTrackInitialized && this.audioQueue.length > 0) {
            this.audioNode.port.postMessage({
                type: 'INIT_TRACK',
                payload: { trackId: 'video_main', bufferSize: 48000 * 10 } // Increase to 10s buffer
            });
            this.videoTrackInitialized = true;
        }

        const MAX_AHEAD = 3.0; // 3 Seconds ahead max
        const DROP_BEHIND = 1.0; // 1 Second behind

        // Process Queue
        // We can consume multiple chunks per frame if needed
        let chunksProcessed = 0;

        while (this.audioQueue.length > 0 && chunksProcessed < 5) { // Limit 5 chunks/frame to avoid blocking
            const chunk = this.audioQueue[0]; // Peek

            if (chunk.timestamp < masterTime - DROP_BEHIND) {
                // Drop old data
                this.audioQueue.shift();
                // console.warn("Dropped old audio chunk", chunk.timestamp);
                continue;
            }

            if (chunk.timestamp > masterTime + MAX_AHEAD) {
                // Too far ahead, wait.
                break;
            }

            // Valid Window: Send to Worklet
            this.audioNode.port.postMessage({
                type: 'PUSH_DATA',
                payload: {
                    trackId: chunk.trackId,
                    data: chunk.data
                }
            }); // Note: Cloning data here if not transferring. 
            // If we transferred in handleWorkerMessage, we can't use it here. 
            // I removed transfer in handleWorkerMessage logic above implicitly by not using [transfer]. 
            // So we clone. It's safer for Queue.

            this.audioQueue.shift();
            chunksProcessed++;
        }


        if (this.tracksMetadata) {
            this.tracksMetadata.forEach(track => {
                if (track.type !== 'audio' && track.type !== 'video') return;

                track.clips.forEach(clip => {
                    let gain = 0;
                    let denoise = false;
                    let enhance = false;

                    if (masterTime >= clip.start && masterTime < clip.start + clip.duration) {
                        const relativeTime = masterTime - clip.start;
                        const duration = clip.duration;

                        gain = 1.0;
                        // Fade In
                        if (clip.fadeIn > 0 && relativeTime < clip.fadeIn) {
                            gain = relativeTime / clip.fadeIn;
                        }
                        // Fade Out
                        else if (clip.fadeOut > 0 && relativeTime > (duration - clip.fadeOut)) {
                            gain = (duration - relativeTime) / clip.fadeOut;
                        }

                        gain *= (clip.volume !== undefined ? clip.volume : 1.0);
                        denoise = !!clip.denoise;
                        enhance = !!clip.enhance;
                    }

                    const cacheKey = `gain-${clip.id}`;
                    if (this.paramCache[cacheKey] !== gain) {
                        this.audioNode.port.postMessage({ type: 'SET_CLIP_GAIN', payload: { trackId: clip.id, gain } });
                        this.paramCache[cacheKey] = gain;
                    }

                    const effectKey = `fx-${clip.id}`;
                    const effectHash = `${denoise}-${enhance}`;
                    if (this.paramCache[effectKey] !== effectHash) {
                        this.audioNode.port.postMessage({ type: 'SET_EFFECTS', payload: { trackId: clip.id, denoise, enhance } });
                        this.paramCache[effectKey] = effectHash;
                    }
                });
            });
        }

        this.decodedTracks.forEach((track, trackId) => {
            // Determine where we are in the source
            // Simple logic: Assume Clip Start = 0 for now (or pass offsets later)
            // If MasterTime = 10s, and Clip starts at 5s, we need FileTime 5s.
            // For MVP Step 1: Assume Track starts at 0.0.

            // Re-sync PlayHead if we seeked (detected by gap)
            if (Math.abs(track.lastScheduleTime - masterTime) > 0.5) {
                // Seek detected or start
                track.playHead = masterTime * track.buffer.sampleRate;
            }

            // Check if we need to push data
            const bufferedTime = (track.playHead / track.buffer.sampleRate);
            if (bufferedTime < masterTime + LOOKAHEAD) {
                // Push data until we fill lookahead or EOF

                const pushLimit = (masterTime + LOOKAHEAD) * track.buffer.sampleRate;
                let currentPtr = Math.floor(track.playHead);
                const endPtr = Math.min(Math.floor(pushLimit), track.buffer.length);

                if (currentPtr < endPtr) {
                    // Extract Chunk
                    // Mono for now (Channel 0)
                    const rawData = track.buffer.getChannelData(0);
                    const chunk = rawData.subarray(currentPtr, endPtr);

                    this.audioNode.port.postMessage({
                        type: 'PUSH_DATA',
                        payload: { trackId, data: chunk }
                    }, [chunk.buffer]); // Transferable for perf? Be careful if sharing buffer view.
                    // Subarray shares buffer. Copying might be safer for Transfer, or just postMessage (copy).
                    // Float32Array slice() makes a copy. subarray() shares.
                    // We can just postMessage(chunk). Browser handles structure clone (copy).

                    track.playHead = endPtr;
                    track.lastScheduleTime = bufferedTime;
                }
            }

            track.lastScheduleTime = masterTime; // Keep tracking
        });
    }

    stopAudio() {
        if (this.audioNode) {
            this.audioNode.port.postMessage({ type: 'CLEAR_BUFFERS' });
        }
    }

    // Legacy Stub
    scheduleAudio(payload) { }

    /**
     * Called by the Decoder/Worker when a frame is ready.
     * @param {VideoFrame|ImageBitmap} frame
     * @param {number} timestamp
     */
    pushFrame(frame, timestamp) {
        const segments = this.timelineRetimeMap?.segments;
        if (segments?.length && (timestamp < this.timelineRetimeMap.sourceOffset - 0.1
            || timestamp > segments[segments.length - 1].sourceEnd + 0.1)) {
            frame?.close?.();
            return;
        }
        const item = { data: frame, timestamp: mapSourceTimeToTimeline(this.timelineRetimeMap, timestamp) };

        // Push to buffer
        const success = this.buffer.push(item);

        if (!success) {
            // Buffer full means we are decoding faster than playback. Dropping is safe.
            // console.debug("[PlaybackEngine] Buffer Full! Dropping frame.");
            if (frame.close) frame.close();
            return;
        }

        // --- Live Scrubbing Logic ---
        // If we are paused, we likely want to see this frame immediately (it's result of a seek)
        if (!this.clock.isPlaying) {
            // We just received a frame while paused. Render it!
            // Check if it's the frame we expect? (drift tolerance check might skip it if buffer has old junk,
            // but we cleared buffer on seek so this should be fresh)
            this.render(item); // Render immediately

            // Consume it so it doesn't rot?
            // Ideally we stay on this frame until play resumes.
            // But if we pop it, `loop` won't find it when play resumes.
            // WebGL texture is updated by `render`, so we could pop it.
            // Actually, let's Pop it so we don't overflow buffer if user scrubs 100 times quickly.
            const consumed = this.buffer.pop();
            if (consumed.data.close) consumed.data.close();
        }
    }

    // --- Render Loop (Consumer) ---

    startLoop() {
        if (this.rafId) return; // évite le double démarrage
        this.rafId = requestAnimationFrame(this._boundLoop);
    }

    stopLoop() {
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = null;
        }
    }

    loop() {
        // Schedule next tick (using pre-bound reference — avoids creating a new function at 60fps)
        this.rafId = requestAnimationFrame(this._boundLoop);

        if (!this.clock.isPlaying) return;

        const masterTime = this.clock.getCurrentTime();

        // 1. Notify external subscribers (e.g. UI scrubber) — throttled to ~12fps.
        // Canvas rendering continues at full 60fps; only the React store update is throttled
        // to prevent flooding Zustand with 60 state updates/second which would trigger
        // VideoPlayer re-renders at 60fps and saturate the main thread during user interaction.
        const now = performance.now();
        if (now - this._lastTickNotify >= 80) {
            this.onTick(masterTime);
            this._lastTickNotify = now;
        }

        // 2. Drift Correction & Frame Selection
        let candidate = this.buffer.peek();

        // 3. Feed Audio Ring Buffers (Keep them full)
        this.feedAudio(masterTime);

        // Skip frames that are too old (Drift Correction)
        while (candidate && candidate.timestamp < masterTime - this.driftTolerance) {
            console.debug(`[Drift] Dropping late frame: ${candidate.timestamp.toFixed(3)}s (Master: ${masterTime.toFixed(3)}s)`);

            // Release logic
            const dropped = this.buffer.pop();
            if (dropped.data && dropped.data.close) dropped.data.close();

            candidate = this.buffer.peek();
        }

        // Render if valid candidate is found
        if (candidate) {
            // Simple logic: If frame is within visible window
            if (candidate.timestamp <= masterTime + 0.016) {
                this.render(candidate);

                // Consume
                const consumed = this.buffer.pop();
                if (consumed.data.close) consumed.data.close();
            } else {
                // Buffer is ahead (Good!). Wait for clock to catch up.
            }
        }
    }

    handleWebGLContextLost(event) {
        handleWebGLContextLost(this, event);
    }

    handleWebGLContextRestored() {
        void handleWebGLContextRestored(this);
    }

    async restoreWebGLContext() {
        if (!this.canvas || this.isDestroyed) throw new Error('Preview canvas is no longer available.');
        this.gl = this.canvas.getContext('webgl2', { alpha: false, preserveDrawingBuffer: true })
            || this.canvas.getContext('experimental-webgl', { alpha: false, preserveDrawingBuffer: true });
        if (!this.gl) throw new Error('The browser did not restore a WebGL context.');

        // All handles from the lost context are invalid. Recreate the base
        // compositor resources and replace only the GPU backend so effect
        // definitions and their current placements remain intact.
        this.initGL();
        if (this.effectsEnabled && this.effectsPipeline) {
            this.effectsPipeline.setGPUEngine(null);
            this.gpuEffectEngine = new GPUEffectEngine(this.gl);
            this.effectsPipeline.setGPUEngine(this.gpuEffectEngine);
            if (this.effectsRenderer) this.effectsRenderer.gl = this.gl;
        }
    }

    renderCurrentFrame() {
        if (this._lastRenderedTimestamp == null) return false;
        this.render({ reuseTexture: true, timestamp: this._lastRenderedTimestamp });
        return true;
    }

    render(frameItem) {
        if (!this.gl || this._webglContextLost || (!frameItem?.data && !frameItem?.reuseTexture)) return;

        const gl = this.gl;

        // Resize canvas if needed
        if (this.canvas.width !== this.canvas.clientWidth || this.canvas.height !== this.canvas.clientHeight) {
            // For now assume static resolution or handle resize externally
        }

        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);

        // Clear
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);

        gl.useProgram(this.program);

        // Bind Vertices
        gl.enableVertexAttribArray(this.loc.position);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
        gl.vertexAttribPointer(this.loc.position, 2, gl.FLOAT, false, 0, 0);

        gl.enableVertexAttribArray(this.loc.texCoord);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer);
        gl.vertexAttribPointer(this.loc.texCoord, 2, gl.FLOAT, false, 0, 0);

        // Update Texture
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        // texImage2D with VideoFrame is supported in Chrome/Edge. 
        // Need to be careful about format. VideoFrame usually RGBA or similar.
        if (!frameItem.reuseTexture) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frameItem.data);
        }

        // GPU effects render into ping-pong textures. Feed that processed
        // texture into the visible frame shader instead of discarding it; this
        // keeps crop, aspect fit and the project's color grade in the same
        // final draw while making the effect output observable in the preview.
        let renderTexture = this.texture;
        if (this.effectsEnabled && this.effectsRenderer && (this.activePlacements.length > 0 || this.clipEffectPlacement)) {
            try {
                const previewPlacements = [...this.activePlacements];
                if (this.clipEffectPlacement) {
                    const existingIndex = previewPlacements.findIndex(placement => placement.id === this.clipEffectPlacement.id);
                    if (existingIndex >= 0) previewPlacements[existingIndex] = { ...previewPlacements[existingIndex], ...this.clipEffectPlacement };
                    else previewPlacements.push(this.clipEffectPlacement);
                }
                renderTexture = this.effectsRenderer.renderPreview(
                    this.texture,
                    previewPlacements,
                    this.clock.getCurrentTime(),
                    {
                        width: gl.drawingBufferWidth,
                        height: gl.drawingBufferHeight,
                        timestamp: frameItem.timestamp,
                        sourceClipId: this.effectSourceClipId,
                    },
                ) || this.texture;
                if (this._effectPreviewFailed) {
                    this._effectPreviewFailed = false;
                    this.onWarning({ type: 'gpu_effect_preview_recovered', recoverable: true });
                }
            } catch (e) {
                if (!this._effectPreviewFailed) {
                    this._effectPreviewFailed = true;
                    console.error('[PlaybackEngine] Effects render error:', e);
                    this.onWarning({
                        type: 'gpu_effect_preview_failed',
                        targetId: this.effectSourceClipId,
                        message: 'An effect could not be rendered in preview. Original footage is still playing.',
                        detail: e?.message || String(e),
                        recoverable: true,
                    });
                }
                renderTexture = this.texture;
            }
        }

        gl.uniform1i(this.loc.image, 0); // cached in initGL() — never look this up per-frame
        gl.bindTexture(gl.TEXTURE_2D, renderTexture);

        // Update Uniforms
        gl.uniform1f(this.loc.brightness, this.gradingParams.brightness);
        gl.uniform1f(this.loc.contrast, this.gradingParams.contrast);
        gl.uniform1f(this.loc.saturation, this.gradingParams.saturation);
        gl.uniform1f(this.loc.hueRotate, this.gradingParams.hueRotate);
        gl.uniform1f(this.loc.temperature, this.gradingParams.temperature);
        gl.uniform1f(this.loc.tint, this.gradingParams.tint);
        gl.uniform1f(this.loc.exposure, this.gradingParams.exposure);
        gl.uniform1f(this.loc.highlights, this.gradingParams.highlights);
        gl.uniform1f(this.loc.shadows, this.gradingParams.shadows);
        gl.uniform1f(this.loc.vibrance, this.gradingParams.vibrance);
        gl.uniform4fv(this.loc.wheelLift, this.gradingParams.wheelLift);
        gl.uniform4fv(this.loc.wheelGamma, this.gradingParams.wheelGamma);
        gl.uniform4fv(this.loc.wheelGain, this.gradingParams.wheelGain);
        gl.uniform4fv(this.loc.wheelOffset, this.gradingParams.wheelOffset);

        // Selective
        gl.uniform1fv(this.loc.selHue, this.gradingParams.selectiveHue);
        gl.uniform1fv(this.loc.selSat, this.gradingParams.selectiveSat);
        gl.uniform1fv(this.loc.selLum, this.gradingParams.selectiveLum);
        gl.uniform4fv(this.loc.curveMaster, this.gradingParams.curveMaster);
        gl.uniform4fv(this.loc.curveRed, this.gradingParams.curveRed);
        gl.uniform4fv(this.loc.curveGreen, this.gradingParams.curveGreen);
        gl.uniform4fv(this.loc.curveBlue, this.gradingParams.curveBlue);

        // Virtual-multicam crop (full frame when cropW=1 cropH=1)
        gl.uniform2f(this.loc.cropOffset, this.cropParams.x, this.cropParams.y);
        gl.uniform2f(this.loc.cropSize,   this.cropParams.w, this.cropParams.h);

        // Aspect fit + user transform. Defaults are identity, so a source whose
        // aspect matches the frame renders exactly as it did before this existed.
        const fit = this.fitScale   || { x: 1, y: 1 };
        const us  = this.userScale  || { x: 1, y: 1 };
        const uo  = this.userOffset || { x: 0, y: 0 };
        gl.uniform2f(this.loc.fitScale,   fit.x, fit.y);
        gl.uniform2f(this.loc.userScale,  us.x,  us.y);
        gl.uniform2f(this.loc.userOffset, uo.x,  uo.y);

        // DRAW
        gl.drawArrays(gl.TRIANGLES, 0, 6);

        // Notify scope listener if attached (sampled for video scopes)
        if (this.scopeListener) {
            const now = performance.now();
            if (now - (this._lastScopeSampleTime || 0) >= 66) {
                this._lastScopeSampleTime = now;
                try {
                    const sw = Math.min(160, gl.drawingBufferWidth || 160);
                    const sh = Math.min(90, gl.drawingBufferHeight || 90);
                    const bufSize = sw * sh * 4;
                    if (!this._scopePixelBuf || this._scopePixelBuf.length !== bufSize) {
                        this._scopePixelBuf = new Uint8Array(bufSize);
                    }
                    gl.readPixels(0, 0, sw, sh, gl.RGBA, gl.UNSIGNED_BYTE, this._scopePixelBuf);
                    this.scopeListener(this._scopePixelBuf, sw, sh);
                } catch (_) {}
            }
        }

        this.lastFrameRendered = frameItem.timestamp;
        this._lastRenderedTimestamp = frameItem.timestamp;
    }

    destroy() {
        this.isDestroyed = true;
        this.stopLoop();
        this.canvas?.removeEventListener?.('webglcontextlost', this._handleWebGLContextLost, false);
        this.canvas?.removeEventListener?.('webglcontextrestored', this._handleWebGLContextRestored, false);
        this.worker.terminate();
        this.clock.destroy();
        this.buffer.clear((f) => f.data?.close && f.data.close());

        // Clean up effects engine
        if (this.effectsRenderer) {
            this.effectsRenderer.destroy();
            this.effectsRenderer = null;
        }
        if (this.gpuEffectEngine) {
            this.gpuEffectEngine.destroy();
            this.gpuEffectEngine = null;
        }
        this.effectsPipeline = null;

        // Explicitly release the WebGL context. This was previously missing
        // entirely — the constructor calls canvas.getContext('webgl2', ...)
        // but nothing ever freed it, so every mount/unmount of VideoPlayer
        // (switching projects, re-opening the editor, clip changes that
        // remount the canvas) leaked one more live context. Desktop browsers
        // tolerate dozens of these; iOS Safari enforces a hard per-page cap
        // (historically ~8-16 simultaneous WebGL contexts) — once exceeded,
        // getContext('webgl2') silently starts returning null for NEW
        // contexts, no error, no event. That sends the next PlaybackEngine
        // straight into the "WebGL not supported" throw in the constructor,
        // which happens before engineRef.current is assigned in VideoPlayer's
        // mount effect — so nothing downstream, including onError, ever runs.
        // This is the leading theory for "playback works, then later on the
        // same phone it's just silently black with no error at all": each
        // failure is silent, but the SUCCESS of the next mount depends on how
        // many leaked contexts have piled up, which is exactly the flaky
        // "works sometimes, doesn't other times, desktop unaffected" pattern.
        if (this.gl) {
            const loseCtx = this.gl.getExtension('WEBGL_lose_context');
            if (loseCtx) loseCtx.loseContext();
            this.gl = null;
        }
    }
}

export default PlaybackEngine;
