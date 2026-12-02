import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import type { ExecApprovalDecision } from "./exec-approvals-core.js";

export type ApprovalAuditMetadata = {
  kind: "exec" | "plugin";
  toolCallId?: string | null;
  pluginId?: string | null;
  toolName?: string | null;
};

type ApprovalAuditSource = {
  kind: "exec" | "plugin";
  runId: string;
  sessionKey: string;
  sessionId?: string;
  toolCallId?: string;
  pluginId?: string;
  toolName?: string;
};

export type ApprovalDecisionEvent = Readonly<{
  stream: "approval_audit";
  runId: string;
  sessionKey: string;
  sessionId?: string;
  ts: number;
  data: Readonly<
    Omit<ApprovalAuditSource, "runId" | "sessionKey" | "sessionId"> & {
      phase: "resolved";
      approvalId: string;
      decision: ExecApprovalDecision;
      reviewerId?: string;
      resolvedAtMs: number;
    }
  >;
}>;

// Neither the request payload nor its public broadcast may carry reviewer identity.
// Only the exact live record that won settlement can release it to its policy.
const state = resolveGlobalSingleton(
  Symbol.for("openclaw.approvalDecisionEvents"),
  () => ({
    sources: new WeakMap<object, ApprovalAuditSource>(),
    reviewers: new WeakMap<object, string>(),
    listeners: new Set<(event: ApprovalDecisionEvent) => void>(),
  }),
  (current) => current.listeners.clear(),
  "close-and-restart",
);

export function bindApprovalAuditSource(
  record: object,
  source: ApprovalAuditMetadata & { runId: string; sessionKey: string; sessionId?: string | null },
): void {
  const bound: ApprovalAuditSource = {
    kind: source.kind,
    runId: source.runId,
    sessionKey: source.sessionKey,
  };
  for (const key of ["sessionId", "toolCallId", "pluginId", "toolName"] as const) {
    const value = normalizeOptionalString(source[key]);
    if (value) {
      bound[key] = value;
    }
  }
  state.sources.set(record, bound);
}

export function getApprovalReviewerId(record: object): string | undefined {
  return state.reviewers.get(record);
}

/** Local-only observation. No prompt text, command arguments or transport metadata. */
export function onApprovalDecision(listener: (event: ApprovalDecisionEvent) => void): () => void {
  return registerListener(state.listeners, listener);
}

export function publishApprovalDecision(
  record: { id: string },
  decision: ExecApprovalDecision,
  resolvedAtMs: number,
  reviewerId?: string,
): void {
  if (reviewerId) {
    state.reviewers.set(record, reviewerId);
  }
  const source = state.sources.get(record);
  if (!source || !state.listeners.size) {
    return;
  }
  const { runId, sessionKey, sessionId, ...metadata } = source;
  const event = Object.freeze({
    stream: "approval_audit" as const,
    runId,
    sessionKey,
    ...(sessionId ? { sessionId } : {}),
    ts: resolvedAtMs,
    data: Object.freeze({
      ...metadata,
      phase: "resolved" as const,
      approvalId: record.id,
      decision,
      ...(reviewerId ? { reviewerId } : {}),
      resolvedAtMs,
    }),
  });
  // Invoke observers synchronously. Discard failures without logging private metadata.
  const listenersAtSettlement = [...state.listeners];
  for (const listener of listenersAtSettlement) {
    if (!state.listeners.has(listener)) {
      continue;
    }
    try {
      void Promise.resolve(listener(event)).catch(() => undefined);
    } catch {
      // A synchronous failure cannot suppress delivery to the remaining observers.
    }
  }
}
