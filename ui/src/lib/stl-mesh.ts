export const STL_MAX_BYTES = 8 * 1024 * 1024;
const MAX_TRIANGLES = 100_000;

function binaryVertices(view: DataView, count: number) {
  if (!count || count > MAX_TRIANGLES) {
    return null;
  }
  const vertices = new Float32Array(count * 9);
  for (let face = 0; face < count; face++) {
    const offset = 84 + face * 50;
    for (let i = 0; i < 12; i++) {
      const value = view.getFloat32(offset + i * 4, true);
      if (!Number.isFinite(value)) {
        return null;
      }
      if (i >= 3) {
        vertices[face * 9 + i - 3] = value;
      }
    }
  }
  return vertices;
}

function asciiVertices(bytes: ArrayBuffer) {
  const text = new TextDecoder().decode(bytes).trim();
  const start = text.search(/[\r\n]/);
  const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
  if (
    start < 0 ||
    end <= start ||
    /[^\t\n\r -~]/.test(text) ||
    !/^solid(?:[ \t]|$)/i.test(text.slice(0, start)) ||
    !/^endsolid(?:[ \t]|$)/i.test(text.slice(end + 1).trimStart())
  ) {
    return null;
  }
  const tokens = text.slice(start, end).matchAll(/\S+/g);
  const next = () => tokens.next().value?.[0].toLowerCase();
  const vertices: number[] = [];
  function readTriple(vertex: boolean) {
    for (let i = 0; i < 3; i++) {
      const token = next();
      if (!token || token.length > 48 || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(token)) {
        return false;
      }
      const value = Number(token);
      if (!Number.isFinite(Math.fround(value))) {
        return false;
      }
      if (vertex) {
        vertices.push(value);
      }
    }
    return true;
  }
  for (let word = next(); word !== undefined; word = next()) {
    if (
      word !== "facet" ||
      vertices.length >= MAX_TRIANGLES * 9 ||
      next() !== "normal" ||
      !readTriple(false) ||
      next() !== "outer" ||
      next() !== "loop"
    ) {
      return null;
    }
    for (let index = 0; index < 3; index++) {
      if (next() !== "vertex" || !readTriple(true)) {
        return null;
      }
    }
    if (next() !== "endloop" || next() !== "endfacet") {
      return null;
    }
  }
  return vertices;
}

function hasProjectedArea(x: number, y: number, ax: number, ay: number, bx: number, by: number) {
  const left = ax * by;
  const right = ay * bx;
  // Allow for decimal conversion, edge subtraction and the two rounded products.
  // Subtracting a shared origin can amplify input error. Weight each origin by the
  // opposite edge components so the bound scales like area, not an absolute cutoff.
  const scale =
    Math.abs(left) +
    Math.abs(right) +
    Math.abs(x) * (Math.abs(ay) + Math.abs(by)) +
    Math.abs(y) * (Math.abs(ax) + Math.abs(bx));
  return Math.abs(left - right) > 4 * Number.EPSILON * scale;
}

function hasAreaFrom(vertices: Float32Array | number[], origin: number, a: number, b: number) {
  const x = vertices[origin]!;
  const y = vertices[origin + 1]!;
  const z = vertices[origin + 2]!;
  const ax = vertices[a]! - x;
  const ay = vertices[a + 1]! - y;
  const az = vertices[a + 2]! - z;
  const bx = vertices[b]! - x;
  const by = vertices[b + 1]! - y;
  const bz = vertices[b + 2]! - z;
  return (
    hasProjectedArea(x, y, ax, ay, bx, by) ||
    hasProjectedArea(y, z, ay, az, by, bz) ||
    hasProjectedArea(z, x, az, ax, bz, bx)
  );
}

function hasArea(vertices: Float32Array | number[]) {
  for (let i = 0; i < vertices.length; i += 9) {
    // Cancellation depends on the origin. Swapping the edges only flips the sign,
    // so three cyclic checks cover all six orders without changing the winding.
    if (
      hasAreaFrom(vertices, i, i + 3, i + 6) ||
      hasAreaFrom(vertices, i + 3, i + 6, i) ||
      hasAreaFrom(vertices, i + 6, i, i + 3)
    ) {
      return true;
    }
  }
  return false;
}

export function parseStl(bytes: ArrayBuffer): Float32Array | null {
  if (!bytes.byteLength || bytes.byteLength > STL_MAX_BYTES) {
    return null;
  }
  const view = new DataView(bytes);
  const count = bytes.byteLength >= 84 ? view.getUint32(80, true) : 0;
  const vertices =
    bytes.byteLength === 84 + count * 50 ? binaryVertices(view, count) : asciiVertices(bytes);
  // Rounding centered coordinates to float32 can give a collinear facet a spurious area.
  if (!vertices || !hasArea(vertices)) {
    return null;
  }
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis]!, vertices[i]!);
    max[axis] = Math.max(max[axis]!, vertices[i]!);
  }
  const center = min.map((low, axis) => (low + max[axis]!) / 2);
  const radius = Math.hypot(...max.map((high, axis) => high - center[axis]!));
  if (!radius) {
    return null;
  }
  const normalized =
    vertices instanceof Float32Array ? vertices : new Float32Array(vertices.length);
  for (let i = 0; i < vertices.length; i++) {
    normalized[i] = (vertices[i]! - center[i % 3]!) / radius;
  }
  return hasArea(normalized) ? normalized : null;
}
