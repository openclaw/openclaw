import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { summarizeBackupSchedules } from "../cron/backup-command.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "../cron/store/read-only.js";
import { resolveUserPath } from "../infra/home-dir.js";
import {
  readBackupRuns,
  summarizeBackupFreshness,
  summarizeBackupTargets,
  type BackupRunFreshness,
} from "../state/backup-run-records.js";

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

function gitPushHint(repository: string): string {
  return terminalText`The local Git backup succeeded, but its requested push failed.\nCheck the configured Git remote for ${repository}, then retry the backup.`;
}

function buildBackupDoctorHint(freshness: BackupRunFreshness): string | null {
  const latestOk = freshness.latestOk;
  const stale = !latestOk || Date.now() - latestOk.createdAt > BACKUP_STALE_AFTER_MS;
  if (!stale) {
    return null;
  }
  return [
    latestOk
      ? "The newest successful backup is more than 14 days old."
      : "No successful backup is recorded.",
    `Create one now with ${formatCliCommand("openclaw backup create")}.`,
    `Schedule versioned backups with ${formatCliCommand("openclaw backup enable --repository <dir>")}.`,
  ].join("\n");
}

export async function noteBackupDoctorHint(
  env: NodeJS.ProcessEnv,
  cfg?: OpenClawConfig,
): Promise<void> {
  const runs = await readBackupRuns(env);
  for (const run of runs) {
    run.archivePath = run.kind === "git" ? resolveUserPath(run.archivePath, env) : run.archivePath;
  }
  const freshness = summarizeBackupFreshness(runs);
  const hint = buildBackupDoctorHint(freshness);
  const hints = hint ? [hint] : [];
  let failure = freshness.latest?.status === "failed" ? freshness.latest : undefined;
  let push = freshness.latestOk?.pushFailed ? freshness.latestOk : undefined;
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
        if (!schedule.enabled) {
          return [];
        }
        const git = schedule.mode === "git";
        const destination = git ? resolveUserPath(schedule.target, env) : schedule.target;
        const target = targets.find(
          (entry) =>
            entry.kind === (git ? "git" : "archive") &&
            entry.target === destination &&
            entry.namespace === schedule.namespace,
        );
        const failed = target?.latest.status === "failed";
        const stale = !target?.latestOk || now - target.latestOk.createdAt > 3 * schedule.everyMs;
        if (failed && target.latest.id === failure?.id) {
          failure = undefined;
        }
        if (git && destination === push?.archivePath) {
          push = undefined;
        }
        if (git && !failed && target?.latest.pushFailed) {
          return [gitPushHint(destination)];
        }
        if (!failed && !stale) {
          return [];
        }
        const label = git ? "Git" : "offsite";
        const reason = failed
          ? terminalText`The newest ${label} backup attempt to ${schedule.target} failed${target.latest.error ? `: ${target.latest.error}` : "."}`
          : target?.latestOk
            ? terminalText`The newest successful ${label} backup to ${schedule.target} is older than three scheduled intervals.`
            : terminalText`No successful ${label} backup to ${schedule.target} is recorded.`;
        const command = git ? "openclaw backup git log --repository" : "openclaw storage test";
        const check = formatCliCommand(terminalText`${command} ${quoteCliArg(destination)}`);
        return [`${reason}\nCheck the destination with ${check}.`];
      }),
    );
  }
  const pushRun = push && runs.find((r) => r.kind === "git" && r.archivePath === push?.archivePath);
  if (push && pushRun?.status !== "failed") {
    hints.unshift(gitPushHint(push.archivePath));
  }
  if (failure) {
    const kind = failure.kind === "git" ? "Git" : failure.kind;
    const reason = terminalText`The newest ${kind} backup attempt failed${failure.error ? `: ${failure.error}` : "."}`;
    const check = formatCliCommand("openclaw gateway call backup.status");
    hints.unshift(`${reason}\nCheck the run with ${check}, then retry.`);
  }
  if (hints.length) {
    note(hints.join("\n\n"), "Backups");
  }
}
