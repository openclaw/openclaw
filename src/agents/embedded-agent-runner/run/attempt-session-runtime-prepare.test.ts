import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildSessionContext } from "../../../../packages/agent-core/src/harness/session/session.js";
import { awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { SessionEntryCohortReader } from "../../../config/sessions/session-entry-read-runtime.types.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptReader,
} from "../../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../../../plugins/runtime/generation-scope.js";
import * as processExec from "../../../process/exec.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import {
  closeAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { createOpenClawCodingToolsInternal } from "../../agent-tools.js";
import { buildCodeModeCatalogPrompt } from "../../code-mode.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { commandResult } from "../../github-identity.test-support.js";
import {
  clearNativeGitHubTokenCache,
  refreshNativeGitHubConfiguration,
} from "../../github-read-identity.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { modelCatalogRowToEntry } from "../../model-catalog-entry.js";
import { loadManifestModelProviderConfigs } from "../../model-catalog-manifest.js";
import { capturePreparedModelRuntimeCatalog } from "../../prepared-model-runtime.capture.js";
import { prepareModelCatalogPublication } from "../../prepared-model-runtime.catalog-publication.js";
import { createCatalogInventoryPublisher } from "../../prepared-model-runtime.catalog-source.js";
import type { PreparedModelRuntimeOwner } from "../../prepared-model-runtime.types.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import { AuthStorage } from "../../sessions/auth-storage.core.js";
import type { ToolDefinition } from "../../sessions/extensions/types.js";
import { ModelRegistry } from "../../sessions/model-registry.core.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import {
  sessionManagerReadToolResultProjectionEntries,
  sessionManagerReadTranscriptBranch,
} from "../../sessions/session-manager-view-types.js";
import { createMcpStubTool, createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import {
  createToolSearchTools,
  applyToolSearchCatalog,
  resolveToolSearchConfig,
} from "../../tool-search.js";
import { createGitHubPublishTool } from "../../tools/github-publish-tool.js";
import { createEmptyPreparedModelRuntimeFixture } from "../model.fixture.test-support.js";
import { buildInlineProviderModels } from "../model.inline-provider.js";
import { resolveModelAsync } from "../model.js";
import { resolveBundledStaticCatalogModel } from "../model.static-catalog.js";
import type * as SessionPromptState from "../session-prompt-state.js";
import { prepareEmbeddedAttemptClientTools } from "./attempt-client-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { buildAttemptSystemPrompt } from "./attempt-system-prompt.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";

const mocks = vi.hoisted(() => ({
  createAnthropicPayloadLogger: vi.fn(),
  createCacheTrace: vi.fn(),
  createSessionSettleTracker: vi.fn(),
  retainSessionPromptState: vi.fn(),
  installContextGuards: vi.fn(),
  prepareAgentSession: vi.fn(),
  prepareSessionBoundary: vi.fn(),
  prepareSessionManager: vi.fn(),
  createTrajectory: vi.fn(),
  trajectoryMetadata: vi.fn((_input: unknown) => ({ trace: "metadata" })),
  trajectoryPath: vi.fn<
    typeof import("./attempt-transcript-helpers.js").resolveAttemptTrajectorySessionFile
  >(async () => "/tmp/trajectory.jsonl"),
  prepareTransport: vi.fn(),
  restoreProjections: vi.fn(),
  readToolUsage: vi.fn(
    async (): Promise<{ toolId: string; score: number; updatedAt: number }[]> => [],
  ),
}));

vi.mock("../../anthropic-payload-log.js", () => ({
  createAnthropicPayloadLogger: mocks.createAnthropicPayloadLogger,
}));
vi.mock("../../../config/sessions/tool-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions/tool-usage.js")>()),
  readAgentToolUsageForRanking: async () => ({ rows: await mocks.readToolUsage(), firstSeen: {} }),
}));
vi.mock("../../cache-trace.js", () => ({ createCacheTrace: mocks.createCacheTrace }));
vi.mock("../session-prompt-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-prompt-state.js")>()),
  retainEmbeddedSessionPromptState: mocks.retainSessionPromptState,
}));
vi.mock("../tool-result-truncation.js", () => ({
  restoreCacheTtlToolResultProjections: mocks.restoreProjections,
}));
vi.mock("./attempt-setup.js", () => ({
  installEmbeddedAttemptContextGuards: mocks.installContextGuards,
}));
vi.mock("./attempt-session-prepare.js", () => ({
  prepareEmbeddedAttemptAgentSession: mocks.prepareAgentSession,
  prepareEmbeddedAttemptSessionBoundary: mocks.prepareSessionBoundary,
  prepareEmbeddedAttemptSessionManager: mocks.prepareSessionManager,
}));
vi.mock("./attempt-session-settle.js", () => ({
  createEmbeddedAttemptSessionSettleTracker: mocks.createSessionSettleTracker,
}));
vi.mock("./attempt-stream-settle.js", () => ({
  prepareEmbeddedAttemptTransport: mocks.prepareTransport,
}));
// mock-isolation: Recorder persistence is outside the attempt metadata contract.
vi.mock("../../../trajectory/runtime.js", () => ({
  createTrajectoryRuntimeRecorder: mocks.createTrajectory,
}));
// mock-isolation: Capture attempt metadata without collecting real session/runtime metadata.
vi.mock("../../../trajectory/metadata.js", () => ({
  buildTrajectoryRunMetadata: mocks.trajectoryMetadata,
}));
// mock-isolation: Supply a synthetic transcript path without opening the session store.
vi.mock("./attempt-transcript-helpers.js", () => ({
  resolveAttemptTrajectorySessionFile: mocks.trajectoryPath,
}));

import { resolveTranscriptPolicy } from "../../transcript-policy.js";
import { persistSessionSystemPrompt } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import {
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
} from "./runtime-context-prompt.js";

type PrepareInput = Parameters<typeof prepareEmbeddedAttemptSessionRuntime>[0];
const trajectoryRoots = createTempDirTracker();
let trajectoryAdmission: ReturnType<typeof prepareSystemAgentRunAdmission>;
let admittedRunContext: PrepareInput["attempt"]["admittedRunContext"];

function createCheckpointWriter(entries: SessionEntry[], prefix: string) {
  return async (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data,
      id: `${prefix}-${entries.length}`,
      parentId: null,
      timestamp: "2026-10-01T00:00:00Z",
    });
  };
}

