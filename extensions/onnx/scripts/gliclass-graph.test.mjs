import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writePinnedGraph } from "./gliclass-graph.mjs";

function words(values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => data.writeUInt32LE(value, index * 4));
  return data;
}

test("materializes the exact graph framing, copied tensor and transposed F32 matrix", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openclaw-onnx-graph-"));
  let input;
  t.after(async () => {
    await input?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const header = Buffer.from(
    JSON.stringify({
      weight: { dtype: "F32", shape: [2, 3], data_offsets: [0, 24] },
      bias: { dtype: "F32", shape: [2], data_offsets: [24, 32] },
    }).padEnd(160),
  );
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.length));
  const negativeZero = 0x80000000;
  const weight = [0x3f800000, 0x40000000, negativeZero, 0x40800000, 0x40a00000, 0x40c00000];
  const bias = [0xbf800000, 0x3e800000];
  const source = join(directory, "model.safetensors");
  await writeFile(source, Buffer.concat([prefix, header, words(weight), words(bias)]));
  input = await open(source);

  const literals = Buffer.from([0x08, 0x11, 0x0a, 0x20, 0x42]);
  const expected = Buffer.concat([
    literals.subarray(0, 2),
    words(bias),
    literals.subarray(2, 4),
    words([weight[0], weight[3], weight[1], weight[4], weight[2], weight[5]]),
    literals.subarray(4),
  ]);
  const template = {
    literals: literals.toString("base64"),
    slots: [
      { offset: 2, tensor: "bias", size: 8, transform: "copy" },
      { offset: 12, tensor: "weight", size: 24, transform: "transpose" },
    ],
    size: expected.length,
    sha256: createHash("sha256").update(expected).digest("hex"),
  };
  const outputPath = join(directory, "model.onnx");
  const output = await open(outputPath, "wx");
  try {
    assert.deepEqual(await writePinnedGraph(input, output, template), {
      name: "model.onnx",
      size: expected.length,
      sha256: template.sha256,
    });
  } finally {
    await output.close();
  }
  assert.deepEqual(await readFile(outputPath), expected);

  const wrong = await open(join(directory, "mismatch.onnx"), "wx");
  try {
    await assert.rejects(
      writePinnedGraph(input, wrong, { ...template, sha256: "0".repeat(64) }),
      /recorded size or SHA256/,
    );
  } finally {
    await wrong.close();
  }
});
