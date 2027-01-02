import { randomUUID } from "node:crypto";
import { readAgentConfigEntry } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { sanitizeExecApprovalDisplayText } from "../infra/exec-approval-text-sanitize.js";
import {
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
import { capturePluginLifecycleAuthority, getPluginRecordRegistry } from "./registry-lifecycle.js";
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

export function resolveConfiguredProcessExecPolicies(
  config: OpenClawConfig | undefined,
  agentId?: string,
): ToolExecPolicyConfigEntry[] {
  const agentPolicies =
    config && agentId?.trim()
      ? readAgentConfigEntry(config, agentId)?.tools?.exec?.policies
      : undefined;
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
    if (!plugin || !policy || (role !== "observe" && role !== "restrict")) {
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

function findRestriction(registry: PluginRegistry, plugin: string, id: string) {
  try {
    const owners = registry.plugins.filter((record) => record.id === plugin);
    const registrations = registry.trustedToolPolicies.filter(
      (candidate) => candidate.pluginId === plugin && candidate.policy.id === id,
    );
    const owner = owners[0];
    const registration = registrations[0];
    if (
      !owner ||
      !registration ||
      owners.length !== 1 ||
      registrations.length !== 1 ||
      owner.source !== registration.source
    ) {
      return undefined;
    }
    const policy = registration.policy;
    if (policy.target === "process.exec" && typeof policy.evaluate === "function") {
      return { owner, registration, policy, evaluate: policy.evaluate };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function captureRestriction(registry: PluginRegistry | null, entry: ToolExecPolicyConfigEntry) {
  const { plugin, policy: id } = entry;
  if (!registry) {
    return undefined;
  }
  const selected = findRestriction(registry, plugin, id);
  if (!selected) {
    return undefined;
  }
  const { owner, registration, policy, evaluate } = selected;
  const live = capturePluginLifecycleAuthority(registry, owner);
  if (!live) {
    return undefined;
  }
  return {
    evaluate: evaluate.bind(policy),
    isCurrent() {
      if (!live()) {
        return false;
      }
      const current = findRestriction(getPluginRecordRegistry(registry, owner), plugin, id);
      return (
        current?.owner === owner &&
        current.registration === registration &&
        current.policy === policy &&
        current.evaluate === evaluate
      );
    },
  };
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
  let timer: NodeJS.Timeout | undefined;
  let onParentAbort: (() => void) | undefined;
  try {
    const abortPromise = parentSignal
      ? new Promise<never>((_resolve, reject) => {
          onParentAbort = () => {
            controller.abort(parentSignal.reason);
            reject(new Error("process.exec policy aborted"));
          };
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        })
      : undefined;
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
    const workPromise = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    });
    const racers: Array<Promise<T>> = [workPromise, timeoutPromise];
    if (abortPromise) {
      racers.push(abortPromise);
    }
    const value = await Promise.race(racers);
    if (parentSignal?.aborted) {
      return { ok: false, kind: "aborted", elapsedMs: Date.now() - startedAt };
    }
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
    if (onParentAbort) {
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }
}

export type ProcessExecRestrictEvaluationResult =
  | {
      decision: "abstain" | "ask";
      reasons: string[];
      policyIds: string[];
      isCurrent: () => boolean;
    }
  | { decision: "deny"; reason: string; policyIds: string[] };

export async function evaluateProcessExecRestrictPolicies(params: {
  policies: readonly ToolExecPolicyConfigEntry[];
  subject: ProcessExecutionSubjectV1;
  proposedOutcome: ProcessExecPolicyProposedOutcome;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  abortSignal?: AbortSignal;
  registry?: PluginRegistry | null;
  combinedTimeoutMs?: number;
}): Promise<ProcessExecRestrictEvaluationResult> {
  const restrictEntries = params.policies.filter((entry) => entry.role === "restrict");
  if (restrictEntries.length === 0) {
    return { decision: "abstain", reasons: [], policyIds: [], isCurrent: () => true };
  }

  const registry = params.registry === undefined ? getActivePluginRegistry() : params.registry;
  const restrictions = restrictEntries.map((entry) => ({
    entry,
    binding: captureRestriction(registry, entry),
  }));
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
  const unloaded = (label: string): ProcessExecRestrictEvaluationResult => ({
    decision: "deny",
    reason: `blocked by ${label}: process.exec policy was unloaded or reloaded during evaluation`,
    policyIds: evaluatedPolicyIds,
  });

  emitPolicyWaitPhase("waiting-policy");
  try {
    for (const { entry, binding } of restrictions) {
      params.abortSignal?.throwIfAborted();
      const label = `${entry.plugin}/${entry.policy}`;
      evaluatedPolicyIds.push(label);

      if (!binding) {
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
          if (!binding.isCurrent()) {
            throw new Error("process.exec policy is no longer loaded");
          }
          return binding.evaluate(frozenSubject, policyCtx);
        },
        perPolicyTimeoutMs,
        params.abortSignal,
      );

      params.abortSignal?.throwIfAborted();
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

      if (!binding.isCurrent()) {
        return unloaded(label);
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
  params.abortSignal?.throwIfAborted();

  const lostRestriction = () => restrictions.find(({ binding }) => !binding?.isCurrent());
  const lost = lostRestriction();
  if (lost) {
    return unloaded(`${lost.entry.plugin}/${lost.entry.policy}`);
  }

  return {
    decision: askReasons.length > 0 ? "ask" : "abstain",
    reasons: askReasons,
    policyIds: askReasons.length > 0 ? askPolicyIds : evaluatedPolicyIds,
    isCurrent: () => !lostRestriction(),
  };
}

export function dispatchProcessExecAudit(params: {
  policies: readonly ToolExecPolicyConfigEntry[];
  subject: ProcessExecutionSubjectV1;
  decision: ProcessExecAuditDecision;
  policyIds?: readonly string[];
  reasonCode?: ProcessExecAuditEvent["reasonCode"];
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  registry?: ProcessExecPolicyRegistry;
}): ProcessExecAuditEvent {
  const event: ProcessExecAuditEvent = {
    phase: "process_exec_policy",
    requestId: params.subject.requestId,
    subjectDigest: params.subject.subjectDigest,
    bindingLevel: params.subject.bindingLevel,
    riskSignals: { ...params.subject.riskSignals },
    adapter: params.subject.origin.adapter,
    decision: params.decision,
    stage: params.decision === "ask" ? "pending" : "final",
    ...(params.policyIds && params.policyIds.length > 0
      ? { policyIds: [...params.policyIds] }
      : {}),
    ...(params.reasonCode ? { reasonCode: params.reasonCode } : {}),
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
