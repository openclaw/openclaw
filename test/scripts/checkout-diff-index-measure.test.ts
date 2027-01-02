import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requirePinnedBun } from "../../scripts/lib/pinned-bun.mts";
import { createFixtureRandomBytes } from "../../scripts/perf/fixture-random.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const script = resolve("scripts/perf/checkout-diff-index-measure.mjs");
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function fixture() {
  const cwd = dirs.make("checkout-diff-");
  const read = (file: string) => readFileSync(join(cwd, file));
  const bun = requirePinnedBun();
  const run = (...args: string[]) =>
    spawnSync(bun, ["--no-install", script, "--files", "2", "--samples", "1", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: "bin" + delimiter + process.env.PATH,
        GIT_DIR: join(cwd, "foreign"),
        GIT_TRACE2_PERF: join(cwd, "foreign.log"),
      },
    });
  return { cwd, read, run };
}

it("preserves the historical seed and partial-word byte order", () => {
  expect([1, 2, 3, 4].map((size) => createFixtureRandomBytes(0)(size).toString("hex"))).toEqual([
    "d8",
    "2cd8",
    "072cd8",
    "cd072cd8",
  ]);
  expect(sha(createFixtureRandomBytes(62000)(17742))).toBe(
    "7e7846eb969d19d1dbee33ae660e2bd1d5e67b198015b651ae2a85047095c46c",
  );
});

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "native Git index measurement",
  () => {
    it("reverses the arm order and measures matching status, diff and next status", () => {
      const { cwd, read, run } = fixture();
      mkdirSync(join(cwd, "real", "sub"), { recursive: true });
      symlinkSync("real/sub", join(cwd, "alias"));
      const root = join(cwd, "real", "work dir");
      const result = run(
        "--root",
        "alias/../work dir/.",
        "--output",
        "out/report.json/",
        "--trace",
        "out/trace//.",
        "--bytes",
        "+17_742",
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(cwd, "work dir"))).toBe(false);
      expect(sha(read("real/work dir/0/1.bin"))).toBe(
        "76a8985a216fccba845aec35b8c0fb535e1fa660358676bea6b771aa61191d0c",
      );
      expect(read("real/work dir/changed.txt").toString()).toBe("after\n");
      const report = JSON.parse(read("out/report.json").toString());
      expect(report).toMatchObject({
        boundary: "native-git",
        scriptSha256: sha(readFileSync(script)),
        trackedFiles: 3,
        inventoryBytes: 35484,
        warmRounds: 1,
      });
      expect(read("out/trace").toString()).toContain("--no-optional-locks");
      expect(existsSync(join(cwd, "foreign.log"))).toBe(false);
      const git = (args: string[]) =>
        execFileSync("git", ["-C", root, ...args], {
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: devNull,
            GIT_NO_LAZY_FETCH: "1",
          },
        });
      const status = git(report.statusArgs);
      const raw = git(report.rawArgs);
      expect(raw.toString()).toContain("changed.txt");
      const phases = [
        ["status", status],
        ["raw", raw],
        ["next-status", status],
      ] as const;
      const arms = ["base-A", "base-A2", "managed"];
      for (const [round, rows] of [report.initialSamples, report.samples].entries()) {
        if (round) {
          arms.reverse();
        }
        expect(rows).toMatchObject(
          arms.flatMap((arm) =>
            phases.map(([phase, data]) => ({
              round,
              arm,
              phase,
              bytes: data.length,
              responseSha256: sha(data),
            })),
          ),
        );
        for (const row of rows) {
          expect(row.elapsedMs).toBeGreaterThan(0);
          expect(row.cpuMs).toBeGreaterThanOrEqual(0);
        }
      }
      expect(report.samples.some((row: { cpuMs: number }) => row.cpuMs > 0)).toBe(true);
      const lines = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines.slice(1, -1)).toEqual([...report.initialSamples, ...report.samples]);
      expect(lines.at(-1)).toMatchObject({ warmRounds: 1 });
    });

    it("refuses reused files, invalid dimensions and destinations inside the checkout", () => {
      const { cwd, read, run } = fixture();
      mkdirSync(join(cwd, "used"));
      writeFileSync(join(cwd, "sentinel"), "keep");
      symlinkSync("new", join(cwd, "alias"));
      for (const args of [
        ["--root", "used", "--output", "out"],
        ["--root", "fresh", "--output", "sentinel"],
        ["--root", "fresh2", "--output", "report", "--trace", "sentinel"],
        ["--root", "new", "--output", "alias/result"],
        ["--root", "new", "--output", "out", "--trace", "new/git.trace"],
        ["--root", "new", "--output", "out", "--files", "0"],
        ["--root", "new", "--output", "out", "--files", "4294967297"],
        ["--root", "new", "--output", "out", "--samples", "1e2"],
      ]) {
        const result = run(...args);
        expect(result.stderr.trimEnd()).toMatch(
          /\[checkout-diff-index-measure\] FAILED \(exit [12]\)$/u,
        );
        expect(result.status).toBeGreaterThan(0);
      }
      expect(read("sentinel").toString()).toBe("keep");
      expect(existsSync(join(cwd, "new"))).toBe(false);
      expect(existsSync(join(cwd, "used", ".git"))).toBe(false);
    });

    it("stops on a divergent Git response and retains the previous complete arm", () => {
      const { cwd, read, run } = fixture();
      mkdirSync(join(cwd, "bin"));
      writeFileSync(
        join(cwd, "bin", "git"),
        [
          "#!/bin/sh",
          "set -eu",
          "PATH=${PATH#*:}",
          'case " $* " in',
          '  *" status "*)',
          "    printf x >>status-count",
          '    if [ "$(cat status-count)" = xxx ]; then echo drift; exit 0; fi ;;',
          "esac",
          'exec git "$@"',
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
      const result = run("--root", "checkout", "--output", "partial");
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Git response changed for base-A2/status/0");
      expect(JSON.parse(read("partial").toString()).initialSamples).toHaveLength(3);
    });
  },
);
