import type { AgentHarnessSessionRuntimeParamsV1 } from "openclaw/plugin-sdk/codex-mcp-projection";
import type {
  CodexAppServerLiveThreadOwnership,
  CodexEphemeralThreadPolicy,
} from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexInferenceProxy } from "./inference-proxy.js";
import type { CodexInferenceProviderRoutes } from "./inference-routing.js";
import type { CodexNativeModelInputTools } from "./native-model-input-tools.js";
import type { CodexPluginThreadConfig } from "./plugin-thread-config.js";
import type { CodexConfigReadResponse } from "./protocol-control-plane.js";
import type { CodexDynamicToolSpec, CodexServiceTier, JsonObject, JsonValue } from "./protocol.js";
import type {
  CodexBindingAuthority,
  CodexAppServerBindingStore,
  CodexAppServerThreadBinding,
} from "./session-binding.js";
import type { CodexThreadConfigurationOptions } from "./thread-configuration-options.js";
import type { CodexContextEngineThreadBootstrapProjection } from "./thread-context-engine.js";

type CodexAppServerThreadLifecycle = {
  action: "started" | "resumed" | "forked";
  /** This live thread leaves the durable binding unchanged and owns no submission store. */
  preserveExistingBinding?: true;
  rotatedContextEngineBinding?: boolean;
  activeTurnIds?: string[];
};

export type CodexAppServerThreadLifecycleBinding = CodexAppServerThreadBinding & {
  lifecycle: CodexAppServerThreadLifecycle;
  liveThreadConfigFingerprint?: string;
  /** Policy a live ephemeral thread was told; never persisted in the binding. */
  liveThreadEphemeralPolicy?: CodexEphemeralThreadPolicy;
  /** Process-local claim proof; never write this callback into durable binding state. */
  liveThreadOwnership?: CodexAppServerLiveThreadOwnership;
  clearInheritedServiceTier?: true;
  /** Tier admitted with this attempt's native compaction configuration. */
  preparedServiceTier?: CodexServiceTier | null;
  /** OpenClaw base this lifecycle rendered for the thread, for reports; never persisted. */
  preparedOpenClawBaseInstructions?: string;
  /** This attempt's preflight config/read snapshot; never persisted in the binding. */
  preparedEffectiveConfig?: CodexConfigReadResponse;
  preparedToolResultMaxBytes?: number;
};

export type CodexThreadFinalConfigPatchDecision = (
  | { action: "resume"; binding: CodexAppServerThreadBinding }
  | { action: "start" }
) & { nativeModelInputTools?: CodexNativeModelInputTools };

export type CodexThreadFinalConfigPatchResult = {
  configPatch?: JsonObject;
  nativeHookRelayGeneration?: string;
};

export type CodexPluginThreadConfigProvider = {
  enabled: boolean;
  /** Rebuild before reuse so live policy can narrow or revoke stored authority. */
  requiresCurrentPolicyCheck?: boolean;
  inputFingerprint?: string;
  enabledPluginConfigKeys?: readonly string[];
  recoverablePluginConfigKeys?: readonly string[];
  accountAppRecoveryEnabled?: boolean;
  build: (options?: { threadId?: string }) => Promise<CodexPluginThreadConfig>;
};

export type CodexStartOrResumeThreadParams = Omit<
  CodexThreadConfigurationOptions,
  "model" | "modelProvider" | "restrictedToolSurfaceInheritedMcpServerNames"
> & {
  inferenceRoute?: CodexInferenceProxy;
  inferenceProviderRoutes?: CodexInferenceProviderRoutes;
  client: CodexAppServerClient;
  abandonClient?: () => Promise<void>;
  reserveResumeThread?: (threadId: string) => { release: () => void };
  bindingStore: CodexAppServerBindingStore;
  /** Durable predecessor retained while token-pressure rotation prepares its successor. */
  replacementPredecessor?: CodexAppServerThreadBinding;
  params: AgentHarnessSessionRuntimeParamsV1;
  /**
   * This thread is not the session's thread: the lifecycle neither reads nor writes the saved
   * binding, and starts an in-memory thread (no rollout) under the caller's admitted `authority`.
   */
  ephemeral?: true;
  authority?: CodexBindingAuthority;
  /** Caller liveness; durable lineage is owned by authority. */
  assertCurrent?: () => void;
  /** Refresh requester lookups immediately before native thread writes. */
  assertCurrentAsync?: () => Promise<void>;
  /** Private execution identity resolved by this harness's catalog generation. */
  runtimeModelId?: string;
  agentId?: string;
  agentDir?: string;
  cwd: string;
  dynamicTools: CodexDynamicToolSpec[];
  persistentWebSearchAllowed?: boolean;
  agentWorkspaceDeveloperInstructions?: string;
  /** Per-turn plugin system context; thread-carried only when no relay owns the request. */
  turnRefreshableInstructions?: string;
  buildFinalConfigPatch?: (
    decision: CodexThreadFinalConfigPatchDecision,
    client: CodexAppServerClient,
  ) => CodexThreadFinalConfigPatchResult | Promise<CodexThreadFinalConfigPatchResult>;
  /** Session-layer PreToolUse hooks must survive authoritative managed hook requirements. */
  nativeHookRelayRequired?: boolean;
  /** A retained operator source can keep legacy hooks off only while its model policy is absent. */
  nativeModelAdmission?: "required" | "optional" | "disabled";
  userMcpServersEnabled?: boolean;
  mcpServersFingerprint?: string;
  mcpServersFingerprintEvaluated?: boolean;
  /** Versioned owner of configured MCP for scheduled dynamic-tool execution. */
  configuredMcpOwnershipVersion?: 1;
  appServerRuntimeFingerprint?: string;
  pluginThreadConfig?: CodexPluginThreadConfigProvider;
  contextEngineProjection?: CodexContextEngineThreadBootstrapProjection;
  /** Selected quoted history, injected before turn/start on the admitted idle thread. */
  historyBootstrapItems?: JsonValue[] | ((assertCurrent: () => void) => Promise<JsonValue[]>);
  /** Acknowledged selection suffix for reuse; fresh threads always receive the full bootstrap. */
  historyDeltaItems?: JsonValue[];
  signal?: AbortSignal;
  /**
   * Runs synchronously when `signal` ends a wait for a previous owner's exit
   * before `client` wrote thread state, so the caller may keep `client`.
   */
  onPrewriteHandoffCancelled?: () => void;
};

export type CodexThreadResumePreparation = {
  model?: string | null;
  modelProvider?: string | null;
  assertConfigured: () => void;
  assertCurrent: () => void;
  dispose: () => void;
  settledSystemError: boolean;
  releaseFailedRemoteRuntime: (releasedOnCurrentClient: boolean) => Promise<void>;
  waitForUnload: (requireClosed?: boolean) => Promise<boolean>;
};