function createHistoryFixture(messages?: ReturnType<typeof buildSystemUpdateMessage>[]) {
  const fixture = createFixture();
  fixture.transcriptPolicy.inHistorySystemUpdates = true;
  const entries: SessionEntry[] = [];
  const appendCustomEntryAsync = createCheckpointWriter(entries, "marker");
  Object.assign(fixture.sessionManager, {
    [sessionManagerReadTranscriptBranch]: () => entries,
    getSessionTarget: () => undefined,
    getSessionId: () => "history-session",
    appendCustomEntryAsync,
  });
  const agentState = { messages: messages ?? [] };
  Object.assign(fixture.activeSession, { agent: { state: agentState } });
  if (messages) {
    Object.assign(fixture.sessionManager, {
      [sessionManagerReadToolResultProjectionEntries]: () => entries,
    });
    Object.defineProperty(fixture.activeSession, "messages", { get: () => agentState.messages });
  }
  const persist = (runtime: Awaited<ReturnType<typeof prepareEmbeddedAttemptSessionRuntime>>) =>
    persistSessionSystemPrompt(runtime.sessionPromptState, appendCustomEntryAsync);
  const recordUpdate = (update: ReturnType<typeof buildSystemUpdateMessage>) => {
    entries.push({
      type: "custom_message",
      customType: update.customType,
      content: update.content,
      details: update.details,
      display: false,
      id: `update-${entries.length}`,
      parentId: null,
      timestamp: "2026-10-01T00:00:00Z",
    });
  };
  return { ...fixture, entries, appendCustomEntryAsync, agentState, persist, recordUpdate };
}

function createFixture() {
  const order: string[] = [];
  const activeMarker = { type: "custom", customType: "openclaw.cache-ttl", data: "active" };
  const f = {
    order,
    sessionManager: {
      [sessionManagerReadTranscriptBranch]: () => [activeMarker],
      getBoundaryCount: () => 0,
      [sessionManagerReadToolResultProjectionEntries]: () => [activeMarker],
    },
    activeSession: {
      messages: [{ role: "user" }, { role: "assistant" }],
      sessionId: "active-session",
    },
    promptState: { toolResults: { projected: true } },
    abortActiveSession: vi.fn(async () => undefined),
    buildAbortSettlePromise: vi.fn(() => null),
    contextGuards: { remove: vi.fn() },
    trajectoryRecorder: { kind: "trajectory", recordEvent: vi.fn() },
    transcriptPolicy: { repairToolUseResultPairing: true, inHistorySystemUpdates: false },
    getUserTranscriptContexts: vi.fn(() => []),
    onSessionYieldReady: vi.fn(() => order.push("own-yield")),
    externalAbortController: {
      setActiveSessionAbort: vi.fn(() => order.push("arm-session-abort")),
    },
  };
  const agentSession = {
    activeSession: f.activeSession,
    clientToolDefs: [{ name: "read" }, { name: "write" }],
    setActiveSessionSystemPrompt: vi.fn(),
  };
  const promptStateLease = { state: f.promptState, [Symbol.dispose]: vi.fn() };
  const transport = {
    compactionReplayEnabled: true,
    effectivePromptCacheRetention: "long",
  };
  mocks.prepareSessionManager.mockImplementation(async (input) => {
    order.push("manager");
    input.onSessionManagerCreated(f.sessionManager);
    return {
      isOpenAIResponsesApi: true,
      preparedUserTurnMessage: { role: "user", content: "hello" },
      sessionManager: f.sessionManager,
      transcriptPolicy: f.transcriptPolicy,
      userMessageBoundary: {
        getUserTranscriptContexts: f.getUserTranscriptContexts,
        preparedUserTurnMessage: { role: "user", content: "hello" },
      },
    };
  });
  mocks.prepareAgentSession.mockImplementation(async (input) => {
    order.push("agent-session");
    input.onSessionCreated(f.activeSession);
    input.onSystemPromptChanged("runtime prompt");
    return agentSession;
  });
  const stage =
    <T>(name: string, value: T) =>
    () => {
      order.push(name);
      return value;
    };
  mocks.prepareSessionBoundary.mockImplementation(stage("boundary", {}));
  mocks.retainSessionPromptState.mockImplementation(stage("prompt-state", promptStateLease));
  mocks.createSessionSettleTracker.mockImplementation(
    stage("settle-tracker", {
      abortActiveSession: f.abortActiveSession,
      buildAbortSettlePromise: f.buildAbortSettlePromise,
    }),
  );
  mocks.installContextGuards.mockImplementation(stage("context-guards", f.contextGuards));
  mocks.createCacheTrace.mockImplementation(stage("cache-trace", {}));
  mocks.createAnthropicPayloadLogger.mockImplementation(stage("payload-logger", {}));
  mocks.createTrajectory.mockImplementation(async () =>
    stage("trajectory", f.trajectoryRecorder)(),
  );
  mocks.prepareTransport.mockImplementation(async () => stage("transport", transport)());

  const resources = new Proxy<PrepareInput["resources"]>(
    { trajectoryRecorder: null, buildAbortSettlePromise: () => null },
    {
      set: (target, key, value) => {
        order.push(`own-${String(key)}`);
        return Reflect.set(target, key, value);
      },
    },
  );
  const input = {
    attempt: {
      config: {},
      admittedRunContext,
      fastMode: true,
      workspaceDir: "/tmp/workspace",
      sessionFile: "/tmp/session.jsonl",
      sessionKey: "agent:main:session-1",
      model: { api: "openai-responses" },
      modelId: "gpt-5",
      provider: "openai",
      runId: "run-1",
      sessionId: "session-1",
    },
    agentDir: "/agent",
    isRawModelRun: false,
    resolveActiveContextEnginePluginId: vi.fn(),
    setup: {
      prepStages: { mark: vi.fn() },
      sessionAgentId: "main",
      effectiveWorkspace: "/tmp/workspace",
    },
    toolBase: {
      codeModeControlsEnabledForRun: false,
      toolSearchConfig: resolveToolSearchConfig({ tools: { toolSearch: false } }),
    },
    toolCatalog: {
      installToolListingPin: vi.fn(async () => false),
      effectiveTools: [],
      toolSearchRunPlan: { replayAllowedToolNames: new Set(["read"]) },
    },
    bundleTools: { clientTools: [], uncompactedEffectiveTools: [] },
    prepareSystemPrompt: async () => ({ systemPromptText: "initial prompt" }),
    sessionLock: {
      transcriptLifecycle: {},
      ownedTranscriptWriteContext: {
        withTranscriptWrite: async (operation: () => unknown) => await operation(),
      },
      withOwnedTranscriptWrite: vi.fn(async (operation: () => unknown) => {
        order.push("owned-boundary");
        return await operation();
      }),
    },
    runAbortSignal: new AbortController().signal,
    externalAbortController: f.externalAbortController,
    resources,
    onSessionYieldReady: f.onSessionYieldReady,
  } as unknown as PrepareInput;

  const prepare = () => prepareEmbeddedAttemptSessionRuntime(input);
  return { ...f, agentSession, input, resources, promptStateLease, prepare };
}

