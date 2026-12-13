import fs from "node:fs";
import path from "node:path";
import { build } from "tsdown";
import { expect, it } from "vitest";
import { collectPackageDistImportErrors } from "../../scripts/lib/package-dist-imports.mjs";
import buildConfigs from "../../tsdown.config.ts";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("ships a complete Crabbox staging import closure for worker bootstrap", async () => {
  const selected = buildConfigs.find(
    (config) =>
      config.entry && typeof config.entry === "object" && "crabbox-wrapper" in config.entry,
  );
  if (!selected) {
    throw new Error("Missing Crabbox wrapper build config");
  }
  const outDir = fs.realpathSync(createTempDir("crabbox-staging-build-"));
  const { bundles } = await build({
    ...selected,
    entry: Object.fromEntries(
      Object.entries(selected.entry!).filter(([name]) => name.startsWith("crabbox-")),
    ),
    config: false,
    outDir,
    dts: false,
    sourcemap: false,
    logLevel: "silent",
  });
  try {
    const chunks = bundles.flatMap((bundle) => bundle.chunks);
    const files = chunks.map((chunk) => `dist/${chunk.fileName}`);
    expect(files).toContain("dist/crabbox-wrapper.js");
    expect(files).toContain("dist/crabbox-staging-writer-owner.js");
    expect(
      collectPackageDistImportErrors({
        files,
        readText: (file) => fs.readFileSync(path.join(outDir, file.slice(5)), "utf8"),
      }),
    ).toEqual([]);
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});
