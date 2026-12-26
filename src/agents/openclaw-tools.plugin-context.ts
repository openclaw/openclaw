import { normalizeConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertMemoryAudienceCurrent,
  assertMemoryAudienceSession,
} from "../plugins/memory-audience.js";
import { readSessionForkSource } from "../sessions/input-provenance.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import { readWebchatMcpRequester } from "./agent-bundle-mcp-webchat-requester.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIds } from "./agent-scope.js";
import { isGatewayToolAllowedWithoutAction } from "./gateway-tool-policy.js";
import { hasLanceDbImportSource } from "./knowledge-memory-scribe.js";
import { isMemoryScribeSelection } from "./knowledge-scribe-scope.js";
import { modelKey } from "./model-ref-shared.js";
import type { OpenClawToolsOptions, OpenClawToolsWithListing } from "./openclaw-tools.types.js";
import { resolveSandboxRuntimeSettings } from "./sandbox/config.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import {
  captureUserMessageExcerptResolver,
  selectLatestAuthorMessages,
} from "./tools/user-message-excerpt.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

export type OpenClawPluginToolOptions = Pick<
  OpenClawToolsOptions,
  | "agentSessionKey"
  | "runSessionKey"
  | "runId"
  | "inputProvenance"
  | "assertInvocationCurrent"
  | "assertInputCommitAllowed"
  | "agentChannel"
  | "agentAccountId"
  | "agentTo"
  | "currentMessagingTarget"
  | "currentChannelId"
  | "agentThreadId"
  | "approvalReviewerDeviceIds"
  | "nativeChannelId"
  | "messageActionTurnCapability"
  | "agentDir"
  | "workspaceDir"
  | "config"
  | "fsPolicy"
  | "modelProvider"
  | "modelId"
  | "modelContextWindowTokens"
  | "requesterSenderId"
  | "senderIsOwner"
  | "memoryAudience"
  | "memoryFlush"
  | "getCurrentUserMessages"
  | "conversationReadOrigin"
  | "requesterAgentIdOverride"
  | "sessionId"
  | "conversationRecall"
  | "skillLibraryAuthoring"
  | "oneShotCliRun"
  | "sandboxBrowserBridgeUrl"
  | "allowHostBrowserControl"
  | "allowLocalBrowserLoopback"
  | "assertLocalBrowserLoopbackCurrent"
  | "sandboxed"
  | "sandboxWorkspace"
  | "allowGatewaySubagentBinding"
  | "toolBindings"
  | "sandbox"
  | "abortSignal"
  | "pluginExecutionSkillsSnapshot"
  | "resolveSessionExec"
  | "pluginExecutionAuthority"
> & {
  pluginToolSandbox?: {
    context: NonNullable<OpenClawToolsOptions["sandbox"]>;
    pluginId: string;
    toolName: string;
  };
  recordedInputProvenance?: OpenClawToolsOptions["inputProvenance"];
  activeProjectKeys?: readonly string[];
  approvalReviewerDeviceId?: string;
  runtimePluginToolOwnerId?: string;
};

export type ToolFactoryOptions = OpenClawToolsOptions &
  Pick<OpenClawPluginToolOptions, "recordedInputProvenance" | "pluginToolSandbox"> & {
    existingToolNames?: ReadonlySet<string>;
  };

export type ListedFactoryOptions = ToolFactoryOptions & OpenClawToolsWithListing;

export function sessionSandboxToolOptions(
  runtime: { sandboxed: boolean; sandboxRequired: boolean },
  workspace: OpenClawToolsOptions["sandboxWorkspace"],
) {
  return {
    sandboxed: runtime.sandboxed,
    sandboxWorkspace: runtime.sandboxRequired ? undefined : workspace,
  };
}

