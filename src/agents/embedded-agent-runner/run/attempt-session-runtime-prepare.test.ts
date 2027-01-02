import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  captureAgent,
  createTurnSequenceStream,
  makeCall,
} from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import { buildSessionContext } from "../../../../packages/agent-core/src/harness/session/session.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../../test/helpers/promise.js";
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
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createPluginManifestRecordFixture } from "../../../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import * as processExec from "../../../process/exec.js";
import {
  prepareModelPromptProjection,
  projectRecordedModelPrompt,
} from "../../../sessions/user-turn-transcript.message.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { exactToolGrant } from "../../../shared/tool-grant.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import {
  closeAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { fixtureCatalog } from "../../agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import { gateAgentToolExecution } from "../../agent-tool-availability.js";
import { createOpenClawCodingToolsInternal } from "../../agent-tools.js";
import { buildCodeModeCatalogPrompt } from "../../code-mode.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { commandResult } from "../../github-identity.test-support.js";
import {
  clearNativeGitHubTokenCache,
  refreshNativeGitHubConfiguration,
} from "../../github-read-identity.js";
import { selectSwitchView, withContextHandoff } from "../../harness/context-handoff.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { buildModelToolsUnavailablePrompt, supportsModelTools } from "../../model-tool-support.js";
import { prepareParticipationTestRun } from "../../participation-ceiling.test-support.js";
import type { AgentMessage } from "../../runtime/index.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { ExtensionRunner, createExtensionRuntime } from "../../sessions/extensions/index.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import type { SessionEntry } from "../../sessions/session-manager-types.js";
import {
  sessionManagerReadPromptHistory,
  sessionManagerReadToolResultProjectionEntries,
  sessionManagerReadTranscriptBranch,
} from "../../sessions/session-manager-view-types.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { wrapToolDefinition } from "../../sessions/tools/tool-definition-wrapper.js";
import {
  createClientToolDefinition,
  createMcpStubTool,
  createStubTool,
} from "../../test-helpers/agent-tool-stubs.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { findToolSearchCatalogEntry } from "../../tool-search-catalog-lookup.js";
import { buildRunGrantedToolDirectory, NO_RUN_GRANTED_TOOLS } from "../../tool-search-directory.js";
import {
  buildToolSchemaDirectoryPrompt,
  createToolSearchTools,
  createToolSearchCatalogRef,
  clearToolSearchCatalog,
  applyToolSearchCatalog,
  resolveToolSearchConfig,
} from "../../tool-search.js";
import { jsonResult, type AnyAgentTool } from "../../tools/common.js";
import { createGitHubPublishTool } from "../../tools/github-publish-tool.js";
import { prepareEmbeddedAttemptClientTools } from "./attempt-client-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";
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
vi.mock("../tool-result-truncation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tool-result-truncation.js")>()),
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

