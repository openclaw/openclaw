import path from "node:path";
import { expectDefined, toStringifiedError } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { sendDurableMessageBatchCore } from "../channels/message/runtime.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveInternalSessionEffectsIdentity } from "../config/sessions/internal-session-key.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import * as sessionEntryRuntime from "../config/sessions/session-accessor.sqlite-entry.js";
import { reduceSessionEntryPatch } from "../config/sessions/session-entry-patch-operation.js";
import { createAgentRunModelSelectionHandler } from "../gateway/server-methods/agent-run-model-selection.js";
import { withInstallationTarget } from "../infra/installation-target-context.js";
import { listSessionBindingsBySessionAsync } from "../infra/outbound/session-binding-service.js";
import { useBundledProviderPolicyArtifactsForTest } from "../plugin-sdk/test-helpers/provider-policy-artifacts.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { defaultRuntime } from "../runtime.js";
import { startSessionControllerInterruption } from "../sessions/session-controller.lifecycle.js";
import { describeWatchdogStop } from "../sessions/session-controller.watchdog-error.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createSqliteTranscriptTarget } from "../sessions/user-turn-transcript.test-support.js";
import type { SkillSnapshot } from "../skills/types.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import {
  type CommandSessionEntryFixture,
  createChannelModelRuntimeConfig,
  createCommandSessionEntry,
  createCommandSessionFixture,
  createConfiguredModelCompatRuntimeConfig,
  createLegacyAutoFallbackAliasCollisionConfig,
  createTestModelSelection,
  createTestModelVisibilityPolicy,
  makeSuccessResult,
  requireArray,
  resetTestSessionReaders,
} from "./agent-command.live-model-switch.test-helpers.js";
import { registerAgentCommandPreparedConfigCases } from "./agent-command.prepared-config.test-support.js";
import {
  registerAgentCommandRecoveryCases,
  withStoredAgentCommandRecoverySession,
} from "./agent-command.restart-recovery.test-harness.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import { createClaudeCliBackends } from "./cli-backends.test-support.js";
import { createCompletionHandoff } from "./command/attempt-execution.announce.test-support.js";
import { createAcpVisibleTextAccumulator } from "./command/attempt-execution.helpers.js";
import type { AgentAttemptParams } from "./command/attempt-execution.types.js";
import { FailoverError } from "./failover/error.js";
import type { FailoverReason } from "./failover/signal.js";
import {
  authorizePendingAgentQuestionChannelAnswer,
  capturePendingChannelQuestion,
  claimPendingAgentQuestionAnswer,
} from "./harness/gateway-question.js";
import { withAgentQuestionAnswerAuthority } from "./harness/host-private-capabilities.js";
import { formatAgentInternalEventsForPrompt, type AgentInternalEvent } from "./internal-events.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "./internal-runtime-context.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { ModelFallbackRunOptions } from "./model-fallback-attempt.js";
import type { ModelFallbackStepFields } from "./model-fallback-observation.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { hasVerifiedRequesterCompletionHandoff } from "./requester-tool-policy.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "./run-termination.js";
import { sessionManagerReleaseTranscript } from "./sessions/session-manager-core.js";
import { rejectOnNextAbort } from "./test-helpers/abort-signal.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";

const state = vi.hoisted(() => ({
  defaultRuntimeConfig: {
    agents: {
      defaults: {
        models: {
          "anthropic/claude": {},
          "openai/claude": {},
          "openai/gpt-5.4": {},
        },
      },
    },
  },
  runtimeConfigMock: undefined as unknown,
  acpResolveSessionMock: vi.fn((..._args: unknown[]): unknown => null),
  acpRunTurnMock: vi.fn((..._args: unknown[]): unknown => undefined),
  buildAcpResultMock: vi.fn(),
  emitAcpLifecycleStartMock: vi.fn(),
  emitAcpLifecycleEndMock: vi.fn(),
  emitAcpLifecycleErrorMock: vi.fn(),
  emitAcpRuntimeEventMock: vi.fn(),
  gatewayCallMock: vi.fn(),
  persistCliTurnTranscriptMock: vi.fn(),
  persistAcpTurnTranscriptMock: vi.fn(),
  resolveAcpLifecycleEndFieldsMock: vi.fn(),
  appendExactAssistantMessageMock: vi.fn(),
  runCliTurnCompactionLifecycleMock: vi.fn(),
  runMemoryFlushIfNeededMock: vi.fn(
    async ({
      sessionEntry,
    }: {
      sessionEntry?: SessionEntry;
    }): Promise<{ sessionEntry?: SessionEntry; outcome: "skipped" | "failed" }> => ({
      sessionEntry,
      outcome: "skipped",
    }),
  ),
  resolveAcpDispatchPolicyErrorMock: vi.fn(),
  resolveAcpExplicitTurnPolicyErrorMock: vi.fn(),
  runWithModelFallbackMock: vi.fn(),
  runAgentAttemptMock: vi.fn(),
  resolveAgentSkillsFilterMock: vi.fn(
    (_cfg?: unknown, _agentId?: string): string[] | undefined => undefined,
  ),
  hasLegacyAutoFallbackWithoutOriginMock: vi.fn((_entry: unknown) => false),
  isModelSelectionLockedMock: vi.fn(
    (entry: unknown) =>
      (entry as { modelSelectionLocked?: boolean } | undefined)?.modelSelectionLocked === true,
  ),
  applyModelOverrideToSessionEntryMock: vi.fn((_params: unknown) => ({ updated: false })),
  repairProviderWrappedModelOverrideMock: vi.fn((_params: unknown) => ({ updated: false })),
  resolveAutoFallbackPrimaryProbeMock: vi.fn((_params: unknown) => undefined as unknown),
  assertLifecycleCurrentMock: vi.fn(),
  emitAgentEventMock: vi.fn(),
  registerAgentRunContextMock: vi.fn(),
  clearAgentRunContextMock: vi.fn(),
  commandWarnMock: vi.fn(),
  loadSessionEntryMock: vi.fn(),
  updateSessionStoreAfterAgentRunMock: vi.fn(),
  deliverAgentCommandResultMock: vi.fn(),
  resolveAgentDeliveryPlanMock: vi.fn(),
  resolveAgentDeliveryPlanWithSessionRouteMock: vi.fn(),
  resolveAgentOutboundTargetMock: vi.fn(),
  resolveMessageChannelSelectionMock: vi.fn(),
  createTrajectoryRuntimeRecorderMock: vi.fn(),
  trajectoryRecordEventMock: vi.fn(),
  trajectoryFlushMock: vi.fn(async () => undefined),
  persistSessionEntryMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  clearSessionAuthProfileOverrideMock: vi.fn(),
  isThinkingLevelSupportedMock: vi.fn((_args: unknown) => true),
  resolveSupportedThinkingLevelMock: vi.fn(({ level }: { level?: string }) => level),
  resolveThinkingDefaultMock: vi.fn((_args: unknown) => "low"),
  loadManifestModelCatalogMock: vi.fn((): ModelCatalogSnapshot["entries"] => []),
  resolvePluginMetadataSnapshotMock: vi.fn(),
  listSkillCommandsForWorkspaceMock: vi.fn((_params: unknown) => []),
  loadProviderScopedThinkingCatalogMock: vi.fn(
    async (_params: unknown): Promise<ModelCatalogSnapshot["entries"] | undefined> => undefined,
  ),
  loadFullModelCatalogMock: vi.fn(async () => {
    throw new Error("full model catalog should not materialize");
  }),
  loadPreparedModelCatalogSnapshotMock: vi.fn(async (): Promise<ModelCatalogSnapshot> => ({
    entries: [],
    routeVariants: [],
  })),
  buildWorkspaceSkillSnapshotMock: vi.fn((..._args: unknown[]): SkillSnapshot => ({
    prompt: "",
    skills: [],
    resolvedSkills: [],
    version: 0,
  })),
  prepareInternalSessionEffectsSessionMock: vi.fn(),
  applySessionEntryLifecycleMutationMock: vi.fn(),
  authProfileStoreMock: { profiles: {} } as { profiles: Record<string, unknown> },
  sessionEntryMock: undefined as SessionEntry | undefined,
  sessionStoreMock: undefined as Record<string, SessionEntry> | undefined,
  storePathMock: undefined as string | undefined,
  resolvedSessionKeyMock: undefined as string | undefined,
  enqueueExecutionIdentityContextAtAdmissionMock: vi.fn(),
}));

let manifestMetadataSnapshot: ReturnType<typeof createPluginMetadataSnapshotFixture>;

vi.mock("../sessions/session-diff-baseline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-diff-baseline.js")>();
  return {
    ...actual,
    ensureSessionDiffBaseline: vi.fn(
      async (params: Parameters<typeof actual.ensureSessionDiffBaseline>[0]) => params.entry,
    ),
  };
});

vi.mock("./model-fallback-runner.js", () => ({
  runWithModelFallback: (params: unknown) => state.runWithModelFallbackMock(params),
}));

vi.mock("../audit/execution-identity-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../audit/execution-identity-admission.js")>();
  return {
    ...actual,
    enqueueExecutionIdentityContextAtAdmission: (...args: unknown[]) =>
      state.enqueueExecutionIdentityContextAtAdmissionMock(...args),
  };
});

// mock-isolation: Keep provider execution and transcript writes under fixture control.
vi.mock("./command/attempt-execution.runtime.js", () => ({
  buildAcpResult: (...args: unknown[]) => state.buildAcpResultMock(...args),
  createAcpToolLifecycleTracker: () => ({
    active: new Map(),
    terminalToolCallIds: new Set(),
    saturated: false,
  }),
  createAcpVisibleTextAccumulator,
  emitAcpAssistantDelta: vi.fn(),
  emitAcpLifecycleEnd: (...args: unknown[]) => state.emitAcpLifecycleEndMock(...args),
  emitAcpLifecycleError: (...args: unknown[]) => state.emitAcpLifecycleErrorMock(...args),
  emitAcpLifecycleStart: (...args: unknown[]) => state.emitAcpLifecycleStartMock(...args),
  emitAcpPromptSubmitted: vi.fn(),
  emitAcpRuntimeEvent: (...args: unknown[]) => state.emitAcpRuntimeEventMock(...args),
  persistCliTurnTranscript: (...args: unknown[]) => state.persistCliTurnTranscriptMock(...args),
  persistAcpTurnTranscript: (...args: unknown[]) => state.persistAcpTurnTranscriptMock(...args),
  resolveAcpLifecycleEndFields: (...args: unknown[]) =>
    state.resolveAcpLifecycleEndFieldsMock(...args),
  persistSessionEntry: vi.fn(),
  resolveCliTranscriptReplyText: (result: { payloads?: Array<{ text?: string }> }) =>
    result.payloads
      ?.map((payload) => payload.text?.trim())
      .filter(Boolean)
      .join("\n\n") ?? "",
  runAgentAttempt: (...args: unknown[]) => state.runAgentAttemptMock(...args),
  sessionTranscriptHasContent: vi.fn(async () => false),
}));

vi.mock("./command/attempt-execution.shared.js", async () => {
  const actual = await vi.importActual<typeof import("./command/attempt-execution.shared.js")>(
    "./command/attempt-execution.shared.js",
  );
  return {
    ...actual,
    persistAgentSession: (...args: unknown[]) => state.persistSessionEntryMock(...args),
  };
});

vi.mock("../config/sessions/transcript.runtime.js", () => ({
  appendExactAssistantMessageToSessionTranscript: (...args: unknown[]) =>
    state.appendExactAssistantMessageMock(...args),
}));

vi.mock("./command/delivery.runtime.js", () => ({
  deliverAgentCommandResult: (...args: unknown[]) => state.deliverAgentCommandResultMock(...args),
}));

vi.mock("./command/cli-compaction.js", () => ({
  runCliTurnCompactionLifecycle: (...args: unknown[]) =>
    state.runCliTurnCompactionLifecycleMock(...args),
}));

vi.mock("../auto-reply/reply/agent-runner-memory.js", () => ({
  runSessionCompactionIfNeeded: async (params: { sessionEntry?: SessionEntry }) =>
    params.sessionEntry,
  runMemoryFlushIfNeeded: (params: { sessionEntry?: SessionEntry }) =>
    state.runMemoryFlushIfNeededMock(params),
}));

// mock-isolation: Model-switch fixtures own session reads and run-end writes without opening storage.
vi.mock("./command/session-store.runtime.js", () => ({
  readSessionEntryInWorker: async (...args: unknown[]) => state.loadSessionEntryMock(...args),
  updateSessionStoreAfterAgentRun: (...args: unknown[]) =>
    state.updateSessionStoreAfterAgentRunMock(...args),
}));

vi.mock("./command/session.js", async () => {
  const { createTestSessionResolver } =
    await import("./agent-command.live-model-switch.test-mocks.js");
  return { resolveSession: createTestSessionResolver(state) };
});

vi.mock("./command/types.js", () => ({}));

vi.mock("./harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: vi.fn(async () => undefined),
}));

vi.mock("./runtime-plugins.js", async () => {
  const { createEmptyPluginRegistry } = await import("../plugins/registry-empty.js");
  const { createTestRuntimePlugins } =
    await import("./agent-command.live-model-switch.test-mocks.js");
  return createTestRuntimePlugins(createEmptyPluginRegistry);
});

vi.mock("./harness/support.js", () => ({
  resolveAutoAgentHarnessId: () => undefined,
}));

// mock-isolation: Exercise dispatch decisions independently of the installed ACP policy.
vi.mock("../acp/policy.js", () => ({
  isAcpEnabledByPolicy: () => true,
  resolveAcpAgentPolicyError: () => null,
  resolveAcpDispatchPolicyError: (...args: unknown[]) =>
    state.resolveAcpDispatchPolicyErrorMock(...args),
  resolveAcpExplicitTurnPolicyError: (...args: unknown[]) =>
    state.resolveAcpExplicitTurnPolicyErrorMock(...args),
}));

vi.mock("../acp/runtime/errors.js", () => ({
  toAcpRuntimeError: ({ error }: { error: unknown }) => toStringifiedError(error),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: (...args: unknown[]) => state.gatewayCallMock(...args),
}));

vi.mock("@openclaw/acp-core/runtime/session-identifiers", () => ({
  resolveAcpSessionCwd: () => "/tmp",
}));

vi.mock("../auto-reply/thinking.js", async () => {
  const { createTestThinkingPolicy } =
    await import("./agent-command.live-model-switch.test-mocks.js");
  return createTestThinkingPolicy(state);
});

vi.mock("../cli/command-format.js", () => ({
  formatCliCommand: (cmd: string) => cmd,
}));

vi.mock("../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async (params: { config: unknown }) => ({
    resolvedConfig: params.config,
    diagnostics: [],
  }),
}));

vi.mock("../cli/command-secret-targets.js", () => ({
  getAgentRuntimeCommandSecretTargetIds: () => [],
}));

vi.mock("../cli/deps.js", () => ({
  createDefaultDeps: () => ({}),
}));

vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => state.runtimeConfigMock ?? state.defaultRuntimeConfig,
  readConfigFileSnapshotForWrite: async () => ({
    snapshot: { valid: false },
  }),
}));

vi.mock("./agent-runtime-config.js", () => ({
  resolveAgentRuntimeConfig: vi.fn(
    async () => state.runtimeConfigMock ?? state.defaultRuntimeConfig,
  ),
}));

vi.mock("../plugins/plugin-metadata-snapshot.js", async (importOriginal) => {
  const { rebasePluginMetadataSnapshotManifestRegistry } =
    await importOriginal<typeof import("../plugins/plugin-metadata-snapshot.js")>();
  return {
    isPluginMetadataSnapshotCompatible: () => false,
    rebasePluginMetadataSnapshotManifestRegistry,
    resolvePluginMetadataSnapshot: (...args: unknown[]) =>
      state.resolvePluginMetadataSnapshotMock(...args),
    resolvePluginMetadataSnapshotAsync: async (...args: unknown[]) =>
      state.resolvePluginMetadataSnapshotMock(...args),
  };
});

vi.mock("../skills/discovery/chat-commands.runtime.js", () => ({
  expandExplicitSkillReferences: ({ text }: { text: string }) => ({ body: text, skills: [] }),
  hasSkillReferenceCandidate: () => true,
  prepareSkillCommandsForWorkspace: async (params: unknown) =>
    state.listSkillCommandsForWorkspaceMock(params),
  resolveEffectiveAgentSkillFilter: () => undefined,
}));

// mock-isolation: mutable fixtures must stay independent of the process config publication owner.
vi.mock("../config/runtime-snapshot.js", async () => {
  const actual = await vi.importActual<typeof import("../config/runtime-snapshot.js")>(
    "../config/runtime-snapshot.js",
  );
  const { createMutableRuntimeSnapshotMock } =
    await import("./agent-command.runtime-snapshot.test-support.js");
  return {
    ...actual,
    ...createMutableRuntimeSnapshotMock({
      hashRuntimeConfigValue: actual.hashRuntimeConfigValue,
      getRuntimeConfigSnapshot: () => state.runtimeConfigMock ?? state.defaultRuntimeConfig,
    }),
  };
});

vi.mock("../config/sessions.js", () => ({
  resolveAgentIdFromSessionKey: () => "default",
  mergeSessionEntry: (a: unknown, b: unknown) => ({ ...(a as object), ...(b as object) }),
  updateSessionStore: vi.fn(
    async (_path: string, fn: (store: Record<string, unknown>) => unknown) => {
      const store: Record<string, unknown> = {};
      return fn(store);
    },
  ),
}));

vi.mock("./internal-session-effects.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./internal-session-effects.js")>()),
  prepareInternalSessionEffectsSession: (...args: unknown[]) =>
    state.prepareInternalSessionEffectsSessionMock(...args),
}));

vi.mock("../infra/agent-events.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/agent-events.js")>()),
  assertAgentRunLifecycleGenerationCurrent: (...args: unknown[]) =>
    state.assertLifecycleCurrentMock(...args),
  captureAgentRunLifecycleGeneration: () => "test-generation",
  emitAgentEvent: (...args: unknown[]) => state.emitAgentEventMock(...args),
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  registerAgentEventLifecycleRotationHandler: vi.fn(),
  withAgentRunLifecycleGeneration: (_generation: string, run: () => unknown) => run(),
}));
vi.mock("../infra/agent-run-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/agent-run-registry.js")>();
  return {
    ...actual,
    clearAgentRunContext: (...args: unknown[]) => state.clearAgentRunContextMock(...args),
    registerAgentRunContext: (...args: unknown[]) => state.registerAgentRunContextMock(...args),
  };
});

vi.mock("../infra/outbound/session-context.js", () => ({
  buildOutboundSessionContext: () => ({}),
}));

