import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type {
  ApprovalScope,
  StreamApprovalProposal,
} from "../../packages/gateway-protocol/src/schema/approvals.js";
import type { ExecApprovalRequestParams } from "../../packages/gateway-protocol/src/schema/exec-approvals.js";
import type { CommandExplanationSummary } from "./command-analysis/explain.js";
import type { ExecApprovalPolicySnapshot } from "./exec-approval-policy-snapshot.js";
import type { ExecAllowlistEntry, McpToolGrant } from "./exec-approvals.types.js";

export const EXEC_APPROVAL_TRUNCATION_MARKER = "…[truncated]";
export const EXEC_APPROVAL_WARNING_OVERSIZED_MARKER =
  "[exec approval warning exceeds display size limit; full text suppressed]";
export const LOGIN_STARTUP_WARNING =
  "The same command can behave differently if your shell configuration changes. This approval covers both the command shown and anything your shell runs automatically at startup.";
export const LOGIN_APPROVAL_WARNING =
  LOGIN_STARTUP_WARNING +
  "\n\nAlways allow lets this agent repeat the exact command on this host without asking again, even if what runs at startup changes.";
export const LOGIN_TERMINAL_WARNING =
  "This command runs in a writable terminal. The agent can send input while it runs.";
export const LOGIN_OPEN_TERMINAL_WARNING =
  "This login shell opens a writable terminal. The agent can enter additional commands during this session.";
export const LOGIN_GRANT_REQUIRED =
  "This request is still pending. Open the approval in OpenClaw to authorize terminal input or save a permission.";

export type ExecHost = "sandbox" | "gateway" | "node";
export type ExecTarget = "auto" | ExecHost;
export type ExecSecurity = "deny" | "allowlist" | "full";
export type ExecAsk = "off" | "on-miss" | "always";
export type ExecMode = "deny" | "allowlist" | "ask" | "auto" | "full";
export type ExecApprovalDecision = "allow-once" | "allow-always" | "deny";
export const EXEC_APPROVAL_DECISIONS = ["allow-once", "allow-always", "deny"] as const;
export type ExecApprovalUnavailableDecision = "allow-always";

const EXEC_TARGET_VALUES: readonly ExecTarget[] = ["auto", "sandbox", "gateway", "node"];

function normalizeExecPolicyValue<T extends string>(
  value: unknown,
  values: readonly T[],
): T | null {
  const normalized = normalizeOptionalLowercaseString(value);
  return values.find((candidate) => candidate === normalized) ?? null;
}

export function normalizeExecTarget(value?: string | null): ExecTarget | null {
  return normalizeExecPolicyValue(value, EXEC_TARGET_VALUES);
}