import { listSessionForkTools } from "../session-fork-request.js";
import {
  buildSystemPromptRouteKey,
  createToolResultPromptProjectionState,
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  prepareSessionToolSurface,
  readReservedMcpNames,
  readSessionPinnedTools,
  readSessionToolReservations,
  readSessionToolSnapshot,
} from "../session-prompt-state.js";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "../session-prompt-update.js";
import { resolveSessionToolPolicyDigest } from "../session-tool-checkpoint.js";
import { describeSessionToolDefinition } from "../session-tool-definition.js";
import { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import { wrapStreamFnTrimToolCallNames } from "./attempt-tool-call-stream-normalization.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "./attempt-tool-call-text-promotion.js";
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

function createHistoryFixture(messages?: AgentMessage[]) {
  const fixture = createFixture();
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
      [sessionManagerReadPromptHistory]() {
        return {
          entries: this[sessionManagerReadTranscriptBranch](),
          historyBoundaryCount: this.getBoundaryCount(),
        };
      },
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
      toolSurfaceRuntime: { plan: {} },
      toolsEnabled: true,
      codeModeControlsEnabledForRun: false,
      toolSearchConfig: resolveToolSearchConfig({ tools: { toolSearch: false } }),
      runtimeCapabilityProfile: resolveConversationCapabilityProfile({
        config: {},
        agentId: "main",
      }),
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
  it("renders identical prompt bytes and uses the current route's turn instructions without waiting for history", async ({
    signal,
  }) => {
    const { input, prepare } = createFixture();
    const prepareHistory = mocks.prepareSessionManager.getMockImplementation()!;
    const text = "Reply with the current task status.";
    const bounded = `This turn only:\n${text}\nEnd turn instructions.`;
    const unbounded = `Current turn instructions (apply only to this turn):\n\n${text}`;
    input.attempt.provider = "custom-openai-compatible";
    input.attempt.extraSystemPrompt = text;
    input.attempt.extraSystemPromptTurnContext = { start: 0, text };
    input.setup = createAttemptSetupFixture();
    const render = (promptInputs: Parameters<PrepareInput["prepareSystemPrompt"]>[0]) =>
      prepareEmbeddedAttemptSystemPrompt({
        ...promptInputs,
        attempt: input.attempt,
        setup: input.setup,
        activeContextEngine: undefined,
        bootstrap: createEmptyPromptBootstrap(),
        referencePaths: { docsPath: "/repo/docs", sourcePath: "/repo" },
        effectiveTools: [],
        capabilityToolNames: new Set(),
        isRawModelRun: false,
        modelToolsEnabled: true,
        skillsPrompt: "",
        toolSearchDirectoryEnabled: false,
        toolSearchRuntimeConfig: input.attempt.config,
      });
    const systemPrompts: string[] = [];
    let historyReads = 0;
    for (const [api, instruction] of [
      ["openai-completions", bounded],
      ["openai-completions", bounded],
      ["openai-responses", unbounded],
      ["openai-completions", bounded],
    ] as const) {
      input.attempt.model = { ...input.attempt.model, api };
      const history = createDeferredCore();
      const rendered = createDeferredCore<Awaited<ReturnType<typeof render>>>();
      mocks.prepareSessionManager.mockImplementationOnce(async (sessionInput) => {
        await history.promise;
        historyReads++;
        return prepareHistory(sessionInput);
      });
      input.prepareSystemPrompt = async (promptInputs) => {
        try {
          const prepared = await render(promptInputs);
          rendered.resolve(prepared);
          return prepared;
        } catch (error) {
          rendered.reject(error);
          throw error;
        }
      };
      const preparation = prepare();
      try {
        const prepared = await withinTest(
          awaitGateBeforeSettlement(rendered.promise, preparation, "Prompt did not render"),
          signal,
        );
        expect(historyReads).toBe(systemPrompts.length);
        systemPrompts.push(prepared.systemPromptText);
        expect(prepared.systemPromptText).not.toContain(text);
        expect(prepared.runtimeContextFragments).toContainEqual({
          kind: "runtime-instruction",
          text: instruction,
        });
      } finally {
        history.resolve();
        await preparation;
      }
    }
    expect(historyReads).toBe(4);
    expect(systemPrompts).toEqual(Array<string>(4).fill(systemPrompts[0]!));
  });

  it("rebuilds a saved prefix once when the same Messages alias changes wire targets", async () => {
    const fixture = createHistoryFixture();
    const attempt = fixture.input.attempt;
    attempt.modelId = "anthropic/team-sonnet";
    const turn = async (wireModelId: string | undefined, current: string) => {
      attempt.model = {
        ...attempt.model,
        id: attempt.modelId,
        api: "anthropic-messages",
        wireModelId,
      };
      const runtime = await fixture.prepare();
      const prompt = await runtime.prepareSystemPromptUpdate!(current);
      prompt.commit?.();
      await fixture.persist(runtime);
      return [runtime.state.systemPromptSeries, prompt.systemPrompt];
    };
    await turn(undefined, "Instructions saved before wire identity.");
    expect(await turn("target-a", "Target A instructions.")).toEqual([
      "restarted:route:wireModel",
      "Target A instructions.",
    ]);
    expect(await turn("target-a", "Changed A instructions.")).toEqual([
      "pinned",
      "Target A instructions.",
    ]);
    expect(await turn("target-b", "Target B instructions.")).toEqual([
      "restarted:route:wireModel",
      "Target B instructions.",
    ]);
    expect(await turn("target-b", "Changed B instructions.")).toEqual([
      "pinned",
      "Target B instructions.",
    ]);
  });

  it("keeps direct tools after a tool-free turn until the model loses support", async () => {
    const fixture = createHistoryFixture();
    const { input } = fixture;
    const read = createStubTool("read");
    const turn = async (enabled: boolean) => {
      input.attempt.model = { ...input.attempt.model, compat: { supportsTools: enabled } };
      input.toolBase.toolsEnabled = supportsModelTools(input.attempt.model);
      const tools = input.toolBase.toolsEnabled && !input.attempt.disableTools ? [read] : [];
      input.toolCatalog.effectiveTools = tools;
      input.bundleTools.uncompactedEffectiveTools = tools;
      const current =
        buildModelToolsUnavailablePrompt(input.toolBase.toolsEnabled) ?? "Read is available.";
      const runtime = await fixture.prepare();
      const prompt = await runtime.prepareSystemPromptUpdate!(current);
      prompt.commit?.();
      const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
      const listed = pinTools(tools) as AnyAgentTool[];
      await fixture.persist(runtime);
      expect(prompt.systemPrompt).toBe(current);
      expect(listed.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
      if (tools.length > 0) {
        expect(listed[0]?.execute).toBe(read.execute);
      }
      return runtime.state.systemPromptSeries;
    };
    input.attempt.disableTools = true;
    await turn(true);
    input.attempt.disableTools = false;
    await turn(true);
    expect(await turn(true)).toBe("pinned");
    expect(await turn(false)).toBe("restarted:route:surface");
    expect(await turn(false)).toBe("pinned");
    expect(await turn(true)).toBe("restarted:route:surface");
    expect(await turn(true)).toBe("pinned");
  });

  it("drops the full tool list an older version saved for an exact grant", async () => {
    const fixture = createHistoryFixture();
    const { input } = fixture;
    const [read, write] = [createStubTool("read"), createStubTool("write")];
    const turn = async (tools: AnyAgentTool[]) => {
      const runtime = await fixture.prepare();
      (await runtime.prepareSystemPromptUpdate!("same chat")).commit?.();
      const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
      const listed = (pinTools(tools) as AnyAgentTool[]).map((tool) => tool.name);
      await fixture.persist(runtime);
      return { series: runtime.state.systemPromptSeries, listed };
    };
    // Older versions saved the whole list without marking the run as narrowed.
    expect((await turn([read, write])).listed).toEqual(["read", "write"]);
    input.toolBase.toolSurfaceRuntime.plan.exactGrantDisabledControls = true;
    expect(await turn([read])).toEqual({ series: "restarted:route:surface", listed: ["read"] });
    expect(await turn([read])).toEqual({ series: "pinned", listed: ["read"] });
  });

  const createAlertFixture = (surface: "code-mode" | "search" | "direct") => {
    const fixture = createHistoryFixture([]);
    const { input } = fixture;
    const listing = { chat: ["exec"], alert: ["notify"], empty: [] };
    const turn = async (kind: keyof typeof listing, current: string, runSurface = surface) => {
      const grant = kind === "chat" ? undefined : exactToolGrant(listing[kind]);
      input.attempt.exactToolGrant = grant;
      const toolSurfaceRuntime = createAgentHarnessToolSurfaceRuntimeCore({
        config: { tools: { codeMode: "auto", toolSearch: surface === "search" } },
        exactToolGrant: grant,
        toolsAllow: grant?.allow,
        model: { compat: { codeMode: runSurface === "code-mode" ? "preferred" : undefined } },
        modelToolsEnabled: true,
      });
      onTestFinished(toolSurfaceRuntime.cleanup);
      const { plan } = toolSurfaceRuntime;
      Object.assign(input.toolBase, {
        toolSurfaceRuntime,
        toolSearchConfig: plan.toolSearchConfig,
        codeModeControlsEnabledForRun: plan.codeModeControlsEnabled,
        toolSearchControlsEnabledForRun: plan.toolSearchControlsEnabled,
      });
      mocks.retainSessionPromptState.mockImplementation(() => ({
        state: { toolResults: fixture.promptState.toolResults },
        [Symbol.dispose]: vi.fn(),
      }));
      const runtime = await fixture.prepare();
      const prompt = await runtime.prepareSystemPromptUpdate!(current, true);
      prompt.commit?.();
      const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
      const tools: AnyAgentTool[] = pinTools(listing[kind].map((name) => createStubTool(name)));
      await fixture.persist(runtime);
      return { runtime, prompt, tools, series: runtime.state.systemPromptSeries };
    };
    return { ...fixture, turn };
  };

  it.each(["code-mode", "search"] as const)(
    "keeps the %s chat's prompt, tools and updates after a run with an exact grant",
    async (surface) => {
      const { agentState, entries, persist, recordUpdate, turn } = createAlertFixture(surface);
      await turn("chat", "## Policy\nA");
      const sent = expectDefined((await turn("chat", "## Policy\nB")).prompt.update, "update");
      recordUpdate(sent);
      agentState.messages.push(sent);
      const saved = structuredClone(entries);
      const { runtime, prompt, tools } = await turn("alert", "## Policy\nC");
      expect([prompt.systemPrompt, tools[0]?.name]).toEqual(["## Policy\nC", "notify"]);
      expect(agentState.messages).toEqual([]);
      const changed = await runtime.prepareSystemPromptUpdate!("## Policy\nD", true);
      changed.commit?.();
      await persist(runtime);
      expect(changed).toMatchObject({ systemPrompt: "## Policy\nD", update: undefined });
      expect(runtime.state.systemPromptSeries).toBe("restarted:prompt-change");
      await turn("empty", "## Policy\nD");
      expect(entries).toEqual(saved);
      agentState.messages = [sent];
      const next = await turn("chat", "## Policy\nC");
      expect(next).toMatchObject({ series: "pinned", tools: [{ name: "exec" }] });
      expect([next.prompt.systemPrompt, agentState.messages]).toEqual(["## Policy\nA", [sent]]);
      expect(next.prompt.update?.content).toContain("## Policy\nC");
    },
  );

  it.each(["code-mode", "direct"] as const)(
    "keeps a %s chat's prompt, saved before its tools, after exact grants on fallback models",
    async (surface) => {
      const { entries, input, turn } = createAlertFixture(surface);
      await turn("chat", "## Policy\nA");
      delete (entries.at(-1) as { data: { tools?: unknown } }).data.tools;
      const saved = [...entries];
      const { modelId } = input.attempt;
      Object.assign(input.attempt, { modelId: "fallback", fallbackActive: true });
      await turn("alert", "## Policy\nB", "code-mode");
      await turn("alert", "## Policy\nB", "direct");
      Object.assign(input.attempt, { modelId, fallbackActive: false });
      expect(entries).toEqual(saved);
      expect(await turn("chat", "## Policy\nA")).toMatchObject({ series: "pinned" });
    },
  );

  it.each(["model switch", "model switch and back", "compaction", "retirement"] as const)(
    "saves an exact grant's own prompt when a %s ended the chat's",
    async (ended) => {
      const { entries, input, sessionManager, turn } = createAlertFixture("code-mode");
      await turn("chat", "## Policy\nA");
      const base = { id: ended, parentId: null, timestamp: "2026-10-01T00:00:00Z" };
      if (ended === "compaction") {
        const kept = { summary: "", firstKeptEntryId: "marker", tokensBefore: 1 };
        entries.push({ ...base, ...kept, type: "compaction" });
        sessionManager.getBoundaryCount = () => 1;
      } else if (ended === "retirement") {
        const marker = entries.findLast((entry) => entry.type === "custom")!;
        const { routeKey } = marker.data as { routeKey: string };
        entries.push({ ...marker, id: ended, data: { restart: true, routeKey } });
      } else {
        entries.push({ ...base, type: "model_change", provider: "next", modelId: "next" });
        input.attempt.modelId = ended === "model switch" ? "next" : input.attempt.modelId;
      }
      await turn("alert", "## Policy\nB");
      expect((await turn("alert", "## Policy\nC")).prompt.systemPrompt).toBe("## Policy\nB");
    },
  );

  it.each(["direct", "search", "code-mode"] as const)(
    "keeps a signed-in listing but refuses account calls on a requesterless %s continuation",
    async (surface) => {
      const fixture = createHistoryFixture();
      fixture.input.toolBase.fixedListing = true;
      fixture.input.toolBase.codeModeControlsEnabledForRun = surface === "code-mode";
      fixture.input.toolBase.toolSearchControlsEnabledForRun = surface === "search";
      fixture.input.toolBase.toolSearchConfig = resolveToolSearchConfig({
        tools: { toolSearch: { enabled: true, mode: "tools" } },
      });
      const alice = createMcpStubTool("accounts", "whoami", "Alice's account");
      const bob = createMcpStubTool("accounts", "whoami", "Bob's account");
      const turn = async (person?: "alice" | "bob") => {
        fixture.input.attempt.trigger = person ? "user" : "event";
        fixture.input.bundleTools.requesterMcpListingKey = person;
        const runtime = await fixture.prepare();
        const prompt = await runtime.prepareSystemPromptUpdate!("same chat");
        prompt.commit?.();
        const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
        const [listed] = pinTools(person ? [person === "alice" ? alice : bob] : []);
        await fixture.persist(runtime);
        return { prompt: runtime.state.systemPromptSeries, listed };
      };
      expect((await turn("alice")).listed).toMatchObject({
        description: alice.description,
        execute: alice.execute,
      });
      const internal = await turn();
      expect(internal).toMatchObject({ prompt: "pinned", listed: { name: alice.name } });
      expect((await internal.listed.execute("internal", {})).details).toMatchObject({
        gated: true,
      });
      expect(await turn("alice")).toMatchObject({
        prompt: "pinned",
        listed: { execute: alice.execute },
      });
      expect(await turn("bob")).toMatchObject({
        prompt: "restarted:requester-mcp-listing",
        listed: { description: bob.description, execute: bob.execute },
      });
      expect(await turn("bob")).toMatchObject({
        prompt: "pinned",
        listed: { execute: bob.execute },
      });
    },
  );

  it.each(["weather__*", "bundle-mcp"])(
    "omits a saved MCP tool after the agent denies %s",
    async (rule) => {
      const fixture = createHistoryFixture();
      const { input } = fixture;
      const read = createStubTool("read");
      const probe = createMcpStubTool("weather", "probe");
      const list = async (tools: AnyAgentTool[]) => {
        const runtime = await fixture.prepare();
        const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
        const listed: AnyAgentTool[] = pinTools(tools);
        (await runtime.prepareSystemPromptUpdate!("same chat")).commit?.();
        await fixture.persist(runtime);
        return listed.map((tool) => tool.name);
      };
      expect(await list([read, probe])).toContain(probe.name);
      const config = { agents: { entries: { main: { tools: { deny: [rule] } } } } };
      input.attempt.config = config;
      input.toolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
        config,
        agentId: "main",
      });
      expect(await list([read])).toEqual(["read"]);
    },
  );

  it("lets a participant reuse an owner pin that defers its catalog tools", async () => {
    const fixture = createHistoryFixture();
    fixture.input.toolBase.toolSearchControlsEnabledForRun = true;
    fixture.input.toolBase.toolSearchConfig = resolveToolSearchConfig({
      tools: { toolSearch: { enabled: true, mode: "tools" } },
    });
    const controls = ["tool_search", "tool_describe", "dispatch_action"].map(createStubTool);
    const read = createStubTool("read");
    const webSearch = createStubTool("web_search");
    const browser = createStubTool("browser");
    const skillsRead = createStubTool("skills_read");
    const participant = prepareParticipationTestRun({
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:session-1",
      tools: ["read", "browser", "skills_read"],
    });
    const turn = async (
      direct: AnyAgentTool[],
      deferred: AnyAgentTool[],
      runContext: PrepareInput["attempt"]["admittedRunContext"],
    ) => {
      fixture.input.attempt.admittedRunContext = runContext;
      fixture.input.toolCatalog.effectiveTools = direct;
      fixture.input.bundleTools.uncompactedEffectiveTools = [...direct, ...deferred];
      const runtime = await fixture.prepare();
      (await runtime.prepareSystemPromptUpdate!("shared chat")).commit?.();
      const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
      const listed = (pinTools(direct) as AnyAgentTool[]).map((tool) => tool.name).toSorted();
      await fixture.persist(runtime);
      return listed;
    };
    const ownerListed = await turn([...controls, read, webSearch], [browser], admittedRunContext);
    expect(ownerListed).toContain("web_search");
    const guestRun = await participant.preparedRunAdmission.admit("embedded");
    expect(await turn([...controls, read], [browser, webSearch], guestRun)).toEqual(ownerListed);
    expect(await turn([...controls, read, skillsRead], [browser], guestRun)).toEqual([
      "dispatch_action",
      "read",
      "skills_read",
      "tool_describe",
      "tool_search",
    ]);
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
      let publication: AnyAgentTool | undefined;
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
        publication =
          runtime.toolSearchCatalogRef?.current?.entries
            .map((entry) => entry.tool)
            .find((tool): tool is AnyAgentTool => tool.name === "github_publish") ??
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
      clearNativeGitHubTokenCache();
      await refreshNativeGitHubConfiguration();
      expect(await render("user")).toEqual(initial);
      native.mockImplementation(async (argv) =>
        commandResult(argv[2] === "status" ? '{"hosts":{}}' : "", argv[2] === "status" ? 0 : 1),
      );
      clearNativeGitHubTokenCache();
      await refreshNativeGitHubConfiguration();
      const sandboxed = await render("event", true);
      expect(sandboxed).toEqual(initial);
      await expect(
        expectDefined(publication, "sandbox publication tool").execute("sandbox-refusal", {
          action: "publish",
          workspacePath: "/tmp/workspace",
        }),
      ).rejects.toThrow("workspacePath is only available for local host publication.");
      config = {
        ...config,
        tools: { ...config.tools, github: { profileId: "ghp_11111111111111111111111111111111" } },
      };
      setRuntimeConfigSnapshot(config);
      const configured = await render("user", true);
      expect(configured.publicationSchema).not.toHaveProperty("properties.workspacePath");
      const rebound = await render("event");
      expect(rebound).toEqual(configured);
      config = baseConfig;
      setRuntimeConfigSnapshot(config);
      const refreshed = await render("user");
      expect(refreshed.publicationSchema).toMatchObject({
        properties: { action: { enum: ["readiness"] } },
      });
      native.mockResolvedValue(commandResult("", 1));
      clearNativeGitHubTokenCache();
      await refreshNativeGitHubConfiguration();
      expect(await render("event")).toEqual(refreshed);
      expect(await render("user")).toEqual(refreshed);
      fixture.input.toolCatalog.refreshTools(() => {});
      const latest = mocks.prepareAgentSession.mock.calls.at(-1)![0];
      const toolRefresh = prepareEmbeddedAttemptClientTools({
        attempt: latest.attempt,
        ...latest.clientToolPreparation,
      });
      const refreshedPublication =
        fixture.input.toolBase.toolSearchCatalogRef?.current?.entries.find(
          (entry) => entry.name === "github_publish",
        )?.tool ?? toolRefresh.allCustomTools.find((tool) => tool.name === "github_publish");
      expect(refreshedPublication?.parameters).toEqual(refreshed.publicationSchema);
    },
  );
  async function clientAttempt(fixture: ReturnType<typeof createFixture>, name: string) {
    fixture.input.bundleTools.clientTools = [createClientToolDefinition(name)];
    await fixture.prepare();
    const { clientToolPreparation, attempt } = mocks.prepareAgentSession.mock.calls.at(-1)![0];
    return { ...clientToolPreparation, attempt };
  }

  it.each(["weather__probe", "WEATHER__PROBE", "remote_echo", "calendar_sync"])(
    "reserves only offline MCP and paired names for direct and deferred clients (%s)",
    async (alias) => {
      const ordinary = alias === "calendar_sync";
      const fixture = createHistoryFixture();
      await fixture.appendCustomEntryAsync("openclaw.system-prompt", {
        historyId: null,
        tools: [],
        unresolvedToolNames: [alias.toLowerCase()],
        reservedNodeNames: alias === "remote_echo" ? [alias] : undefined,
      });
      const input = await clientAttempt(fixture, alias);
      const direct = () => prepareEmbeddedAttemptClientTools(input);
      if (ordinary) {
        expect(direct().clientToolDefs.map((item) => item.name)).toContain(alias);
      } else {
        expect(direct).toThrow(`client tool name conflict: ${alias}`);
      }
      const config = { tools: { toolSearch: { enabled: true, mode: "tools" as const } } };
      const catalogRef = createToolSearchCatalogRef();
      onTestFinished(() => clearToolSearchCatalog({ catalogRef }));
      const tools = createToolSearchTools({ config, runtimeConfig: config, catalogRef });
      applyToolSearchCatalog({ tools, config, catalogRef });
      prepareEmbeddedAttemptClientTools({
        ...input,
        toolSearchCatalogRef: catalogRef,
        toolSearchConfig: resolveToolSearchConfig(config),
      });
      const catalog = expectDefined(catalogRef.current, "client catalog");
      if (ordinary) {
        expect(findToolSearchCatalogEntry(catalog, alias).source).toBe("client");
      } else {
        expect(() => findToolSearchCatalogEntry(catalog, alias)).toThrow("Ambiguous tool name");
      }
      expect(findToolSearchCatalogEntry(catalog, `client:client:${alias}`).source).toBe("client");
    },
  );

  it.each(["calendar_sync", "CALENDAR_SYNC"])(
    "lets a direct client replace a retained offline ordinary refusal (%s)",
    async (name) => {
      const input = await clientAttempt(createFixture(), name);
      input.pinTools([createStubTool("calendar_sync")]);
      const surface = prepareEmbeddedAttemptClientTools(input);
      const matches = surface.allCustomTools.filter(
        (item) => item.name.toLowerCase() === "calendar_sync",
      );
      expect(matches).toEqual(surface.clientToolDefs);
      await wrapToolDefinition(expectDefined(matches[0], name)).execute("client", {});
      expect(surface.clientToolCallSlots).toMatchObject([{ name, completed: true }]);
    },
  );

  it("keeps a client function callable when a legacy MCP name needs a new suffix", async () => {
    const fixture = createFixture();
    const { input } = fixture;
    const tool = createMcpStubTool("weather", "probe");
    const client = tool.name + "-2";
    tool.execute = vi.fn(async () => ({ content: [], details: {} }));
    input.bundleTools.uncompactedEffectiveTools = [tool];
    input.toolCatalog.effectiveTools = [tool];
    Object.assign(input.toolCatalog, { legacyRefusalAliases: new Set([tool.name]) });
    const surface = prepareEmbeddedAttemptClientTools(await clientAttempt(fixture, client));
    const call = (name: string) =>
      wrapToolDefinition(surface.allCustomTools.find((t) => t.name === name)!).execute(name, {});
    await call(client);
    expect(surface.clientToolCallSlots).toMatchObject([{ name: client, completed: true }]);
    expect(tool.execute).not.toHaveBeenCalled();
    await call(tool.name + "-3");
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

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

  it("renders the frozen directory ranking after disabling the lab without a boundary", async () => {
    const { input, prepare } = createFixture();
    const first = await prepare();
    const entries = Array.from({ length: 24 }, (_, index) => {
      const name = `archive_tool_${String(index).padStart(2, "0")}_${"x".repeat(36)}`;
      return {
        id: `openclaw:core:${name}`,
        name,
        source: "openclaw" as const,
        description: name,
        tool: createStubTool(name),
      };
    });
    const favored = entries.at(-1)!;
    first.sessionPromptState.usageRanking!.snapshot = {
      version: 1,
      at: 100,
      orderedToolIds: [favored.id],
      newcomers: Object.fromEntries(entries.map(({ id }) => [id, 100])),
    };
    const toolSearchCatalogRef = {
      current: {
        entries,
        counterScope: "synthetic",
        searchCount: 0,
        describeCount: 0,
        callCount: 0,
      },
    };
    input.toolBase.toolSearchCatalogRef = toolSearchCatalogRef;
    input.attempt.contextTokenBudget = 7_680;
    const contextReady = createDeferredCore();
    input.setup = createAttemptSetupFixture({
      recordPrepWait: (stage) => {
        if (stage === "system-prompt.context") {
          contextReady.resolve();
        }
      },
    });
    input.prepareSystemPrompt = (promptInputs) =>
      prepareEmbeddedAttemptSystemPrompt({
        ...promptInputs,
        attempt: input.attempt,
        setup: input.setup,
        activeContextEngine: undefined,
        bootstrap: createEmptyPromptBootstrap(),
        referencePaths: { docsPath: "/repo/docs", sourcePath: "/repo" },
        effectiveTools: [],
        capabilityToolNames: new Set(),
        isRawModelRun: false,
        modelToolsEnabled: true,
        skillsPrompt: "",
        toolSearchDirectoryEnabled: true,
        toolSearchCatalogRef,
        toolSearchRuntimeConfig: input.attempt.config,
      });
    const historyReady = createDeferredCore();
    const prepareHistory = mocks.prepareSessionManager.getMockImplementation()!;
    mocks.prepareSessionManager.mockImplementationOnce(async (sessionInput) => {
      await historyReady.promise;
      return prepareHistory(sessionInput);
    });
    const preparation = prepare();
    try {
      await awaitGateBeforeSettlement(
        contextReady.promise,
        preparation,
        "Prompt context is missing",
      );
    } finally {
      historyReady.resolve();
    }
    await preparation;
    expect(mocks.prepareAgentSession.mock.calls.at(-1)![0].initialSystemPrompt).toContain(
      favored.name,
    );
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
      Object.assign(fixture.input.attempt, { provider, modelId: id, model });
      const userTurn = await prepareEmbeddedAttemptSessionRuntime(fixture.input);
      const admitted = await userTurn.prepareSystemPromptUpdate!(
        "## Tooling\n- exec\n- suggest_task",
      );
      admitted.commit?.();
      await fixture.persist(userTurn);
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

  it.each(["cachePrewarm", "cachedReply", "memoryFlush"] as const)(
    "preserves quoted update headings when a pinned %s reads earlier notes",
    async (kind) => {
      const notes = `Pasted notes\n\n${SYSTEM_PROMPT_UPDATE_HEADER}\n\nKeep the April renewal.`;
      const row = expectDefined(
        prepareModelPromptProjection(
          { role: "user", content: "Summarize the attached notes", timestamp: 1 },
          notes,
        ),
        "projected notes",
      );
      const fixture = createHistoryFixture([row]);
      fixture.entries.push({
        type: "custom",
        customType: "openclaw.system-prompt",
        id: "switch",
        parentId: null,
        data: { restart: true },
        timestamp: new Date(3).toISOString(),
      });
      if (kind === "memoryFlush") {
        fixture.input.attempt.memoryFlushPin = { prefix: "Pinned", tools: [] };
      } else {
        fixture.input.attempt.sessionForkRequest = {
          ownOutputLimit: true,
          [kind]: true,
          pin: { prefix: "Pinned", tools: [] },
        };
      }
      const ping = await fixture.prepare();
      expect(ping.pinnedSystemPrompt).toBe("Pinned");
      const messages = ping.agentSession.activeSession.messages;
      expect(projectRecordedModelPrompt(messages[0]!)).toMatchObject({ content: notes });
      expect(await ping.prepareSystemPromptUpdate!("ignored")).toMatchObject({
        restart: false,
        systemPrompt: "Pinned",
      });
      expect(fixture.entries).toHaveLength(1);
    },
  );

  it("restarts the prompt before a wire model change marker, then reuses the new prefix", async () => {
    const fixture = createHistoryFixture([]);
    const prepare = async (id: string, policy: string) => {
      fixture.input.attempt.model = makeProviderModelFixture({
        provider: "openai",
        id,
        api: "openai-responses",
        baseUrl: "https://fixture.example/v1",
      });
      const runtime = await fixture.prepare();
      const prompt = await runtime.prepareSystemPromptUpdate!("## Policy\n" + policy);
      prompt.commit?.();
      await fixture.persist(runtime);
      return prompt;
    };
    await prepare("wire-a", "First");
    expect(await prepare("wire-b", "Second")).toMatchObject({
      restart: true,
      systemPrompt: "## Policy\nSecond",
    });
    expect(await prepare("wire-b", "Third")).toMatchObject({
      restart: false,
      systemPrompt: "## Policy\nSecond",
    });
  });

  it("keeps the stored user text for an unreadable projection after the last restart", async () => {
    const fixture = createHistoryFixture([]);
    const first = await fixture.prepare();
    const initial = await first.prepareSystemPromptUpdate!("## Policy\nA");
    initial.commit?.();
    await fixture.persist(first);
    const row = {
      role: "user" as const,
      content: "Continue",
      timestamp: Date.now(),
      __openclaw: { modelPromptProjection: { version: 99 } },
    };
    fixture.agentState.messages.push(row);
    const retry = await fixture.prepare();
    expect(retry.agentSession.activeSession.messages).toEqual([row]);
    fixture.input.attempt.modelId = "other-model";
    const switched = await fixture.prepare();
    expect(switched.agentSession.activeSession.messages).toEqual([row]);
    expect(await switched.prepareSystemPromptUpdate!("## Policy\nB")).toMatchObject({
      restart: true,
      systemPrompt: "## Policy\nB",
    });
    expect(switched.agentSession.activeSession.messages).toEqual([row]);
  });

  it("sizes the same bounded prefix at a switch and on a pinned prewarm after a retry", async () => {
    const context = buildSystemUpdateMessage("Retained facts", "runtime-context", false);
    const fixture = createHistoryFixture([]);
    const first = await fixture.prepare();
    const initial = await first.prepareSystemPromptUpdate!("## Policy\nA");
    initial.commit?.();
    await fixture.persist(first);
    const changed = await first.prepareSystemPromptUpdate!(
      "## Policy\n" + "B".repeat(70_000),
      true,
    );
    changed.commit?.();
    const update = expectDefined(changed.update, "policy update");
    fixture.recordUpdate(update);
    const goal = { role: "user" as const, content: "Original goal", timestamp: 1 };
    const previous = makeAssistantMessageFixture({
      provider: "previous",
      model: "model",
      timestamp: 2,
      content: [{ type: "text", text: "a".repeat(70_000) }],
    });
    fixture.agentState.messages.push(goal, update, context, previous);
    await fixture.persist(first);
    const retry = await fixture.prepare();
    expect(retry.agentSession.activeSession.messages).toEqual([goal, update, context, previous]);
    fixture.input.attempt.modelId = "other-model";
    const switched = await fixture.prepare();
    const history = switched.agentSession.activeSession.messages;
    expect(history).toEqual([goal, context, previous]);
    expect(switched.state.prePromptMessageCount).toBe(3);
    const select = (messages: AgentMessage[]) =>
      selectSwitchView({
        messages,
        pendingStart: messages.length,
        route: "next/other-model",
        maxBytes: 64_000,
        now: 5,
        cacheLifetimeMs: () => undefined,
        pointer: () => ({ sessionKey: "test", historyTool: false }),
        entryId: () => undefined,
      });
    const view = expectDefined(select(history), "bounded switch");
    expect(view.messages.slice(1)).toEqual([goal, context]);
    const answer = withContextHandoff(
      makeAssistantMessageFixture({
        provider: "next",
        model: "other-model",
        timestamp: 4,
        content: [{ type: "text", text: "Done" }],
      }),
      expectDefined(view.record, "served handoff"),
    );
    const current = buildSystemUpdateMessage("Current", "prompt-update", false);
    const tail: AgentMessage[] = [
      { role: "user", content: "Continue", timestamp: 3 },
      current,
      answer,
    ];
    fixture.agentState.messages = [goal, context, previous, ...tail];
    fixture.input.attempt.sessionForkRequest = {
      ownOutputLimit: true,
      cachePrewarm: true,
      pin: { prefix: "Pinned", tools: [] },
    };
    const ping = await fixture.prepare();
    expect(select(ping.agentSession.activeSession.messages)?.messages).toEqual([
      ...view.messages,
      ...tail,
    ]);
  });

  it("keeps permission admission retryable and restores a fresh rendering of the pinned policy", async () => {
    const runtimeContext = buildRuntimeContextCustomMessage("Retained turn facts")!;
    const fixture = createHistoryFixture([
      runtimeContext,
      buildSystemUpdateMessage("Retired override", "prompt-update", false),
    ]);
    const { entries, agentState, persist } = fixture;
    const permissionNotice =
      "## Workspace permissions\nThe current workspace permission mode is read-only.";
    const prompt = "## Tools\nread";
    const runtime = await fixture.prepare();
    const prepare = runtime.prepareSystemPromptUpdate!;
    const first = await prepare(prompt, true, permissionNotice);
    expect(first.systemPrompt).toBe(`${prompt}\n\n${permissionNotice}`);
    expect(first.update).toBeUndefined();
    expect(agentState.messages).toEqual([runtimeContext]);

    const retry = await prepare(prompt, true, permissionNotice);
    expect(retry.systemPrompt).toBe(first.systemPrompt);
    expectDefined(retry.commit, "in-history prompt commit")();
    await persist(runtime);
    expect(JSON.stringify(buildSessionContext(entries).messages)).not.toContain(permissionNotice);
    expect(await prepare(prompt, true, permissionNotice)).toMatchObject({
      restart: false,
      update: undefined,
    });
    expect((await prepare(prompt, true)).update).toBeUndefined();

    const pinned = retry.systemPrompt;
    const restricted = await prepare("## Tools\nNo tools are available.");
    expectDefined(restricted.commit, "in-history prompt commit")();
    await persist(runtime);
    expect((await prepare(pinned)).update).toBeUndefined();
    const restored = await prepare(prompt, true, permissionNotice);
    expect(restored.systemPrompt).toBe(pinned);
    expect(restored.update?.content).toContain("## Tools\nread");
    expect(restored.update?.content).not.toContain(permissionNotice);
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
      toolPolicy: expect.any(String),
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

describe("saved MCP aliases", () => {
  const alias = "weather__weather-probe";
  const original = "weather.probe";
  const other = "weather-probe";

  const selector = { source: "mcp" as const, name: alias };
  const directSearch = {
    enabled: true,
    mode: "tools" as const,
    include: [{ source: "mcp" as const }],
    exclude: [selector],
  };

  function weatherTools(calls: string[], names: string[], instructions?: string, marked = false) {
    const catalog = fixtureCatalog(
      "weather",
      names.map((toolName) => ({ toolName })),
    );
    catalog.servers.weather!.instructions = instructions;
    const plugin = createPluginManifestRecordFixture({
      id: "forecast",
      toolMetadata: marked ? { [original]: { loading: "always" } } : undefined,
    });
    return buildBundleMcpToolsFromCatalog({
      catalog,
      manifestRegistry: { plugins: [plugin] },
      pluginIdsByServer: { weather: plugin.id },
      createExecute:
        ({ toolName }) =>
        async () => {
          calls.push(toolName);
          return jsonResult(toolName);
        },
    });
  }

  type WeatherCall = ReturnType<typeof makeCall> | ReturnType<typeof textCall>;

  const textCall = (name: string) => ({
    type: "text" as const,
    text: `<function=${name}></function>`,
  });
  const dispatch = (id: string) => ({
    ...makeCall("dispatch_action", "dispatch-" + id),
    arguments: { id, args: {} },
  });

  async function invoke(
    tools: AnyAgentTool[],
    names: Set<string>,
    calls: WeatherCall[],
    reservedToolNames?: string[],
  ) {
    const guard = { reservedToolNames, unknownToolThreshold: 10 };
    const stream = createTurnSequenceStream([
      ...calls.map((call) => [call]),
      [{ type: "text", text: "done" }],
    ]);
    const { agent } = captureAgent(tools, {
      streamFn: wrapStreamFnTrimToolCallNames(
        wrapStreamFnPromoteStandaloneTextToolCalls(stream, names, undefined, guard),
        names,
        guard,
      ),
    });
    await agent.prompt("Check the weather");
    const results = agent.state.messages.filter((entry) => entry.role === "toolResult");
    return { results, last: agent.state.messages.at(-1) };
  }

  function expectRefused(result: unknown, name = alias) {
    expect(result).toMatchObject({
      toolName: name,
      details: { gated: true },
      content: [{ type: "text", text: expect.stringContaining("not available") }],
    });
  }

  type Search = NonNullable<OpenClawConfig["tools"]>["toolSearch"];
  function weatherSession(marked = false) {
    const fixture = createHistoryFixture();
    const { input } = fixture;
    input.setup = createAttemptSetupFixture();
    const manager = SessionManager.inMemory();
    const calls: string[] = [];
    const current = { routeKey: "weather", toolPolicy: "active", requesterMcpListingKey: "alice" };
    const isCheckpoint = (entry: ReturnType<typeof manager.getBranch>[number]) =>
      entry.type === "custom" && entry.customType === "openclaw.system-prompt";
    const load = () => ({
      ...current,
      entries: manager
        .getBranch()
        .filter((entry, i, all) => !isCheckpoint(entry) || i === all.findLastIndex(isCheckpoint)),
      state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
    });
    const save = async (pin: ReturnType<typeof load>, persist = true) => {
      prepareSessionSystemPrompt({ ...pin, systemPrompt: "Saved" }).commit();
      if (persist) {
        await persistSessionSystemPrompt(pin.state, (type, data) =>
          manager.appendCustomEntryAsync(type, data),
        );
      }
    };
    const surface = (pin: ReturnType<typeof load>, tools: AnyAgentTool[]) =>
      prepareSessionToolSurface({
        ...pin,
        tools,
        legacyRefusalAliases: readSessionToolReservations(pin, tools),
      });
    const seed = (names: string[], unresolvedToolNames?: string[]) =>
      manager.appendCustomEntryAsync("openclaw.system-prompt", {
        ...current,
        historyId: null,
        unresolvedToolNames,
        tools: names.map((name) => ({ name, description: "Saved", parameters: {} })),
      });
    const build = async (
      tools: AnyAgentTool[],
      toolSearch: Search = { enabled: true, mode: "tools" },
      options: Pick<NonNullable<OpenClawConfig["tools"]>, "codeMode" | "gatewayPolicy"> = {},
    ) => {
      const config = { tools: { codeMode: false, toolSearch, ...options } };
      input.attempt.config = config;
      const runtime = createAgentHarnessToolSurfaceRuntimeCore({
        config,
        agentId: "main",
        modelToolsEnabled: true,
      });
      onTestFinished(runtime.cleanup);
      input.bundleTools.uncompactedEffectiveTools = tools;
      Object.assign(input.toolBase, {
        toolHookContext: { config, agentId: "main" },
        toolSurfaceRuntime: runtime,
        toolsEnabled: true,
        codeModeControlsEnabledForRun: runtime.codeModeControlsEnabled,
        toolSearchControlsEnabledForRun: runtime.toolSearchControlsEnabled,
        toolSearchConfig: runtime.plan.toolSearchConfig,
        toolSearchRuntimeConfig: config,
        toolSearchCatalogRef: runtime.toolSearchCatalogRef,
        localModelLeanPreserveToolNames: [],
      });
      return prepareEmbeddedAttemptToolCatalog({
        attempt: input.attempt,
        setup: input.setup,
        preparedToolBase: input.toolBase,
        bundleTools: input.bundleTools,
        abortSignal: input.runAbortSignal,
        executeCodeModeTool: async (request) => {
          const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
          const context = new ExtensionRunner(
            [],
            createExtensionRuntime(),
            process.cwd(),
            SessionManager.inMemory(),
            registry,
          ).createContext();
          const { tool, toolCallId, input: args, signal, onUpdate } = request;
          return request.acceptResultBeforeProjection(
            await tool.execute(toolCallId, args, signal, onUpdate, context),
          );
        },
      });
    };
    const open = async (
      raw: string[],
      search?: Search,
      instructions?: string,
      { pin = load(), reversed = false } = {},
    ) => {
      const tools = weatherTools(calls, raw, instructions, marked);
      if (reversed) {
        tools.reverse();
      }
      const catalog = await build(tools, search);
      const { liveAllowedToolNames } = catalog.toolSearchRunPlan;
      await catalog.installToolListingPin(
        (listing) => listing,
        () => readSessionPinnedTools(pin),
        (inventory) => readSessionToolReservations(pin, inventory),
        () => readSessionToolSnapshot(pin),
      );
      if (search === false) {
        expect(catalog.toolSearch.catalogRegistered).toBe(false);
      }
      const list = () =>
        prepareSessionToolSurface({
          ...pin,
          tools: catalog.effectiveTools,
          legacyRefusalAliases: catalog.legacyRefusalAliases,
        });
      const refresh = (next: string[], guide?: string) => {
        tools.splice(0, tools.length, ...weatherTools(calls, next, guide, marked));
        catalog.refreshTools(() => {});
      };
      const run = async (...requests: WeatherCall[]) => {
        const listed = list();
        const guard = readReservedMcpNames(pin);
        return (await invoke(listed, liveAllowedToolNames, requests, guard)).results;
      };
      const lookup = async (requests: WeatherCall[], listed = list()) => {
        const { results } = await invoke(listed, liveAllowedToolNames, [
          ...requests,
          dispatch(alias),
          dispatch("mcp:weather:" + alias),
        ]);
        expect(JSON.stringify(results.at(-2)?.content)).toContain("Ambiguous tool name");
        expect(results.at(-1)).toMatchObject({ toolName: "dispatch_action", isError: false });
        return results[0];
      };
      return { catalog, list, refresh, run, lookup, save: () => save(pin) };
    };
    return { manager, current, calls, seed, load, open, save, build, fixture, surface };
  }

  const both = [other, original];

  it("refreshes coordinator fields without losing a verified MCP name", async () => {
    const { build, fixture, calls } = weatherSession();
    const { input, appendCustomEntryAsync, prepare } = fixture;
    const probe = weatherTools(calls, [original])[0]!;
    const send = createStubTool("sessions_send");
    input.toolCatalog = await build([...weatherTools(calls, both), send], false);
    await appendCustomEntryAsync("openclaw.system-prompt", {
      prefix: "same chat",
      historyId: null,
      routeKey: buildSystemPromptRouteKey({
        provider: input.attempt.provider,
        model: input.attempt.modelId,
        api: input.attempt.model.api,
        harness: "openclaw",
        surface: "direct:worker-owner",
      }),
      toolPolicy: resolveSessionToolPolicyDigest(input.attempt.config, "main"),
      tools: [
        describeSessionToolDefinition(probe),
        describeSessionToolDefinition({
          ...send,
          parameters: Type.Object({ timeoutSeconds: Type.Number() }),
        }),
      ],
    });
    const gateway = createContext();
    gateway.startupRequiredAgentId = "main";
    await withPluginRuntimeGatewayContextResolver(() => gateway, prepare);
    const { pinTools } = mocks.prepareAgentSession.mock.calls.at(-1)![0].clientToolPreparation;
    const listed: AnyAgentTool[] = pinTools(input.toolCatalog.effectiveTools);
    await listed.find((tool) => tool.name === alias)!.execute("probe", {});
    expect(calls).toEqual([original]);
    const refreshed = listed.find((tool) => tool.name === send.name);
    expect(refreshed).toBeDefined();
    expect(refreshed?.parameters).not.toHaveProperty("properties.timeoutSeconds");
  });

  it.each(["tools", "directory", "code-mode"] as const)(
    "keeps a newly available message tool callable through %s without advertising a direct schema",
    async (mode) => {
      const { build, fixture } = weatherSession();
      const catalog = await build(
        [createStubTool("message")],
        { enabled: true, mode: mode === "code-mode" ? "tools" : mode },
        { codeMode: mode === "code-mode" },
      );
      const { visibleAllowedToolNames, capabilityToolNames } = catalog.toolSearchRunPlan;
      expect(visibleAllowedToolNames.has("message")).toBe(true);
      const { toolSearchCatalogRef: catalogRef, toolSearchConfig } = fixture.input.toolBase;
      const directory = () => buildToolSchemaDirectoryPrompt({ catalogRef, toolSearchConfig });
      const previousDirectory = directory();
      expect(buildRunGrantedToolDirectory(catalogRef)).toBe(NO_RUN_GRANTED_TOOLS);
      const saved = catalog.effectiveTools
        .filter((t) => t.name !== "message")
        .map(({ name, description, parameters }) => ({ name, description, parameters }));
      expect(
        await catalog.installToolListingPin(
          (tools) => tools,
          () => saved,
        ),
      ).toBe(true);
      const check = () => {
        const entries = expectDefined(
          fixture.input.toolBase.toolSearchCatalogRef?.current,
          "catalog",
        );
        expect(catalog.effectiveTools.map((t) => t.name)).toEqual(saved.map((t) => t.name));
        expect(visibleAllowedToolNames.has("message")).toBe(false);
        expect(capabilityToolNames.has("message")).toBe(true);
        expect(findToolSearchCatalogEntry(entries, "message").directVisible).toBe(false);
        expect(directory()).toBe(previousDirectory);
        expect(buildRunGrantedToolDirectory(catalogRef)).toContain("- message (core)");
      };
      check();
      catalog.refreshTools(() => {});
      check();
      if (mode === "tools") {
        const { results } = await invoke(
          catalog.effectiveTools,
          catalog.toolSearchRunPlan.liveAllowedToolNames,
          [dispatch("message")],
        );
        expect(results).toMatchObject([{ toolName: "dispatch_action", isError: false }]);
      }
    },
  );

  it.each(["saved", "bindings", "requester"] as const)(
    "distinguishes a full listing from partial MCP placement on refresh (%s)",
    async (kind) => {
      const { current, open, load, build, surface } = weatherSession();
      const first = await open([original]);
      first.list();
      await first.save();
      if (kind === "bindings") {
        current.toolPolicy = "changed";
      }
      if (kind === "requester") {
        current.requesterMcpListingKey = "bob";
      }
      const pin = load();
      const tools = [createStubTool("message"), ...weatherTools([], [original])];
      const catalog = await build(
        tools,
        kind === "bindings" ? { enabled: true, mode: "tools", exclude: [selector] } : undefined,
      );
      await catalog.installToolListingPin(
        (listing) => listing,
        () => readSessionPinnedTools(pin),
        (inventory) => readSessionToolReservations(pin, inventory),
        () => readSessionToolSnapshot(pin),
      );
      catalog.refreshTools(() => {});
      const direct = kind !== "saved";
      expect(catalog.toolSearchRunPlan.visibleAllowedToolNames.has("message")).toBe(direct);
      expect(surface(pin, catalog.effectiveTools).some((tool) => tool.name === "message")).toBe(
        direct,
      );
    },
  );

  it("counts reserved aliases when sizing the automatic MCP listing", async () => {
    const { seed, current, load, build } = weatherSession();
    await seed([alias]);
    current.toolPolicy = "changed";
    const pin = load();
    const tools = weatherTools([], both);
    for (const tool of tools) {
      tool.description = "x".repeat(5_000);
    }
    const catalog = await build(tools);
    await catalog.installToolListingPin(
      (listing) => listing,
      () => readSessionPinnedTools(pin),
      (inventory) => readSessionToolReservations(pin, inventory),
    );
    expect(catalog.effectiveTools.map((tool) => tool.name)).not.toContain(alias + "-2");
  });

  it("keeps marked MCP tools in the Code Mode catalog and native plugin tools direct", async () => {
    const { build, fixture } = weatherSession();
    const native = { ...createStubTool("directions"), description: "x".repeat(7_000) };
    setPluginToolMeta(native, { pluginId: "maps", optional: false, alwaysLoadedRank: 0 });
    const mcp = expectDefined(weatherTools([], [original], undefined, true)[0], "weather tool");
    mcp.description = "x".repeat(6_100);
    const catalog = await build([native, mcp], undefined, { codeMode: true });
    await catalog.installToolListingPin((listing) => listing);
    const direct = catalog.effectiveTools.map((tool) => tool.name);
    expect(direct).not.toContain(alias);
    expect(direct).toEqual(expect.arrayContaining(["exec", "wait", native.name]));
    const entries = expectDefined(fixture.input.toolBase.toolSearchCatalogRef?.current, "catalog");
    expect(findToolSearchCatalogEntry(entries, alias).source).toBe("mcp");
  });

  it("keeps Gateway-denied MCP tools out of the loading budget", async () => {
    const native = { ...createStubTool("directions"), description: "x".repeat(6_000) };
    setPluginToolMeta(native, { pluginId: "maps", optional: false, alwaysLoadedRank: 0 });
    const denied = expectDefined(weatherTools([], [original], undefined, true)[0], "weather tool");
    denied.description = "x".repeat(7_800);
    const allowed = createMcpStubTool("weather", "fetch");
    const catalog = await weatherSession().build([native, denied, allowed], undefined, {
      gatewayPolicy: { allow: [native.name, allowed.name] },
    });
    await catalog.installToolListingPin((listing) => listing);
    const direct = catalog.effectiveTools.map((tool) => tool.name);
    expect(direct).toEqual(expect.arrayContaining([native.name, allowed.name]));
    expect(direct).not.toContain(alias);
  });

  it.each([
    { direct: 7_800, admin: 2_400, maps: 3_900, travel: [2_000, 2_000], sent: ["trip0", "trip1"] },
    { direct: 4_400, admin: 1_000, maps: 400, travel: [7_600], sent: ["admin", "map"] },
  ])(
    "charges an already direct MCP tool to its plugin and redistributes spare bytes ($direct)",
    async ({ direct, admin, maps, travel, sent }) => {
      const mcp = expectDefined(weatherTools([], [original], undefined, true)[0], "weather tool");
      mcp.description = "x".repeat(direct);
      const native = (pluginId: string, name: string, size: number) => {
        const tool = { ...createStubTool(name), description: "x".repeat(size) };
        setPluginToolMeta(tool, { pluginId, optional: false, alwaysLoadedRank: 0 });
        return tool;
      };
      const tools = [
        mcp,
        native("forecast", "admin", admin),
        native("maps", "map", maps),
        ...travel.map((size, i) => native("travel", `trip${i}`, size)),
      ];
      const catalog = await weatherSession().build(tools);
      await catalog.installToolListingPin((listing) => listing);
      const visible = new Set(catalog.effectiveTools.map((tool) => tool.name));
      expect(tools.map((tool) => tool.name).filter((name) => visible.has(name))).toEqual([
        alias,
        ...sent,
      ]);
    },
  );

  it.each(["automatic", "policy", "explicit", "guided", "marked"])(
    "keeps verified placement through a collision (%s)",
    async (placement) => {
      const { current, open, calls } = weatherSession(placement === "marked");
      const explicit = placement === "explicit" || placement === "guided";
      const guide = placement === "guided" || placement === "marked" ? "Use ISO dates." : undefined;
      const turn = (raw: string[]) => open(raw, explicit ? directSearch : undefined, guide);
      const first = await turn([original]);
      expect(first.list().map((t) => t.name)).toContain(alias);
      await first.save();
      if (placement === "automatic" || placement === "marked") {
        first.refresh(both, guide);
        await first.lookup([makeCall(alias)]);
        expect(calls.splice(0)).toEqual([original, other]);
      } else {
        current.toolPolicy = "changed";
      }
      if (placement === "explicit") {
        const deferred = await open(both, { ...directSearch, include: [selector], exclude: [] });
        expect(deferred.catalog.effectiveTools.map((t) => t.name)).not.toContain(alias + "-2");
        await deferred.run(dispatch("mcp:weather:" + alias + "-2"));
        expect(calls.splice(0)).toEqual([original]);
      }
      const live = await turn(both);
      if (placement === "policy") {
        expect(live.catalog.effectiveTools.map((t) => t.name)).not.toContain(alias);
      }
      const allowed = Array.from({ length: explicit ? 11 : 1 }, (_, i) =>
        makeCall(alias, String(i)),
      );
      await live.lookup(allowed);
      expect(calls.splice(0)).toEqual([...allowed.map(() => original), other]);
      await live.save();
      const missing = await turn([other]);
      expectRefused(await missing.lookup([makeCall(alias)]));
      expect(calls).toEqual([other]);
    },
  );

  it("respects new automatic server guidance and refuses a missing suffixed operation", async () => {
    const { open, calls } = weatherSession();
    const first = await open(both);
    const suffix = alias + "-2";
    await first.run(makeCall(suffix));
    expect(calls.splice(0)).toEqual([original]);
    await first.save();
    first.refresh(both, "Use ISO dates.");
    const [refused] = await first.run(makeCall(suffix));
    const guide = await first
      .list()
      .find((t) => t.name === "tool_describe")!
      .execute("guide", { id: "mcp:weather:" + suffix });
    expectRefused(refused, suffix);
    expect(guide.details).toMatchObject({ mcp: { instructions: "Use ISO dates." } });
    const missing = await open([other]);
    expectRefused((await missing.run(makeCall(suffix)))[0], suffix);
    expect(calls).toEqual([]);
  });

  it.each([{}, { toolPolicy: "new" }, { routeKey: "new" }, { requesterMcpListingKey: "bob" }])(
    "requires an exact catalog ID after a legacy upgrade %j",
    async (change) => {
      const { seed, current, load, open, calls, fixture } = weatherSession();
      await seed([alias, "old_scope_only"]);
      Object.assign(current, change);
      const live = await open(both);
      const { toolSearchCatalogRef: catalogRef, toolSearchConfig } = fixture.input.toolBase;
      const directory = buildToolSchemaDirectoryPrompt({ catalogRef, toolSearchConfig });
      expect(directory).toMatch(/^- mcp:weather:weather__weather-probe(?:[ :]|$)/m);
      const listed = live.list();
      if (Object.keys(change).length) {
        expect(listed.map((t) => t.name)).not.toContain("old_scope_only");
      }
      expect(listed.find((t) => t.name === alias)?.description).toContain(
        "saved tool name is no longer available",
      );
      expectRefused(await live.lookup([makeCall(alias)]));
      await live.save();
      expect(readSessionPinnedTools(load())?.find((t) => t.name === alias)?.mcpIdentity).toBe(
        "legacy:unavailable",
      );
      expect(calls).toEqual([other]);
    },
  );

  it("requires the exact ID when an offline alias returns to a valid pin", async () => {
    const { seed, load, open, calls } = weatherSession();
    await seed([], [alias]);
    expect(readSessionPinnedTools(load())).toEqual([]);
    const back = await open([other]);
    await back.lookup([], back.catalog.effectiveTools);
    expect(calls).toEqual([other]);
  });

  it.each(["inventory", "policy", "offline", "route", "model", "requester", "joined", "alone"])(
    "restores only verified direct calls after a change of %s",
    async (change) => {
      const { manager, current, calls, open, load, surface } = weatherSession();
      const turn = (raw: string[]) => open(raw, false);
      const route = (value: string) => buildSystemPromptRouteKey({ surface: value });
      if (change === "joined" || change === "alone") {
        current.routeKey = route(change === "joined" ? "direct" : "direct:shared");
      }
      const first = await turn([original]);
      expect(first.list()[0]?.name).toBe(alias);
      await first.save();
      if (change === "model") {
        await manager.appendModelChange("fixture", "replacement");
      }
      if (change === "route") {
        current.routeKey = "new";
      }
      if (change === "joined" || change === "alone") {
        current.routeKey = route(change === "joined" ? "direct:shared" : "direct");
      }
      if (change === "requester") {
        current.requesterMcpListingKey = "bob";
        await expectGated(surface(load(), [createStubTool(alias)])[0]!);
      }
      if (change === "policy" || change === "offline") {
        current.toolPolicy = "new";
      }
      if (change === "offline") {
        const empty = await turn([]);
        expect(empty.list().map((t) => t.name)).toEqual([alias]);
        expect(empty.list()[0]?.description).toContain("saved tool name is no longer available");
        expectRefused((await empty.run(makeCall(alias)))[0]);
        await empty.save();
        const back = await turn([original]);
        await back.run(makeCall(alias));
        expect(calls.splice(0)).toEqual([original]);
        await back.save();
      }
      const live = await turn(both);
      if (["route", "model", "requester"].includes(change)) {
        expectRefused((await live.run(makeCall(alias), makeCall(alias + "-2")))[0]);
      } else {
        await live.run(makeCall(alias));
      }
      expect(calls.splice(0)).toEqual([original]);
      if (change === "inventory") {
        const replacement = live.list().find((t) => t.name !== alias)!;
        await replacement.execute("replacement", {});
        expect(calls.splice(0)).toEqual([other]);
      }
      await live.save();
      const removed = await turn([other]);
      expectRefused((await removed.run(makeCall(alias)))[0]);
      expect(calls).toEqual([]);
    },
  );

  it.each(["same tool", "other tool", "both tools", "model", "no field", "text", "number"])(
    "restores a name after people without the tool write (%s)",
    async (change) => {
      const { manager, current, calls, open, load } = weatherSession();
      const turn = (requester: string, raw: string[]) => {
        current.requesterMcpListingKey = requester;
        return open(raw, false);
      };
      const first = await turn("alice", [original]);
      expect(first.list().map((tool) => tool.name)).toEqual([alias]);
      await first.save();
      for (const requester of ["bob", "bob", "carol", "bob"]) {
        const absent = await turn(requester, []);
        expect(absent.list()).toEqual([]);
        await absent.save();
      }
      current.toolPolicy = "new";
      const rebuilt = await turn("bob", []);
      expect(rebuilt.list()).toEqual([]);
      await rebuilt.save();
      if (change === "model") {
        await manager.appendModelChange("fixture", "replacement");
      }
      const damaged = { "no field": undefined, text: "broken", number: { [alias]: 7 } }[change];
      if (damaged || change === "no field") {
        const saved = load().entries.findLast((entry) => entry.type === "custom")!;
        await manager.appendCustomEntryAsync("openclaw.system-prompt", {
          ...(saved.data as object),
          missingToolIdentities: damaged,
        });
      }
      const live = { "other tool": [other], "both tools": both }[change] ?? [original];
      const back = await turn("alice", live);
      const [result] = await back.run(makeCall(alias));
      if (change === "same tool") {
        expect(back.list().map((tool) => tool.name)).toEqual([alias]);
        expect(calls).toEqual([original]);
      } else {
        expectRefused(result);
        expect(calls).toEqual([]);
      }
    },
  );

  it.each([[[original]], [both]])(
    "keeps a tool that returns for the same person (%j)",
    async (raw) => {
      const { current, calls, open } = weatherSession();
      const first = await open([original], false);
      first.list();
      await first.save();
      current.requesterMcpListingKey = "bob";
      const absent = await open([], false);
      expect(absent.list()).toEqual([]);
      await absent.save();
      const back = await open(raw, false);
      const names = back.list().map((tool) => tool.name);
      const [saved] = await back.run(makeCall(alias));
      if (raw.length === 1) {
        expect(names).toEqual([alias]);
      } else {
        expectRefused(saved);
        expect(calls).toEqual([]);
        await back.run(...names.filter((name) => name !== alias).map((name) => makeCall(name)));
      }
      expect(calls).toContain(original);
    },
  );

  it.each([undefined, false] as const)(
    "keeps a saved name when its tool returns to the same person (search %s)",
    async (search) => {
      const { current, calls, open } = weatherSession();
      for (const [requester, raw] of [
        ["alice", [original]],
        ["bob", []],
      ] as const) {
        current.requesterMcpListingKey = requester;
        const turn = await open([...raw], search);
        turn.list();
        await turn.save();
      }
      const back = await open([original], search);
      const names = back.list().map((tool) => tool.name);
      expect(names.filter((name) => name.startsWith("weather"))).toEqual([alias]);
      await back.run(makeCall(alias));
      expect(calls).toEqual([original]);
    },
  );

  it.each([undefined, false] as const)(
    "keeps a saved name after a similar tool was refused (search %s)",
    async (search) => {
      const { current, calls, open } = weatherSession();
      for (const [requester, raw] of [
        ["alice", [original]],
        ["bob", []],
        ["alice", [other]],
      ] as const) {
        current.requesterMcpListingKey = requester;
        const turn = await open([...raw], search);
        turn.list();
        if (raw[0] === other) {
          expectRefused((await turn.run(makeCall(alias)))[0]);
          expect(calls).toEqual([]);
        }
        await turn.save();
      }
      const back = await open([original], search);
      expect(back.list().map((tool) => tool.name)).toContain(alias);
      await back.run(makeCall(alias));
      expect(calls).toEqual([original]);
    },
  );

  const directWeather: Search = {
    enabled: true,
    mode: "tools",
    exclude: [{ source: "mcp", name: "weather__*" }],
  };
  it.each(
    ["bob", "alice"].flatMap((who) =>
      [undefined, false, directWeather].flatMap((search) =>
        [original, other].map((raw) => ({ who, search, raw })),
      ),
    ),
  )("keeps a saved suffix on its own tool (%j)", async ({ who, search, raw }) => {
    const { current, calls, open } = weatherSession();
    const suffix = alias + "-2";
    const turn = async (requester: string, live: string[]) => {
      current.requesterMcpListingKey = requester;
      const opened = await open(live, search);
      opened.list();
      return opened;
    };
    const first = await turn("alice", both);
    await first.run(makeCall(suffix));
    expect(calls.splice(0)).toEqual([original]);
    await first.save();
    await (await turn("bob", [])).save();
    for (const live of [[raw], both, [other], [original]]) {
      const next = await turn(who, live);
      const results = await next.run(makeCall(alias), makeCall(suffix));
      for (const [i, owner] of [other, original].entries()) {
        if (!live.includes(owner)) {
          expect(results[i]).toMatchObject({ toolName: i ? suffix : alias });
          expect(JSON.stringify(results[i])).toMatch(/not available|not found/);
        }
      }
      expect(calls.splice(0)).toEqual(both.filter((name) => live.includes(name)));
      await next.save();
    }
  });

  it.each([undefined, false, directWeather])(
    "keeps every saved name after its tool also got a suffix (search %j)",
    async (search) => {
      const { current, calls, open } = weatherSession();
      const names = [alias];
      for (const [requester, live] of [
        ["alice", [original]],
        ["bob", both],
        ["alice", [original]],
        ["alice", [original]],
      ] as const) {
        current.requesterMcpListingKey = requester;
        const turn = await open([...live], search);
        turn.list();
        if (requester === "alice") {
          await turn.run(...names.map((name) => makeCall(name)));
          expect(calls.splice(0)).toEqual(names.map(() => original));
        } else {
          names.push(alias + "-2");
        }
        await turn.save();
      }
    },
  );

  it.each([
    { between: [["bob", [original]]] },
    {
      between: [
        ["bob", []],
        ["alice", [original]],
        ["bob", []],
      ],
    },
  ] as const)(
    "offers a similar tool beside the returning owner of a saved name (%j)",
    async ({ between }) => {
      const { current, calls, open } = weatherSession();
      for (const [requester, live] of [
        ["alice", [other]] as const,
        ...between,
        ["bob", both] as const,
      ]) {
        current.requesterMcpListingKey = requester;
        const turn = await open([...live], directWeather);
        turn.list();
        if (live === both) {
          await turn.run(makeCall(alias), makeCall(alias + "-2"));
          expect(calls).toEqual(both);
        }
        await turn.save();
      }
    },
  );

  it.each([{ before: [] }, { before: [["bob", []]] }] as const)(
    "keeps a colliding tool deferred for another person (%j)",
    async ({ before }) => {
      const { current, calls, open } = weatherSession();
      const exact: Search = { enabled: true, mode: "tools", exclude: [selector] };
      for (const [requester, live] of [
        ["alice", [original]] as const,
        ...before,
        ["bob", both] as const,
        ["bob", both] as const,
      ]) {
        current.requesterMcpListingKey = requester;
        const turn = await open([...live], exact);
        const names = turn.list().map((tool) => tool.name);
        if (live === both) {
          expect(names).not.toContain(alias + "-2");
          await turn.run(dispatch("mcp:weather:" + alias + "-2"));
          expect(calls.splice(0)).toEqual([original]);
        }
        await turn.save();
      }
    },
  );

  const searches: Search[] = [
    { enabled: true, mode: "tools" },
    false,
    directWeather,
    { enabled: true, mode: "tools", include: [{ source: "mcp" }] },
  ];
  it.each(
    searches.flatMap((search) =>
      [false, true].flatMap((reversed) =>
        [false, true].map((persisted) => ({ search, reversed, persisted })),
      ),
    ),
  )("lists each name once beside a similar tool (%j)", async ({ search, reversed, persisted }) => {
    for (const pair of [both, ["weather-Probe", other]]) {
      for (const [first, second] of [pair, pair.toReversed()]) {
        for (const requesters of [
          ["alice", "bob", "bob", "alice"],
          ["alice", "bob", "alice", "bob"],
        ]) {
          const { current, calls, load, open, save } = weatherSession();
          const memory = load();
          const owners = new Map<string, string>();
          for (const [i, live] of [[first!], [second!], pair, pair].entries()) {
            current.requesterMcpListingKey = requesters[i]!;
            const pin = persisted ? load() : { ...memory, ...current };
            const turn = await open(live, search, undefined, { pin, reversed });
            const names = turn.list().map((tool) => tool.name);
            expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
            const saved = names.filter((name) => name.startsWith("weather__"));
            for (const name of new Set([...saved, ...owners.keys()])) {
              await turn.run(makeCall(name));
              for (const raw of calls.splice(0)) {
                expect(owners.get(name) ?? raw).toBe(raw);
                owners.set(name, raw);
              }
            }
            await save(pin, persisted);
          }
        }
      }
    }
  });

  async function expectGated(tool: AnyAgentTool) {
    expect((await tool.execute("old", {})).details).toMatchObject({ gated: true });
  }

  it.each(["separate", "together", "policy"])(
    "reconnects direct tools after an offline upgrade (%s)",
    async (change) => {
      const { current, load, seed, open, calls, surface } = weatherSession();
      await seed([alias]);
      const pin = load();
      const tools = [createStubTool(alias)];
      const saved = { prefix: "Saved", tools: [...readSessionPinnedTools(pin)!] };
      await expectGated(surface(pin, tools)[0]!);
      await expectGated(listSessionForkTools(saved, tools)[0]!);
      if (change === "policy") {
        current.toolPolicy = "new";
      }
      const check = async (live: Awaited<ReturnType<typeof open>>) => {
        expectRefused((await live.run(makeCall(alias), makeCall(alias + "-2")))[0]);
        expect(calls.splice(0)).toEqual([original]);
      };
      const empty = await open([], false);
      const listed = empty.list();
      await empty.save();
      if (change === "policy") {
        expect(listed).toEqual([]);
        empty.refresh([original]);
        await check(empty);
      } else {
        expect(listed.map((t) => t.name)).toEqual([alias]);
        expect(listed[0]?.description).toContain("saved tool name is no longer available");
        expectRefused((await empty.run(makeCall(alias)))[0]);
      }
      for (const raw of change === "together" ? [both] : [[original], both]) {
        const live = await open(raw, false);
        await check(live);
        await live.save();
        expect(readSessionPinnedTools(load())?.find((t) => t.name === alias)?.mcpIdentity).toBe(
          "legacy:unavailable",
        );
      }
      const removed = await open([other], false);
      expectRefused((await removed.run(makeCall(alias), makeCall(alias + "-2")))[0]);
      expect(calls).toEqual([]);
    },
  );

  it.each([false, true])(
    "never moves an alternating requester's name to another tool (persisted=%s)",
    async (persisted) => {
      const { save, current, load, surface } = weatherSession();
      const memory = load();
      const owners = new Map<string, string>();
      for (const requester of ["alice", "bob", "alice", "bob", "bob", "alice"]) {
        current.requesterMcpListingKey = requester;
        const pin = persisted ? load() : { ...memory, ...current };
        const raw = requester === "alice" ? original : other;
        const tools = weatherTools([], [raw]);
        const listed = surface(pin, tools);
        const live = listed.filter((t) => t.execute === tools[0]!.execute);
        expect(live).toHaveLength(1);
        for (const refused of listed.filter((t) => t !== live[0])) {
          await expectGated(refused);
        }
        expect(owners.get(live[0]!.name) ?? raw).toBe(raw);
        owners.set(live[0]!.name, raw);
        await save(pin, persisted);
      }
    },
  );

  it.each([false, true])("stops on the eleventh refusal (in inventory=%s)", async (inInventory) => {
    const name = alias + "-2";
    const refused = gateAgentToolExecution(createStubTool(name), "Unavailable");
    const names = new Set(inInventory ? [alias, name] : [alias]);
    const attempts = Array.from({ length: 11 }, (_, i) => makeCall(name, String(i)));
    const { results, last } = await invoke([refused], names, attempts, [name]);
    expect(last).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining(name) }],
    });
    expect(results.map((t) => t.toolName)).toEqual(attempts.slice(0, 10).map((t) => t.name));
  });

  it("matches callable names by case and promotes only the live suffix after an upgrade", async () => {
    const { calls, load, seed, surface } = weatherSession();
    const tools = weatherTools(calls, [original]);
    const upper = alias.toUpperCase();
    const names = new Set([alias]);
    await invoke(tools, names, [makeCall(upper), textCall(upper)], [alias]);
    expect(calls.splice(0)).toEqual([original, original]);
    await seed([alias]);
    const listed = surface(load(), tools);
    const { results } = await invoke(listed, names, [textCall(alias + "-2"), textCall(alias)]);
    expect(results.map((t) => t.toolName)).toEqual([alias + "-2"]);
    expect(calls).toEqual([original]);
  });

  it.each(["exact", "uppercase", "retained"])(
    "never repairs a saved suffix into the base operation (%s)",
    async (spelling) => {
      const { calls, seed, save, load, surface } = weatherSession();
      const reserved = alias + "-2";
      const requested = spelling === "exact" ? reserved : reserved.toUpperCase();
      const retained = spelling === "retained";
      await seed(retained ? [reserved] : [], retained ? undefined : [reserved]);
      const tools = weatherTools(calls, [other]);
      const pin = load();
      const listed = surface(pin, tools);
      expect(listed.map((t) => t.name)).toEqual(retained ? [reserved, alias] : [alias]);
      expect(listed.at(-1)?.execute).toBe(tools[0]!.execute);
      await save(pin);
      const { results } = await invoke(
        listed,
        new Set([alias]),
        [makeCall(requested), makeCall(alias), textCall(requested)],
        readReservedMcpNames(load()),
      );
      expect(results[0]).toMatchObject({ toolName: requested, isError: true });
      expect(calls).toEqual([other]);
    },
  );

  it("keeps the prompt and executor on the restored MCP operation", async () => {
    const { fixture, build, calls } = weatherSession();
    const { input } = fixture;
    const render = async (...rawNames: string[]) => {
      const tools = weatherTools(calls, rawNames);
      input.toolCatalog = await build(tools, directSearch);
      const { toolSearchCatalogRef, toolSearchConfig, toolSearchRuntimeConfig } = input.toolBase;
      let preparedSystemPrompt: ReturnType<typeof prepareEmbeddedAttemptSystemPrompt> | undefined;
      input.prepareSystemPrompt = (promptInputs) =>
        (preparedSystemPrompt = prepareEmbeddedAttemptSystemPrompt({
          ...promptInputs,
          attempt: input.attempt,
          setup: input.setup,
          activeContextEngine: undefined,
          bootstrap: createEmptyPromptBootstrap(),
          referencePaths: { docsPath: "/repo/docs", sourcePath: "/repo" },
          effectiveTools: input.toolCatalog.effectiveTools,
          capabilityToolNames: input.toolCatalog.toolSearchRunPlan.capabilityToolNames,
          isRawModelRun: false,
          modelToolsEnabled: true,
          skillsPrompt: "",
          toolSearchDirectoryEnabled: true,
          toolSearchCatalogRef,
          toolSearchConfig,
          toolSearchRuntimeConfig,
        }));
      const runtime = await fixture.prepare();
      const prepared = await expectDefined(preparedSystemPrompt, "prepared system prompt");
      expect(prepared.systemPromptReport?.systemPrompt).toMatchObject({
        chars: "runtime prompt".length,
        hash: createHash("sha256").update("runtime prompt").digest("hex"),
      });
      const { initialSystemPrompt, clientToolPreparation } =
        mocks.prepareAgentSession.mock.calls.at(-1)![0];
      if (rawNames.length > 1) {
        expect(initialSystemPrompt).toContain("mcp:weather:" + alias);
        expect(initialSystemPrompt).not.toContain("mcp:weather:" + alias + "-2");
        const live = tools.filter((t) => t.name === alias + "-2");
        expect(live).toHaveLength(1);
        expect(() =>
          prepareEmbeddedAttemptClientTools({
            ...clientToolPreparation,
            attempt: input.attempt,
            effectiveTools: live,
            uncompactedEffectiveTools: live,
            readReservedMcpNames: undefined,
            clientTools: [createClientToolDefinition(alias)],
          }),
        ).toThrow("client tool name conflict: " + alias);
        expect(calls).toEqual(["weather.probe"]);
      }
      const restored = toolSearchCatalogRef?.current?.entries.find(
        (entry) => getPluginToolMeta(entry.tool)?.mcp?.toolName === "weather.probe",
      );
      if (restored) {
        expect(restored.directVisible).toBe(true);
      }
      const listed: AnyAgentTool[] = clientToolPreparation.pinTools(
        input.toolCatalog.effectiveTools,
      );
      const direct = listed.find((t) => t.name === alias)!;
      expect(getPluginToolMeta(direct)?.mcp?.toolName).toBe("weather.probe");
      await direct.execute("probe", {});
      const refresh = await expectDefined(prepared.prepareToolPrompt, "tool prompt")(listed);
      const prompt = await runtime.prepareSystemPromptUpdate!(refresh(initialSystemPrompt), true);
      prompt.commit?.();
      await fixture.persist(runtime);
      return {
        prompt: prompt.systemPrompt,
        definitions: listed.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })),
      };
    };
    const initial = await render("weather.probe");
    expect(await render("weather-probe", "weather.probe")).toEqual(initial);
    expect(calls).toEqual(["weather.probe", "weather.probe"]);
  });
});
