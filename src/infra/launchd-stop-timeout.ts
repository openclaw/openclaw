import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isForegroundGatewayRunArgv } from "../cli/gateway-run-argv.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { execLaunchctl, formatLaunchctlResultDetail } from "../daemon/launchd-exec.js";
import { resolveLaunchAgentLabel } from "../daemon/launchd-label.js";
import { parseKeyValueOutput } from "../daemon/runtime-parse.js";
import { formatErrorMessage } from "./errors.js";
import { isRespawnedByLauncher, resolveLauncherStopTimeoutMs } from "./gateway-shutdown-budget.js";
import { detectRespawnSupervisor } from "./supervisor-markers.js";

type LaunchdStopTimeout = { timeoutMs: number; source: string };

export type LaunchdStopRead = { stop: LaunchdStopTimeout | null; warning?: string };

const LAUNCHCTL_PRINT_TIMEOUT_MS = 2_000;
const LAUNCHD_DEFAULT_EXIT_TIMEOUT_MS = 20_000;
const LEGACY_LAUNCHD_LAUNCHER_STOP_TIMEOUT_MS = 19_000;

function resolveLaunchdDomains(label: string): string[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return [`system/${label}`, `gui/${uid}/${label}`, `user/${uid}/${label}`];
}

function resolveJobRelation(pid: number | undefined): "self" | "launcher" | null {
  if (pid === undefined) {
    return null;
  }
  if (pid === process.pid) {
    return "self";
  }
  return pid === process.ppid ? "launcher" : null;
}

function readJobState(printed: string): string | undefined {
  return /^\tstate = (?<state>.+)$/mu.exec(printed)?.groups?.state?.trim();
}

function isLaunchdStoppingJob(state: string | undefined): boolean {
  return state !== undefined && /^SIG[A-Z0-9]+ed$/u.test(state);
}

function resolveParentLauncherStopTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  if (!isRespawnedByLauncher(env)) {
    return undefined;
  }
  const timeoutMs = resolveLauncherStopTimeoutMs({
    platform: process.platform,
    foreground: isForegroundGatewayRunArgv(process.argv),
  });
  const launchdService = env.OPENCLAW_LAUNCHD_LABEL?.trim();
  return process.platform === "darwin" && launchdService && env.XPC_SERVICE_NAME === launchdService
    ? Math.min(
        timeoutMs,
        resolveTimeoutMs(
          "infra.legacy-launchd-launcher-stop",
          LEGACY_LAUNCHD_LAUNCHER_STOP_TIMEOUT_MS,
        ),
      )
    : timeoutMs;
}

function defaultStopDeadline(target: string, reason: string): LaunchdStopRead {
  const timeoutMs = resolveTimeoutMs("infra.launchd-default-exit", LAUNCHD_DEFAULT_EXIT_TIMEOUT_MS);
  return {
    stop: { timeoutMs, source: `launchd ${target} exit timeout unavailable; default ExitTimeOut` },
    warning: `launchd is stopping ${target} but ${reason}; using ${timeoutMs}ms default. Check the running job with launchctl print.`,
  };
}

function unresolved(failures: string[]): LaunchdStopRead {
  return {
    stop: null,
    warning: `Unable to inspect the launchd job; ${failures
      .map((failure) => truncateUtf16Safe(failure.replaceAll(/\s+/g, " "), 500))
      .join("; ")}; keeping the Gateway stop policy. Check the running job with launchctl print.`,
  };
}

export async function readLaunchdStopTimeout(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LaunchdStopRead> {
  if (detectRespawnSupervisor(env, "darwin") !== "launchd") {
    return { stop: null };
  }
  const failures: string[] = [];
  let label: string;
  try {
    label = resolveLaunchAgentLabel(env);
  } catch (error: unknown) {
    return unresolved([`label could not be resolved: ${formatErrorMessage(error)}`]);
  }
  for (const target of resolveLaunchdDomains(label)) {
    const failed = (reason: string) => failures.push(`${target}: ${reason}`);
    const result = await execLaunchctl(
      ["print", target],
      resolveTimeoutMs("infra.launchctl-print", LAUNCHCTL_PRINT_TIMEOUT_MS),
    ).catch((error: unknown) => {
      failed(`launchctl print threw: ${formatErrorMessage(error)}`);
      return undefined;
    });
    if (!result) {
      continue;
    }
    if (result.code !== 0) {
      failed(`launchctl print exited ${result.code}: ${formatLaunchctlResultDetail(result)}`);
      continue;
    }
    const printed = result.stdout || result.stderr || "";
    const entries = parseKeyValueOutput(printed, "=");
    const pid = parseStrictPositiveInteger(entries.pid ?? "");
    const relation = resolveJobRelation(pid);
    if (!relation) {
      failed(`pid ${pid ?? "missing"} is neither this process nor its launcher`);
      continue;
    }
    const launcherMs =
      relation === "launcher" ? resolveParentLauncherStopTimeoutMs(env) : undefined;
    const state = readJobState(printed);
    if (!isLaunchdStoppingJob(state)) {
      return !state && entries["exit timeout"] !== undefined
        ? {
            stop: null,
            warning: `launchd ${target} printed an exit timeout but no job state, so it is treated as not stopping and the Gateway stop policy is kept. Check the running job with launchctl print.`,
          }
        : { stop: null };
    }
    const rawSeconds = entries["exit timeout"]?.trim();
    const unlimited = rawSeconds === "0";
    const seconds = unlimited ? Infinity : parseStrictPositiveInteger(rawSeconds ?? "");
    if (seconds === undefined) {
      return defaultStopDeadline(target, "its exit timeout is missing or invalid");
    }
    const jobMs = seconds * 1_000;
    const source = `launchd ${target}${unlimited ? " unlimited" : ""} exit timeout`;
    return launcherMs !== undefined && (unlimited || launcherMs < jobMs)
      ? {
          stop: {
            timeoutMs: launcherMs,
            source: `${source} capped at the launcher's ${launcherMs}ms stop timer`,
          },
        }
      : { stop: { timeoutMs: jobMs, source } };
  }
  return unresolved(failures);
}
