import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as nativeTypeScript from "../../scripts/lib/native-typescript.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("../../scripts/lib/repo-root.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../scripts/lib/repo-root.mjs")>()),
  resolveRepoRoot: () => fixture.root,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("reports declaration comments across source roots while ignoring tagged and skipped sources", async () => {
  fixture.root = dirs.make("openclaw-deprecated-jsdoc-");
  const { write } = fixtureFiles(fixture.root);
  write(
    "src/a.ts",
    [
      "",
      "/** Legacy alias */",
      "export function old() {}",
      "class Holder {",
      "  // Legacy field",
      "  value = 1;",
      "  /** @deprecated Legacy field */",
      "  tagged = 2;",
      "}",
      'const text = "// Legacy alias";',
    ].join("\r\n"),
  );
  write("src/view.tsx", "// Deprecated alias\nexport const View = () => <span />;\n");
  write("src/plain.ts", 'export const text = "// Legacy alias";\n');
  write("src/escaped.ts", 'export const text = "\\u002f\\u002a Legacy alias";\n');
  write("extensions/demo/index.ts", "/** Back-compat alias */\nexport type Old = string;\n");
  write(
    "packages/demo/index.ts",
    "export interface Config {\n  /** Legacy field */\n  old?: string;\n}\n",
  );
  const batchFiles = Array.from(
    { length: 35 },
    (_, index) => `src/batch-${String(index).padStart(2, "0")}.ts`,
  );
  for (const file of batchFiles) {
    write(file, "/** Public value. */\nexport const value = 1;\n");
  }
  for (const file of ["src/ignored.test.ts", "src/ignored.generated.ts", "src/dist/ignored.ts"]) {
    write(file, "/** Legacy alias */\nexport const ignored = 1;\n");
  }
  const previousExitCode = process.exitCode;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const parsedFiles: string[] = [];
  const batchSizes: number[] = [];
  const createParser = nativeTypeScript.createNativeTypeScriptParser;
  const create = vi
    .spyOn(nativeTypeScript, "createNativeTypeScriptParser")
    .mockImplementation((options) => {
      const parser = createParser(options);
      const parse = parser.parseSourceFiles;
      parser.parseSourceFiles = (sources) => {
        batchSizes.push(sources.length);
        for (const source of sources) {
          parsedFiles.push(path.relative(fixture.root, source.fileName).split(path.sep).join("/"));
        }
        return parse(sources);
      };
      return parser;
    });
  try {
    await import("../../scripts/check-deprecated-jsdoc.mts");
    expect(parsedFiles.toSorted((left, right) => left.localeCompare(right))).toEqual(
      [
        "extensions/demo/index.ts",
        "packages/demo/index.ts",
        "src/a.ts",
        "src/plain.ts",
        "src/view.tsx",
        ...batchFiles,
      ].toSorted((left, right) => left.localeCompare(right)),
    );
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(32);
    const lines = error.mock.calls.map(([line]) => String(line));
    expect(lines[0]).toBe("Deprecated JSDoc guard failed:");
    expect(lines.slice(1, -1).toSorted((left, right) => left.localeCompare(right))).toEqual([
      "- extensions/demo/index.ts:2 Old",
      "- packages/demo/index.ts:3 old",
      "- src/a.ts:3 old",
      "- src/a.ts:6 value",
      "- src/view.tsx:2 View",
    ]);
    expect(lines.at(-1)).toBe(
      "Add an @deprecated JSDoc tag or reword the comment if the symbol is not deprecated.",
    );
    expect(lines.at(-2)).toBe("- packages/demo/index.ts:3 old");
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = previousExitCode;
    create.mockRestore();
    error.mockRestore();
  }
});
