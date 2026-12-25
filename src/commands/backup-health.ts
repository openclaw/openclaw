import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { summarizeBackupSchedules } from "../cron/backup-command.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "../cron/store/read-only.js";
import { resolveUserPath, withUserPathBaseDirectory } from "../infra/home-dir.js";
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
    const jobsById = new Map(loaded.store.jobs.map((job) => [job.id, job]));
    const schedules = summarizeBackupSchedules(loaded.store.jobs);
    const targets = summarizeBackupTargets(runs);
    const quoteGit = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
    const now = Date.now();
    hints.push(
      ...schedules.flatMap((schedule) => {
        if (!schedule.enabled) {
          return [];
        }
        const git = schedule.mode === "git";
        const job = jobsById.get(schedule.id);
        const payload = job?.payload.kind === "command" ? job.payload : undefined;
        const commandEnv = payload?.env ? { ...env, ...payload.env } : env;
        const destination = git
          ? withUserPathBaseDirectory(payload?.cwd || undefined, () =>
              resolveUserPath(schedule.target, commandEnv),
            )
          : schedule.target;
        const target = targets.find(
          (entry) =>
            entry.kind === (git ? "git" : "archive") &&
            entry.target === destination &&
            entry.namespace === schedule.namespace,
        );
        const cronAt = job?.state.lastRunAtMs;
        const cronEnd =
          cronAt === undefined ? undefined : cronAt + (job?.state.lastDurationMs ?? 0);
        const cronFailed =
          job?.state.lastRunStatus === "error" &&
          (cronEnd === undefined || !target?.latestOk || cronEnd >= target.latestOk.createdAt);
        const ledgerFailed = target?.latest.status === "failed";
        const failed = ledgerFailed || cronFailed;
        const stale = !target?.latestOk || now - target.latestOk.createdAt > 3 * schedule.everyMs;
        if (ledgerFailed && target.latest.id === failure?.id) {
          failure = undefined;
        }
        if (git && destination === push?.archivePath) {
          push = undefined;
        }
        const entryHints =
          git && !failed && target?.latest.pushFailed ? [gitPushHint(destination)] : [];
        if (!failed && !stale) {
          return entryHints;
        }
        const error =
          ledgerFailed && (!cronFailed || cronAt === undefined || target.latest.createdAt >= cronAt)
            ? target.latest.error
            : (job?.state.lastError ?? target?.latest.error);
        const label = git ? "Git" : "offsite";
        const reason = failed
          ? terminalText`The newest ${label} backup attempt to ${schedule.target} failed${error ? `: ${error}` : "."}`
          : target?.latestOk
            ? terminalText`The newest successful ${label} backup to ${schedule.target} is older than three scheduled intervals.`
            : terminalText`No successful ${label} backup to ${schedule.target} is recorded.`;
        const command = git
          ? terminalText`openclaw backup git log --repository ${quoteGit(destination)}`
          : terminalText`openclaw storage test ${schedule.target}`;
        entryHints.push(`${reason}\nCheck the destination with ${formatCliCommand(command)}.`);
        return entryHints;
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
