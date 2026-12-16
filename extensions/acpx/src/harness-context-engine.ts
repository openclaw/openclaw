import {
  assembleHarnessContextEngine,
  bootstrapHarnessContextEngine,
  buildHarnessContextEngineRuntimeContext,
  isActiveHarnessContextEngine,
  resolveAgentDir,
  type AgentHarnessAttemptParamsV2,
  type AgentMessage,
  type ContextEngineHostCapability,
  type ContextEngineProjection,
  type HarnessContextEngine,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  OpenKeyedStoreOptions,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  ACPX_CONTEXT_ENGINE_BINDING_MAX_ENTRIES,
  ACPX_CONTEXT_ENGINE_BINDING_NAMESPACE,
  normalizeAcpContextEngineBinding,
  type AcpContextEngineBinding,
} from "./state.js";

export type { AcpContextEngineBinding };

export const ACP_CONTEXT_ENGINE_HOST_CAPABILITIES = [
  "bootstrap",
  "assemble-before-prompt",
  "after-turn",
  "maintain",
  "compact",
  "runtime-llm-complete",
  "thread-bootstrap-projection",
] as const satisfies readonly ContextEngineHostCapability[];

export type AcpContextEngineBindingStore = PluginStateKeyedStore<AcpContextEngineBinding>;

export function openAcpContextEngineBindingStore(
  openKeyedStore: <T>(options: OpenKeyedStoreOptions) => PluginStateKeyedStore<T>,
): AcpContextEngineBindingStore {
  return openKeyedStore<AcpContextEngineBinding>({
    namespace: ACPX_CONTEXT_ENGINE_BINDING_NAMESPACE,
    maxEntries: ACPX_CONTEXT_ENGINE_BINDING_MAX_ENTRIES,
    overflowPolicy: "evict-oldest",
  });
}

export type AcpProjectionDecisionReason =
  | "warm-ack-match"
  | "resumed-native-session"
  | "per-turn-mode"
  | "fresh-session"
  | "no-binding"
  | "pending-binding"
  | "unreconcilable-history"
  | "natively-compacted"
  | "engine-changed"
  | "epoch-changed"
  | "fingerprint-changed"
  | "acp-session-changed";

export type AcpProjectionDecision = {
  shouldRotateSession: boolean;
  shouldProject: boolean;
  reason: AcpProjectionDecisionReason;
};

export function decideAcpContextEngineProjection(params: {
  engineId: string;
  projection?: ContextEngineProjection;
  storedBinding?: AcpContextEngineBinding;
  hasExistingAcpHistory: boolean;
  resumedNativeSession?: boolean;
  unreconcilableHistory?: boolean;
  nativelyCompacted?: boolean;
  acpSessionId?: string;
}): AcpProjectionDecision {
  const {
    engineId,
    projection,
    storedBinding,
    hasExistingAcpHistory,
    resumedNativeSession,
    unreconcilableHistory,
    nativelyCompacted,
    acpSessionId,
  } = params;
  if (resumedNativeSession) {
    return {
      shouldRotateSession: false,
      shouldProject: false,
      reason: "resumed-native-session",
    };
  }
  const mode = projection?.mode ?? "per_turn";
  const epoch = projection?.epoch?.trim();
  const fingerprint = projection?.fingerprint?.trim() || undefined;

  if (mode !== "thread_bootstrap" || !epoch) {
    return {
      shouldRotateSession: hasExistingAcpHistory,
      shouldProject: true,
      reason: "per-turn-mode",
    };
  }
  if (!hasExistingAcpHistory) {
    return { shouldRotateSession: false, shouldProject: true, reason: "fresh-session" };
  }
  if (unreconcilableHistory) {
    return { shouldRotateSession: true, shouldProject: true, reason: "unreconcilable-history" };
  }
  if (nativelyCompacted) {
    return { shouldRotateSession: true, shouldProject: true, reason: "natively-compacted" };
  }
  if (!storedBinding) {
    return { shouldRotateSession: true, shouldProject: true, reason: "no-binding" };
  }
  if (storedBinding.state !== "acked") {
    return { shouldRotateSession: true, shouldProject: true, reason: "pending-binding" };
  }
  if (storedBinding.engineId !== engineId) {
    return { shouldRotateSession: true, shouldProject: true, reason: "engine-changed" };
  }
  if (storedBinding.epoch !== epoch) {
    return { shouldRotateSession: true, shouldProject: true, reason: "epoch-changed" };
  }
  if ((storedBinding.fingerprint ?? undefined) !== fingerprint) {
    return { shouldRotateSession: true, shouldProject: true, reason: "fingerprint-changed" };
  }
  if (acpSessionId && storedBinding.acpSessionId && storedBinding.acpSessionId !== acpSessionId) {
    return { shouldRotateSession: true, shouldProject: true, reason: "acp-session-changed" };
  }
  return { shouldRotateSession: false, shouldProject: false, reason: "warm-ack-match" };
}

export type PreparedAcpContextEngineTurn = {
  engine: HarnessContextEngine;
  decision: AcpProjectionDecision;
  projectionMessages: AgentMessage[];
  systemPromptAddition?: string;
  pendingBindingTemplate?: Omit<AcpContextEngineBinding, "acpSessionId" | "updatedAtMs">;
  ownsCompaction: boolean;
};