vi.mock("../infra/outbound/agent-delivery.js", () => ({
  resolveAgentDeliveryPlan: (...args: unknown[]) => state.resolveAgentDeliveryPlanMock(...args),
  resolveAgentDeliveryPlanWithSessionRoute: (...args: unknown[]) =>
    state.resolveAgentDeliveryPlanWithSessionRouteMock(...args),
  resolveAgentOutboundTarget: (...args: unknown[]) => state.resolveAgentOutboundTargetMock(...args),
}));

vi.mock("../infra/outbound/channel-selection.js", () => ({
  resolveMessageChannelSelection: (...args: unknown[]) =>
    state.resolveMessageChannelSelectionMock(...args),
}));

vi.mock("../infra/skills-remote.js", () => ({
  getRemoteSkillEligibility: () => ({ eligible: false }),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  const { createMockSubsystemLogger } = await import("../../test/helpers/mock-subsystem-logger.js");
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) =>
      createMockSubsystemLogger(subsystem, {
        warn: subsystem === "agents/agent-command" ? state.commandWarnMock : vi.fn(),
      }),
  };
});

afterAll(() => {
  vi.doUnmock("../logging/subsystem.js");
});

vi.mock("../channels/model-overrides.js", { spy: true });
vi.mock("../channels/message/runtime.js", { spy: true });
vi.mock("../infra/outbound/session-binding-service.js", { spy: true });

vi.mock("../routing/session-key.js", async () => {
  const actual = await vi.importActual<typeof import("../routing/session-key.js")>(
    "../routing/session-key.js",
  );
  return {
    ...actual,
    normalizeAgentId: vi.fn((id: string) => id),
    normalizeMainKey: (key?: string | null) => key?.trim() || "main",
  };
});

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: {
    error: vi.fn(),
    log: vi.fn(),
  },
}));

vi.mock("../sessions/model-overrides.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/model-overrides.js")>()),
  applyModelOverrideToSessionEntry: (params: unknown) =>
    state.applyModelOverrideToSessionEntryMock(params),
  isModelSelectionLocked: (entry: unknown) => state.isModelSelectionLockedMock(entry),
  repairProviderWrappedModelOverride: (params: unknown) =>
    state.repairProviderWrappedModelOverrideMock(params),
}));

vi.mock("../sessions/send-policy.js", () => ({
  resolveSendPolicy: () => "allow",
}));

vi.mock("../terminal/ansi.js", () => ({
  sanitizeForLog: (s: string) => s,
}));

// mock-isolation: Record only attempt metadata without opening a trajectory database.
vi.mock("../trajectory/runtime.js", () => ({
  createTrajectoryRuntimeRecorder: async (params: unknown) => {
    state.createTrajectoryRuntimeRecorderMock(params);
    return {
      enabled: true,
      filePath: "/tmp/session.trajectory.jsonl",
      recordEvent: (...args: unknown[]) => state.trajectoryRecordEventMock(...args),
      flush: () => state.trajectoryFlushMock(),
    };
  },
}));

vi.mock("../utils/message-channel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/message-channel.js")>()),
  INTERNAL_MESSAGE_CHANNEL: "internal",
  isDeliverableMessageChannel: (value: string) => value !== "internal",
  normalizeMessageChannel: (value?: string | null) => value?.trim().toLowerCase() || undefined,
  resolveMessageChannel: (...values: Array<string | null | undefined>) =>
    values
      .find((value) => value?.trim())
      ?.trim()
      .toLowerCase(),
}));

vi.mock("./agent-scope-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-scope-config.js")>()),
  resolveSessionAgentIds: () => ({ defaultAgentId: "default", sessionAgentId: "default" }),
}));

vi.mock("./agent-scope.js", async () => {
  const actual = await vi.importActual<typeof import("./agent-scope.js")>("./agent-scope.js");
  const { createTestAgentScope } = await import("./agent-command.live-model-switch.test-mocks.js");
  return { ...actual, ...createTestAgentScope(state, actual) };
});

vi.mock("./auth-profiles.js", async () => ({
  ...(await vi.importActual<typeof import("./auth-profiles.js")>("./auth-profiles.js")),
  ensureAuthProfileStore: () => ({ profiles: {} }),
  ensureAuthProfileStoreAsync: async () => ({ profiles: {} }),
}));

vi.mock("./auth-profiles/store-runtime.js", async () => {
  const actual = await vi.importActual<typeof import("./auth-profiles/store-runtime.js")>(
    "./auth-profiles/store-runtime.js",
  );
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => state.authProfileStoreMock),
    ensureAuthProfileStoreAsync: vi.fn(async () => state.authProfileStoreMock),
    findPersistedAuthProfileCredentialAsync: vi.fn(
      async ({ profileId }: { profileId: string }) =>
        state.authProfileStoreMock.profiles[profileId],
    ),
  };
});

vi.mock("./auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store.js")>()),
  getRuntimeAuthProfileStoreSnapshot: () => state.authProfileStoreMock,
  findPersistedAuthProfileCredential: ({ profileId }: { profileId: string }) =>
    state.authProfileStoreMock.profiles[profileId],
}));

vi.mock("./auth-profiles/session-override.js", () => ({
  clearSessionAuthProfileOverride: (...args: unknown[]) =>
    state.clearSessionAuthProfileOverrideMock(...args),
}));

vi.mock("./defaults.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./defaults.js")>()),
  DEFAULT_CONTEXT_TOKENS: 200_000,
  DEFAULT_MODEL: "claude",
  DEFAULT_PROVIDER: "anthropic",
}));

// mock-isolation: Model-switch tests isolate exec-policy storage and node discovery.
vi.mock("./exec-defaults.js", () => ({
  resolveNodeExecEligibilityAsync: () => ({ canExec: false }),
}));

vi.mock("./lanes.js", () => ({
  AGENT_LANE_SUBAGENT: "subagent",
}));

vi.mock("./model-catalog.js", () => ({
  loadManifestModelCatalog: state.loadManifestModelCatalogMock,
}));

vi.mock("./model-catalog.runtime.js", () => ({
  loadProviderScopedThinkingCatalog: async (params: unknown) => {
    const scoped = await state.loadProviderScopedThinkingCatalogMock(params);
    if (scoped !== undefined) {
      return scoped;
    }
    return (await state.loadPreparedModelCatalogSnapshotMock()).entries;
  },
  loadPreparedModelCatalogSnapshot: state.loadPreparedModelCatalogSnapshotMock,
}));

vi.mock("./model-selection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-selection.js")>();
  return { ...actual, ...createTestModelSelection(state) };
});

vi.mock("./model-visibility-policy.js", () => ({
  createModelVisibilityPolicy: createTestModelVisibilityPolicy,
}));

vi.mock("../skills/discovery/agent-filter.js", () => ({
  resolveEffectiveAgentSkillFilter: (_cfg: unknown, agentId: string) =>
    state.resolveAgentSkillsFilterMock(_cfg, agentId),
}));

vi.mock("../skills/runtime/remote.js", () => ({
  getRemoteSkillEligibility: () => ({ eligible: false }),
}));

vi.mock("../skills/runtime/session-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/runtime/session-snapshot.js")>()),
  resolveReusableWorkspaceSkillSnapshot: (params: {
    workspaceDir: string;
    existingSnapshot?: { resolvedSkills?: unknown };
    skillFilter?: string[];
  }) => {
    if (params.skillFilter !== undefined && params.skillFilter.length === 0) {
      return {
        snapshot: {
          prompt: "",
          skills: [],
          resolvedSkills: [],
          skillFilter: params.skillFilter,
          version: 0,
        },
        shouldRefresh: !params.existingSnapshot,
      };
    }
    if (params.existingSnapshot?.resolvedSkills !== undefined) {
      return {
        snapshot: params.existingSnapshot,
        shouldRefresh: false,
      };
    }
    const rebuilt = state.buildWorkspaceSkillSnapshotMock(params.workspaceDir, params);
    return {
      snapshot: params.existingSnapshot
        ? { ...params.existingSnapshot, resolvedSkills: rebuilt.resolvedSkills }
        : rebuilt,
      shouldRefresh: !params.existingSnapshot,
    };
  },
}));

vi.mock("./spawned-context.js", () => ({
  normalizeSpawnedRunMetadata: (meta: unknown) => meta ?? {},
}));

vi.mock("./timeout.js", () => ({
  resolveAgentTimeoutMs: ({ overrideSeconds }: { overrideSeconds?: number | null }) =>
    typeof overrideSeconds === "number" && Number.isFinite(overrideSeconds)
      ? overrideSeconds === 0
        ? 2_147_483_647
        : Math.max(overrideSeconds * 1000, 1)
      : 30_000,
}));

vi.mock("./workspace.js", () => ({
  ensureAgentWorkspace: async () => ({ dir: "/tmp/workspace" }),
}));

vi.mock("../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSessionAsync: async (...args: unknown[]) => state.acpResolveSessionMock(...args),
    runTurn: (...args: unknown[]) => state.acpRunTurnMock(...args),
  }),
}));

function createCommandSessionPaths(root: string) {
  return {
    sessions: path.join(root, "visible", "agents", "default", "sessions", "sessions.json"),
    internalStore: path.join(root, "internal", "agents", "default", "sessions", "sessions.json"),
  };
}

const commandDirectories = useSessionStoreTempDirs(afterAll, "live-model-switch-");
let commandPaths: ReturnType<typeof createCommandSessionPaths>;

let agentCommand: typeof import("./agent-command.js").agentCommand;
let prepareAgentCommandExecution: typeof import("./command/prepare.js").prepareAgentCommandExecution;
let agentCommandFromSystem: typeof import("./agent-command.js").agentCommandFromSystem;

useBundledProviderPolicyArtifactsForTest(["openai", "anthropic"]);

beforeAll(async () => {
  const mod = await import("./agent-command.js");
  agentCommand ??= mod.agentCommand;
  agentCommandFromSystem ??= mod.agentCommandFromSystem;
  ({ prepareAgentCommandExecution } = await import("./command/prepare.js"));
});

type FallbackRunnerParams = {
  provider: string;
  model: string;
  sessionId?: string;
  fallbacksOverride?: string[];
  resolveConfiguredAuthProfileId?: (provider: string, model: string) => string | undefined;
  resolveAgentHarnessRuntimeOverride?: (provider: string, model: string) => string | undefined;
  run: (provider: string, model: string, options: ModelFallbackRunOptions) => Promise<unknown>;
  onFallbackStep?: (step: Record<string, unknown>) => void | Promise<void>;
  classifyResult?: (params: {
    provider: string;
    model: string;
    result: unknown;
    attempt: number;
    total: number;
  }) => unknown;
};

function runInitialFallbackAttempt(
  params: FallbackRunnerParams,
  provider = params.provider,
  model = params.model,
) {
  return params.run(provider, model, {
    modelRoutingProvenance: {
      requestedProvider: params.provider,
      requestedModel: params.model,
      stage: "initial",
    },
  });
}

function runSubsequentFallbackAttempt(
  params: FallbackRunnerParams,
  provider: string,
  model: string,
  fallbackReason: FailoverReason,
) {
  return params.run(provider, model, {
    modelRoutingProvenance: {
      requestedProvider: params.provider,
      requestedModel: params.model,
      stage: "fallback",
      fallbackReason,
    },
  });
}

type ModelSwitchOptions = ConstructorParameters<typeof LiveSessionModelSwitchError>[0];

function makeCliSuccessResult() {
  const result = makeSuccessResult("openai", "gpt-5.4");
  return {
    ...result,
    meta: {
      ...result.meta,
      executionTrace: {
        runner: "cli",
        fallbackUsed: false,
        winnerProvider: "openai",
        winnerModel: "gpt-5.4",
      },
    },
  };
}

function expectAttempt(fields: Record<string, unknown>) {
  expectRecordFields(mockCallArg(state.runAgentAttemptMock), fields);
}

function expectFallbackModel(provider: string, model: string, index = 0) {
  expectRecordFields(mockCallArg(state.runWithModelFallbackMock, index), { provider, model });
}

function expectLifecycleError(fields: Record<string, unknown>) {
  expect(agentLifecycleEvents()).toContainEqual(
    expect.objectContaining({ data: expect.objectContaining({ phase: "error", ...fields }) }),
  );
}

function persistedEntries() {
  return state.persistSessionEntryMock.mock.calls.map(
    ([params]) => (params as { entry?: SessionEntry }).entry,
  );
}

function makeEmptyResult(provider: string, model: string) {
  return {
    payloads: [],
    meta: {
      ...makeSuccessResult(provider, model).meta,
      durationMs: 30_000,
      agentHarnessResultClassification: "empty",
    },
  };
}

function setupModelSwitchRetry(switchOptions: ModelSwitchOptions, attemptBeforeSwitch = false) {
  setupSingleAttemptFallback();
  state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
    if (attemptBeforeSwitch) {
      await runInitialFallbackAttempt(params);
    }
    throw new LiveSessionModelSwitchError(switchOptions);
  });
}

function setupSingleAttemptFallback() {
  state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
    const result = await runInitialFallbackAttempt(params);
    return {
      result,
      provider: params.provider,
      model: params.model,
      attempts: [],
    };
  });
}

function setupSameModelFallback() {
  state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
    const first = await runInitialFallbackAttempt(params);
    const result = await runSubsequentFallbackAttempt(
      params,
      params.provider,
      params.model,
      "unknown",
    );
    return { result, provider: params.provider, model: params.model, attempts: [first] };
  });
}

function mockSuccessfulModelAttempts(): void {
  state.runAgentAttemptMock.mockImplementation(
    async (params: { providerOverride: string; modelOverride: string }) =>
      makeSuccessResult(params.providerOverride, params.modelOverride),
  );
}

function setupSuccessfulAttempt(provider = "openai", model = "gpt-5.4"): void {
  setupSingleAttemptFallback();
  state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult(provider, model));
}

function setupAdmittedSuccessfulAttempt(provider = "openai", model = "gpt-5.4"): void {
  setupSingleAttemptFallback();
  state.runAgentAttemptMock.mockImplementation(
    async (params: { preparedRunAdmission: { admit: (kind: "embedded") => Promise<unknown> } }) => {
      await params.preparedRunAdmission.admit("embedded");
      return makeSuccessResult(provider, model);
    },
  );
}

function setupAcpSession(): void {
  state.acpResolveSessionMock.mockReturnValue({
    kind: "ready",
    meta: { agent: "claude", cwd: "/tmp/workspace" },
  });
}

const requireRecord = createRequireRecord("object", "expected-label-object");

function mockCallArg(mock: ReturnType<typeof vi.fn>, callIndex = 0, argIndex = 0): unknown {
  return expectDefined(mock.mock.calls[callIndex], `mock call ${callIndex}`)[argIndex];
}

function expectRecordFields(value: unknown, expected: Record<string, unknown>): void {
  const actual = requireRecord(value, "record");
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(actual[key]).toEqual(expectedValue);
  }
}

function agentLifecycleEvents() {
  return state.emitAgentEventMock.mock.calls
    .map((call) => call[0] as { stream?: string; data?: Record<string, unknown> })
    .filter((event) => event.stream === "lifecycle");
}

function findPersistedTranscriptRepair() {
  return persistedEntries()
    .map((entry) => entry?.pendingTranscriptRepair)
    .find((repair) => repair?.length);
}

function runBasicAgentCommand(overrides: Partial<Parameters<typeof agentCommand>[0]> = {}) {
  return agentCommand({
    message: "hello",
    to: "+1234567890",
    ...overrides,
  });
}

async function runSystemAgentCommand() {
  await agentCommandFromSystem({
    message: "boot",
    sessionKey: "agent:main:boot",
    deliver: false,
  });
}

function runDiscordDelivery(overrides: Partial<Parameters<typeof agentCommand>[0]> = {}) {
  return agentCommand({
    message: "hello",
    channel: "discord",
    to: "discord:dm:123",
    accountId: "main",
    deliver: true,
    ...overrides,
  });
}

function runInternalModelCommand(
  runId: string,
  onSessionIdChanged?: Parameters<typeof agentCommand>[0]["onSessionIdChanged"],
) {
  return agentCommand({
    message: "probe",
    to: "+1234567890",
    runId,
    modelRun: true,
    promptMode: "none",
    sessionEffects: "internal",
    onSessionIdChanged,
  });
}

function setupStoredSession(
  overrides: CommandSessionEntryFixture = {},
  storePath = commandPaths.sessions,
  sessionKey = "agent:main:main",
): { entry: SessionEntry; store: Record<string, SessionEntry> } {
  return setupBareStoredSession(
    { skillsSnapshot: { prompt: "", skills: [], version: 0 }, ...overrides },
    storePath,
    sessionKey,
  );
}

function setupBareStoredSession(
  overrides: CommandSessionEntryFixture = {},
  storePath = commandPaths.sessions,
  sessionKey = "agent:main:main",
): { entry: SessionEntry; store: Record<string, SessionEntry> } {
  const entry = createCommandSessionEntry(overrides);
  const store = { [sessionKey]: entry };
  state.sessionEntryMock = entry;
  state.sessionStoreMock = store;
  state.storePathMock = storePath;
  return { entry, store };
}

function getAgentCommandRecoveryFixture() {
  return {
    state,
    agentCommand,
    setupSingleAttemptFallback,
    setupBareStoredSession,
    makeSuccessResult,
  };
}

