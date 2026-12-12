import { normalizeConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertMemoryAudienceCurrent,
  assertMemoryAudienceSession,
} from "../plugins/memory-audience.js";
import { readSessionForkSource } from "../sessions/input-provenance.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import { readWebchatMcpRequester } from "./agent-bundle-mcp-webchat-requester.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIds } from "./agent-scope.js";
import { hasLanceDbImportSource } from "./knowledge-memory-scribe.js";
import { isMemoryScribeSelection } from "./knowledge-scribe-scope.js";
import { modelKey } from "./model-ref-shared.js";
import type { OpenClawToolsOptions, OpenClawToolsWithListing } from "./openclaw-tools.types.js";
import { captureUserMessageExcerptResolver } from "./tools/user-message-excerpt.js";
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
  | "allowGatewaySubagentBinding"
  | "toolBindings"
  | "sandbox"
  | "abortSignal"
  | "pluginExecutionSkillsSnapshot"
  | "pluginExecutionAuthority"
> & {
  pluginToolSandbox?: {
    context: NonNullable<OpenClawToolsOptions["sandbox"]>;
    pluginId: string;
    toolName: string;
  };
  /** Factory metadata only: do not change tool policy for a directly admitted turn. */
  recordedInputProvenance?: OpenClawToolsOptions["inputProvenance"];
  activeProjectKeys?: readonly string[];
  approvalReviewerDeviceId?: string;
  /** Plugin whose runtime tool grant this run carries (a plugin-started fork). */
  runtimePluginToolOwnerId?: string;
};

/** Construction can carry plugin-only facts without lending them to core tool policy. */
export type ToolFactoryOptions = OpenClawToolsOptions &
  Pick<OpenClawPluginToolOptions, "recordedInputProvenance" | "pluginToolSandbox"> & {
    /** Names owned by tools assembled before this factory. */
    existingToolNames?: ReadonlySet<string>;
  };

export type ListedFactoryOptions = ToolFactoryOptions & OpenClawToolsWithListing;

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
  const toolBindings = isMemoryScribeSelection(scribe)
    ? {
        ...options?.toolBindings,
        knowledge_memory_import_expects_lancedb:
          scribe.sources.includes("memory-md") &&
          hasLanceDbImportSource(resolvedConfig ?? options?.config ?? {}),
        knowledge_memory_import_context_window: options?.modelContextWindowTokens,
        ...(scribe.sources.includes("memory-md") &&
        audience?.kind === "owner-private" &&
        !options?.sandboxed &&
        !options?.sandbox?.enabled
          ? {
              knowledge_memory_import_lancedb: {
                read: async (cursor?: string, signal?: AbortSignal) => {
                  const { readLanceDbImportPage } = await import("./knowledge-memory-import.js");
                  return readLanceDbImportPage(
                    resolvedConfig ?? options?.config ?? {},
                    audience.agentId,
                    cursor,
                    signal,
                  );
                },
              },
            }
          : {}),
      }
    : options?.toolBindings;
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey,
    config: resolvedConfig,
    agentId: options?.requesterAgentIdOverride,
  });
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
  // Delivery context is normalized once here so plugin tools receive the same
  // channel/account/thread shape as gateway-delivered agent tools.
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
              // Only a plugin's own fork carries its tool grant; core forks have no plugin owner.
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
      toolBindings,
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
            captureUserMessageExcerptResolver(getCurrentUserMessages())(excerpt)),
      assertMemoryAudienceCurrent: options?.memoryAudience
        ? () => assertMemoryAudienceCurrent(options.memoryAudience!)
        : undefined,
      conversationReadOrigin: normalizeConversationReadInvocationOrigin(
        options?.conversationReadOrigin,
      ),
      sandboxed: options?.sandboxed,
      oneShotCliRun: options?.oneShotCliRun,
    },
    allowGatewaySubagentBinding: options?.allowGatewaySubagentBinding,
  };
}
