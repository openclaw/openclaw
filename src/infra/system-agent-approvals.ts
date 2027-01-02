import type { ExecApprovalDecision } from "./exec-approvals-core.js";

export type SystemAgentApprovalRequestPayload = {
  title: string;
  description: string;
  command: string;
  proposalHash: string;
  allowedDecisions: readonly ExecApprovalDecision[];
  agentId?: string | null;
  sessionKey?: string | null;
  sessionId: string;
  runId?: string | null;
  turnSourceChannel?: string | null;
  turnSourceTo?: string | null;
  turnSourceAccountId?: string | null;
  turnSourceThreadId?: string | number | null;
};

export type SystemAgentApprovalRequest = {
  approvalKind?: "system-agent";
  id: string;
  request: SystemAgentApprovalRequestPayload;
  createdAtMs: number;
  expiresAtMs: number;
};

export type SystemAgentApprovalApplicationStatus = "applied" | "not-applied";

export type SystemAgentApprovalResolved = {
  id: string;
  decision: ExecApprovalDecision;
  resolvedBy?: string | null;
  ts: number;
  request?: SystemAgentApprovalRequestPayload;
  applicationStatus?: SystemAgentApprovalApplicationStatus;
  configSaved?: true;
  terminalStatus?: "expired" | "cancelled";
};

export function savedConfigApprovalId(id: string): string | undefined {
  return typeof id === "string" &&
    /^system-agent:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    ? id
    : undefined;
}

export const SYSTEM_AGENT_APPROVAL_TIMEOUT_MS = 10 * 60_000;
export const SYSTEM_AGENT_APPROVAL_DECISIONS = ["allow-once", "deny"] as const;
