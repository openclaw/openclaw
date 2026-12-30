import { expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { buildBackupScheduleJob } from "./backup-command.js";
import { resolveCronScriptTimeoutMs } from "./script-payload.js";
import { resolveCronJobTimeoutMs } from "./service/timeout-policy.js";

it("rounds live cron defaults to whole seconds without changing an explicit script timeout", ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  });
  vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
  const backup = {
    ...buildBackupScheduleJob({
      mode: "git",
      everyMs: 86_400_000,
      repository: "https://example.test/backups.git",
      scope: { kind: "global" },
      push: false,
      excludeSecrets: true,
    }),
    id: "scheduled-backup",
    createdAtMs: 1,
    updatedAtMs: 1,
    state: {},
  };
  expect(backup.payload).toMatchObject({ timeoutSeconds: 86_400 });
  if (backup.payload.kind !== "command") {
    throw new Error("expected backup command");
  }
  const payload = backup.payload;
  const saved = (timeoutSeconds?: number) =>
    resolveCronJobTimeoutMs({ ...backup, payload: { ...payload, timeoutSeconds } });
  setRuntimeConfigSnapshot({ timeouts: { "cron.backup": 1_001, "cron.script": 2_001 } });
  expect(resolveCronJobTimeoutMs(backup)).toBe(86_400_000);
  expect(saved()).toBe(2_000);
  expect(saved(45)).toBe(45_000);
  expect(saved(0)).toBeUndefined();
  expect(saved(86_400)).toBe(86_400_000);
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(3_000);
  expect(resolveCronScriptTimeoutMs(45)).toBe(45_000);
  setRuntimeConfigSnapshot({ timeouts: { "cron.backup": 96_000_000, "cron.script": 600_000 } });
  expect(resolveCronJobTimeoutMs(backup)).toBe(86_400_000);
  expect(saved()).toBe(96_000_000);
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(600_000);
  clearRuntimeConfigSnapshot();
  expect(saved()).toBe(86_400_000);
  expect(resolveCronScriptTimeoutMs(undefined)).toBe(300_000);
});
