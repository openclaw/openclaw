import type { ConversationRecallContext } from "../agents/conversation-recall.types.js";
import type { ToolFsPolicy } from "../agents/tool-fs-policy.types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HookEntry } from "../hooks/types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type { MemoryAudience } from "./memory-provider-types.js";
import type { PluginRequesterModels } from "./model-catalog.types.js";

export type OpenClawPluginActiveModelContext = {
  provider?: string;
  modelId?: string;
  modelRef?: string;
};

export type OpenClawPluginToolDelivery = {
  send: (params: { text?: string; mediaUrl?: string }) => Promise<void>;
};

export type OpenClawPluginToolSandbox = {
  workspaceDir: string;
  installedSkillRoots: Readonly<Record<string, string>>;
  /** Exchange bounded LF-terminated UTF-8 records with an attested native skill. */
  runInstalledSkillExchange?: <T>(
    params: {
      skillName: string;
      executable: string;
      args: readonly string[];
      /** Require exact stdout and a zero exit from the same executable before starting the exchange. */
      verify?: { args: readonly string[]; expectedStdout: string };
      signal?: AbortSignal;
      maxReadBytes: number;
      maxWriteBytes: number;
    },
    action: (exchange: {
      readonly exited: AbortSignal;
      readFrame: () => Promise<string | null>;
      writeFrame: (frame: string) => Promise<void>;
      finish: () => Promise<{ code: number; stderr: string }>;
    }) => Promise<T>,
  ) => Promise<T>;
  run: (params: {
    argv: readonly string[];
    input?: string;
    signal?: AbortSignal;
    maxOutputBytes?: number;
  }) => Promise<{ stdout: string; stderr: string; code: number }>;
};

export type OpenClawPluginToolModelExecution = {
  readonly cliEntryPath: string;
  run: <T>(
    selection: { model: string | null; explicit: boolean },
    action: (scope: {
      signal: AbortSignal;
      assertCurrent: () => void;
      model: string;
      agentId: string;
    }) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
};

export type OpenClawPluginToolAuthQuery = {
  credentialType?: "api_key" | "oauth" | "token";
};

type OpenClawPluginToolContextBase = {
  config?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig | undefined;
  fsPolicy?: ToolFsPolicy;
  workspaceDir?: string;
  agentDir?: string;
  agentId?: string;
  sessionKey?: string;
  approvalReviewerDeviceIds?: readonly string[];
  sessionId?: string;
  runId?: string;
  inputProvenance?: InputProvenance;
  backgroundRun?: { sourceSessionKey: string; ownerPluginId?: string };
  toolBindings?: Readonly<Record<string, unknown>>;
  activeProjectKeys?: readonly string[];
  conversationRecall?: ConversationRecallContext;
  activeModel?: OpenClawPluginActiveModelContext;
  browser?: {
    sandboxBridgeUrl?: string;
    allowHostControl?: boolean;
    allowLocalLoopback?: boolean;
    assertLocalLoopbackCurrent?: () => void;
  };
  messageChannel?: string;
  agentAccountId?: string;
  hasAuthForProvider?: (providerId: string, query?: OpenClawPluginToolAuthQuery) => boolean;
  resolveApiKeyForProvider?: (
    providerId: string,
    query?: OpenClawPluginToolAuthQuery,
  ) => Promise<string | undefined>;
  deliveryContext?: DeliveryContext;
  delivery?: OpenClawPluginToolDelivery;
  nativeChannelId?: string;
  requesterSenderId?: string;
  requesterProfile?: Readonly<{ id: string }>;
  senderIsOwner?: boolean;
  memoryAudience?: MemoryAudience;
  memoryFlush?: { flushId: string };
  resolveUserMessageExcerpt?: (excerpt: string) => string | undefined;
  assertMemoryAudienceCurrent?: () => void;
  assertInvocationCurrent?: () => void;
  assertInputCommitAllowed?: () => void;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  sandboxed?: boolean;
  sandboxWorkspaceWritable?: boolean;
  assertCompleteResult?: (text: string) => void;
  sandbox?: OpenClawPluginToolSandbox;
  modelExecution?: OpenClawPluginToolModelExecution;
  oneShotCliRun?: boolean;
};

export type OpenClawPluginToolContext<Version extends 1 | 2 = 1> = Version extends 2
  ? OpenClawPluginToolContextBase & {
      assertInvocationCurrent: () => void;
      sessionExec?: (input: {
        argv: readonly string[];
        timeoutSeconds?: number;
        signal?: AbortSignal;
      }) => ReturnType<AnyAgentTool["execute"]>;
      runtimeContext?: { models?: PluginRequesterModels };
    }
  : OpenClawPluginToolContextBase;

export type OpenClawPluginToolFactory<Version extends 1 | 2 = 1> = Version extends 2
  ? {
      contextVersion: 2;
      create: (ctx: OpenClawPluginToolContext<2>) => ReturnType<OpenClawPluginToolFactory>;
    }
  : (ctx: OpenClawPluginToolContext) => AnyAgentTool | AnyAgentTool[] | null | undefined;

export type OpenClawPluginToolOptions = {
  name?: string;
  names?: string[];
  optional?: boolean;
  verifyRead?: (result: object) => boolean;
  workspaceAccess?: boolean | "execute";
  promptGuidance?: string;
};

export type OpenClawPluginHookOptions = {
  entry?: HookEntry;
  name?: string;
  description?: string;
  register?: boolean;
};
