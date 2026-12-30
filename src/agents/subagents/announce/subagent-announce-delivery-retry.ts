import { collectErrorGraphCandidates } from "@openclaw/normalization-core/error-coercion";
import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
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
  return (
    clampTimerTimeoutMs(configured) ??
    resolveTimeoutMs("agents.subagent-announce", DEFAULT_SUBAGENT_ANNOUNCE_TIMEOUT_MS, cfg)
  );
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
