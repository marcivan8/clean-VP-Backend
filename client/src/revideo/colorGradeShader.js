const CURVE_SAMPLES = 64;
const ranges = ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas'];
const IDENTITY_CURVE = Float32Array.from({ length: CURVE_SAMPLES }, (_, index) => index / (CURVE_SAMPLES - 1));

function sampleCurve(points) {
    if (!Array.isArray(points) || points.length < 2) return new Float32Array(IDENTITY_CURVE);
    const sorted = points
        .map(point => ({ x: Number(point?.x), y: Number(point?.y) }))
        .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
        .map(point => ({ x: Math.max(0, Math.min(1, point.x)), y: Math.max(0, Math.min(1, point.y)) }))
        .sort((a, b) => a.x - b.x);
    if (sorted.length < 2) return new Float32Array(IDENTITY_CURVE);

    const slopes = sorted.slice(0, -1).map((point, index) => {
        const next = sorted[index + 1];
        return next.x <= point.x ? 0 : (next.y - point.y) / (next.x - point.x);
    });
    const tangents = new Array(sorted.length).fill(0);
    tangents[0] = slopes[0] || 0;
    tangents[sorted.length - 1] = slopes[slopes.length - 1] || 0;
    for (let index = 1; index < sorted.length - 1; index++) {
        tangents[index] = slopes[index - 1] * slopes[index] <= 0 ? 0 : (slopes[index - 1] + slopes[index]) / 2;
    }

    return Float32Array.from({ length: CURVE_SAMPLES }, (_, index) => {
        const x = index / (CURVE_SAMPLES - 1);
        let segment = 0;
        while (segment < sorted.length - 2 && sorted[segment + 1].x < x) segment++;
        const p0 = sorted[segment], p1 = sorted[segment + 1], width = p1.x - p0.x;
        if (width <= 0) return p0.y;
        const t = Math.max(0, Math.min(1, (x - p0.x) / width)), t2 = t * t, t3 = t2 * t;
        return Math.max(0, Math.min(1,
            (2 * t3 - 3 * t2 + 1) * p0.y
            + (t3 - 2 * t2 + t) * width * tangents[segment]
            + (-2 * t3 + 3 * t2) * p1.y
            + (t3 - t2) * width * tangents[segment + 1]));
    });
}

