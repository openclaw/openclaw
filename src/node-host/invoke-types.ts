import type { SystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import type { SystemRunApprovalPlan } from "../infra/exec-approvals.js";

export type NodeInvokeRequestPayload = {
  id: string;
  nodeId: string;
  command: string;
  traceparent?: string;
  paramsJSON?: string | null;
  timeoutMs?: number | null;
  idempotencyKey?: string | null;
  sessionKey?: string | null;
};

export type SystemRunParams = {
  command: string[];
  rawCommand?: string | null;
  systemRunPlan?:
    | (SystemRunApprovalPlan & { requireNodeAllowlist?: boolean })
    | { allowlist: SystemRunApprovalPlan }
    | null;
  cwd?: string | null;
  env?: Record<string, string>;
  executionContext?: SystemRunExecutionContext;
  pty?: boolean;
  timeoutMs?: number | null;
  companionInvokeReserveMs?: number;
  needsScreenRecording?: boolean | null;
  agentId?: string | null;
  sessionKey?: string | null;
  approved?: boolean | null;
  approvalDecision?: string | null;
  approvalSource?: string | null;
  requireNodeAllowlist?: boolean;
  runId?: string | null;
  suppressNotifyOnExit?: boolean | null;
};

export type RunResult = {
  pty?: true;
  exitCode?: number;
  timedOut: boolean;
  noOutputTimedOut?: boolean;
  success: boolean;
  stdout: string;
  stderr: string;
  error?: string | null;
  truncated: boolean;
};

export type ExecEventPayload = {
  sessionKey: string;
  runId: string;
  host: string;
  command?: string;
  exitCode?: number;
  timedOut?: boolean;
  success?: boolean;
  output?: string;
  reason?: string;
  suppressNotifyOnExit?: boolean;
};
