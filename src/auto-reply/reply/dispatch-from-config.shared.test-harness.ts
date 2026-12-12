// Shared harness for dispatch-from-config tests and mocked runtimes.
import path from "node:path";
import { afterAll, afterEach, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { withAcpSessionEntryRead } from "../../acp/runtime/session-meta-read.js";
import type { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { WorkerSessionPlacementRecord } from "../../gateway/worker-environments/placement-record.js";
import type { SessionWorkerPlacementContext } from "../../gateway/worker-environments/session-placement-lifecycle.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { isPluginOwnedBindingMetadata } from "../../plugins/conversation-binding-metadata.js";
import type { PluginHookBeforeDispatchResult } from "../../plugins/hook-types.js";
import type { createHookRunner } from "../../plugins/hooks.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import type { ReplyPayload } from "../types.js";
import type * as AbortRuntime from "./abort.runtime.js";
import type { FastAbortResult } from "./abort.types.js";
import { createPluginBindingRecord } from "./conversation-binding.test-fixtures.js";
import {
  completeAcpSessionFixture,
  type AcpSessionFixture,
} from "./dispatch-from-config.acp-fixture.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import type { ReplyDispatcher } from "./reply-dispatcher.types.js";
import type { StageSandboxMediaResult } from "./stage-sandbox-media.js";
import { buildTestCtx } from "./test-ctx.js";

type FastApproveResult = { handled: false } | { handled: true; reply?: ReplyPayload };
type PluginTargetedInboundClaimOutcome = Awaited<
  ReturnType<ReturnType<typeof createHookRunner>["runInboundClaimForPluginOutcome"]>
>;

const mocks = vi.hoisted(() => ({
  isRoutableChannel: vi.fn((_channel: string | undefined) => true),
  routeReply: vi.fn<typeof import("./route-reply.js").routeReply>(async () => ({
    ok: true,
    delivered: true,
    messageId: "mock",
  })),
  tryFastAbortFromMessage: vi.fn<() => Promise<FastAbortResult>>(async () => ({
    handled: false,
    aborted: false,
  })),
  tryFastApproveFromMessage: vi.fn<() => Promise<FastApproveResult>>(async () => ({
    handled: false,
  })),
  tryRedeemChannelLinkCode: vi.fn<
    () => Promise<{ handled: false } | { handled: true; reply: ReplyPayload }>
  >(async () => ({ handled: false })),
}));
const globalMocks = vi.hoisted(() => ({
  logVerbose: vi.fn(),
}));
const askUserMocks = vi.hoisted(() => ({
  isAskUserPromptPending: vi.fn(async (_questionId: string) => true),
}));
const diagnosticMocks = vi.hoisted(() => ({
  logMessageDispatchCompleted: vi.fn(),
  logMessageDispatchStarted: vi.fn(),
  logMessageQueued: vi.fn(),
  logMessageProcessed: vi.fn(),
  logSessionStateChange: vi.fn(),
  markDiagnosticSessionProgress: vi.fn(),
  // Opt in when a boundary test also observes the public diagnostic bus.
  forwardToRealPipeline: false,
}));
const messageAuditMocks = vi.hoisted(() => ({
  enabled: true,
  emitTrustedMessageAuditEvent: vi.fn<(event: unknown) => void>(),
}));
const hookMocks = vi.hoisted(() => ({
  registry: {
    plugins: [] as Array<{
      id: string;
      status: "loaded" | "disabled" | "error";
    }>,
  },
  runner: {
    hasHooks: vi.fn<(hookName?: string, scope?: { dispatchKind?: "agent" | "acp" }) => boolean>(
      () => false,
    ),
    runInboundClaim: vi.fn(async () => undefined),
    runInboundClaimForPlugin: vi.fn(async () => undefined),
    runInboundClaimForPluginOutcome: vi.fn<
      (
        pluginId?: string,
        event?: unknown,
        context?: unknown,
      ) => Promise<PluginTargetedInboundClaimOutcome>
    >(async () => ({ status: "no_handler" as const })),
    runMessageReceived: vi.fn(async () => {}),
    runBeforeDispatch: vi.fn<
      (eventValue: unknown, _ctx: unknown) => Promise<PluginHookBeforeDispatchResult | undefined>
    >(async () => undefined),
    runReplyDispatch: vi.fn<ReturnType<typeof createHookRunner>["runReplyDispatch"]>(
      async () => undefined,
    ),
    runReplyPayloadSending: vi.fn(async () => undefined),
  },
}));
const internalHookMocks = vi.hoisted(() => ({
  createInternalHookEvent: vi.fn(),
  triggerInternalHook: vi.fn(async () => {}),
}));
const acpMocks = vi.hoisted(() => ({
  listAcpSessionEntries: vi.fn(async () => []),
  readAcpSessionEntry: vi.fn<
    (params: Parameters<typeof readAcpSessionEntry>[0]) => AcpSessionFixture | null
  >(() => null),
  readAcpSessionMeta: vi.fn<
    (params: { sessionKey: string; agentId?: string; cfg?: OpenClawConfig }) => unknown
  >(() => null),
  getAcpRuntimeBackend: vi.fn<() => unknown>(() => null),
  upsertAcpSessionMeta: vi.fn<
    (params: {
      sessionKey: string;
      cfg?: OpenClawConfig;
      mutate: (
        current: Record<string, unknown> | undefined,
        entry: { acp?: Record<string, unknown> } | undefined,
      ) => Record<string, unknown> | null | undefined;
    }) => Promise<unknown>
  >(async () => null),
  requireAcpRuntimeBackend: vi.fn<() => unknown>(),
}));
const { mocks: sessionBindingMocks, module: sessionBindingModule } = await vi.hoisted(async () => {
  const { createDispatchBindingMocks } = await import("./session-binding.test-mocks.js");
  return createDispatchBindingMocks(vi);
});

export function mockPluginBindingClaim(
  outcome: PluginTargetedInboundClaimOutcome = { status: "handled", result: { handled: true } },
  options: { pluginId?: string; pluginLoaded?: boolean; receiveMessages?: boolean } = {},
) {
  hookMocks.runner.hasHooks.mockImplementation(
    (hookName) =>
      hookName === "inbound_claim" ||
      (options.receiveMessages !== false && hookName === "message_received"),
  );
  if (options.pluginLoaded !== false) {
    hookMocks.registry.plugins = [
      { id: options.pluginId ?? "openclaw-codex-app-server", status: "loaded" },
    ];
  }
  hookMocks.runner.runInboundClaimForPluginOutcome.mockResolvedValue(outcome);
}

export function mockPluginBinding(params: Parameters<typeof createPluginBindingRecord>[0]) {
  sessionBindingMocks.resolveByConversation.mockReturnValue(createPluginBindingRecord(params));
}

const pluginConversationBindingMocks = vi.hoisted(() => ({
  shownFallbackNoticeBindingIds: new Set<string>(),
}));
// Unmocked capability reads open the sibling SQLite database, so each file owns its store.
export const mockSessionStorePath = path.join(
  useAutoCleanupTempDirTracker(afterAll).make("openclaw-dispatch-sessions-"),
  "mock-sessions.json",
);
const sessionStoreMocks = vi.hoisted(() => ({
  databaseEntryLoader: undefined as
    | typeof import("../../config/sessions/session-accessor.sqlite-entry.js").loadSessionEntryForAdmission
    | undefined,
  currentEntry: undefined as Record<string, unknown> | undefined,
  entriesBySessionKey: new Map<string, Record<string, unknown>>(),
  loadSessionEntry: vi.fn((..._args: unknown[]) => sessionStoreMocks.currentEntry),
  loadSessionStoreEntry: vi.fn((..._args: unknown[]) => sessionStoreMocks.currentEntry),
  resolveSessionStorePathCore: vi.fn(() => mockSessionStorePath),
  updateSessionStoreEntry: vi.fn(
    async (params: {
      update: (entry: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    }) => {
      if (!sessionStoreMocks.currentEntry) {
        return null;
      }
      const patch = await params.update(sessionStoreMocks.currentEntry);
      if (!patch) {
        return sessionStoreMocks.currentEntry;
      }
      sessionStoreMocks.currentEntry = { ...sessionStoreMocks.currentEntry, ...patch };
      return sessionStoreMocks.currentEntry;
    },
  ),
  updateSessionEntry: vi.fn(
    async (
      _scope: unknown,
      update: (
        entry: Record<string, unknown>,
      ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null,
    ) => {
      if (!sessionStoreMocks.currentEntry) {
        return null;
      }
      const patch = await update(sessionStoreMocks.currentEntry);
      if (!patch) {
        return sessionStoreMocks.currentEntry;
      }
      sessionStoreMocks.currentEntry = { ...sessionStoreMocks.currentEntry, ...patch };
      return sessionStoreMocks.currentEntry;
    },
  ),
}));
const placementContextMocks = vi.hoisted(() => {
  const getMany = vi.fn<
    (sessionIds: readonly string[]) => Map<string, WorkerSessionPlacementRecord>
  >(() => new Map());
  const context = {
    workerSessionPlacementService: { getMany },
  } satisfies SessionWorkerPlacementContext;
  return {
    context,
    getMany,
    resolveSessionWorkerPlacementContext: vi.fn(() => context),
  };
});
const acpManagerRuntimeMocks = vi.hoisted(() => ({
  getAcpSessionManager: vi.fn(),
}));
const agentEventMocks = vi.hoisted(() => ({
  emitAgentAuditEvent: vi.fn(),
  emitAgentEvent: vi.fn(),
  onAgentEvent: vi.fn<(listener: unknown) => () => void>(() => () => {}),
}));
const ttsMocks = await vi.hoisted(async () => {
  const { createDispatchTtsMocks } = await import("./dispatch-from-config.tts.test-support.js");
  return createDispatchTtsMocks(vi);
});
const transcriptMocks = vi.hoisted(() => ({
  persistAcpDispatchTranscript: vi.fn(async (_params: unknown) => undefined),
  appendAssistantMessageToSessionTranscript: vi.fn(async (_params: unknown) => ({
    ok: true,
    target: {
      agentId: "main",
      sessionId: "test-session",
      sessionKey: "agent:main:main",
      storePath: "/tmp/sessions.json",
    },
    messageId: "message-1",
  })),
}));
const replyMediaPathMocks = vi.hoisted(() => ({
  createReplyMediaPathNormalizer: vi.fn(
    (_params?: unknown) => async (payload: ReplyPayload) => payload,
  ),
}));
const stageSandboxMediaMocks = vi.hoisted(() => ({
  stageSandboxMedia: vi.fn<(params: unknown) => Promise<StageSandboxMediaResult>>(async () => ({
    staged: new Map(),
  })),
}));
const runtimePluginMocks = vi.hoisted(() => ({
  pluginRegistry: { plugins: [], tools: [], diagnostics: [] },
  loadAgentRuntimePluginRegistryHandle: vi.fn(),
}));
const conversationBindingMocks = await vi.hoisted(async () => {
  const { createDispatchConversationBindingMocks } =
    await import("./dispatch-from-config.conversation-binding.test-support.js");
  return createDispatchConversationBindingMocks(vi);
});
const threadInfoMocks = vi.hoisted(() => ({
  parseSessionThreadInfo: vi.fn<typeof parseGenericThreadSessionInfo>(),
}));

export {
  acpManagerRuntimeMocks,
  acpMocks,
  agentEventMocks,
  askUserMocks,
  diagnosticMocks,
  globalMocks,
  hookMocks,
  internalHookMocks,
  messageAuditMocks,
  mocks,
  placementContextMocks,
  replyMediaPathMocks,
  runtimePluginMocks,
  sessionBindingMocks,
  sessionStoreMocks,
  stageSandboxMediaMocks,
  threadInfoMocks,
  transcriptMocks,
  ttsMocks,
};

export function parseGenericThreadSessionInfo(sessionKey: string | undefined) {
  const trimmed = sessionKey?.trim();
  if (!trimmed) {
    return { baseSessionKey: undefined, threadId: undefined };
  }
  const threadMarker = ":thread:";
  const topicMarker = ":topic:";
  const marker = trimmed.includes(threadMarker)
    ? threadMarker
    : trimmed.includes(topicMarker)
      ? topicMarker
      : undefined;
  if (!marker) {
    return { baseSessionKey: trimmed, threadId: undefined };
  }
  const index = trimmed.lastIndexOf(marker);
  if (index < 0) {
    return { baseSessionKey: trimmed, threadId: undefined };
  }
  const baseSessionKey = trimmed.slice(0, index).trim() || undefined;
  const threadId = trimmed.slice(index + marker.length).trim() || undefined;
  return { baseSessionKey, threadId };
}

vi.mock("./route-reply.js", () => ({
  isRoutableChannel: (channel: string | undefined) => mocks.isRoutableChannel(channel),
  routeReply: mocks.routeReply,
}));

// The real formatter states what each mocked Stop outcome stopped.
vi.mock("./abort.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof AbortRuntime>()),
  tryFastAbortFromMessage: mocks.tryFastAbortFromMessage,
}));

vi.mock("./fast-approve.runtime.js", () => ({
  tryFastApproveFromMessage: mocks.tryFastApproveFromMessage,
}));

// mock-isolation: Link-code redemption writes canonical identity state outside this dispatch fixture.
vi.mock("./channel-link-code.runtime.js", () => ({
  tryRedeemChannelLinkCode: mocks.tryRedeemChannelLinkCode,
}));

vi.mock("../../globals.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../globals.js")>();
  return {
    ...actual,
    logVerbose: globalMocks.logVerbose,
  };
});

