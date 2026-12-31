import { describe, expect, it } from "vitest";
import {
  confirmCadMime,
  GLB_MIME,
  KICAD_PCB_MIME,
  KICAD_SCH_MIME,
  OBJ_MIME,
  STEP_MIME,
  STL_MIME,
} from "./cad-media.js";
import { assertHostReadMediaAllowed } from "./host-read-media-policy.js";

function validGlb(): Buffer {
  const json = Buffer.from('{"asset":{"version":"2.0"}} ');
  const buf = Buffer.alloc(20 + json.length);
  buf.writeUInt32LE(0x46546c67, 0);
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(buf.length, 8);
  buf.writeUInt32LE(json.length, 12);
  buf.writeUInt32LE(0x4e4f534a, 16);
  json.copy(buf, 20);
  return buf;
}

function badChunkGlb(): Buffer {
  const buf = validGlb();
  buf.writeUInt32LE(0x004e4942, 16);
  return buf;
}

function validBinaryStl(): Buffer {
  const buf = Buffer.alloc(134);
  buf.writeUInt32LE(1, 80);
  return buf;
}

describe("confirmCadMime", () => {
  it.each([
    ["assembly.glb", validGlb(), GLB_MIME],
    ["gear.stl", validBinaryStl(), STL_MIME],
    ["cube.stl", Buffer.from("solid cube\nendsolid cube\n"), STL_MIME],
    ["mesh.obj", Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"), OBJ_MIME],
    ["part.step", Buffer.from("ISO-10303-21;\nHEADER;\nENDSEC;\n"), STEP_MIME],
    ["part.STP", Buffer.from("\ufeffISO-10303-21;\nHEADER;\n"), STEP_MIME],
    ["board.kicad_pcb", Buffer.from("(kicad_pcb (version 20221018))\n"), KICAD_PCB_MIME],
    ["sheet.kicad_sch", Buffer.from("(kicad_sch (version 20231120))\n"), KICAD_SCH_MIME],
    ["fake.glb", Buffer.from("<html><script>alert(1)</script></html>"), undefined],
    ["bad-chunk.glb", badChunkGlb(), undefined],
    ["truncated.glb", validGlb().subarray(0, 20), undefined],
    ["empty.stl", Buffer.alloc(84), undefined],
    ["bad-count.stl", Buffer.alloc(120), undefined],
    ["fake.step", Buffer.from("not a step file\n"), undefined],
    ["fake.kicad_pcb", Buffer.from("(kicad_sch (version 20231120))\n"), undefined],
    ["spoofed.obj", Buffer.from("<html><script>alert(1)</script></html>"), undefined],
    ["binary.obj", Buffer.from([0x00, 0x01, 0x02]), undefined],
    ["script.js", Buffer.from("solid fake\n"), undefined],
  ] as const)("validates %s from its complete bytes", (name, bytes, expected) => {
    expect(confirmCadMime(name, bytes)).toBe(expected);
  });

  it("admits buffer-verified CAD files through assertHostReadMediaAllowed and rejects spoofed ones", () => {
    expect(() =>
      assertHostReadMediaAllowed({
        filePath: "board.kicad_pcb",
        contentType: KICAD_PCB_MIME,
        kind: "document",
        buffer: Buffer.from("(kicad_pcb (version 20221018))\n"),
      }),
    ).not.toThrow();
    expect(() =>
      assertHostReadMediaAllowed({
        filePath: "assembly.glb",
        contentType: GLB_MIME,
        sniffedContentType: GLB_MIME,
        kind: "document",
        buffer: validGlb(),
      }),
    ).not.toThrow();
    expect(() =>
      assertHostReadMediaAllowed({
        filePath: "spoof.glb",
        contentType: GLB_MIME,
        kind: "document",
        buffer: Buffer.from("<html>nope</html>"),
      }),
    ).toThrow();
  });
});
