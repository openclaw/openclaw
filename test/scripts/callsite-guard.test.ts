import { pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import type { CreateSnapshotParams } from "typescript/sync";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCallsiteGuard } from "../../scripts/lib/callsite-guard.mts";
import { collectCallExpressionLines, unwrapExpression } from "../../scripts/lib/ts-guard-utils.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const stats = vi.hoisted(() => ({
  snapshots: 0,
  created: 0,
  disposed: 0,
  live: 0,
  peak: 0,
  closed: 0,
}));
vi.mock("typescript/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("typescript/sync")>();
  return {
    ...actual,
    API: class {
      private native: InstanceType<typeof actual.API>;
      constructor(options: ConstructorParameters<typeof actual.API>[0]) {
        this.native = new actual.API(options);
      }
      get createSnapshot() {
        return (options: CreateSnapshotParams) => {
          stats.snapshots++;
          return this.native.createSnapshot(options);
        };
      }
      get createSourceFile() {
        return (fileName: string, content: string) => {
          const source = this.native.createSourceFile(fileName, content);
          stats.created++;
          stats.live++;
          stats.peak = Math.max(stats.peak, stats.live);
          return {
            sourceFile: source.sourceFile,
            [Symbol.dispose]() {
              source[Symbol.dispose]();
              stats.disposed++;
              stats.live--;
            },
          };
        };
      }
      close() {
        this.native.close();
        stats.closed++;
      }
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  Object.assign(stats, { snapshots: 0, created: 0, disposed: 0, live: 0, peak: 0, closed: 0 });
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

function fixture({ escapedOnly = false }: { escapedOnly?: boolean } = {}) {
  const root = dirs.make("openclaw-callsite-guard-");
  const { write, file } = fixtureFiles(root);
  write("package.json", "{}");
  write("pnpm-workspace.yaml", "packages: []\n");
  write("src/a.ts", "blocked();\n(blocked as () => void)();\nbl\\u006fcked();\n");
  write("src/b.tsx", "const view = <div />;\nblocked();\n");
  write("src/unrelated.ts", "export const value = 1;\n");
  if (escapedOnly) {
    write("src/escaped.ts", "bl\\u006fcked();\n");
  }
  write("src/skip.ts", "blocked();\n");
  write("src/ignored.test.ts", "blocked();\n");
  return {
    importMetaUrl: pathToFileURL(file("scripts/guard.mts")).href,
    sourceRoots: ["src"],
    skipRelativePath: (relative: string) => relative === "src/skip.ts",
    header: "Forbidden calls:",
    footer: "Use the owner.",
  };
}

it.each([true, false])(
  "keeps callsite policy and releases syntax files (sort=%s)",
  async (sort) => {
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    await runCallsiteGuard({
      ...fixture(),
      sourceRoots: [
        "src/a.ts",
        "src/b.tsx",
        "src/unrelated.ts",
        "src/skip.ts",
        "src/ignored.test.ts",
      ],
      sortViolations: sort,
      allowCallsite: (site) => site === "src/a.ts:1",
      findCallLines: (_content, _file, source) =>
        collectCallExpressionLines(source, (call) => {
          const callee = unwrapExpression(call.expression);
          return ts.isIdentifier(callee) && callee.text === "blocked" ? callee : null;
        }).toReversed(),
    });
    expect(output.mock.calls.map(([line]) => line)).toEqual([
      "Forbidden calls:",
      ...(sort ? ["- src/a.ts:2", "- src/a.ts:3"] : ["- src/a.ts:3", "- src/a.ts:2"]),
      "- src/b.tsx:2",
      "Use the owner.",
    ]);
    expect(process.exitCode).toBe(1);
    expect(stats).toEqual({ snapshots: 0, created: 3, disposed: 3, live: 0, peak: 1, closed: 1 });
  },
);

it("skips irrelevant syntax without losing escaped or TSX callsites", async () => {
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  await runCallsiteGuard({
    ...fixture({ escapedOnly: true }),
    shouldParseSource: (content) => content.includes("blocked") || content.includes("\\"),
    findCallLines: (_content, _file, source) =>
      collectCallExpressionLines(source, (call) => {
        const callee = unwrapExpression(call.expression);
        return ts.isIdentifier(callee) && callee.text === "blocked" ? callee : null;
      }),
  });
  expect(output.mock.calls.map(([line]) => line)).toEqual([
    "Forbidden calls:",
    "- src/a.ts:1",
    "- src/a.ts:2",
    "- src/a.ts:3",
    "- src/b.tsx:2",
    "- src/escaped.ts:1",
    "Use the owner.",
  ]);
  expect(stats).toEqual({ snapshots: 0, created: 3, disposed: 3, live: 0, peak: 1, closed: 1 });
});

it("releases the source and compiler when the scanner throws", async () => {
  await expect(
    runCallsiteGuard({
      ...fixture(),
      findCallLines: () => {
        throw new Error("scanner failed");
      },
    }),
  ).rejects.toThrow("scanner failed");
  expect(stats).toEqual({ snapshots: 0, created: 1, disposed: 1, live: 0, peak: 1, closed: 1 });
  expect(process.exitCode).toBe(previousExitCode);
});
