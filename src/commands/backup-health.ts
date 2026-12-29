import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { summarizeBackupSchedules } from "../cron/backup-command.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "../cron/store/read-only.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import {
  readBackupRuns,
  summarizeBackupFreshness,
  summarizeBackupTargets,
  type BackupRunFreshness,
  type BackupRunRecord,
} from "../state/backup-run-records.js";
import { formatFullArchiveNote } from "./backup-full-archive-note.js";

const BACKUP_STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1_000;

export function buildBackupStatusValue(params: {
  freshness: BackupRunFreshness;
  formatTimeAgo: (ageMs: number) => string;
}): string {
  const latest = params.freshness.latest;
  if (!latest) {
    return "none recorded";
  }
  const age = params.formatTimeAgo(Math.max(0, Date.now() - latest.createdAt));
  return latest.status === "ok"
    ? `last ok ${age} (${latest.kind}${latest.pushFailed ? ", push failing" : ""})`
    : `last attempt failed ${age} (${latest.kind})`;
}

function buildBackupDoctorHint(
  runs: readonly BackupRunRecord[],
  needsFullArchive: boolean,
): string | null {
  const { latestOk } = summarizeBackupFreshness(runs);
  if (latestOk?.pushFailed) {
    return [
      "The newest local Git backup succeeded, but its requested push failed.",
      terminalText`Check the configured Git remote for ${latestOk.archivePath}, then retry the backup.`,
    ].join("\n");
  }
  const databasesOnly = formatFullArchiveNote(
    "Git backups and SQLite snapshots hold only databases.",
  );
  const stale = !latestOk || Date.now() - latestOk.createdAt > BACKUP_STALE_AFTER_MS;
  if (!stale) {
    const hasFullBackup = runs.some(
      (run) => run.status === "ok" && (run.kind === "archive" || run.kind === "external"),
    );
    return needsFullArchive && !hasFullBackup
      ? [
          "No full archive is recorded.",
          databasesOnly,
          `If another tool backs up the whole state directory, record it with ${formatCliCommand("openclaw backup record --status ok --target <label>")}.`,
        ].join("\n")
      : null;
  }
  return [
    latestOk
      ? "The newest successful backup is more than 14 days old."
      : "No successful backup is recorded.",
    `Create one now with ${formatCliCommand("openclaw backup create")}.`,
    `Schedule full archives with ${formatCliCommand("openclaw backup enable --to <location>")}.`,
    `Schedule versioned database backups with ${formatCliCommand("openclaw backup enable --repository <dir>")}.`,
    databasesOnly,
  ].join("\n");
}

export async function noteBackupDoctorHint(
  env: NodeJS.ProcessEnv,
  cfg?: OpenClawConfig,
): Promise<void> {
  const runs = await readBackupRuns(env);
  const hint = buildBackupDoctorHint(
    runs,
    resolveDatabaseFamilyEngines(cfg ?? {}).state === "sqlite",
  );
  const hints = hint ? [hint] : [];
  if (cfg) {
    const loaded = await loadCronJobsStoreWithConfigJobsReadOnly(
      resolveCronJobsStorePathFromConfig(cfg, env),
      env,
    );
    const schedules = summarizeBackupSchedules(loaded.store.jobs);
    const targets = summarizeBackupTargets(runs);
    const now = Date.now();
    hints.push(
      ...schedules.flatMap((schedule) => {
        if (schedule.mode !== "offsite" || !schedule.enabled) {
          return [];
        }
        const target = targets.find(
          (entry) =>
            entry.kind === "archive" &&
            entry.target === schedule.target &&
            entry.namespace === schedule.namespace,
        );
        const failed = target?.latest.status === "failed";
        const stale = !target?.latestOk || now - target.latestOk.createdAt > 3 * schedule.everyMs;
        if (!failed && !stale) {
          return [];
        }
        const reason = failed
          ? terminalText`The newest offsite backup attempt to ${schedule.target} failed${target.latest.error ? `: ${target.latest.error}` : "."}`
          : target?.latestOk
            ? terminalText`The newest successful offsite backup to ${schedule.target} is older than three scheduled intervals.`
            : terminalText`No successful offsite backup to ${schedule.target} is recorded.`;
        return [
          `${reason}\nCheck the destination with ${formatCliCommand(terminalText`openclaw storage test ${schedule.target}`)}.`,
        ];
      }),
    );
  }
  if (hints.length) {
    note(hints.join("\n\n"), "Backups");
  }
}
