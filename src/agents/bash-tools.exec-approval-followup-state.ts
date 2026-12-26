import { randomUUID } from "node:crypto";
import {
  isFutureDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { cloneExecElevatedDefaults, type ExecElevatedDefaults } from "./bash-tools.exec-types.js";

const EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_PREFIX = "exec-approval-followup:";
const EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_NONCE_MARKER = ":nonce:";
const EXEC_APPROVAL_FOLLOWUP_RUNTIME_HANDOFF_TTL_MS = 5 * 60 * 1000;

type ExecApprovalFollowupRuntimeHandoff = {
  kind: "exec-approval-followup";
  approvalId: string;
  sessionKey: string;
  idempotencyKey: string;
  bashElevated?: ExecElevatedDefaults;
  resultText?: string;
};

type ExecApprovalFollowupRuntimeHandoffRegistration = {
  handoffId: string;
  idempotencyKey: string;
};

type ExecApprovalFollowupRuntimeHandoffEntry = ExecApprovalFollowupRuntimeHandoff & {
  expiresAtMs: number;
  claimId?: string;
};

const execApprovalFollowupRuntimeHandoffs = new Map<
  string,
  ExecApprovalFollowupRuntimeHandoffEntry
>();

function cloneExecApprovalFollowupRuntimeHandoff(
  value: ExecApprovalFollowupRuntimeHandoff,
): ExecApprovalFollowupRuntimeHandoff {
  return {
    kind: value.kind,
    approvalId: value.approvalId,
    sessionKey: value.sessionKey,
    idempotencyKey: value.idempotencyKey,
    ...(value.bashElevated ? { bashElevated: cloneExecElevatedDefaults(value.bashElevated) } : {}),
    ...(value.resultText !== undefined ? { resultText: value.resultText } : {}),
  };
}

function pruneExpiredExecApprovalFollowupRuntimeHandoffs(nowMs: number): void {
  for (const [handoffId, entry] of execApprovalFollowupRuntimeHandoffs) {
    if (!isFutureDateTimestampMs(entry.expiresAtMs, { nowMs })) {
      execApprovalFollowupRuntimeHandoffs.delete(handoffId);
    }
  }
}

export function buildExecApprovalFollowupIdempotencyKey(params: {
  approvalId: string;
  nonce?: string;
}): string {
  const base = `${EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_PREFIX}${params.approvalId}`;
  const nonce = normalizeOptionalString(params.nonce);
  return nonce ? `${base}${EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_NONCE_MARKER}${nonce}` : base;
}

export function parseExecApprovalFollowupApprovalId(idempotencyKey: string): string | undefined {
  const normalized = normalizeOptionalString(idempotencyKey);
  if (!normalized?.startsWith(EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_PREFIX)) {
    return undefined;
  }
  const body = normalized.slice(EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_PREFIX.length);
  const nonceMarker = body.lastIndexOf(EXEC_APPROVAL_FOLLOWUP_IDEMPOTENCY_NONCE_MARKER);
  return normalizeOptionalString(nonceMarker >= 0 ? body.slice(0, nonceMarker) : body);
}

export function registerExecApprovalFollowupRuntimeHandoff(params: {
  approvalId: string;
  sessionKey: string;
  bashElevated?: ExecElevatedDefaults;
  resultText?: string;
}): ExecApprovalFollowupRuntimeHandoffRegistration | undefined {
  const approvalId = normalizeOptionalString(params.approvalId);
  const sessionKey = normalizeOptionalString(params.sessionKey);
  if (!approvalId || !sessionKey || (!params.bashElevated && params.resultText === undefined)) {
    return undefined;
  }
  const nowMs = Date.now();
  pruneExpiredExecApprovalFollowupRuntimeHandoffs(nowMs);
  const expiresAtMs = resolveExpiresAtMsFromDurationMs(
    EXEC_APPROVAL_FOLLOWUP_RUNTIME_HANDOFF_TTL_MS,
    { nowMs },
  );
  if (expiresAtMs === undefined) {
    return undefined;
  }
  const handoffId = randomUUID();
  const idempotencyKey = buildExecApprovalFollowupIdempotencyKey({
    approvalId,
    nonce: randomUUID(),
  });
  execApprovalFollowupRuntimeHandoffs.set(handoffId, {
    kind: "exec-approval-followup",
    approvalId,
    sessionKey,
    idempotencyKey,
    ...(params.bashElevated
      ? { bashElevated: cloneExecElevatedDefaults(params.bashElevated) }
      : {}),
    ...(params.resultText !== undefined ? { resultText: params.resultText } : {}),
    expiresAtMs,
  });
  return { handoffId, idempotencyKey };
}

export function claimExecApprovalFollowupRuntimeHandoff(params: {
  handoffId?: string;
  approvalId?: string;
  idempotencyKey?: string;
  sessionKey?: string;
  claimId?: string;
}): ExecApprovalFollowupRuntimeHandoff | undefined {
  const handoffId = normalizeOptionalString(params.handoffId);
  const approvalId = normalizeOptionalString(params.approvalId);
  const idempotencyKey = normalizeOptionalString(params.idempotencyKey);
  const claimId = normalizeOptionalString(params.claimId);
  if (!handoffId || !approvalId || !idempotencyKey || !claimId) {
    return undefined;
  }
  const nowMs = Date.now();
  pruneExpiredExecApprovalFollowupRuntimeHandoffs(nowMs);
  const entry = execApprovalFollowupRuntimeHandoffs.get(handoffId);
  if (!entry) {
    return undefined;
  }
  const sessionKey = normalizeOptionalString(params.sessionKey);
  if (
    entry.approvalId !== approvalId ||
    entry.idempotencyKey !== idempotencyKey ||
    entry.sessionKey !== sessionKey
  ) {
    return undefined;
  }
  if (entry.claimId && entry.claimId !== claimId) {
    return undefined;
  }
  entry.claimId = claimId;
  return cloneExecApprovalFollowupRuntimeHandoff(entry);
}

export function finalizeExecApprovalFollowupRuntimeHandoff(params: {
  handoffId?: string;
  claimId?: string;
}): boolean {
  const handoffId = normalizeOptionalString(params.handoffId);
  const claimId = normalizeOptionalString(params.claimId);
  if (!handoffId || !claimId) {
    return false;
  }
  const entry = execApprovalFollowupRuntimeHandoffs.get(handoffId);
  if (entry && !isFutureDateTimestampMs(entry.expiresAtMs)) {
    execApprovalFollowupRuntimeHandoffs.delete(handoffId);
    return false;
  }
  if (entry?.claimId !== claimId) {
    return false;
  }
  execApprovalFollowupRuntimeHandoffs.delete(handoffId);
  return true;
}

export function releaseExecApprovalFollowupRuntimeHandoff(params: {
  handoffId?: string;
  claimId?: string;
}): boolean {
  const handoffId = normalizeOptionalString(params.handoffId);
  const claimId = normalizeOptionalString(params.claimId);
  if (!handoffId || !claimId) {
    return false;
  }
  const entry = execApprovalFollowupRuntimeHandoffs.get(handoffId);
  if (entry?.claimId !== claimId) {
    return false;
  }
  delete entry.claimId;
  return true;
}

export function isExecApprovalFollowupSessionRebound(params: {
  expectedSessionId?: string;
  resolvedSessionId?: string;
}): boolean {
  const expected = normalizeOptionalString(params.expectedSessionId);
  const resolved = normalizeOptionalString(params.resolvedSessionId);
  return Boolean(expected && resolved && expected !== resolved);
}
