import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { writeFileSync } from "node:fs";
import nodeModule from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readTestSelectorSourceFacts,
  scanSourceFacts,
} from "../../scripts/lib/test-selector-source-facts.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));

const spawn = vi.mocked(spawnSync);
const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const jitAssertion = "# Check failed: jit_page.has_value().";
const nativeCrashes = [
  { signal: "SIGTRAP", stderr: jitAssertion },
  { signal: "SIGILL", stderr: "" },
] as const;
const crashedScan: SpawnSyncReturns<string> = {
  pid: 12345,
  status: null,
  signal: "SIGTRAP",
  stdout: "partial, invalid scan output",
  stderr: jitAssertion,
  output: [],
};
const files = [{ file: "source.ts", parseImports: true }];
const scan = () => readTestSelectorSourceFacts(process.cwd(), files, [], 1024);
function successfulScan(stdout: string): SpawnSyncReturns<string> {
  return { ...crashedScan, status: 0, signal: null, stderr: "", stdout };
}
function expectScanFailure(message: string, calls: number) {
  expect(scan).toThrow(message);
  expect(spawn).toHaveBeenCalledTimes(calls);
}

beforeEach(() => spawn.mockReset());

it("defers unused type classification until known imports are requested", async () => {
  const cwd = tempDirs.make("openclaw-lazy-type-facts-");
  const file = path.join(cwd, "source.ts");
  writeFileSync(
    file,
    'import type { Shape } from "./types.js"; import { value } from "./runtime.js"; export const result: Shape = value;',
  );
  const strip = vi.spyOn(nodeModule, "stripTypeScriptTypes");
  try {
    const [deferred] = await scanSourceFacts({
      files: [{ file, parseImports: true }],
      terms: [],
      matchingOnly: false,
      classifyTypes: false,
    });
    expect(strip).not.toHaveBeenCalled();
    expect(deferred?.imports).toEqual(["./types.js", "./runtime.js"]);
    expect(deferred?.typeOnlyImports).toEqual([]);
    expect(deferred?.pendingTypeOnlyImports).toBe("all");
    spawn.mockImplementationOnce((command, args, options) =>
      actual.spawnSync(command, args, options),
    );
    const [decoded] = readTestSelectorSourceFacts(
      cwd,
      [{ file: "source.ts", parseImports: true }],
      [],
      1024 * 1024,
      { classifyTypes: false },
    );
    expect(decoded?.pendingTypeOnlyImports).toEqual(deferred?.imports);
    expect(decoded?.pendingTypeOnlyImports).not.toBe(decoded?.imports);
    const [classified] = await scanSourceFacts({
      files: [{ file, classifyKnownImports: decoded!.pendingTypeOnlyImports! }],
      terms: [],
      matchingOnly: false,
    });
    expect(strip).toHaveBeenCalledTimes(1);
    expect(classified?.typeOnlyImports).toEqual(["./types.js"]);
    decoded!.pendingTypeOnlyImports!.length = 0;
    expect(decoded?.imports).toEqual(["./types.js", "./runtime.js"]);
  } finally {
    strip.mockRestore();
  }
});

it("skips deferred type classification for unmatched source terms", async () => {
  const cwd = tempDirs.make("openclaw-matching-type-facts-");
  const file = path.join(cwd, "source.ts");
  writeFileSync(file, 'import type { Shape } from "./types.js"; export const value: Shape = 1;');
  const strip = vi.spyOn(nodeModule, "stripTypeScriptTypes");
  try {
    const requests = [{ file, classifyKnownImports: ["./types.js"] }];
    expect(
      await scanSourceFacts({ files: requests, terms: ["absent"], matchingOnly: true }),
    ).toEqual([null]);
    expect(strip).not.toHaveBeenCalled();
    const [matched] = await scanSourceFacts({
      files: requests,
      terms: ["value"],
      matchingOnly: true,
    });
    expect(matched?.typeOnlyImports).toEqual(["./types.js"]);
    expect(strip).toHaveBeenCalledTimes(1);
  } finally {
    strip.mockRestore();
  }
});

it("keeps configured runtime imports outside pending type classification", () => {
  const cwd = tempDirs.make("openclaw-config-type-facts-");
  writeFileSync(
    path.join(cwd, "vitest.config.ts"),
    'import type { Setup } from "./setup.js"; import type { Shape } from "./types.js"; export default { test: { setupFiles: ["./setup.js"] } };',
  );
  spawn.mockImplementationOnce((command, args, options) =>
    actual.spawnSync(command, args, options),
  );
  const [facts] = readTestSelectorSourceFacts(
    cwd,
    [{ file: "vitest.config.ts", parseImports: true }],
    [],
    1024 * 1024,
    { classifyTypes: false },
  );
  expect(facts?.imports).toEqual(["./setup.js", "./types.js"]);
  expect(facts?.pendingTypeOnlyImports).toEqual(["./types.js"]);
});

