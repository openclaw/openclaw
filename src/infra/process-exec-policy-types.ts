export const PROCESS_EXEC_POLICY_DEFAULT_TIMEOUT_MS = 15_000;
export const PROCESS_EXEC_POLICY_MAX_TIMEOUT_MS = 120_000;
export const PROCESS_EXEC_POLICY_MAX_COMBINED_TIMEOUT_MS = 120_000;

export type ProcessExecutionBindingLevel = "exact" | "command-only" | "dynamic";

export type ProcessExecutionRiskSignals = {
  hasPipeline: boolean;
  hasCwdChange: boolean;
  hasDynamicExpansion: boolean;
  hasInlineEval: boolean;
  hasScriptOperand: boolean;
  hasShellStartupEnv: boolean;
};

export type ProcessExecutionSubjectAdapter =
  | "gateway-exec"
  | "gateway-sandbox"
  | "gateway-node"
  | "codex-app-server";

export type ProcessExecutionSubjectV1 = {
  version: 1;
  capability: "process.exec";
  requestId: string;
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  origin: {
    adapter: ProcessExecutionSubjectAdapter;
    toolCallId?: string;
  };
  process:
    | { invocation: "argv"; argv: string[] }
    | { invocation: "shell"; shell: string; command: string };
  cwd?: string;
  bindingLevel: ProcessExecutionBindingLevel;
  riskSignals: ProcessExecutionRiskSignals;
  environment:
    | { mode: "inherit" | "replace"; names: string[]; valuesDigest: `sha256:${string}` }
    | {
        mode: "codex-managed" | "codex-user-inherited";
        names?: string[];
        valuesDigest?: `sha256:${string}`;
      };
  stdin?: { bytes: number; digest: `sha256:${string}` };
  mutableFiles?: Array<{ path: string; digest: `sha256:${string}` }>;
  limits?: { timeoutMs: number; noOutputTimeoutMs?: number; maxOutputBytes?: number };
  subjectDigest: `sha256:${string}`;
};

type ProcessExecPolicyRole = "observe" | "restrict";

export type ProcessExecPolicyProposedOutcome = "allow" | "ask" | "deny";

export type ProcessExecRestrictEvaluation =
  | { kind: "abstain" }
  | { kind: "ask"; reason?: string }
  | { kind: "deny"; reason?: string };

export type ProcessExecPolicyContext = {
  role: ProcessExecPolicyRole;
  proposedOutcome: ProcessExecPolicyProposedOutcome;
  requireExactBinding: boolean;
  abortSignal?: AbortSignal;
};

export type ProcessExecAuditDecision = "allow" | "ask" | "deny";

export type ProcessExecAuditEvent = {
  phase: "process_exec_policy";
  requestId: string;
  subjectDigest: `sha256:${string}`;
  bindingLevel: ProcessExecutionBindingLevel;
  riskSignals: ProcessExecutionRiskSignals;
  adapter: ProcessExecutionSubjectAdapter;
  decision: ProcessExecAuditDecision;
  stage: "pending" | "final";
  policyIds?: string[];
  reasonCode?:
    | "host-denied"
    | "non-interactive-approval"
    | "binding-unavailable"
    | "binding-changed"
    | "policy-denied"
    | "standing-grant"
    | "grant-invalidated"
    | "auto-review-denied"
    | "approval-denied"
    | "approval-request-failed"
    | "approval-state-write-failed"
    | "run-aborted"
    | "gateway-draining"
    | "launch-unconfirmed"
    | "spawn-failed";
};

export type ToolExecPolicyConfigEntry = {
  plugin: string;
  policy: string;
  role: ProcessExecPolicyRole;
  requireExactBinding?: boolean;
  timeoutMs?: number;
};