export async function prepareAcpContextEngineTurn(params: {
  input: AgentHarnessAttemptParamsV2;
  harnessId: string;
  label: string;
  agentId: string;
  sessionKey: string;
  sessionResourceKey: string;
  bindings?: AcpContextEngineBindingStore;
  messages: AgentMessage[];
  availableTools?: readonly string[];
  hasExistingAcpHistory: boolean;
  resumedNativeSession?: boolean;
  unreconcilableHistory: boolean;
  nativelyCompacted?: boolean;
  acpSessionId?: string;
  warn: (message: string) => void;
}): Promise<PreparedAcpContextEngineTurn | undefined> {
  const { input } = params;
  if (!isActiveHarnessContextEngine(input.contextEngine) || params.resumedNativeSession) {
    return undefined;
  }
  const engine = input.contextEngine;
  const hostSupport = {
    id: `agent-harness:${params.harnessId}`,
    label: params.label,
    capabilities: ACP_CONTEXT_ENGINE_HOST_CAPABILITIES,
  };
  const tokenBudget = input.contextTokenBudget ?? input.model.contextWindow;
  const modelContextWindow =
    input.contextWindowInfo?.source === "model" ||
    input.contextWindowInfo?.source === "modelsConfig"
      ? input.contextWindowInfo.source === "modelsConfig"
        ? (input.contextWindowInfo.referenceTokens ??
          input.contextWindowInfo.tokens ??
          input.modelContextWindow)
        : (input.modelContextWindow ??
          input.contextWindowInfo.referenceTokens ??
          input.contextWindowInfo.tokens)
      : undefined;
  const admission = input.userTurnTranscriptRecorder?.getAdmissionReceipt();
  const excludeCurrent = (message: AgentMessage) =>
    !admission?.idempotencyKey ||
    Reflect.get(message, "idempotencyKey") !== admission.idempotencyKey;
  const historyMessages = params.messages.filter(excludeCurrent);
  const runtimeContext = {
    ...buildHarnessContextEngineRuntimeContext({
      attempt: input,
      workspaceDir: input.workspaceDir,
      cwd: input.cwd,
      agentDir: input.agentDir ?? resolveAgentDir(input.config ?? {}, params.agentId),
      activeAgentId: params.agentId,
      tokenBudget,
    }),
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
  };

  await bootstrapHarnessContextEngine({
    contextEngine: engine,
    contextEngineHostSupport: hostSupport,
    harnessId: params.harnessId,
    runtimeId: params.harnessId,
    hadSessionFile: Boolean(input.sessionFile),
    sessionId: input.sessionId,
    sessionKey: params.sessionKey,
    sessionTarget: input.sessionTarget,
    sessionFile: input.sessionFile,
    providerId: input.provider,
    modelId: input.modelId,
    requestedModelId: input.requestedModelId,
    fallbackReason: input.fallbackReason,
    degradedReason: input.degradedReason,
    tokenBudget,
    runtimeContext,
    transcriptReadFence: admission,
    config: input.config,
    warn: params.warn,
  });

  const assembled = await assembleHarnessContextEngine({
    contextEngine: engine,
    contextEngineHostSupport: hostSupport,
    harnessId: params.harnessId,
    runtimeId: params.harnessId,
    sessionId: input.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    messages: historyMessages,
    tokenBudget,
    ...(params.availableTools?.length ? { availableTools: new Set(params.availableTools) } : {}),
    citationsMode: input.config?.memory?.citations,
    modelId: input.modelId,
    providerId: input.provider,
    requestedModelId: input.requestedModelId,
    fallbackReason: input.fallbackReason,
    degradedReason: input.degradedReason,
    runtimeContext,
    transcriptReadFence: admission,
    prompt: input.prompt,
  });

  const rawStored = params.bindings
    ? await params.bindings.lookup(params.sessionResourceKey)
    : undefined;
  const storedBinding = normalizeAcpContextEngineBinding(rawStored);
  const decision = decideAcpContextEngineProjection({
    engineId: engine.info.id,
    projection: assembled?.contextProjection,
    storedBinding,
    hasExistingAcpHistory: params.hasExistingAcpHistory,
    unreconcilableHistory: params.unreconcilableHistory,
    nativelyCompacted: params.nativelyCompacted,
    acpSessionId: params.acpSessionId,
  });

  const projectionMessages = (assembled?.messages ?? historyMessages).filter(excludeCurrent);
  const epoch = assembled?.contextProjection?.epoch?.trim();
  const fingerprint = assembled?.contextProjection?.fingerprint?.trim() || undefined;
  const pendingBindingTemplate =
    assembled?.contextProjection?.mode === "thread_bootstrap" && epoch
      ? {
          schemaVersion: 1 as const,
          engineId: engine.info.id,
          mode: "thread_bootstrap" as const,
          epoch,
          ...(fingerprint ? { fingerprint } : {}),
          state: "pending" as const,
        }
      : undefined;

  return {
    engine,
    decision,
    projectionMessages,
    systemPromptAddition: assembled?.systemPromptAddition,
    pendingBindingTemplate,
    ownsCompaction: engine.info.ownsCompaction === true,
  };
}

export async function ackAcpContextEngineBinding(params: {
  bindings: AcpContextEngineBindingStore | undefined;
  sessionResourceKey: string;
  pendingBinding: AcpContextEngineBinding;
  acpSessionId?: string;
}): Promise<void> {
  await params.bindings?.register(params.sessionResourceKey, {
    ...params.pendingBinding,
    state: "acked",
    ...(params.acpSessionId ? { acpSessionId: params.acpSessionId } : {}),
    updatedAtMs: Date.now(),
  });
}
