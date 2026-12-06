import * as cjk from "@openclaw/normalization-core/cjk-chars";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { configureAiTransportHost, getAiTransportHost } from "../../../../packages/ai/src/host.js";
import { createOpenAICompletionsTransportStreamFn } from "../../../../packages/ai/src/transports/openai-completions-transport.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { Context } from "../../../llm/types.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { createDiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { freezeTrustedJsonSnapshot } from "../../../shared/immutable-data.js";
import {
  clearBoundaryMaintenance,
  clearBoundaryMaintenanceDeferral,
} from "../../context-pressure.js";
import { createEmbeddedModelState } from "../../embedded-agent-subscribe.model-state.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { agentSessionDeferThresholdCompaction } from "../../sessions/agent-session-types.js";
import {
  createFixedRequestTokenEstimator,
  createFreshLlmBoundaryTokenEstimator,
} from "../../sessions/context-token-pressure.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { makeZeroUsageSnapshot } from "../../usage.js";
import { clearPromptCacheObservations } from "../prompt-cache-observability.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import { createBaseInput } from "./attempt-prompt-submit.test-support.js";
import { createBoundaryInputDefaults } from "./attempt-session-boundary.test-support.js";
import { prepareEmbeddedAttemptSessionBoundary } from "./attempt-session-prepare.js";
import { installEmbeddedAttemptContextGuards } from "./attempt-setup.js";
import { createRequestBoundaryCompaction } from "./request-boundary-compaction.js";

vi.mock("@openclaw/normalization-core/cjk-chars", async (importOriginal) => {
  const actual = await importOriginal<typeof cjk>();
  return { ...actual, estimateStringTokenPressure: vi.fn(actual.estimateStringTokenPressure) };
});

// Admission cases change the system prompt or tool definitions between requests on purpose;
// they exercise request admission, not the session prefix invariant.
beforeEach(() => {
  vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);
const { installEmbeddedAttemptStreamGuards } =
  await vi.importActual<typeof import("./attempt-stream.js")>("./attempt-stream.js");

registerAgentSessionLoopTestLifecycle();

type AdmissionOptions = Partial<{
  growSystem: boolean;
  tweakSystem: boolean;
  tweakTools: boolean;
  opaque: boolean;
  completionTokens: number;
  assistantChars: number;
  asyncFragments: boolean;
  syntheticAssistant: boolean;
  ownsCompaction: boolean;
  oversizedAssembly: boolean;
  compatibleBudget: boolean;
  strictReplay: boolean;
  responseSchema: boolean;
  boundarySafe: boolean;
  pressure: "maintenance" | "overflow";
  requestCompaction: boolean;
}>;

describe("provider request admission", () => {
  it("estimates only the newly appended message when projected history is unchanged", async () => {
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    const model = { ...testModel, contextWindow: 40_000 };
    const { session, sessionManager } = await createTestSession({ model });
    const boundary = createBoundaryInputDefaults();
    const attempt = {
      ...fixture.input.attempt,
      config: { agents: { defaults: { userTimezone: "UTC" } } },
      contextTokenBudget: model.contextWindow,
      model,
      modelId: model.id,
      provider: model.provider,
      sessionId: session.sessionId,
    };
    await prepareEmbeddedAttemptSessionBoundary({
      ...boundary,
      activeSession: session,
      attempt,
      getUserTranscriptContexts: () => undefined,
    });
    const guards = installEmbeddedAttemptContextGuards({
      activeContextEngine: undefined,
      activeSession: session,
      agentDir: "/fixture/agent",
      attempt,
      computerContextEpoch: { value: 0 },
      dropThinkingBlocksForEstimate: false,
      effectiveCwd: "/fixture",
      effectiveFsWorkspaceOnly: true,
      effectiveWorkspace: "/fixture",
      getPrePromptMessageCount: () => 0,
      getPromptCache: () => undefined,
      getPromptCacheRetention: () => "none",
      getCompactionReplayEnabled: () => false,
      getServerToolClearingEnabled: () => false,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      getSystemPrompt: () => session.agent.state.systemPrompt,
      isOpenAIResponsesApi: false,
      repairToolUseResultPairing: false,
      sessionAgentId: "main",
      sessionManager,
      settingsManager: session.settingsManager,
    });
    onTestFinished(() => guards.remove());

    const messages: AgentMessage[] = [
      { role: "user" as const, content: "历史请求", timestamp: 1 },
      {
        role: "user" as const,
        content: "original user text",
        timestamp: 2,
        __openclaw: {
          senderName: "Ada",
          modelPromptProjection: { version: 1, text: "记录的请求" },
        },
      },
    ].map(freezeTrustedJsonSnapshot);
    const estimate = createFixedRequestTokenEstimator();
    const tool = {
      name: "read",
      description: "Read source evidence",
      parameters: freezeTrustedJsonSnapshot(Type.Object({})),
    };
    const check = async () => {
      const context = {
        messages: await session.agent.convertToLlm(messages),
        tools: [tool],
      };
      const fixedTokenPressure = estimate(context);
      return { context, total: await guards.checkMidTurnPrecheck({ context, fixedTokenPressure }) };
    };
    const first = await check();
    messages.push(freezeTrustedJsonSnapshot({ role: "user", content: "追加消息", timestamp: 3 }));
    const scans = vi.mocked(cjk.estimateStringTokenPressure);
    scans.mockClear();
    const second = await check();
    expect(scans.mock.calls.map(([text]) => text).filter(Boolean)).toEqual([
      expect.stringContaining("追加消息"),
    ]);
    expect(second.context.messages.slice(0, 2)).toEqual(first.context.messages);

    const fullEstimate = ({ context }: typeof second) =>
      createFreshLlmBoundaryTokenEstimator({
        tools: context.tools,
        safetyMargin: 1,
        retainCompletionUsage: true,
      })({ messages: structuredClone(context.messages), prompt: "" });
    expect(second.total).toBe(fullEstimate(second));
    let seed = 2840;
    for (let index = 0; index < 12; index++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const text = "中A𠀀 한국어 カタカナ ".repeat(1 + (seed % 64));
      const id = `tool-${index}`;
      const timestamp = 10 + index;
      const appended: AgentMessage[] = [
        {
          role: "user",
          content:
            seed % 3 === 0
              ? [
                  { type: "text", text },
                  { type: "image", mimeType: "image/png", data: "AA==" },
                ]
              : text,
          timestamp,
        },
        createAssistant(
          model,
          [{ type: "toolCall", id, name: "read", arguments: { text } }],
          "toolUse",
          0,
        ),
        {
          role: "toolResult",
          toolCallId: id,
          toolName: "read",
          content: [{ type: "text", text }],
          isError: false,
          timestamp,
        },
      ];
      messages.push(...appended.map(freezeTrustedJsonSnapshot));
      const observed = await check();
      expect(observed.total).toBe(fullEstimate(observed));
    }
  });

  it("compacts instead of trimming already-sent results at the request guard", async () => {
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    const model = { ...testModel, contextWindow: 40_000 };
    const settingsManager = SettingsManager.inMemory({ compaction: { reserveTokens: 0 } });
    const { session, sessionManager } = await createTestSession({ model, settingsManager });
    const call = { type: "toolCall" as const, id: "read-history", name: "read", arguments: {} };
    await sessionManager.appendMessageAsync(createAssistant(model, [call], "toolUse", 0));
    await sessionManager.appendMessageAsync({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: "alpha beta gamma delta epsilon ".repeat(4_000) }],
      isError: false,
      timestamp: 1,
    });
    await sessionManager.appendMessageAsync(
      createAssistant(model, [{ type: "text", text: "Report received." }], "stop", 0),
    );
    Object.assign(fixture.input.attempt, {
      contextTokenBudget: model.contextWindow,
      model,
      modelId: model.id,
      provider: model.provider,
      sessionId: session.sessionId,
    });
    const guards = installEmbeddedAttemptContextGuards({
      activeContextEngine: undefined,
      activeSession: session,
      agentDir: "/fixture/agent",
      attempt: fixture.input.attempt,
      computerContextEpoch: { value: 0 },
      dropThinkingBlocksForEstimate: false,
      effectiveCwd: "/fixture",
      effectiveFsWorkspaceOnly: true,
      effectiveWorkspace: "/fixture",
      getPrePromptMessageCount: () => 0,
      getPromptCache: () => undefined,
      getPromptCacheRetention: () => "none",
      getCompactionReplayEnabled: () => false,
      getServerToolClearingEnabled: () => false,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      getSystemPrompt: () => session.agent.state.systemPrompt,
      isOpenAIResponsesApi: false,
      repairToolUseResultPairing: false,
      sessionAgentId: "main",
      sessionManager,
      settingsManager,
    });
    onTestFinished(() => guards.remove());
    const messages = await session.agent.convertToLlm(
      sessionManager.buildSessionContext().messages,
    );
    expect(messages.map(({ role }) => role)).toEqual(["assistant", "toolResult", "assistant"]);
    await expect(
      guards.checkMidTurnPrecheck({
        context: { messages },
        previousRequest: { requestIndex: 1, messageCount: messages.length, contextTokens: 41_000 },
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(guards.takePendingMidTurnPrecheckRequest()).toMatchObject({
      pressure: "overflow",
      route: "compact_only",
      toolResultReducibleChars: 0,
    });
  });

  const visible = { completionTokens: 5_000, assistantChars: 20_000 };
  const largerVisible = { completionTokens: 6_000, assistantChars: 24_000 };
  type AdmissionCase = {
    usage: number;
    chars: number;
    cap: number;
    fits: boolean;
    options: AdmissionOptions;
  };
  it.each`
    name                                   | usage     | chars      | cap       | fits     | options
    ${"compatible reasoning budget"}       | ${1_500}  | ${15_500}  | ${16_000} | ${true}  | ${{ compatibleBudget: true }}
    ${"compatible strict tool IDs"}        | ${1_500}  | ${15_500}  | ${16_000} | ${true}  | ${{ compatibleBudget: true, strictReplay: true }}
    ${"unchanged schema"}                  | ${24_000} | ${100}     | ${16_000} | ${true}  | ${{ compatibleBudget: true, responseSchema: true }}
    ${"oversized engine assembly"}         | ${15_000} | ${12_000}  | ${16_000} | ${false} | ${{ ownsCompaction: true, oversizedAssembly: true }}
    ${"exaggerated engine estimate"}       | ${15_000} | ${12_000}  | ${16_000} | ${true}  | ${{ ownsCompaction: true }}
    ${"oversized engine continuation"}     | ${23_000} | ${12_000}  | ${16_000} | ${false} | ${{ ownsCompaction: true, boundarySafe: true, pressure: "maintenance" }}
    ${"engine compaction request"}         | ${15_000} | ${2_000}   | ${16_000} | ${false} | ${{ ownsCompaction: true, requestCompaction: true, boundarySafe: true, pressure: "maintenance" }}
    ${"engine request, open tool batch"}   | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${{ ownsCompaction: true, requestCompaction: true, boundarySafe: false }}
    ${"unchanged measured prefix"}         | ${15_000} | ${12_000}  | ${16_000} | ${true}  | ${{}}
    ${"visible completion"}                | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${largerVisible}
    ${"system tweak"}                      | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${{ ...visible, tweakSystem: true }}
    ${"tool definitions tweak"}            | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${{ ...visible, tweakTools: true }}
    ${"split completion + system tweak"}   | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${{ ...visible, asyncFragments: true, tweakSystem: true }}
    ${"late response identity"}            | ${15_000} | ${2_000}   | ${16_000} | ${true}  | ${{ ...largerVisible, asyncFragments: true }}
    ${"synthetic assistant tail"}          | ${15_000} | ${2_000}   | ${16_000} | ${false} | ${{ syntheticAssistant: true, boundarySafe: true, pressure: "maintenance" }}
    ${"opaque reasoning"}                  | ${15_000} | ${12_000}  | ${16_000} | ${false} | ${{ opaque: true, completionTokens: 16_000 }}
    ${"opaque reasoning + system tweak"}   | ${15_000} | ${2_000}   | ${16_000} | ${false} | ${{ opaque: true, completionTokens: 16_000, tweakSystem: true, boundarySafe: true, pressure: "maintenance" }}
    ${"projected measured tail"}           | ${14_000} | ${100_000} | ${16_000} | ${true}  | ${{}}
    ${"projected unavailable usage"}       | ${0}      | ${100_000} | ${2_000}  | ${true}  | ${{}}
    ${"oversized measured tail"}           | ${23_000} | ${12_000}  | ${16_000} | ${false} | ${{ boundarySafe: true, pressure: "maintenance" }}
    ${"oversized prompt without usage"}    | ${0}      | ${12_000}  | ${16_000} | ${false} | ${{ growSystem: true }}
    ${"changed system invalidates prefix"} | ${1_000}  | ${12_000}  | ${16_000} | ${false} | ${{ growSystem: true }}
    ${"soft pressure, open tool batch"}    | ${23_000} | ${12_000}  | ${16_000} | ${true}  | ${{ boundarySafe: false }}
    ${"over window, open tool batch"}      | ${33_000} | ${2_000}   | ${16_000} | ${false} | ${{ boundarySafe: false, pressure: "overflow" }}
  `(
    "admits only fitting provider requests: $name",
    async ({
      usage,
      chars,
      cap,
      fits,
      options: {
        growSystem,
        tweakSystem,
        tweakTools,
        opaque,
        completionTokens,
        assistantChars,
        asyncFragments,
        syntheticAssistant,
        ownsCompaction,
        oversizedAssembly,
        compatibleBudget,
        strictReplay,
        responseSchema,
        boundarySafe,
        pressure,
        requestCompaction,
      },
    }: AdmissionCase) => {
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      const model = {
        ...testModel,
        api: opaque ? ("openai-responses" as const) : ("openai-completions" as const),
        contextWindow: 32_768,
        maxTokens: compatibleBudget ? 8_192 : 1_024,
        ...(compatibleBudget
          ? {
              provider: "reasoning-proof",
              baseUrl: "http://127.0.0.1:19831/v1",
              reasoning: true,
              compat: { maxTokensField: "max_tokens" as const },
            }
          : {}),
      };
      const systemPrompt = compatibleBudget
        ? "Read the report."
        : "Keep these instructions. ".repeat(2_200);
      const reasoningHistory = "synthetic reasoning ".repeat(3_500);
      const seededManager =
        compatibleBudget && !responseSchema ? SessionManager.inMemory() : undefined;
      if (seededManager) {
        await seededManager.appendMessageAsync({
          role: "user",
          content: "Earlier question.",
          timestamp: 1,
        });
        await seededManager.appendMessageAsync({
          ...createAssistant(model, [
            {
              type: "thinking",
              thinking: reasoningHistory,
              thinkingSignature: "reasoning_content",
            },
            { type: "text", text: "Earlier answer." },
          ]),
          usage: makeZeroUsageSnapshot(),
        });
      }
      const requests: Context[] = [];
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false, reserveTokens: 8_192 },
        retry: { enabled: false },
      });
      const { session, sessionManager } = await createTestSession({
        model,
        systemPrompt,
        ...(seededManager ? { sessionManager: seededManager } : {}),
        settingsManager,
        contextOverflowRecoveryOwner: "caller",
        customTools: [
          {
            name: "read",
            label: "Read",
            description: "Read the report",
            parameters: Type.Object({}),
            execute: async () => {
              if (growSystem) {
                session.setBaseSystemPrompt("Additional instructions. ".repeat(6_000));
              } else if (tweakSystem) {
                session.setBaseSystemPrompt(`${systemPrompt}Prefer concise answers.`);
              } else if (tweakTools) {
                session.agent.state.tools = session.agent.state.tools.map((tool) => ({
                  ...tool,
                  description: `${tool.description}. Return the report.`,
                }));
              }
              return { content: [{ type: "text", text: "r".repeat(chars) }], details: {} };
            },
          },
        ],
      });
      if (syntheticAssistant) {
        session.agent.transformContext = async (messages) =>
          messages.some((message) => message.role === "toolResult")
            ? [
                ...messages,
                createAssistant(model, [{ type: "text", text: "s".repeat(40_000) }], "stop", 0),
              ]
            : messages;
      }
      const assembleCalls: Parameters<ContextEngine["assemble"]>[0][] = [];
      const activeContextEngine: ContextEngine | undefined = ownsCompaction
        ? {
            info: { id: "fixture", name: "Fixture", ownsCompaction: true },
            ingest: async () => ({ ingested: true }),
            assemble: async (params) => {
              assembleCalls.push(params);
              const { messages } = params;
              return {
                messages: oversizedAssembly
                  ? [
                      { role: "user", content: "history ".repeat(40_000), timestamp: 1 },
                      ...Array.from({ length: 6 }, (_, index) => ({
                        role: "toolResult" as const,
                        toolName: "read",
                        toolCallId: `engine-only-${index}`,
                        content: [
                          { type: "text" as const, text: "synthetic projection ".repeat(600) },
                        ],
                        isError: false,
                        timestamp: 1,
                      })),
                      ...messages,
                    ]
                  : messages,
                estimatedTokens: oversizedAssembly ? 1 : 1_000_000,
                // Only the mid-turn assembly after the tool result asks for a rebuild.
                ...(requestCompaction && assembleCalls.length > 1 ? { requestCompaction } : {}),
              };
            },
            compact: async () => ({ ok: false, compacted: false }),
          }
        : undefined;
      fixture.input.activeContextEngine = activeContextEngine;
      Object.assign(fixture.input.attempt, {
        config: ownsCompaction
          ? {}
          : { agents: { defaults: { compaction: { midTurnPrecheck: { enabled: true } } } } },
        contextTokenBudget: model.contextWindow,
        model,
        modelId: model.id,
        provider: model.provider,
        sessionId: session.sessionId,
      });
      const projectionState = createToolResultPromptProjectionState();
      const guards = installEmbeddedAttemptContextGuards({
        activeContextEngine,
        activeSession: session,
        agentDir: "/fixture/agent",
        attempt: fixture.input.attempt,
        computerContextEpoch: { value: 0 },
        dropThinkingBlocksForEstimate: false,
        effectiveCwd: "/fixture",
        effectiveFsWorkspaceOnly: true,
        effectiveWorkspace: "/fixture",
        getPrePromptMessageCount: () => 0,
        getPromptCache: () => undefined,
        getPromptCacheRetention: () => "none",
        getCompactionReplayEnabled: () => false,
        getServerToolClearingEnabled: () => false,
        toolResultPromptProjectionState: projectionState,
        getSystemPrompt: () => session.agent.state.systemPrompt,
        isOpenAIResponsesApi: opaque === true,
        repairToolUseResultPairing: false,
        sessionAgentId: "main",
        sessionManager,
        settingsManager,
      });
      const runtime = fixture.input.prepared.sessionRuntime;
      runtime.agentSession.activeSession = session;
      runtime.contextGuards = guards;
      runtime.sessionManager = sessionManager;
      runtime.anthropicPayloadLogger = null;
      runtime.cacheTrace = null;
      runtime.isOpenAIResponsesApi = opaque === true;
      runtime.transcriptPolicy = { ...runtime.transcriptPolicy, repairToolUseResultPairing: false };
      if (strictReplay) {
        runtime.transcriptPolicy.sanitizeToolCallIds = true;
        runtime.transcriptPolicy.toolCallIdMode = "strict";
      }
      const wireRequests: Array<{
        max_tokens?: number;
        messages: Array<Record<string, unknown>>;
        response_format?: unknown;
      }> = [];
      session.agent.streamFn = (_model, context) => {
        requests.push({ ...context, messages: structuredClone(context.messages) });
        const toolCall = {
          type: "toolCall" as const,
          id: "read-report",
          name: "read",
          arguments: {},
          ...(asyncFragments ? { async: true as const } : {}),
        };
        const message = createAssistant(
          model,
          requests.length === 1 ? [toolCall] : [{ type: "text", text: "Report received." }],
          requests.length === 1 ? "toolUse" : "stop",
          usage,
        );
        if (!usage) {
          message.usage.contextUsage = { state: "unavailable" };
        }
        if (opaque && requests.length === 1) {
          message.content.unshift({
            type: "thinking",
            thinking: "Brief summary.",
            thinkingSignature: JSON.stringify({
              type: "reasoning",
              id: "rs_fixture",
              encrypted_content: "opaque-fixture",
              summary: [],
            }),
          });
        }
        if (assistantChars && requests.length === 1) {
          // Distinct rows: a single repeated character is stopped as a repetition runaway.
          const rows = Array.from(
            { length: Math.ceil(assistantChars / 15) },
            (_, index) => `row ${String(index).padStart(10, "0")}\n`,
          );
          message.content.unshift({ type: "text", text: rows.join("").slice(0, assistantChars) });
        }
        if (completionTokens !== undefined && requests.length === 1) {
          message.usage.output = completionTokens;
          message.usage.totalTokens = usage + completionTokens;
          message.usage.contextUsage = {
            state: "available",
            promptTokens: usage,
            totalTokens: usage + completionTokens,
          };
        }
        if (asyncFragments && requests.length === 1) {
          const response = createAssistantMessageEventStream();
          response.push({
            type: "start",
            partial: { ...message, content: [], usage: makeZeroUsageSnapshot() },
          });
          response.push({
            type: "toolcall_end",
            contentIndex: message.content.length - 1,
            toolCall,
            partial: { ...message, usage: makeZeroUsageSnapshot() },
          });
          response.push({
            type: "done",
            reason: "toolUse",
            message: { ...message, responseId: "response-with-late-identity" },
          });
          response.end();
          return response;
        }
        return createAssistantResultStream(message);
      };
      if (compatibleBudget) {
        const host = getAiTransportHost();
        onTestFinished(() => configureAiTransportHost(host));
        configureAiTransportHost({
          ...host,
          resolveProviderRequestCapabilities: (input) => ({
            ...host.resolveProviderRequestCapabilities(input),
            usesExplicitProxyLikeEndpoint: true,
          }),
          buildModelFetch: () => async (input, init) => {
            wireRequests.push(await new Request(input, init).json());
            const first = wireRequests.length === 1;
            const event = {
              id: `chatcmpl-fixture-${wireRequests.length}`,
              object: "chat.completion.chunk",
              created: 1,
              model: model.id,
              choices: [
                {
                  index: 0,
                  finish_reason: first ? "tool_calls" : "stop",
                  delta: first
                    ? {
                        tool_calls: [
                          {
                            index: 0,
                            id: "read-report",
                            type: "function",
                            function: { name: "read", arguments: "{}" },
                          },
                        ],
                      }
                    : { content: "Report received." },
                },
              ],
              usage: { prompt_tokens: usage, completion_tokens: 64, total_tokens: usage + 64 },
            };
            return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
              headers: { "content-type": "text/event-stream" },
            });
          },
        });
        const transport = createOpenAICompletionsTransportStreamFn();
        const responseFormat = responseSchema
          ? {
              type: "json_schema",
              json_schema: {
                name: "report",
                schema: { type: "string", description: "x".repeat(16_000) },
              },
            }
          : undefined;
        session.agent.streamFn = (activeModel, context, options) => {
          requests.push({ ...context, messages: structuredClone(context.messages) });
          return transport(activeModel, context, {
            ...options,
            apiKey: "synthetic-key",
            responseFormat,
          });
        };
      }
      const streamGuards = installEmbeddedAttemptStreamGuards(fixture.input, {
        onRejectedProviderReplayRepaired: vi.fn(),
        isToolBoundarySafe: () => boundarySafe === true,
        onIdleTimeout: vi.fn(),
        diagnosticOwner: createDiagnosticEmbeddedRunOwner({
          runId: fixture.input.attempt.runId,
          sessionId: session.sessionId,
        }),
      });
      const modelState = createEmbeddedModelState(
        {
          session,
          runId: fixture.input.attempt.runId,
          onModelUsage: streamGuards.onModelUsage,
        },
        { warn: vi.fn() },
      );
      const unsubscribe = session.subscribe((event) => {
        if (
          event.type === "message_start" ||
          event.type === "message_update" ||
          event.type === "message_end"
        ) {
          modelState.captureModelEvent(event);
        }
      });
      try {
        await submitEmbeddedAttemptPrompt({
          ...createBaseInput(),
          attempt: fixture.input.attempt,
          activeSession: session,
          contextTokenBudget: model.contextWindow,
          systemPrompt,
          modelPrompt: "Read the report.",
          transcriptPrompt: "Read the report.",
          prependContext: undefined,
          appendContext: undefined,
          toolResultMaxChars: cap,
          toolResultAggregateMaxChars: cap * 4,
          toolResultPromptProjectionState: projectionState,
          prepareRequestTokenPressure: createFixedRequestTokenEstimator(),
          onModelRequest: streamGuards.onModelRequest,
          normalizeToolCallIds: streamGuards.normalizeToolCallIds,
          promptActiveSession: (prompt, options) => session.prompt(prompt, options),
        });
        const pendingPrecheck = guards.takePendingMidTurnPrecheckRequest();
        expect(requests, JSON.stringify(pendingPrecheck)).toHaveLength(
          oversizedAssembly ? 0 : fits ? 2 : 1,
        );
        expect(pendingPrecheck !== null).toBe(!fits);
        if (pressure) {
          expect(pendingPrecheck?.pressure).toBe(pressure);
        }
        if (ownsCompaction && !oversizedAssembly) {
          // The mid-turn assembly sees the provider-measured size of the tool-call request.
          expect(assembleCalls.at(1)).toMatchObject({
            runtimeContext: expect.objectContaining({ tokenBudget: model.contextWindow }),
            budget: {
              contextWindowTokens: model.contextWindow,
              reserveTokens: expect.any(Number),
              promptTokens: expect.any(Number),
              source: "provider_context_usage",
              measuredTokens: usage + 1,
              compactionDeclined: false,
            },
          });
          expect(assembleCalls.at(1)?.budget?.promptTokens).toBeGreaterThan(usage);
          if (requestCompaction && !fits) {
            // The request fits; only the engine's rebuild request makes maintenance due.
            expect(pendingPrecheck).toMatchObject({ route: "compact_only" });
          }
        }
        if (oversizedAssembly) {
          expect(pendingPrecheck).toMatchObject({
            route: "compact_only",
            toolResultReducibleChars: 0,
          });
        }
        if (compatibleBudget) {
          if (responseSchema) {
            expect(wireRequests[0]?.response_format).toMatchObject({ type: "json_schema" });
            expect(wireRequests[1]?.response_format).toEqual(wireRequests[0]?.response_format);
          } else {
            expect(
              wireRequests.every((request) =>
                request.messages.some((message) => message.reasoning_content === reasoningHistory),
              ),
            ).toBe(true);
          }
          expect(wireRequests.map((request) => request.max_tokens)).toEqual([8_192, 8_192]);
          if (strictReplay) {
            expect(wireRequests[1]?.messages).toContainEqual(
              expect.objectContaining({
                role: "assistant",
                tool_calls: [expect.objectContaining({ id: "readreport" })],
              }),
            );
          }
        }
        if (fits) {
          const sent = requests[1]?.messages.find((message) => message.role === "toolResult");
          expect(sent?.content).toEqual([{ type: "text", text: expect.any(String) }]);
          const text = sent?.content[0];
          expect(text?.type === "text" && text.text.length <= cap).toBe(true);
          expect(session.messages.at(-1)).toMatchObject({
            role: "assistant",
            content: [{ type: "text", text: "Report received." }],
          });
        }
      } finally {
        unsubscribe();
        guards.remove();
      }
    },
  );
});

