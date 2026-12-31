import { resolveExecApprovalsDisplayPath } from "./exec-approvals-config.js";
import type { ExecApprovalsDefaultOverrides } from "./exec-approvals-contracts.js";
import type { ExecApprovalsResolved, ExecApprovalsSnapshot } from "./exec-approvals-core.js";
import { resolveExecApprovalsFromFileInternal } from "./exec-approvals-resolver.js";
import {
  ensureExecApprovalsSnapshot,
  loadCurrentExecApprovalsPolicy,
} from "./exec-approvals-store.js";

export * from "./exec-approvals-analysis.js";
export * from "./exec-approvals-allowlist.js";
export * from "./exec-approvals-core.js";
export * from "./exec-approvals-generated-migration.js";
export type { ExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
export type { AllowAlwaysPattern, ExecAllowlistEntry } from "./exec-approvals.types.js";
export type { ExecApprovalsDefaultOverrides } from "./exec-approvals-contracts.js";
export {
  DEFAULT_EXEC_APPROVAL_ASK_FALLBACK,
  getLegacyExecApprovalsAgentError,
  normalizeExecApprovalsInternal as normalizeExecApprovals,
  resolveExecApprovalsDisplayPath,
} from "./exec-approvals-config.js";
export { resolveExecApprovalsFromFileInternal as resolveExecApprovalsFromFile } from "./exec-approvals-resolver.js";
export {
  ensureExecApprovalsSnapshot,
  loadExecApprovals,
  loadExecApprovalsReadOnly,
  loadExecApprovalsReadOnlyAsync,
  readExecApprovalsSnapshot,
  readExecApprovalsSnapshotAsync,
  restoreExecApprovalsSnapshotLocked,
  updateExecApprovals,
  withAgentExecApprovalsRemoved,
} from "./exec-approvals-store.js";

export function redactExecApprovals(
  snapshot: Omit<ExecApprovalsSnapshot, "raw"> & { raw?: ExecApprovalsSnapshot["raw"] },
): Omit<ExecApprovalsSnapshot, "raw"> {
  const { raw: _raw, ...rest } = snapshot;
  const socketPath = snapshot.file.socket?.path?.trim();
  return {
    ...rest,
    file: {
      ...snapshot.file,
      socket: socketPath ? { path: socketPath } : undefined,
    },
  };
}

export async function resolveExecApprovalsLocked(
  agentId?: string,
  overrides?: ExecApprovalsDefaultOverrides,
): Promise<ExecApprovalsResolved> {
  const path = resolveExecApprovalsDisplayPath();
  const file = overrides?.requireSocket
    ? (await ensureExecApprovalsSnapshot(undefined, undefined, { current: true })).file
    : await loadCurrentExecApprovalsPolicy();
  return resolveExecApprovalsFromFileInternal({
    file,
    agentId,
    overrides,
    path,
    socketPath: file.socket?.path,
    token: file.socket?.token,
  });
}

export {
  maxAsk,
  minSecurity,
  normalizeExecApprovalUnavailableDecisions,
  requiresExecApproval,
  resolveExecApprovalAllowedDecisions,
  resolveExecApprovalRequestAllowedDecisions,
  resolveExecApprovalUnavailableDecisions,
} from "./exec-approvals-policy.js";
export {
  createExecApprovalPolicySnapshot,
  hasDurableExecApproval,
  hasExactCommandDurableExecApproval,
  hasNodeCommandAllowAlwaysMarker,
  isExecApprovalPolicySnapshotCurrent,
  resolveAllowAlwaysPatternCoverage,
  resolveAllowAlwaysPersistenceDecision,
  resolveDurableExecApprovalRequirement,
} from "./exec-approvals-allow-always.js";
export type { AllowAlwaysPersistenceDecision } from "./exec-approvals-contracts.js";
export { commitExecAuthorizationLocked } from "./exec-approvals-authorization.js";
export type { ExecApprovalUsageAuthorization } from "./exec-approvals-authorization.js";