export function resolveOpenClawPluginToolInputs(params: {
  options?: OpenClawPluginToolOptions;
  resolvedConfig?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig | undefined;
}) {
  const { options, resolvedConfig, runtimeConfig, getRuntimeConfig } = params;
  const sessionKey = options?.runSessionKey ?? options?.agentSessionKey;
  if (options?.memoryAudience) {
    assertMemoryAudienceSession(options.memoryAudience, sessionKey);
  }
  const scribe = options?.toolBindings?.knowledge_scribe;
  const audience = options?.memoryAudience;
  const config = resolvedConfig ?? options?.config ?? {};
  const selected = isMemoryScribeSelection(scribe) && scribe.sources.includes("lancedb");
  const canRead =
    audience?.kind === "owner-private" &&
    !options?.sandboxed &&
    !options?.sandbox?.enabled &&
    !options?.pluginToolSandbox;
  const toolBindings = selected
    ? {
        ...options?.toolBindings,
        knowledge_memory_import_expects_lancedb: hasLanceDbImportSource(config),
        ...(canRead
          ? {
              knowledge_memory_import_lancedb: {
                read: async (cursor?: string, signal?: AbortSignal) => {
                  const { readLanceDbImportPage } = await import("./knowledge-memory-import.js");
                  return readLanceDbImportPage(config, audience.agentId, cursor, signal);
                },
              },
            }
          : {}),
      }
    : options?.toolBindings;
  const gatewayRetirementAllowed = isGatewayToolAllowedWithoutAction("knowledge_supersede", config);
  const hostToolBindings: NonNullable<OpenClawToolsOptions["toolBindings"]> = {
    ...toolBindings,
    knowledge_retirement_allowed: () => {
      const assertAllowed = getGatewayToolCallerIdentity()?.assertToolAllowed;
      if (!assertAllowed) {
        return false;
      }
      try {
        assertAllowed("knowledge_supersede");
        return gatewayRetirementAllowed;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "knowledge_supersede is not allowed by this conversation's tool policy"
        ) {
          return false;
        }
        throw error;
      }
    },
  };
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey,
    config: resolvedConfig,
    agentId: options?.requesterAgentIdOverride,
  });
  const sandbox = options?.sandbox ?? options?.sandboxWorkspace;
  const sandboxConfig = runtimeConfig ?? config;
  const sandboxWorkspaceWritable = Boolean(
    sessionKey &&
    options?.sandboxed &&
    (sandbox === "session"
      ? options.sessionId
      : sandbox?.enabled && !sandbox.required && sandbox.workspaceAccess === "rw") &&
    resolveSandboxRuntimeSettings(
      sandboxConfig.agents?.defaults?.sandbox,
      readAgentConfigEntry(sandboxConfig, sessionAgentId)?.sandbox,
    ).workspaceAccess === "rw",
  );
  const inferredWorkspaceDir =
    options?.workspaceDir || !resolvedConfig
      ? undefined
      : resolveAgentWorkspaceDir(resolvedConfig, sessionAgentId);
  const workspaceDir = resolveWorkspaceRoot(options?.workspaceDir ?? inferredWorkspaceDir);
  const modelProvider = options?.modelProvider?.trim();
  const modelId = options?.modelId?.trim();
  const activeModel =
    modelProvider || modelId
      ? {
          ...(modelProvider ? { provider: modelProvider } : {}),
          ...(modelId ? { modelId } : {}),
          ...(modelProvider && modelId ? { modelRef: modelKey(modelProvider, modelId) } : {}),
        }
      : undefined;
  const deliveryContext = normalizeDeliveryContext({
    channel: options?.agentChannel,
    to: options?.agentTo ?? options?.currentMessagingTarget ?? options?.currentChannelId,
    accountId: options?.agentAccountId,
    threadId: options?.agentThreadId,
  });

  const getCurrentUserMessages = options?.getCurrentUserMessages;
  const forkSource = readSessionForkSource(options?.inputProvenance);
  return {
    context: {
      config: options?.config,
      runtimeConfig,
      getRuntimeConfig,
      assertInputCommitAllowed: options?.assertInputCommitAllowed,
      fsPolicy: options?.fsPolicy,
      workspaceDir,
      agentDir: options?.agentDir,
      agentId: sessionAgentId,
      sessionKey,
      sessionId: options?.sessionId,
      runId: options?.runId,
      inputProvenance: options?.inputProvenance ?? options?.recordedInputProvenance,
      ...(forkSource
        ? {
            backgroundRun: {
              sourceSessionKey: forkSource,
              ...(options?.runtimePluginToolOwnerId
                ? { ownerPluginId: options.runtimePluginToolOwnerId }
                : {}),
            },
          }
        : {}),
      approvalReviewerDeviceIds: options?.approvalReviewerDeviceIds
        ? [...options.approvalReviewerDeviceIds]
        : options?.approvalReviewerDeviceId
          ? [options.approvalReviewerDeviceId]
          : undefined,
      toolBindings: hostToolBindings,
      activeProjectKeys: options?.activeProjectKeys,
      conversationRecall: options?.conversationRecall,
      activeModel,
      browser: {
        sandboxBridgeUrl: options?.sandboxBrowserBridgeUrl,
        allowHostControl: options?.allowHostBrowserControl,
        ...(options?.assertLocalBrowserLoopbackCurrent
          ? { assertLocalLoopbackCurrent: options.assertLocalBrowserLoopbackCurrent }
          : {}),
        ...(options?.allowLocalBrowserLoopback !== undefined
          ? { allowLocalLoopback: options.allowLocalBrowserLoopback }
          : {}),
      },
      messageChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      deliveryContext,
      nativeChannelId: options?.nativeChannelId,
      requesterSenderId: options?.requesterSenderId ?? undefined,
      requesterProfile: readWebchatMcpRequester({ sessionKey })?.initiatingProfile,
      senderIsOwner: options?.senderIsOwner,
      memoryAudience: options?.memoryAudience,
      memoryFlush: options?.memoryFlush && { flushId: options.memoryFlush.flushId },
      resolveUserMessageExcerpt: options?.memoryFlush
        ? options.memoryFlush.resolveUserMessageExcerpt
        : getCurrentUserMessages &&
          ((excerpt: string) =>
            captureUserMessageExcerptResolver(selectLatestAuthorMessages(getCurrentUserMessages()))(
              excerpt,
            )),
      assertMemoryAudienceCurrent: options?.memoryAudience
        ? () => assertMemoryAudienceCurrent(options.memoryAudience!)
        : undefined,
      conversationReadOrigin: normalizeConversationReadInvocationOrigin(
        options?.conversationReadOrigin,
      ),
      sandboxed: options?.sandboxed,
      sandboxWorkspaceWritable,
      oneShotCliRun: options?.oneShotCliRun,
    },
    allowGatewaySubagentBinding: options?.allowGatewaySubagentBinding,
  };
}
