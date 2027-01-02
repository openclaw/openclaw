import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/perf/sandbox-projection-fetch-fixture.mjs");
const node = process.versions.bun ? "node" : process.execPath;
const base = "c1b1c305399bb0764becbd7437d1883e63ea021c";
const heads = [
  "43b060e74e719707e9087d25c65b40544a1b38ad",
  "43e4c03f11a620781758a37ef3389569154d2961",
  "edef76ea5f536fbc7c15a30e09130027209d19a3",
];

function generate(output: string, args: string[], env = process.env) {
  return spawnSync(node, [script, "--output", output, ...args], {
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

it("reproduces the projection history, checked-out bytes and fetch report", () => {
  const output = path.join(tempDirs.make("projection-fetch-"), "space & café");
  const dimensions = ["--files=5", "--file-bytes=1600", "--revisions=3", "--updates=2"];
  const result = generate(output, dimensions);
  expect(result.status, result.stderr).toBe(0);
  const source = realpathSync(path.join(output, "source"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", source, ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull },
      encoding: "utf8",
    }).trim();
  const report = JSON.parse(readFileSync(path.join(output, "fixture.json"), "utf8"));
  expect(JSON.parse(result.stdout)).toEqual(report);
  expect(fileURLToPath(report.insteadOf)).toBe(source);
  expect(report).toEqual({
    source,
    base,
    heads,
    remote: "https://github.com/example/projection.git",
    insteadOf: expect.any(String),
    files: 5,
    currentTreeBytes: 8000,
    historyRevisions: 3,
    updatedPathsPerRevision: 2,
    gitCountObjects: git("count-objects", "-v"),
    elapsedSeconds: expect.any(Number),
  });
  const refs = git("rev-parse", "main", "pr-1", "pr-2", "pr-3").split(/\r?\n/u);
  expect(refs).toEqual([base, ...heads]);
  const checkedOut = readFileSync(path.join(source, "src/d0000/file00000.ts"));
  expect(createHash("sha256").update(checkedOut).digest("hex")).toBe(
    "0103110c0e2ff38013210a7ef113f0692dfc2274f69cd37a9bf0b48c2019e433",
  );
});

it("preserves an occupied output and rejects invalid dimensions before creating a fixture", () => {
  const root = tempDirs.make("projection-refusal-");
  const sentinel = path.join(root, "fixture.json");
  writeFileSync(sentinel, "previous fixture");
  const occupied = generate(root, []);
  expect(occupied.status).toBe(1);
  expect(readFileSync(sentinel, "utf8")).toBe("previous fixture");
  expect(existsSync(path.join(root, "source"))).toBe(false);
  const output = path.join(root, "invalid");
  for (const args of [
    ["--files", "0"],
    ["--files", "７"],
    ["--file-b", "12"],
    ["--revisions", "2"],
    ["--files", "3", "--updates", "4"],
  ]) {
    const invalid = generate(output, args);
    expect(invalid.status, invalid.stderr).toBe(2);
    expect(invalid.stdout).toBe("");
    expect(existsSync(output)).toBe(false);
  }
});

it.skipIf(process.platform === "win32")(
  "reports the refusing fast-import exit and preserves its log",
  () => {
    const root = tempDirs.make("projection-import-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = fast-import ]; then',
        "  exec 0<&-",
        "  echo 'fixture refused fast-import' >&2",
        "  exit 42",
        "fi",
        'PATH=${PATH#*:} exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const output = path.join(root, "fixture");
    const dimensions = ["--files=96", "--file-bytes=65536", "--revisions=3", "--updates=2"];
    const result = generate(output, dimensions, {
      ...process.env,
      PATH: [bin, process.env.PATH].join(path.delimiter),
    });
    const log = path.join(realpathSync(output), "fast-import.log");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`fast-import failed (42); inspect ${log}`);
    expect(readFileSync(log, "utf8")).toBe("fixture refused fast-import\n");
    expect(result.stdout).toBe("");
    expect(existsSync(path.join(output, "fixture.json"))).toBe(false);
  },
);
