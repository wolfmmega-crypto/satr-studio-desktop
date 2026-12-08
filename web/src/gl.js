/**
 * WebGL2 frame stage for the web / iOS engine.
 * One fragment shader (mediump) does, per output pixel:
 *   rotation of the decoded frame, bilinear 2x scale when upscaling,
 *   contrast-adaptive sharpening tuned per content type, and the look as a 3D LUT (Satr or a game recipe)
 *   blended with the untouched pixel by the strength uniform.
 */

const VERT = `#version 300 es
in vec2 a_pos;
uniform mat2 u_rot;
out vec2 v_uv;
void main() {
  vec2 uv = a_pos * 0.5 + 0.5;
  uv.y = 1.0 - uv.y;
  v_uv = u_rot * (uv - 0.5) + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision mediump float;
precision mediump sampler3D;
uniform sampler2D u_src;
uniform sampler3D u_lut;
uniform float u_lutSize;
uniform float u_mix;
uniform float u_sharp;
uniform vec2 u_texel;
in vec2 v_uv;
out vec4 o;

vec3 look(vec3 c) {
  vec3 p = c * ((u_lutSize - 1.0) / u_lutSize) + 0.5 / u_lutSize;
  return texture(u_lut, p).rgb;
}

void main() {
  vec3 c = texture(u_src, v_uv).rgb;
  if (u_sharp > 0.0) {
    vec3 n = texture(u_src, v_uv + vec2(0.0, -u_texel.y)).rgb;
    vec3 s = texture(u_src, v_uv + vec2(0.0, u_texel.y)).rgb;
    vec3 e = texture(u_src, v_uv + vec2(u_texel.x, 0.0)).rgb;
    vec3 w = texture(u_src, v_uv + vec2(-u_texel.x, 0.0)).rgb;
    vec3 mn = min(c, min(min(n, s), min(e, w)));
    vec3 mx = max(c, max(max(n, s), max(e, w)));
    vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0));
    vec3 wgt = -amp / mix(8.0, 5.0, u_sharp);
    c = clamp((c + (n + s + e + w) * wgt) / (1.0 + 4.0 * wgt), 0.0, 1.0);
  }
  if (u_mix > 0.0) c = mix(c, look(c), u_mix);
  o = vec4(c, 1.0);
}`;

/** Sharpening per upscale content type: games keep crisp HUD edges, anime keeps flat fills clean, real footage stays gentle. */
export const SHARPEN = { games: 0.75, anime: 0.45, real: 0.25 };

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(sh)}`);
  return sh;
}

function rotationMatrix(deg) {
  switch (((deg % 360) + 360) % 360) {
    case 90:
      return [0, -1, 1, 0];
    case 180:
      return [-1, 0, 0, -1];
    case 270:
      return [0, 1, -1, 0];
    default:
      return [1, 0, 0, 1];
  }
}

export class FrameStage {
  /**
   * @param {{ width:number, height:number, rotation?:number, sharpen?:number }} o  output size (after rotation and scale)
   */
  constructor({ width, height, rotation = 0, sharpen = 0 }) {
    this.width = width;
    this.height = height;
    this.canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(width, height) : Object.assign(document.createElement("canvas"), { width, height });
    const gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 غير مدعوم في هذا المتصفح");
    this.gl = gl;

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`program: ${gl.getProgramInfoLog(prog)}`);
    gl.useProgram(prog);
    this.prog = prog;
    this.u = Object.fromEntries(["u_src", "u_lut", "u_lutSize", "u_mix", "u_sharp", "u_texel", "u_rot"].map((n) => [n, gl.getUniformLocation(prog, n)]));

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.src = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);

    this.lut = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lut);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    gl.uniform1i(this.u.u_src, 0);
    gl.uniform1i(this.u.u_lut, 1);
    gl.uniform1f(this.u.u_lutSize, 1);
    gl.uniform1f(this.u.u_mix, 0);
    gl.uniform1f(this.u.u_sharp, sharpen);
    gl.uniform2f(this.u.u_texel, 1 / width, 1 / height);
    gl.uniformMatrix2fv(this.u.u_rot, false, rotationMatrix(rotation));
    gl.viewport(0, 0, width, height);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.bitmapFallback = false;
  }

  /** RGBA8 LUT data (red fastest, size^3 texels) and the blend amount 0..1. */
  setLook(rgba, size, amount) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lut);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, size, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    gl.uniform1f(this.u.u_lutSize, size);
    gl.uniform1f(this.u.u_mix, amount);
  }

  async upload(frame) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    if (!this.bitmapFallback) {
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        return;
      } catch {
        this.bitmapFallback = true;
      }
    }
    const bmp = await createImageBitmap(frame);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    bmp.close();
  }

  /** Draws one decoded VideoFrame and returns a new VideoFrame of the result (caller closes both). */
  async process(frame, timestamp, duration) {
    await this.upload(frame);
    const gl = this.gl;
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return new VideoFrame(this.canvas, { timestamp, duration: duration || undefined, alpha: "discard" });
  }

  destroy() {
    const gl = this.gl;
    gl.deleteTexture(this.src);
    gl.deleteTexture(this.lut);
    gl.deleteProgram(this.prog);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
