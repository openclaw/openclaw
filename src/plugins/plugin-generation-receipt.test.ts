import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "./plugin-generation-metrics.js";
import { createPluginGenerationReceipt } from "./plugin-generation-receipt.js";
import { hashPluginSourceFile } from "./plugin-source-file.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

function fixture() {
  const root = fs.realpathSync(temp.make("plugin-generation-receipt-"));
  const files = [
    ["package.json", '{"name":"fixture"}'],
    ["index.cjs", "exports.value = 42;"],
    ["native.node", "native fixture bytes"],
    ["data.txt", "x".repeat(100_000)],
  ].map(([name, content]) => {
    const target = path.join(root, name!);
    fs.writeFileSync(target, content!);
    return { target, native: name === "native.node", sizeBytes: Buffer.byteLength(content!) };
  });
  return { root, files };
}

function record(
  root: string,
  files: ReturnType<typeof fixture>["files"],
  prepared: Parameters<typeof createPluginGenerationReceipt>[0],
  copyFed: boolean,
) {
  const receipt = createPluginGenerationReceipt(prepared);
  receipt.marker("package-0\0");
  for (const file of files) {
    receipt.marker(`file\0${path.basename(file.target)}\0`);
    const stream = copyFed && !file.native ? receipt.streamHash() : undefined;
    const content =
      copyFed || file.native ? hashPluginSourceFile(file.target, root, stream) : undefined;
    receipt.file({
      target: file.target,
      boundary: root,
      sizeBytes: file.sizeBytes,
      native: file.native,
      prepared: content,
      copied: copyFed && !file.native,
      onContent: () => {},
    });
  }
  return receipt.finish();
}

it.each([
  ["without a prior native receipt", false],
  ["with a stale prior native receipt", true],
] as const)(
  "builds the copy-fed receipt %s without rereading copied files",
  (_label, stalePrior) => {
    const { root, files } = fixture();
    const prior = stalePrior ? { signature: "stale", sourceDigest: "stale" } : undefined;
    const reread = record(root, files, prior, false);
    const metrics = createPluginGenerationMetrics();
    const streamed = withPluginGenerationMetrics(metrics, () => record(root, files, prior, true));
    expect(streamed).toEqual(reread);
    const copiedBytes = files
      .filter((file) => !file.native)
      .reduce((total, file) => total + file.sizeBytes, 0);
    const nativeBytes = files.find((file) => file.native)!.sizeBytes;
    const copiedAfterNative = files
      .slice(files.findIndex((file) => file.native) + 1)
      .reduce((total, file) => total + file.sizeBytes, 0);
    expect(metrics.hashReadBytes).toBe(
      copiedBytes + nativeBytes + (stalePrior ? nativeBytes + copiedAfterNative : nativeBytes),
    );
  },
);

it("matches a prior receipt without rereading copied files", () => {
  const { root, files } = fixture();
  const prior = record(root, files, undefined, false);
  const metrics = createPluginGenerationMetrics();
  const matched = withPluginGenerationMetrics(metrics, () => record(root, files, prior, true));
  expect(matched).toEqual(prior);
  expect(metrics.receiptFileReads).toBe(0);
});
