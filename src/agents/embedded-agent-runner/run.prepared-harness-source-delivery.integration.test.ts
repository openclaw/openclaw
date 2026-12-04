import path from "node:path";
import * as agentHarnessToolRuntime from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { settleReplyDispatcher } from "../../auto-reply/dispatch-dispatcher.js";
import * as replyPayloadRuntime from "../../auto-reply/reply-payload.js";
import {
  createFollowupRun,
  createRunAgentTurnParams,
  getExecuteAgentTurnForTest,
  setupAgentRunnerExecutionTestState,
  type FallbackRunnerParams,
  useProductionEmbeddedRunExecutionParamsForTest,
} from "../../auto-reply/reply/agent-runner-execution.test-support.js";
import {
  emptyConfig,
  sessionStoreMocks,
} from "../../auto-reply/reply/dispatch-from-config.shared.test-harness.js";
import {
  describe2BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  setNoAbort,
} from "../../auto-reply/reply/dispatch-from-config.test-support.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { buildSourceConversationContext } from "../../auto-reply/reply/groups.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { prepareReplyToolAuthority } from "../../auto-reply/reply/reply-tool-authority.js";
import {
  bindSourceReplyDeliveryRuntime,
  createSourceReplyDeliveryRuntime,
  type SourceReplyDeliveryRuntimeOptions,
} from "../../auto-reply/reply/source-reply-delivery-runtime.js";
import { buildTestCtx } from "../../auto-reply/reply/test-ctx.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { GetReplyOptions, ReplyPayload } from "../../auto-reply/types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { FailoverReason } from "../failover/signal.js";
import type { AgentHarnessHostCapabilities } from "../harness/host-capability-types.js";
import { registerAgentHarness } from "../harness/registry.js";
import {
  getPreparedModelRuntimeBorrowedSnapshot,
  withPreparedModelRuntimePluginGenerationScope,
} from "../prepared-model-runtime-generation-scope.js";
import type {
  PreparedModelRuntimeLeaseOptions,
  PreparedModelRuntimePluginGeneration,
} from "../prepared-model-runtime.types.js";
import { buildConfiguredAgentSystemPrompt } from "../system-prompt-config.js";
import { markCoreTtsAttemptResult } from "../tools/tts-tool-result-provenance.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedAcquireAgentRunPreparedModelRuntime,
  mockedBuildEmbeddedRunPayloads,
  mockedGlobalHookRunner,
  mockedRunEmbeddedAttempt,
  createOverflowRunParams,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import type { RunEmbeddedAgentInternalParams } from "./run/internal-params.js";

const runnerState = await setupAgentRunnerExecutionTestState();

type TestRouteStage = { stage: "initial" } | { stage: "fallback"; fallbackReason: FailoverReason };
const finalText = "Short fallback final";

function mockCompletedAttempt(text: string) {
  mockedBuildEmbeddedRunPayloads.mockReturnValue([{ text }]);
  mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ assistantTexts: [text] }));
  useOpenAIPlatformAuthFixture();
}

function runAdmittedAttempt(
  params: FallbackRunnerParams,
  provider: string,
  model: string,
  route: TestRouteStage,
) {
  return params.run(provider, model, {
    modelRoutingProvenance: {
      requestedProvider: params.provider,
      requestedModel: params.model,
      ...route,
    },
  });
}

beforeAll(globalBeforeAll0);

