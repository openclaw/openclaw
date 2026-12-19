const vertexSource = `#version 300 es
layout(location=0) in vec3 position;
uniform vec2 angle;
uniform vec2 scale;
out vec3 point;
void main() {
  vec2 c = cos(angle), s = sin(angle);
  point = position;
  point.xy = mat2(c.x,s.x,-s.x,c.x) * point.xy;
  point.yz = mat2(c.y,s.y,-s.y,c.y) * point.yz;
  gl_Position = vec4(point.xy * scale, -point.z * 0.95, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
in vec3 point;
out vec4 color;
void main() {
  vec3 n = normalize(cross(dFdx(point), dFdy(point)));
  float light = max(0.0, dot(n, normalize(vec3(-0.6,0.8,0.7))));
  float rim = pow(1.0 - clamp(n.z, 0.0, 1.0), 3.0);
  color = vec4(mix(vec3(0.09,0.21,0.35),vec3(0.45,0.81,0.99),light) + 0.12 * rim,1.0);
}`;

export function createStlRenderer(canvas: HTMLCanvasElement, vertices: Float32Array) {
  const gl = canvas.getContext("webgl2", { antialias: true });
  if (!gl) {
    return null;
  }
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  const dispose = () => {
    gl.useProgram(null);
    gl.deleteProgram(program);
    gl.deleteBuffer(buffer);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  const attach = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (shader) {
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
  };
  attach(gl.VERTEX_SHADER, vertexSource);
  attach(gl.FRAGMENT_SHADER, fragmentSource);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose();
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.enable(gl.DEPTH_TEST);
  const angle = gl.getUniformLocation(program, "angle");
  const scale = gl.getUniformLocation(program, "scale");
  const count = vertices.length / 3;
  return {
    dispose,
    draw(yaw: number, pitch: number, zoom: number) {
      const ratio = Math.min(
        window.devicePixelRatio,
        2,
        1536 / Math.max(canvas.clientWidth, canvas.clientHeight),
      );
      const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      const size = Math.min(width, height) * zoom;
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniform2f(angle, yaw, pitch);
      gl.uniform2f(scale, size / width, size / height);
      gl.drawArrays(gl.TRIANGLES, 0, count);
      return gl.getError() === gl.NO_ERROR && !gl.isContextLost();
    },
  };
}
