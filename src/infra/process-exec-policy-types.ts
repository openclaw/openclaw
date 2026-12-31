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

export type ProcessExecPolicyRole = "observe" | "restrict" | "authorize";

export type ProcessExecPolicyProposedOutcome = "allow" | "ask" | "deny";

export type ProcessExecRestrictEvaluation =
  | { kind: "abstain" }
  | { kind: "ask"; reason?: string }
  | { kind: "deny"; reason?: string };

export type ProcessExecAuthorizeEvaluation =
  | { kind: "abstain" }
  | { kind: "deny"; reason?: string; decisionRef?: string }
  | { kind: "covered"; grantAuthorizationId: string; decisionRef: string }
  | {
      kind: "require-external-verification";
      label: string;
      decisionRef: string;
      decisions: Array<"allow-once" | "allow-always">;
    };

export type ProcessExecPolicyEvaluation =
  | ProcessExecRestrictEvaluation
  | ProcessExecAuthorizeEvaluation;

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
  decisionRef?: string;
  policyIds?: string[];
  reason?: string;
};

export type ToolExecPolicyConfigEntry = {
  plugin: string;
  policy: string;
  role: ProcessExecPolicyRole;
  requireExactBinding?: boolean;
  timeoutMs?: number;
};

const RFC_9562_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isRfc9562Uuid(value: unknown): value is string {
  return typeof value === "string" && RFC_9562_UUID_RE.test(value.trim());
}

export function normalizeRfc9562Uuid(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return RFC_9562_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}
