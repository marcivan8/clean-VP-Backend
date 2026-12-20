/**
 * Preview of an uploaded .cube LUT in the Revideo player: the file becomes a 3D
 * texture that a node shader samples. Export applies the same file with FFmpeg
 * lut3d (server/lut-engine/library/LUTExportIntegration.js).
 *
 * The parsed LUTs live here rather than in the player variables: those are
 * serialised to a string, and a 65-point LUT is over 800,000 numbers.
 */
const registry = new Map();
const textures = new WeakMap(); // one upload per WebGL context and LUT

/** Parse the normalised file served by GET /api/luts/:id/cube. */
export function parseCube(text) {
    let size = 0;
    let min = [0, 0, 0];
    let max = [1, 1, 1];
    const values = [];
    for (const line of String(text).split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts[0] === 'LUT_3D_SIZE') size = Number(parts[1]);
        else if (parts[0] === 'DOMAIN_MIN') min = parts.slice(1).map(Number);
        else if (parts[0] === 'DOMAIN_MAX') max = parts.slice(1).map(Number);
        else if (parts.length === 3 && !line.startsWith('#')) values.push(parts.map(Number));
    }
    if (size < 2 || values.length !== size ** 3) throw new Error('Not a 3D .cube file');
    // Red changes fastest in a .cube file, which is texture x.
    const data = new Uint8Array(values.length * 4);
    values.forEach((rgb, i) => {
        for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.round(Math.max(0, Math.min(1, rgb[c])) * 255);
        data[i * 4 + 3] = 255;
    });
    return { size, data, min, max };
}

export function setPreviewLut(id, lut) { registry.set(String(id), lut); }
export function hasPreviewLut(id) { return registry.has(String(id)); }

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 sourceUV;
out vec4 outColor;
uniform sampler2D sourceTexture;
uniform sampler3D lutTexture;
uniform float lutSize;
uniform vec3 lutMin;
uniform vec3 lutMax;
void main() {
    vec4 source = textureLod(sourceTexture, sourceUV, 0.0);
    vec3 pos = clamp((source.rgb - lutMin) / max(lutMax - lutMin, vec3(1.0e-5)), 0.0, 1.0);
    // Sample between texel centres so the first and last entries are exact.
    vec3 graded = texture(lutTexture, (pos * (lutSize - 1.0) + 0.5) / lutSize).rgb;
    // Premultiplied, or a LUT that lifts black would tint the area around the clip.
    outColor = vec4(graded * source.a, source.a);
}`;

function lutTextureFor(gl, lut) {
    let perContext = textures.get(gl);
    if (!perContext) textures.set(gl, perContext = new Map());
    let texture = perContext.get(lut);
    if (!texture) {
        texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, texture);
        for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
            gl.texParameteri(gl.TEXTURE_3D, axis, gl.CLAMP_TO_EDGE);
        }
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, lut.size, lut.size, lut.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut.data);
        perContext.set(lut, texture);
    }
    return texture;
}

/** Node shader for a registered LUT, or undefined while it is not loaded. */
export function createLutShader(id) {
    const lut = registry.get(String(id));
    if (!lut) return undefined;
    return {
        fragment: FRAGMENT,
        setup(gl, program) {
            // Unit 2: Revideo keeps its own textures on units 0 and 1.
            const active = gl.getParameter(gl.ACTIVE_TEXTURE);
            gl.activeTexture(gl.TEXTURE2);
            gl.bindTexture(gl.TEXTURE_3D, lutTextureFor(gl, lut));
            gl.uniform1i(gl.getUniformLocation(program, 'lutTexture'), 2);
            gl.uniform1f(gl.getUniformLocation(program, 'lutSize'), lut.size);
            gl.uniform3fv(gl.getUniformLocation(program, 'lutMin'), lut.min);
            gl.uniform3fv(gl.getUniformLocation(program, 'lutMax'), lut.max);
            gl.activeTexture(active);
        },
    };
}
