import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { Header } from "tar/raw";
import { afterEach, describe, expect, it } from "vitest";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import { dependencyArchive } from "../../scripts/perf/projection-write-cost/prepare.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const scripts = resolve("scripts/perf/projection-write-cost");

it("preserves all 500 synthetic payloads and the entry point in a deterministic package", () => {
  const { name, archive } = dependencyArchive(119);
  expect(name).toBe("fixture-dep-119");
  expect(archive.equals(dependencyArchive(119).archive)).toBe(true);
  const tar = gunzipSync(archive);
  let offset = 0;
  function read(file: string) {
    const entry = new Header(tar, offset);
    expect([entry.path, entry.mode, entry.cksumValid]).toEqual(["package/" + file, 0o644, true]);
    const start = offset + 512;
    offset = start + 512 * Math.ceil(entry.size! / 512);
    return tar.subarray(start, start + entry.size!);
  }
  expect(JSON.parse(read("package.json").toString())).toEqual({
    name,
    version: "1.0.0",
    main: "index.cjs",
  });
  expect(read("index.cjs").toString()).toBe("module.exports = 119;\n");
  for (let i = 0; i < 500; i++) {
    const suffix = String(i).padStart(3, "0");
    const expected = Buffer.alloc(17_742, "119-" + suffix + " synthetic dependency payload\n");
    expect(read("lib/file-" + suffix + ".txt").equals(expected)).toBe(true);
  }
  expect(tar.subarray(offset).equals(Buffer.alloc(1024))).toBe(true);
});

