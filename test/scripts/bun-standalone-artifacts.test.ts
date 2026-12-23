import fs from "node:fs";
import vm from "node:vm";
import { parse as parseAcorn } from "acorn";
import { describe, expect, it } from "vitest";
import { createStandaloneArtifactAdapter } from "../../scripts/lib/bun-standalone-artifacts.mjs";
import { createStandaloneParser } from "../../scripts/lib/bun-standalone-parser.mjs";
import { createStandaloneSourceParser } from "../../scripts/lib/bun-standalone-source-parser.mjs";

const runtimeRoot = "/removed-build/runtime";
const parsers = [
  { name: "Acorn", parse: createStandaloneParser(parseAcorn), typed: false },
  { name: "Babel ESTree", parse: createStandaloneSourceParser(), typed: true },
];

describe.each(parsers)("standalone artifact syntax contract: $name", ({ parse, typed }) => {
  function transform(contents: string) {
    return createStandaloneArtifactAdapter({
      runtimeRoot,
      embeddedPaths: { "dist/extensions/example/index.js": "/$bunfs/root/example.js" },
      parse,
    }).transform({ filename: `${runtimeRoot}/dist/owner.mjs`, contents });
  }

  it.runIf(typed)("accepts every current plugin source", () => {
    const directory = new URL("../../src/plugins/", import.meta.url);
    const adapted = fs
      .readdirSync(directory)
      .toSorted()
      .filter((name) => name.endsWith(".ts") && !/\.(?:d|test)\.ts$/u.test(name))
      .filter((name) => transform(fs.readFileSync(new URL(name, directory), "utf8")).count > 0);
    expect(adapted).toEqual(["plugin-module-loader-cache.ts"]);
  });

  it("admits the image plugin before running fallback counters", () => {
    const adapted =
      transform(`const counters = { calls: 0, nativeHits: 0, sourceTransformFallbacks: 0, sourceTransformForced: 0 };
function load(target) { return invoke(() => {
  counters.calls += 1;
  counters.nativeHits += 1;
  counters.sourceTransformFallbacks += 1;
  counters.sourceTransformForced += 1;
  return "fallback";
}); }
({ load, counters });`);
    expect(adapted.count).toBe(1);
    const loaded = vm.runInNewContext(adapted.contents, {
      invoke: (callback: () => unknown) => callback(),
      __openclawStandaloneLoadPluginModule: (target: string) =>
        target === "embedded" ? { moduleExport: "image" } : undefined,
    });
    expect(loaded.load("embedded")).toBe("image");
    expect(loaded.counters).toEqual({
      calls: 1,
      nativeHits: 1,
      sourceTransformFallbacks: 0,
      sourceTransformForced: 0,
    });
    expect(loaded.load("external")).toBe("fallback");
    expect(loaded.counters).toEqual({
      calls: 2,
      nativeHits: 2,
      sourceTransformFallbacks: 1,
      sourceTransformForced: 1,
    });
  });
});
