import { expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { buildBackupScheduleJob } from "./backup-command.js";
import { resolveCronScriptTimeoutMs } from "./script-payload.js";

it("rounds live cron defaults to whole seconds without changing an explicit script timeout", ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  });
  vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
  const backup = () =>
    buildBackupScheduleJob({
      mode: "git",
      everyMs: 86_400_000,
      repository: "https://example.test/backups.git",
      scope: { kind: "global" },
      push: false,
      excludeSecrets: true,
    }).payload;
  setRuntimeConfigSnapshot({ timeouts: { "cron.backup": 1_001, "cron.script": 2_001 } });
  expect(backup()).toMatchObject({ kind: "command", timeoutSeconds: 2 });
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(3_000);
  expect(resolveCronScriptTimeoutMs(45)).toBe(45_000);
  setRuntimeConfigSnapshot({ timeouts: { "cron.backup": 96_000_000, "cron.script": 600_000 } });
  expect(backup()).toMatchObject({ timeoutSeconds: 96_000 });
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(600_000);
  clearRuntimeConfigSnapshot();
  expect(backup()).toMatchObject({ timeoutSeconds: 86_400 });
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(300_000);
});
