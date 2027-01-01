import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const runner = resolveTestNodeExecPath();
const script = path.resolve("scripts/perf/sandbox-pnpm-home-measure.mjs");

function fixture() {
  const base = tempDirs.make("pnpm-home-");
  const bin = path.join(base, "bin");
  mkdirSync(bin);
  const stages = path.join(base, "commands");
  const result = path.join(base, "series");
  const before = path.join(base, "before.json");
  const after = path.join(base, "after.json");
  const tasks = ["/workspace/tmp/alpha", "/workspace/tmp/beta"];
  writeFileSync(before, JSON.stringify(tasks.map((workdir) => ({ workdir, HOME: workdir }))));
  writeFileSync(after, JSON.stringify(tasks.map((workdir) => ({ workdir, HOME: "/workspace" }))));
  writeFileSync(
    path.join(bin, "docker"),
    [
      "#!/bin/sh",
      "set -eu",
      'printf "%s\\n" "$*" >> "$COMMANDS"',
      'test "$1" = exec',
      'case "$2" in',
      "  --workdir)",
      '    test "$4" = --env && test "$6" = sandbox || exit 22',
      '    case "$3" in',
      '      */AA*) echo "LANE_METRICS 100 99 9 999 999" ;;',
      '      */A1) echo "LANE_METRICS 2.5 1 0.5 80 10" ;;',
      '      */A2) echo "LANE_METRICS 3.5 2 0.5 120 14" ;;',
      '      *) echo "LANE_METRICS 2 2 0.4 119 1" ;;',
      "    esac",
      '    echo "install output" >&2',
      '    case "$MODE" in',
      "      fail) exit 17 ;;",
      '      interrupted) kill -TERM "$$" ;;',
      '      duplicate) echo "LANE_METRICS 1 1 1 1 1" ;;',
      "    esac ;;",
      '  --user) test "$3" = 1000:1000 && test "$4" = rig ;;',
      '  rig) case "$3" in',
      '    cat) echo "load" ;;',
      '    sha256sum) echo "source digest" ;;',
      '    findmnt) echo "btrfs" ;;',
      '    btrfs) echo "$*" ;;',
      '    rmdir) if [ "$MODE" = cleanup ]; then exit 12; fi ;;',
      "  esac ;;",
      "  *) exit 25 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const run = (mode = "", pairs = "2") =>
    spawnSync(
      runner,
      [
        script,
        "--rig",
        "rig",
        "--sandbox",
        "sandbox",
        "--source",
        "/evidence/source.tar",
        "--workspace",
        "/workspace",
        "--rig-workspace",
        "/fixture",
        "--pairs",
        pairs,
        "--before-capture",
        before,
        "--after-capture",
        after,
        "--output",
        result,
      ],
      { encoding: "utf8", env: { PATH: bin, COMMANDS: stages, MODE: mode } },
    );
  const read = (file: string) => readFileSync(path.join(result, file), "utf8");
  return { before, after, stages, result, run, read };
}

it("shows the replay options without requiring Docker", () => {
  const child = spawnSync(runner, [script, "--help"], { encoding: "utf8", env: { PATH: "" } });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toContain("--before-capture");
  expect(child.stdout).toContain("--pairs 5");
});

describe.skipIf(process.platform === "win32")("sandbox pnpm HOME replay", () => {
  it("replays the same commands and excludes the two controls from the measured arms", () => {
    const { run, read, stages, before } = fixture();
    const child = run();
    expect(child.status, child.stderr).toBe(0);
    const identity = JSON.parse(read("identity.json"));
    expect(identity).toMatchObject({
      beforeCaptureSha256: createHash("sha256").update(readFileSync(before)).digest("hex"),
      sourceSha256: "source digest",
      filesystem: "btrfs\n",
      args: { pairs: 2, rig_workspace: "/fixture", uid: "1000:1000", before_capture: before },
    });
    const rows = read("results.jsonl")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.map(({ label }) => label)).toEqual(["AA1", "AA2", "A1", "B1", "B2", "A2"]);
    for (const row of rows) {
      const cwd = "/workspace/.openclaw/tmp/pnpm-home-series/" + row.label;
      const home = row.arm === "A" ? cwd : "/workspace";
      expect(row.home).toBe(home);
      expect(row.command).toEqual([
        "docker",
        "exec",
        "--workdir",
        cwd,
        "--env",
        "HOME=" + home,
        "sandbox",
        "/usr/bin/time",
        "-f",
        "LANE_METRICS %e %U %S %M %O",
        "pnpm",
        "install",
        "--frozen-lockfile",
      ]);
      expect(row.nodeModulesExtents).toContain(
        "/fixture/.openclaw/tmp/pnpm-home-series/" + row.label + "/node_modules",
      );
    }
    const summary = JSON.parse(read("summary.json"));
    expect(summary).toMatchObject({
      A: {
        samples: 2,
        wallSeconds: { median: 3, min: 2.5, p95: 3.5, max: 3.5 },
        blockOutputBytes: { median: 6144 },
      },
      B: { samples: 2, blockOutputBytes: { median: 512 } },
      regressionsAtLeast20Percent: ["cpuSeconds"],
      controls: rows.slice(0, 2),
    });
    expect(
      child.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([...rows, summary]);
    const calls = readFileSync(stages, "utf8");
    expect(calls.match(/exec rig rm -rf .+/gu)).toEqual(
      rows.map((row) => "exec rig rm -rf /fixture/.openclaw/tmp/pnpm-home-series/" + row.label),
    );
    expect(calls.trimEnd().split("\n").at(-1)).toBe(
      "exec rig rmdir /fixture/.openclaw/tmp/pnpm-home-series",
    );
    expect(run().status).toBe(1);
    expect(readFileSync(stages, "utf8")).toBe(calls);
    expect(JSON.parse(read("summary.json"))).toEqual(summary);
  });

  it("refuses invalid trials and mismatched HOME decisions before touching Docker", () => {
    const { after, result, run, stages } = fixture();
    expect(run("", "0").stderr).toContain("--pairs must be positive");
    writeFileSync(
      after,
      JSON.stringify([{ workdir: "/workspace/tmp/alpha", HOME: "/workspace/tmp/alpha" }, {}]),
    );
    expect(run().stderr).toContain("Expected workspace HOME");
    expect(existsSync(result)).toBe(false);
    expect(existsSync(stages)).toBe(false);
  });

  it.each(["fail", "duplicate", "interrupted", "cleanup"])(
    "keeps the log and only completed measurements on %s",
    (mode) => {
      const { run, result, read, stages } = fixture();
      const child = run(mode);
      expect(child.status).toBe(1);
      expect(child.stderr.trimEnd().split("\n").at(-1)).toBe(
        "[sandbox-pnpm-home-measure] FAILED (exit 1)",
      );
      expect(read("AA1.log")).toContain("install output");
      if (mode === "cleanup") {
        expect(JSON.parse(read("summary.json"))).toMatchObject({
          A: { samples: 2 },
          B: { samples: 2 },
        });
      } else {
        expect(existsSync(path.join(result, "summary.json"))).toBe(false);
        expect(existsSync(path.join(result, "results.jsonl"))).toBe(false);
        expect(readFileSync(stages, "utf8")).not.toContain("rm -rf");
      }
    },
  );
});