vi.mock("../../agents/tools/ask-user-tool.js", () => ({
  isAskUserPromptPending: askUserMocks.isAskUserPromptPending,
}));

vi.mock("../../logging/diagnostic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/diagnostic.js")>();
  return {
    ...actual,
    diagnosticLogger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
    logMessageDispatchCompleted: (
      params: Parameters<typeof actual.logMessageDispatchCompleted>[0],
    ) => {
      diagnosticMocks.logMessageDispatchCompleted(params);
      if (diagnosticMocks.forwardToRealPipeline) {
        actual.logMessageDispatchCompleted(params);
      }
    },
    logMessageDispatchStarted: diagnosticMocks.logMessageDispatchStarted,
    logMessageQueued: diagnosticMocks.logMessageQueued,
    logMessageProcessed: (params: Parameters<typeof actual.logMessageProcessed>[0]) => {
      diagnosticMocks.logMessageProcessed(params);
      if (diagnosticMocks.forwardToRealPipeline) {
        actual.logMessageProcessed(params);
      }
    },
    logSessionStateChange: diagnosticMocks.logSessionStateChange,
    logSessionTurnCreated: vi.fn(),
    markDiagnosticSessionProgress: diagnosticMocks.markDiagnosticSessionProgress,
  };
});
vi.mock("../../audit/message-audit-events.js", () => ({
  emitTrustedMessageAuditEvent: messageAuditMocks.emitTrustedMessageAuditEvent,
  hasTrustedMessageAuditListeners: () => messageAuditMocks.enabled,
}));
vi.mock("../../channels/plugins/session-conversation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/plugins/session-conversation.js")>()),
  resolveSessionThreadInfo: (sessionKey: string | null | undefined) =>
    threadInfoMocks.parseSessionThreadInfo(sessionKey ?? undefined),
}));