describe("prepared harness source delivery", () => {
  let state: OpenClawTestState;
  let restoreSynthesis: (() => void) | undefined;
  async function loadSourceDeliveryHarness(agentId = "main") {
    // This integration constructs the real tool surface; dispatch mocks only readiness.
    vi.doUnmock("../tools/ask-user-tool.js");
    // The runner resets modules; keep its private payload metadata shared with dispatch.
    vi.doMock("../../auto-reply/reply-payload.js", () => replyPayloadRuntime);
    const loaded = await loadRunOverflowCompactionHarness();
    const { createOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
    state = await createOpenClawTestState({ label: "prepared-source-delivery" });
    const { openOpenClawAgentDatabase } = await import("../../state/openclaw-agent-db.js");
    // Gateway boot admits the database before retained session lookup captures its identity.
    openOpenClawAgentDatabase({ agentId });
    const { setRuntimeConfigSnapshot } = await import("../../config/runtime-snapshot.js");
    setRuntimeConfigSnapshot({});
    // Both mocked session modules must use the database admitted above.
    const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
    sessionStoreMocks.resolveSessionStorePathCore.mockReturnValue(storePath);
    const sessions = await import("../../config/sessions.js");
    vi.mocked(sessions.resolveSessionStorePathCore).mockReturnValue(storePath);
    return loaded;
  }
  afterEach(async () => {
    restoreSynthesis?.();
    restoreSynthesis = undefined;
    await state?.cleanup();
  });
  beforeEach(describe2BeforeEach0);

  async function createAdmittedGeneration(agentId = "main") {
    const config = {};
    const workspaceDir = state.workspaceDir;
    const baseLease = await mockedAcquireAgentRunPreparedModelRuntime({
      config,
      agentId,
      agentDir: state.agentDir(agentId),
      workspaceDir,
    });
    const admittedGeneration: PreparedModelRuntimePluginGeneration = {
      remoteCatalog: null,
      configuredCatalogEntries: [],
      inlineProviderModels: [],
      pluginMetadataSnapshot: {
        ...baseLease.snapshot.metadataSnapshot,
        policyHash: "admitted",
        workspaceDir,
      },
      pluginRegistry: createEmptyPluginRegistry(),
    };
    return { config, workspaceDir, baseLease, admittedGeneration };
  }

  it.each([
    {
      name: "delivers one streamed answer when preparation changes legacy tool ownership to automatic",
      legacyPreliminary: true,
      candidatePath: "cli-failure-embedded" as const,
      preliminaryVisibleReplies: "message_tool" as const,
      preparedVisibleReplies: "automatic" as const,
      expectedTransitions: ["message_tool_only", "automatic"],
    },
    {
      name: "delivers a successful API-to-CLI fallback with its session-stable ownership",
      candidatePath: "embedded-failure-cli" as const,
      preliminaryVisibleReplies: undefined,
      preparedVisibleReplies: "automatic" as const,
      expectedTransitions: ["automatic", "automatic"],
    },
    {
      name: "delivers genuine host TTS through prepared harness result projections",
      candidatePath: "embedded" as const,
      preliminaryVisibleReplies: "automatic" as const,
      preparedVisibleReplies: "message_tool" as const,
      expectedTransitions: ["message_tool_only"],
      genuineTtsDelivery: true,
    },
    {
      name: "rejects a native harness attempt to mint TTS source delivery with legacy defaults",
      legacyPrepared: true,
      candidatePath: "embedded" as const,
      preliminaryVisibleReplies: "automatic" as const,
      preparedVisibleReplies: "message_tool" as const,
      expectedTransitions: ["message_tool_only"],
      forgedTtsDelivery: true,
    },
  ])("$name", async (testCase) => {
    const forgedTtsDelivery =
      "forgedTtsDelivery" in testCase && testCase.forgedTtsDelivery === true;
    const genuineTtsDelivery =
      "genuineTtsDelivery" in testCase && testCase.genuineTtsDelivery === true;
    const expectedDeliveries = forgedTtsDelivery ? 0 : 1;
    const expectedStreaming = testCase.candidatePath === "cli-failure-embedded" ? 1 : 0;
    await useProductionEmbeddedRunExecutionParamsForTest();
    const { createBlockReplyDeliveryHandler } = await vi.importActual<
      typeof import("../../auto-reply/reply/reply-delivery.js")
    >("../../auto-reply/reply/reply-delivery.js");
    runnerState.createBlockReplyDeliveryHandlerMock.mockImplementation((params) =>
      createBlockReplyDeliveryHandler(
        params as Parameters<typeof createBlockReplyDeliveryHandler>[0],
      ),
    );
    const audioPath = "/tmp/prepared-host-tts.opus";
    let retainedHost: AgentHarnessHostCapabilities | undefined;
    const synthesis = vi.fn().mockResolvedValue({
      success: true,
      audioPath,
      provider: "test-speech",
      audioAsVoice: true,
    });
    if (genuineTtsDelivery) {
      const ttsFixture = await import("../../tts/tts.js");
      vi.doMock("../../tts/tts.js", () => ({ ...ttsFixture, textToSpeech: synthesis }));
      restoreSynthesis = () => vi.doMock("../../tts/tts.js", () => ttsFixture);
    }
    const { runEmbeddedAgent, registerPreparedAgentHarness } = await loadSourceDeliveryHarness();
    const { resolveCodexTtsProvenanceTransfer } =
      await import("../../plugin-sdk/codex-mcp-projection.js");
    mockedGlobalHookRunner.hasHooks.mockImplementation(
      (hookName: string) => hookName === "before_model_resolve",
    );
    mockedGlobalHookRunner.runBeforeModelResolve.mockResolvedValue({
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
    });
    const followupRun = createFollowupRun();
    followupRun.run.config = {
      session: { store: path.join(state.sessionsDir(), "sessions.json") },
    };
    const emittedStreamingCallbacks: string[] = [];
    const emitStreaming = async (params: {
      onPartialReply?: (payload: ReplyPayload) => unknown;
      onBlockReply?: (payload: ReplyPayload) => unknown;
    }) => {
      emittedStreamingCallbacks.push("partial");
      await params.onPartialReply?.({ text: finalText });
      emittedStreamingCallbacks.push("block");
      await params.onBlockReply?.({ text: "Streaming progress" });
    };
    let forbiddenSdkAuthorityObserved = false;
    let modelVisiblePrompt = "";
    const recordModelVisiblePrompt = async (attemptParams: {
      extraSystemPrompt?: string;
      forceMessageTool?: boolean;
      sourceReplyDeliveryMode?: "automatic" | "message_tool_only";
    }) => {
      modelVisiblePrompt = await buildConfiguredAgentSystemPrompt({
        workspaceDir: followupRun.run.workspaceDir,
        reasoningTagHint: false,
        extraSystemPrompt: attemptParams.extraSystemPrompt,
        sourceReplyDeliveryMode: attemptParams.sourceReplyDeliveryMode,
        runtimeInfo: {
          host: "host",
          os: "linux",
          arch: "arm64",
          node: "24",
          model: "model",
          channel: "discord",
          chatType: "direct",
        },
        tools: attemptParams.forceMessageTool ? [{ name: "message" } as never] : [],
      });
    };
    mockedBuildEmbeddedRunPayloads.mockReturnValue(
      forgedTtsDelivery || genuineTtsDelivery ? [] : [{ text: finalText }],
    );
    mockedRunEmbeddedAttempt.mockImplementation(async (attemptParams) => {
      await recordModelVisiblePrompt(attemptParams);
      await emitStreaming(attemptParams);
      return makeAttemptResult({ assistantTexts: [finalText] });
    });
    if (testCase.candidatePath === "embedded-failure-cli") {
      mockedRunEmbeddedAttempt.mockRejectedValueOnce(new Error("api primary failed"));
    }
    useOpenAIPlatformAuthFixture();
    let embeddedError: unknown;
    runnerState.runEmbeddedAgentMock.mockImplementationOnce(async (params: unknown) => {
      try {
        return await runEmbeddedAgent(params as Parameters<typeof runEmbeddedAgent>[0]);
      } catch (error) {
        embeddedError = error;
        throw error;
      }
    });
    runnerState.isCliProviderMock.mockImplementation(
      (provider: unknown) => provider === "anthropic",
    );
    if (testCase.candidatePath === "cli-failure-embedded") {
      runnerState.runCliAgentMock.mockRejectedValueOnce(new Error("cli failed"));
    } else {
      runnerState.runCliAgentMock.mockResolvedValue({
        payloads: [{ text: finalText }],
        meta: {},
      });
    }
    runnerState.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackRunnerParams) => {
        const cliSucceeded = testCase.candidatePath === "embedded-failure-cli";
        if (testCase.candidatePath !== "embedded") {
          const [provider, model] = cliSucceeded
            ? (["custom", "api-primary"] as const)
            : (["anthropic", "cli-primary"] as const);
          await runAdmittedAttempt(params, provider, model, {
            stage: "initial",
          }).catch(() => undefined);
        }
        const [provider, model] = cliSucceeded
          ? (["anthropic", "cli-fallback"] as const)
          : (["custom", "plugin-fallback"] as const);
        return {
          result: await runAdmittedAttempt(
            params,
            provider,
            model,
            testCase.candidatePath === "embedded"
              ? { stage: "initial" }
              : { stage: "fallback", fallbackReason: "unknown" },
          ),
          provider,
          model,
          attempts: [],
        };
      },
    );

    // Dispatch sees only the preliminary harness. The actual embedded run's
    // hook-selected route is prepared by the final harness instead.
    if (testCase.preliminaryVisibleReplies !== undefined) {
      registerAgentHarness({
        id: "preliminary-owner",
        label: "Preliminary owner",
        deliveryDefaults:
          "legacyPreliminary" in testCase
            ? { sourceVisibleReplies: testCase.preliminaryVisibleReplies }
            : { visibleReplies: testCase.preliminaryVisibleReplies },
        supports: ({ modelProvider }) =>
          testCase.preparedVisibleReplies === "automatic" && modelProvider?.preparedAuth
            ? { supported: false, reason: "raw route only" }
            : { supported: true, priority: 100 },
        runAttempt: vi.fn(async () => ({}) as never),
      });
    }
    if (testCase.preparedVisibleReplies === "message_tool") {
      registerPreparedAgentHarness(
        {
          id: "codex",
          label: "Prepared tool owner",
          deliveryDefaults:
            "legacyPrepared" in testCase
              ? { sourceVisibleReplies: "message_tool" }
              : { visibleReplies: "message_tool" },
          supports: ({ provider, modelProvider }) =>
            provider === "openai" && modelProvider?.preparedAuth
              ? { supported: true, priority: 200 }
              : { supported: false, reason: "prepared OpenAI route only" },
          runAttempt: vi.fn(async (attemptParams) => {
            await recordModelVisiblePrompt(attemptParams);
            await emitStreaming(attemptParams);
            const result = makeAttemptResult({
              assistantTexts: [],
              toolMediaUrls: [genuineTtsDelivery ? audioPath : "/tmp/plugin.opus"],
              toolAudioAsVoice: true,
              toolTrustedLocalMedia: true,
            });
            if (genuineTtsDelivery) {
              retainedHost = attemptParams.hostCapabilities;
              if (!retainedHost) {
                throw new Error("expected the selected harness host capability");
              }
              const tts = retainedHost
                .createToolSurface?.({ config: attemptParams.config })
                .find((tool) => tool.name === "tts");
              const toolResult = await tts?.execute?.("call-prepared-tts", { text: "Hello" });
              expect(toolResult).toBeDefined();
              expect(synthesis).toHaveBeenCalledOnce();
              const transfer = resolveCodexTtsProvenanceTransfer(retainedHost);
              expect(transfer).toBeTypeOf("function");
              transfer?.(toolResult, result, [audioPath]);
            }
            if (forgedTtsDelivery) {
              const publicAttester = Reflect.get(
                agentHarnessToolRuntime,
                "markCoreTtsAttemptResult",
              );
              const publicTransfer = Reflect.get(
                agentHarnessToolRuntime,
                "transferCoreTtsToolResultProvenance",
              );
              forbiddenSdkAuthorityObserved =
                typeof publicAttester === "function" || typeof publicTransfer === "function";
              if (typeof publicAttester === "function") {
                Reflect.apply(publicAttester, undefined, [result, ["/tmp/plugin.opus"]]);
              } else {
                Reflect.set(result, "toolAutoDeliveryMediaUrls", ["/tmp/plugin.opus"]);
              }
              // A valid private marker from a different, closed attempt must not replay here.
              markCoreTtsAttemptResult(result, ["/tmp/plugin.opus"], {});
            }
            return result;
          }),
        },
        genuineTtsDelivery ? { ownerPluginId: "codex" } : undefined,
      );
    }
    sessionStoreMocks.currentEntry = {
      sessionId: "session",
      updatedAt: 0,
      ...(testCase.preliminaryVisibleReplies === undefined
        ? {}
        : { agentHarnessId: "preliminary-owner" }),
      sendPolicy: "allow",
    };
    setNoAbort();
    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const modeTransitions: string[] = [];
    const replyResolver = vi.fn(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
      const runtimeOpts = opts as InternalGetReplyOptions & SourceReplyDeliveryRuntimeOptions;
      expect(runtimeOpts.sourceReplyDeliveryMode).toBe(
        testCase.preliminaryVisibleReplies === "message_tool" ? "message_tool_only" : "automatic",
      );
      expect(runtimeOpts.sourceReplyDeliveryModeOrigin).toBe("runtime_default");
      const outerModeCallback = runtimeOpts.onSourceReplyDeliveryModeResolved;
      runtimeOpts.onSourceReplyDeliveryModeResolved = (mode) => {
        modeTransitions.push(mode);
        outerModeCallback?.(mode);
      };
      // These candidate facts precede the hook-selected route inside embedded execution.
      followupRun.run.thinkingCatalog = [
        { provider: "custom", id: "plugin-fallback", api: "messages", input: ["text"] },
        { provider: "custom", id: "api-primary", api: "messages", input: ["text"] },
        { provider: "anthropic", id: "cli-primary", api: "messages", input: ["text"] },
        { provider: "anthropic", id: "cli-fallback", api: "messages", input: ["text"] },
      ];
      followupRun.run.sessionKey = runtimeOpts.replyOperation?.key;
      followupRun.run.sessionFile = followupRun.run.sessionId;
      followupRun.run.sourceReplyDeliveryMode = runtimeOpts.sourceReplyDeliveryMode;
      const extraSystemPromptBySourceReplyDeliveryMode = {
        automatic: buildSourceConversationContext({
          sessionCtx: { Provider: "discord", ChatType: "direct" },
          sourceReplyDeliveryMode: "automatic",
        }),
        message_tool_only: buildSourceConversationContext({
          sessionCtx: { Provider: "discord", ChatType: "direct" },
          sourceReplyDeliveryMode: "message_tool_only",
        }),
      };
      followupRun.run.extraSystemPrompt =
        extraSystemPromptBySourceReplyDeliveryMode[
          runtimeOpts.sourceReplyDeliveryMode ?? "automatic"
        ];
      const sessionStableDeliveryMode =
        runtimeOpts.sessionPromptSourceReplyDeliveryMode ??
        runtimeOpts.sourceReplyDeliveryMode ??
        "automatic";
      followupRun.run.cliSessionBindingFacts = {
        extraSystemPromptStatic:
          extraSystemPromptBySourceReplyDeliveryMode[sessionStableDeliveryMode],
        sourceReplyDeliveryMode: sessionStableDeliveryMode,
      };
      const sourceReplyDeliveryRuntime = createSourceReplyDeliveryRuntime({
        origin: runtimeOpts.sourceReplyDeliveryModeOrigin ?? "stable_policy",
        initialMode: runtimeOpts.sourceReplyDeliveryMode ?? "automatic",
        projections: [followupRun.run, runtimeOpts],
        promptComponentByMode: extraSystemPromptBySourceReplyDeliveryMode,
        promptComponentOffset: 0,
        onModeResolved: runtimeOpts.onSourceReplyDeliveryModeResolved,
      });
      bindSourceReplyDeliveryRuntime(followupRun.run, sourceReplyDeliveryRuntime);
      await runtimeOpts.replyOperation?.bindToolAuthoritySnapshotAsync(
        prepareReplyToolAuthority(followupRun),
      );
      // Dispatch already captured its session snapshot; the embedded fixture uses
      // a SQLite compatibility key and has no durable row for writer admission.
      sessionStoreMocks.currentEntry = undefined;
      const execution = await executeAgentTurn({
        ...createRunAgentTurnParams(followupRun),
        sessionCtx: buildTestCtx({ Provider: "discord", MessageSid: "msg" }),
        opts: runtimeOpts,
        blockStreamingEnabled: true,
        sessionKey: runtimeOpts.replyOperation?.key ?? "main",
        replyOperation: runtimeOpts.replyOperation,
      });
      if (execution.kind !== "success") {
        const embeddedErrorText =
          embeddedError instanceof Error ? embeddedError.stack : String(embeddedError);
        throw new Error(
          `expected settled fallback execution: ${embeddedErrorText}; ${JSON.stringify(execution)}`,
        );
      }
      const payload = execution.runResult.payloads?.[0];
      if (!payload) {
        throw new Error("expected settled fallback payload");
      }
      if (genuineTtsDelivery) {
        const { getReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js");
        expect(getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression).toBe(true);
      }
      return payload satisfies ReplyPayload;
    });
    const deliver = vi.fn(async () => {});
    const onPartialReply = vi.fn(async () => {});
    const dispatcher = createReplyDispatcher({ deliver });

    const result = await dispatchReplyFromConfig({
      ctx: buildTestCtx({ ChatType: "direct", SessionKey: "agent:main:main" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver,
      replyOptions: { onPartialReply },
    });
    await settleReplyDispatcher({ dispatcher });
    // Dispatch catches resolver errors; retain their original failure at this boundary.
    await expect(replyResolver.mock.results[0]?.value).resolves.toBeDefined();

    if (genuineTtsDelivery) {
      expect(retainedHost).toBeDefined();
      expect(() => retainedHost?.assertActive()).toThrow("no longer active");
    }
    expect(mockedGlobalHookRunner.runBeforeModelResolve).toHaveBeenCalledWith(
      { prompt: "hello" },
      expect.any(Object),
    );
    const cliSucceeded = testCase.candidatePath === "embedded-failure-cli";
    expect(emittedStreamingCallbacks).toEqual(cliSucceeded ? [] : ["partial", "block"]);
    expect(onPartialReply).toHaveBeenCalledTimes(expectedStreaming);
    expect(result.queuedFinal).toBe(expectedDeliveries === 1);
    expect(deliver).toHaveBeenCalledTimes(expectedDeliveries + expectedStreaming);
    if (expectedStreaming === 1) {
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Streaming progress" }),
        expect.objectContaining({ kind: "block" }),
      );
    }
    if (expectedDeliveries === 1) {
      expect(result.sourceReplyDeliveryMode).toBe(
        genuineTtsDelivery ? "message_tool_only" : undefined,
      );
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining(
          genuineTtsDelivery ? { mediaUrl: audioPath, audioAsVoice: true } : { text: finalText },
        ),
        expect.objectContaining({ kind: "final" }),
      );
    } else {
      expect(result.sourceReplyDeliveryMode).toBe("message_tool_only");
      expect(deliver).not.toHaveBeenCalled();
    }
    expect(dispatcher.getQueuedCounts()).toEqual({
      tool: 0,
      block: expectedStreaming,
      final: expectedDeliveries,
    });
    if (forgedTtsDelivery) {
      expect(forbiddenSdkAuthorityObserved).toBe(false);
    }
    expect(modeTransitions).toEqual(testCase.expectedTransitions);
    if (cliSucceeded) {
      const cliParams = runnerState.runCliAgentMock.mock.calls.at(-1)?.[0] as {
        cliSessionBindingFacts?: { sourceReplyDeliveryMode?: string };
        sourceReplyDeliveryMode?: string;
      };
      expect(cliParams).toMatchObject({
        cliSessionBindingFacts: { sourceReplyDeliveryMode: "automatic" },
        sourceReplyDeliveryMode: "automatic",
      });
    } else if (testCase.preparedVisibleReplies === "automatic") {
      expect(modelVisiblePrompt).toContain(
        "OpenClaw posts your final response to this chat automatically",
      );
      expect(modelVisiblePrompt).toContain(
        "Chat default: OpenClaw posts your final response to this chat automatically unless you already posted the completed reply here.",
      );
      expect(modelVisiblePrompt).not.toContain(
        "Posting a text reply here requires the `message` tool.",
      );
    } else {
      expect(modelVisiblePrompt).toContain(
        "To post a text reply here, you MUST use `message(action=send)`.",
      );
      expect(modelVisiblePrompt).toContain(
        "Posting a text reply here requires the `message` tool.",
      );
      expect(modelVisiblePrompt).not.toContain(
        "Chat default: OpenClaw posts your final response to this chat automatically unless you already posted the completed reply here.",
      );
    }
  });

  it("prepares a Codex primary without pinning a plugin-owned fallback", async () => {
    const { runEmbeddedAgent, registerPreparedAgentHarness } =
      await loadSourceDeliveryHarness("worker");
    registerPreparedAgentHarness({
      id: "fallback-owner",
      label: "Fallback owner",
      supports: ({ provider }) =>
        provider === "custom" ? { supported: true } : { supported: false },
      runAttempt: vi.fn(async () => ({}) as never),
    });
    mockedGlobalHookRunner.hasHooks.mockReturnValue(false);
    mockCompletedAttempt("primary");

    const runParams = {
      agentId: "worker",
      sessionId: "runtime-preparation-hint",
      workspaceDir: state.workspaceDir,
      prompt: "hello",
      runId: "runtime-preparation-hint",
      timeoutMs: 30_000,
      provider: "openai",
      model: "gpt-5.4",
      agentHarnessRuntimePreparationHint: "codex",
      modelFallbacksOverride: ["fast"],
      config: {
        agents: {
          entries: {
            main: {},
            worker: {
              models: {
                "openai/gpt-5.4": { agentRuntime: { id: "codex" } },
                "custom/plugin-fallback": {
                  alias: "fast",
                  agentRuntime: { id: "fallback-owner" },
                },
              },
            },
          },
          defaults: {
            models: {
              "custom/global-fallback": { alias: "fast" },
            },
          },
        },
      },
    } satisfies RunEmbeddedAgentInternalParams;
    const { setRuntimeConfigSnapshot } = await import("../../config/runtime-snapshot.js");
    setRuntimeConfigSnapshot(runParams.config);
    await runEmbeddedAgent(runParams);

    expect(mockedAcquireAgentRunPreparedModelRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimePluginSelections: [
          { provider: "openai", modelId: "gpt-5.4", runtime: "codex", agentId: "worker" },
          { provider: "custom", modelId: "plugin-fallback", agentId: "worker" },
        ],
      }),
      expect.any(Object),
    );
  });

  it("completes an admitted turn on A after plugin-runtime generation B publishes", async () => {
    const { runEmbeddedAgent } = await loadSourceDeliveryHarness();
    const { config, workspaceDir, baseLease, admittedGeneration } =
      await createAdmittedGeneration();
    const { pluginRegistry, pluginMetadataSnapshot: admittedMetadataSnapshot } = admittedGeneration;
    const replacementMetadataSnapshot = {
      ...baseLease.snapshot.metadataSnapshot,
      policyHash: "replacement",
      workspaceDir,
    };
    const admittedSnapshot = {
      ...baseLease.snapshot,
      config,
      workspaceDir,
      pluginRegistry,
      metadataSnapshot: admittedMetadataSnapshot,
    } as NonNullable<ReturnType<typeof getPreparedModelRuntimeBorrowedSnapshot>>;
    let publishedMetadataSnapshot = admittedMetadataSnapshot;
    const release = vi.fn(async () => {});
    let servedMetadataSnapshot: unknown;
    let publishedMetadataAtAcquire: unknown;
    mockedAcquireAgentRunPreparedModelRuntime.mockClear();
    mockedAcquireAgentRunPreparedModelRuntime.mockImplementationOnce(
      async (
        _input,
        options?: {
          pluginGeneration?: PreparedModelRuntimePluginGeneration;
        },
      ) => {
        const generation = options?.pluginGeneration;
        const borrowed = generation
          ? getPreparedModelRuntimeBorrowedSnapshot(generation)
          : undefined;
        if (!borrowed) {
          throw new Error("prepared model runtime plugin generation was superseded");
        }
        publishedMetadataAtAcquire = publishedMetadataSnapshot;
        servedMetadataSnapshot = borrowed.metadataSnapshot;
        return {
          ...baseLease,
          pluginGeneration: admittedGeneration,
          snapshot: borrowed as typeof baseLease.snapshot,
          [Symbol.asyncDispose]: release,
        };
      },
    );
    mockCompletedAttempt("ok");
    publishedMetadataSnapshot = replacementMetadataSnapshot;

    const result = await withPreparedModelRuntimePluginGenerationScope(
      admittedGeneration,
      async () =>
        await runEmbeddedAgent({
          ...createOverflowRunParams(state),
          config,
          provider: "openai",
          model: "gpt-5.4",
          runId: "admitted-generation-replacement",
          sessionKey: undefined,
        }),
      () => admittedSnapshot,
    );

    expect(mockedAcquireAgentRunPreparedModelRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ config, workspaceDir }),
      expect.objectContaining({ pluginGeneration: admittedGeneration }),
    );
    expect(publishedMetadataAtAcquire).toBe(replacementMetadataSnapshot);
    expect(servedMetadataSnapshot).toBe(admittedGeneration.pluginMetadataSnapshot);
    expect(result.payloads).toEqual([{ text: "ok" }]);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["complete", "parent abort", "queue timeout"] as const)(
    "starts an isolated probe outside its caller's admitted generation (%s)",
    async (outcome) => {
      const { runEmbeddedAgent } = await loadSourceDeliveryHarness("openclaw");
      const { config, workspaceDir, baseLease, admittedGeneration } =
        await createAdmittedGeneration("openclaw");
      const isolatedMetadataSnapshot = {
        ...baseLease.snapshot.metadataSnapshot,
        policyHash: "isolated",
        workspaceDir,
      };
      const release = vi.fn(async () => {});
      const acquisitionStarted = createDeferred();
      const acquisitionAborted = createDeferred();
      const resumeAcquisition = createDeferred();
      const queueTimeout = createDeferred<never>();
      const queuedTasks: Promise<unknown>[] = [];
      let acquisitionSignal: AbortSignal | undefined;
      mockedAcquireAgentRunPreparedModelRuntime.mockClear();
      mockedAcquireAgentRunPreparedModelRuntime.mockImplementationOnce(
        async (_input, options?: PreparedModelRuntimeLeaseOptions) => {
          const signal = options?.abortSignal;
          acquisitionSignal = signal;
          signal?.addEventListener("abort", () => acquisitionAborted.resolve(), { once: true });
          acquisitionStarted.resolve();
          await resumeAcquisition.promise;
          signal?.throwIfAborted();
          return {
            ...baseLease,
            pluginGeneration: {
              ...baseLease.pluginGeneration,
              pluginMetadataSnapshot: isolatedMetadataSnapshot,
            },
            snapshot: {
              ...baseLease.snapshot,
              config,
              workspaceDir,
              metadataSnapshot: isolatedMetadataSnapshot,
            },
            [Symbol.asyncDispose]: release,
          };
        },
      );
      mockCompletedAttempt("ok");
      const parentAbort = new AbortController();

      const isolatedProbeParams: RunEmbeddedAgentInternalParams = {
        ...createOverflowRunParams(state),
        agentId: "openclaw",
        agentDir: state.agentDir("openclaw"),
        config,
        provider: "openai",
        model: "gpt-5.4",
        preparedModelRuntimeMode: "isolated-read-only",
        runId: "isolated-probe-generation",
        sessionKey: undefined,
        abortSignal: parentAbort.signal,
        workspaceDir,
        enqueue:
          outcome === "queue timeout"
            ? async (task) => {
                const pending = task();
                queuedTasks.push(pending);
                // Reject the global queue while its acquisition callback still owns work.
                return await Promise.race([pending, queueTimeout.promise]);
              }
            : undefined,
      };
      const run = withPreparedModelRuntimePluginGenerationScope(
        admittedGeneration,
        async () => await runEmbeddedAgent(isolatedProbeParams),
      );
      const observed = run.catch(() => undefined);
      try {
        await Promise.race([acquisitionStarted.promise, run]);
        expect(acquisitionSignal?.aborted).toBe(false);
        expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
        expect(mockedAcquireAgentRunPreparedModelRuntime).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ config, loadRuntimePlugins: true, workspaceDir }),
          { abortSignal: acquisitionSignal, catalogMode: "static" },
        );

        if (outcome === "complete") {
          resumeAcquisition.resolve();
          expect((await run).payloads).toEqual([{ text: "ok" }]);
          expect(mockedRunEmbeddedAttempt).toHaveBeenCalledOnce();
          expect(release).toHaveBeenCalledOnce();
        } else {
          const reason = new Error(`isolated probe: ${outcome}`);
          if (outcome === "parent abort") {
            parentAbort.abort(reason);
          } else {
            reason.name = "CommandLaneTaskTimeoutError";
            queueTimeout.reject(reason);
            await acquisitionAborted.promise;
          }
          expect(acquisitionSignal?.aborted).toBe(true);
          expect(acquisitionSignal?.reason).toBe(reason);
          expect(parentAbort.signal.aborted).toBe(outcome === "parent abort");
          resumeAcquisition.resolve();
          await expect(run).rejects.toBe(reason);
          await Promise.allSettled(queuedTasks);
          expect(mockedRunEmbeddedAttempt).not.toHaveBeenCalled();
          expect(release).not.toHaveBeenCalled();
        }
      } finally {
        resumeAcquisition.resolve();
        await observed;
        // Queue rejection can precede callback cleanup; join it before fixture disposal.
        await Promise.allSettled(queuedTasks);
      }
    },
  );

  it("keeps the runtime override authoritative across fallback preparation", async () => {
    const { runEmbeddedAgent } = await loadSourceDeliveryHarness("worker");
    mockedGlobalHookRunner.hasHooks.mockReturnValue(false);
    mockedBuildEmbeddedRunPayloads.mockReturnValue([{ text: "primary" }]);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({ assistantTexts: ["primary"] }),
    );
    useOpenAIPlatformAuthFixture();

    await runEmbeddedAgent({
      agentId: "worker",
      sessionId: "authoritative-runtime-override",
      workspaceDir: state.workspaceDir,
      prompt: "hello",
      runId: "authoritative-runtime-override",
      timeoutMs: 30_000,
      provider: "openai",
      model: "gpt-5.4",
      modelFallbacksOverride: ["custom/plugin-fallback"],
      agentHarnessRuntimeOverride: "codex",
    });

    expect(mockedAcquireAgentRunPreparedModelRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimePluginSelections: [
          { provider: "openai", modelId: "gpt-5.4", runtime: "codex", agentId: "worker" },
          {
            provider: "custom",
            modelId: "plugin-fallback",
            runtime: "codex",
            agentId: "worker",
          },
        ],
      }),
      expect.any(Object),
    );
  });
});