describe("agentCommand – LiveSessionModelSwitchError retry", () => {
  beforeEach(async () => {
    commandPaths = createCommandSessionPaths(commandDirectories.make());
    vi.clearAllMocks();
    state.assertLifecycleCurrentMock.mockReset();
    state.acpResolveSessionMock.mockReturnValue(null);
    state.resolveAcpDispatchPolicyErrorMock.mockReturnValue(null);
    state.resolveAcpExplicitTurnPolicyErrorMock.mockReturnValue(null);
    state.runtimeConfigMock = undefined;
    delete (state.defaultRuntimeConfig.agents as { list?: unknown }).list;
    state.isThinkingLevelSupportedMock.mockReturnValue(true);
    state.resolveSupportedThinkingLevelMock.mockImplementation(
      ({ level }: { level?: string }) => level,
    );
    state.resolveThinkingDefaultMock.mockReturnValue("low");
    state.loadManifestModelCatalogMock.mockReturnValue([]);
    manifestMetadataSnapshot = createPluginMetadataSnapshotFixture();
    state.resolvePluginMetadataSnapshotMock.mockReturnValue(manifestMetadataSnapshot);
    state.loadProviderScopedThinkingCatalogMock.mockReset().mockResolvedValue(undefined);
    state.loadPreparedModelCatalogSnapshotMock.mockResolvedValue({
      entries: [],
      routeVariants: [],
    });
    state.hasLegacyAutoFallbackWithoutOriginMock.mockReturnValue(false);
    state.isModelSelectionLockedMock.mockImplementation(
      (entry: unknown) =>
        (entry as { modelSelectionLocked?: boolean } | undefined)?.modelSelectionLocked === true,
    );
    state.applyModelOverrideToSessionEntryMock.mockReturnValue({ updated: false });
    state.resolveAutoFallbackPrimaryProbeMock.mockReturnValue(undefined);
    state.acpRunTurnMock.mockImplementation(async (params: unknown) => {
      const onEvent = (params as { onEvent?: (event: unknown) => void }).onEvent;
      onEvent?.({ type: "text_delta", stream: "output", text: "done" });
      onEvent?.({ type: "done", stopReason: "end_turn" });
    });
    state.buildAcpResultMock.mockImplementation((params: { payloadText?: string }) => ({
      payloads: params.payloadText ? [{ text: params.payloadText }] : [],
      meta: { durationMs: 0, stopReason: "end_turn" },
    }));
    for (const mock of [state.persistCliTurnTranscriptMock, state.persistAcpTurnTranscriptMock]) {
      mock.mockImplementation(async (params: { sessionEntry?: unknown }) => ({
        kind: "persisted",
        sessionEntry: params.sessionEntry,
      }));
    }
    state.resolveAcpLifecycleEndFieldsMock.mockReset().mockReturnValue({});
    state.appendExactAssistantMessageMock.mockReset().mockResolvedValue({
      ok: true,
      target: {
        agentId: "main",
        sessionId: "session-1",
        sessionKey: "agent:main:main",
        storePath: commandPaths.sessions,
      },
      messageId: "repaired-message",
    });
    state.runCliTurnCompactionLifecycleMock.mockImplementation(
      async (params: { sessionEntry?: unknown }) => params.sessionEntry,
    );
    state.authProfileStoreMock = { profiles: {} };
    state.sessionEntryMock = undefined;
    state.sessionStoreMock = undefined;
    state.storePathMock = undefined;
    state.resolvedSessionKeyMock = undefined;
    state.persistSessionEntryMock.mockImplementation(async (...args: unknown[]) => {
      const params = args[0] as {
        sessionStore?: Record<string, SessionEntry>;
        sessionKey?: string;
        entry?: SessionEntry;
        shouldPersist?: (entry: unknown) => boolean;
      };
      const current =
        params.sessionStore && params.sessionKey
          ? params.sessionStore[params.sessionKey]
          : undefined;
      if (params.shouldPersist && !params.shouldPersist(current)) {
        if (current === undefined && params.sessionStore && params.sessionKey) {
          delete params.sessionStore[params.sessionKey];
        }
        return current;
      }
      if (params.sessionStore && params.sessionKey && params.entry) {
        params.sessionStore[params.sessionKey] = params.entry;
        (state.sessionStoreMock ??= params.sessionStore)[params.sessionKey] = params.entry;
        return params.entry;
      }
      return current;
    });
    state.deliverAgentCommandResultMock.mockImplementation(
      async ({
        result,
        payloads,
        assertDeliveryCurrent,
      }: Parameters<typeof import("./command/delivery.js").deliverAgentCommandResult>[0]) => {
        assertDeliveryCurrent?.();
        return { payloads: payloads ?? [], meta: result.meta };
      },
    );
    state.resolveAgentOutboundTargetMock.mockImplementation(
      (params: { plan?: { resolvedTo?: string }; targetMode?: string }) => ({
        resolvedTarget: null,
        resolvedTo: params.plan?.resolvedTo,
        targetMode: params.targetMode ?? "implicit",
      }),
    );
    state.resolveMessageChannelSelectionMock.mockRejectedValue(new Error("channel required"));
    await resetTestSessionReaders(state);
    vi.spyOn(sessionEntryRuntime, "applySessionEntryOperation").mockImplementation(
      async (scope, operation, options) => {
        if (operation.kind !== "fields") {
          throw new Error(`Unexpected command session patch: ${operation.kind}`);
        }
        const entry = state.loadSessionEntryMock(scope) as SessionEntry | undefined;
        if (!entry) {
          return null;
        }
        const patch = reduceSessionEntryPatch(operation, entry, entry);
        if (!patch) {
          return entry;
        }
        const persisted = (await state.persistSessionEntryMock({
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          storePath: scope.storePath,
          sessionStore: state.sessionStoreMock ?? { [scope.sessionKey]: entry },
          initialEntry: entry,
          entry: { ...entry, ...patch },
        })) as SessionEntry | undefined;
        if (persisted) {
          options?.onCommitted?.(persisted);
        }
        return persisted ?? null;
      },
    );
    state.resolveAgentDeliveryPlanMock.mockImplementation(
      (params: {
        accountId?: string;
        explicitThreadId?: string | number;
        explicitTo?: string;
        requestedChannel?: string;
        sessionEntry?: SessionEntry;
      }) => {
        const context = deliveryContextFromSession(params.sessionEntry);
        const channel = params.requestedChannel ?? context?.channel ?? "internal";
        const to = params.explicitTo ?? context?.to;
        const accountId = params.accountId ?? context?.accountId;
        const threadId = params.explicitThreadId ?? context?.threadId;
        return {
          baseDelivery: {},
          resolvedChannel: channel,
          resolvedTo: to,
          resolvedAccountId: accountId,
          resolvedThreadId: threadId,
          deliveryTargetMode: params.explicitTo ? "explicit" : to ? "implicit" : undefined,
        };
      },
    );
    state.resolveAgentDeliveryPlanWithSessionRouteMock.mockImplementation((params: unknown) =>
      state.resolveAgentDeliveryPlanMock(params),
    );
    state.updateSessionStoreAfterAgentRunMock.mockResolvedValue(undefined);
    state.trajectoryFlushMock.mockResolvedValue(undefined);
    state.prepareInternalSessionEffectsSessionMock.mockResolvedValue({
      agentId: "default",
      sessionId: "internal-session",
      sessionKey: "agent:default:internal-session-effects:run",
      storePath: commandPaths.internalStore,
      sessionFile: `sqlite:default:internal-session:${commandPaths.internalStore}`,
      sessionEntry: { sessionId: "internal-session", updatedAt: 1 },
    });
    state.applySessionEntryLifecycleMutationMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(sessionAccessor, "applySessionEntryLifecycleMutation").mockImplementation((...args) =>
      state.applySessionEntryLifecycleMutationMock(...args),
    );
  });

  afterEach(async () => {
    await resetPreparedModelRuntimeSnapshotsForTest();
    vi.restoreAllMocks();
  });

  registerAgentCommandPreparedConfigCases({
    prepare: (...args) => prepareAgentCommandExecution(...args),
    getConfig: () => state.defaultRuntimeConfig,
    setAmbientConfig: (config) => {
      state.runtimeConfigMock = config;
    },
    getMetadataSnapshot: () => manifestMetadataSnapshot,
    metadataLookups: {
      skillCommands: state.listSkillCommandsForWorkspaceMock,
      resolution: state.resolvePluginMetadataSnapshotMock,
    },
  });

  it.each([
    {
      name: "runtime",
      switchOptions: { provider: "openai", model: "gpt-5.4", agentRuntimeOverride: "codex" },
      expectedFallbacks: [],
    },
    {
      name: "auth",
      switchOptions: {
        provider: "anthropic",
        model: "claude",
        authProfileId: "profile-99",
        authProfileIdSource: "user",
      },
      expectedFallbacks: undefined,
    },
    {
      name: "provider",
      switchOptions: { provider: "openai", model: "claude" },
      expectedFallbacks: [],
    },
  ] satisfies Array<{
    name: string;
    switchOptions: ModelSwitchOptions;
    expectedFallbacks: string[] | undefined;
  }>)(
    "retries a $name switch without ending the run before delivery",
    async ({ name, switchOptions, expectedFallbacks }) => {
      if (name === "runtime") {
        setupBareStoredSession({ agentRuntimeOverride: "openclaw" });
      }
      setupModelSwitchRetry(switchOptions);
      state.runAgentAttemptMock.mockResolvedValue(
        makeSuccessResult(switchOptions.provider, switchOptions.model),
      );

      await runBasicAgentCommand();

      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(2);
      const initial = mockCallArg(state.runWithModelFallbackMock) as FallbackRunnerParams;
      expect(initial.fallbacksOverride).toBeUndefined();
      const retry = mockCallArg(state.runWithModelFallbackMock, 1) as FallbackRunnerParams;
      expectRecordFields(retry, {
        provider: switchOptions.provider,
        model: switchOptions.model,
        sessionId: "session-1",
      });
      expect(retry.fallbacksOverride).toEqual(expectedFallbacks);
      if (name === "runtime") {
        expect(retry.resolveAgentHarnessRuntimeOverride?.("openai", "gpt-5.4")).toBe("codex");
        expectAttempt({
          providerOverride: "openai",
          modelOverride: "gpt-5.4",
          agentHarnessRuntimeOverride: "codex",
        });
      }
      expectAttempt({ deferTerminalLifecycle: true });
      const calls = state.emitAgentEventMock.mock.calls;
      const phase = (call: unknown[]) => {
        const event = call[0] as { stream?: string; data?: { phase?: string } };
        return event?.stream === "lifecycle" ? event.data?.phase : undefined;
      };
      expect(calls.filter((call) => phase(call) === "end").length).toBeGreaterThanOrEqual(1);
      expect(calls.filter((call) => phase(call) === "finishing").length).toBeGreaterThanOrEqual(1);
      const firstFinishingIndex = calls.findIndex((call) => phase(call) === "finishing");
      const lastEndIndex = calls.findLastIndex((call) => phase(call) === "end");
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledTimes(1);
      const deliveryOrder = state.deliverAgentCommandResultMock.mock.invocationCallOrder[0] ?? 0;
      expect(
        state.emitAgentEventMock.mock.invocationCallOrder[firstFinishingIndex] ?? 0,
      ).toBeLessThan(deliveryOrder);
      expect(deliveryOrder).toBeLessThan(
        state.emitAgentEventMock.mock.invocationCallOrder[lastEndIndex] ?? 0,
      );
    },
  );

  it.each([false, true])(
    "records authoritative ingress only with audit opt-in=%s",
    async (enabled) => {
      if (enabled) {
        state.runtimeConfigMock = {
          ...state.defaultRuntimeConfig,
          logging: { audit: { executionIdentity: true } },
        };
        state.enqueueExecutionIdentityContextAtAdmissionMock.mockReturnValue(undefined);
      }
      setupAdmittedSuccessfulAttempt();

      await runBasicAgentCommand();
      if (enabled) {
        await runSystemAgentCommand();
        expect(state.enqueueExecutionIdentityContextAtAdmissionMock).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            ingress: { kind: "local-cli", boundary: "agent-command.local", state: "present" },
          }),
          expect.objectContaining({ enabled: true }),
        );
        expect(state.enqueueExecutionIdentityContextAtAdmissionMock).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            ingress: { kind: "system", boundary: "gateway.boot", state: "present" },
          }),
          expect.objectContaining({ enabled: true }),
        );
      } else {
        expect(state.enqueueExecutionIdentityContextAtAdmissionMock).not.toHaveBeenCalled();
      }
      expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(enabled ? 2 : 1);
    },
  );

  it("applies the configured run cwd to ordinary (non-ACP) command sessions", async () => {
    state.runtimeConfigMock = {
      ...state.defaultRuntimeConfig,
      agents: {
        ...state.defaultRuntimeConfig.agents,
        defaults: { ...state.defaultRuntimeConfig.agents.defaults, cwd: "/tmp/task-repo" },
      },
    };
    state.acpResolveSessionMock.mockReturnValue({ kind: "none" });
    setupAdmittedSuccessfulAttempt();

    await runBasicAgentCommand();

    expect(state.runAgentAttemptMock).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/tmp/task-repo", workspaceDir: "/tmp/workspace" }),
    );
  });

  it.each(["configured", "aliased"] as const)(
    "forwards the %s model auth profile",
    async (source) => {
      const configured = source === "configured";
      const provider = configured ? "anthropic" : "codex-cli";
      const model = configured ? "claude" : "gpt-5.4";
      state.runtimeConfigMock = {
        agents: {
          defaults: {
            ...(configured ? { model: { primary: "anthropic/claude@anthropic:verified" } } : {}),
            models: { [`${provider}/${model}`]: {} },
          },
        },
      };
      state.sessionEntryMock = createCommandSessionEntry({
        updatedAt: Date.now(),
        skillsSnapshot: { prompt: "", skills: [], version: 0 },
        ...(configured
          ? { authProfileOverride: "anthropic:stale-auto", authProfileOverrideSource: "auto" }
          : {
              providerOverride: provider,
              modelOverride: model,
              authProfileOverride: "openai:work",
              authProfileOverrideSource: "user",
            }),
      });
      if (!configured) {
        state.resolvePluginMetadataSnapshotMock.mockReturnValue(
          createPluginMetadataSnapshotFixture({
            plugins: [{ id: "openai", providerAuthAliases: { "codex-cli": "openai" } }],
          }),
        );
        state.authProfileStoreMock = {
          profiles: { "openai:work": createApiKeyCredential("openai", "sk-test") },
        };
      }
      setupSuccessfulAttempt(provider, model);

      await runBasicAgentCommand();

      if (configured) {
        const preflight = mockCallArg(state.runWithModelFallbackMock) as FallbackRunnerParams;
        expect(preflight.resolveConfiguredAuthProfileId?.(provider, model)).toBe(
          "anthropic:verified",
        );
        expect(preflight.resolveConfiguredAuthProfileId?.(provider, "sibling")).toBeUndefined();
        expectAttempt({
          providerOverride: provider,
          modelOverride: model,
          configuredAuthProfileId: "anthropic:verified",
        });
      } else {
        expectAttempt({ authProfileProvider: "codex-cli" });
        expect(state.clearSessionAuthProfileOverrideMock).not.toHaveBeenCalled();
      }
      expect(state.runWithModelFallbackMock).toHaveBeenCalledWith(
        expect.objectContaining({
          userLockedAuthProfileId: configured ? undefined : "openai:work",
        }),
      );
    },
  );

  it("uses the configured fallback account for the command attempt", async () => {
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      const provider = "anthropic";
      const model = "claude";
      const result = await params.run(provider, model, {
        modelRoutingProvenance: {
          requestedProvider: params.provider,
          requestedModel: params.model,
          stage: "fallback",
        },
        configuredFallbackProfileId: "anthropic:backup",
      });
      return { result, provider, model, attempts: [] };
    });
    mockSuccessfulModelAttempts();

    await runBasicAgentCommand();

    expectAttempt({ providerOverride: "anthropic", configuredAuthProfileId: "anthropic:backup" });
  });

  it.each(["model", "login", "runtime"])(
    "drops launch backups on a worker %s switch",
    async (change) => {
      const sessionKey = "agent:main:subagent:worker";
      const fallbacks = ["anthropic/claude"];
      state.runtimeConfigMock = {
        agents: {
          defaults: {
            ...state.defaultRuntimeConfig.agents.defaults,
            model: "anthropic/claude",
            subagents: { model: { fallbacks } },
          },
        },
      };
      state.resolvedSessionKeyMock = sessionKey;
      setupStoredSession(
        {
          spawnDepth: 1,
          providerOverride: "openai",
          modelOverride: "gpt-5.4",
          modelOverrideSource: "user",
          modelOverrideFallbackOriginProvider: "openai",
          modelOverrideFallbackOriginModel: "gpt-5.4",
        },
        commandPaths.sessions,
        sessionKey,
      );
      const model = change === "model" ? "claude" : "gpt-5.4";
      setupModelSwitchRetry({
        provider: "openai",
        model,
        agentRuntimeOverride: change === "runtime" ? "codex" : undefined,
        authProfileId: change === "login" ? "openai:work" : undefined,
        authProfileIdSource: change === "login" ? "user" : undefined,
      });
      mockSuccessfulModelAttempts();
      await runBasicAgentCommand({ sessionKey, lane: "subagent" });

      const [launch, retry] = state.runWithModelFallbackMock.mock.calls;
      expect(launch?.[0]).toMatchObject({ model: "gpt-5.4", fallbacksOverride: fallbacks });
      expect(retry?.[0]).toMatchObject({ model, fallbacksOverride: [] });
    },
  );

  it.each(["live switch", "other model", "other runtime", "ACP"])(
    "refuses %s during verified native recovery without changing the session pin",
    async (change) => {
      const sessionKey = "agent:main:subagent:worker";
      state.resolvedSessionKeyMock = sessionKey;
      const { entry } = setupStoredSession(
        {
          spawnDepth: 1,
          providerOverride: "openai",
          modelOverride: "gpt-5.4",
          modelOverrideSource: "auto",
          agentRuntimeOverride: change === "other runtime" ? "codex" : "openclaw",
        },
        commandPaths.sessions,
        sessionKey,
      );
      if (change === "ACP") {
        setupAcpSession();
      } else if (change === "other model") {
        state.runWithModelFallbackMock.mockImplementationOnce((params: FallbackRunnerParams) =>
          runSubsequentFallbackAttempt(params, "anthropic", "claude", "rate_limit"),
        );
      } else if (change === "other runtime") {
        setupSingleAttemptFallback();
      } else {
        setupModelSwitchRetry({ provider: "anthropic", model: "claude" }, true);
      }
      mockSuccessfulModelAttempts();
      const { agentCommandFromGatewayIngress } = await import("./agent-command.js");
      await expect(
        agentCommandFromGatewayIngress(
          { message: "Continue", sessionKey, lane: "subagent", allowModelOverride: false },
          defaultRuntime,
          undefined,
          {
            config: state.defaultRuntimeConfig,
            nativeSubagentLaunch: true,
            nativeRecoveryModel: "openai/gpt-5.4",
            pluginGeneration: {
              remoteCatalog: null,
              pluginMetadataSnapshot: manifestMetadataSnapshot,
              inlineProviderModels: [],
              configuredCatalogEntries: [],
            },
          },
        ),
      ).rejects.toThrow(
        change === "ACP" ? "original native runtime" : "child model or runtime changed",
      );
      expect(state.acpRunTurnMock).not.toHaveBeenCalled();
      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(change === "ACP" ? 0 : 1);
      expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(change === "live switch" ? 1 : 0);
      if (change === "live switch") {
        expectAttempt({
          modelSelectionLocked: true,
          modelFallbacksOverride: [],
          agentHarnessRuntimeOverride: "openclaw",
        });
      }
      expect(entry.modelSelectionLocked).toBeUndefined();
      expect(state.applyModelOverrideToSessionEntryMock).not.toHaveBeenCalled();
    },
  );

  it("rejects live model switches for locked sessions without retrying", async () => {
    setupModelSwitchRetry({
      provider: "openai",
      model: "gpt-5.4",
    });
    state.sessionEntryMock = createCommandSessionEntry({
      sessionId: "session-1",
      updatedAt: 1,
      modelSelectionLocked: true,
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
    });
    state.isModelSelectionLockedMock.mockReturnValue(true);

    await expect(runBasicAgentCommand()).rejects.toMatchObject({
      name: "ModelSelectionLockedError",
      message: "Model selection is locked for this session.",
    });

    expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
    expect(state.trajectoryFlushMock).toHaveBeenCalledTimes(1);
  });

  it.each(["adopted", "legacy-locked", "legacy-unlocked"] as const)(
    "respects %s harness session ownership before attempts",
    async (mode) => {
      setupSuccessfulAttempt("anthropic", "claude");
      const locked = mode !== "legacy-unlocked";
      const legacy = mode === "legacy-locked";
      const modelFields = legacy
        ? {
            providerOverride: "openai",
            modelOverride: "stale-fallback-model",
            modelOverrideSource: "auto" as const,
          }
        : {};
      if (mode === "adopted") {
        state.runtimeConfigMock = {
          agents: { defaults: { models: state.defaultRuntimeConfig.agents.defaults.models } },
        };
        state.isModelSelectionLockedMock.mockReturnValue(true);
      } else {
        state.resolvedSessionKeyMock = legacy
          ? "agent:main:plugin-owned"
          : "agent:main:harness:notes";
        if (legacy) {
          state.hasLegacyAutoFallbackWithoutOriginMock.mockReturnValue(true);
        }
      }
      state.sessionEntryMock = createCommandSessionEntry({
        agentHarnessId: "codex",
        modelSelectionLocked: locked,
        ...modelFields,
        ...(locked
          ? { skillsSnapshot: { prompt: "", skills: [], version: 0 } }
          : { sessionFile: "/tmp/legacy-session.jsonl" }),
        ...(mode === "adopted"
          ? {
              pluginExtensions: {
                codex: { supervision: { sourceThreadId: "019f-codex-thread", modelLocked: true } },
              },
            }
          : {}),
      });

      await runBasicAgentCommand();

      expectAttempt({
        agentHarnessRuntimeOverride: locked ? "codex" : undefined,
        sessionEntry: expect.objectContaining({
          agentHarnessId: "codex",
          modelSelectionLocked: locked,
          ...modelFields,
          ...(!locked ? { sessionId: "session-1" } : {}),
        }),
      });
      if (mode === "adopted") {
        const fallback = mockCallArg(state.runWithModelFallbackMock) as FallbackRunnerParams;
        expect(fallback.resolveAgentHarnessRuntimeOverride?.("anthropic", "claude")).toBe("codex");
        expect(fallback.fallbacksOverride).toEqual([]);
        expectAttempt({
          providerOverride: "anthropic",
          modelOverride: "claude",
        });
      } else if (legacy) {
        expect(state.applyModelOverrideToSessionEntryMock).not.toHaveBeenCalled();
        expect(state.repairProviderWrappedModelOverrideMock).not.toHaveBeenCalled();
      } else {
        expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    "announce",
    "settle",
    "private",
    "untrusted",
    "worker",
    "cron",
    "locked",
    "cli",
    "API over CLI order",
    "CLI over API order",
    "explicit",
    "disabled",
  ] as const)(
    "resolves the parent chat's configured backups for a child result (%s)",
    async (kind) => {
      const sessionKey =
        kind === "worker"
          ? "agent:main:subagent:worker"
          : kind === "cron"
            ? "agent:main:cron:job"
            : "agent:main:group:room";
      const api = "anthropic:api";
      const cli = "anthropic:claude-cli";
      const primaryProfile =
        kind === "API over CLI order" ? api : kind === "CLI over API order" ? cli : undefined;
      const snapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "anthropic",
            providers: ["anthropic"],
            cliBackends: ["claude-cli"],
            providerAuthAliases: { "claude-cli": "anthropic" },
          },
        ],
      });
      state.resolvePluginMetadataSnapshotMock.mockReturnValue(snapshot);
      if (primaryProfile) {
        vi.spyOn(
          await import("../plugins/cli-backends.runtime.js"),
          "resolveRuntimeCliBackends",
        ).mockImplementation(createClaudeCliBackends);
        vi.spyOn(
          await import("../plugins/current-plugin-metadata-snapshot.js"),
          "getCurrentPluginMetadataSnapshot",
        ).mockReturnValue(snapshot);
      }
      const selected = primaryProfile
        ? { provider: "anthropic", model: "claude" }
        : kind === "cli"
          ? { provider: "claude-cli", model: "claude" }
          : { provider: "openai", model: "gpt-5.4" };
      const namedBackup = kind === "announce";
      const fallbacks = primaryProfile
        ? ["openai/gpt-5.4"]
        : [namedBackup ? "anthropic/claude@anthropic:backup" : "anthropic/claude"];
      const route = vi.spyOn(
        await import("./embedded-agent-runner/run-entry-runtime.js"),
        "resolveRunEntryCandidateRoute",
      );
      state.authProfileStoreMock = {
        profiles: {
          "openai:work": createApiKeyCredential("openai", "synthetic-primary"),
          "anthropic:backup": createApiKeyCredential("anthropic", "synthetic-backup"),
        },
      };
      const cfg = {
        ...(primaryProfile
          ? {
              auth: {
                profiles: {
                  [api]: { provider: "anthropic", mode: "api_key" as const },
                  [cli]: { provider: "claude-cli", mode: "oauth" as const },
                },
                order: { anthropic: [primaryProfile === api ? cli : api] },
              },
            }
          : {}),
        agents: {
          defaults: {
            models: {
              ...state.defaultRuntimeConfig.agents.defaults.models,
              "claude-cli/claude": {},
            },
            model: {
              primary: primaryProfile ? `anthropic/claude@${primaryProfile}` : "anthropic/claude",
              fallbacks,
            },
          },
        },
      };
      state.runtimeConfigMock = cfg;
      state.resolvedSessionKeyMock = sessionKey;
      const selection = {
        providerOverride: selected.provider,
        modelOverride: selected.model,
        modelOverrideSource: "user" as const,
        ...(namedBackup
          ? { authProfileOverride: "openai:work", authProfileOverrideSource: "user" as const }
          : {}),
      };
      const { entry, store } = setupStoredSession(
        {
          ...selection,
          modelSelectionLocked: kind === "locked",
        },
        commandPaths.sessions,
        sessionKey,
      );
      const sourceSessionKey = "agent:main:subagent:child";
      const handoff = createCompletionHandoff({
        ...selected,
        sourceSessionKey,
        sourceSessionId: "child",
        targetSessionKey: sessionKey,
        targetSessionId: entry.sessionId,
        ...(kind === "settle"
          ? { settleBatch: { sourceSessionKeys: [sourceSessionKey], isCurrent: () => true } }
          : {}),
      });
      if (kind === "settle") {
        handoff.inputProvenance = {
          kind: "inter_session",
          sourceSessionKey,
          sourceTool: "subagent_settle",
        };
        handoff.internalEvents = undefined;
      }
      const eligible = kind === "announce" || kind === "settle" || primaryProfile === api;
      const expectFailure = kind === "disabled" || primaryProfile === cli;
      const runId = `completion-${kind}`;
      const trustedInternalHandoff =
        kind === "untrusted" ? undefined : handoff.trustedInternalHandoff;
      const verifiedRoutes: string[] = [];
      const { runWithModelFallback } = await vi.importActual<
        typeof import("./model-fallback-runner.js")
      >("./model-fallback-runner.js");
      state.runWithModelFallbackMock.mockImplementation(runWithModelFallback);
      state.runAgentAttemptMock.mockImplementation(async (attempt: AgentAttemptParams) => {
        const { providerOverride, modelOverride, opts } = attempt;
        if (
          eligible &&
          hasVerifiedRequesterCompletionHandoff({
            config: attempt.cfg,
            sessionKey: attempt.sessionKey,
            sessionId: attempt.sessionId,
            inputProvenance: opts.inputProvenance,
            trustedInternalHandoff: opts.trustedInternalHandoff,
            modelProvider: providerOverride,
            modelId: modelOverride,
            preparedSessionCapabilityStore: {
              [sourceSessionKey]: {
                spawnedBy: sessionKey,
                spawnDepth: 1,
                inheritedToolPolicyVersion: 1,
                inheritedToolAllow: ["message"],
              },
            },
          })
        ) {
          verifiedRoutes.push(`${providerOverride}/${modelOverride}`);
        }
        if ((eligible || expectFailure) && providerOverride === selected.provider) {
          throw new FailoverError("Sign in again.", { ...selected, reason: "auth", status: 401 });
        }
        return makeSuccessResult(providerOverride, modelOverride);
      });
      const { agentCommandFromGatewayIngress } = await import("./agent-command.js");
      const result = await agentCommandFromGatewayIngress(
        {
          ...handoff,
          trustedInternalHandoff,
          onActiveModelSelected: createAgentRunModelSelectionHandler({
            runId,
            cfg,
            trustedInternalHandoff,
          }),
          sessionKey,
          sessionId: entry.sessionId,
          runId,
          message: "Continue the task.",
          channel: "discord",
          to: "channel:room",
          accountId: "main",
          allowModelOverride: kind === "explicit",
          ...(kind === "explicit" ? selected : {}),
          ...(kind === "disabled" ? { modelFallbacksOverride: [] } : {}),
          preserveUserFacingSessionModelState: true,
          privateCompletion: kind === "private" ? true : undefined,
          deliver: kind !== "private",
        },
        defaultRuntime,
        undefined,
      );
      if (primaryProfile) {
        expect(mockCallArg(state.runAgentAttemptMock, 0)).toMatchObject({
          configuredAuthProfileId: primaryProfile,
          route: { kind: primaryProfile === cli ? "cli" : "embedded" },
        });
      }
      expect(state.runWithModelFallbackMock.mock.calls[0]?.[0]).toMatchObject({
        ...selected,
        fallbacksOverride: primaryProfile === api ? undefined : eligible ? fallbacks : [],
      });
      if (expectFailure) {
        expect(result?.meta).toMatchObject({ stopReason: "error", providerStarted: false });
        expect(result?.payloads).toEqual([
          expect.objectContaining({ text: "OpenClaw couldn’t finish this reply.", isError: true }),
        ]);
      } else {
        expect(result?.payloads).toEqual([{ text: "ok" }]);
      }
      expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(eligible ? 2 : 1);
      if (eligible) {
        expect(state.deliverAgentCommandResultMock).toHaveBeenCalledOnce();
        expect(verifiedRoutes).toEqual(
          primaryProfile
            ? ["anthropic/claude", "openai/gpt-5.4"]
            : ["openai/gpt-5.4", "anthropic/claude"],
        );
        if (namedBackup) {
          expect(route).toHaveBeenCalledWith(
            expect.objectContaining({ provider: "openai", authProfileId: "openai:work" }),
          );
          expect(route).toHaveBeenCalledWith(
            expect.objectContaining({ provider: "anthropic", authProfileId: "anthropic:backup" }),
          );
          expect(mockCallArg(state.runAgentAttemptMock, 1)).toMatchObject({
            configuredAuthProfileId: "anthropic:backup",
          });
        }
      }
      expect(store[sessionKey]).toMatchObject(selection);
    },
  );

  it("uses an explicit per-run fallback chain with an explicit model", async () => {
    setupSingleAttemptFallback();
    const fallbacks = ["openai/gpt-5.6-terra", "anthropic/claude-sonnet-4-6"];
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("anthropic", "claude"));

    await runBasicAgentCommand({
      model: "anthropic/claude",
      modelFallbacksOverride: fallbacks,
    });

    const fallbackParams = mockCallArg(state.runWithModelFallbackMock) as FallbackRunnerParams;
    expect(fallbackParams.fallbacksOverride).toEqual(fallbacks);
    expectFallbackModel("anthropic", "claude");
  });

  it.each(["live-switch", "flushed", "blocked", "internal"] as const)(
    "preserves %s user-turn persistence across retries",
    async (mode) => {
      type AttemptCall = Pick<
        AgentAttemptParams,
        "suppressPromptPersistenceOnRetry" | "userTurnTranscriptRecorder"
      >;
      const attempts: AttemptCall[] = [];
      const persistedUserMessage = { role: "user", content: "hello", timestamp: 0 } as const;
      if (mode === "live-switch") {
        setupModelSwitchRetry({ provider: "openai", model: "gpt-5.4" }, true);
      } else {
        setupSameModelFallback();
      }
      state.runAgentAttemptMock.mockImplementation(async (attempt: AttemptCall) => {
        attempts.push(attempt);
        if (mode === "flushed") {
          expectDefined(
            attempt.userTurnTranscriptRecorder,
            "retry transcript recorder",
          ).markRuntimePersisted(persistedUserMessage);
        } else if (attempts.length === 1) {
          if (mode === "blocked") {
            attempt.userTurnTranscriptRecorder?.markBlocked();
          } else if (mode === "live-switch") {
            attempt.userTurnTranscriptRecorder?.markRuntimePersisted(persistedUserMessage);
          }
        }
        return mode === "internal"
          ? makeCliSuccessResult()
          : makeSuccessResult("openai", "gpt-5.4");
      });

      await runBasicAgentCommand(
        mode === "internal" ? { message: "internal handoff", suppressPromptPersistence: true } : {},
      );

      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.suppressPromptPersistenceOnRetry).toBe(mode === "internal");
      expect(attempts[1]?.suppressPromptPersistenceOnRetry).toBe(true);
      if (mode !== "internal") {
        expect(attempts[1]?.userTurnTranscriptRecorder).toBe(
          attempts[0]?.userTurnTranscriptRecorder,
        );
      }
      if (mode === "internal") {
        expectRecordFields(mockCallArg(state.persistCliTurnTranscriptMock), { skipUserTurn: true });
      }
    },
  );

  it("uses an embedded queue rebound generation for terminal lifecycle and cleanup", async () => {
    setupSingleAttemptFallback();
    state.runAgentAttemptMock.mockImplementation(async (attemptParams: unknown) => {
      (
        attemptParams as {
          onLifecycleGenerationChanged?: (lifecycleGeneration: string) => void;
        }
      ).onLifecycleGenerationChanged?.("post-restart-generation");
      return makeSuccessResult("openai", "gpt-5.4");
    });

    await runBasicAgentCommand();

    expect(agentLifecycleEvents().find((event) => event.data?.phase === "end")).toHaveProperty(
      "lifecycleGeneration",
      "post-restart-generation",
    );
    expect(state.clearAgentRunContextMock).toHaveBeenCalledWith(
      expect.any(String),
      "post-restart-generation",
    );
  });

  it("preserves restart ownership when an aborted attempt resolves normally", async () => {
    setupSingleAttemptFallback();
    const controller = new AbortController();
    state.runAgentAttemptMock.mockImplementation(async () => {
      controller.abort(createAgentRunRestartAbortError());
      return {
        payloads: [],
        meta: {
          durationMs: 100,
          aborted: true,
          stopReason: "end_turn",
          agentMeta: { provider: "anthropic", model: "claude" },
        },
      };
    });

    await expect(
      runBasicAgentCommand({
        abortSignal: controller.signal,
        runtimePluginToolGrant: { pluginId: "owner-tools", toolNames: ["owner-only"] },
      }),
    ).rejects.toThrow("agent run aborted for restart");

    expectLifecycleError({ aborted: true, stopReason: "restart" });
    expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
  });

  it.each(
    [
      {
        name: "watchdog stall",
        reason: () => describeWatchdogStop([], undefined, undefined, false),
        errorNotice:
          "⚠️ This turn was interrupted because it stopped making progress. Please try again.",
      },
      {
        name: "execution deadline",
        reason: () => describeWatchdogStop([], undefined, undefined, true),
      },
      {
        name: "provider rate limit",
        reason: () => describeWatchdogStop([], undefined, "Wait", false),
      },
      { name: "user Stop", reason: () => createAgentRunDirectAbortError("user-stop") },
      { name: "Gateway restart", reason: () => createAgentRunRestartAbortError() },
    ].flatMap((testCase) => [
      { ...testCase, ending: "throws" },
      { ...testCase, ending: "returns" },
    ]),
  )(
    "reports a stalled turn only after a watchdog stop: $name, attempt $ending",
    async ({ reason, errorNotice, ending }) => {
      setupSingleAttemptFallback();
      const controller = new AbortController();
      const error = reason();
      state.runAgentAttemptMock.mockImplementationOnce(async () => {
        controller.abort(error);
        if (ending === "throws") {
          throw error;
        }
        const result = makeSuccessResult("anthropic", "claude");
        return { ...result, payloads: [], meta: { ...result.meta, aborted: true } };
      });

      await runBasicAgentCommand({ abortSignal: controller.signal }).catch(() => undefined);

      const ended = agentLifecycleEvents().filter((event) =>
        ["end", "error"].includes(String(event.data?.phase)),
      );
      expect(ended).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ aborted: true }) }),
      ]);
      const notices = ended.map((event) => event.data?.errorNotice);
      expect(notices.filter(Boolean)).toEqual(errorNotice ? [errorNotice] : []);
      expect(ended[0]?.data?.error === "the agent made no progress, so OpenClaw stopped it").toBe(
        errorNotice !== undefined,
      );
    },
  );

  it.each([
    ["restart abort", "agent run aborted for restart"],
    ["lifecycle replacement", "Agent run belongs to a stale gateway lifecycle"],
  ] as const)(
    "does not run CLI compaction when %s closes after persistence",
    async (mode, error) => {
      setupSingleAttemptFallback();
      setupStoredSession({ contextTokens: 32_768 });
      const controller = new AbortController();
      const result = makeCliSuccessResult();
      state.runAgentAttemptMock.mockResolvedValue(result);
      const compact = vi.fn();
      state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(
        async (params: { sessionEntry?: SessionEntry }, host: { assertActive?: () => void }) => {
          expectDefined(host.assertActive, "compaction authority")();
          compact();
          return params.sessionEntry;
        },
      );
      state.persistCliTurnTranscriptMock.mockImplementationOnce(
        async (params: { sessionEntry?: SessionEntry }) => {
          if (mode === "restart abort") {
            controller.abort(createAgentRunRestartAbortError());
          } else {
            state.assertLifecycleCurrentMock.mockImplementation(() => {
              throw new Error(error);
            });
          }
          return { kind: "persisted", sessionEntry: params.sessionEntry };
        },
      );

      await expect(
        runBasicAgentCommand({
          abortSignal: controller.signal,
        }),
      ).rejects.toThrow(error);

      expect(state.persistCliTurnTranscriptMock).toHaveBeenCalledOnce();
      expect(state.runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
      expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
      expect(compact).not.toHaveBeenCalled();
      expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
    },
  );

  it("rejects pre-aborted ACP admission with the original restart cause", async () => {
    setupAcpSession();
    const controller = new AbortController();
    const reason = createAgentRunRestartAbortError();
    controller.abort(reason);

    await expect(
      agentCommand({
        message: "hello",
        sessionKey: "agent:main:main",
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError", cause: reason });

    expect(state.acpRunTurnMock).not.toHaveBeenCalled();
    expect(state.emitAcpLifecycleStartMock).not.toHaveBeenCalled();
    expect(state.emitAcpLifecycleEndMock).not.toHaveBeenCalled();
    expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
  });

  it.each(["turn", "transcript"] as const)(
    "suppresses ACP delivery when restart begins during %s settlement",
    async (phase) => {
      setupAcpSession();
      const controller = new AbortController();
      if (phase === "turn") {
        state.acpRunTurnMock.mockImplementationOnce(async () => {
          controller.abort(createAgentRunRestartAbortError());
        });
      } else {
        state.persistAcpTurnTranscriptMock.mockImplementation(
          async (params: { sessionEntry?: unknown }) => {
            controller.abort(createAgentRunRestartAbortError());
            return { kind: "persisted", sessionEntry: params.sessionEntry };
          },
        );
      }

      await expect(
        agentCommand({
          message: "hello",
          sessionKey: "agent:main:main",
          abortSignal: controller.signal,
        }),
      ).rejects.toThrow("agent run aborted for restart");

      expect(state.acpRunTurnMock).toHaveBeenCalledOnce();
      expect(state.emitAcpLifecycleEndMock).not.toHaveBeenCalled();
      expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
      if (phase === "transcript") {
        expect(state.emitAcpLifecycleErrorMock).toHaveBeenCalledWith(
          expect.objectContaining({ runId: "session-1", sessionKey: "agent:main:main" }),
        );
        const lifecycleError = state.emitAcpLifecycleErrorMock.mock.calls[0]?.[0] as
          | { abortSignal?: AbortSignal }
          | undefined;
        expect(lifecycleError?.abortSignal?.aborted).toBe(true);
        expect(lifecycleError?.abortSignal?.reason).toBe(controller.signal.reason);
        expect(state.persistAcpTurnTranscriptMock).toHaveBeenCalledTimes(1);
        expect(state.buildAcpResultMock).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["ACP", "internal ACP", "normal"] as const)(
    "threads lifecycle ownership into %s delivery",
    async (runtime) => {
      if (runtime !== "normal") {
        setupAcpSession();
        await agentCommand({
          message: "hello",
          sessionKey: "agent:main:main",
          ...(runtime === "internal ACP" ? { sessionEffects: "internal" } : {}),
        });
        expect(state.registerAgentRunContextMock).toHaveBeenCalledWith(
          "session-1",
          expect.objectContaining(
            runtime === "internal ACP"
              ? {
                  sessionKey: "agent:main:main",
                  sessionId: "session-1",
                  isControlUiVisible: false,
                  projectSessionActive: false,
                }
              : { projectSessionActive: true },
          ),
        );
      } else {
        setupSuccessfulAttempt();
        setupStoredSession();
        await runBasicAgentCommand();
      }

      const deliveryParams = requireRecord(
        mockCallArg(state.deliverAgentCommandResultMock),
        "delivery params",
      );
      expect(deliveryParams.assertDeliveryCurrent).toBeTypeOf("function");
      (deliveryParams.assertDeliveryCurrent as () => void)();
      expect(state.assertLifecycleCurrentMock).toHaveBeenLastCalledWith("test-generation");
    },
  );

  it("persists structured transcript media for ACP turns", async () => {
    setupAcpSession();

    await agentCommand({
      message: "[media attached: media://inbound/image-1]",
      transcriptMessage: "",
      transcriptMedia: [{ path: "/media/inbound/image-1.png", contentType: "image/png" }],
      sessionKey: "agent:main:main",
    });

    expect(state.persistAcpTurnTranscriptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        transcriptBody: "",
        userInput: {
          text: "",
          media: [{ path: "/media/inbound/image-1.png", contentType: "image/png" }],
        },
      }),
    );
  });

  it("passes explicit timeout overrides into agent attempts", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(performance, "now").mockReturnValue(0);
    setupSuccessfulAttempt();

    await runBasicAgentCommand({
      timeout: "600",
    });

    expectAttempt({
      timeoutMs: 600_000,
      runTimeoutOverrideMs: 600_000,
    });
  });

  it.each(["spawn", "subagent", "interactive"] as const)(
    "clamps unsupported thinking only for a real subagent spawn (%s)",
    async (mode) => {
      const spawned = mode === "spawn";
      setupSuccessfulAttempt("anthropic", "claude-fable-5");
      state.isThinkingLevelSupportedMock.mockReturnValue(false);
      const store = spawned ? undefined : setupStoredSession({ thinkingLevel: "low" }).store;
      state.resolvedSessionKeyMock = spawned
        ? "agent:planner:subagent:00000000-0000-4000-8000-000000000000"
        : "agent:main:main";
      if (spawned) {
        state.resolveSupportedThinkingLevelMock.mockReturnValue("high");
      }
      const thinking = mode === "interactive" ? "ultra" : "xhigh";
      const command = agentCommand({
        message: "hello",
        ...(!spawned ? { to: "+1234567890" } : {}),
        thinking,
        ...(mode !== "interactive"
          ? { sessionKey: state.resolvedSessionKeyMock, lane: "subagent" }
          : {}),
      });
      if (spawned) {
        const result = await command;
        expect(state.resolveSupportedThinkingLevelMock).toHaveBeenCalled();
        expectAttempt({
          resolvedThinkLevel: "high",
        });
        expect(result?.meta.requestShaping).toEqual({
          thinking: "high",
          thinkingClamp:
            "Thinking level clamped to high for anthropic/claude-fable-5 (requested xhigh; preference retained).",
        });
        return;
      }

      await expect(command).rejects.toThrow(/is not supported/u);

      expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
      expect(store?.["agent:main:main"]?.thinkingLevel).toBe("low");
      expect(state.persistSessionEntryMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ entry: expect.objectContaining({ thinkingLevel: thinking }) }),
      );
    },
  );

  it.each([undefined, "medium"] as const)(
    "skips duplicate ingress touches while persisting thinking=%s",
    async (thinking) => {
      setupSuccessfulAttempt();
      setupStoredSession();

      await runBasicAgentCommand({ thinking, skipInitialSessionTouch: true });

      const writes = persistedEntries();
      if (thinking) {
        expect(
          writes.find((entry) => entry?.thinkingLevel === thinking)?.lastInteractionAt,
        ).toBeDefined();
      } else {
        expect(writes.filter((entry) => entry?.lastInteractionAt !== undefined)).toHaveLength(0);
      }
      expect(state.updateSessionStoreAfterAgentRunMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["current", "persisted", "legacy", "probe"] as const)(
    "resolves the channel model from %s context",
    async (source) => {
      const probe = source === "probe";
      setupSuccessfulAttempt("openai", "channel-model");
      state.runtimeConfigMock = createChannelModelRuntimeConfig(
        probe ? { additionalModels: { "anthropic/fallback-model": {} } } : {},
      );
      if (probe) {
        state.resolveAutoFallbackPrimaryProbeMock.mockReturnValue({
          provider: "openai",
          model: "channel-model",
          fallbackProvider: "anthropic",
          fallbackModel: "fallback-model",
        });
      }
      if (source !== "current") {
        state.sessionEntryMock = createCommandSessionFixture({
          channel: "discord",
          groupId: "channel-123",
          ...(source === "legacy"
            ? {
                providerOverride: "anthropic",
                modelOverride: "stale-fallback-model",
              }
            : {}),
          ...(probe
            ? {
                providerOverride: "anthropic",
                modelOverride: "fallback-model",
                modelOverrideSource: "auto",
                modelOverrideFallbackOriginProvider: "openai",
                modelOverrideFallbackOriginModel: "channel-model",
              }
            : {}),
        }).entry;
      }
      state.hasLegacyAutoFallbackWithoutOriginMock.mockReturnValue(source === "legacy");
      await runBasicAgentCommand(
        source === "current"
          ? { channel: "discord", groupId: "channel-123", to: "discord:channel:channel-123" }
          : source === "persisted"
            ? { channel: "internal", messageChannel: "internal", to: "internal" }
            : {},
      );

      if (probe) {
        expectRecordFields(mockCallArg(state.resolveAutoFallbackPrimaryProbeMock), {
          primaryProvider: "openai",
          primaryModel: "channel-model",
        });
      }
      if (source === "persisted") {
        expect(vi.mocked(resolveChannelModelOverride).mock.calls[0]?.[0]).toMatchObject({
          channel: "discord",
          groupId: "channel-123",
        });
      }
      expectFallbackModel("openai", "channel-model");
    },
  );

  it("uses a concurrent user override adopted during legacy fallback repair", async () => {
    setupSingleAttemptFallback();
    state.applyModelOverrideToSessionEntryMock.mockImplementation((params: unknown) => {
      const { entry } = params as { entry: SessionEntry };
      delete entry.providerOverride;
      delete entry.modelOverride;
      delete entry.modelOverrideSource;
      return { updated: true };
    });
    state.hasLegacyAutoFallbackWithoutOriginMock.mockImplementation(
      (entry: unknown) =>
        (entry as SessionEntry | undefined)?.modelOverride === "stale-fallback-model",
    );
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: "anthropic/default-model",
          models: {
            "anthropic/default-model": {},
            "anthropic/stale-fallback-model": {},
            "google/user-model": {},
          },
        },
      },
    };
    const sessionEntry = {
      sessionId: "session-1",
      updatedAt: 1,
      providerOverride: "anthropic",
      modelOverride: "stale-fallback-model",
      modelOverrideSource: "auto",
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
    } satisfies SessionEntry;
    state.sessionEntryMock = sessionEntry;
    state.sessionStoreMock = { "agent:main:main": sessionEntry };
    state.storePathMock = commandPaths.internalStore;
    state.persistSessionEntryMock.mockImplementation(async (...args: unknown[]) => {
      const params = args[0] as { entry?: SessionEntry };
      if (params.entry?.modelOverride === "stale-fallback-model") {
        return params.entry;
      }
      return {
        ...sessionEntry,
        updatedAt: 2,
        providerOverride: "google",
        modelOverride: "user-model",
        modelOverrideSource: "user",
      };
    });
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("google", "user-model"));

    await runBasicAgentCommand();

    expectFallbackModel("google", "user-model");
  });

  it("uses the accepted compaction identity for all post-run session persistence", async () => {
    setupSingleAttemptFallback();
    setupStoredSession();
    const rotatedEntry: SessionEntry = {
      sessionId: "rotated-session",
      sessionFile: "/tmp/rotated-session.jsonl",
      updatedAt: 2,
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
    };
    const cliResult = makeCliSuccessResult();
    const result = {
      ...cliResult,
      meta: {
        ...cliResult.meta,
        finalAssistantVisibleText: "ok",
        agentMeta: {
          ...cliResult.meta.agentMeta,
          sessionId: "native-thread-session",
          sessionFile: "/tmp/native-thread-session.jsonl",
        },
      },
    };
    state.runAgentAttemptMock.mockImplementationOnce(
      async (
        params: Parameters<typeof import("./command/attempt-execution.js").runAgentAttempt>[0],
      ) => {
        const target = expectDefined(params.sessionTarget, "accepted compaction target");
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 0,
          target: {
            ...target,
            sessionId: rotatedEntry.sessionId,
            lifecycleRevision: undefined,
            activeWriterRunId: undefined,
          },
        });
        return result;
      },
    );
    state.updateSessionStoreAfterAgentRunMock.mockImplementation(async () => {
      state.sessionStoreMock = { "agent:main:main": rotatedEntry };
    });
    state.persistCliTurnTranscriptMock.mockResolvedValue({
      kind: "persisted",
      sessionEntry: rotatedEntry,
    });
    state.runCliTurnCompactionLifecycleMock.mockResolvedValue(rotatedEntry);

    await runBasicAgentCommand();

    expectRecordFields(mockCallArg(state.updateSessionStoreAfterAgentRunMock), {
      sessionId: "rotated-session",
    });
    for (const mock of [
      state.persistCliTurnTranscriptMock,
      state.runCliTurnCompactionLifecycleMock,
    ]) {
      expectRecordFields(mockCallArg(mock), {
        sessionId: "rotated-session",
        sessionKey: "agent:main:main",
      });
    }
    expectRecordFields(mockCallArg(state.deliverAgentCommandResultMock), {
      expectedSessionIdForFreshDelivery: "rotated-session",
    });
  });

  it("repairs pending assistant transcript state before the next model attempt", async () => {
    setupSingleAttemptFallback();
    setupStoredSession({
      pendingTranscriptRepair: [{ id: "repair-1", text: "missing assistant", createdAt: 10 }],
    });
    state.runAgentAttemptMock.mockImplementation(async () => {
      expect(state.appendExactAssistantMessageMock).toHaveBeenCalledTimes(1);
      return makeSuccessResult("openai", "gpt-5.4");
    });

    await runBasicAgentCommand();

    expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "queues failed transcript writes only for owned finals (runtimeOwned=%s)",
    async (runtimeOwned) => {
      setupSingleAttemptFallback();
      setupStoredSession();
      const result = makeCliSuccessResult();
      if (runtimeOwned) {
        result.payloads = [
          setReplyPayloadMetadata({ text: "runtime-owned" }, { assistantTranscriptOwned: true }),
        ];
      }
      state.runAgentAttemptMock.mockResolvedValue(result);
      state.persistCliTurnTranscriptMock.mockRejectedValue(new Error("transcript unavailable"));

      await runBasicAgentCommand();

      if (runtimeOwned) {
        expect(findPersistedTranscriptRepair()).toBeUndefined();
      } else {
        expect(findPersistedTranscriptRepair()).toEqual([
          expect.objectContaining({ text: "ok", provider: "openai", model: "gpt-5.4" }),
        ]);
        expect(state.runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
      }
    },
  );

  it("does not duplicate unpersisted recorder-owned CLI input after completion", async () => {
    setupSingleAttemptFallback();
    setupStoredSession();
    state.runAgentAttemptMock.mockResolvedValue(makeCliSuccessResult());
    const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: { text: "hello", idempotencyKey: "canonical-user:user" },
      target: () => undefined,
    });

    await runBasicAgentCommand({ userTurnTranscriptRecorder });

    expect(mockCallArg(state.runAgentAttemptMock)).toMatchObject({ userTurnTranscriptRecorder });
    expect(mockCallArg(state.persistCliTurnTranscriptMock)).toMatchObject({ skipUserTurn: true });
  });

  it("revalidates immutable Ultra for each model fallback without persisting the remap", async () => {
    const { entry: sessionEntry } = setupStoredSession({ thinkingLevel: "ultra" });
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6-luna" },
          models: {
            "openai/gpt-5.6-luna": { agentRuntime: { id: "codex" } },
            "openai/gpt-5.6-sol": { agentRuntime: { id: "codex" } },
          },
        },
      },
    };
    state.isThinkingLevelSupportedMock.mockImplementation((args: unknown) => {
      const { model, level } = args as { model?: string; level?: string };
      return model !== "gpt-5.6-luna" || level !== "ultra";
    });
    state.resolveSupportedThinkingLevelMock.mockImplementation(
      ({ level, model }: { level?: string; model?: string }) =>
        model === "gpt-5.6-luna" && level === "ultra" ? "max" : level,
    );
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      await runInitialFallbackAttempt(params);
      const result = await runSubsequentFallbackAttempt(params, "openai", "gpt-5.6-sol", "unknown");
      return {
        result,
        provider: "openai",
        model: "gpt-5.6-sol",
        attempts: [],
      };
    });
    mockSuccessfulModelAttempts();

    await runBasicAgentCommand();

    expectAttempt({
      modelOverride: "gpt-5.6-luna",
      resolvedThinkLevel: "max",
    });
    expectRecordFields(mockCallArg(state.runAgentAttemptMock, 1), {
      modelOverride: "gpt-5.6-sol",
      resolvedThinkLevel: "ultra",
    });
    expect(state.resolveSupportedThinkingLevelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5.6-luna",
        level: "ultra",
        agentRuntime: "codex",
      }),
    );
    expect(sessionEntry.thinkingLevel).toBe("ultra");
    expect(state.persistSessionEntryMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({ thinkingLevel: "max" }),
      }),
    );
    expectRecordFields(mockCallArg(state.updateSessionStoreAfterAgentRunMock), {
      preserveRuntimeModel: true,
    });
  });

  it("recomputes a model-derived thinking default for each fallback candidate", async () => {
    const policyModule = await import("./model-visibility-policy.js");
    const { createModelVisibilityPolicyWithFallbacks } =
      await import("./model-selection-shared.js");
    vi.spyOn(policyModule, "createModelVisibilityPolicy").mockImplementation((params) =>
      createModelVisibilityPolicyWithFallbacks({ ...params, fallbackModels: [] }),
    );
    setupStoredSession();
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6-sol" },
          modelPolicy: { allow: ["openai/manual-only"] },
          models: {
            "openai/gpt-5.6-sol": {
              agentRuntime: { id: "codex" },
              params: { thinking: "off" },
            },
            "openai/gpt-5.6-terra": { agentRuntime: { id: "codex" } },
          },
        },
      },
    };
    state.resolveThinkingDefaultMock.mockImplementation((args: unknown) => {
      const { model, catalog } = args as {
        model?: string;
        catalog?: Array<{ provider: string; id: string; reasoning?: boolean }>;
      };
      if (model === "gpt-5.6-terra") {
        expect(catalog).toEqual([
          expect.objectContaining({
            provider: "openai",
            id: "gpt-5.6-terra",
            reasoning: true,
          }),
        ]);
        return "medium";
      }
      return "low";
    });
    state.loadProviderScopedThinkingCatalogMock.mockResolvedValue([
      {
        provider: "OpenAI",
        id: "gpt-5.6-terra",
        name: "GPT 5.6 Terra",
        reasoning: true,
      },
    ]);
    state.loadPreparedModelCatalogSnapshotMock.mockImplementation(async () => {
      await state.loadFullModelCatalogMock();
      return { entries: [], routeVariants: [] };
    });
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      await runInitialFallbackAttempt(params);
      const result = await runSubsequentFallbackAttempt(
        params,
        "openai",
        "gpt-5.6-terra",
        "unknown",
      );
      return {
        result,
        provider: "openai",
        model: "gpt-5.6-terra",
        attempts: [],
      };
    });
    mockSuccessfulModelAttempts();

    await runBasicAgentCommand();

    expectAttempt({
      modelOverride: "gpt-5.6-sol",
      resolvedThinkLevel: "off",
    });
    expectRecordFields(mockCallArg(state.runAgentAttemptMock, 1), {
      modelOverride: "gpt-5.6-terra",
      resolvedThinkLevel: "medium",
    });
    expect(state.loadProviderScopedThinkingCatalogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        config: state.runtimeConfigMock,
        provider: "openai",
        model: "gpt-5.6-terra",
        agentId: "default",
        workspaceDir: "/tmp/workspace",
      }),
    );
    expect(state.loadPreparedModelCatalogSnapshotMock).not.toHaveBeenCalled();
    expect(state.loadFullModelCatalogMock).not.toHaveBeenCalled();
  });

  it("keeps later provider capability metadata after hydrating a Codex primary", async () => {
    const nativeModel = {
      provider: "openai",
      id: "gpt-5.6-sol",
      name: "GPT 5.6 Sol",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["max", "ultra"] },
    };
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6-sol" },
          models: {
            "openai/gpt-5.6-sol": { agentRuntime: { id: "codex" } },
            "gmn/gpt-5.4": { agentRuntime: { id: "openclaw" } },
          },
        },
      },
    };
    state.loadManifestModelCatalogMock.mockReturnValue([
      { ...nativeModel, compat: { supportedReasoningEfforts: ["max"] } },
      {
        provider: "gmn",
        id: "gpt-5.4",
        name: "GPT 5.4 via GMN",
        reasoning: true,
        compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
      },
    ]);
    state.loadProviderScopedThinkingCatalogMock.mockImplementation(async (params: unknown) => {
      const { provider } = params as { provider?: string };
      return provider === "openai" ? [structuredClone(nativeModel)] : [];
    });
    state.resolveThinkingDefaultMock.mockImplementation((args: unknown) => {
      const { provider, catalog } = args as {
        provider?: string;
        catalog?: Array<{ provider: string; id: string }>;
      };
      if (provider === "gmn") {
        expect(catalog).toContainEqual(expect.objectContaining({ provider: "gmn", id: "gpt-5.4" }));
        return "xhigh";
      }
      return "ultra";
    });
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      await runInitialFallbackAttempt(params);
      const result = await runSubsequentFallbackAttempt(params, "gmn", "gpt-5.4", "unknown");
      return { result, provider: "gmn", model: "gpt-5.4", attempts: [] };
    });
    mockSuccessfulModelAttempts();

    await runBasicAgentCommand();

    expectAttempt({
      modelOverride: "gpt-5.6-sol",
      resolvedThinkLevel: "ultra",
    });
    expectRecordFields(mockCallArg(state.runAgentAttemptMock, 1), {
      providerOverride: "gmn",
      modelOverride: "gpt-5.4",
      resolvedThinkLevel: "xhigh",
    });
    expect(state.loadProviderScopedThinkingCatalogMock.mock.calls.map(([scope]) => scope)).toEqual([
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5.6-sol",
        agentRuntime: "codex",
      }),
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5.6-sol",
        agentRuntime: "codex",
      }),
      expect.objectContaining({
        provider: "gmn",
        model: "gpt-5.4",
        agentRuntime: "openclaw",
      }),
    ]);
  });

  registerAgentCommandRecoveryCases(getAgentCommandRecoveryFixture);

  it("stores and delivers with the prepared canonical current-run target", async () => {
    await withStoredAgentCommandRecoverySession(getAgentCommandRecoveryFixture(), async (scope) => {
      setupSuccessfulAttempt();
      state.deliverAgentCommandResultMock.mockResolvedValue({ deliverySucceeded: false });
      state.resolveAgentDeliveryPlanWithSessionRouteMock.mockResolvedValueOnce({
        baseDelivery: {},
        resolvedChannel: "discord",
        resolvedTo: "channel:1524410080953634829",
        resolvedAccountId: "main",
        deliveryTargetMode: "explicit",
      });

      await runDiscordDelivery({ to: "channel:general" });

      const entry = expectDefined(
        sessionAccessor.loadSessionEntry(scope),
        "current delivery session",
      );
      const pendingDelivery = expectDefined(
        entry.pendingFinalDelivery,
        "prepared delivery receipt",
      );
      expect(pendingDelivery).toMatchObject({
        kind: "transport-only",
        intentId: expect.any(String),
        deliveries: [{ id: expect.any(String), state: "prepared" }],
        context: {
          channel: "discord",
          to: "channel:1524410080953634829",
          accountId: "main",
        },
      });
      expect(pendingDelivery).not.toHaveProperty("text");
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledWith(
        expect.objectContaining({
          payloads: [{ text: "ok" }],
          opts: expect.objectContaining({
            replyChannel: "discord",
            replyTo: "channel:1524410080953634829",
            replyAccountId: "main",
            deliveryTargetMode: "explicit",
          }),
        }),
      );
      const deliveredPayload = expectDefined(
        state.deliverAgentCommandResultMock.mock.calls[0]?.[0]?.payloads?.[0],
        "delivered payload",
      );
      expect(
        getReplyPayloadMetadata(deliveredPayload)?.pendingFinalDeliveryCompletion,
      ).toMatchObject({
        deliveryId: expectDefined(pendingDelivery.deliveries?.[0], "prepared delivery").id,
        intentId: pendingDelivery.intentId,
        sessionId: entry.sessionId,
        sessionKey: scope.sessionKey,
        storePath: scope.storePath,
      });
    });
  });

  it("rejects a strict delivery target before the model run", async () => {
    setupSingleAttemptFallback();
    const targetError = new Error('Unknown Discord target "channel:missing"');
    state.resolveAgentDeliveryPlanWithSessionRouteMock.mockResolvedValueOnce({
      baseDelivery: {},
      resolvedChannel: "discord",
      resolvedTo: "channel:missing",
      deliveryTargetMode: "explicit",
      targetResolutionError: targetError,
    });

    await expect(
      agentCommand({
        message: "hello",
        channel: "discord",
        to: "channel:missing",
        deliver: true,
      }),
    ).rejects.toBe(targetError);

    expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
    expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("empty-run marker custody (owned=%s)", async (owned) => {
    setupSingleAttemptFallback();
    state.runAgentAttemptMock.mockResolvedValue(makeEmptyResult("openai", "gpt-5.4"));
    const pending: NonNullable<SessionEntry["pendingFinalDelivery"]> = {
      kind: "transport-only",
      createdAt: 2,
      context: { channel: "tui" },
      intentId: "intent-1",
      ...(owned ? { deliveries: [{ id: "delivery-1", state: "queued" as const }] } : {}),
    };
    setupBareStoredSession({ pendingFinalDelivery: pending });
    await agentCommand({
      message: "hello",
      channel: "whatsapp",
      to: "+1234567890",
      deliver: true,
    });

    expect(state.persistSessionEntryMock.mock.lastCall?.[0]).toMatchObject({
      entry: { pendingFinalDelivery: owned ? pending : undefined },
    });
  });

  it("keeps internal session-effect CLI runs out of visible session state", async () => {
    setupSingleAttemptFallback();
    const { entry: visibleEntry, store: sessionStore } = setupStoredSession(
      {
        sessionFile: "/tmp/session.jsonl",
        providerOverride: "anthropic",
        modelOverride: "claude",
        modelOverrideSource: "user",
        skillsSnapshot: { prompt: "visible", skills: [{ name: "existing" }], version: 1 },
      },
      commandPaths.internalStore,
    );
    state.loadSessionEntryMock.mockReturnValue(visibleEntry);
    const attemptCalls: Array<{ sessionFile?: string; sessionEntry?: SessionEntry }> = [];
    state.runAgentAttemptMock.mockImplementation(async (params) => {
      attemptCalls.push(params as { sessionFile?: string; sessionEntry?: SessionEntry });
      return makeSuccessResult("openai", "gpt-5.4");
    });

    await runBasicAgentCommand({
      message: "internal resume",
      sessionEffects: "internal",
      suppressPromptPersistence: true,
    });

    expect(attemptCalls).toHaveLength(1);
    expect(attemptCalls[0]?.sessionFile).toBe(
      `sqlite:default:internal-session:${commandPaths.internalStore}`,
    );
    expect(attemptCalls[0]?.sessionEntry).toStrictEqual(visibleEntry);
    expect(state.createTrajectoryRuntimeRecorderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionFile: `sqlite:default:internal-session:${commandPaths.internalStore}`,
      }),
    );
    expect(state.persistSessionEntryMock).not.toHaveBeenCalled();
    expect(state.updateSessionStoreAfterAgentRunMock).not.toHaveBeenCalled();
    expect(sessionStore["agent:main:main"]).toBe(visibleEntry);
    expect(state.registerAgentRunContextMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        sessionKey: "agent:main:main",
        sessionId: "session-1",
        isControlUiVisible: false,
      }),
    );
    expect(state.applySessionEntryLifecycleMutationMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "rejects session-id-resolved model runs for harness-owned sessions",
      sessionKey: "agent:main:harness:codex:supervision:native-thread",
    },
    {
      name: "rejects one-shot model runs for locked harness sessions with ordinary keys",
      sessionKey: "agent:main:plugin-owned",
    },
  ])("$name", async ({ sessionKey }) => {
    state.resolvedSessionKeyMock = sessionKey;
    state.sessionEntryMock = createCommandSessionEntry({
      agentHarnessId: "codex",
      modelSelectionLocked: true,
    });

    await expect(
      agentCommand({
        message: "probe",
        sessionId: "session-1",
        modelRun: true,
        promptMode: "none",
        sessionEffects: "internal",
      }),
    ).rejects.toThrow("Agent harness-owned sessions cannot be used for one-shot model runs.");
    expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
  });

  it("rejects a locked harness row with the wrong owner before transcript or model work", async () => {
    state.resolvedSessionKeyMock = "agent:main:harness:codex:supervision:native-thread";
    state.sessionEntryMock = {
      agentHarnessId: "other",
      modelSelectionLocked: true,
      sessionId: "session-1",
      sessionFile: "/tmp/native-session.jsonl",
      updatedAt: 1,
    };

    await expect(agentCommand({ message: "continue", sessionId: "session-1" })).rejects.toThrow(
      "Session key namespace is reserved for agent harness-owned sessions.",
    );
    expect(state.prepareInternalSessionEffectsSessionMock).not.toHaveBeenCalled();
    expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
  });

  it("removes the one-shot internal model-run SQLite session after success", async () => {
    setupSingleAttemptFallback();
    const onSessionIdChanged = vi.fn();
    const result = makeSuccessResult("openai", "gpt-5.4");
    state.runAgentAttemptMock.mockImplementationOnce(
      async (
        params: Parameters<typeof import("./command/attempt-execution.js").runAgentAttempt>[0],
      ) => {
        const target = expectDefined(params.sessionTarget, "internal model-run target");
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 0,
          target: {
            ...target,
            sessionId: "rotated-model-run-session",
            lifecycleRevision: undefined,
            activeWriterRunId: undefined,
          },
        });
        return {
          ...result,
          meta: {
            ...result.meta,
            executionTrace: {
              runner: "embedded",
              fallbackUsed: false,
              winnerProvider: "openai",
              winnerModel: "gpt-5.4",
            },
            finalAssistantVisibleText: "ok",
            agentMeta: {
              provider: "openai",
              model: "gpt-5.4",
              sessionId: "rotated-model-run-session",
              sessionFile: `sqlite:default:rotated-model-run-session:${commandPaths.internalStore}`,
            },
          },
        };
      },
    );

    const cleanupStarted = createDeferred();
    const releaseCleanup = createDeferred();
    state.applySessionEntryLifecycleMutationMock.mockImplementationOnce(async () => {
      cleanupStarted.resolve();
      await releaseCleanup.promise;
    });
    let settled = false;
    const pending = runInternalModelCommand("model-run-success", onSessionIdChanged).finally(() => {
      settled = true;
    });
    try {
      await Promise.race([cleanupStarted.promise, pending]);
      expect(settled).toBe(false);
    } finally {
      releaseCleanup.resolve();
      await pending;
    }

    expect(state.createTrajectoryRuntimeRecorderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionFile: `sqlite:default:internal-session:${commandPaths.internalStore}`,
      }),
    );
    expect(state.persistCliTurnTranscriptMock).not.toHaveBeenCalled();
    expect(state.applySessionEntryLifecycleMutationMock).toHaveBeenCalledWith({
      agentId: "default",
      storePath: commandPaths.internalStore,
      env: expect.objectContaining({ OPENCLAW_STATE_DIR: expect.any(String) }),
      removals: [
        {
          sessionKey: "agent:default:internal-session-effects:run",
          expectedSessionId: "rotated-model-run-session",
          archiveRemovedTranscript: false,
        },
      ],
      skipMaintenance: true,
    });
    const deliveryOrder = state.deliverAgentCommandResultMock.mock.invocationCallOrder[0] ?? 0;
    const cleanupOrder =
      state.applySessionEntryLifecycleMutationMock.mock.invocationCallOrder[0] ?? 0;
    expect(deliveryOrder).toBeLessThan(cleanupOrder);
    expect(onSessionIdChanged).not.toHaveBeenCalled();
  });

  it.each(["prepare", "cleanup"] as const)(
    "settles internal model runs despite %s failure",
    async (phase) => {
      state.storePathMock = commandPaths.internalStore;
      state.loadSessionEntryMock.mockReturnValue({ sessionId: "session-1", updatedAt: 1 });
      const runId = `model-run-${phase}-failure`;
      if (phase === "prepare") {
        state.prepareInternalSessionEffectsSessionMock.mockRejectedValueOnce(
          new Error("session preparation failed"),
        );
        await expect(runInternalModelCommand(runId)).rejects.toThrow("session preparation failed");
        const target = resolveInternalSessionEffectsIdentity({ agentId: "default", runId });
        expect(state.applySessionEntryLifecycleMutationMock).toHaveBeenCalledWith({
          agentId: "default",
          storePath: commandPaths.internalStore,
          env: expect.objectContaining({ OPENCLAW_STATE_DIR: expect.any(String) }),
          removals: [
            {
              sessionKey: target.sessionKey,
              expectedSessionId: target.sessionId,
              archiveRemovedTranscript: false,
            },
          ],
          skipMaintenance: true,
        });
      } else {
        setupSuccessfulAttempt();
        state.applySessionEntryLifecycleMutationMock.mockRejectedValue(
          new Error("database is locked"),
        );
        await expect(runInternalModelCommand(runId)).resolves.toMatchObject({
          payloads: [{ text: "ok" }],
        });
        expect(state.applySessionEntryLifecycleMutationMock).toHaveBeenCalled();
      }
    },
  );

  it("retains automatic-primary thinking metadata outside the manual allowlist", async () => {
    const policyModule = await import("./model-visibility-policy.js");
    const { createModelVisibilityPolicyWithFallbacks } =
      await import("./model-selection-shared.js");
    vi.spyOn(policyModule, "createModelVisibilityPolicy").mockImplementation((params) =>
      createModelVisibilityPolicyWithFallbacks({ ...params, fallbackModels: [] }),
    );
    state.runtimeConfigMock = createConfiguredModelCompatRuntimeConfig(true, true);
    setupSuccessfulAttempt("gmn", "gpt-5.4");

    await runBasicAgentCommand({ thinking: "xhigh" });

    const thinkingArgs = requireRecord(
      mockCallArg(state.isThinkingLevelSupportedMock),
      "thinking args",
    );
    expect([thinkingArgs.provider, thinkingArgs.model]).toEqual(["gmn", "gpt-5.4"]);
    expect(thinkingArgs.level).toBe("xhigh");
    const catalog = requireArray(thinkingArgs.catalog, "thinking catalog");
    const supportedReasoningEfforts = ["low", "medium", "high", "xhigh"];
    expectRecordFields(catalog[0], {
      provider: "gmn",
      id: "gpt-5.4",
      compat: expect.objectContaining({ supportedReasoningEfforts }),
    });
  });

  it("resolves explicit model aliases before thinking validation", async () => {
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.4" },
          models: {
            "openai/*": {},
            "codex/gpt-5.5": {
              alias: "code",
            },
          },
        },
      },
      models: {
        providers: {
          codex: {
            models: [
              {
                id: "gpt-5.5",
                name: "GPT 5.5 Codex",
                reasoning: true,
                compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
              },
            ],
          },
        },
      },
    };
    state.loadManifestModelCatalogMock.mockReturnValue([]);
    setupSingleAttemptFallback();
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("codex", "gpt-5.5"));

    await runBasicAgentCommand({
      model: "code",
      thinking: "xhigh",
      allowModelOverride: true,
    });

    expectFallbackModel("codex", "gpt-5.5");
    expectRecordFields(mockCallArg(state.isThinkingLevelSupportedMock), {
      provider: "codex",
      model: "gpt-5.5",
      level: "xhigh",
    });
  });

  it("keeps a legacy auto-fallback route ahead of a colliding model alias", async () => {
    state.runtimeConfigMock = createLegacyAutoFallbackAliasCollisionConfig();
    const sessionEntry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
      providerOverride: "cloudflare-ai-gateway",
      modelOverride: "gemini-2.5-flash-lite",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude",
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
    };
    state.sessionEntryMock = sessionEntry;
    state.sessionStoreMock = { "agent:main:main": sessionEntry };
    setupSuccessfulAttempt("cloudflare-ai-gateway", "gemini-2.5-flash-lite");

    await runBasicAgentCommand();

    expectRecordFields(mockCallArg(state.runWithModelFallbackMock), {
      provider: "cloudflare-ai-gateway",
      model: "gemini-2.5-flash-lite",
      requestedRouteResolution: "resolved",
    });
  });

  it("records and publishes a run-scoped fallback step", async () => {
    const step: ModelFallbackStepFields = {
      fallbackStepType: "fallback_step",
      fallbackStepFromModel: "fixture-primary/primary-model",
      fallbackStepToModel: "fixture-fallback/fallback-model",
      fallbackStepFromFailureReason: "overloaded",
      fallbackStepChainPosition: 1,
      fallbackStepFinalOutcome: "next_fallback",
    };
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      await params.onFallbackStep?.(step);
      const result = await runInitialFallbackAttempt(params);
      return {
        result,
        provider: params.provider,
        model: params.model,
        attempts: [],
      };
    });
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("openai", "gpt-5.4"));

    await runBasicAgentCommand({ runId: "run-fallback-step" });

    expect(state.trajectoryRecordEventMock).toHaveBeenCalledTimes(1);
    expect(mockCallArg(state.trajectoryRecordEventMock, 0, 0)).toBe("model.fallback_step");
    expect(mockCallArg(state.trajectoryRecordEventMock, 0, 1)).toEqual(step);
    const fallbackEvents = state.emitAgentEventMock.mock.calls
      .map(([event]) => requireRecord(event, "agent event"))
      .filter((event) => requireRecord(event.data, "agent event data").phase === "fallback_step");
    expect(fallbackEvents).toEqual([
      {
        runId: "run-fallback-step",
        lifecycleGeneration: "test-generation",
        sessionKey: "agent:main:main",
        stream: "lifecycle",
        data: { phase: "fallback_step", ...step },
      },
    ]);
    expect(state.trajectoryFlushMock).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("preserves empty transcript text with media=%s", async (hasMedia) => {
    setupSuccessfulAttempt();

    await runBasicAgentCommand({
      message: hasMedia ? "[media attached: media://inbound/image-1]" : "synthetic announce prompt",
      transcriptMessage: "",
      ...(hasMedia
        ? {
            transcriptMedia: [{ path: "/media/inbound/image-1.png", contentType: "image/png" }],
            images: [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }],
          }
        : {}),
    });

    const attempt = mockCallArg(state.runAgentAttemptMock) as {
      suppressPromptPersistenceOnRetry?: boolean;
      userTurnTranscriptRecorder?: { message?: unknown };
    };
    expect(attempt.suppressPromptPersistenceOnRetry).toBe(!hasMedia);
    if (hasMedia) {
      expect(attempt.userTurnTranscriptRecorder?.message).toMatchObject({
        role: "user",
        content: "",
        __openclaw: {
          media: [
            expect.objectContaining({
              path: "/media/inbound/image-1.png",
              contentType: "image/png",
            }),
          ],
        },
      });
    } else {
      expect(attempt.userTurnTranscriptRecorder?.message).toBeUndefined();
    }
  });

  it.each(["caller", "active-run"] as const)(
    "marks lifecycle errors aborted for %s cancellation",
    async (source) => {
      const controller = new AbortController();
      const direct = source === "active-run";
      if (direct) {
        state.runWithModelFallbackMock.mockRejectedValueOnce(createAgentRunDirectAbortError("rpc"));
      } else {
        state.runWithModelFallbackMock.mockImplementationOnce(async () => {
          controller.abort();
          throw new Error("request aborted");
        });
      }

      await expect(
        runBasicAgentCommand(direct ? {} : { abortSignal: controller.signal }),
      ).rejects.toThrow(direct ? "agent run aborted" : "request aborted");

      expectLifecycleError({ aborted: true, ...(direct ? { stopReason: "aborted" } : {}) });
    },
  );

  it.for([
    ["Stop", () => new Error("QA stopped the run")],
    ["restart", createAgentRunRestartAbortError],
  ] as const)(
    "preserves the controller %s reason through command interruption",
    async ([_source, createReason], { signal: testSignal }) => {
      setupStoredSession();
      setupAcpSession();
      const cleanup = new AbortController();
      const entered = createDeferred();
      let commandSignal: AbortSignal | undefined;
      state.acpRunTurnMock.mockImplementation(async (params: unknown) => {
        const signal = expectDefined(
          (params as { signal?: AbortSignal }).signal,
          "agent command abort signal",
        );
        commandSignal = signal;
        entered.resolve();
        signal.throwIfAborted();
        return await rejectOnNextAbort(signal, "Agent command aborted without an Error reason");
      });
      const reason = createReason();
      const command = agentCommand({
        message: "hello",
        sessionKey: "agent:main:main",
        abortSignal: cleanup.signal,
      });
      const rejection = command.catch((error: unknown) => error);
      let interruption: ReturnType<typeof startSessionControllerInterruption> | undefined;
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            command,
            "ACP command never reached its runtime",
          ),
          testSignal,
        );
        interruption = startSessionControllerInterruption({
          scope: commandPaths.sessions,
          agentId: "default",
          identities: ["agent:main:main", "session-1"],
          reason,
        });
        expect(commandSignal?.reason).toBe(reason);
        expect(await withinTest(rejection, testSignal)).toBe(reason);
      } finally {
        cleanup.abort(new Error("Command interruption fixture cleanup"));
        await Promise.allSettled([command, interruption?.released]);
      }
    },
  );

  it.each([
    { selection: "probe", written: true },
    { selection: "probe", written: false },
    { selection: "saved", written: true },
    { selection: "alias", written: true },
  ])(
    "settles $selection recovery on the first visible primary command (written=$written)",
    async ({ selection, written }) => {
      const notice = {
        kind: "active" as const,
        selectedModel: "anthropic/claude",
        activeModel: "openai/claude",
      };
      const key = "agent:main:main";
      const saved = {
        providerOverride: "anthropic",
        modelOverride: selection === "alias" ? "work" : "claude",
        modelOverrideSource: "user" as const,
      };
      const { store } = setupStoredSession({
        modelProvider: "openai",
        model: "claude",
        fallbackNotice: notice,
        ...(selection !== "probe"
          ? saved
          : {
              providerOverride: "openai",
              modelOverride: "claude",
              modelOverrideSource: "auto",
              modelOverrideFallbackOriginProvider: "anthropic",
              modelOverrideFallbackOriginModel: "claude",
            }),
      });
      state.runtimeConfigMock = { agents: { defaults: { model: notice.selectedModel } } };
      if (selection === "alias") {
        const policy = await import("./model-visibility-policy.js");
        const { createModelVisibilityPolicyWithFallbacks } =
          await import("./model-selection-shared.js");
        vi.spyOn(policy, "createModelVisibilityPolicy").mockImplementation((params) =>
          createModelVisibilityPolicyWithFallbacks({ ...params, fallbackModels: [] }),
        );
        state.runtimeConfigMock = {
          agents: {
            defaults: {
              model: "anthropic/other",
              models: { "anthropic/*": {}, "anthropic/claude": { alias: "work" } },
            },
          },
        };
      }
      if (selection === "probe") {
        state.resolveAutoFallbackPrimaryProbeMock.mockReturnValueOnce({
          provider: "anthropic",
          model: "claude",
          fallbackProvider: "openai",
          fallbackModel: "claude",
        });
      }
      const writer = vi
        .spyOn(
          await import("./embedded-agent-runner/model-fallback-transcript.js"),
          "persistModelFallbackTranscriptNotice",
        )
        .mockResolvedValueOnce(written)
        .mockResolvedValue(true);
      state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => ({
        outcome: "completed",
        result: await runInitialFallbackAttempt(params),
        provider: params.provider,
        model: params.model,
        attempts: [],
      }));
      const reply = makeSuccessResult("anthropic", "claude");
      state.runAgentAttemptMock
        .mockResolvedValueOnce({
          payloads: [],
          meta: { ...reply.meta, terminalReply: { disposition: "silent" } },
        })
        .mockResolvedValue(reply);
      await runBasicAgentCommand();
      expectFallbackModel("anthropic", "claude");
      if (selection === "probe") {
        expect(store[key]?.modelOverride).toBeUndefined();
      } else {
        expect(store[key]).toMatchObject(saved);
      }
      expect(store[key]?.fallbackNotice).toEqual(notice);
      expect(writer).not.toHaveBeenCalled();
      state.sessionEntryMock = store[key];
      await runBasicAgentCommand();
      expect(writer).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({
          restored: true,
          from: notice.activeModel,
          to: notice.selectedModel,
        }),
        expect.any(Function),
      );
      expect(store[key]?.fallbackNotice).toEqual(written ? undefined : notice);
      if (selection !== "probe") {
        expect(store[key]).toMatchObject(saved);
      }
      expect(state.updateSessionStoreAfterAgentRunMock).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          preserveRuntimeModel: true,
          preserveUserFacingSessionModelState: false,
        }),
      );
      expect(state.updateSessionStoreAfterAgentRunMock).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ preserveRuntimeModel: false }),
      );
      state.sessionEntryMock = store[key];
      await runBasicAgentCommand();
      expect(writer).toHaveBeenCalledTimes(written ? 1 : 2);
      expect(store[key]?.fallbackNotice).toBeUndefined();
    },
  );

  it("preserves the displayed backup through a quiet Access retry", async () => {
    const notice = {
      kind: "active" as const,
      selectedModel: "openai/gpt-4.1-mini",
      activeModel: "anthropic/claude",
    };
    const { store } = setupStoredSession({
      modelProvider: "anthropic",
      model: "claude",
      fallbackNotice: notice,
    });
    state.runtimeConfigMock = {
      agents: {
        defaults: {
          model: notice.selectedModel,
          embeddedAgent: { cyberFailover: { mode: "auto" } },
        },
      },
    };
    const { runWithModelFallback } = await vi.importActual<
      typeof import("./model-fallback-runner.js")
    >("./model-fallback-runner.js");
    state.runWithModelFallbackMock.mockImplementation(runWithModelFallback);
    const reply = makeSuccessResult("openai", "gpt-4.1-mini");
    state.runAgentAttemptMock
      .mockResolvedValueOnce({
        payloads: [{ text: "policy refusal", isError: true }],
        meta: {
          ...reply.meta,
          agentMeta: {
            ...reply.meta.agentMeta,
            agentHarnessId: "openclaw",
            providerRefusal: { provider: "openai", category: "cyber" },
          },
        },
      })
      .mockResolvedValueOnce({
        payloads: [],
        meta: { ...reply.meta, terminalReply: { disposition: "silent" } },
      });
    await runBasicAgentCommand();
    expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(2);
    expect(store["agent:main:main"]?.fallbackNotice).toEqual(notice);
    expect(mockCallArg(state.updateSessionStoreAfterAgentRunMock)).toMatchObject({
      result: { meta: { executionTrace: { providerPolicyRetry: { category: "cyber" } } } },
      preserveRuntimeModel: true,
      preserveUserFacingSessionModelState: false,
    });
  });

  it("does not persist a user live switch as an auto fallback probe result", async () => {
    setupStoredSession(
      {
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "claude",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "anthropic",
        modelOverrideFallbackOriginModel: "claude",
      },
      commandPaths.internalStore,
    );
    setupModelSwitchRetry({
      provider: "openai",
      model: "gpt-5.4",
      authProfileId: "openai:primary",
      authProfileIdSource: "user",
    });
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("openai", "gpt-5.4"));

    await runBasicAgentCommand();

    const autoPinnedSwitchWrites = persistedEntries().filter(
      (entry) =>
        entry?.providerOverride === "openai" &&
        entry?.modelOverride === "gpt-5.4" &&
        entry?.modelOverrideSource === "auto" &&
        entry?.modelOverrideFallbackOriginProvider === "anthropic",
    );
    expect(autoPinnedSwitchWrites).toHaveLength(0);
    expectRecordFields(mockCallArg(state.updateSessionStoreAfterAgentRunMock), {
      fallbackProvider: "openai",
      fallbackModel: "gpt-5.4",
    });
  });

  it.each(["user-switch", "locked"] as const)(
    "does not overwrite a concurrent %s after a primary probe",
    async (change) => {
      const selection = {
        providerOverride: "openai",
        modelOverride: "claude",
        modelOverrideSource: "auto" as const,
        modelOverrideFallbackOriginProvider: "anthropic",
        modelOverrideFallbackOriginModel: "claude",
        authProfileOverride: "openai:fallback",
        authProfileOverrideSource: "auto" as const,
      };
      const { store } = setupStoredSession(
        { updatedAt: Date.now(), ...selection },
        commandPaths.internalStore,
      );
      const locked = change === "locked";
      if (locked) {
        state.resolveAutoFallbackPrimaryProbeMock.mockReturnValue({
          provider: "anthropic",
          model: "claude",
          fallbackProvider: "openai",
          fallbackModel: "claude",
        });
      }
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => {
          if (locked) {
            state.persistSessionEntryMock.mockClear();
          }
          const result = locked
            ? await runSubsequentFallbackAttempt(params, "openai", "claude", "unknown")
            : await runInitialFallbackAttempt(params);
          if (locked) {
            expectDefined(store["agent:main:main"], "probe session").modelSelectionLocked = true;
            state.isModelSelectionLockedMock.mockReturnValue(true);
          } else {
            store["agent:main:main"] = createCommandSessionFixture({
              updatedAt: Date.now(),
              providerOverride: "google",
              modelOverride: "gemini-3-pro",
              modelOverrideSource: "user",
            }).entry;
          }
          return {
            result,
            provider: locked ? "openai" : params.provider,
            model: locked ? "claude" : params.model,
            attempts: [],
          };
        },
      );
      state.runAgentAttemptMock.mockResolvedValue(
        makeSuccessResult(locked ? "openai" : "anthropic", "claude"),
      );

      await runBasicAgentCommand();

      if (locked) {
        expectAttempt({
          authProfileProvider: "openai",
          sessionEntry: expect.objectContaining({ authProfileOverride: "openai:fallback" }),
        });
        const lockedSelection = { ...selection, modelSelectionLocked: true };
        for (const [params] of state.persistSessionEntryMock.mock.calls) {
          expectRecordFields(requireRecord(params, "post-probe write").entry, lockedSelection);
        }
        expectRecordFields(store["agent:main:main"], lockedSelection);
      } else {
        expectRecordFields(store["agent:main:main"], {
          providerOverride: "google",
          modelOverride: "gemini-3-pro",
          modelOverrideSource: "user",
        });
      }
    },
  );

  it.each([
    { source: "user" as const, profileProvider: "openai", preserve: true },
    { source: "auto" as const, profileProvider: "openai", preserve: false },
    { source: "user" as const, profileProvider: "anthropic", preserve: false },
  ])(
    "handles removed $source $profileProvider selections without replacing explicit same-provider intent",
    async ({ source, profileProvider, preserve }) => {
      const profileId = `${profileProvider}:selected`;
      state.sessionEntryMock = createCommandSessionEntry({
        sessionId: "session-1",
        updatedAt: Date.now(),
        providerOverride: "openai",
        modelOverride: "gpt-future",
        authProfileOverride: profileId,
        authProfileOverrideSource: source,
        skillsSnapshot: { prompt: "", skills: [], version: 0 },
      });
      state.runtimeConfigMock = {
        agents: { defaults: { models: { "openai/gpt-future": {} } } },
      };
      setupSingleAttemptFallback();
      state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("openai", "gpt-future"));
      state.authProfileStoreMock = {
        profiles: { [profileId]: { type: "api_key", provider: profileProvider, key: "synthetic" } },
      };
      await runBasicAgentCommand();
      if (profileProvider === "openai") {
        expect(state.clearSessionAuthProfileOverrideMock).not.toHaveBeenCalled();
      }
      state.clearSessionAuthProfileOverrideMock.mockClear();
      state.authProfileStoreMock = { profiles: {} };

      await runBasicAgentCommand();

      expect(state.clearSessionAuthProfileOverrideMock).toHaveBeenCalledTimes(preserve ? 0 : 1);
      const { ensureAuthProfileStoreAsync } = await import("./auth-profiles/store-runtime.js");
      expect(ensureAuthProfileStoreAsync).toHaveBeenCalledWith(
        "/tmp/agent",
        expect.objectContaining({ profileId, allowKeychainPrompt: false }),
      );
    },
  );

  it("classifies empty embedded run results before model fallback accepts them", async () => {
    let observedClassification: unknown;
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => {
      const primaryResult = await runInitialFallbackAttempt(params);
      observedClassification = await params.classifyResult?.({
        provider: params.provider,
        model: params.model,
        result: primaryResult,
        attempt: 1,
        total: 2,
      });
      const fallbackResult = await runSubsequentFallbackAttempt(
        params,
        "openai",
        "gpt-5.4",
        "format",
      );
      return {
        result: fallbackResult,
        provider: "openai",
        model: "gpt-5.4",
        attempts: [
          {
            provider: params.provider,
            model: params.model,
            error: "empty result",
            reason: "format",
            code: "empty_result",
          },
        ],
      };
    });
    state.runAgentAttemptMock
      .mockResolvedValueOnce(makeEmptyResult("anthropic", "claude"))
      .mockResolvedValueOnce(makeSuccessResult("openai", "gpt-5.4"));

    await runBasicAgentCommand();

    expectRecordFields(observedClassification, {
      reason: "format",
      code: "empty_result",
    });
    expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(2);
    expectRecordFields(mockCallArg(state.runAgentAttemptMock, 1), {
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      isFallbackRetry: true,
    });
    const deliveryParams = requireRecord(
      mockCallArg(state.deliverAgentCommandResultMock),
      "delivery params",
    );
    const result = requireRecord(deliveryParams.result, "delivery result");
    const meta = requireRecord(result.meta, "delivery result meta");
    const agentMeta = requireRecord(meta.agentMeta, "delivery agent meta");
    const fallbackAttempts = requireArray(agentMeta.fallbackAttempts, "fallback attempts");
    expectRecordFields(fallbackAttempts[0], {
      provider: "anthropic",
      model: "claude",
      reason: "format",
    });
  });

  it("does not carry an earlier provider error observation into a CLI startup failure", async () => {
    const primaryFailure = new FailoverError("Primary provider failed", {
      reason: "server_error",
      provider: "anthropic",
      model: "claude",
    });
    const startupFailure = new Error("CLI process failed before starting");
    state.runWithModelFallbackMock.mockImplementationOnce(async (params: FallbackRunnerParams) => {
      await expect(runInitialFallbackAttempt(params)).rejects.toBe(primaryFailure);
      return await runSubsequentFallbackAttempt(params, "claude-cli", "claude", "server_error");
    });
    state.runAgentAttemptMock
      .mockImplementationOnce(
        async (
          params: Parameters<typeof import("./command/attempt-execution.js").runAgentAttempt>[0],
        ) => {
          await params.onAgentEvent({
            stream: "lifecycle",
            data: {
              phase: "finishing",
              error: primaryFailure.message,
              errorObservation: {
                provider: "anthropic",
                model: "claude",
                providerErrorType: "server_error",
              },
            },
          });
          throw primaryFailure;
        },
      )
      .mockRejectedValueOnce(startupFailure);

    await expect(runBasicAgentCommand()).rejects.toBe(startupFailure);

    expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(2);
    const terminalErrors = agentLifecycleEvents().filter((event) => event.data?.phase === "error");
    expect(terminalErrors).toHaveLength(1);
    expect(terminalErrors[0]?.data).toMatchObject({
      error: startupFailure.message,
      executionSettled: true,
    });
    expect(terminalErrors[0]?.data).not.toHaveProperty("errorObservation");
  });

  it.each(["exhausted", "completed"] as const)(
    "delivers %s error results with a failure lifecycle",
    async (outcome) => {
      const exhausted = outcome === "exhausted";
      const message = exhausted
        ? "All fallback candidates ended incomplete"
        : "Command may have changed state";
      const result = {
        payloads: [{ text: exhausted ? "Terminal tool summary" : message, isError: true }],
        meta: {
          durationMs: 100,
          aborted: false,
          stopReason: "end_turn",
          ...(!exhausted ? { replayInvalid: true } : {}),
          error: {
            kind: "incomplete_turn",
            message: exhausted ? message : "raw provider detail should stay private",
            fallbackSafe: exhausted,
            ...(exhausted ? { terminalPresentation: true } : {}),
          },
          agentMeta: { provider: "anthropic", model: "claude" },
        },
      };
      state.runAgentAttemptMock.mockImplementationOnce(async (attemptParams: unknown) => {
        const params = attemptParams as {
          deferTerminalLifecycle?: boolean;
          onAgentEvent?: (event: { stream: string; data: Record<string, unknown> }) => void;
        };
        expect(params.deferTerminalLifecycle).toBe(true);
        params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: message,
            ...(!exhausted ? { replayInvalid: true } : {}),
          },
        });
        return result;
      });
      state.runWithModelFallbackMock.mockImplementationOnce(
        async (params: FallbackRunnerParams) => ({
          outcome,
          result: await runInitialFallbackAttempt(params, "anthropic", "claude"),
          provider: "anthropic",
          model: "claude",
          attempts: exhausted
            ? [{ provider: "anthropic", model: "claude", error: message, reason: "format" }]
            : [],
        }),
      );
      const onModelFallbackExhausted = vi.fn();
      const onResultErrorPayload = vi.fn();

      await runBasicAgentCommand(
        exhausted ? { onModelFallbackExhausted } : { onResultErrorPayload },
      );

      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledTimes(1);
      const lifecycleEvents = agentLifecycleEvents();
      expectLifecycleError({
        error: message,
        executionSettled: true,
        ...(!exhausted ? { replayInvalid: true } : {}),
      });
      expect(lifecycleEvents.some((event) => event.data?.phase === "end")).toBe(false);
      if (exhausted) {
        expect(onModelFallbackExhausted).toHaveBeenCalledTimes(1);
        expect(lifecycleEvents.some((event) => event.data?.phase === "finishing")).toBe(false);
      } else {
        expect(onResultErrorPayload).toHaveBeenCalledWith(message);
        expect(lifecycleEvents.some((event) => event.data?.fallbackExhaustedFailure === true)).toBe(
          false,
        );
        expect(JSON.stringify(lifecycleEvents)).not.toContain("raw provider detail");
      }
    },
  );

  it("sends internal completion wakes to ACP sessions as plain prompt text", async () => {
    setupAcpSession();

    const internalEvents: AgentInternalEvent[] = [
      {
        type: "task_completion",
        source: "subagent",
        childSessionKey: "agent:main:subagent:child",
        childSessionId: "child-session-id",
        announceType: "subagent task",
        taskLabel: "inspect ACP delivery",
        status: "ok",
        statusLabel: "completed successfully",
        result: "child output",
        replyInstruction: "Summarize the result for the user.",
      },
    ];
    await agentCommand({
      message: formatAgentInternalEventsForPrompt(internalEvents),
      sessionKey: "agent:main:main",
      internalEvents,
    });

    expect(state.acpRunTurnMock).toHaveBeenCalledTimes(1);
    const runTurnParams = mockCallArg(state.acpRunTurnMock) as { text?: string };
    expect(runTurnParams.text).toContain("A background task completed.");
    expect(runTurnParams.text).toContain("inspect ACP delivery");
    expect(runTurnParams.text).toContain("child output");
    expect(runTurnParams.text).not.toContain(INTERNAL_RUNTIME_CONTEXT_BEGIN);
    expect(runTurnParams.text).not.toContain(INTERNAL_RUNTIME_CONTEXT_END);

    expect(state.persistAcpTurnTranscriptMock).toHaveBeenCalledTimes(1);
    const transcriptParams = mockCallArg(state.persistAcpTurnTranscriptMock) as {
      body?: string;
      transcriptBody?: string;
    };
    expect(transcriptParams.body).toBe(runTurnParams.text);
    expect(transcriptParams.transcriptBody).toContain("A background task completed.");
    expect(transcriptParams.transcriptBody).not.toContain(INTERNAL_RUNTIME_CONTEXT_BEGIN);
    expect(transcriptParams.transcriptBody).not.toContain(INTERNAL_RUNTIME_CONTEXT_END);
  });

  it("refuses a local installation target only when dispatching an ACP turn", async () => {
    setupAcpSession();
    await expect(
      withInstallationTarget(
        {
          stateDir: "/fixture/diagnosed",
          configPath: "/fixture/custom.json",
          defaultWorkspaceDir: "/fixture/default-workspace",
        },
        runBasicAgentCommand,
      ),
    ).rejects.toThrow("saved prompt");
    expect(state.acpRunTurnMock).not.toHaveBeenCalled();
    expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
    await runBasicAgentCommand();
    expect(state.acpRunTurnMock).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "starts ACP only after accepted input reaches the transcript (blocked=%s)",
    async (blocked) => {
      setupAcpSession();
      const target = blocked
        ? undefined
        : {
            ...createSqliteTranscriptTarget({ dir: commandDirectories.make() }),
            config: state.defaultRuntimeConfig,
          };
      const canonical = "Transcript:\nCompare the notes\n\nKeep this caption";
      const rich =
        "Compare the notes\n\nQuoted reference budget is 42\n\n[Image]\nDescription:\nA lighthouse";
      const media = [{ path: "/tmp/voice.ogg", contentType: "audio/ogg", transcribed: true }];
      let submitted = "";
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: canonical, media, idempotencyKey: "acp-input:user" },
        target: () => target,
      });
      const onExecutionStarted = vi.fn(() => {
        expect(recorder.hasPersisted()).toBe(true);
      });
      state.acpRunTurnMock.mockImplementationOnce(async (params: unknown) => {
        const callbacks = params as {
          text: string;
          onBeforePrompt?: () => Promise<void> | void;
          onLifecycle?: (event: { type: string; at: number }) => void;
          onEvent?: (event: unknown) => void;
        };
        expect(onExecutionStarted).not.toHaveBeenCalled();
        await callbacks.onBeforePrompt?.();
        expect(onExecutionStarted).toHaveBeenCalledOnce();
        submitted = callbacks.text;
        expect(submitted).toContain(rich);
        expect(recorder.getPersistedMessage?.()).toMatchObject({
          content: canonical,
          __openclaw: { media, modelPromptProjection: { version: 1, text: submitted } },
        });
        callbacks.onLifecycle?.({ type: "prompt_submitted", at: Date.now() });
        callbacks.onEvent?.({ type: "text_delta", stream: "output", text: "done" });
        callbacks.onEvent?.({ type: "done", stopReason: "end_turn" });
      });

      const pending = agentCommand({
        message: rich,
        transcriptMessage: canonical,
        sessionKey: "agent:main:main",
        userTurnTranscriptRecorder: recorder,
        onExecutionStarted,
      });
      if (blocked) {
        await expect(pending).rejects.toThrow("ACP input could not enter the session transcript");
        expect(onExecutionStarted).not.toHaveBeenCalled();
        expect(state.persistAcpTurnTranscriptMock).not.toHaveBeenCalled();
      } else {
        await pending;
        expect(onExecutionStarted).toHaveBeenCalledTimes(1);
        const { SessionManager } = await import("./sessions/session-manager.js");
        const { loadCliSessionPromptContext } = await import("./cli-runner/session-history.js");
        const savedTarget = expectDefined(target, "saved ACP target");
        const session = await SessionManager.openAsync(savedTarget);
        session[sessionManagerReleaseTranscript]();
        const reopened = await SessionManager.openAsync(savedTarget);
        try {
          expect(
            reopened.buildSessionContext().messages.filter((message) => message.role === "user"),
          ).toMatchObject([
            {
              content: canonical,
              __openclaw: { media, modelPromptProjection: { version: 1, text: submitted } },
            },
          ]);
        } finally {
          reopened[sessionManagerReleaseTranscript]();
        }
        const replay = await loadCliSessionPromptContext({
          sessionTarget: savedTarget,
          allowRawTranscriptReseed: true,
          rawTranscriptReseedReason: "missing-transcript",
        });
        expect(replay.reseedMessages.filter((message) => message.role === "user")).toMatchObject([
          { content: submitted },
        ]);
      }
    },
  );

  it("keeps manual ACP elicitation owned by the child turn without channel delivery", async () => {
    setupAcpSession();
    const childSessionKey = "agent:codex:acp:child";
    state.resolvedSessionKeyMock = childSessionKey;
    let answerQuestion: ((value: unknown) => void) | undefined;
    let questionRequest:
      | { id: string; questions: Array<{ questionId: string }>; sessionKey?: string }
      | undefined;
    state.gatewayCallMock.mockImplementation(
      async (method: string, _opts: unknown, rawParams: unknown) => {
        const params = rawParams as { id: string; questions: Array<{ questionId: string }> };
        if (method === "question.request") {
          questionRequest = params;
          return { id: params.id };
        }
        if (method === "question.waitAnswer") {
          return await new Promise((resolve) => {
            answerQuestion = resolve;
          });
        }
        if (method === "question.resolve") {
          return { status: "cancelled" };
        }
        throw new Error(`unexpected Gateway question method: ${method}`);
      },
    );
    state.acpRunTurnMock.mockImplementationOnce(async (rawTurn: unknown) => {
      const turn = rawTurn as {
        onElicitation?: (
          request: Record<string, unknown>,
          context: { requestId: string; signal: AbortSignal },
        ) => Promise<{ action: string; content?: Record<string, unknown> }>;
        onEvent?: (event: unknown) => void;
      };
      expect(turn.onElicitation).toBeTypeOf("function");
      const response = turn.onElicitation!(
        {
          mode: "form",
          sessionId: "acp-session",
          message: "Choose a flavor",
          requestedSchema: {
            type: "object",
            properties: {
              flavor: { type: "string", enum: ["Vanilla", "Chocolate"] },
            },
            required: ["flavor"],
          },
        },
        { requestId: "elicitation-1", signal: new AbortController().signal },
      );
      await vi.waitFor(() =>
        expect(state.emitAcpRuntimeEventMock).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionKey: childSessionKey,
            event: expect.objectContaining({
              type: "status",
              text: expect.stringContaining("flavor"),
            }),
          }),
        ),
      );
      await expect(
        claimPendingAgentQuestionAnswer({ sessionKey: childSessionKey, text: "Vanilla" }),
      ).resolves.toBe(false);
      const questionId = expectDefined(
        questionRequest?.questions[0]?.questionId,
        "manual ACP question id",
      );
      answerQuestion?.({
        status: "answered",
        answers: { answers: { [questionId]: ["Vanilla"] } },
      });
      const resolved = await response;
      expect(resolved).toEqual({ action: "accept", content: { flavor: "Vanilla" } });
      turn.onEvent?.({ type: "text_delta", stream: "output", text: "FLAVOR:Vanilla" });
      turn.onEvent?.({ type: "done", stopReason: "end_turn" });
    });

    await agentCommand({
      message: "bootstrap ACP child",
      sessionKey: childSessionKey,
      acpTurnSource: "manual_spawn",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:parent",
        sourceTool: "sessions_spawn",
      },
    });

    expect(questionRequest).toMatchObject({ sessionKey: childSessionKey });
    expect(state.buildAcpResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ payloadText: "FLAVOR:Vanilla" }),
    );
  });

  it.each([
    {
      name: "in its bound thread for the requester",
      requesterOrigin: {
        sessionKey: "agent:main:parent",
        messageProvider: "discord",
        accountId: "default",
        senderId: "user-1",
      },
    },
    { name: "without letting thread replies answer it for an unknown requester" },
    {
      name: "without inviting thread replies while ACP dispatch is paused",
      requesterOrigin: {
        sessionKey: "agent:main:parent",
        messageProvider: "discord",
        accountId: "default",
        senderId: "user-1",
      },
      dispatchPaused: true,
    },
  ])(
    "asks a thread-spawned ACP child's first-turn question $name",
    async ({ requesterOrigin, dispatchPaused }) => {
      setupAcpSession();
      if (dispatchPaused) {
        state.resolveAcpDispatchPolicyErrorMock.mockReturnValue(
          new Error("ACP dispatch is paused."),
        );
      }
      const childSessionKey = "agent:codex:acp:child";
      state.resolvedSessionKeyMock = childSessionKey;
      vi.mocked(listSessionBindingsBySessionAsync).mockResolvedValueOnce([
        {
          bindingId: "binding-1",
          targetSessionKey: childSessionKey,
          targetKind: "session",
          status: "active",
          boundAt: 1,
          conversation: {
            channel: "discord",
            accountId: "default",
            conversationId: "thread-1",
            parentConversationId: "parent-1",
          },
        },
      ]);
      vi.mocked(sendDurableMessageBatchCore).mockResolvedValueOnce({
        status: "sent",
        results: [],
        receipt: { platformMessageIds: [], parts: [], sentAt: 1 },
      });
      let answerQuestion: ((value: unknown) => void) | undefined;
      let questionRequest: { id: string; questions: Array<{ questionId: string }> } | undefined;
      let questionCallerSessionKey: string | undefined;
      state.gatewayCallMock.mockImplementation(
        async (method: string, _opts: unknown, rawParams: unknown) => {
          const params = rawParams as { id: string; questions: Array<{ questionId: string }> };
          if (method === "question.request") {
            questionRequest = params;
            questionCallerSessionKey = getGatewayToolCallerIdentity()?.sessionKey;
            return { id: params.id };
          }
          if (method === "question.waitAnswer") {
            return await new Promise((resolve) => {
              answerQuestion = resolve;
            });
          }
          if (method === "question.resolve") {
            return { status: "cancelled" };
          }
          throw new Error(`unexpected Gateway question method: ${method}`);
        },
      );
      state.acpRunTurnMock.mockImplementationOnce(async (rawTurn: unknown) => {
        const turn = rawTurn as {
          onElicitation: (
            request: Record<string, unknown>,
            context: { requestId: string; signal: AbortSignal },
          ) => Promise<{ action: string; content?: Record<string, unknown> }>;
          onEvent?: (event: unknown) => void;
        };
        const endedSpawningRun = {
          sessionKey: "agent:main:parent",
          assertActive: () => {
            throw new Error("The agent run ended. Start a new turn to retry.");
          },
          assertCaller: () => {},
        };
        const spawningToolCall = { agentId: "main", sessionKey: "agent:main:parent" };
        const response = withAgentQuestionAnswerAuthority(endedSpawningRun, () =>
          withGatewayToolCallerIdentity(spawningToolCall, () =>
            turn.onElicitation(
              {
                mode: "form",
                sessionId: "acp-session",
                message: "Choose a flavor",
                requestedSchema: {
                  type: "object",
                  properties: { flavor: { type: "string", enum: ["Vanilla", "Chocolate"] } },
                  required: ["flavor"],
                },
              },
              { requestId: "elicitation-1", signal: new AbortController().signal },
            ),
          ),
        );
        await vi.waitFor(() => expect(questionRequest).toBeDefined());
        expect(questionCallerSessionKey).toBe(childSessionKey);
        const requesterReply = capturePendingChannelQuestion(
          childSessionKey,
          JSON.stringify(["discord", "default", "thread-1", "thread-1", "user-1"]),
        );
        if (requesterOrigin && !dispatchPaused) {
          await vi.waitFor(() => expect(sendDurableMessageBatchCore).toHaveBeenCalled());
          const sent = vi.mocked(sendDurableMessageBatchCore).mock.calls.at(-1)![0];
          expect(sent).toMatchObject({
            channel: "discord",
            to: "channel:thread-1",
            threadId: "thread-1",
          });
          expect(sent.payloads[0]?.text).toContain("Vanilla");
          expect(requesterReply).toBeTypeOf("function");
          await expect(
            authorizePendingAgentQuestionChannelAnswer({
              cfg: {},
              questionId: expectDefined(questionRequest?.id, "question id"),
              sessionKey: childSessionKey,
              caller: { channelId: "discord", accountId: "default", senderId: "user-1" },
            }),
          ).resolves.toBe(true);
        } else {
          expect(sendDurableMessageBatchCore).not.toHaveBeenCalled();
          expect(requesterReply).toBeUndefined();
          await expect(
            claimPendingAgentQuestionAnswer({ sessionKey: childSessionKey, text: "Vanilla" }),
          ).resolves.toBe(false);
        }
        await expect(
          authorizePendingAgentQuestionChannelAnswer({
            cfg: {},
            questionId: expectDefined(questionRequest?.id, "question id"),
            sessionKey: childSessionKey,
            caller: { channelId: "discord", accountId: "default", senderId: "user-2" },
          }),
        ).resolves.toBe(false);
        const questionId = expectDefined(questionRequest?.questions[0]?.questionId, "question id");
        answerQuestion?.({
          status: "answered",
          answers: { answers: { [questionId]: ["Vanilla"] } },
        });
        await expect(response).resolves.toEqual({
          action: "accept",
          content: { flavor: "Vanilla" },
        });
        turn.onEvent?.({ type: "text_delta", stream: "output", text: "FLAVOR:Vanilla" });
        turn.onEvent?.({ type: "done", stopReason: "end_turn" });
      });

      await agentCommand({
        message: "bootstrap ACP child",
        sessionKey: childSessionKey,
        acpTurnSource: "manual_spawn",
        deliver: true,
        channel: "discord",
        to: "channel:thread-1",
        accountId: "default",
        threadId: "thread-1",
        requesterOrigin,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:parent",
          sourceTool: "sessions_spawn",
        },
      });

      expect(state.buildAcpResultMock).toHaveBeenCalledWith(
        expect.objectContaining({ payloadText: "FLAVOR:Vanilla" }),
      );
    },
  );

  it("keeps ordinary ACP turns blocked when ACP dispatch is disabled", async () => {
    setupAcpSession();
    state.resolveAcpDispatchPolicyErrorMock.mockReturnValue(
      new Error("ACP dispatch is disabled by policy (`acp.dispatch.enabled=false`)."),
    );

    await expect(
      agentCommand({
        message: "automatic ACP turn",
        sessionKey: "agent:main:main",
      }),
    ).rejects.toThrow("ACP dispatch is disabled");

    expect(state.resolveAcpExplicitTurnPolicyErrorMock).not.toHaveBeenCalled();
    expect(state.resolveAcpDispatchPolicyErrorMock).toHaveBeenCalledTimes(1);
    expect(state.acpRunTurnMock).not.toHaveBeenCalled();
    expect(state.emitAcpLifecycleErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ terminalOutcome: "blocked" }),
    );
  });

  it("preserves ACP cancelled results without a stop reason", async () => {
    setupAcpSession();
    state.resolveAcpLifecycleEndFieldsMock.mockReturnValueOnce({
      aborted: true,
      stopReason: "stop",
      status: "cancelled",
    });
    state.acpRunTurnMock.mockImplementationOnce(async (params: unknown) => {
      const onEvent = (params as { onEvent?: (event: unknown) => void }).onEvent;
      onEvent?.({ type: "done", status: "cancelled" });
    });

    await agentCommand({
      message: "cancelled ACP turn",
      sessionKey: "agent:main:main",
    });

    expect(state.emitAcpLifecycleEndMock).toHaveBeenCalledWith(
      expect.objectContaining({
        endFields: { aborted: true, stopReason: "stop", status: "cancelled" },
      }),
    );
    expect(state.buildAcpResultMock).toHaveBeenCalledWith(
      expect.objectContaining({ resultStatus: "cancelled", stopReason: undefined }),
    );
    const signal = requireRecord(mockCallArg(state.acpRunTurnMock), "ACP turn").signal;
    expect(signal).toHaveProperty("aborted", false);
    expect(mockCallArg(state.resolveAcpLifecycleEndFieldsMock)).toBe(signal);
    expect(state.resolveAcpLifecycleEndFieldsMock).toHaveBeenCalledWith(
      signal,
      undefined,
      "cancelled",
    );
    expect(state.persistAcpTurnTranscriptMock).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalOutcome: expect.objectContaining({ reason: "cancelled", status: "error" }),
      }),
    );
  });
});
