import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import { stripCliNativeAuthEnv } from "../agents/cli-runner/execution-env.js";
import type { DesktopHostConfig } from "../config/types.desktop.js";
import { createExecApprovalPolicySnapshot } from "../infra/exec-approvals.js";
import type { ComputerDesktopSession } from "../plugins/computer-desktop.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import type { OpenClawPluginNodeHostCommandContext } from "../plugins/types.node-host.js";
import type { NodeHostClient, NodeInvokeResponder } from "./client.js";
import {
  decodeClaudeCliNodeRunParams,
  CLAUDE_NODE_CLEAR_ENV,
  type ClaudeCliNodeRunParams,
  type ClaudeCliNodeRunResult,
} from "./invoke-agent-cli-claude-params.js";
import { runClaudeCliNodeCommand } from "./invoke-agent-cli-claude.js";
import { buildSystemRunApprovalPlan } from "./invoke-system-run-plan.js";
import { handleSystemRunInvoke, resolveEffectiveSystemRunExecPolicy } from "./invoke-system-run.js";
import type { NodeInvokeRequestPayload, RunResult } from "./invoke-types.js";
import type { SkillBinsProvider } from "./runtime-skill-bins.js";

export type NodeHostInvokeRuntime = {
  claudePath?: string;
  signal?: AbortSignal;
  pluginCommandIo?: OpenClawPluginNodeHostCommandIo;
  pluginCommandContext?: OpenClawPluginNodeHostCommandContext;
  installedAppsSharingEnabled?: boolean;
  gatewayUrl?: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
  desktopHostConfig?: DesktopHostConfig;
  nativeDesktopComputer?: (
    parentInvokeId: string,
    signal: AbortSignal,
  ) => Promise<ComputerDesktopSession>;
  emitProgress?: (text: string) => Promise<void>;
};

