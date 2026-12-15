import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";

const maxTriangles = 200_000;

function* triangles(data, format) {
  if (format === "STL" && data.length >= 84 && 84 + data.readUInt32LE(80) * 50 === data.length) {
    for (let offset = 96; offset < data.length; offset += 50) {
      yield Array.from({ length: 9 }, (_, i) => data.readFloatLE(offset + 4 * i));
    }
    return;
  }
  const vertices = [];
  for (const [line] of data.toString("utf8").matchAll(/[^\r\n]+/g)) {
    const [kind, ...fields] = line.split("#", 1)[0].trim().split(/\s+/, 5);
    if (format === "STL") {
      if (kind === "vertex") {
        if (fields.length !== 3 || vertices.length >= 9) throw new Error("Invalid STL facet");
        vertices.push(...fields.map(Number));
      }
      if (kind === "endfacet") yield vertices.splice(0);
    } else if (kind === "v") {
      if (vertices.length >= maxTriangles * 3) throw new Error("Too many OBJ vertices");
      vertices.push(fields.slice(0, 3).map(Number));
    } else if (kind === "f") {
      if (fields.length !== 3) throw new Error("Triangulate OBJ faces before previewing");
      yield fields.flatMap((value) => {
        const index = Number(value.split("/", 1)[0]);
        const vertex = vertices[index < 0 ? vertices.length + index : index - 1];
        if (!vertex) throw new Error("Invalid OBJ face index");
        return vertex;
      });
    }
  }
  if (format === "STL" && vertices.length) throw new Error("Incomplete STL facet");
}

export async function loadMesh(file) {
  const format = extname(file).slice(1).toUpperCase();
  if (!["STL", "OBJ"].includes(format)) throw new Error("Expected an STL or OBJ mesh");
  const info = await stat(file);
  if (!info.isFile() || info.size > 32 * 1024 * 1024)
    throw new Error("Expected a file up to 32 MiB");
  const points = [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const face of triangles(await readFile(file), format)) {
    if (points.length >= maxTriangles * 9) throw new Error("Mesh exceeds 200,000 triangles");
    if (face.length !== 9 || !face.every(Number.isFinite)) throw new Error("Invalid triangle");
    for (let i = 0; i < 9; i++) {
      const axis = i % 3;
      min[axis] = Math.min(min[axis], face[i]);
      max[axis] = Math.max(max[axis], face[i]);
    }
    points.push(...face);
  }
  const dimensions = max.map((value, axis) => value - min[axis]);
  const span = Math.max(...dimensions);
  if (!Number.isFinite(span) || span <= 0) throw new Error("No usable triangles");
  const positions = Float32Array.from(
    points,
    (x, i) => (x - min[i % 3] - dimensions[i % 3] / 2) / span,
  );
  const metadata = { format, triangles: points.length / 9, dimensions, units: "model units" };
  return { positions, metadata };
}
