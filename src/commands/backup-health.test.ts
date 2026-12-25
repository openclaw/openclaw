import { sep } from "node:path";
import { expect, it } from "vitest";
import { captureStdout } from "../cli/program/program.test-helpers.js";
import { buildBackupScheduleJob } from "../cron/backup-command.js";
import { saveCronJobsStore } from "../cron/store.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { recordBackupRunOutcome as record } from "../state/backup-run-records.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { noteBackupDoctorHint } from "./backup-health.js";

it("tracks failures, push supersession, and edited Git schedules", async () => {
  await withOpenClawTestState({}, async ({ env, path }) => {
    const repo = path("repo");
    const job = buildBackupScheduleJob({
      mode: "git",
      repository: repo + sep,
      everyMs: 60_000,
      scope: { kind: "all" },
      push: true,
      excludeSecrets: true,
    });
    await saveCronJobsStore(resolveCronJobsStorePathFromConfig({}, env), {
      version: 1,
      jobs: [{ ...job, id: "git", createdAtMs: 1, updatedAtMs: 1, state: {} }],
    });
    const hints = () => captureStdout(() => noteBackupDoctorHint(env, {}));
    const t = Date.now();
    const git = { env, kind: "git", archivePath: repo, status: "ok" } as const;
    const archive = { env, kind: "archive", archivePath: path("backup.tar.gz") } as const;
    await record({ ...archive, status: "ok", createdAt: t - 15 * 86_400_000 });
    await record({ ...archive, status: "failed", createdAt: t - 31e4 });
    expect(await hints()).toContain("more than 14 days old");
    await record({ ...git, archivePath: path("other"), pushFailed: true, createdAt: t - 3e5 });
    await record({ ...archive, status: "failed", createdAt: t - 29e4, error: "disk \u202efull" });
    expect(await hints()).toMatch(/disk full.*push failed.*No successful Git/su);
    await record({ ...git, archivePath: path("other"), status: "failed", createdAt: t - 28e4 });
    await record({ ...git, status: "failed", createdAt: t - 27e4, error: "busy" });
    const superseded = await hints();
    expect(superseded).toContain("busy");
    expect(superseded).not.toContain("requested push failed");
    await record({ ...archive, status: "ok", createdAt: t });
    await record({ ...git, target: "abc", createdAt: t - 24e4 });
    expect(await hints()).toContain("three scheduled intervals");
    await record({ ...git, createdAt: t - 2, pushFailed: true });
    expect(await hints()).toContain("requested push failed");
    await record({ ...git, createdAt: t - 1, status: "failed", error: "locked" });
    expect(await hints()).toMatch(/locked.*openclaw backup git log/su);
    await record({ ...git, createdAt: t + 1, pushFailed: true });
    expect((await hints()).match(/requested push failed/gu)).toHaveLength(1);
    await record({ ...git, createdAt: t + 2, status: "failed", error: "locked" });
    const failure = await hints();
    expect(failure.match(/locked/gu)).toHaveLength(1);
    expect(failure).not.toContain("requested push failed");
    await record({ ...git, createdAt: t + 3, target: "def" });
    expect(await hints()).toBe("");
  });
});