beforeEach(async () => {
  vi.clearAllMocks();
  trajectoryAdmission = prepareSystemAgentRunAdmission({}, "run-1", "main", "trajectory-test");
  admittedRunContext = await trajectoryAdmission.admit("embedded");
});
afterEach(async () => {
  trajectoryAdmission.close();
  await closeOpenClawAgentDatabasesAsync();
  vi.unstubAllEnvs();
  trajectoryRoots.cleanup();
});

describe("prepareEmbeddedAttemptSessionRuntime", () => {
  it("keeps a preferred model's first-turn Code Mode prefix through catalog publication", async () => {
    const fixture = createHistoryFixture();
    const promptOwner = await vi.importActual<typeof SessionPromptState>(
      "../session-prompt-state.js",
    );
    mocks.retainSessionPromptState.mockImplementation(promptOwner.retainEmbeddedSessionPromptState);
    const workspaceDir = trajectoryRoots.make("openclaw-cold-code-mode-");
    const googleRoot = path.resolve(import.meta.dirname, "../../../../extensions/google");
    const loaded = loadPluginManifest(googleRoot);
    if (!loaded.ok) {
      throw new Error(loaded.error);
    }
    const metadataSnapshot = createPluginMetadataSnapshotFixture({
      plugins: [{ ...loaded.manifest, rootDir: googleRoot }],
    });
    const provider = "google";
    const modelId = "gemini-4-neon";
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: { allow: ["google"], entries: { google: { enabled: true } } },
      tools: { allow: ["read", "write", "edit", "exec", "process"] },
      models: {
        providers: {
          google: {
            api: "google-generative-ai",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            models: [
              {
                id: modelId,
                name: "Inline Neon",
                reasoning: true,
                input: ["text"],
                contextWindow: 1_048_576,
                maxTokens: 8192,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    };
    const descriptor = expectDefined(
      resolveBundledStaticCatalogModel({
        provider,
        modelId,
        cfg: config,
        metadataSnapshot,
        includeRuntimeDiscovery: true,
      }),
      "manifest Neon descriptor",
    );
    const template = ModelRegistry.create(
      AuthStorage.inMemory(),
      path.join(workspaceDir, "models.json"),
      {
        config,
        modelsJsonContents: null,
        pluginCatalogs: [],
        pluginMetadataSnapshot: metadataSnapshot,
        staticProviderConfigs: loadManifestModelProviderConfigs({
          config,
          metadataSnapshot,
          providerIds: [provider],
        }),
      },
    );
    const inventoryOwner: Pick<PreparedModelRuntimeOwner, "catalogInventory"> = {};
    const publish = createCatalogInventoryPublisher(inventoryOwner);
    const source = {
      ...createEmptyPreparedModelRuntimeFixture({
        agentDir: workspaceDir,
        config,
        metadataSnapshot,
        createStores: (publishedModels, selectedModel) => {
          const authStorage = AuthStorage.inMemory();
          return {
            authStorage,
            modelRegistry: template.fork(authStorage, publishedModels, selectedModel),
          };
        },
      }),
      inlineProviderModels: buildInlineProviderModels(config.models?.providers ?? {}),
      readPublishedModels: () => inventoryOwner.catalogInventory?.runtimeModels,
      readFullModelCatalog: () => inventoryOwner.catalogInventory?.catalog,
    };
    let emittedTools: ToolDefinition[] = [];
    const createSession = expectDefined(
      mocks.prepareAgentSession.getMockImplementation(),
      "session fixture",
    );
    mocks.prepareAgentSession.mockImplementation(async (input) => {
      emittedTools = prepareEmbeddedAttemptClientTools({
        attempt: input.attempt,
        ...input.clientToolPreparation,
      }).allCustomTools;
      return createSession(input);
    });
    onTestFinished(() => {
      clearRuntimeConfigSnapshot();
      fixture.resources.promptStateLease?.[Symbol.dispose]();
      promptOwner.clearEmbeddedSessionPromptStates([fixture.input.attempt.sessionId]);
    });
    setRuntimeConfigSnapshot(config);
    const renderTurn = async (runId: string) => {
      fixture.resources.promptStateLease?.[Symbol.dispose]();
      const admitted = capturePreparedModelRuntimeCatalog(source, source);
      return withPluginRuntimeGenerationScope(admitted, async () => {
        const resolution = await resolveModelAsync(provider, modelId, workspaceDir, config, {
          preparedModelRuntime: admitted,
          skipAgentDiscovery: true,
          skipProviderRuntimeHooks: true,
        });
        const model = expectDefined(resolution.model, resolution.error ?? "resolved Neon");
        Object.assign(fixture.input.attempt, {
          config,
          model,
          modelId,
          provider,
          runId,
          workspaceDir,
          preparedModelRuntime: admitted,
        });
        fixture.input.setup = createAttemptSetupFixture({
          effectiveWorkspace: workspaceDir,
          effectiveCwd: workspaceDir,
        });
        const runtime = createAgentHarnessToolSurfaceRuntimeCore({
          config,
          model,
          modelProvider: provider,
          modelId,
          agentId: "main",
          sessionKey: fixture.input.attempt.sessionKey,
          modelToolsEnabled: true,
        });
        onTestFinished(runtime.cleanup);
        fixture.input.bundleTools.uncompactedEffectiveTools = createOpenClawCodingToolsInternal({
          config,
          modelProvider: provider,
          modelId,
          workspaceDir,
          sessionKey: fixture.input.attempt.sessionKey,
          wrapBeforeToolCallHook: false,
        });
        Object.assign(fixture.input.toolBase, {
          toolSurfaceRuntime: runtime,
          toolsEnabled: true,
          codeModeControlsEnabledForRun: runtime.plan.codeModeControlsEnabled,
          toolSearchControlsEnabledForRun: runtime.plan.toolSearchControlsEnabled,
          toolSearchConfig: runtime.plan.toolSearchConfig,
          toolSearchRuntimeConfig: runtime.plan.toolSearchRuntimeConfig,
          toolSearchCatalogRef: runtime.toolSearchCatalogRef,
          localModelLeanPreserveToolNames: [],
          runtimeCapabilityProfile: resolveConversationCapabilityProfile({
            config,
            agentId: "main",
          }),
        });
        fixture.input.toolCatalog = await prepareEmbeddedAttemptToolCatalog({
          attempt: fixture.input.attempt,
          setup: fixture.input.setup,
          preparedToolBase: fixture.input.toolBase,
          bundleTools: fixture.input.bundleTools,
          abortSignal: fixture.input.runAbortSignal,
          executeCodeModeTool: async () => {
            throw new Error("No tool execution in prefix proof");
          },
        });
        const prompt = await buildAttemptSystemPrompt({
          isRawModelRun: false,
          embeddedSystemPrompt: {
            workspaceDir,
            config,
            agentId: "main",
            tools: fixture.input.toolCatalog.effectiveTools,
            codeModeActive: runtime.plan.codeModeControlsEnabled,
          },
          transformSystemPrompt: (text) => text,
        });
        fixture.input.prepareSystemPrompt = async () => ({
          runtimeChannel: undefined,
          runtimeInfo: { model: `${provider}/${modelId}` },
          systemPromptReport: undefined,
          systemPromptText: prompt.systemPrompt,
        });
        const session = await fixture.prepare();
        const preparedPrompt = await expectDefined(
          session.prepareSystemPromptUpdate,
          "prompt owner",
        )(prompt.systemPrompt);
        preparedPrompt.commit?.();
        await fixture.persist(session);
        const exec = expectDefined(
          emittedTools.find((tool) => tool.name === "exec"),
          "session exec",
        );
        return {
          tools: JSON.stringify(
            emittedTools.map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
          ),
          systemText: preparedPrompt.systemPrompt,
          execParameters: exec.parameters,
        };
      });
    };
    const first = await renderTurn("cold-neon-1");
    expect
      .soft(first.execParameters, "turn 1 must use Code Mode from manifest facts")
      .toMatchObject({
        required: ["code"],
      });
    const catalogEntry = modelCatalogRowToEntry(descriptor);
    const publication = prepareModelCatalogPublication(
      {
        entries: [catalogEntry],
        routeVariants: [catalogEntry],
        providerOutcomes: [{ provider, status: "ready", listedModelIds: [modelId] }],
      },
      new Map([[provider, [descriptor]]]),
      inventoryOwner.catalogInventory,
      {
        providerAuthLabels: new Map(),
        authStore: { version: 1, profiles: {} },
        authModes: { google: "api_key" },
        credentials: { google: { type: "api_key", key: "synthetic-catalog-key" } },
      },
      (id) => id,
    );
    publish({
      ...publication,
      key: "neon-catalog",
      pluginFingerprint: "google-manifest",
      nativeSource: "none",
      providers: new Map([[provider, { source: "fixture", credentials: "fixture" }]]),
    });
    const second = await renderTurn("cold-neon-2");
    expect
      .soft(second.tools, "catalog publication must not replace the session tools")
      .toBe(first.tools);
    expect(second.systemText, "catalog publication must not replace the full system text").toBe(
      first.systemText,
    );
  });

  it.each([false, true])(
    "keeps established GitHub listing through async discovery and refreshes on config change (codeMode=%s)",
    async (codeMode) => {
      const fixture = createHistoryFixture();
      const owner = await vi.importActual<typeof import("../session-prompt-state.js")>(
        "../session-prompt-state.js",
      );
      mocks.retainSessionPromptState.mockImplementation(owner.retainEmbeddedSessionPromptState);
      vi.stubEnv("GH_TOKEN", undefined);
      vi.stubEnv("GITHUB_TOKEN", undefined);
      const native = vi
        .spyOn(processExec, "runCommandBuffered")
        .mockResolvedValue(commandResult("", 1));
      clearNativeGitHubTokenCache();
      onTestFinished(() => {
        native.mockRestore();
        clearNativeGitHubTokenCache();
        clearRuntimeConfigSnapshot();
        fixture.resources.promptStateLease?.[Symbol.dispose]();
        owner.clearEmbeddedSessionPromptStates([fixture.input.attempt.sessionId]);
      });
      let emitted = "";
      const createSession = mocks.prepareAgentSession.getMockImplementation()!;
      mocks.prepareAgentSession.mockImplementation(async (input) => {
        const prepared = prepareEmbeddedAttemptClientTools({
          attempt: input.attempt,
          ...input.clientToolPreparation,
        });
        emitted = JSON.stringify(
          prepared.allCustomTools.map(({ name, description, parameters }) => ({
            name,
            description,
            parameters,
          })),
        );
        return createSession(input);
      });
      const baseConfig = {
        agents: { entries: { main: {} } },
        tools: { codeMode, toolSearch: false },
      };
      let config: NonNullable<PrepareInput["attempt"]["config"]> = baseConfig;
      setRuntimeConfigSnapshot(config);
      const render = async (trigger: "user" | "event", sandboxed = false) => {
        fixture.resources.promptStateLease?.[Symbol.dispose]();
        Object.assign(fixture.input.attempt, {
          config,
          trigger,
          model: makeProviderModelFixture({
            provider: "openai",
            id: "listing-proof",
            baseUrl: "http://127.0.0.1:1",
            api: "openai-responses",
          }),
        });
        const sandbox = sandboxed ? createSandboxTestContext() : null;
        fixture.input.setup = createAttemptSetupFixture({ sandbox });
        const runtime = createAgentHarnessToolSurfaceRuntimeCore({
          config,
          agentId: "main",
          sessionKey: fixture.input.attempt.sessionKey,
          modelToolsEnabled: true,
        });
        onTestFinished(runtime.cleanup);
        const tools = createOpenClawCodingToolsInternal({
          config,
          sessionKey: fixture.input.attempt.sessionKey,
          githubPublicationAvailable: true,
          githubPublicationConfigurationAware: true,
          wrapBeforeToolCallHook: false,
        })
          .filter((tool) => tool.name.startsWith("github_"))
          .map((tool) =>
            sandbox && tool.name === "github_publish" ? createGitHubPublishTool({ sandbox }) : tool,
          );
        fixture.input.bundleTools.uncompactedEffectiveTools = tools;
        Object.assign(fixture.input.toolBase, {
          toolSurfaceRuntime: runtime,
          toolsEnabled: true,
          codeModeControlsEnabledForRun: codeMode,
          toolSearchControlsEnabledForRun: false,
          toolSearchConfig: runtime.plan.toolSearchConfig,
          toolSearchRuntimeConfig: config,
          toolSearchCatalogRef: runtime.toolSearchCatalogRef,
          localModelLeanPreserveToolNames: [],
          runtimeCapabilityProfile: resolveConversationCapabilityProfile({
            config,
            agentId: "main",
          }),
        });
        fixture.input.toolCatalog = await prepareEmbeddedAttemptToolCatalog({
          attempt: fixture.input.attempt,
          setup: fixture.input.setup,
          preparedToolBase: fixture.input.toolBase,
          bundleTools: fixture.input.bundleTools,
          abortSignal: fixture.input.runAbortSignal,
          executeCodeModeTool: async () => ({ content: [], details: {} }),
        });
        fixture.input.prepareSystemPrompt = async () =>
          ({
            systemPromptText: "initial prompt",
            prepareToolPrompt: async () => (prompt: string) => prompt,
          }) as never;
        const prepared = await fixture.prepare();
        const publication =
          runtime.toolSearchCatalogRef?.current?.entries.find(
            (entry) => entry.name === "github_publish",
          )?.tool ??
          fixture.input.toolCatalog.effectiveTools.find((tool) => tool.name === "github_publish");
        const result = {
          publicationSchema: publication?.parameters,
          definitions: emitted,
          catalog: buildCodeModeCatalogPrompt(
            { config, catalogRef: runtime.toolSearchCatalogRef },
            runtime.toolSearchCatalogRef?.current?.entries ?? [],
          ),
        };
        (await prepared.prepareSystemPromptUpdate!("listing proof")).commit?.();
        await owner.persistSessionSystemPrompt(prepared.sessionPromptState, (customType, data) =>
          fixture.appendCustomEntryAsync(customType, structuredClone(data)),
        );
        return result;
      };
      const initial = await render("user");
      native.mockImplementation(async (argv) =>
        commandResult(argv[2] === "status" ? '{"hosts":{}}' : "", argv[2] === "status" ? 0 : 1),
      );
      await refreshNativeGitHubConfiguration();
      expect(await render("event")).toEqual(initial);
      native.mockResolvedValue(commandResult("", 1));
      await refreshNativeGitHubConfiguration();
      expect(await render("user")).toEqual(initial);
      native.mockImplementation(async (argv) =>
        commandResult(argv[2] === "status" ? '{"hosts":{}}' : "", argv[2] === "status" ? 0 : 1),
      );
      await refreshNativeGitHubConfiguration();
      config = {
        ...config,
        tools: { ...config.tools, github: { profileId: "ghp_11111111111111111111111111111111" } },
      };
      setRuntimeConfigSnapshot(config);
      await render("user");
      const rebound = await render("event", true);
      expect(rebound.publicationSchema).not.toHaveProperty("properties.workspacePath");
      config = baseConfig;
      setRuntimeConfigSnapshot(config);
      const refreshed = await render("user");
      expect(refreshed).not.toEqual(initial);
      expect(refreshed.publicationSchema).toMatchObject({
        properties: { action: { enum: ["readiness"] } },
      });
      native.mockResolvedValue(commandResult("", 1));
      await refreshNativeGitHubConfiguration();
      expect(await render("event")).toEqual(refreshed);
      expect(await render("user")).toEqual(refreshed);
      fixture.input.toolCatalog.refreshTools(() => {});
      const latest = mocks.prepareAgentSession.mock.calls.at(-1)![0];
      const toolRefresh = prepareEmbeddedAttemptClientTools({
        attempt: latest.attempt,
        ...latest.clientToolPreparation,
      });
      expect(
        toolRefresh.allCustomTools.find((tool) => tool.name === "github_publish")?.parameters,
      ).toMatchObject({
        properties: { action: { enum: expect.arrayContaining(["publish"]) } },
      });
    },
  );
  it.each([false, true])(
    "reads learned MCP usage only with the lab on and keeps tool_search fixed (%s)",
    async (enabled) => {
      const fixture = createFixture();
      const config = { tools: { toolSearch: { mode: "tools" as const } } };
      const catalogRef = {};
      const mcpTools = Array.from({ length: 400 }, (_, index) =>
        createMcpStubTool("granola", `op_${index}`, "Reads meeting notes for the caller."),
      );
      const controls = createToolSearchTools({ config, runtimeConfig: config, catalogRef });
      const { tools } = applyToolSearchCatalog({
        tools: [...controls, ...mcpTools],
        config,
        catalogRef,
      });
      const searchDescription = (list: { name: string; description: string }[]) =>
        list.find((tool) => tool.name === "tool_search")!.description;
      // The MCP directory lives in the system prompt; tool_search stays the bare definition.
      const description = searchDescription(controls);
      expect(searchDescription(tools)).toBe(description);
      const usage = (tool: string) => [{ toolId: `mcp:granola:${tool}`, score: 4, updatedAt: 1 }];
      mocks.readToolUsage.mockReset().mockResolvedValueOnce(usage("granola__op_321"));
      fixture.input.attempt.config = {
        ...config,
        agents: { defaults: { experimental: { usageRankedToolIndex: enabled } } },
      };
      Object.assign(fixture.input.toolBase, {
        toolSearchCatalogRef: catalogRef,
        fixedListing: true,
      });
      const refreshTools = vi.fn();
      Object.assign(fixture.agentSession, { refreshTools });
      const runtime = await fixture.prepare();
      const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
      const sent = searchDescription(pinTools(tools));
      // A fixed listing never admits a tool a later turn builds (production admitNewTools wiring).
      expect(
        pinTools([...tools, createStubTool("late")]).some(
          (t: { name: string }) => t.name === "late",
        ),
      ).toBe(false);
      if (!enabled) {
        expect(mocks.readToolUsage).not.toHaveBeenCalled();
        expect(sent).toBe(description);
        return;
      }
      expect(mocks.readToolUsage).toHaveBeenCalledOnce();
      expect(sent).toBe(description);
      Object.assign(fixture.sessionManager, {
        getSessionTarget: () => undefined,
        getSessionId: () => "history-session",
        appendCustomEntryAsync: vi.fn(async () => "checkpoint"),
      });
      Object.assign(fixture.activeSession, { agent: { state: { messages: [] } } });
      await runtime.prepareSystemPromptUpdate!("unchanged");
      expect(refreshTools).not.toHaveBeenCalled();
      // Committed compaction refreshes the snapshot; tools re-pin before the next request.
      Object.assign(fixture.sessionManager, {
        [sessionManagerReadTranscriptBranch]: () => [{ type: "compaction", id: "compacted" }],
        getBoundaryCount: () => 1,
      });
      mocks.readToolUsage.mockResolvedValueOnce(usage("granola__op_399"));
      await runtime.prepareSystemPromptUpdate!("unchanged");
      expect(refreshTools).toHaveBeenCalledOnce();
      expect(searchDescription(pinTools(tools))).toBe(description);
    },
  );

  it("passes the frozen ranking to renderers after disabling the lab without a boundary", async () => {
    const fixture = createFixture();
    const first = await fixture.prepare();
    const snapshot = {
      version: 1 as const,
      at: 100,
      orderedToolIds: ["openclaw:core:read"],
      newcomers: { "openclaw:core:read": 100 },
    };
    first.sessionPromptState.usageRanking!.snapshot = snapshot;
    fixture.input.toolBase.toolSearchCatalogRef = {
      current: {
        entries: [
          {
            id: "openclaw:core:read",
            name: "read",
            source: "openclaw",
            description: "read",
            tool: {
              name: "read",
              label: "read",
              description: "read",
              parameters: Type.Object({}),
              execute: async () => ({ content: [], details: {} }),
            },
          },
        ],
        counterScope: "synthetic",
        searchCount: 0,
        describeCount: 0,
        callCount: 0,
      },
    };
    const render = vi.fn<PrepareInput["prepareSystemPrompt"]>(async () => ({
      runtimeChannel: undefined,
      runtimeInfo: { model: "test-model" },
      systemPromptReport: undefined,
      systemPromptText: "unchanged",
    }));
    fixture.input.prepareSystemPrompt = render;
    await fixture.prepare();
    expect(render.mock.calls[0]?.[0]?.()).toBe(snapshot);
  });

  it.each([
    ["proxy", "claude-opus-5", "anthropic-messages", "https://proxy.example.test"],
    ["custom-openai", "gpt-5.4-mini", "openai-completions", "https://compat.example.test/v1"],
    ["google", "gemini-3-pro", "google-generative-ai", "https://generativelanguage.googleapis.com"],
    [
      "amazon-bedrock",
      "anthropic.claude-opus-5",
      "bedrock-converse-stream",
      "https://bedrock-runtime.us-east-1.amazonaws.com",
    ],
  ] as const)(
    "pins the session prompt on %s %s (%s) without in-history system messages",
    async (provider, id, api, baseUrl) => {
      const fixture = createHistoryFixture();
      const model = makeProviderModelFixture({ provider, id, api, baseUrl });
      const policy = resolveTranscriptPolicy({
        config: {},
        directApiKey: true,
        provider: model.provider,
        modelApi: model.api,
        modelId: model.id,
        model,
      });
      expect(policy.inHistorySystemUpdates).toBeFalsy();
      Object.assign(fixture.transcriptPolicy, policy);
      const userTurn = await prepareEmbeddedAttemptSessionRuntime(fixture.input);
      const admitted = await userTurn.prepareSystemPromptUpdate!(
        "## Tooling\n- exec\n- suggest_task",
      );
      admitted.commit?.();
      await fixture.persist(userTurn);
      // An inter-session turn renders without the task-suggestion grant.
      const sendTurn = await prepareEmbeddedAttemptSessionRuntime(fixture.input);
      const next = await sendTurn.prepareSystemPromptUpdate!("## Tooling\n- exec");
      expect(next.systemPrompt).toBe(admitted.systemPrompt);
      expect(next.update?.content).toContain("## Tooling\n- exec");
    },
  );

  it("clears an unsent prompt without reading history when prompt updates remain enabled", async () => {
    const fixture = createHistoryFixture();
    const first = await prepareEmbeddedAttemptSessionRuntime(fixture.input);
    const prompt = await first.prepareSystemPromptUpdate!("## Policy\nUnsent update");
    expectDefined(prompt.commit, "in-history prompt commit")();
    expect(first.sessionPromptState.pendingSystemPrompt?.renderedPrefix).toBe(
      "## Policy\nUnsent update",
    );

    const getBranch = vi.spyOn(fixture.sessionManager, sessionManagerReadTranscriptBranch);
    try {
      const next = await prepareEmbeddedAttemptSessionRuntime(fixture.input);
      expect(getBranch).not.toHaveBeenCalled();
      expect(next.sessionPromptState.pendingSystemPrompt).toBeUndefined();
    } finally {
      getBranch.mockRestore();
    }
  });

  it("re-pins personal bootstrap when the session's selected profile changes between attempts", async () => {
    const fixture = createHistoryFixture();
    mocks.retainSessionPromptState.mockImplementation(() => ({
      state: { toolResults: { projected: true } },
      [Symbol.dispose]: () => {},
    }));
    for (const profile of ["alice", "bob", undefined]) {
      // The series follows the session's selected human; the turn's sender class does not key it.
      fixture.input.attempt.sessionUserProfileId = profile;
      fixture.input.attempt.bootstrapUserProfileId = profile;
      const runtime = await fixture.prepare();
      const prompt = `## User\n${profile ?? "Shared"} guidance`;
      const prepared = await runtime.prepareSystemPromptUpdate!(prompt, true);
      expect(prepared).toMatchObject({ restart: true, systemPrompt: prompt });
      expectDefined(prepared.commit, "in-history prompt commit")();
      await fixture.persist(runtime);
    }
  });

  it.each(["current", "run-revoked", "reader-revoked"] as const)(
    "keeps constructor transcript authority across preparation when %s",
    async (outcome) => {
      const fixture = createFixture();
      const run = new AbortController();
      const readerLifetime = new AbortController();
      const target = {
        agentId: "main",
        sessionKey: "agent:main:context-propagation",
        sessionId: "context-propagation",
        storePath: "/state/openclaw-agent.sqlite",
        env: { OPENCLAW_STATE_DIR: "/state" },
      };
      const reader: SessionEntryCohortReader = {
        database: { agentId: target.agentId, path: target.storePath, env: target.env },
        identity: { key: "file:1:1", canonicalPath: target.storePath },
        sessionKey: target.sessionKey,
        logicalAgentId: target.agentId,
        storePaths: [target.storePath],
        assertCurrent: () => readerLifetime.signal.throwIfAborted(),
        readEntry: async () => {
          throw new Error("Constructor propagation does not execute a database cohort");
        },
        withRead: async () => {
          throw new Error("Constructor propagation does not execute a database cohort");
        },
      };
      fixture.input.sessionLock.ownedTranscriptWriteContext = {
        sessionTarget: target,
        sessionReader: reader,
        assertCommitAllowed: () => run.signal.throwIfAborted(),
        withTranscriptWrite: async (operation) => await operation(),
      };
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      let assertOriginalWriter: (() => void) | undefined;
      mocks.prepareAgentSession.mockImplementationOnce(async (input) => {
        const selected = getOwnedSessionTranscriptReader(target);
        expect(selected).toBe(reader);
        expect(getOwnedSessionTranscriptReader({ ...target, sessionId: "other" })).toBeUndefined();
        assertOriginalWriter = captureOwnedTranscriptWriteAssertion(target);
        entered.resolve();
        await resume.promise;
        selected!.assertCurrent();
        assertOriginalWriter();
        input.onSessionCreated(fixture.activeSession);
        return fixture.agentSession;
      });
      const preparing = fixture.prepare();
      const refused = new Error(`Transcript preparation ${outcome}`);
      try {
        await awaitGateBeforeSettlement(entered.promise, preparing, "Constructor was not reached");
        expect(getOwnedSessionTranscriptReader(target)).toBeUndefined();
        expect(fixture.resources.session).toBeUndefined();
        if (outcome === "run-revoked") {
          run.abort(refused);
        } else if (outcome === "reader-revoked") {
          readerLifetime.abort(refused);
        }
        resume.resolve();
        if (outcome === "current") {
          await preparing;
          expect(fixture.resources.session).toBe(fixture.activeSession);
          run.abort(refused);
          expect(() => assertOriginalWriter!()).toThrow(refused);
        } else {
          await expect(preparing).rejects.toBe(refused);
          expect(fixture.resources.session).toBeUndefined();
        }
      } finally {
        resume.resolve();
        await preparing.catch(() => {});
      }
    },
  );

  it.each(["unadmitted", "append-rejected", "committed-then-rejected"] as const)(
    "re-pins the current rendering after a route retirement is %s",
    async (interruption) => {
      const fixture = createHistoryFixture([]);
      const { entries, agentState, recordUpdate } = fixture;
      let interruptRetirement = false;
      const appendCustomEntryAsync = async (customType: string, data: unknown) => {
        if (interruptRetirement && interruption === "append-rejected") {
          throw new Error("retirement append rejected");
        }
        await fixture.appendCustomEntryAsync(customType, data);
        if (interruptRetirement && interruption === "committed-then-rejected") {
          throw new Error("retirement append committed before rejection");
        }
      };
      Object.assign(fixture.sessionManager, {
        appendCustomEntryAsync,
      });
      const routeR = fixture.input.attempt.modelId;
      const firstRuntime = await fixture.prepare();
      const initial = await firstRuntime.prepareSystemPromptUpdate!("## Policy\nA");
      expectDefined(initial.commit, "in-history prompt commit")();
      await persistSessionSystemPrompt(firstRuntime.sessionPromptState, appendCustomEntryAsync);
      const changed = await firstRuntime.prepareSystemPromptUpdate!("## Policy\nB", true);
      expectDefined(changed.commit, "in-history prompt commit")();
      recordUpdate(changed.update!);
      agentState.messages.push(changed.update!);
      await persistSessionSystemPrompt(firstRuntime.sessionPromptState, appendCustomEntryAsync);
      expect(changed.systemPrompt).toBe("## Policy\nA");

      fixture.input.attempt.modelId = "route-S";
      const secondRuntime = await fixture.prepare();
      interruptRetirement = true;
      const preparedS = secondRuntime.prepareSystemPromptUpdate!("## Policy\nS");
      if (interruption === "unadmitted") {
        await preparedS;
      } else {
        await expect(preparedS).rejects.toThrow("retirement append");
      }
      interruptRetirement = false;
      fixture.input.attempt.modelId = routeR;
      const resumedRuntime = await fixture.prepare();
      const resumed = await resumedRuntime.prepareSystemPromptUpdate!("## Policy\nB", true);
      expect(resumed).toMatchObject({ restart: true });
      expect(resumed.systemPrompt).toBe("## Policy\nB");
      expect(resumed.update).toBeUndefined();
      expect(agentState.messages).toEqual([]);
      expectDefined(resumed.commit, "in-history prompt commit")();
      await persistSessionSystemPrompt(resumedRuntime.sessionPromptState, appendCustomEntryAsync);
      expect(entries.at(-1)).toMatchObject({
        data: { prefix: "## Policy\nB", renderedPrefix: "## Policy\nB" },
      });
      expect(buildSessionContext(entries).messages).toEqual([]);
    },
  );

  it("keeps permission admission retryable and restores a fresh rendering of the pinned policy", async () => {
    const runtimeContext = buildRuntimeContextCustomMessage(
      "Retained turn facts",
      undefined,
      true,
    )!;
    const fixture = createHistoryFixture([
      runtimeContext,
      buildSystemUpdateMessage("Retired override", "prompt-update", false),
    ]);
    const { entries, agentState, recordUpdate, persist } = fixture;
    const permissionNotice = "## Permission change\nWrite access was removed.";
    const prompt = `## Tools\nread\n<!-- openclaw:attempt:PERMISSION -->\n${permissionNotice}\n<!-- /openclaw:attempt:PERMISSION -->`;
    const runtime = await fixture.prepare();
    const prepare = runtime.prepareSystemPromptUpdate!;
    const first = await prepare(prompt);
    expect(first.update?.content).toBe(permissionNotice);
    expect(agentState.messages).toEqual([runtimeContext]);

    // Failed replay admission never calls the returned projection's commit.
    const retry = await prepare(prompt);
    expect(retry.update?.content).toBe(permissionNotice);
    expectDefined(retry.commit, "in-history prompt commit")();
    recordUpdate(retry.update!);
    await persist(runtime);
    expect(buildSessionContext(entries).messages).toContainEqual(
      expect.objectContaining({ role: "custom", content: permissionNotice }),
    );
    expect((await prepare(prompt)).update).toBeUndefined();

    const pinned = retry.systemPrompt;
    const restricted = await prepare("## Tools\nNo tools are available.");
    expectDefined(restricted.commit, "in-history prompt commit")();
    await persist(runtime);
    expect((await prepare(pinned)).update).toBeUndefined();
    const restored = await prepare(pinned, true);
    expect(restored.systemPrompt).toBe(pinned);
    expect(restored.update?.content).toContain("## Tools\nread");
  });

  it("prepares the session runtime in ownership-safe order and keeps prompt state live", async () => {
    const fixture = createFixture();

    const result = await fixture.prepare();

    expect(mocks.restoreProjections).toHaveBeenCalledWith(
      fixture.promptState.toolResults,
      fixture.sessionManager[sessionManagerReadTranscriptBranch](),
    );
    expect(fixture.order.join(" ")).toBe(
      "manager own-sessionManager own-ownsSessionManager prompt-state own-promptStateLease own-getUserTranscriptContexts " +
        "agent-session own-session owned-boundary boundary settle-tracker arm-session-abort " +
        "own-buildAbortSettlePromise own-yield context-guards own-removeToolResultContextGuard cache-trace " +
        "payload-logger trajectory own-trajectoryRecorder transport",
    );
    expect(result.sessionPromptState).toBe(fixture.promptState);
    expect(result.toolResultPromptProjectionState).toBe(fixture.promptState.toolResults);
    expect(result.state).toEqual({
      currentTurnImageFailureCount: 0,
      prePromptMessageCount: 2,
      promptCache: undefined,
      systemPromptText: "runtime prompt",
    });
    expect(mocks.prepareSessionBoundary).toHaveBeenCalledWith(
      expect.objectContaining({
        abortSignal: fixture.input.runAbortSignal,
        getUserTranscriptContexts: fixture.getUserTranscriptContexts,
        preparedUserTurnMessage: { role: "user", content: "hello" },
      }),
    );
    expect(fixture.externalAbortController.setActiveSessionAbort).toHaveBeenCalledWith(
      fixture.abortActiveSession,
    );
    expect(fixture.resources.buildAbortSettlePromise).toBe(fixture.buildAbortSettlePromise);
    expect(fixture.resources.getUserTranscriptContexts).toBe(fixture.getUserTranscriptContexts);
    expect(fixture.onSessionYieldReady).toHaveBeenCalledWith({
      abortActiveSession: fixture.abortActiveSession,
      activeSession: fixture.activeSession,
    });

    result.state.prePromptMessageCount = 7;
    result.state.promptCache = { cacheRead: 3 } as never;
    result.state.systemPromptText = "updated prompt";
    const guardInput = mocks.installContextGuards.mock.calls[0]?.[0];
    expect(guardInput.getPrePromptMessageCount()).toBe(7);
    expect(guardInput.getPromptCache()).toEqual({ cacheRead: 3 });
    expect(guardInput.getPromptCacheRetention()).toBe("long");
    expect(guardInput.getCompactionReplayEnabled()).toBe(true);
    expect(guardInput.getSystemPrompt()).toBe("updated prompt");
    guardInput.onCurrentTurnImageFailure(2);
    guardInput.onCurrentTurnImageFailure(1);
    expect(result.state.currentTurnImageFailureCount).toBe(2);
  });

  it("publishes every cleanup owner before a later transport failure", async () => {
    const fixture = createFixture();
    mocks.prepareTransport.mockRejectedValueOnce(new Error("transport failed"));

    await expect(fixture.prepare()).rejects.toThrow("transport failed");

    expect(fixture.resources.sessionManager).toBe(fixture.sessionManager);
    expect(fixture.resources.promptStateLease).toBe(fixture.promptStateLease);
    expect(fixture.resources.session).toBe(fixture.activeSession);
    expect(fixture.resources.removeToolResultContextGuard).toBe(fixture.contextGuards.remove);
    expect(fixture.resources.buildAbortSettlePromise).toBe(fixture.buildAbortSettlePromise);
    expect(fixture.resources.trajectoryRecorder).toBe(fixture.trajectoryRecorder);
  });

  it("settles pending user-turn persistence before reconciling the session boundary", async () => {
    const fixture = createFixture();
    const { promise: pendingPersistence, resolve: releasePersistence } = createDeferredCore();
    const waitForRuntimePersistence = vi.fn(async () => await pendingPersistence);
    fixture.input.attempt.userTurnTranscriptRecorder = {
      waitForRuntimePersistence,
    } as unknown as PrepareInput["attempt"]["userTurnTranscriptRecorder"];

    const preparing = fixture.prepare();
    await vi.waitFor(() => expect(waitForRuntimePersistence).toHaveBeenCalledOnce());
    expect(mocks.prepareSessionBoundary).not.toHaveBeenCalled();

    releasePersistence?.();
    await preparing;

    expect(mocks.prepareSessionBoundary).toHaveBeenCalledOnce();
  });
});

describe("trajectory preparation through the public runtime", () => {
  const sessionTarget = {
    agentId: "main",
    sessionId: "active-session",
    sessionKey: "agent:main:session-1",
    storePath: "/tmp/openclaw-agent.sqlite",
  };

  it.each([false, true])("records metadata with retained target: %s", async (retained) => {
    const f = createFixture();
    f.input.attempt.provider = "provider-1";
    f.input.toolCatalog.effectiveTools = Array.from({ length: 7 }, (_, index) => ({
      name: "trajectory-tool-" + index,
      label: "Trajectory fixture",
      description: "Supplies a nonzero tool count to public preparation.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    }));
    f.input.attempt.sessionTarget = sessionTarget;
    if (retained) {
      Object.assign(f.input.sessionLock.ownedTranscriptWriteContext, {
        sessionTarget,
        assertCommitAllowed: resolveAdmittedRunActiveAssertion(admittedRunContext),
      });
    }
    const result = await f.prepare();
    expect(result.trajectoryRecorder).toBe(f.trajectoryRecorder);
    if (retained) {
      expect(mocks.trajectoryPath).not.toHaveBeenCalled();
    } else {
      expect(mocks.trajectoryPath.mock.calls[0]?.[0]).toMatchObject({
        agentId: "main",
        sessionFile: "/tmp/session.jsonl",
        sessionId: "active-session",
      });
    }
    expect(mocks.createTrajectory.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-1",
      sessionId: "active-session",
      sessionTarget,
      sessionFile: retained ? f.input.attempt.sessionKey : "/tmp/trajectory.jsonl",
    });
    expect(f.trajectoryRecorder.recordEvent.mock.calls.slice(0, 2)).toEqual([
      ["session.started", expect.objectContaining({ toolCount: 7, clientToolCount: 2 })],
      ["trace.metadata", { trace: "metadata" }],
    ]);
    expect(mocks.trajectoryMetadata.mock.calls[0]?.[0]).toMatchObject({
      fastMode: true,
      provider: "provider-1",
    });
  });

  it.each(["revoke", "abort"])(
    "rejects metadata after %s during sink preparation",
    async (change) => {
      const f = createFixture();
      f.input.attempt.sessionTarget = sessionTarget;
      Object.assign(f.input.sessionLock.ownedTranscriptWriteContext, {
        sessionTarget,
        assertCommitAllowed: resolveAdmittedRunActiveAssertion(admittedRunContext),
      });
      const abort = new AbortController();
      f.input.attempt.abortSignal = abort.signal;
      mocks.createTrajectory.mockImplementationOnce(async () => {
        if (change === "revoke") {
          closeAdmittedRunDelegatedAuthority(admittedRunContext);
        } else {
          abort.abort();
        }
        return f.trajectoryRecorder;
      });
      await expect(f.prepare()).rejects.toThrow("This agent run is no longer active");
      expect(f.trajectoryRecorder.recordEvent).not.toHaveBeenCalled();
    },
  );

  it("resolves the transcript path but skips the recorder when disabled", async () => {
    const f = createFixture();
    f.input.attempt.disableTrajectory = true;
    const result = await f.prepare();
    expect(result.trajectoryRecorder).toBeNull();
    expect([
      mocks.trajectoryPath.mock.calls.length,
      mocks.createTrajectory.mock.calls.length,
      mocks.trajectoryMetadata.mock.calls.length,
    ]).toEqual([1, 0, 0]);
  });

  it("keeps detached trajectory resolution native and leaves agent storage absent", async () => {
    const root = trajectoryRoots.make("openclaw-trajectory-detached-");
    const stateDir = path.join(root, "state");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    const native = await vi.importActual<typeof import("./attempt-transcript-helpers.js")>(
      "./attempt-transcript-helpers.js",
    );
    mocks.trajectoryPath.mockImplementationOnce(native.resolveAttemptTrajectorySessionFile);
    const f = createFixture();
    f.input.attempt.sessionPersistence = "detached";
    f.input.attempt.workspaceDir = root;
    f.input.attempt.sessionFile = path.join(root, "detached.jsonl");
    const result = await f.prepare();
    expect(result.trajectoryRecorder).toBeNull();
    expect(mocks.trajectoryPath).toHaveBeenCalledOnce();
    expect(mocks.createTrajectory).not.toHaveBeenCalled();
    expect(mocks.trajectoryMetadata).not.toHaveBeenCalled();
    await expect(fs.access(path.join(stateDir, "agents"))).rejects.toThrow();
  });
});
