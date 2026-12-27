import { resolveTimeoutMs } from "../config/timeout-defaults.js";
type InstallMode = "install" | "update";

type InstallModeOptions<TLogger> = {
  logger?: TLogger;
  mode?: InstallMode;
  dryRun?: boolean;
};

export type TimedInstallModeOptions<TLogger> = InstallModeOptions<TLogger> & {
  timeoutMs?: number;
  workTimeoutMs?: number | null;
};

export function resolveInstallWorkTimeoutMs(
  workTimeoutMs: number | null | undefined,
  defaultTimeoutMs: number | undefined,
): number | undefined {
  return workTimeoutMs === null ? undefined : (workTimeoutMs ?? defaultTimeoutMs);
}

export function resolveInstallModeOptions<TLogger>(
  params: InstallModeOptions<TLogger>,
  defaultLogger: TLogger,
): {
  logger: TLogger;
  mode: InstallMode;
  dryRun: boolean;
} {
  return {
    logger: params.logger ?? defaultLogger,
    mode: params.mode ?? "install",
    dryRun: params.dryRun ?? false,
  };
}

export function resolveTimedInstallModeOptions<TLogger>(
  params: TimedInstallModeOptions<TLogger>,
  defaultLogger: TLogger,
): {
  logger: TLogger;
  timeoutMs: number;
  workTimeoutMs: number | null | undefined;
  mode: InstallMode;
  dryRun: boolean;
} {
  return {
    ...resolveInstallModeOptions(params, defaultLogger),
    timeoutMs:
      params.timeoutMs ??
      resolveTimeoutMs("infra.install-mode-options.timed-install-mode-options", 120_000),
    workTimeoutMs:
      params.workTimeoutMs !== undefined
        ? params.workTimeoutMs
        : params.mode === "update"
          ? (params.timeoutMs ?? null)
          : undefined,
  };
}
