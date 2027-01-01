// @vitest-environment node
import path from "node:path";
import { build, normalizePath } from "vite";
import { expect, it } from "vitest";
import { resolveSourcePackageAliasesForVite } from "../../vite.config.ts";

it("schedules question expiry without shipping runtime timeout settings to the browser", async () => {
  const entry = normalizePath(path.join(import.meta.dirname, "question-prompt.ts"));
  const result = await build({
    configFile: false,
    publicDir: false,
    logLevel: "silent",
    resolve: { alias: resolveSourcePackageAliasesForVite() },
    build: {
      write: false,
      sourcemap: "hidden",
      rolldownOptions: {
        input: entry,
        preserveEntrySignatures: "strict",
        external: (id, importer) => importer === entry && id.startsWith("."),
      },
    },
  });
  if (Array.isArray(result) || !("output" in result)) {
    throw new Error("Expected one in-memory build");
  }
  const sources = result.output.flatMap((asset) =>
    asset.type === "chunk" ? (asset.map?.sources ?? []) : [],
  );
  expect(sources).toContainEqual(expect.stringMatching(/\/question-prompt\.ts$/));
  expect(sources).toContainEqual(expect.stringMatching(/\/number-coercion\.ts$/));
  expect(sources).not.toContainEqual(expect.stringMatching(/\/timeout-defaults\.ts$/));
});
