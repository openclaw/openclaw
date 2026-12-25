import { mkdir, writeFile } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { expect, it } from "vitest";
import { captureStdout } from "../cli/program/program.test-helpers.js";
import { buildBackupScheduleJob } from "../cron/backup-command.js";
import { saveCronJobsStore } from "../cron/store.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { resolveSystemdUnitPathForName } from "../daemon/systemd-service-files.js";
import { recordBackupRunOutcome as record } from "../state/backup-run-records.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { noteBackupDoctorHint } from "./backup-health.js";

it("tracks failures, push supersession, cron errors, and edited Git schedules", async () => {
  await withOpenClawTestState({}, async ({ env, path }) => {
    const cwd = path("srv");
    const repo = path("srv", "my repo");
    const saveJob = (repository = `my repo${sep}`, jobCwd?: string, state = {}) => {
      const base = buildBackupScheduleJob({
        mode: "git",
        repository,
        everyMs: 60_000,
        scope: { kind: "all" },
        push: true,
        excludeSecrets: true,
      });
      const payload =
        base.payload.kind === "command" && jobCwd ? { ...base.payload, cwd: jobCwd } : base.payload;
      return saveCronJobsStore(resolveCronJobsStorePathFromConfig({}, env), {
        version: 1,
        jobs: [{ ...base, payload, id: "git", createdAtMs: 1, updatedAtMs: 1, state }],
      });
    };
    await saveJob(`my repo${sep}`, cwd);
    const hints = (cfg: Parameters<typeof noteBackupDoctorHint>[1] = {}) =>
      captureStdout(() => noteBackupDoctorHint(env, cfg));
    const t = Date.now();
    const git = { env, kind: "git", archivePath: repo, status: "ok" } as const;
    const archive = { env, kind: "archive", archivePath: path("backup.tar.gz") } as const;
    await record({ ...archive, status: "ok", createdAt: t - 15 * 86_400_000 });
    await record({ ...archive, status: "failed", createdAt: t - 31e4 });
    expect(await hints()).toContain("more than 14 days old");
    await record({ ...git, archivePath: path("other"), pushFailed: true, createdAt: t - 3e5 });
    await record({ ...archive, status: "failed", createdAt: t - 29e4, error: "disk \u202efull" });
    expect(await hints()).toMatch(/disk full.*push failed.*No successful Git/su);
    const remoteArchive = await hints({ gateway: { mode: "remote" } });
    expect(remoteArchive).toMatch(
      /local archive backup attempt failed: disk full.*backup create/su,
    );
    expect(remoteArchive).not.toContain("gateway call backup.status");
    await record({ ...git, archivePath: path("other"), status: "failed", createdAt: t - 28e4 });
    await record({ ...git, status: "failed", createdAt: t - 27e4, error: "busy" });
    const superseded = await hints();
    expect(superseded).toMatch(/busy.*No successful Git/su);
    expect(superseded).not.toContain("requested push failed");
    await record({ ...archive, status: "ok", createdAt: t });
    await record({ ...git, target: "abc", pushFailed: true, createdAt: t - 24e4 });
    expect(await hints()).toMatch(/requested push failed.*three.*scheduled intervals/su);
    await record({ ...git, status: "failed", createdAt: t - 20e4, error: "stale fail" });
    expect(await hints()).toMatch(/stale fail.*three.*scheduled intervals/su);
    await record({ ...git, createdAt: t + 1, pushFailed: true });
    expect((await hints()).match(/requested push failed/gu)).toHaveLength(1);
    await record({ ...git, createdAt: t + 2, status: "failed", error: "locked" });
    const failure = await hints();
    expect(failure.match(/locked/gu)).toHaveLength(1);
    expect(failure).toMatch(/locked.*git log --repository.*'[^']*my.*repo'/su);
    expect(failure).not.toContain("requested push failed");
    await record({ ...git, createdAt: t + 3, target: "def" });
    expect(await hints()).toBe("");
    await saveJob(path("edited"), undefined, {
      lastRunStatus: "error",
      lastRunAtMs: t + 10,
      lastDurationMs: 5,
      lastError: "timed out",
    });
    const edited = await hints();
    expect(edited).toMatch(/scheduled Git backup job.*failed: timed out.*automations runs git/su);
    expect(edited).not.toMatch(/edited.*failed: timed out/su);
    await saveJob("missing-rel");
    expect(await hints()).toBe("");
    if (process.platform === "linux") {
      const unitPath = resolveSystemdUnitPathForName(env, "openclaw-gateway");
      await mkdir(dirname(unitPath), { recursive: true });
      await writeFile(
        unitPath,
        `[Service]\nExecStart=/usr/bin/env openclaw gateway\nWorkingDirectory=${cwd}\n`,
      );
      expect(await hints()).toMatch(/No successful Git backup to missing-rel.*srv.*missing-rel/su);
      await saveJob("my repo");
      expect(await hints()).toBe("");
    }
    await record({
      ...git,
      archivePath: path("other"),
      status: "failed",
      createdAt: t + 25,
      error: "local-git",
    });
    const remoteGit = await hints({ gateway: { mode: "remote" } });
    expect(remoteGit).toMatch(/local Git backup attempt failed: local-git.*git log --repository/su);
    expect(remoteGit).not.toContain("gateway call backup.status");
  });
});