const CLAUDE_NODE_AUTH_INPUTS = [
  {
    requestEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    descriptorEnv: "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  },
  {
    requestEnv: "ANTHROPIC_API_KEY",
    descriptorEnv: "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  },
] as const;

function prepareClaudeNodeSecretInput(params: {
  requestEnv: Record<string, string> | undefined;
  childEnv: Record<string, string>;
}): { secretInput?: { fd: 3; createData: () => Buffer }; cleanup: () => void } {
  const selected = CLAUDE_NODE_AUTH_INPUTS.find(({ requestEnv }) =>
    Object.hasOwn(params.requestEnv ?? {}, requestEnv),
  );
  if (!selected) {
    return { cleanup: () => {} };
  }
  for (const key of [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  ]) {
    delete params.childEnv[key];
  }
  const value = params.requestEnv?.[selected.requestEnv]?.trim();
  // An empty descriptor suppresses Claude's healthy native login.
  if (!value) {
    return { cleanup: () => {} };
  }
  const source = Buffer.from(value, "utf8");
  params.childEnv[selected.descriptorEnv] = "3";
  return {
    secretInput: {
      fd: 3,
      createData: () => Buffer.from(source),
    },
    cleanup: () => source.fill(0),
  };
}

export async function handleClaudeCliNodeInvoke(params: {
  frame: NodeInvokeRequestPayload;
  client: NodeHostClient;
  response: NodeInvokeResponder;
  skillBins: SkillBinsProvider;
  runtime: NodeHostInvokeRuntime;
}): Promise<void> {
  if (!params.runtime.claudePath) {
    await params.response.error("UNAVAILABLE", "Claude CLI agent runs are unavailable");
    return;
  }
  const claudePath = params.runtime.claudePath;
  let request: ClaudeCliNodeRunParams;
  try {
    request = await decodeClaudeCliNodeRunParams(params.frame.paramsJSON);
  } catch (error) {
    await params.response.invalid(error);
    return;
  }
  const approvalCommand = [claudePath, ...request.argv];
  const preparedApproval = await buildSystemRunApprovalPlan({
    command: approvalCommand,
    ...(request.cwd ? { cwd: request.cwd } : {}),
    ...(request.agentId ? { agentId: request.agentId } : {}),
    ...(request.sessionKey ? { sessionKey: request.sessionKey } : {}),
  });
  if (!preparedApproval.ok) {
    await params.response.error("INVALID_REQUEST", preparedApproval.message);
    return;
  }
  const { getRuntimeConfig: getNodeRuntimeConfig } = await import("../config/config.js");
  const execPolicy = await resolveEffectiveSystemRunExecPolicy({
    cfg: getNodeRuntimeConfig(),
    agentId: request.agentId,
    requireSocket: false,
  });
  const approvalPlan = {
    ...preparedApproval.plan,
    policySnapshot: createExecApprovalPolicySnapshot({
      file: execPolicy.approvals.file,
      agentId: request.agentId,
    }),
  };
  let runResult: RunResult | undefined;
  await handleSystemRunInvoke({
    // The command-specific validator is the execution boundary. Approval sees
    // every caller-supplied executable argument. The node adds its own prompt,
    // verified resources, and invocation-only MCP proxy after approval.
    params: {
      command: approvalCommand,
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.env ? { env: request.env } : {}),
      ...(request.agentId ? { agentId: request.agentId } : {}),
      ...(request.sessionKey ? { sessionKey: request.sessionKey } : {}),
      ...(request.systemRunPlan ? { systemRunPlan: request.systemRunPlan } : {}),
      ...(request.approvalDecision ? { approvalDecision: request.approvalDecision } : {}),
      timeoutMs: request.timeoutMs,
    },
    skillBins: params.skillBins,
    runCommand: async (approvalArgv, cwd, env, timeoutMs, _signal, assertCurrent) => {
      const childEnv = { ...env };
      for (const key of request.clearEnv ?? []) {
        if (!Object.hasOwn(request.env ?? {}, key)) {
          delete childEnv[key];
        }
      }
      if (request.nativeAuthOnly) {
        stripCliNativeAuthEnv(
          childEnv,
          { config: getNodeRuntimeConfig(), workspaceDir: cwd ?? process.cwd() },
          // The node's config directory selects its own native login.
          [...CLAUDE_NODE_CLEAR_ENV].filter((key) => key !== "CLAUDE_CONFIG_DIR"),
        );
      }
      const preparedSecret = prepareClaudeNodeSecretInput({
        requestEnv: request.nativeAuthOnly ? undefined : request.env,
        childEnv,
      });
      try {
        runResult = await runClaudeCliNodeCommand({
          client: params.client,
          frame: params.frame,
          request,
          argv: approvalArgv,
          cwd,
          env: childEnv,
          secretInput: preparedSecret.secretInput,
          timeoutMs,
          signal: params.runtime.signal,
          assertCurrent,
          skillIo: params.runtime.pluginCommandIo,
        });
      } finally {
        preparedSecret.cleanup();
      }
      return runResult;
    },
    sendInvokeResult: async (result) => {
      if (
        !result.ok &&
        !request.approvalDecision &&
        result.error?.message?.includes("approval required")
      ) {
        await params.response.json({
          approvalRequired: true,
          systemRunPlan: approvalPlan,
          security: execPolicy.security,
          ask: execPolicy.ask,
        });
        return;
      }
      if (!result.ok || !runResult) {
        await params.response.send(result);
        return;
      }
      const payload: ClaudeCliNodeRunResult = {
        exitCode: runResult.exitCode ?? 1,
        stderrTail: runResult.stderr,
        truncated: runResult.truncated,
        ...(runResult.timedOut
          ? { timeoutKind: runResult.noOutputTimedOut ? ("idle" as const) : ("hard" as const) }
          : {}),
      };
      await params.response.json(payload);
    },
    preferMacAppExecHost: false,
  });
}
