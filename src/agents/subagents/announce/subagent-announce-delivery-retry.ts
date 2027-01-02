import { collectErrorGraphCandidates } from "@openclaw/normalization-core/error-coercion";
import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { SessionEntryChangedDuringReadError } from "../../../config/sessions/session-entry-read-errors.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";

const DEFAULT_SUBAGENT_ANNOUNCE_TIMEOUT_MS = 120_000;

export class SourceOwnerChangedError extends Error {
  readonly abortCause = "source-changed" as const;
  constructor() {
    super("subagent source lifecycle changed before completion delivery");
    this.name = "SourceOwnerChangedError";
  }
}

export function resolveSubagentAnnounceTimeoutMs(cfg: OpenClawConfig): number {
  const configured = cfg.agents?.defaults?.subagents?.announceTimeoutMs;
  return clampTimerTimeoutMs(configured) ?? DEFAULT_SUBAGENT_ANNOUNCE_TIMEOUT_MS;
}

export function summarizeDeliveryError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || "error";
  }
  if (typeof error === "string") {
    return error;
  }
  if (error === undefined || error === null) {
    return "unknown error";
  }
  try {
    return JSON.stringify(error);
  } catch {
    return "error";
  }
}

export function failedBeforeVisibleReply(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
    candidate.reason,
  ]).some((candidate) => {
    const record = asOptionalObjectRecord(candidate);
    return record?.providerStarted === false || record?.code === "incomplete_result";
  });
}

export function isUnstartedSessionReadConflict(error: unknown): boolean {
  const candidates = collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
    candidate.reason,
  ]);
  return (
    candidates.some((candidate) => candidate instanceof SessionEntryChangedDuringReadError) &&
    candidates.some((candidate) => asOptionalObjectRecord(candidate)?.providerStarted === false)
  );
}

export function hasAnnounceSendEvidence(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (candidate) => [
    candidate.cause,
    candidate.error,
    candidate.reason,
  ]).some((candidate) => {
    const record = asOptionalObjectRecord(candidate);
    return record?.sentBeforeError === true || record?.visibleReplySent === true;
  });
}
