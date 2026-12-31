import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { sanitizeExecApprovalDisplayText } from "../infra/exec-approval-text-sanitize.js";
import {
  normalizeRfc9562Uuid,
  PROCESS_EXEC_POLICY_DEFAULT_TIMEOUT_MS,
  PROCESS_EXEC_POLICY_MAX_COMBINED_TIMEOUT_MS,
  PROCESS_EXEC_POLICY_MAX_TIMEOUT_MS,
  type ProcessExecAuditDecision,
  type ProcessExecAuditEvent,
  type ProcessExecPolicyContext,
  type ProcessExecPolicyProposedOutcome,
  type ProcessExecRestrictEvaluation,
  type ProcessExecutionSubjectV1,
  type ToolExecPolicyConfigEntry,
} from "../infra/process-exec-policy-types.js";
import { isPlainObject } from "../utils.js";
import type { PluginTrustedProcessExecPolicyRegistration } from "./host-hooks.js";
import type {
  PluginRegistry,
  PluginTrustedToolPolicyRegistryRegistration,
} from "./registry-types.js";
import { getActivePluginRegistry } from "./runtime.js";

const MAX_POLICY_REASON_CHARS = 280;

type ProcessExecPolicyRegistry =
  | { trustedToolPolicies?: PluginRegistry["trustedToolPolicies"] }
  | null
  | undefined;

function findAgentExecPolicies(
  config: OpenClawConfig | undefined,
  agentId: string | undefined,
): ToolExecPolicyConfigEntry[] | undefined {
  const normalizedTarget = agentId?.trim().toLowerCase();
  if (!normalizedTarget) {
    return undefined;
  }
  const entries = config?.agents?.entries;
  if (!entries || typeof entries !== "object") {
    return undefined;
  }
  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (id.trim().toLowerCase() === normalizedTarget) {
      return entry.tools?.exec?.policies;
    }
  }
  return undefined;
}

export function resolveConfiguredProcessExecPolicies(
  config: OpenClawConfig | undefined,
  agentId?: string,
): ToolExecPolicyConfigEntry[] {
  const agentPolicies = findAgentExecPolicies(config, agentId);
  const raw = agentPolicies ?? config?.tools?.exec?.policies;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const normalized: ToolExecPolicyConfigEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const plugin = typeof entry.plugin === "string" ? entry.plugin.trim() : "";
    const policy = typeof entry.policy === "string" ? entry.policy.trim() : "";
    const role = entry.role;
    if (!plugin || !policy || (role !== "observe" && role !== "restrict" && role !== "authorize")) {
      continue;
    }
    normalized.push({
      plugin,
      policy,
      role,
      requireExactBinding: entry.requireExactBinding === true,
      ...(typeof entry.timeoutMs === "number" &&
      Number.isFinite(entry.timeoutMs) &&
      entry.timeoutMs > 0
        ? { timeoutMs: Math.min(Math.trunc(entry.timeoutMs), PROCESS_EXEC_POLICY_MAX_TIMEOUT_MS) }
        : {}),
    });
  }
  return normalized;
}

export function hasConfiguredProcessExecPolicies(
  config: OpenClawConfig | undefined,
  agentId?: string,
): boolean {
  return resolveConfiguredProcessExecPolicies(config, agentId).length > 0;
}