vi.mock("../../channels/plugins/session-thread-info-loaded.js", () => ({
  resolveLoadedSessionThreadInfo: (sessionKey: string | null | undefined) =>
    threadInfoMocks.parseSessionThreadInfo(sessionKey ?? undefined),
}));
vi.mock("../../hooks/internal-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/internal-hooks.js")>()),
  createInternalHookEvent: internalHookMocks.createInternalHookEvent,
  triggerInternalHook: internalHookMocks.triggerInternalHook,
}));
vi.mock("../../config/sessions/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/paths.js")>()),
  resolveSessionStorePathCore: sessionStoreMocks.resolveSessionStorePathCore,
}));
// mock-isolation: Durable fixtures use fake rows; explicitly bound memory actors run real commands.
vi.mock("../../config/sessions/session-actor-scope.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-actor-scope.js")>();
  const { getSessionActorStorageBinding } =
    await import("../../config/sessions/session-actor-storage-binding.js");
  return {
    ...actual,
    withSessionActor: async (...args: Parameters<typeof actual.withSessionActor>) =>
      getSessionActorStorageBinding(args[0]) ? actual.withSessionActor(...args) : undefined,
  };
});
vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryReadOnlyInWorker: async (
    scope: Parameters<
      typeof import("../../config/sessions/session-entry-read-runtime.js").readSessionEntryReadOnlyInWorker
    >[0],
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    const entry = await Promise.resolve(sessionStoreMocks.loadSessionStoreEntry(scope));
    assertCurrent?.();
    return entry;
  },
}));
vi.mock("../../config/sessions/session-accessor.sqlite-entry.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../config/sessions/session-accessor.sqlite-entry.js")>();
  const { projectSessionEntryPatch } =
    await import("../../config/sessions/session-entry-patch-operation.js");
  const { getSessionActorStorageBinding } =
    await import("../../config/sessions/session-actor-storage-binding.js");
  return {
    ...actual,
    applySessionEntryOperation: async (
      ...[scope, operation, options]: Parameters<typeof actual.applySessionEntryOperation>
    ) => {
      if (getSessionActorStorageBinding(scope)) {
        return actual.applySessionEntryOperation(scope, operation, options);
      }
      let wrote = false;
      const result = await sessionStoreMocks.updateSessionEntry(scope, (entry) => {
        const currentEntry = { sessionId: "", updatedAt: 0, ...entry };
        const next = projectSessionEntryPatch({
          existing: currentEntry,
          writeBase: currentEntry,
          sessionKey: scope.sessionKey,
          operation,
          replaceEntry: options?.replaceEntry,
          preserveActivity: options?.preserveActivity,
        });
        wrote = next !== undefined;
        return next ? { ...next } : null;
      });
      const entry = result ? { sessionId: "", updatedAt: 0, ...result } : null;
      if (wrote && entry) {
        options?.onCommitted?.(entry);
      }
      return entry;
    },
    loadSessionEntryForAdmission: (
      ...args: Parameters<NonNullable<typeof sessionStoreMocks.databaseEntryLoader>>
    ) =>
      sessionStoreMocks.databaseEntryLoader
        ? sessionStoreMocks.databaseEntryLoader(...args)
        : {
            entry: sessionStoreMocks.loadSessionEntry(...args),
            databaseClaim: undefined,
          },
  };
});
vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    loadSessionEntry: (...args: unknown[]) => sessionStoreMocks.loadSessionEntry(...args),
    loadSessionEntryReadOnly: (...args: unknown[]) =>
      sessionStoreMocks.loadSessionStoreEntry(...args),
    patchSessionEntryCore: (...args: Parameters<typeof sessionStoreMocks.updateSessionEntry>) =>
      sessionStoreMocks.updateSessionEntry(...args),
    updateSessionEntry: (...args: Parameters<typeof sessionStoreMocks.updateSessionEntry>) =>
      sessionStoreMocks.updateSessionEntry(...args),
  };
});
vi.mock("../../gateway/session-worker-placement-context.js", () => ({
  resolveSessionWorkerPlacementContext: placementContextMocks.resolveSessionWorkerPlacementContext,
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  initializeGlobalHookRunner: vi.fn(),
  getGlobalHookRunner: () => hookMocks.runner,
  getGlobalPluginRegistry: () => hookMocks.registry,
  resetGlobalHookRunner: vi.fn(),
}));
// mock-isolation: Reply routing supplies ACP snapshots without initializing live control state.
vi.mock("../../acp/runtime/session-meta-read.js", () => ({
  withAcpSessionEntryRead: async (
    params: Parameters<typeof withAcpSessionEntryRead>[0],
    consume: Parameters<typeof withAcpSessionEntryRead>[1],
  ) =>
    consume(
      completeAcpSessionFixture(acpMocks.readAcpSessionEntry(params), {
        ...params,
        storePath: sessionStoreMocks.resolveSessionStorePathCore(),
      }),
      undefined,
    ),
}));
// mock-isolation: Reply routing supplies ACP snapshots without initializing live control state.
vi.mock("../../acp/runtime/session-meta.js", () => ({
  listAcpSessionEntries: acpMocks.listAcpSessionEntries,
  readAcpSessionEntry: acpMocks.readAcpSessionEntry,
  readAcpSessionEntryAsync: async (params: {
    sessionKey: string;
    agentId?: string;
    cfg?: OpenClawConfig;
  }) => acpMocks.readAcpSessionEntry(params),
  readAcpSessionMetaAsync: async (params: {
    sessionKey: string;
    agentId?: string;
    cfg?: OpenClawConfig;
  }) => acpMocks.readAcpSessionMeta(params),
  prepareAcpSessionControlRead:
    vi.fn<typeof import("../../acp/runtime/session-meta.js").prepareAcpSessionControlRead>(),
  upsertAcpSessionMeta: acpMocks.upsertAcpSessionMeta,
  upsertAcpSessionMetaForControl:
    vi.fn<typeof import("../../acp/runtime/session-meta.js").upsertAcpSessionMetaForControl>(),
}));
vi.mock("../../acp/runtime/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/registry.js")>()),
  getAcpRuntimeBackend: acpMocks.getAcpRuntimeBackend,
  requireAcpRuntimeBackend: acpMocks.requireAcpRuntimeBackend,
  resolveAcpRuntimeBackendOwner: () => undefined,
}));
vi.mock("../../infra/outbound/session-binding-service.js", () => sessionBindingModule);
vi.mock("../../infra/agent-events.js", () => ({
  assertAgentRunLifecycleGenerationCurrent: vi.fn(),
  captureAgentRunLifecycleGeneration: () => "test-generation",
  emitAgentAuditEvent: (params: unknown) => agentEventMocks.emitAgentAuditEvent(params),
  emitAgentEvent: (params: unknown) => agentEventMocks.emitAgentEvent(params),
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  onAgentEvent: (listener: unknown) => agentEventMocks.onAgentEvent(listener),
  // Plain stub, not a spy like onAgentEvent above: no test asserts per-run subscription,
  // and staying out of agentEventMocks keeps the sibling mockReset() calls from clearing
  // this implementation and handing the CLI bridges an undefined unsubscribe.
  onAgentEventForRun: () => () => {},
  registerAgentEventLifecycleRotationHandler: vi.fn(),
  runOncePerAgentRun: <T>(_runId: string, _operation: string, run: () => Promise<T>) => run(),
  withAgentRunLifecycleGeneration: <T>(_generation: string, run: () => T) => run(),
}));
vi.mock("../../plugins/conversation-binding.js", () => ({
  buildPluginBindingDeclinedText: () => "Plugin binding request was declined.",
  buildPluginBindingErrorText: () => "Plugin binding request failed.",
  buildPluginBindingUnavailableText: (binding: { pluginName?: string; pluginId: string }) =>
    `${binding.pluginName ?? binding.pluginId} is not currently loaded.`,
  hasShownPluginBindingFallbackNotice: (
    bindingId: string,
    scope?: { channel: string; accountId: string },
  ) =>
    pluginConversationBindingMocks.shownFallbackNoticeBindingIds.has(
      JSON.stringify([scope?.channel, scope?.accountId, bindingId]),
    ),
  markPluginBindingFallbackNoticeShown: (
    bindingId: string,
    scope?: { channel: string; accountId: string },
  ) => {
    pluginConversationBindingMocks.shownFallbackNoticeBindingIds.add(
      JSON.stringify([scope?.channel, scope?.accountId, bindingId]),
    );
  },
  toPluginConversationBinding: (record: SessionBindingRecord | null | undefined) => {
    if (!record || !isPluginOwnedBindingMetadata(record.metadata)) {
      return null;
    }
    const metadata = record.metadata;
    return {
      bindingId: record.bindingId,
      boundAt: record.boundAt,
      pluginId: metadata.pluginId,
      pluginName: metadata.pluginName,
      pluginRoot: metadata.pluginRoot,
      channel: record.conversation.channel,
      accountId: record.conversation.accountId,
      conversationId: record.conversation.conversationId,
      parentConversationId: record.conversation.parentConversationId,
      data: metadata.data,
    };
  },
}));
vi.mock("./dispatch-acp-manager.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dispatch-acp-manager.runtime.js")>()),
  getAcpSessionManager: () => acpManagerRuntimeMocks.getAcpSessionManager(),
  readAcpSessionEntryAsync: async (params: {
    sessionKey: string;
    agentId?: string;
    cfg?: OpenClawConfig;
  }) => acpMocks.readAcpSessionEntry(params),
}));
vi.mock("../../tts/tts.js", () => ({
  maybeApplyTtsToPayload: (params: unknown) => ttsMocks.maybeApplyTtsToPayload(params),
  normalizeTtsAutoMode: (value: unknown) => ttsMocks.normalizeTtsAutoMode(value),
  resolveTtsConfig: (cfg: OpenClawConfig) => ttsMocks.resolveTtsConfig(cfg),
}));
vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: (params: unknown) => ttsMocks.maybeApplyTtsToPayload(params),
}));
vi.mock("./reply-media-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-media-paths.js")>()),
  createReplyMediaContext: () => ({
    normalizePayload: (payload: unknown) => payload,
  }),
  createReplyMediaPathNormalizer: (params: unknown) =>
    replyMediaPathMocks.createReplyMediaPathNormalizer(params),
}));
vi.mock("./stage-sandbox-media.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stage-sandbox-media.js")>()),
  stageSandboxMedia: (params: unknown) => stageSandboxMediaMocks.stageSandboxMedia(params),
}));
vi.mock("../../agents/runtime-plugins.js", () => ({
  loadAgentRuntimePluginRegistryHandle: runtimePluginMocks.loadAgentRuntimePluginRegistryHandle,
}));
vi.mock("./conversation-binding-input.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./conversation-binding-input.js")>()),
  resolveConversationBindingAccountIdFromMessage:
    conversationBindingMocks.resolveConversationBindingAccountIdFromMessage,
  resolveConversationBindingChannelFromMessage:
    conversationBindingMocks.resolveConversationBindingChannelFromMessage,
  resolveConversationBindingContextFromAcpCommand:
    conversationBindingMocks.resolveConversationBindingContextFromAcpCommand,
  resolveConversationBindingContextFromMessage:
    conversationBindingMocks.resolveConversationBindingContextFromMessage,
}));
vi.mock("./dispatch-acp-transcript.runtime.js", () => ({
  persistAcpDispatchTranscript: (params: unknown) =>
    transcriptMocks.persistAcpDispatchTranscript(params),
}));
vi.mock("../../config/sessions/transcript.js", () => ({
  appendAssistantMessageToSessionTranscript: (params: unknown) =>
    transcriptMocks.appendAssistantMessageToSessionTranscript(params),
}));
vi.mock("../../tts/tts-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-config.js")>()),
  normalizeTtsAutoMode: (value: unknown) => ttsMocks.normalizeTtsAutoMode(value),
  resolveConfiguredTtsMode: (cfg: OpenClawConfig) => ttsMocks.resolveTtsConfig(cfg).mode,
  resolveEffectiveTtsConfig: (cfg: OpenClawConfig) => cfg.tts ?? {},
  shouldCleanTtsDirectiveText: () => true,
  shouldAttemptTtsPayload: () => true,
}));
// mock-isolation: Dispatch fixtures supply prepared preferences without opening the shared-state worker.
vi.mock("../../tts/tts-preferences.js", () => ({
  prepareTtsPreferences: async () => ({}),
}));

