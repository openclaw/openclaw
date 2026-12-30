import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTempDirTracker } from "../helpers/temp-dir.ts";

const monitor = fileURLToPath(
  new URL("../../scripts/perf/macos-app-replacement-cpu.swift", import.meta.url),
);

test(
  "reports CPU time and zero install-directory events for an idle linked bundle without Python",
  { skip: process.platform !== "darwin" },
  (t) => {
    const dirs = createTempDirTracker();
    t.after(dirs.cleanup);
    const root = dirs.make("openclaw-app-cpu-");
    const target = join(root, "actual.app");
    mkdirSync(target);
    symlinkSync(target, join(root, "--help"));
    const result = spawnSync(
      "/usr/bin/swift",
      [monitor, String(process.pid), "--", "--help", "1"],
      {
        cwd: root,
        env: { ...process.env, PATH: root },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (result.error) {
      throw result.error;
    }
    assert.equal(result.status, 0, result.stderr);
    const report =
      /^(\d+\.\d{2}) CPU seconds in (\d+\.\d{2}) seconds \(\d+\.\d% of one core\)\nInstall-directory notifications: 0\n$/.exec(
        result.stdout,
      );
    assert.ok(report, result.stdout);
    assert.ok(Number(report[2]) >= 1, result.stdout);
  },
);
