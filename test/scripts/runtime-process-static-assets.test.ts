import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { discoverStandaloneWorkers } from "../../scripts/lib/bun-standalone-workers.mjs";
import { runtimeProcessBuildEntrypoints } from "../../scripts/lib/runtime-process-build-entries.mts";
import {
  copyStaticExtensionAssetsToRuntimeOverlay,
  discoverStaticExtensionAssets,
} from "../../scripts/lib/static-extension-assets.mts";
import {
  createStandaloneRuntimeProcessEntrypoints,
  pluginRuntimeProcessManifest,
} from "../../src/infra/runtime-process-manifest.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("stages compiled process entries and retains genuinely static launchers", () => {
  const checkoutRoot = fileURLToPath(new URL("../../", import.meta.url));
  const rootDir = tempDirs.make("static-process-entries-");
  const runtimeRoot = tempDirs.make("static-process-overlay-");
  const assets = discoverStaticExtensionAssets({
    rootDir: checkoutRoot,
    includeExternalPlugins: true,
  });
  const processAssets: typeof assets = [];
  const names = new Set<string>();
  const plugins = new Set<string>();
  const expected = new Map<string, Buffer>();
  const compiledNames: Record<string, true> = {
    onePasswordSecretResolver: true,
    vaultSecretResolver: true,
  };
  fs.mkdirSync(path.join(runtimeRoot, "dist", "extensions"), { recursive: true });
  for (const [name, entry] of Object.entries(pluginRuntimeProcessManifest)) {
    if (!("build" in entry)) {
      continue;
    }
    names.add(`plugin:${name}`);
    plugins.add(entry.plugin);
    expect(
      runtimeProcessBuildEntrypoints.some((built) => built.distWorkerPath === entry.distWorkerPath),
    ).toBe(false);
    const output = `dist/${entry.distWorkerPath}`;
    const asset = assets.find((candidate) => candidate.dest === output);
    if (!asset) {
      throw new Error(`Missing copy declaration for ${name}`);
    }
    processAssets.push(asset);
    for (const file of [
      asset.src,
      `extensions/${entry.plugin}/package.json`,
      `extensions/${entry.plugin}/openclaw.plugin.json`,
    ]) {
      fs.mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
      fs.copyFileSync(path.join(checkoutRoot, file), path.join(rootDir, file));
    }
    const contents = compiledNames[name]
      ? Buffer.from("export const compiledProcess = true;\n")
      : fs.readFileSync(path.join(checkoutRoot, asset.src));
    expected.set(output, contents);
    if (compiledNames[name]) {
      const compiled = path.join(rootDir, output);
      fs.mkdirSync(path.dirname(compiled), { recursive: true });
      fs.writeFileSync(compiled, contents);
    }
  }
  copyStaticExtensionAssetsToRuntimeOverlay({
    rootDir,
    runtimeRoot: path.join(runtimeRoot, "dist"),
    assets: processAssets,
  });
  for (const [output, contents] of expected) {
    expect(fs.readFileSync(path.join(runtimeRoot, output))).toEqual(contents);
  }
  expect(names.size).toBeGreaterThan(0);
  const declarations = createStandaloneRuntimeProcessEntrypoints(import.meta.url, [...plugins]);
  const selected = Object.fromEntries(
    Object.entries(declarations).filter(([name]) => names.has(name)),
  );
  expect(discoverStandaloneWorkers({ runtimeRoot, runtimeEntrypoints: selected })).toHaveLength(
    names.size,
  );
});