describe("warm summary admission at the request boundary", () => {
  // Dense JSON rows (hashes, numbers, delimiters): the local estimator prices them above
  // the chars/4 the fake provider reports, as provider counts of tool output often are.
  const denseReport = (round: number) =>
    Array.from(
      { length: 120 },
      (_, row) =>
        `{"sha":"${(round * 7_919 + row * 104_729).toString(16).padStart(40, "a")}","n":${row * 7_919},"path":"src/m${row % 17}/f${row}.ts"}`,
    ).join("\n");
  const realTokens = (text: string) => Math.ceil(text.length / 4);

  it.each`
    name                                                              | dense    | warmSent
    ${"prices the summary request on the trigger's measured anchor"}  | ${true}  | ${true}
    ${"falls back when the summary instruction overflows the window"} | ${false} | ${false}
  `("$name", async ({ dense, warmSent }: { dense: boolean; warmSent: boolean }) => {
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    const runId = fixture.input.attempt.runId;
    onTestFinished(() => {
      clearBoundaryMaintenanceDeferral(runId);
      clearBoundaryMaintenance(runId);
    });
    const model = { ...testModel, contextWindow: 32_768, maxTokens: 8_192 };
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 2_000, keepRecentTokens: 500 },
      retry: { enabled: false },
    });
    let round = 0;
    const { session, sessionManager } = await createTestSession({
      model,
      systemPrompt: "Answer from the reports.",
      settingsManager,
      contextOverflowRecoveryOwner: "caller",
      customTools: [
        {
          name: "read",
          label: "Read",
          description: "Read the next report",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text", text: dense ? denseReport((round += 1)) : "ok" }],
            details: {},
          }),
        },
      ],
    });
    session[agentSessionDeferThresholdCompaction] = true;
    Object.assign(fixture.input.attempt, {
      config: {},
      contextTokenBudget: model.contextWindow,
      model,
      modelId: model.id,
      provider: model.provider,
      sessionId: session.sessionId,
    });
    const guards = installEmbeddedAttemptContextGuards({
      activeContextEngine: undefined,
      activeSession: session,
      agentDir: "/fixture/agent",
      attempt: fixture.input.attempt,
      computerContextEpoch: { value: 0 },
      dropThinkingBlocksForEstimate: false,
      effectiveCwd: "/fixture",
      effectiveFsWorkspaceOnly: true,
      effectiveWorkspace: "/fixture",
      getPrePromptMessageCount: () => 0,
      getPromptCache: () => undefined,
      getPromptCacheRetention: () => "none",
      getCompactionReplayEnabled: () => false,
      getServerToolClearingEnabled: () => false,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      getSystemPrompt: () => session.agent.state.systemPrompt,
      isOpenAIResponsesApi: true,
      repairToolUseResultPairing: false,
      sessionAgentId: "main",
      sessionManager,
      settingsManager,
    });
    onTestFinished(() => guards.remove());
    const runtime = fixture.input.prepared.sessionRuntime;
    runtime.agentSession.activeSession = session;
    runtime.contextGuards = guards;
    runtime.sessionManager = sessionManager;
    runtime.anthropicPayloadLogger = null;
    runtime.cacheTrace = null;
    runtime.isOpenAIResponsesApi = true;
    runtime.transcriptPolicy = { ...runtime.transcriptPolicy, repairToolUseResultPairing: false };
    const summaryRequests: Context[] = [];
    let turnRequests = 0;
    session.agent.streamFn = (_model, context) => {
      const results = context.messages.filter((message) => message.role === "toolResult");
      // Provider-measured prompt size. The control jumps close to the window after one round,
      // so the trigger request still fits and only the appended instruction overflows.
      const measured = dense
        ? 1_000 +
          results.reduce(
            (sum, message) =>
              sum +
              realTokens(
                message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
              ),
            0,
          )
        : results.length === 0
          ? 1_000
          : 32_000;
      // The summary request is the only one that appends a user item after tool results.
      if (results.length > 0 && context.messages.at(-1)?.role === "user") {
        summaryRequests.push(context);
        return createAssistantResultStream(
          createAssistant(model, "## Goal\nKeep reading the reports.", "stop", measured),
        );
      }
      turnRequests += 1;
      return createAssistantResultStream(
        createAssistant(
          model,
          turnRequests <= 12
            ? [{ type: "toolCall", id: `read-${turnRequests}`, name: "read", arguments: {} }]
            : [{ type: "text", text: "Reports read." }],
          turnRequests <= 12 ? "toolUse" : "stop",
          measured,
        ),
      );
    };
    const streamGuards = installEmbeddedAttemptStreamGuards(fixture.input, {
      onRejectedProviderReplayRepaired: vi.fn(),
      isToolBoundarySafe: () => true,
      onIdleTimeout: vi.fn(),
      diagnosticOwner: createDiagnosticEmbeddedRunOwner({ runId, sessionId: session.sessionId }),
    });
    const modelState = createEmbeddedModelState(
      { session, runId, onModelUsage: streamGuards.onModelUsage },
      { warn: vi.fn() },
    );
    const unsubscribe = session.subscribe((event) => {
      if (
        event.type === "message_start" ||
        event.type === "message_update" ||
        event.type === "message_end"
      ) {
        modelState.captureModelEvent(event);
      }
    });
    onTestFinished(unsubscribe);
    const withTranscriptWrite = <T>(write: () => Promise<T>) =>
      withSessionManagerWrite(sessionManager, write);
    const onPrecheck = vi.fn();
    const boundary = createRequestBoundaryCompaction({
      variant: "text",
      session,
      contextTokenBudget: model.contextWindow,
      reserveTokens: 2_000,
      maxOutputTokens: model.maxTokens,
      runId,
      isToolBoundarySafe: () => true,
      timeoutMs: 30_000,
      assertActive: () => {},
      withTranscriptWrite,
      onPrecheck,
    });
    await submitEmbeddedAttemptPrompt({
      ...createBaseInput(),
      attempt: fixture.input.attempt,
      activeSession: session,
      contextTokenBudget: model.contextWindow,
      compactBeforeRequest: boundary,
      systemPrompt: "Answer from the reports.",
      modelPrompt: "Read the reports.",
      transcriptPrompt: "Read the reports.",
      prependContext: undefined,
      appendContext: undefined,
      toolResultMaxChars: 80_000,
      toolResultAggregateMaxChars: 320_000,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      prepareRequestTokenPressure: createFixedRequestTokenEstimator(),
      onModelRequest: streamGuards.onModelRequest,
      normalizeToolCallIds: streamGuards.normalizeToolCallIds,
      withTranscriptWrite,
      promptActiveSession: (prompt, options) => session.prompt(prompt, options),
    });
    expect(summaryRequests).toHaveLength(warmSent ? 1 : 0);
    expect(onPrecheck).toHaveBeenCalledOnce();
    // Both outcomes continue the turn: a committed warm summary, or client compaction.
    expect(onPrecheck.mock.calls[0]?.[0]).toMatchObject({
      pressure: "maintenance",
      route: "compact_only",
    });
    expect(sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(warmSent);
  });
});