function findRegisteredProcessExecPolicy(
  registry: ProcessExecPolicyRegistry,
  pluginId: string,
  policyId: string,
): PluginTrustedProcessExecPolicyRegistration | undefined {
  let registrations: PluginTrustedToolPolicyRegistryRegistration[];
  try {
    const raw = registry?.trustedToolPolicies;
    registrations = Array.isArray(raw) ? [...raw] : [];
  } catch {
    return undefined;
  }
  for (const entry of registrations) {
    try {
      if (entry.pluginId !== pluginId) {
        continue;
      }
      const policy = entry.policy;
      if (policy && policy.target === "process.exec" && policy.id === policyId) {
        return policy;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function sanitizePolicyReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = sanitizeExecApprovalDisplayText(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned.length > MAX_POLICY_REASON_CHARS
    ? `${cleaned.slice(0, MAX_POLICY_REASON_CHARS - 1).trimEnd()}…`
    : cleaned;
}

function cloneFrozenSubject(subject: ProcessExecutionSubjectV1): ProcessExecutionSubjectV1 {
  return structuredClone(subject);
}

function parseRestrictEvaluation(
  raw: unknown,
): { ok: true; value: ProcessExecRestrictEvaluation } | { ok: false } {
  if (!isPlainObject(raw) || typeof raw.kind !== "string") {
    return { ok: false };
  }
  if (raw.kind === "abstain") {
    return { ok: true, value: { kind: "abstain" } };
  }
  if (raw.kind === "ask") {
    const reason = sanitizePolicyReason(raw.reason);
    return { ok: true, value: { kind: "ask", ...(reason ? { reason } : {}) } };
  }
  if (raw.kind === "deny") {
    const reason = sanitizePolicyReason(raw.reason);
    return { ok: true, value: { kind: "deny", ...(reason ? { reason } : {}) } };
  }
  return { ok: false };
}

async function runWithTimeoutAndAbort<T>(
  work: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<
  { ok: true; value: T } | { ok: false; kind: "timeout" | "aborted" | "error"; elapsedMs: number }
> {
  if (parentSignal?.aborted) {
    return { ok: false, kind: "aborted", elapsedMs: 0 };
  }
  const controller = new AbortController();
  const startedAt = Date.now();
  let timedOut = false;
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason);
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          timedOut = true;
          controller.abort(new Error("process.exec policy timeout"));
          reject(new Error("process.exec policy timeout"));
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();
    });
    const value = await Promise.race([
      Promise.resolve().then(() => work(controller.signal)),
      timeoutPromise,
    ]);
    return { ok: true, value };
  } catch {
    const elapsedMs = Date.now() - startedAt;
    if (parentSignal?.aborted) {
      return { ok: false, kind: "aborted", elapsedMs };
    }
    if (timedOut) {
      return { ok: false, kind: "timeout", elapsedMs };
    }
    return { ok: false, kind: "error", elapsedMs };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export type ProcessExecRestrictEvaluationResult =
  | { decision: "abstain"; reasons: string[]; policyIds: string[] }
  | { decision: "ask"; reasons: string[]; policyIds: string[] }
  | { decision: "deny"; reason: string; policyIds: string[] };

export async function evaluateProcessExecRestrictPolicies(params: {
  policies: readonly ToolExecPolicyConfigEntry[];
  subject: ProcessExecutionSubjectV1;
  proposedOutcome: ProcessExecPolicyProposedOutcome;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  abortSignal?: AbortSignal;
  registry?: ProcessExecPolicyRegistry;
  combinedTimeoutMs?: number;
}): Promise<ProcessExecRestrictEvaluationResult> {
  const authorizeCount = params.policies.filter((entry) => entry.role === "authorize").length;
  if (authorizeCount > 1) {
    return {
      decision: "deny",
      reason:
        'invalid tools.exec.policies configuration: at most one "authorize" policy is allowed',
      policyIds: [],
    };
  }

  const restrictEntries = params.policies.filter((entry) => entry.role === "restrict");
  if (restrictEntries.length === 0) {
    return { decision: "abstain", reasons: [], policyIds: [] };
  }

  const registry = params.registry ?? getActivePluginRegistry();
  const combinedBudgetMs = Math.min(
    Math.max(1, params.combinedTimeoutMs ?? PROCESS_EXEC_POLICY_MAX_COMBINED_TIMEOUT_MS),
    PROCESS_EXEC_POLICY_MAX_COMBINED_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  const policyEvaluationId = randomUUID();
  const emitPolicyWaitPhase = (phase: "waiting-policy" | "policy-resolved") => {
    if (!params.runId) {
      return;
    }
    emitAgentEvent({
      runId: params.runId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      stream: "lifecycle",
      data: { phase, policyEvaluationId },
    });
  };

  const askReasons: string[] = [];
  const askPolicyIds: string[] = [];
  const evaluatedPolicyIds: string[] = [];

  emitPolicyWaitPhase("waiting-policy");
  try {
    for (const entry of restrictEntries) {
      params.abortSignal?.throwIfAborted();
      const label = `${entry.plugin}/${entry.policy}`;
      evaluatedPolicyIds.push(label);

      const registration = findRegisteredProcessExecPolicy(registry, entry.plugin, entry.policy);
      if (!registration || typeof registration.evaluate !== "function") {
        return {
          decision: "deny",
          reason: `blocked by ${label}: process.exec policy is not loaded`,
          policyIds: evaluatedPolicyIds,
        };
      }

      if (entry.requireExactBinding === true && params.subject.bindingLevel !== "exact") {
        return {
          decision: "deny",
          reason: `blocked by ${label}: exact command binding required (got ${params.subject.bindingLevel})`,
          policyIds: evaluatedPolicyIds,
        };
      }

      const elapsedTotal = Date.now() - startedAt;
      const remainingCombinedMs = combinedBudgetMs - elapsedTotal;
      if (remainingCombinedMs <= 0) {
        return {
          decision: "deny",
          reason: `blocked by ${label}: combined policy timeout exceeded (${combinedBudgetMs}ms)`,
          policyIds: evaluatedPolicyIds,
        };
      }

      const perPolicyTimeoutMs = Math.min(
        entry.timeoutMs ?? PROCESS_EXEC_POLICY_DEFAULT_TIMEOUT_MS,
        PROCESS_EXEC_POLICY_MAX_TIMEOUT_MS,
        remainingCombinedMs,
      );
      const frozenSubject = cloneFrozenSubject(params.subject);
      const outcome = await runWithTimeoutAndAbort(
        (signal) => {
          const policyCtx: ProcessExecPolicyContext = {
            role: "restrict",
            proposedOutcome: params.proposedOutcome,
            requireExactBinding: entry.requireExactBinding === true,
            abortSignal: signal,
          };
          return registration.evaluate!(frozenSubject, policyCtx);
        },
        perPolicyTimeoutMs,
        params.abortSignal,
      );

      if (!outcome.ok) {
        if (outcome.kind === "aborted") {
          params.abortSignal?.throwIfAborted();
          throw new Error("process.exec policy evaluation aborted");
        }
        if (outcome.kind === "timeout") {
          return {
            decision: "deny",
            reason: `blocked by ${label}: policy timed out after ${outcome.elapsedMs}ms`,
            policyIds: evaluatedPolicyIds,
          };
        }
        return {
          decision: "deny",
          reason: `blocked by ${label}: policy evaluation failed`,
          policyIds: evaluatedPolicyIds,
        };
      }

      const parsed = parseRestrictEvaluation(outcome.value);
      if (!parsed.ok) {
        return {
          decision: "deny",
          reason: `blocked by ${label}: invalid restrict policy decision`,
          policyIds: evaluatedPolicyIds,
        };
      }

      if (parsed.value.kind === "deny") {
        return {
          decision: "deny",
          reason: parsed.value.reason
            ? `blocked by ${label}: ${parsed.value.reason}`
            : `blocked by ${label}`,
          policyIds: evaluatedPolicyIds,
        };
      }

      if (parsed.value.kind === "ask") {
        askPolicyIds.push(label);
        askReasons.push(
          parsed.value.reason ? `${label}: ${parsed.value.reason}` : `${label}: approval required`,
        );
      }
    }
  } finally {
    emitPolicyWaitPhase("policy-resolved");
  }

  if (askReasons.length > 0) {
    return {
      decision: "ask",
      reasons: askReasons,
      policyIds: askPolicyIds,
    };
  }
  return {
    decision: "abstain",
    reasons: [],
    policyIds: evaluatedPolicyIds,
  };
}

export function dispatchProcessExecAudit(params: {
  policies: readonly ToolExecPolicyConfigEntry[];
  subject: ProcessExecutionSubjectV1;
  decision: ProcessExecAuditDecision;
  decisionRef?: string;
  policyIds?: readonly string[];
  reason?: string;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  registry?: ProcessExecPolicyRegistry;
}): ProcessExecAuditEvent {
  const validDecisionRef = normalizeRfc9562Uuid(params.decisionRef);
  const sanitizedReason = sanitizePolicyReason(params.reason);
  const event: ProcessExecAuditEvent = {
    phase: "process_exec_policy",
    requestId: params.subject.requestId,
    subjectDigest: params.subject.subjectDigest,
    bindingLevel: params.subject.bindingLevel,
    riskSignals: { ...params.subject.riskSignals },
    adapter: params.subject.origin.adapter,
    decision: params.decision,
    ...(validDecisionRef ? { decisionRef: validDecisionRef } : {}),
    ...(params.policyIds && params.policyIds.length > 0
      ? { policyIds: [...params.policyIds] }
      : {}),
    ...(sanitizedReason ? { reason: sanitizedReason } : {}),
  };

  if (params.runId) {
    emitAgentEvent({
      runId: params.runId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      stream: "exec_audit",
      data: event,
    });
  }

  const observeEntries = params.policies.filter((entry) => entry.role === "observe");
  if (observeEntries.length > 0) {
    const registry = params.registry ?? getActivePluginRegistry();
    for (const entry of observeEntries) {
      const registration = findRegisteredProcessExecPolicy(registry, entry.plugin, entry.policy);
      if (!registration || typeof registration.observe !== "function") {
        continue;
      }
      const snapshot = structuredClone(event);
      queueMicrotask(() => {
        void Promise.resolve()
          .then(() => registration.observe?.(snapshot))
          .catch(() => {});
      });
    }
  }

  return event;
}
