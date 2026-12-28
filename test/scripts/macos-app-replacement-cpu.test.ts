import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { createCommandTest } from "../helpers/command-fixture.js";

const test = createCommandTest();
const monitor = "scripts/perf/macos-app-replacement-cpu.swift";

test.skipIf(process.platform !== "darwin")(
  "reports CPU time and zero install-directory events for an idle linked bundle without Python",
  async ({ command }) => {
    const root = command.createTempDir("openclaw-app-cpu-");
    const bundle = path.join(root, "installed.app");
    const target = path.join(root, "actual.app");
    mkdirSync(target);
    symlinkSync(target, bundle);
    const result = await command.run(
      "/usr/bin/swift",
      [monitor, String(process.pid), bundle + "/.", "1"],
      {
        env: { ...process.env, PATH: root },
      },
    );

    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const report =
      /^(\d+\.\d{2}) CPU seconds in (\d+\.\d{2}) seconds \(\d+\.\d% of one core\)\nInstall-directory notifications: 0\n$/.exec(
        result.stdout,
      );
    expect(report).not.toBeNull();
    expect(Number(report?.[2])).toBeGreaterThanOrEqual(1);
  },
);
