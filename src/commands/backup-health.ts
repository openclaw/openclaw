import path from "node:path";
import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { summarizeBackupSchedules } from "../cron/backup-command.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "../cron/store/read-only.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { resolveUserPath, withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  readBackupRuns,
  summarizeBackupFreshness,
  summarizeBackupTargets,
  type BackupRunFreshness,
} from "../state/backup-run-records.js";

const BACKUP_STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1_000;
const isAbsOrHome = (p: string) => path.isAbsolute(p) || /^~(?=$|[\\/])/.test(p);
const fmtErr = (error?: string) => (error ? `: ${error}` : ".");

function resolveScheduledGitDestination(
  target: string,
  payload: { cwd?: string; env?: Record<string, string> } | undefined,
  gateway: GatewayServiceCommandConfig | null,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) {
    return undefined;
  }
  const gwEnv = gateway?.environment ? { ...env, ...gateway.environment } : env;
  const cmdEnv = payload?.env ? { ...gwEnv, ...payload.env } : gwEnv;
  if (isAbsOrHome(trimmed)) {
    return resolveUserPath(trimmed, cmdEnv);
  }
  const gwDir = gateway?.workingDirectory?.trim();
  const gwCwd = gwDir && isAbsOrHome(gwDir) ? resolveUserPath(gwDir, gwEnv) : undefined;
  const pCwd = payload?.cwd?.trim();
  const cwd = pCwd ? (path.isAbsolute(pCwd) ? pCwd : gwCwd && path.resolve(gwCwd, pCwd)) : gwCwd;
  return cwd ? withUserPathBaseDirectory(cwd, () => resolveUserPath(trimmed, cmdEnv)) : undefined;
}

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
  const isRemote = cfg?.gateway?.mode === "remote";
  const quoteArg = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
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
    const now = Date.now();
    const needsGateway =
      !isRemote &&
      schedules.some((s) => {
        const t = s.target.trim();
        const p = jobsById.get(s.id)?.payload;
        const cwd = p?.kind === "command" ? p.cwd?.trim() : undefined;
        return Boolean(
          s.enabled &&
          s.mode === "git" &&
          t &&
          !path.isAbsolute(t) &&
          (!cwd || !path.isAbsolute(cwd) || isAbsOrHome(t)),
        );
      });
    const gateway = needsGateway
      ? await resolveGatewayService()
          .readCommand(env)
          .catch(() => null)
      : null;
    hints.push(
      ...schedules.flatMap((schedule) => {
        if (!schedule.enabled) {
          return [];
        }
        const git = schedule.mode === "git";
        const job = jobsById.get(schedule.id);
        const payload = job?.payload.kind === "command" ? job.payload : undefined;
        const destination = git
          ? resolveScheduledGitDestination(schedule.target, payload, gateway, env)
          : schedule.target;
        const target = destination
          ? targets.find(
              (entry) =>
                entry.kind === (git ? "git" : "archive") &&
                entry.target === destination &&
                entry.namespace === schedule.namespace,
            )
          : undefined;
        const cronAt = job?.state.lastRunAtMs;
        const cronEnd =
          cronAt === undefined ? undefined : cronAt + (job?.state.lastDurationMs ?? 0);
        const cronFailed =
          job?.state.lastRunStatus === "error" &&
          (cronEnd === undefined || !target?.latestOk || cronEnd >= target.latestOk.createdAt);
        const ledgerFailed = target?.latest.status === "failed";
        const stale =
          Boolean(destination) &&
          (!target?.latestOk || now - target.latestOk.createdAt > 3 * schedule.everyMs);
        if (ledgerFailed && target.latest.id === failure?.id) {
          failure = undefined;
        }
        if (git && destination && destination === push?.archivePath) {
          push = undefined;
        }
        const out: string[] = [];
        if (git && destination && !ledgerFailed && target?.latest.pushFailed) {
          out.push(gitPushHint(destination));
        }
        const label = git ? "Git" : "offsite";
        if (
          cronFailed &&
          (!ledgerFailed || (cronAt !== undefined && cronAt > target.latest.createdAt))
        ) {
          const name = job?.name?.trim();
          const id = name ? terminalText`${name} (${schedule.id})` : terminalText`${schedule.id}`;
          const action = isRemote
            ? "Check the local cron run history before retrying."
            : `Check the job run history with ${formatCliCommand(terminalText`openclaw automations runs ${quoteArg(schedule.id)}`)}.`;
          out.push(
            `${terminalText`The newest run of ${isRemote ? "local " : ""}scheduled ${label} backup job ${id} failed${fmtErr(job?.state.lastError)}`}\n${action}`,
          );
        }
        if (destination && (ledgerFailed || stale)) {
          const lines: string[] = [];
          if (ledgerFailed) {
            lines.push(
              terminalText`The newest ${label} backup attempt to ${schedule.target} failed${fmtErr(target.latest.error)}`,
            );
          }
          if (stale) {
            lines.push(
              target?.latestOk
                ? terminalText`The newest successful ${label} backup to ${schedule.target} is older than three scheduled intervals.`
                : terminalText`No successful ${label} backup to ${schedule.target} is recorded.`,
            );
          }
          const cmd = git
            ? terminalText`openclaw backup git log --repository ${quoteArg(destination)}`
            : terminalText`openclaw storage test ${schedule.target}`;
          lines.push(`Check the destination with ${formatCliCommand(cmd)}.`);
          out.push(lines.join("\n"));
        }
        return out;
      }),
    );
  }
  const pushRun = push && runs.find((r) => r.kind === "git" && r.archivePath === push?.archivePath);
  if (push && pushRun?.status !== "failed") {
    hints.unshift(gitPushHint(push.archivePath));
  }
  if (failure) {
    const kind = failure.kind === "git" ? "Git" : failure.kind;
    const reason = terminalText`The newest ${isRemote ? "local " : ""}${kind} backup attempt failed${fmtErr(failure.error)}`;
    const action = isRemote
      ? failure.kind === "git" && failure.archivePath
        ? `Check the local repository with ${formatCliCommand(terminalText`openclaw backup git log --repository ${quoteArg(failure.archivePath)}`)}, then retry.`
        : `Run ${formatCliCommand("openclaw backup create")} to create a fresh local backup.`
      : `Check the run with ${formatCliCommand("openclaw gateway call backup.status")}, then retry.`;
    hints.unshift(`${reason}\n${action}`);
  }
  if (hints.length) {
    note(hints.join("\n\n"), "Backups");
  }
}
