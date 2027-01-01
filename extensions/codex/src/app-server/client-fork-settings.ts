import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { resolveCodexToolResultMaxBytes } from "./config-layer-policy.js";
import type { CodexConfigReadResponse } from "./protocol-control-plane.js";
import type {
  CodexThreadForkParams,
  CodexThreadResumeParams,
  CodexThreadStartParams,
  CodexTurnStartParams,
} from "./protocol.js";

export const CODEX_SIDE_QUESTION_NEEDS_TURN =
  "Codex hasn't loaded this chat yet. Send a normal message first, then ask again.";

type TurnSettings = Pick<
  CodexTurnStartParams,
  | "additionalContext"
  | "cwd"
  | "runtimeWorkspaceRoots"
  | "model"
  | "approvalPolicy"
  | "approvalsReviewer"
  | "sandboxPolicy"
  | "serviceTier"
  | "effort"
  | "personality"
  | "environments"
  | "collaborationMode"
>;

type CodexThreadForkSettings = {
  thread: CodexThreadForkParams;
  toolResultMaxBytes?: number;
  turn?: TurnSettings;
};

const clients = defineCodexBuildState(
  "openclaw.codexClientForkSettings",
  () => new WeakMap<CodexAppServerClient, Map<string, CodexThreadForkSettings>>(),
)();

export function initializeCodexClientForkSettings(client: CodexAppServerClient): void {
  clients.set(client, new Map());
}

export function forgetCodexClientForkSettings(
  client: CodexAppServerClient,
  threadId?: string,
): void {
  if (threadId === undefined) {
    clients.delete(client);
  } else {
    clients.get(client)?.delete(threadId);
  }
}

export function recordThreadSettings(
  client: CodexAppServerClient,
  threadId: string,
  params: CodexThreadStartParams | CodexThreadResumeParams,
  nativeConfig?: CodexConfigReadResponse,
): void {
  const settings = clients.get(client);
  if (!settings || settings.has(threadId)) {
    return;
  }
  const permissions = typeof params.permissions === "string" ? params.permissions : undefined;
  const thread: CodexThreadForkParams = {
    threadId,
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.modelProvider !== undefined ? { modelProvider: params.modelProvider } : {}),
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    ...(params.runtimeWorkspaceRoots !== undefined
      ? { runtimeWorkspaceRoots: params.runtimeWorkspaceRoots }
      : {}),
    ...(params.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
    ...(params.approvalsReviewer !== undefined
      ? { approvalsReviewer: params.approvalsReviewer }
      : {}),
    ...(params.sandbox !== undefined ? { sandbox: params.sandbox } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(params.serviceTier !== undefined ? { serviceTier: params.serviceTier } : {}),
    ...(params.config !== undefined ? { config: params.config } : {}),
    ...(params.baseInstructions !== undefined ? { baseInstructions: params.baseInstructions } : {}),
    ...(params.developerInstructions !== undefined
      ? { developerInstructions: params.developerInstructions }
      : {}),
  };
  settings.set(threadId, {
    thread,
    toolResultMaxBytes: resolveCodexToolResultMaxBytes(nativeConfig, params.config),
  });
}

export function readCodexThreadToolResultMaxBytes(client: CodexAppServerClient, threadId: string) {
  return clients.get(client)?.get(threadId)?.toolResultMaxBytes;
}

export function recordCodexTurnForkSettings(
  client: CodexAppServerClient,
  params: CodexTurnStartParams,
): void {
  const settings = clients.get(client)?.get(params.threadId);
  if (settings) {
    settings.turn = {
      additionalContext: params.additionalContext,
      cwd: params.cwd,
      runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
      model: params.model,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
      sandboxPolicy: params.sandboxPolicy,
      serviceTier: params.serviceTier,
      effort: params.effort,
      personality: params.personality,
      environments: params.environments,
      collaborationMode: params.collaborationMode,
    };
  }
}

export function requireCodexThreadForkSettings(
  client: CodexAppServerClient,
  threadId: string,
): CodexThreadForkSettings & { turn: TurnSettings } {
  const settings = clients.get(client)?.get(threadId);
  if (!settings?.turn) {
    throw new AgentHarnessPreflightError(
      "Cache-parity session fork requires a parent turn prepared by this OpenClaw runtime. Send a normal message first.",
      { userMessage: CODEX_SIDE_QUESTION_NEEDS_TURN },
    );
  }
  return { ...settings, turn: settings.turn };
}
