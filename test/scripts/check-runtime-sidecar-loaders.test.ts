import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import {
  collectRuntimeSidecarLoaderViolations,
  collectTsdownEntrySources,
  findRuntimeSidecarLoaderViolations,
} from "../../scripts/check-runtime-sidecar-loaders.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());
const requirePrelude =
  'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n';

function check(source: string, entries: string[] = []) {
  const file = "src/example/example-registry.ts";
  const ast = parser.parseSourceFile(file, source);
  return expect(findRuntimeSidecarLoaderViolations(source, file, new Set(entries), ast));
}

it("allows hidden createRequire runtime sidecars when the source is an explicit build entry", () => {
  check(`${requirePrelude}require("./example-control.runtime.js");`, [
    "src/example/example-control.runtime.ts",
  ]).toStrictEqual([]);
});

it("resolves candidate arrays used by source/build fallback loops", () => {
  check(`${requirePrelude}
    const CANDIDATES = ["./control.runtime.js", "./control.runtime.ts"] as const;
    for (const candidate of CANDIDATES) { require(candidate); }
  `).toEqual([
    {
      line: 5,
      specifier: "./control.runtime.js",
      sourcePath: "src/example/control.runtime.ts",
      reason:
        'hidden local runtime loader "./control.runtime.js" resolves to src/example/control.runtime.ts, but that source is not an explicit tsdown entry',
    },
  ]);
});

it("ignores bundler-visible dynamic imports", () => {
  check(
    'const runtimePromise: Promise<typeof import("./control.runtime.js")> = import("./control.runtime.js");',
  ).toStrictEqual([]);
});

it("collects explicit tsdown entry sources", () => {
  const entry = {
    index: "src/index.ts",
    "example-control.runtime": "src/example/example-control.runtime.ts",
  };
  expect(collectTsdownEntrySources([{ entry }])).toEqual(
    new Set(["src/index.ts", "src/example/example-control.runtime.ts"]),
  );
});

it("scans aliased and escaped imports while retaining entry and file exclusions", async () => {
  const root = tempDirs.make("runtime-sidecar-scan-");
  const alias =
    'import { createRequire as makeRequire } from "node:module"; const load = makeRequire(import.meta.url);';
  const escaped = String.raw`import { create\u0052equire as makeRequire } from "node:module"; const load = makeRequire(import.meta.url);`;
  expect(escaped.includes("createRequire")).toBe(false);
  const fixtures = {
    "src/aliased.ts": `${alias} load("./aliased.runtime.js");`,
    "src/escaped.ts": `${escaped} load("./escaped.runtime.js");`,
    "extensions/example/loader.ts": `${alias} load("./sidecar.runtime.js");`,
    "src/explicit.ts": `${alias} load("./explicit.runtime.js");`,
    "src/ignored.d.ts": `${alias} load("./ignored.runtime.js");`,
    "src/ignored.test.ts": `${alias} load("./ignored.runtime.js");`,
    "src/unrelated.ts": "export const value = 1;",
  };
  for (const [file, text] of Object.entries(fixtures)) {
    const filePath = path.join(root, file);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, text);
  }
  const violations = await collectRuntimeSidecarLoaderViolations(
    root,
    new Set(["src/explicit.runtime.ts"]),
  );
  expect(violations.map(({ sourcePath }) => sourcePath).toSorted()).toEqual([
    "extensions/example/sidecar.runtime.ts",
    "src/aliased.runtime.ts",
    "src/escaped.runtime.ts",
  ]);
});
