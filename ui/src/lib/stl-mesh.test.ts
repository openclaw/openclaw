import { expect, it } from "vitest";
import { parseStl, STL_MAX_BYTES } from "./stl-mesh.ts";

const ascii = `solid part
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex +2e0 0 0
      vertex 0 2.0 0
    endloop
  endfacet
endsolid part`;

function binary(count = 1) {
  const bytes = new ArrayBuffer(84 + count * 50);
  new Uint8Array(bytes).set(new TextEncoder().encode("solid binary"));
  const view = new DataView(bytes);
  view.setUint32(80, count, true);
  if (count) {
    view.setFloat32(108, 2, true);
    view.setFloat32(124, 2, true);
  }
  return bytes;
}

it("fits binary and ASCII facets to the same centered unit sphere", () => {
  const original = binary();
  const mesh = parseStl(original);
  const r = Math.SQRT1_2;
  expect(mesh).toEqual(new Float32Array([-r, -r, 0, r, -r, 0, -r, r, 0]));
  expect(parseStl(new TextEncoder().encode(ascii.replaceAll("\n", "\r\n")).buffer)).toEqual(mesh);
  expect(original).toEqual(binary());
});

it.each([
  ["missing trailer", ascii.replace("endsolid part", "")],
  ["incomplete triangle", ascii.replace("vertex 0 0 0", "")],
  ["overflow", ascii.replace("+2e0", "1e70")],
  ["unrecognized content", ascii.replace("endfacet", "endfacet other")],
  ["collinear", ascii.replace("0 2.0 0", "1 0 0")],
  ["no mesh", "solid x\nendsolid x"],
])("rejects ASCII with %s", (_, text) => {
  expect(parseStl(new TextEncoder().encode(text).buffer)).toBeNull();
});

it("rejects mismatched counts, non-finite coordinates and oversized input", () => {
  const malformed = binary();
  new DataView(malformed).setFloat32(96, Number.NaN, true);
  expect(parseStl(malformed)).toBeNull();
  expect(parseStl(binary().slice(0, -1))).toBeNull();
  expect(parseStl(binary(0))).toBeNull();
  expect(parseStl(binary(100_001))).toBeNull();
  expect(parseStl(new ArrayBuffer(STL_MAX_BYTES + 1))).toBeNull();
});

it.each(["binary", "ascii"])(
  "rejects collinear %s facets before normalization rounds them",
  (format) => {
    const bytes = binary();
    const view = new DataView(bytes);
    [1, 3, 0, 3, 9, 0].forEach((value, i) => view.setFloat32(108 + 4 * i, value, true));
    const text = ascii.replace("+2e0 0 0", "1 3 0").replace("0 2.0 0", "3 9 0");
    expect(
      parseStl(format === "binary" ? bytes : new TextEncoder().encode(text).buffer),
    ).toBeNull();
  },
);

it.each(["", "e-30", "e+30"])("distinguishes decimal collinearity at scale 1%s", (scale) => {
  const facet = (y: string) => {
    const text = ascii
      .replace("+2e0 0 0", `0.1${scale} 0.3${scale} 0`)
      .replace("0 2.0 0", `0.3${scale} ${y}${scale} 0`);
    return parseStl(new TextEncoder().encode(text).buffer);
  };
  expect(facet("0.91")).toHaveLength(9);
  expect(facet("0.9")).toBeNull();
});

it("accounts for decimal rounding when subtracting a shared origin", () => {
  const translated = ascii
    .replace("vertex 0 0 0", "vertex 1000 1000 0")
    .replace("+2e0 0 0", "1000.1 1000.3 0")
    .replace("0 2.0 0", "1000.3 1000.9 0");
  expect(parseStl(new TextEncoder().encode(translated).buffer)).toBeNull();
  expect(
    parseStl(new TextEncoder().encode(translated.replace("1000.9", "1000.91")).buffer),
  ).toHaveLength(9);
});

it.each(["012", "021", "102", "120", "201", "210"])(
  "preserves winding and checks translated facets independently of vertex order %s",
  (order) => {
    const origin = 400_000_000_000_000;
    const facet = (points: [number, number][]) => {
      const vertices = Array.from(order, (index) => {
        const [x, y] = points[Number(index)]!;
        return `vertex ${origin + x} ${origin + y} 0`;
      });
      const text = `solid part\nfacet normal 0 0 1 outer loop ${vertices.join(" ")} endloop endfacet\nendsolid part`;
      return parseStl(new TextEncoder().encode(text).buffer);
    };
    expect(
      facet([
        [0, 0],
        [1, 1],
        [2, 2],
      ]),
    ).toBeNull();
    expect(
      facet([
        [0, 0],
        [1, 0],
        [1, 0],
      ]),
    ).toBeNull();
    const r = Math.SQRT1_2;
    const expected = [
      [-r, -r, 0],
      [r, -r, 0],
      [-r, r, 0],
    ];
    expect(
      facet([
        [0, 0],
        [1, 0],
        [0, 1],
      ]),
    ).toEqual(new Float32Array(Array.from(order, (index) => expected[Number(index)]!).flat()));
  },
);
