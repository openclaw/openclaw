import { expectDefined } from "@openclaw/normalization-core/expect";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { isValidCronExpression } from "../../cron/expression.js";
import type { CronSchedule } from "../../cron/types.js";
import { CronCliError } from "./cron-cli-error.js";
import {
  INVALID_CRON_TIMEZONE_MESSAGE,
  parseAt,
  parseCronStaggerMs,
  parseCronStreamCommandArgv,
  parseCronTimezoneOption,
  parsePositiveCronDurationMs,
} from "./input-options.js";

type ScheduleOptionInput = {
  at?: unknown;
  cron?: unknown;
  every?: unknown;
  onExit?: unknown;
  onExitCwd?: unknown;
  streamCommand?: unknown;
  streamCwd?: unknown;
  streamMode?: unknown;
  streamMatch?: unknown;
  streamBatchMs?: unknown;
  streamMaxBatchBytes?: unknown;
  exact?: unknown;
  stagger?: unknown;
  tz?: unknown;
};

type NormalizedScheduleOptions = ReturnType<typeof normalizeScheduleOptions>;

export function resolveCronCreateScheduleFromArgs(
  options: ScheduleOptionInput & { positionalSchedule?: unknown },
): CronSchedule {
  const positionalSchedule = normalizeOptionalString(options.positionalSchedule);
  const normalized = normalizeScheduleOptions(options);
  if (positionalSchedule) {
    if (countChosenSchedules(normalized) > 0) {
      throw new CronCliError(
        "Choose a positional schedule or one of --at, --every, --cron, --on-exit, or --stream-command.",
      );
    }
    normalized.every = /^every\s+(.+)$/iu.exec(positionalSchedule)?.[1]?.trim() ?? "";
    if (normalized.every) {
      normalized.cronExpr = "";
      normalized.at = "";
    } else {
      const fields = positionalSchedule.split(/\s+/u).length;
      normalized.cronExpr = fields === 5 || fields === 6 ? positionalSchedule : "";
      normalized.at = normalized.cronExpr ? "" : positionalSchedule;
    }
  }
  const chosen = countChosenSchedules(normalized);
  if (chosen !== 1) {
    throw new CronCliError(
      "Choose exactly one schedule: --at, --every, --cron, --on-exit, or --stream-command",
    );
  }
  return expectDefined(resolveDirectSchedule(normalized), "created cron schedule");
}

export async function resolveCronEditSchedule(
  options: ScheduleOptionInput,
  loadExistingJob: () => Promise<{ schedule: CronSchedule }>,
): Promise<CronSchedule | undefined> {
  const normalized = normalizeScheduleOptions(options);
  const chosen = countChosenSchedules(normalized);
  const streamPatch = hasStreamSchedulePatch(normalized);
  if (streamPatch && !normalized.streamCommand) {
    if (normalized.tz !== undefined || normalized.requestedStaggerMs !== undefined) {
      throw new CronCliError("--tz/--stagger/--exact are not valid with stream schedule edits");
    }
    if (chosen > 0) {
      throw new CronCliError("Choose at most one schedule change");
    }
    return applyExistingStreamSchedulePatch((await loadExistingJob()).schedule, normalized);
  }
  if (chosen > 1) {
    throw new CronCliError("Choose at most one schedule change");
  }
  const schedule = resolveDirectSchedule(normalized, { deferStreamMetadataValidation: true });
  if (schedule?.kind === "stream") {
    const { schedule: existing } = await loadExistingJob();
    if (existing.kind === "stream") {
      const merged = streamPatch
        ? applyExistingStreamSchedulePatch(existing, normalized)
        : existing;
      return { ...merged, command: schedule.command };
    }
    validateStreamScheduleMetadata(schedule);
  } else if (schedule?.kind === "on-exit" && !normalized.onExitCwdSupplied) {
    const { schedule: existing } = await loadExistingJob();
    if (existing.kind === "on-exit" && existing.cwd !== undefined) {
      return { ...schedule, cwd: existing.cwd };
    }
  } else if (schedule?.kind === "cron" && schedule.tz === undefined) {
    const { schedule: existing } = await loadExistingJob();
    if (existing.kind === "cron" && existing.tz !== undefined) {
      return { ...schedule, tz: existing.tz };
    }
  } else if (
    !schedule &&
    (normalized.requestedStaggerMs !== undefined || normalized.tz !== undefined)
  ) {
    const tz = parseCronTimezoneOption(normalized.tz);
    const { schedule: existing } = await loadExistingJob();
    if (existing.kind !== "cron") {
      throw new CronCliError("Current job is not a cron schedule; use --cron to convert first");
    }
    return {
      kind: "cron",
      expr: existing.expr,
      tz: tz ?? existing.tz,
      staggerMs: normalized.requestedStaggerMs ?? existing.staggerMs,
    };
  }
  return schedule;
}