export function requireValidExecTarget(value?: unknown): ExecTarget | null {
  if (value == null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid exec host value type ${typeof value}. Allowed values: ${EXEC_TARGET_VALUES.join(
        ", ",
      )}.`,
    );
  }
  const normalized = normalizeOptionalLowercaseString(value);
  if (!normalized) {
    return null;
  }
  const target = normalizeExecTarget(normalized);
  if (target) {
    return target;
  }
  throw new Error(
    `Invalid exec host "${value}". Allowed values: ${EXEC_TARGET_VALUES.join(", ")}.`,
  );
}

export function normalizeExecSecurity(value?: unknown): ExecSecurity | null {
  return normalizeExecPolicyValue(value, ["deny", "allowlist", "full"]);
}

export function normalizeExecAsk(value?: unknown): ExecAsk | null {
  return normalizeExecPolicyValue(value, ["off", "on-miss", "always"]);
}

export function normalizeExecMode(value?: string | null): ExecMode | null {
  return normalizeExecPolicyValue(value, ["deny", "allowlist", "ask", "auto", "full"]);
}

export function resolveExecModeFromPolicy(params: {
  security: ExecSecurity;
  ask: ExecAsk;
}): ExecMode {
  if (params.security === "deny") {
    return "deny";
  }
  if (params.security === "allowlist" && params.ask === "off") {
    return "allowlist";
  }
  if (params.security === "full" && params.ask !== "always") {
    return "full";
  }
  return "ask";
}

export function resolveExactExecModeFromPolicy(params: {
  security: ExecSecurity;
  ask: ExecAsk;
}): ExecMode | null {
  if (params.ask === "always" || (params.security === "full" && params.ask === "on-miss")) {
    return null;
  }
  return resolveExecModeFromPolicy(params);
}

export function resolveExecPolicyForMode(mode: ExecMode): {
  security: ExecSecurity;
  ask: ExecAsk;
  autoReview: boolean;
} {
  switch (mode) {
    case "deny":
      return { security: "deny", ask: "off", autoReview: false };
    case "allowlist":
      return { security: "allowlist", ask: "off", autoReview: false };
    case "ask":
      return { security: "allowlist", ask: "on-miss", autoReview: false };
    case "auto":
      return { security: "allowlist", ask: "on-miss", autoReview: true };
    case "full":
      return { security: "full", ask: "off", autoReview: false };
  }
  const exhaustiveMode: never = mode;
  throw new Error(`Unsupported exec mode: ${String(exhaustiveMode)}`);
}

export function resolveExecModePolicy(params: {
  mode?: ExecMode | null;
  security: ExecSecurity;
  ask: ExecAsk;
}): {
  mode: ExecMode;
  security: ExecSecurity;
  ask: ExecAsk;
  autoReview: boolean;
} {
  if (!params.mode) {
    return {
      mode: resolveExecModeFromPolicy({ security: params.security, ask: params.ask }),
      security: params.security,
      ask: params.ask,
      autoReview: false,
    };
  }
  return {
    mode: params.mode,
    ...resolveExecPolicyForMode(params.mode),
  };
}

export type SystemRunApprovalBinding = Pick<
  SystemRunApprovalPlan,
  "argv" | "cwd" | "agentId" | "sessionKey"
> & {
  envHash: string | null;
};

export type SystemRunApprovalFileOperand = NonNullable<SystemRunApprovalPlan["mutableFileOperand"]>;

export type SystemRunApprovalPlan = SchemaContract<
  Omit<NonNullable<ExecApprovalRequestParams["systemRunPlan"]>, "policySnapshot">
> & {
  policySnapshot?: ExecApprovalPolicySnapshot;
};

export type ExecApprovalCommandSpan = NonNullable<
  ExecApprovalRequestParams["commandSpans"]
>[number];

type ExecApprovalCronExecutionSource = {
  jobId: string;
  jobConfigRevision: string;
  legacyScratchEnvHash?: string;
};

export type ExecApprovalRequestPayload = {
  command: string;
  commandPreview?: string | null;
  commandArgv?: string[];
  envKeys?: string[];
  systemRunBinding?: SystemRunApprovalBinding | null;
  systemRunPlan?: SystemRunApprovalPlan | null;
  loginOperation?: string;
  loginInput?: ExecApprovalRequestParams["loginInput"];
  cwd?: string | null;
  nodeId?: string | null;
  host?: string | null;
  security?: string | null;
  ask?: string | null;
  /** @deprecated Approval notes are ignored. */
  acceptsNote?: boolean;
  warningText?: string | null;
  streamProposal?: StreamApprovalProposal;
  scope?: ApprovalScope | null;
  commandAnalysis?: CommandExplanationSummary | null;
  commandSpans?: ExecApprovalCommandSpan[];
  unavailableDecisions?: readonly ExecApprovalUnavailableDecision[];
  allowedDecisions?: readonly ExecApprovalDecision[];
  agentId?: string | null;
  resolvedPath?: string | null;
  sessionKey?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  toolCallId?: string | null;
  turnSourceChannel?: string | null;
  turnSourceTo?: string | null;
  turnSourceAccountId?: string | null;
  turnSourceThreadId?: string | number | null;
  cronExecutionSource?: ExecApprovalCronExecutionSource | null;
  cronOperationBinding?: string | null;
};

function completeApprovalText(value: string | null | undefined) {
  return Boolean(
    value?.trim() &&
    !value.endsWith(EXEC_APPROVAL_TRUNCATION_MARKER) &&
    !value.startsWith("[exec approval command exceeds display size limit;"),
  );
}

export function hasLoginApprovalWarning(value: string | null | undefined): boolean {
  return (
    value === LOGIN_APPROVAL_WARNING || value?.startsWith(LOGIN_APPROVAL_WARNING + "\n") === true
  );
}

export function displayLoginDirectory(value: string): string {
  return value.includes(" ") ? JSON.stringify(value) : value;
}

export function displayLoginWarning(text: string, offersAlways: boolean): string {
  return !offersAlways && hasLoginApprovalWarning(text)
    ? LOGIN_STARTUP_WARNING + text.slice(LOGIN_APPROVAL_WARNING.length)
    : text;
}

export function hasCompleteLoginApprovalWarning(value: string | null | undefined): boolean {
  return (
    value != null &&
    hasLoginApprovalWarning(value) &&
    !value.includes(EXEC_APPROVAL_TRUNCATION_MARKER) &&
    !value.includes(EXEC_APPROVAL_WARNING_OVERSIZED_MARKER)
  );
}

export const LOGIN_WARNING_INCOMPLETE =
  "Deny this request and ask for a shorter warning for full review.";

export function loginGrantForDecision(
  input: ExecApprovalRequestPayload["loginInput"],
  decision: string,
) {
  if (decision === "deny") {
    return undefined;
  }
  if (input === "terminal") {
    return "terminal";
  }
  return decision === "allow-always" ? "startup" : undefined;
}

export function loginAuthorizationError(
  request: ExecApprovalRequestPayload,
  decision: string,
  grant: unknown,
  humanReviewer: boolean,
) {
  if (!humanReviewer) {
    return "An authorized reviewer is required for this login operation.";
  }
  if (
    !request.cwd?.trim() ||
    !request.loginInput ||
    (request.host !== "gateway" && !(request.host === "node" && request.nodeId?.trim()))
  ) {
    return "Cannot establish the login operation. Deny this request and start a new one.";
  }
  return grant === loginGrantForDecision(request.loginInput, decision)
    ? null
    : LOGIN_GRANT_REQUIRED;
}

export function hasCompleteLoginReview(params: {
  command: string;
  cwd?: string | null;
  host?: string | null;
  nodeId?: string | null;
  loginOperation?: string | null;
  warningText?: string | null;
  expiresAtMs?: number;
  nowMs?: number;
}) {
  return Boolean(
    params.loginOperation &&
    (params.host === "gateway" ||
      (params.host === "node" && completeApprovalText(params.nodeId))) &&
    completeApprovalText(params.command) &&
    completeApprovalText(params.cwd) &&
    hasCompleteLoginApprovalWarning(params.warningText) &&
    params.expiresAtMs !== undefined &&
    params.expiresAtMs > (params.nowMs ?? Date.now()),
  );
}

export type ExecApprovalLookup = Pick<
  ExecApprovalRequestPayload,
  | "host"
  | "nodeId"
  | "agentId"
  | "sessionKey"
  | "runId"
  | "cwd"
  | "loginOperation"
  | "loginInput"
  | "scope"
  | "warningText"
  | "commandPreview"
> & {
  id?: string;
  commandText?: string;
  expiresAtMs?: number;
  allowedDecisions?: unknown;
};

export function canReviewLogin(details: ExecApprovalLookup, id: string) {
  return (
    details.id === id &&
    Number.isFinite(details.expiresAtMs) &&
    Array.isArray(details.allowedDecisions) &&
    details.allowedDecisions.includes("deny") &&
    hasCompleteLoginReview({ ...details, command: details.commandText ?? "" })
  );
}

export type ExecApprovalRequest = {
  approvalKind?: "exec";
  id: string;
  request: ExecApprovalRequestPayload;
  createdAtMs: number;
  expiresAtMs: number;
};

export type ExecApprovalResolved = {
  id: string;
  decision: ExecApprovalDecision;
  resolvedBy?: string | null;
  ts: number;
  request?: ExecApprovalRequest["request"];
};

export type ExecApprovalsDefaults = Partial<Omit<ExecApprovalPolicySnapshot, "allowlistRules">>;

export type ExecApprovalsAgent = ExecApprovalsDefaults & {
  allowlist?: ExecAllowlistEntry[];
  mcpTools?: McpToolGrant[];
};

export type ExecApprovalsFile = {
  version: 1;
  socket?: {
    path?: string;
    token?: string;
  };
  defaults?: ExecApprovalsDefaults;
  agents?: Record<string, ExecApprovalsAgent>;
};

export type ExecApprovalsSnapshot = {
  path: string;
  exists: boolean;
  raw: string | null;
  file: ExecApprovalsFile;
  hash: string;
};

export type ExecApprovalsResolved = {
  path: string;
  socketPath: string;
  token: string;
  defaults: Required<ExecApprovalsDefaults>;
  agent: Required<ExecApprovalsDefaults>;
  agentSources: {
    security: string | null;
    ask: string | null;
    askFallback: string | null;
  };
  allowlist: ExecAllowlistEntry[];
  file: ExecApprovalsFile;
};

export const DEFAULT_EXEC_APPROVAL_TIMEOUT_MS = 1_800_000;

export function stripExecApprovalsSocketCredentials(file: ExecApprovalsFile): ExecApprovalsFile {
  const { path: _path, token: _token, ...metadata } = file.socket ?? {};
  return {
    ...file,
    socket: Object.keys(metadata).length ? metadata : undefined,
  };
}

export function stripExecApprovalsRawSocketCredentials(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.socket) ||
    (!Object.hasOwn(parsed.socket, "path") && !Object.hasOwn(parsed.socket, "token"))
  ) {
    return raw;
  }
  const { path: _path, token: _token, ...metadata } = parsed.socket;
  if (Object.keys(metadata).length) {
    parsed.socket = metadata;
  } else {
    delete parsed.socket;
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}