function fixture() {
  const root = dirs.make("projection-write-");
  for (const dir of ["mount", "store", "tmp", "home", "bin", "source"]) {
    mkdirSync(join(root, dir));
  }
  const marker = join(root, ".projection-write-fixture");
  writeFileSync(marker, "projection-write-cost-v1\n");
  const bin = join(root, "bin");
  function tool(name: string, body: string) {
    const file = join(bin, name);
    writeFileSync(file, "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o700 });
    return file;
  }
  tool(
    "findmnt",
    'test "$4" = --mountpoint\ncase "$5" in\n */mount) echo "btrfs /dev/loop13 /";;\n */store) echo "tmpfs tmpfs /";;\n *) exit 55;;\nesac',
  );
  tool("wait-for-deletions", 'test "$1" = "$PWD/mount"');
  const node = tool("node", 'test -z "${PNPM_CONFIG_STORE_DIR-}"\necho "fixture child"\nexit 7');
  const pnpm = tool("pnpm", "exit 8");
  const bun = execFileSync(
    requirePinnedBun(),
    ["--no-install", "-e", "process.stdout.write(process.execPath)"],
    { encoding: "utf8", timeout: 15_000 },
  );
  const run = (...args: string[]) =>
    spawnSync(
      bun,
      [
        "--no-install",
        join(scripts, "campaign.mjs"),
        "--root",
        root,
        "--node",
        node,
        "--pnpm",
        pnpm,
        "--tool-dir",
        bin,
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: { PATH: bin, HOME: root, PNPM_CONFIG_STORE_DIR: root },
      },
    );
  const json = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  return { root, marker, tool, run, json };
}

describe.runIf(process.platform === "linux")("projection campaign", () => {
  it("rejects a missing ownership marker and a containing filesystem before any stage", () => {
    const { root, marker, tool, run } = fixture();
    writeFileSync(marker, "wrong\n");
    expect(run("cold").stderr).toContain("projection-write-cost-v1 marker");
    writeFileSync(marker, "projection-write-cost-v1\n");
    tool("findmnt", 'echo "btrfs /dev/sda1 /"');
    expect(run("cold").stderr).toContain("dedicated btrfs loop mount");
    expect(existsSync(join(root, "metrics"))).toBe(false);
  });
  it("reports an unsupported wait only during the initial probe", () => {
    const { root } = fixture();
    const helper = join(root, "compiled-waiter");
    execFileSync("cc", [
      "-std=c17",
      "-Wall",
      "-Wextra",
      "-Werror",
      join(scripts, "wait-for-deletions.c"),
      "-o",
      helper,
    ]);
    expect(execFileSync(helper, ["/proc"], { encoding: "utf8" }).trim()).toBe("unsupported");
    const wait = spawnSync(helper, ["/proc", "256"], { encoding: "utf8" });
    expect(wait.status).toBe(1);
    expect(wait.stderr).toContain("wait for Btrfs subvolume deletion");
    expect(spawnSync(helper, ["/proc", "-1"]).status).toBe(2);
  });
  it.each(["absent", "unsupported"])("requires CLI preflight with an %s native waiter", (mode) => {
    const { root, tool, run, json } = fixture();
    const helper = tool("wait-for-deletions", "echo unsupported");
    if (mode === "absent") {
      rmSync(helper);
    }
    const check = 'test "$*" = "subvolume sync $PWD/mount"';
    tool("btrfs", check + "\necho 'sync denied' >&2\nexit 9");
    const failed = run("cold");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("sync denied");
    expect(existsSync(join(root, "metrics"))).toBe(false);
    tool("btrfs", check);
    expect(run("cold").status).toBe(1);
    expect(json("metrics/cold-create.json").exit).toBe(7);
  });
  it("stops before sampling when the native preflight fails", () => {
    const { root, tool, run } = fixture();
    tool("btrfs", "echo unexpected > cli-invoked");
    tool("wait-for-deletions", "echo 'wait unavailable' >&2\nexit 1");
    const result = run("cold");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("wait unavailable");
    expect(existsSync(join(root, "cli-invoked"))).toBe(false);
    expect(existsSync(join(root, "metrics"))).toBe(false);
  });
  it("rejects a linked or pre-existing store without changing its contents", () => {
    const { root, run } = fixture();
    const dir = join(root, "mount");
    symlinkSync(dir, join(root, "store/builder"), "dir");
    const existing = join(dir, "sentinel");
    writeFileSync(existing, "keep");
    expect(run("cold").stderr).toContain("Expected an unused path");
    expect(readFileSync(existing, "utf8")).toBe("keep");
  });
  it("accounts for a failed child before aborting and preserves the failed log", () => {
    const { root, run, json } = fixture();
    const result = run("cold");
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.trimEnd()).toMatch(/\[projection-write-campaign\] FAILED \(exit 1\)$/u);
    expect(readFileSync(join(root, "logs/cold-create.log"), "utf8")).toBe("fixture child\n");
    const row = json("metrics/cold-create.json");
    expect(row.exit).toBe(7);
    expect(row.maxRssKiB).toBeGreaterThan(0);
    expect(row.wallMs).toBeGreaterThan(0);
    for (const name of [
      "cpuMs",
      "readBytes",
      "writeBytes",
      "cancelledWriteBytes",
      "blockOutputBytes",
    ]) {
      expect(Number.isFinite(row[name])).toBe(true);
    }
    expect(existsSync(join(root, "cold.json"))).toBe(false);
    expect(run("cold").status).toBe(1);
    expect(json("metrics/cold-create.json")).toEqual(row);
  });
  it.each([15, 35])("records the numeric wait status for signal %i", (signal) => {
    const { run, json, tool } = fixture();
    tool("node", "kill -" + signal + " $$");
    const result = run("cold");
    expect(result.status, result.stderr).toBe(1);
    expect(json("metrics/cold-create.json").exit).toBe(-signal);
  });
  it("refreshes the summary after more samples and retains the last complete report on error", () => {
    const { root, run, json } = fixture();
    const results = join(root, "results.jsonl");
    const lines = [1000, 1, 7, 4, 2].map((n, index) => {
      const total = { wallMs: n * 10, cpuMs: n * 20, maxRssKiB: n * 30, writeBytes: n * 100 };
      const stages = Object.fromEntries(
        ["clone", "fetch", "checkout", "install", "test", "build", "diff"].map((stage, i) => [
          stage,
          { wallMs: n + i * 10, cpuMs: n + i, maxRssKiB: n * 2, writeBytes: n * 3 },
        ]),
      );
      return (
        JSON.stringify({
          kind: "owner",
          label: index === 0 ? "aaowner" : "owner" + index,
          total,
          stages,
        }) + "\n"
      );
    });
    const summarize = () => {
      const result = run("summarize");
      expect(result.status, result.stderr).toBe(0);
      return json("summary.json");
    };
    writeFileSync(results, lines.slice(0, 3).join(""));
    const initial = summarize();
    expect(initial.AA).toHaveLength(1);
    expect(initial.owner.samples).toBe(2);
    expect(initial.owner.stages.install.wallMs.median).toBe(34);
    appendFileSync(results, lines.slice(3).join(""));
    const summary = summarize();
    expect(summary.AA).toEqual(initial.AA);
    expect(summary.owner.samples).toBe(4);
    expect(summary.owner.stages.install.wallMs).toEqual({ min: 31, median: 33, max: 37, p95: 37 });
    expect(summary.owner.stages.total.writeBytes).toEqual({
      min: 100,
      median: 300,
      max: 700,
      p95: 700,
    });
    appendFileSync(results, "{");
    expect(run("summarize").status).toBe(1);
    expect(json("summary.json")).toEqual(summary);
    expect(readdirSync(root).filter((entry) => entry.startsWith(".summary-"))).toEqual([]);
  });
  it.each(["symbolic", "hard"])("refuses a %s link in place of the summary", (kind) => {
    const { root, run } = fixture();
    const target = join(root, "sentinel");
    const output = join(root, "summary.json");
    writeFileSync(join(root, "results.jsonl"), '{"kind":"owner","label":"aa1","total":{}}\n');
    writeFileSync(target, "keep");
    (kind === "symbolic" ? symlinkSync : linkSync)(target, output);
    const result = run("summarize");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected an owned report file at summary.json");
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(readFileSync(output, "utf8")).toBe("keep");
  });
});