function applyExistingStreamSchedulePatch(
  existing: CronSchedule,
  options: NormalizedScheduleOptions,
) {
  if (existing.kind !== "stream") {
    throw new CronCliError(
      "Current job is not a stream schedule; use --stream-command to convert first",
    );
  }
  const mode = options.streamModeSupplied ? options.streamMode : (existing.mode ?? "line");
  const match =
    options.streamMatchSupplied || mode === "line" ? options.streamMatch : existing.match;
  validateStreamScheduleMetadata({ mode, match });
  return {
    ...existing,
    cwd: options.streamCwdSupplied ? options.streamCwd : existing.cwd,
    mode,
    match,
    batchMs: options.streamBatchMs ?? existing.batchMs,
    maxBatchBytes: options.streamMaxBatchBytes ?? existing.maxBatchBytes,
  };
}

function validateStreamScheduleMetadata(
  schedule: Pick<Extract<CronSchedule, { kind: "stream" }>, "mode" | "match">,
): void {
  const mode = schedule.mode ?? "line";
  if (mode === "match" && !schedule.match) {
    throw new CronCliError("--stream-match is required when --stream-mode=match");
  }
  if (mode === "line" && schedule.match) {
    throw new CronCliError("--stream-match requires --stream-mode=match");
  }
}

function normalizeScheduleOptions(options: ScheduleOptionInput) {
  for (const value of [options.at, options.every, options.cron, options.onExit]) {
    if (typeof value === "string" && !value.trim()) {
      throw new CronCliError("Schedule values must not be blank");
    }
  }
  const onExitCommand = readNonBlankString(options.onExit) ?? "";
  const onExitCwd = readNonBlankString(options.onExitCwd);
  if (onExitCwd && !onExitCommand) {
    throw new CronCliError("--on-exit-cwd requires --on-exit.");
  }
  const tz = normalizeOptionalString(options.tz);
  if (typeof options.tz === "string" && !tz) {
    throw new CronCliError(INVALID_CRON_TIMEZONE_MESSAGE);
  }
  const staggerRaw = normalizeOptionalString(options.stagger) ?? "";
  if (typeof options.stagger === "string" && !staggerRaw) {
    throw new CronCliError("Invalid --stagger; use e.g. 30s, 1m, 5m");
  }
  const useExact = Boolean(options.exact);
  if (staggerRaw && useExact) {
    throw new CronCliError("Choose either --stagger or --exact, not both");
  }
  const streamModeSupplied = options.streamMode !== undefined;
  const streamModeRaw =
    normalizeOptionalString(options.streamMode) ?? (streamModeSupplied ? undefined : "line");
  if (streamModeRaw !== "line" && streamModeRaw !== "match") {
    throw new CronCliError("--stream-mode must be line or match");
  }
  const streamMode: "line" | "match" = streamModeRaw;
  const parsePositiveInteger = (value: unknown, flag: string): number | undefined => {
    const parsed =
      (typeof value === "string" || typeof value === "number") &&
      /^\d+$/u.test(String(value).trim())
        ? parseStrictPositiveInteger(value)
        : undefined;
    if (value !== undefined && parsed === undefined) {
      throw new CronCliError(`${flag} must be a positive integer`);
    }
    return parsed;
  };
  return {
    at: normalizeOptionalString(options.at) ?? "",
    every: normalizeOptionalString(options.every) ?? "",
    cronExpr: normalizeOptionalString(options.cron) ?? "",
    onExitCommand,
    onExitCwd,
    onExitCwdSupplied: options.onExitCwd !== undefined,
    streamCommand: parseCronStreamCommandArgv(options.streamCommand),
    streamCwd: readNonBlankString(options.streamCwd),
    streamCwdSupplied: options.streamCwd !== undefined,
    streamMode,
    streamModeSupplied,
    streamMatch: normalizeOptionalString(options.streamMatch),
    streamMatchSupplied: options.streamMatch !== undefined,
    streamBatchMs: parsePositiveInteger(options.streamBatchMs, "--stream-batch-ms"),
    streamMaxBatchBytes: parsePositiveInteger(
      options.streamMaxBatchBytes,
      "--stream-max-batch-bytes",
    ),
    tz,
    requestedStaggerMs: parseCronStaggerMs({ staggerRaw, useExact }),
  };
}

