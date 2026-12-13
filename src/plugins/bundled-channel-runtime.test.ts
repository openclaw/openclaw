/** Verifies bundled channel plugin runtime loading and channel ownership. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBundledChannelPlugin } from "../channels/plugins/bundled.js";
import {
  listBundledChannelPluginMetadata,
  resolveBundledChannelGeneratedPath,
} from "./bundled-channel-runtime.js";
import * as metadataSnapshot from "./plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";

const tempRoots: string[] = [];

function createTempRoot(): string {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-empty-bundled-root-"));
  tempRoots.push(tempRoot);
  return tempRoot;
}

afterEach(() => {
  for (const tempRoot of tempRoots.splice(0)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("bundled channel runtime metadata", () => {
  it("does not materialize unrelated runtime metadata for a channel miss", () => {
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ id: "alpha", channels: ["alpha"] }],
    });
    const manifest = snapshot.plugins[0]!;
    const root = manifest.rootDir;
    const readRoot = vi.fn(() => root);
    Object.defineProperty(manifest, "rootDir", { get: readRoot });
    using resolveSnapshot = vi
      .spyOn(metadataSnapshot, "resolvePluginMetadataSnapshot")
      .mockReturnValue(snapshot);

    expect(getBundledChannelPlugin("missing-channel")).toBeUndefined();
    expect(resolveSnapshot).toHaveBeenCalled();
    expect(readRoot).not.toHaveBeenCalled();
  });

  it("preserves explicit missing bundled scan roots", () => {
    const tempRoot = createTempRoot();
    const missingScanDir = path.join(tempRoot, "missing-extensions");

    expect(
      listBundledChannelPluginMetadata({ rootDir: tempRoot, scanDir: missingScanDir }),
    ).toStrictEqual([]);
  });

  it("prefers package-local dist entries over source checkout channel entries", () => {
    const tempRoot = createTempRoot();
    const pluginRoot = path.join(tempRoot, "extensions", "slack");
    fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, "index.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(path.join(pluginRoot, "dist", "index.js"), "export default {};\n", "utf8");

    expect(
      resolveBundledChannelGeneratedPath(
        tempRoot,
        {
          source: "./index.ts",
          built: "index.js",
        },
        "slack",
        path.join(tempRoot, "extensions"),
      ),
    ).toBe(path.join(pluginRoot, "dist", "index.js"));
  });

  it("prefers package-local dist entries for absolute installed registry sources", () => {
    const tempRoot = createTempRoot();
    const pluginRoot = path.join(tempRoot, "extensions", "slack");
    const builtScanRoot = path.join(tempRoot, "dist", "extensions");
    fs.mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(builtScanRoot, "slack"), { recursive: true });
    fs.writeFileSync(path.join(pluginRoot, "index.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(path.join(pluginRoot, "dist", "index.js"), "export default {};\n", "utf8");

    expect(
      resolveBundledChannelGeneratedPath(
        tempRoot,
        {
          source: path.join(pluginRoot, "index.ts"),
          built: path.join(pluginRoot, "index.ts"),
        },
        "slack",
        builtScanRoot,
      ),
    ).toBe(path.join(pluginRoot, "dist", "index.js"));
  });
});
