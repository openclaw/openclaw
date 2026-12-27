import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { SpawnResult } from "openclaw/plugin-sdk/process-runtime";
import {
  isRecord,
  normalizeOptionalString as nonEmptyString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  crabboxCommandError,
  crabboxCommandOutput,
  parseCrabboxJson,
  runCrabboxCommand,
} from "./crabbox-worker-command.js";
import { WARM_IMAGE_COMMAND_TIMEOUT_MS } from "./crabbox-worker-timeouts.js";
import type { WarmImageRecord } from "./crabbox-worker-warm-image-records.js";

export const CHECKPOINT_ID_PATTERN = /^chk_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

export class CrabboxCheckpointCreateError extends Error {
  private readonly notSubmitted?: { provider: string; leaseId: string };
  private readonly unsupported?: { message: string };

  static wasNotSubmitted(error: unknown, context: { provider: string; id: string }): boolean {
    return (
      error instanceof CrabboxCheckpointCreateError &&
      error.notSubmitted?.provider === context.provider &&
      error.notSubmitted.leaseId === context.id
    );
  }

  static unsupportedCapture(
    error: unknown,
    context: { provider: string; id: string },
  ): { message: string } | undefined {
    return error instanceof CrabboxCheckpointCreateError && this.wasNotSubmitted(error, context)
      ? error.unsupported
      : undefined;
  }

  constructor(result: SpawnResult) {
    super(crabboxCommandError("checkpoint create", result).message);
    if (
      result.termination !== "exit" ||
      result.code === null ||
      result.code === 0 ||
      result.killed ||
      result.signal !== null ||
      (result.cleanup !== undefined && result.cleanup !== "normal") ||
      result.outputLimitExceeded ||
      result.outputErrorStream ||
      result.stdoutTruncatedBytes ||
      result.stderrTruncatedBytes ||
      result.stdout.length > 4096
    ) {
      return;
    }
    try {
      const record = parseCheckpointJson(result.stdout, "create");
      if (
        Object.keys(record).length === 6 &&
        record.schema === "crabbox.checkpoint.create.failure.v1" &&
        record.outcome === "not_submitted" &&
        record.localReservation === "removed" &&
        typeof record.provider === "string" &&
        typeof record.leaseId === "string" &&
        typeof record.checkpointId === "string" &&
        CHECKPOINT_ID_PATTERN.test(record.checkpointId)
      ) {
        this.notSubmitted = { provider: record.provider, leaseId: record.leaseId };
      } else if (
        Object.keys(record).length === 7 &&
        record.schema === "crabbox.checkpoint.create.failure.v1" &&
        record.outcome === "not_submitted" &&
        record.reason === "native_unsupported" &&
        record.localReservation === "none" &&
        typeof record.provider === "string" &&
        typeof record.leaseId === "string" &&
        typeof record.message === "string" &&
        record.message.length > 0 &&
        record.message.length <= 1024
      ) {
        this.notSubmitted = { provider: record.provider, leaseId: record.leaseId };
        this.unsupported = { message: record.message };
      }
    } catch {}
  }
}

function parseCheckpointJson(stdout: string, action: string): Record<string, unknown> {
  const parsed = parseCrabboxJson(stdout, `checkpoint ${action}`);
  if (!isRecord(parsed)) {
    throw new Error(`Crabbox checkpoint ${action} returned an invalid record`);
  }
  return parsed;
}

export function parseCreatedCheckpoint(
  stdout: string,
  leaseId: string,
): Pick<WarmImageRecord, "checkpointId" | "kind" | "state"> & { captureEstablished: boolean } {
  const record = parseCheckpointJson(stdout, "create");
  const checkpointId = nonEmptyString(record.id);
  const kind = nonEmptyString(record.kind);
  const nativeState = isRecord(record.native) ? nonEmptyString(record.native.state) : undefined;
  if (
    !checkpointId ||
    !CHECKPOINT_ID_PATTERN.test(checkpointId) ||
    !kind ||
    record.leaseId !== leaseId ||
    !nativeState
  ) {
    throw new Error("Crabbox checkpoint create returned an invalid native checkpoint");
  }
  return {
    checkpointId,
    kind,
    captureEstablished: record.captureEstablished === true,
    state: ["available", "ready", "succeeded", "completed"].includes(nativeState.toLowerCase())
      ? "available"
      : "pending",
  };
}

export function parseForkedCheckpoint(
  stdout: string,
  expected: { checkpointId: string; leaseId: string; provider: string; slug: string },
): void {
  const fork = parseCheckpointJson(stdout, "fork");
  if (
    fork.checkpointId !== expected.checkpointId ||
    fork.leaseId !== expected.leaseId ||
    fork.provider !== expected.provider ||
    fork.slug !== expected.slug ||
    !nonEmptyString(fork.workdir)
  ) {
    throw new Error("Crabbox checkpoint fork returned an invalid lease identity");
  }
}

