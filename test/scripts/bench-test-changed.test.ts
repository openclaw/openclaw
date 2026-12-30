import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatRss,
  parseArgs,
  parseMaxRssBytes,
  resolveBenchRssResult,
} from "../../scripts/bench-test-changed.mts";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

function runBenchTestChanged(args: string[], env = process.env) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/bench-test-changed.mts", ...args],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env,
    },
  );
}

describe("bench-test-changed script", () => {
  it.each([
    { mode: "worktree", consumer: true },
    { mode: "ref", consumer: true },
    { mode: "worktree", consumer: false },
    { mode: "worktree", consumer: true, routedEmpty: true },
  ])("benchmarks $mode changes, consumer=$consumer routedEmpty=$routedEmpty", (testCase) => {
    const { mode, consumer, routedEmpty = false } = testCase;
    const root = createTempDir("openclaw-changed-bench-");
    const env = createNestedGitEnv();
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
        { cwd: root, env, stdio: "pipe" },
      );
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "scripts"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.symlinkSync(
      path.dirname(fileURLToPath(import.meta.resolve("tsx/package.json"))),
      path.join(root, "node_modules/tsx"),
      "junction",
    );
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}\n');
    fs.writeFileSync(
      path.join(root, "vitest.config.ts"),
      'export default { test: { globals: true, include: ["src/**/*.test.ts"], maxWorkers: 1 } };\n',
    );
    // Isolate the root baseline: routing is a separate owner, but Vitest selection is real.
    fs.writeFileSync(
      path.join(root, "scripts/test-projects.mts"),
      [
        'import fs from "node:fs";',
        'fs.writeFileSync("node_modules/routed.json", JSON.stringify(process.argv.slice(2)));',
        routedEmpty ? 'console.error("[test] skipped 0 Vitest shards in 1ms");' : "",
      ].join("\n"),
    );
    const vitestCli = path.join(
      path.dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))),
      "vitest.mjs",
    );
    fs.writeFileSync(
      path.join(root, "scripts/run-vitest.mjs"),
      `await import(${JSON.stringify(pathToFileURL(vitestCli).href)});\n`,
    );
    const source = path.join(root, "src/value.ts");
    fs.writeFileSync(source, "export const value = 42;\n");
    const receipt = path.join(root, "executed.txt");
    if (consumer) {
      fs.writeFileSync(
        path.join(root, "src/value.test.ts"),
        [
          'import fs from "node:fs";',
          'import { value } from "./value.ts";',
          'test("source consumer", () => { expect(value).toBe(42); fs.writeFileSync("executed.txt", String(value)); });',
        ].join("\n"),
      );
    }
    const staged = path.join(root, "src/staged.ts");
    fs.writeFileSync(staged, "export {};\n");
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "fixture");
    fs.appendFileSync(source, "\n");
    if (mode === "ref") {
      git("commit", "--quiet", "-am", "source change");
    } else {
      fs.writeFileSync(staged, "export const edited = true;\n");
      git("add", "src/staged.ts");
      fs.writeFileSync(staged, "export {};\n");
    }
    const result = runBenchTestChanged(
      ["--cwd", root, "--no-rss", ...(mode === "worktree" ? ["--worktree"] : ["--ref", "HEAD^"])],
      env,
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(root, "node_modules/routed.json"), "utf8")),
    ).toEqual(["--changed", mode === "worktree" ? "HEAD" : "HEAD^"]);
    expect(result.stdout.includes("- src/staged.ts")).toBe(mode === "worktree");
    expect(result.status, result.stderr).toBe(consumer && !routedEmpty ? 0 : 1);
    if (routedEmpty) {
      expect(fs.existsSync(receipt)).toBe(false);
      expect(result.stderr).toContain("[bench-test-changed] no tests selected");
      expect(result.stdout).not.toContain("wall=");
    } else if (consumer) {
      expect(fs.readFileSync(receipt, "utf8")).toBe("42");
      expect(result.stdout).toContain("[bench-test-changed] delta wall=");
    } else {
      expect(fs.existsSync(receipt)).toBe(false);
      expect(result.stderr).toContain("No test files found");
      expect(result.stdout).not.toContain("[bench-test-changed] delta wall=");
    }
  });

  it("formats macOS time RSS bytes as MiB", () => {
    expect(parseMaxRssBytes("  2097152  maximum resident set size\n")).toBe(2_097_152);
    expect(parseMaxRssBytes("  2097152kb  maximum resident set size\n")).toBeNull();
    expect(parseMaxRssBytes("  9007199254740993  maximum resident set size\n")).toBeNull();
    expect(parseMaxRssBytes("2097152\nmaximum resident set size\n")).toBeNull();
    expect(formatRss(2_097_152)).toBe("2.0MB");
    expect(formatRss(-1_048_576)).toBe("-1.0MB");
  });

  it("fails RSS-enabled runs when macOS time omits max RSS", () => {
    expect(
      resolveBenchRssResult({
        label: "routed",
        output: "child completed\n",
        rss: true,
        status: 0,
      }),
    ).toEqual({
      maxRssBytes: null,
      output:
        "child completed\n[bench-test-changed] routed missing maximum resident set size from /usr/bin/time -l output\n",
      status: 1,
    });
  });

  it("does not require RSS evidence when RSS collection is disabled", () => {
    expect(
      resolveBenchRssResult({
        label: "root",
        output: "child completed\n",
        rss: false,
        status: 0,
      }),
    ).toEqual({
      maxRssBytes: null,
      output: "child completed\n",
      status: 0,
    });
  });

  it("rejects malformed max worker values", () => {
    expect(() => parseArgs(["--max-workers", "2abc"])).toThrow(
      "--max-workers must be a positive integer",
    );
    expect(() => parseArgs(["--max-workers", "1.5"])).toThrow(
      "--max-workers must be a positive integer",
    );
  });

  it("rejects missing max worker values", () => {
    expect(() => parseArgs(["--max-workers"])).toThrow("--max-workers requires a value");
    expect(() => parseArgs(["--max-workers", "--no-rss"])).toThrow(
      "--max-workers requires a value",
    );
  });

  it("rejects duplicate max worker values", () => {
    expect(() => parseArgs(["--max-workers", "2", "--max-workers", "3"])).toThrow(
      "--max-workers was provided more than once",
    );
  });

  it("rejects unknown options before collecting changed paths", () => {
    const result = runBenchTestChanged(["--max-worker", "4"]);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unknown option: --max-worker");
    expect(result.stderr).not.toContain("at ");
  });
});
