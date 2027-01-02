import { execFileSync, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const script = path.resolve("scripts/perf/sandbox-projection-fetch-fixture.mjs");
const node = process.versions.bun ? "node" : process.execPath;
const base = "873dbef27fe47aa751d9744d5f074bbd9d689d25";
const heads = [
  "303dae4cc1161ff4f08c220b2048f1c45ba41da0",
  "f000c74ff383ea1a8320335f40bfee30feb86c97",
  "9169006f603fa846748bf5d468d99b89c4ca4971",
];

function generate(
  output: string,
  args: string[],
  options: Pick<SpawnSyncOptions, "cwd" | "env"> = {},
) {
  return spawnSync(node, [script, "--output", output, ...args], {
    ...options,
    encoding: "utf8",
    timeout: 10_000,
  });
}

it("reproduces the projection history, multi-chunk file bytes and fetch report", () => {
  const cwd = tempDirs.make("projection-fetch-");
  const output = path.join(cwd, "space & café");
  const dimensions = ["--files=5", "--file-bytes=131073", "--revisions=3", "--updates=2"];
  const result = generate("./space & café/.", dimensions, { cwd });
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
    currentTreeBytes: 655365,
    historyRevisions: 3,
    updatedPathsPerRevision: 2,
    gitCountObjects: git("count-objects", "-v"),
    elapsedSeconds: expect.any(Number),
  });
  const refs = git("rev-parse", "main", "pr-1", "pr-2", "pr-3").split(/\r?\n/u);
  expect(refs).toEqual([base, ...heads]);
  const checkedOut = readFileSync(path.join(source, "src/d0000/file00000.ts"));
  expect(createHash("sha256").update(checkedOut).digest("hex")).toBe(
    "9e5008a71699f7f6eb62c751d9968d9343c8f16a9a35080f52b4911e0f28b1ad",
  );
});

it("preserves an occupied output and rejects invalid dimensions before creating a fixture", () => {
  const root = tempDirs.make("projection-refusal-");
  const sentinel = path.join(root, "fixture.json");
  writeFileSync(sentinel, "previous fixture");
  for (const occupied of [root, `${root}/.`, "."]) {
    expect(generate(occupied, [], { cwd: root }).status).toBe(1);
  }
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

it.skipIf(process.platform === "win32")("creates the fixture under the physical parent", () => {
  const root = tempDirs.make("projection-parent-");
  const nested = path.join(root, "store", "nested");
  mkdirSync(nested, { recursive: true });
  const alias = path.join(root, "alias");
  symlinkSync(nested, alias);
  const sentinel = path.join(root, "fixture");
  writeFileSync(sentinel, "preserve this file");
  const output = path.join(root, "store", "fixture");
  const result = generate(`${alias}/../fixture/./.`, [
    "--files=3",
    "--file-bytes=128",
    "--revisions=3",
    "--updates=1",
  ]);
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(readFileSync(path.join(output, "fixture.json"), "utf8"));
  expect(report.source).toBe(realpathSync.native(path.join(output, "source")));
  expect(fileURLToPath(report.insteadOf)).toBe(report.source);
  expect(readFileSync(sentinel, "utf8")).toBe("preserve this file");
});

it.skipIf(process.platform === "win32")(
  "selects Git through the caller's relative PATH and reports its fast-import refusal",
  () => {
    const root = tempDirs.make("projection-import-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = -C ]; then operation=$3; else operation=$1; fi',
        'echo "$operation" >> "$HOME/git-commands"',
        'if [ "$operation" = fast-import ]; then',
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
      cwd: root,
      env: { ...process.env, PATH: ["bin", process.env.PATH].join(path.delimiter) },
    });
    const log = path.join(realpathSync(output), "fast-import.log");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`fast-import failed (42); inspect ${log}`);
    expect(readFileSync(path.join(output, "git-commands"), "utf8").split("\n")).toContain("init");
    expect(readFileSync(log, "utf8")).toBe("fixture refused fast-import\n");
    expect(result.stdout).toBe("");
    expect(existsSync(path.join(output, "fixture.json"))).toBe(false);
  },
);
