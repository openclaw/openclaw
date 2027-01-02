import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const node = process.versions.bun ? "node" : process.execPath;
const script = path.resolve("scripts/perf/publication-ref-completeness-fixture.mjs");
const failure = "[publication-ref-completeness-fixture] FAILED (exit 1)";

function run(args: string[], options: Pick<SpawnSyncOptions, "cwd" | "env"> = {}) {
  return spawnSync(node, [script, ...args], { ...options, encoding: "utf8", timeout: 15000 });
}

it("explains the single-root command before making a fixture", () => {
  const root = tempDirs.make("publication-usage-");
  const output = path.join(root, "new");
  const help = run(["--help"], { cwd: root });
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toContain("<new-root>");
  for (const args of [[], [output, "extra"]]) {
    const invalid = run(args, { cwd: root });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain(help.stdout.trim());
    expect(invalid.stderr.trim().split("\n").at(-1)).toBe(failure);
  }
  expect(existsSync(output)).toBe(false);
});

it.runIf(process.platform !== "darwin")(
  "refuses unavailable native timing before creating the output",
  () => {
    const output = path.join(tempDirs.make("publication-clock-"), "new");
    const result = run([output]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("macOS time -l");
    expect(result.stdout).toBe("");
    expect(existsSync(output)).toBe(false);
  },
);

it.runIf(process.platform === "darwin")(
  "keeps occupied output and surfaces a failed import under the physical parent",
  () => {
    const root = tempDirs.make("publication-import-");
    const nested = path.join(root, "store", "nested");
    mkdirSync(nested, { recursive: true });
    symlinkSync(nested, path.join(root, "alias"));
    const sentinel = path.join(root, "shape.json");
    writeFileSync(sentinel, "keep");
    const occupied = run([root]);
    expect(occupied.status).toBe(1);
    expect(occupied.stderr).toContain("EEXIST");
    expect(readFileSync(sentinel, "utf8")).toBe("keep");
    expect(existsSync(path.join(root, "origin.git"))).toBe(false);

    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$3" = fast-import ]; then',
        "  exec 0<&-",
        "  echo 'import refused' >&2",
        "  exit 42",
        "fi",
        'PATH=${PATH#*:} exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const result = run(["alias/../space & café"], {
      cwd: root,
      env: { ...process.env, PATH: ["bin", process.env.PATH].join(path.delimiter) },
    });
    expect(result.status, result.stderr).toBe(1);
    const output = realpathSync.native(path.join(root, "store", "space & café"));
    const log = path.join(output, "fast-import.log");
    expect(result.stderr).toContain("fast-import failed (42)");
    expect(result.stderr.trim().split("\n").at(-1)).toBe(failure);
    expect(readFileSync(log, "utf8")).toBe("import refused\n");
    expect(existsSync(path.join(root, "space & café"))).toBe(false);
    expect(existsSync(path.join(output, "shape.json"))).toBe(false);
    expect(existsSync(path.join(output, "results.json"))).toBe(false);
    expect(result.stdout).toBe("");
  },
  20000,
);
