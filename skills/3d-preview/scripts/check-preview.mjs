import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadMesh } from "./mesh.mjs";

async function fixture(t, name, data) {
  const dir = await mkdtemp(join(tmpdir(), "mesh-preview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, name);
  await writeFile(input, data);
  return input;
}

const cli = fileURLToPath(new URL("./preview.mjs", import.meta.url));
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, PUBLIC_URL: "https://private.example/" },
  });
}

test("generates independent projections and does not leak source names or Portal URLs", async (t) => {
  const input = await fixture(
    t,
    "private-part.STL",
    `solid private
facet normal 0 0 1
outer loop
vertex 10 0 0
vertex 14 0 1
vertex 12 3 2
endloop
endfacet
endsolid private`,
  );
  const output = `${input}-output`;
  const result = run(input, output);
  assert.equal(result.status, 0, result.stderr);
  const read = (name) => readFile(join(output, name));
  assert.deepEqual(JSON.parse(await read("metadata.json")), {
    format: "STL",
    triangles: 1,
    dimensions: [4, 3, 2],
    units: "model units",
  });
  assert.doesNotMatch(String(await read("index.html")), /private|og:image/);
  const images = new Set();
  for (const view of ["preview", "front", "side", "top"]) {
    const png = await read(`${view}.png`);
    assert.equal(png.toString("ascii", 1, 4), "PNG");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 900]);
    images.add(png.toString("base64"));
  }
  assert.equal(images.size, 4);
  assert.notEqual(run(input, output).status, 0);
});

test("resolves negative OBJ indices without material files; only explicit public exports get a share image", async (t) => {
  const input = await fixture(
    t,
    "part.obj",
    "mtllib missing.mtl\nv 0 2 0\nv 1 0 0\nv 0 0 -3\nf -3//1 -2//1 -1//1\n",
  );
  const output = `${input}-public`;
  assert.notEqual(
    run(input, output, "--public-base", "https://example.org/?token=secret").status,
    0,
  );
  const result = run(input, output, "--public-base", "https://example.org/models/");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).dimensions, [1, 2, 3]);
  const html = await readFile(join(output, "index.html"), "utf8");
  assert.ok(html.includes('property="og:image" content="https://example.org/models/preview.png"'));
});

test("distinguishes a binary STL with a solid header and rejects non-finite geometry", async (t) => {
  const data = Buffer.alloc(134);
  data.write("solid");
  data.writeUInt32LE(1, 80);
  data.writeFloatLE(2.5, 96);
  data.writeFloatLE(-4, 112);
  const input = await fixture(t, "binary.stl", data);
  assert.deepEqual((await loadMesh(input)).metadata.dimensions, [2.5, 4, 0]);
  data.writeFloatLE(NaN, 96);
  await writeFile(input, data);
  await assert.rejects(loadMesh(input), /Invalid triangle/);
});