function hasStreamSchedulePatch(options: NormalizedScheduleOptions): boolean {
  return (
    options.streamCwdSupplied ||
    options.streamModeSupplied ||
    options.streamMatchSupplied ||
    options.streamBatchMs !== undefined ||
    options.streamMaxBatchBytes !== undefined
  );
}

function countChosenSchedules(options: NormalizedScheduleOptions): number {
  return [
    options.at,
    options.every,
    options.cronExpr,
    options.onExitCommand,
    options.streamCommand,
  ].filter(Boolean).length;
}

function resolveDirectSchedule(
  options: NormalizedScheduleOptions,
  behavior: { deferStreamMetadataValidation?: boolean } = {},
): CronSchedule | undefined {
  if (hasStreamSchedulePatch(options) && !options.streamCommand) {
    throw new CronCliError("Stream options require --stream-command.");
  }
  if (options.tz && options.every) {
    throw new CronCliError("--tz is only valid with --cron or offset-less --at");
  }
  if (options.requestedStaggerMs !== undefined && (options.at || options.every)) {
    throw new CronCliError("--stagger/--exact are only valid for cron schedules");
  }
  if (options.at) {
    const atIso = parseAt(options.at, options.tz);
    if (!atIso) {
      throw new CronCliError(
        "OpenClaw couldn’t use that run time. Use a date and time like 2030-01-15T09:00:00Z or a delay like 20m.",
      );
    }
    return { kind: "at", at: atIso };
  }
  if (options.every) {
    const everyMs = parsePositiveCronDurationMs(options.every);
    if (!everyMs) {
      throw new CronCliError(
        'OpenClaw couldn’t use that repeat interval. Use --every 10m or, when creating an automation, "every 10m".',
      );
    }
    return { kind: "every", everyMs };
  }
  if (options.cronExpr) {
    const tz = parseCronTimezoneOption(options.tz);
    if (!isValidCronExpression(options.cronExpr, tz)) {
      throw new CronCliError(
        `OpenClaw couldn’t use the cron expression “${options.cronExpr}”. For example, "0 7 * * *" means every day at 7:00 AM. Six-field expressions put seconds first.`,
      );
    }
    return {
      kind: "cron",
      expr: options.cronExpr,
      tz,
      staggerMs: options.requestedStaggerMs,
    };
  }
  if (options.onExitCommand) {
    if (options.tz || options.requestedStaggerMs !== undefined) {
      throw new CronCliError("--tz/--stagger/--exact are not valid with --on-exit");
    }
    return {
      kind: "on-exit",
      command: options.onExitCommand,
      ...(options.onExitCwd ? { cwd: options.onExitCwd } : {}),
    };
  }
  if (options.streamCommand) {
    if (options.tz || options.requestedStaggerMs !== undefined) {
      throw new CronCliError("--tz/--stagger/--exact are not valid with --stream-command");
    }
    const schedule: Extract<CronSchedule, { kind: "stream" }> = {
      kind: "stream",
      command: options.streamCommand,
      ...(options.streamCwd ? { cwd: options.streamCwd } : {}),
      mode: options.streamMode,
      ...(options.streamMatch ? { match: options.streamMatch } : {}),
      ...(options.streamBatchMs !== undefined ? { batchMs: options.streamBatchMs } : {}),
      ...(options.streamMaxBatchBytes !== undefined
        ? { maxBatchBytes: options.streamMaxBatchBytes }
        : {}),
    };
    if (!behavior.deferStreamMetadataValidation) {
      validateStreamScheduleMetadata(schedule);
    }
    return schedule;
  }
  return undefined;
}