it.each([true, false])(
  "separates erased leading TSX imports (classifyTypes=%s)",
  async (classifyTypes) => {
    const cases = [
      {
        source: `// import type { Fake } from "./comment.js";
import type { Value } from "./types.js";
import { value, type Shape } from "./runtime.js";
import type from "./default-type.js";
import { type Shape } from "./side-effect.js";
export const view = <div>{value} ·</div>;`,
        erased: ["./types.js"],
        retained: ["./runtime.js", "./default-type.js", "./side-effect.js"],
      },
      ...[
        'import type { Value } from "./types.js"; export const view = <div> // text {import("./types.js")} </div>;',
        String.raw`import type { Value } from "./types.js"; export const view = <div>{requ\u0069re('./types.js')}</div>;`,
        '"import type { Fake } from \'./types.js\'"; import type { Value } from "./types.js"; export const view = <div />;',
      ].map((source) => ({ source, erased: [], retained: ["./types.js"] })),
    ];
    const cwd = tempDirs.make("openclaw-tsx-import-facts-");
    spawn.mockImplementationOnce((command, args, options) =>
      actual.spawnSync(command, args, options),
    );
    const inventory = cases.map(({ source }, index) => {
      const file = `${index}.tsx`;
      writeFileSync(path.join(cwd, file), source);
      return { file, parseImports: true };
    });
    const facts = readTestSelectorSourceFacts(cwd, inventory, [], 1024 * 1024, { classifyTypes });
    for (const [index, { erased, retained }] of cases.entries()) {
      expect(facts[index]?.typeOnlyImports, inventory[index]?.file).toEqual(erased);
      const runtime = facts[index]?.imports.filter(
        (specifier) => !facts[index]?.typeOnlyImports.includes(specifier),
      );
      expect(runtime, inventory[index]?.file).toEqual(expect.arrayContaining(retained));
    }
  },
);

describe("test selector native crash recovery", () => {
  it.each(nativeCrashes)(
    "rescans without workers after $signal and preserves complete facts and request order",
    async (crash) => {
      const cwd = tempDirs.make("openclaw-source-scan-recovery-");
      writeFileSync(path.join(cwd, "first.ts"), 'import "./first.js"; const needle: number = 1;');
      writeFileSync(path.join(cwd, "last.ts"), 'import "./last.js"; const needle: number = 2;');
      const hook = path.join(cwd, "forbid-workers.mjs");
      writeFileSync(
        hook,
        `import os from "node:os";
import workers from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
os.availableParallelism = () => 2;
workers.Worker = class { constructor() { throw new Error("Recovery started a scan worker"); } };
syncBuiltinESMExports();`,
      );
      spawn
        .mockReturnValueOnce({ ...crashedScan, ...crash })
        .mockImplementationOnce((command, args, options) =>
          actual.spawnSync(command, ["--import", hook, ...(args ?? [])], options),
        );
      const inventory = Array.from({ length: 600 }, (_, index) => ({
        file: ["first.ts", "missing.ts", "last.ts"][index % 3]!,
        parseImports: true,
      }));
      expect(
        readTestSelectorSourceFacts(cwd, inventory, ["needle"], 1024 * 1024, {
          matchingOnly: true,
        }),
      ).toEqual(
        inventory
          .filter(({ file }) => file !== "missing.ts")
          .map(({ file }) => ({
            file,
            imports: [`./${file.replace(".ts", ".js")}`],
            mocks: [],
            workerExports: [],
            typeOnlyImports: [],
            matches: ["needle"],
            references: ["needle"],
          })),
      );
      expect(spawn).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { status: 1, signal: null, stderr: "SyntaxError: invalid source" },
    { signal: "SIGTERM", stderr: jitAssertion },
    { signal: "SIGTRAP", stderr: "# Check failed: unrelated assertion" },
    { error: new Error("output overflow"), stderr: jitAssertion },
  ] as const)("does not retry ordinary failures or cancellation (%j)", (failure) => {
    spawn.mockReturnValue({ ...crashedScan, ...failure });
    expectScanFailure("Test selector source scan failed", 1);
  });

  it("fails after one unsuccessful recovery attempt", () => {
    spawn.mockReturnValue(crashedScan);
    expectScanFailure(jitAssertion, 2);
  });

  it("still rejects an incomplete result from recovery", () => {
    spawn.mockReturnValueOnce(crashedScan).mockReturnValueOnce(successfulScan("[]"));
    expectScanFailure("Invalid test selector source scan row count", 2);
  });
});
