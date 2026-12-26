import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { PluginHookChannelContext } from "./hook-channel-context.types.js";
import type { MemoryAudience } from "./memory-provider-types.js";

export type PluginHookContextWindow = {
  contextTokenBudget?: number;
  contextWindowSource?: "model" | "modelsConfig" | "agentContextTokens" | "default";
  contextWindowReferenceTokens?: number;
};

export type PluginHookToolRoute = "direct" | "dispatch" | { readonly callableName: string };

export type PluginHookToolAuthority = {
  readonly fingerprint: string;
  allows(toolName: string): boolean;
  routeForPluginTool?(pluginId: string, toolName: string): PluginHookToolRoute | undefined;
  list?(): readonly string[];
  assertActive(): void;
};

export type PluginHookExecRequestOwner = Readonly<{
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  ownerDeviceId?: string;
}>;

export type PluginHookAgentContext = PluginHookContextWindow & {
  runId?: string;
  jobId?: string;
  /** Opaque definition revision captured by the cron executor, never a current-job lookup. */
  jobConfigRevision?: string;
  trace?: DiagnosticTraceContext;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  memoryAudience?: MemoryAudience;
  assertMemoryAudienceCurrent?: () => void;
  sandboxed?: boolean;
  readOnly?: boolean;
  workspaceDir?: string;
  workspaceMemoryPath?: string;
  activeProjectKeys?: string[];
  modelProviderId?: string;
  modelId?: string;
  agentHarnessId?: string;
  messageProvider?: string;
  channel?: string;
  accountId?: string;
  chatId?: string;
  senderId?: string;
  trigger?: string;
  toolNames?: readonly string[];
  completedTurn?: { sessionId: string; entryId: string };
  channelId?: string;
  inputProvenance?: InputProvenance;
  readonly turnTainted?: boolean | "unknown";
  /** @deprecated Use `channelContext.sender` for channel-specific identities. */
  senderExternalId?: string;
  channelContext?: PluginHookChannelContext;
  requesterDeviceId?: string;
  execRequestOwners?: readonly PluginHookExecRequestOwner[];
  toolAuthority?: PluginHookToolAuthority;
  readonly hookInvocation?: Readonly<{
    assertActive(): void;
    cacheOnly?: boolean;
    signal?: AbortSignal;
  }>;
  reportProgress?: (detail?: string) => void;
};