export function parseCheckpointAvailability(stdout: string): "available" | "pending" | "missing" {
  const record = parseCheckpointJson(stdout, "inspect");
  if (!nonEmptyString(record.localState) || !nonEmptyString(record.nextAction)) {
    throw new Error("Crabbox checkpoint inspect returned an invalid verification record");
  }
  if (record.providerState === undefined || record.providerState === "missing") {
    return "missing";
  }
  if (typeof record.providerState !== "string") {
    throw new Error("Crabbox checkpoint inspect returned an invalid provider state");
  }
  return record.providerState === "available" ||
    record.nextAction === "fork_or_delete" ||
    record.nextAction === "fork_restore_or_delete"
    ? "available"
    : "pending";
}

export type CheckpointContext = {
  binary: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
};
export type MaintenanceContext = Omit<CheckpointContext, "binary"> & {
  binaries: readonly string[];
  periodic?: true;
};

export class CrabboxCheckpointDeletePendingError extends Error {}

function isRetryableCheckpointDeletion(
  result: SpawnResult,
  checkpointId: string | undefined,
): boolean {
  if (
    !checkpointId ||
    result.termination !== "exit" ||
    result.code !== 1 ||
    result.killed ||
    result.signal !== null ||
    result.outputLimitExceeded ||
    result.outputErrorStream ||
    result.stdoutTruncatedBytes ||
    result.stderrTruncatedBytes ||
    result.stdout.trim()
  ) {
    return false;
  }
  const diagnostic = result.stderr.trim();
  const path = `/v1/checkpoints/${checkpointId}`;
  const pending = `coordinator DELETE ${path}: http 409: `;
  const prefix = [
    pending,
    `coordinator GET ${path}: http 503: `,
    `coordinator DELETE ${path}: http 503: `,
  ].find((candidate) => diagnostic.startsWith(candidate));
  if (!prefix) {
    return false;
  }
  try {
    const response: unknown = JSON.parse(diagnostic.slice(prefix.length));
    return (
      isRecord(response) &&
      (prefix === pending
        ? response.error === "checkpoint_delete_in_progress"
        : response.error === "coordinator_overloaded" && response.retryable === true)
    );
  } catch {
    return false;
  }
}

function assertCurrent(context: CheckpointContext | MaintenanceContext) {
  context.assertCurrent?.();
  context.signal?.throwIfAborted();
}

export const resolveWarmImageCommandTimeoutMs = () =>
  resolveTimeoutMs("plugin.crabbox.warm-image-command", WARM_IMAGE_COMMAND_TIMEOUT_MS);

export async function checkpointCommand(
  context: CheckpointContext,
  action: "create" | "delete" | "fork" | "inspect" | "list" | "scrub",
  args: string[],
  timeoutMs = resolveWarmImageCommandTimeoutMs(),
  input?: string,
): Promise<string> {
  assertCurrent(context);
  const commandAction = action === "scrub" ? action : `checkpoint ${action}`;
  const result = await runCrabboxCommand({
    action: commandAction,
    args,
    binary: context.binary,
    timeoutMs,
    ...(context.signal ? { signal: context.signal } : {}),
    ...(input === undefined ? {} : { input }),
  });
  if (action === "create" && (result.termination !== "exit" || result.code !== 0)) {
    throw new CrabboxCheckpointCreateError(result);
  }
  if (
    action === "delete" &&
    (result.termination === "timeout" || isRetryableCheckpointDeletion(result, args[2]))
  ) {
    throw new CrabboxCheckpointDeletePendingError(
      crabboxCommandError(commandAction, result).message,
    );
  }
  return crabboxCommandOutput(commandAction, result);
}

export async function deleteCheckpoint(
  context: CheckpointContext | MaintenanceContext,
  checkpointId: string,
  remainingMs: () => number,
): Promise<boolean> {
  const binaries = "binary" in context ? [context.binary] : context.binaries;
  for (const [index, binary] of binaries.entries()) {
    assertCurrent(context);
    const timeoutMs = remainingMs();
    if (timeoutMs <= 0) {
      return false;
    }
    const stdout = await checkpointCommand(
      { ...context, binary },
      "delete",
      ["checkpoint", "delete", checkpointId],
      timeoutMs,
    );
    if (
      index === binaries.length - 1 ||
      !stdout.split("\n").some((line) => line.trim() === `checkpoint absent id=${checkpointId}`)
    ) {
      return true;
    }
  }
  return false;
}
