import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { writePinnedGraph } from "../scripts/gliclass-graph.mjs";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const exporter = fileURLToPath(new URL("../scripts/export-gliclass-instruct.mjs", import.meta.url));
const run = promisify(execFile);

function exportEdge(source: string, output: string) {
  const argv = [exporter, "--model", "edge", "--source", source, "--output", output];
  return run(process.execPath, argv);
}

function words(values: readonly number[]) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => data.writeUInt32LE(value, index * 4));
  return data;
}

it("materializes the exact graph framing, copied tensor and transposed F32 matrix", async () => {
  const directory = tempDirs.make("onnx-graph-");
  const header = Buffer.from(
    JSON.stringify({
      weight: { dtype: "F32", shape: [2, 3], data_offsets: [0, 24] },
      bias: { dtype: "F32", shape: [2], data_offsets: [24, 32] },
    }).padEnd(160),
  );
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(header.length));
  const minusZero = 0x80000000;
  const weight = [0x3f800000, 0x40000000, minusZero, 0x40800000, 0x40a00000, 0x40c00000] as const;
  const bias = [0xbf800000, 0x3e800000];
  const source = join(directory, "model.safetensors");
  await writeFile(source, Buffer.concat([prefix, header, words(weight), words(bias)]));
  const input = await open(source);
  try {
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
    } as const;
    const outputPath = join(directory, "model.onnx");
    const output = await open(outputPath, "wx");
    try {
      await expect(writePinnedGraph(input, output, template)).resolves.toEqual({
        name: "model.onnx",
        size: expected.length,
        sha256: template.sha256,
      });
    } finally {
      await output.close();
    }
    expect(await readFile(outputPath)).toEqual(expected);

    const wrong = await open(join(directory, "mismatch.onnx"), "wx");
    try {
      await expect(
        writePinnedGraph(input, wrong, { ...template, sha256: "0".repeat(64) }),
      ).rejects.toThrow(/recorded size or SHA256/);
    } finally {
      await wrong.close();
    }
  } finally {
    await input.close();
  }
});

it("recognizes an existing output named with trailing current-directory components", async () => {
  const root = tempDirs.make("onnx-output-");
  const existing = join(root, "existing");
  await writeFile(existing, "keep");
  await expect(exportEdge(root, `${existing}${sep}.${sep}.`)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Output already exists; choose a new directory."),
  });
  expect(await readFile(existing, "utf8")).toBe("keep");
});

it.skipIf(process.platform === "win32")("reads the selected checkpoint parent", async () => {
  const root = tempDirs.make("onnx-source-");
  const physical = join(root, "physical");
  await mkdir(join(physical, "leaf"), { recursive: true });
  await writeFile(join(physical, "model.safetensors"), "ordinary incomplete checkpoint");
  const link = join(root, "selected");
  await symlink(join(physical, "leaf"), link);
  await expect(exportEdge(`${link}/..`, join(root, "export"))).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Source model.safetensors has the wrong size or type."),
  });
});
