import { randomUUID } from "node:crypto";
import type { SystemRunApprovalPlan } from "../infra/exec-approvals.js";
import {
  NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
  NODE_AGENT_CLI_INPUT_SUBMITTED,
} from "../infra/node-commands.js";
import { getInProcessGatewayRequestContext } from "../plugins/runtime/gateway-request-scope.js";
import {
  invokeNodeClaudeSkillRuntime,
  type NodeClaudeSkillRuntime,
} from "./node-claude-skill-runtime.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { NodeInvokeResult } from "./node-registry.js";

export async function invokeNodeClaudeCliRun(params: {
  assertCurrent?: () => void;
  beforeDispatch?: () => Promise<void>;
  nodeId: string;
  argv: string[];
  stdin: string;
  cwd?: string;
  env?: Record<string, string>;
  clearEnv?: string[];
  systemPrompt?: string;
  agentId?: string;
  sessionKey?: string;
  approvalDecision?: "allow-once" | "allow-always";
  systemRunPlan?: SystemRunApprovalPlan;
  timeoutMs: number;
  idleTimeoutMs: number;
  onProgress: (chunk: string) => void;
  onDispatchReady?: () => void;
  onInputSubmitted?: () => void;
  signal?: AbortSignal;
  skillRuntime?: NodeClaudeSkillRuntime;
}): Promise<NodeInvokeResult> {
  const context = getInProcessGatewayRequestContext();
  if (!context) {
    return {
      ok: false,
      error: { code: "UNAVAILABLE", message: "Gateway node runtime unavailable" },
    };
  }
  const node = context.nodeRegistry.get(params.nodeId);
  if (!node || !node.commands.includes(NODE_AGENT_CLI_CLAUDE_RUN_COMMAND)) {
    return {
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "paired node does not advertise Claude CLI agent runs",
      },
    };
  }
  const allowlist = resolveNodeCommandAllowlist(context.getRuntimeConfig(), {
    ...node,
    approvedCommands: node.commands,
  });
  const allowed = isNodeCommandAllowed({
    command: NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
    declaredCommands: node.commands,
    allowlist,
  });
  if (!allowed.ok) {
    return {
      ok: false,
      error: {
        code: "PERMISSION_DENIED",
        message: `paired-node Claude CLI agent runs are blocked by node command policy (${allowed.reason})`,
      },
    };
  }
  params.skillRuntime?.assertCurrent();
  const onProgress = (chunk: string) => {
    if (chunk === NODE_AGENT_CLI_INPUT_SUBMITTED) {
      params.onInputSubmitted?.();
    } else {
      params.onProgress(chunk);
    }
  };
  const invocation: Parameters<typeof context.nodeRegistry.invoke>[0] = {
    nodeId: params.nodeId,
    expectedConnId: node.connId,
    ...(node.pairingGeneration ? { expectedPairingGeneration: node.pairingGeneration } : {}),
    command: NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
    params: {
      argv: params.argv,
      stdin: params.stdin,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      env: { ...params.env, CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1" },
      ...(params.clearEnv ? { clearEnv: params.clearEnv } : {}),
      ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      ...(params.approvalDecision ? { approvalDecision: params.approvalDecision } : {}),
      ...(params.systemRunPlan ? { systemRunPlan: params.systemRunPlan } : {}),
      idleTimeoutMs: params.idleTimeoutMs,
      timeoutMs: params.timeoutMs,
      ...(params.skillRuntime ? { skillRuntime: true } : {}),
    },
    timeoutMs: params.timeoutMs,
    idleTimeoutMs: params.idleTimeoutMs,
    idempotencyKey: randomUUID(),
    onProgress,
    onDispatchReady: params.onDispatchReady,
    authorizeDispatch: params.beforeDispatch
      ? async () => {
          await params.beforeDispatch?.();
          return true;
        }
      : undefined,
    ...(params.signal ? { signal: params.signal } : {}),
    isDispatchAuthorized: () => {
      params.assertCurrent?.();
      return true;
    },
  };
  const result = params.skillRuntime
    ? await invokeNodeClaudeSkillRuntime({
        registry: context.nodeRegistry,
        invocation,
        runtime: params.skillRuntime,
        onProgress,
      })
    : await context.nodeRegistry.invoke(invocation);
  if (
    !result.ok &&
    result.error?.message?.includes(
      "environment key is not allowed: CLAUDE_CODE_DISABLE_FILE_MENTIONS",
    )
  ) {
    return {
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "Upgrade and restart this node host for managed Claude input.",
      },
    };
  }
  return result;
}