function value(input, fallback = 0) {
    const parsed = Number(input);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function wheelVector(wheel = {}) {
    const x = value(wheel.x) / 46;
    const y = value(wheel.y) / 46;
    const level = Math.max(-1, Math.min(1, value(wheel.level) / 100));
    const distance = Math.min(1, Math.hypot(x, y));
    if (distance < 1e-4) return [0, 0, 0, level];
    const angle = Math.atan2(y, x);
    return [Math.cos(angle) * distance, Math.cos(angle - 2 * Math.PI / 3) * distance,
        Math.cos(angle - 4 * Math.PI / 3) * distance, level];
}

function colorUniforms(grading = {}) {
    const wheels = grading.wheels || {};
    return {
        grade_brightness: Math.max(0, Math.min(200, value(grading.brightness, 100))) / 100,
        grade_contrast: Math.max(0, Math.min(200, value(grading.contrast, 100))) / 100,
        grade_saturation: Math.max(0, Math.min(200, value(grading.saturate ?? grading.saturation, 100))) / 100,
        grade_hue: Math.max(-180, Math.min(180, value(grading.hueRotate))) / 360,
        grade_temperature: Math.max(-100, Math.min(100, value(grading.temperature))) / 100,
        grade_tint: Math.max(-100, Math.min(100, value(grading.tint))) / 100,
        grade_exposure: Math.max(-100, Math.min(100, value(grading.exposure))) / 100,
        grade_highlights: Math.max(-100, Math.min(100, value(grading.highlights))) / 100,
        grade_shadows: Math.max(-100, Math.min(100, value(grading.shadows))) / 100,
        grade_vibrance: Math.max(-100, Math.min(100, value(grading.vibrance))) / 100,
        grade_wheel_lift: wheelVector(wheels.lift),
        grade_wheel_gamma: wheelVector(wheels.gamma),
        grade_wheel_gain: wheelVector(wheels.gain),
        grade_wheel_offset: wheelVector(wheels.offset),
    };
}

const COLOR_GRADE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 sourceUV;
out vec4 outColor;
uniform sampler2D sourceTexture;
uniform float grade_brightness;
uniform float grade_contrast;
uniform float grade_saturation;
uniform float grade_hue;
uniform float grade_temperature;
uniform float grade_tint;
uniform float grade_exposure;
uniform float grade_highlights;
uniform float grade_shadows;
uniform float grade_vibrance;
uniform float grade_sel_hue[6];
uniform float grade_sel_sat[6];
uniform float grade_sel_lum[6];
uniform vec4 grade_wheel_lift;
uniform vec4 grade_wheel_gamma;
uniform vec4 grade_wheel_gain;
uniform vec4 grade_wheel_offset;
uniform vec4 grade_curve_master[16];
uniform vec4 grade_curve_red[16];
uniform vec4 grade_curve_green[16];
uniform vec4 grade_curve_blue[16];

vec3 rgb2hcv(vec3 c) {
    vec4 k = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 p = mix(vec4(c.bg, k.wz), vec4(c.gb, k.xy), step(c.b, c.g));
    vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
    float d = q.x - min(q.w, q.y);
    // Hue, chroma, value. rgb2hsl needs the chroma, not HSV saturation.
    return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1.0e-10)), d, q.x);
}
vec3 rgb2hsl(vec3 c) {
    vec3 hcv = rgb2hcv(c);
    float light = hcv.z - hcv.y * 0.5;
    float saturation = hcv.y / (1.0 - abs(light * 2.0 - 1.0) + 1.0e-10);
    return vec3(hcv.x, saturation, light);
}
vec3 hsl2rgb(vec3 c) {
    vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
}
// Curves are packed four samples per vec4: float[64] would take 64 uniform
// slots each and overflow low-end devices.
float curveSample(float v, vec4 curve[16]) {
    float position = clamp(v, 0.0, 1.0) * 63.0;
    int lo = int(floor(position));
    int hi = min(lo + 1, 63);
    return mix(curve[lo / 4][lo % 4], curve[hi / 4][hi % 4], fract(position));
}
void main() {
    vec4 source = textureLod(sourceTexture, sourceUV, 0.0);
    vec3 rgb = source.rgb;
    vec3 hsl = rgb2hsl(rgb);
    float h = hsl.x;
    float wR = max(0.0, 1.0 - abs(h) * 6.0) + max(0.0, 1.0 - abs(h - 1.0) * 6.0);
    float wY = max(0.0, 1.0 - abs(h - 0.166) * 6.0);
    float wG = max(0.0, 1.0 - abs(h - 0.333) * 6.0);
    float wC = max(0.0, 1.0 - abs(h - 0.5) * 6.0);
    float wB = max(0.0, 1.0 - abs(h - 0.666) * 6.0);
    float wM = max(0.0, 1.0 - abs(h - 0.833) * 6.0);
    hsl.x = mod(h + grade_hue + wR*grade_sel_hue[0] + wY*grade_sel_hue[1] + wG*grade_sel_hue[2] + wC*grade_sel_hue[3] + wB*grade_sel_hue[4] + wM*grade_sel_hue[5], 1.0);
    hsl.y = clamp(hsl.y + wR*grade_sel_sat[0] + wY*grade_sel_sat[1] + wG*grade_sel_sat[2] + wC*grade_sel_sat[3] + wB*grade_sel_sat[4] + wM*grade_sel_sat[5], 0.0, 1.0);
    hsl.z = clamp(hsl.z + wR*grade_sel_lum[0] + wY*grade_sel_lum[1] + wG*grade_sel_lum[2] + wC*grade_sel_lum[3] + wB*grade_sel_lum[4] + wM*grade_sel_lum[5], 0.0, 1.0);
    rgb = hsl2rgb(hsl);
    rgb.r += grade_temperature * 0.12 - grade_tint * 0.06;
    rgb.g += grade_tint * 0.12;
    rgb.b -= grade_temperature * 0.12 + grade_tint * 0.06;
    rgb *= exp2(grade_exposure * 2.0);
    float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    rgb += rgb * (grade_highlights * 0.5) * smoothstep(0.5, 1.0, lum);
    rgb += (1.0 - rgb) * (grade_shadows * 0.5) * (1.0 - smoothstep(0.0, 0.5, lum));
    rgb += (grade_wheel_lift.rgb + vec3(grade_wheel_lift.a)) * (1.0 - rgb) * 0.5;
    rgb *= max(vec3(0.0), vec3(1.0) + (grade_wheel_gain.rgb + vec3(grade_wheel_gain.a)) * 0.5);
    vec3 gamma = max(vec3(0.1), vec3(1.0) - (grade_wheel_gamma.rgb + vec3(grade_wheel_gamma.a)) * 0.5);
    rgb = pow(clamp(rgb, 0.0, 1.0), gamma);
    rgb += (grade_wheel_offset.rgb + vec3(grade_wheel_offset.a)) * 0.5;
    float chroma = max(rgb.r, max(rgb.g, rgb.b)) - min(rgb.r, min(rgb.g, rgb.b));
    float gray = dot(rgb, vec3(0.299, 0.587, 0.114));
    rgb = mix(vec3(gray), rgb, 1.0 + grade_vibrance * (1.0 - chroma));
    rgb = clamp(rgb * grade_brightness, 0.0, 1.0);
    rgb = clamp((rgb - 0.5) * grade_contrast + 0.5, 0.0, 1.0);
    gray = dot(rgb, vec3(0.299, 0.587, 0.114));
    rgb = mix(vec3(gray), rgb, grade_saturation);
    rgb.r = curveSample(curveSample(rgb.r, grade_curve_master), grade_curve_red);
    rgb.g = curveSample(curveSample(rgb.g, grade_curve_master), grade_curve_green);
    rgb.b = curveSample(curveSample(rgb.b, grade_curve_master), grade_curve_blue);
    outColor = vec4(clamp(rgb, 0.0, 1.0), source.a);
}`;

export function createColorGradeShader(grading = {}) {
    const uniforms = colorUniforms(grading);
    const curves = {
        grade_sel_hue: Float32Array.from(ranges.map(range => value(grading.selective?.[range]?.hue ?? grading.selective?.[range]?.h, 0) / 360)),
        grade_sel_sat: Float32Array.from(ranges.map(range => value(grading.selective?.[range]?.sat ?? grading.selective?.[range]?.s, 0) / 100)),
        grade_sel_lum: Float32Array.from(ranges.map(range => value(grading.selective?.[range]?.lum ?? grading.selective?.[range]?.l, 0) / 100)),
        grade_curve_master: sampleCurve(grading.curves?.master),
        grade_curve_red: sampleCurve(grading.curves?.red),
        grade_curve_green: sampleCurve(grading.curves?.green),
        grade_curve_blue: sampleCurve(grading.curves?.blue),
    };
    return {
        fragment: COLOR_GRADE_FRAGMENT,
        uniforms,
        setup(gl, program) {
            for (const [name, values] of Object.entries(curves)) {
                const location = gl.getUniformLocation(program, name);
                if (location === null) continue;
                if (name.startsWith('grade_curve_')) gl.uniform4fv(location, values);
                else gl.uniform1fv(location, values);
            }
        },
    };
}
