import type { ExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
import type { ExecAsk, ExecSecurity } from "./exec-approvals-core.js";
import type { AllowAlwaysPattern, ExecAllowlistEntry } from "./exec-approvals.types.js";
import type { ExecCommandSegment } from "./exec-command-analysis-types.js";

export type ExecApprovalsDefaultOverrides = {
  security?: ExecSecurity;
  ask?: ExecAsk;
  askFallback?: ExecSecurity;
  autoAllowSkills?: boolean;
  requireSocket?: boolean;
};

export type AllowAlwaysPersistenceReason =
  | "no-reusable-pattern"
  | "prompt-only"
  | "runtime-payload"
  | "unplanned";

export type AllowAlwaysPersistenceDecision =
  | { kind: "patterns"; patterns: readonly AllowAlwaysPattern[]; commandText?: string }
  | { kind: "exact-command"; commandText: string }
  | { kind: "one-shot"; reasons: AllowAlwaysPersistenceReason[] };

export type ExecApprovalUsageAuthorization = {
  source: "current-policy" | "ask-fallback" | "explicit-approval" | "auto-review";
  security: ExecSecurity;
  ask: ExecAsk;
  bypassHostApprovalFloors?: boolean;
  allowlistSatisfied: boolean;
  policySnapshot?: ExecApprovalPolicySnapshot;
  commandAnalysis?: { analysisOk: boolean; segments: readonly ExecCommandSegment[] };
  requireAutoAllowSkills?: boolean;
  requireExactCommandApproval?: boolean;
  requireDurableAllowlistApproval?: boolean;
};

export type ExecAuthorizationCommitInput = {
  agentId: string | undefined;
  matches: readonly (ExecAllowlistEntry & { resolvedPath?: string })[];
  command: string;
  resolvedPath?: string;
  authorization: ExecApprovalUsageAuthorization;
  allowAlwaysDecision?: AllowAlwaysPersistenceDecision;
  /** Native spawn consumes this final admission even when no usage row changes. */
  requireCommit?: true;
};

export type ExecAuthorizationCommitOutcome = { ok: true } | { ok: false; message: string };