export const noAbortResult = { handled: false, aborted: false } as const;
export const emptyConfig = {} as OpenClawConfig;

const fixtureDispatchers = new Set<ReplyDispatcher>();
afterEach(() => {
  for (const dispatcher of fixtureDispatchers) {
    dispatcher.markComplete();
  }
  fixtureDispatchers.clear();
});

export function createDispatcher(): ReplyDispatcher {
  const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
  fixtureDispatchers.add(dispatcher);
  vi.spyOn(dispatcher, "sendToolResult");
  vi.spyOn(dispatcher, "sendBlockReply");
  vi.spyOn(dispatcher, "sendFinalReply");
  vi.spyOn(dispatcher, "appendBeforeDeliver");
  vi.spyOn(dispatcher, "waitForIdle");
  // Admission counts are explicit inputs in these fixtures; delivery receipts stay core-owned.
  vi.spyOn(dispatcher, "getQueuedCounts").mockImplementation(() => ({
    tool: 0,
    block: 0,
    final: 0,
  }));
  vi.spyOn(dispatcher, "getFailedCounts");
  vi.spyOn(dispatcher, "markComplete");
  return dispatcher;
}

export function resetPluginTtsAndThreadMocks() {
  askUserMocks.isAskUserPromptPending.mockReset().mockResolvedValue(true);
  pluginConversationBindingMocks.shownFallbackNoticeBindingIds.clear();
  ttsMocks.state.synthesizeFinalAudio = false;
  ttsMocks.state.synthesizeToolAudio = false;
  ttsMocks.maybeApplyTtsToPayload.mockReset().mockImplementation(ttsMocks.applyTtsToPayload);
  ttsMocks.normalizeTtsAutoMode
    .mockReset()
    .mockImplementation((value: unknown) => (typeof value === "string" ? value : undefined));
  ttsMocks.resolveTtsConfig.mockReset().mockReturnValue({ mode: "final" });
  replyMediaPathMocks.createReplyMediaPathNormalizer
    .mockReset()
    .mockReturnValue(async (payload: ReplyPayload) => payload);
  threadInfoMocks.parseSessionThreadInfo
    .mockReset()
    .mockImplementation(parseGenericThreadSessionInfo);
}

export function setDiscordTestRegistry() {
  const discordTestPlugin = {
    ...createChannelTestPluginBase({
      id: "discord",
      capabilities: { chatTypes: ["direct"], nativeCommands: true },
    }),
    outbound: {
      deliveryMode: "direct",
      shouldSuppressLocalPayloadPrompt: () => false,
    },
  };
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordTestPlugin }]),
  );
}

export function createHookCtx() {
  return buildTestCtx({
    Body: "hello",
    BodyForAgent: "hello",
    BodyForCommands: "hello",
    From: "user1",
    Surface: "telegram",
    ChatType: "private",
    SessionKey: "agent:test:session",
  });
}