describe("a turn's first request after measured history", () => {
  // Production refusal, scaled to this 32k window: the provider measured 234,265 tokens at
  // the end of the previous turn, the next turn added an 8 KB result, and the local estimate
  // of the whole history (268,521) refused it at a 260,000 budget before any request was sent.
  const denseReport = (part: number) =>
    Array.from(
      { length: 120 },
      (_, row) =>
        `{"sha":"${(part * 7_919 + row * 104_729).toString(16).padStart(40, "a")}","n":${row * 7_919},"path":"src/m${row % 17}/f${row}.ts"}`,
    ).join("\n");

  // change: what differs between the measured turn and the next turn's first request.
  it.each`
    name                                         | series                      | change          | fits
    ${"pinned prompt reuses the measurement"}    | ${"pinned"}                 | ${"none"}       | ${true}
    ${"restarted prompt is priced locally"}      | ${"restarted:model-change"} | ${"none"}       | ${false}
    ${"changed tools are priced locally"}        | ${"pinned"}                 | ${"tools"}      | ${false}
    ${"no previous request is priced locally"}   | ${"pinned"}                 | ${"restart"}    | ${false}
    ${"another model's measurement is ignored"}  | ${"pinned"}                 | ${"otherModel"} | ${false}
    ${"results between fragments are new input"} | ${"pinned"}                 | ${"fragments"}  | ${false}
    ${"compaction drops the old measurement"}    | ${"pinned"}                 | ${"compaction"} | ${true}
  `(
    "$name",
    async ({ series, change, fits }: { series: string; change: string; fits: boolean }) => {
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      const model = { ...testModel, contextWindow: 32_768, maxTokens: 1_024 };
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false, reserveTokens: 0 },
        retry: { enabled: false },
      });
      // One report per result: each stays under the per-result projection cap.
      let part = 0;
      const { session, sessionManager } = await createTestSession({
        model,
        systemPrompt: "Answer from the reports.",
        settingsManager,
        contextOverflowRecoveryOwner: "caller",
        customTools: [
          {
            name: "read",
            label: "Read",
            description: "Read the next report",
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: "text", text: denseReport((part += 1)) }],
              details: {},
            }),
          },
        ],
      });
      Object.assign(fixture.input.attempt, {
        config: {},
        contextTokenBudget: model.contextWindow,
        model,
        modelId: model.id,
        provider: model.provider,
        sessionId: session.sessionId,
      });
      const projectionState = createToolResultPromptProjectionState();
      const guards = installEmbeddedAttemptContextGuards({
        activeContextEngine: undefined,
        activeSession: session,
        agentDir: "/fixture/agent",
        attempt: fixture.input.attempt,
        computerContextEpoch: { value: 0 },
        dropThinkingBlocksForEstimate: false,
        effectiveCwd: "/fixture",
        effectiveFsWorkspaceOnly: true,
        effectiveWorkspace: "/fixture",
        getPrePromptMessageCount: () => 0,
        getPromptCache: () => undefined,
        getPromptCacheRetention: () => "none",
        getCompactionReplayEnabled: () => false,
        getServerToolClearingEnabled: () => false,
        toolResultPromptProjectionState: projectionState,
        getSystemPrompt: () => session.agent.state.systemPrompt,
        isOpenAIResponsesApi: true,
        repairToolUseResultPairing: false,
        sessionAgentId: "main",
        sessionManager,
        settingsManager,
      });
      onTestFinished(() => guards.remove());
      const runtime = fixture.input.prepared.sessionRuntime;
      runtime.agentSession.activeSession = session;
      runtime.contextGuards = guards;
      runtime.sessionManager = sessionManager;
      runtime.anthropicPayloadLogger = null;
      runtime.cacheTrace = null;
      runtime.isOpenAIResponsesApi = true;
      runtime.transcriptPolicy = { ...runtime.transcriptPolicy, repairToolUseResultPairing: false };
      const requests: Context[] = [];
      session.agent.streamFn = (_model, context) => {
        requests.push(context);
        const results = context.messages.filter((message) => message.role === "toolResult");
        // The provider counts these reports at about chars/4; the local estimator prices them higher.
        const reading = part < 10;
        const measured =
          change === "compaction" && !reading
            ? 32_000
            : 1_000 +
              results.reduce(
                (sum, message) =>
                  sum +
                  Math.ceil(
                    message.content.map((item) => (item.type === "text" ? item.text : "")).join("")
                      .length / 4,
                  ),
                0,
              );
        // A fallback model answered the last request; its total says nothing about this model.
        const answering =
          change === "otherModel" && !reading ? { ...model, id: "other-model" } : model;
        return createAssistantResultStream(
          createAssistant(
            answering,
            reading
              ? [{ type: "toolCall", id: `read-${requests.length}`, name: "read", arguments: {} }]
              : "Done.",
            reading ? "toolUse" : "stop",
            measured,
          ),
        );
      };
      // Each turn is its own attempt: a new request observer over the session's prompt cache.
      const submit = async (prompt: string) => {
        const streamGuards = installEmbeddedAttemptStreamGuards(fixture.input, {
          onRejectedProviderReplayRepaired: vi.fn(),
          isToolBoundarySafe: () => true,
          onIdleTimeout: vi.fn(),
          diagnosticOwner: createDiagnosticEmbeddedRunOwner({
            runId: fixture.input.attempt.runId,
            sessionId: session.sessionId,
          }),
        });
        const modelState = createEmbeddedModelState(
          {
            session,
            runId: fixture.input.attempt.runId,
            onModelUsage: streamGuards.onModelUsage,
          },
          { warn: vi.fn() },
        );
        const unsubscribe = session.subscribe((event) => {
          if (
            event.type === "message_start" ||
            event.type === "message_update" ||
            event.type === "message_end"
          ) {
            modelState.captureModelEvent(event);
          }
        });
        try {
          await submitEmbeddedAttemptPrompt({
            ...createBaseInput(),
            attempt: fixture.input.attempt,
            activeSession: session,
            contextTokenBudget: model.contextWindow,
            systemPrompt: "Answer from the reports.",
            modelPrompt: prompt,
            transcriptPrompt: prompt,
            prependContext: undefined,
            appendContext: undefined,
            toolResultMaxChars: 200_000,
            toolResultAggregateMaxChars: 800_000,
            toolResultPromptProjectionState: projectionState,
            prepareRequestTokenPressure: createFixedRequestTokenEstimator(),
            onModelRequest: streamGuards.onModelRequest,
            normalizeToolCallIds: streamGuards.normalizeToolCallIds,
            promptActiveSession: (text, options) => session.prompt(text, options),
          });
        } finally {
          unsubscribe();
        }
      };
      await submit("Read the reports.");
      expect(guards.takePendingMidTurnPrecheckRequest()).toBeNull();
      expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
      const sent = requests.length;
      Object.assign(runtime.state, { systemPromptSeries: series });
      if (change === "tools") {
        session.agent.state.tools = session.agent.state.tools.map((tool) => ({
          ...tool,
          description: `${tool.description}. Return the report.`,
        }));
      }
      if (change === "restart") {
        // A Gateway restart: the next attempt has no previous request to compare with.
        clearPromptCacheObservations(session.sessionId);
      }
      if (change === "fragments") {
        // One response in two fragments; the async results persisted between them were not in
        // its request, so the earliest of them starts the new input.
        const done = session.messages.at(-1);
        const total =
          done?.role === "assistant" && done.usage.contextUsage?.state === "available"
            ? done.usage.contextUsage.totalTokens
            : 0;
        const calls = ["late-a", "late-b"].map((id) => ({
          type: "toolCall" as const,
          id,
          name: "read",
          arguments: {},
        }));
        const first = createAssistant(model, calls, "toolUse", 1);
        first.usage.contextUsage = undefined;
        await sessionManager.appendMessageAsync({ ...first, responseId: "resp-split" });
        for (const [index, call] of calls.entries()) {
          await sessionManager.appendMessageAsync({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [
              {
                type: "text",
                text: index === 0 ? [20, 21, 22].map(denseReport).join("\n") : "ok",
              },
            ],
            isError: false,
            timestamp: 1,
          });
        }
        await sessionManager.appendMessageAsync({
          ...createAssistant(model, "Read.", "stop", total + 2_000),
          responseId: "resp-split",
        });
        session.agent.state.messages = sessionManager.buildSessionContext().messages;
      }
      if (change === "compaction") {
        // The summary replaces the reports; the kept final answer still carries the 32k total
        // measured before compaction, which no longer describes this history.
        const kept = sessionManager.getEntries().findLast((entry) => entry.type === "message");
        await sessionManager.appendCompactionAsync("The reports were read.", kept!.id, 32_000);
        session.agent.state.messages = sessionManager.buildSessionContext().messages;
      }
      // About 1k tokens: past the window on the old measurement, far inside it on this history.
      await submit(
        change === "compaction"
          ? `Which report is newest? ${"Answer from the summary only. ".repeat(140)}`
          : "Which report is newest?",
      );
      const pending = guards.takePendingMidTurnPrecheckRequest();
      expect(requests.length - sent, JSON.stringify(pending)).toBe(fits ? 1 : 0);
      expect(pending?.pressure).toBe(fits ? undefined : "overflow");
    },
  );
});
