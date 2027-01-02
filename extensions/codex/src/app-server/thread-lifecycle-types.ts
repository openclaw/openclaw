import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import type {
  AgentHarnessSessionRuntimeParamsV1,
  prepareCodexMcpOAuthProjection,
} from "openclaw/plugin-sdk/codex-mcp-projection";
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
  preserveExistingBinding?: true;
  rotatedContextEngineBinding?: boolean;
  activeTurnIds?: string[];
  resumeInstructionSources?: readonly string[];
};

export type CodexAppServerThreadLifecycleBinding = CodexAppServerThreadBinding & {
  lifecycle: CodexAppServerThreadLifecycle;
  liveThreadConfigFingerprint?: string;
  liveThreadEphemeralPolicy?: CodexEphemeralThreadPolicy;
  liveThreadOwnership?: CodexAppServerLiveThreadOwnership;
  clearInheritedServiceTier?: true;
  preparedServiceTier?: CodexServiceTier | null;
  preparedOpenClawBaseInstructions?: string;
  preparedInstructionSources?: CodexEphemeralThreadPolicy["instructionSources"];
  preparedEffectiveConfig?: CodexConfigReadResponse;
  preparedToolResultMaxBytes?: number;
  // Native auth may omit the persisted provider. Keep the admitted response identity
  // transient so diagnostics neither lose it nor infer it from the requested model.
  admittedModelIdentity?: Pick<CodexAppServerThreadBinding, "model" | "modelProvider">;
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
  ephemeral?: true;
  authority?: CodexBindingAuthority;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  runtimeModelId?: string;
  agentId?: string;
  agentDir?: string;
  cwd: string;
  dynamicTools: CodexDynamicToolSpec[];
  persistentWebSearchAllowed?: boolean;
  agentWorkspaceDeveloperInstructions?: string;
  turnRefreshableInstructions?: string;
  buildFinalConfigPatch?: (
    decision: CodexThreadFinalConfigPatchDecision,
    client: CodexAppServerClient,
  ) => CodexThreadFinalConfigPatchResult | Promise<CodexThreadFinalConfigPatchResult>;
  nativeHookRelayRequired?: boolean;
  nativeModelAdmission?: "required" | "optional" | "disabled";
  userMcpServersEnabled?: boolean;
  mcpOAuthProjection?: Awaited<ReturnType<typeof prepareCodexMcpOAuthProjection>>;
  mcpServersFingerprint?: string;
  mcpServersFingerprintEvaluated?: boolean;
  configuredMcpOwnershipVersion?: 1;
  appServerRuntimeFingerprint?: string;
  pluginThreadConfig?: CodexPluginThreadConfigProvider;
  contextEngineProjection?: CodexContextEngineThreadBootstrapProjection;
  historyBootstrapItems?: JsonValue[] | ((assertCurrent: () => void) => Promise<JsonValue[]>);
  historyDeltaItems?:
    | JsonValue[]
    | ((omit: (missed: AgentMessage[]) => Promise<AgentMessage[]>) => Promise<JsonValue[]>);
  signal?: AbortSignal;
  onPrewriteHandoffWait?: (waiting: boolean) => void;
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
