import path from "node:path";
import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { Type } from "typebox";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../../../../src/agents/agent-tool-definition-adapter.js";
import {
  type ProviderPromptState,
  wrapStreamFnWithProviderPromptState,
} from "../../../../src/agents/embedded-agent-runner/provider-prompt-state.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "../../../../src/agents/embedded-agent-runner/run/attempt.model-diagnostic-events.js";
import type { SessionEntry } from "../../../../src/agents/sessions/session-manager-types.js";
import { SessionManager } from "../../../../src/agents/sessions/session-manager.js";
import { wrapToolDefinition } from "../../../../src/agents/sessions/tools/tool-definition-wrapper.js";
import { createSessionsYieldTool } from "../../../../src/agents/tools/sessions-yield-tool.js";
import { upsertSessionEntryCore } from "../../../../src/config/sessions/session-accessor.js";
import { createDiagnosticTraceContext } from "../../../../src/infra/diagnostic-trace-context.js";
import {
  createCodexNativeWebSearchWrapper,
  createOpenAIFastModeWrapper,
  createOpenAIResponsesContextManagementWrapper,
  createOpenAITextVerbosityWrapper,
} from "../../../../src/llm/providers/stream-wrappers/openai.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
} from "../../../../src/shared/immutable-data.js";
import { useSessionStoreTempDirs } from "../../../../src/test-utils/session-state-cleanup.js";
import { createDeferred, withTestTimeout } from "../../../../test/helpers/promise.js";
import { Agent } from "../../../agent-core/src/agent.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";
import {
  completedResponse,
  outputItem,
  userMessage,
  wireCall,
} from "./openai-stream-cases.test-support.js";
import { buildProviderReplayContext } from "./provider-replay-context.js";

const sseState = vi.hoisted(() => ({
  clientHeaders: [] as Array<Record<string, string>>,
  outcomes: [] as Array<Error | SdkResponse>,
  requests: [] as Array<Record<string, unknown>>,
}));

vi.mock("openai", async () => {
  const { createResponsesSdkMock } = await import("./openai-responses-sdk.test-support.js");
  return createResponsesSdkMock(sseState, {
    onConstruct: (options) => sseState.clientHeaders.push(options.defaultHeaders ?? {}),
  });
});

vi.mock("openai/resources/responses/ws.js", () => ({
  ResponsesWS: class MockResponsesWS {
    socket = { readyState: 1 };
    private outcome?: Error | SdkResponse;
    send(request: Record<string, unknown>) {
      sseState.requests.push(request);
      this.outcome = sseState.outcomes.shift();
    }
    close() {
      this.socket.readyState = 3;
    }
    on() {
      return this;
    }
    async *stream() {
      yield { type: "open" };
      if (!this.outcome || this.outcome instanceof Error) {
        throw this.outcome ?? new Error("Unexpected WebSocket request");
      }
      for await (const message of this.outcome.data) {
        yield { type: "message", message };
      }
    }
  },
}));

import { configureAiTransportHost, getAiTransportHost } from "../host.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";

const initialHost = getAiTransportHost();
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-responses-transcript-");
const model = makeProviderModel("openai-responses", "openai", "gpt-5.6-luna", {
  name: "GPT-5.6 Luna",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 200_000,
}) satisfies Model<"openai-responses">;
const astra = { ...model, id: "gpt-6-astra", name: "GPT-6 Astra" };

function functionTool(name: string) {
  return { name, description: name, parameters: Type.Object({}) };
}

const asyncCall = { ...wireCall("lookup", "lookup"), status: "completed", async: true };

function completedEvent(responseId: string, content: string) {
  const output = [
    {
      id: `msg_${responseId}`,
      type: "message",
      status: "completed",
      content: [
        {
          annotations: [
            {
              type: "url_citation",
              url: "https://example.test/source",
              title: "source",
              start_index: 0,
              end_index: content.length,
            },
          ],
          logprobs: [{ token: content, logprob: -0.1, bytes: [], top_logprobs: [] }],
          text: content,
          type: "output_text",
        },
      ],
      role: "assistant",
    },
  ];
  return completedResponse(responseId, output, {
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  });
}

function sdkCompletion(responseId: string, content: string): SdkResponse {
  return sdkEvents(completedEvent(responseId, content));
}

function sdkUncitedCompletion(responseId: string, content: string): SdkResponse {
  const event = completedEvent(responseId, content);
  for (const item of event.response.output) {
    for (const part of item.content) {
      part.annotations = [];
    }
  }
  return sdkEvents(event);
}

function sdkEvents(...events: Array<Record<string, unknown>>): SdkResponse {
  return {
    data: (async function* () {
      yield* events;
    })(),
    response: new Response(null, { status: 200 }),
  };
}

const unoptedCustomEndpointModel = {
  ...model,
  provider: "omniroute",
  baseUrl: "https://omniroute.example.com/v1",
} satisfies Model<"openai-responses">;

async function run(
  context: Context,
  options: {
    sessionId?: string;
    cacheRetention?: "none" | "short";
    onPayload: (payload: Record<string, unknown>) => Record<string, unknown>;
    signal?: AbortSignal;
    reasoningEffort?: "low" | "medium" | "high";
    transport?: "sse" | "websocket-cached";
    asyncToolExecution?: boolean;
    openclawCodeModeToolSurface?: boolean;
  },
  requestModel: Model = model,
): Promise<AssistantMessage> {
  const stream = await createOpenAIResponsesTransportStreamFn()(requestModel, context, {
    apiKey: "test-key",
    sessionId: options.sessionId ?? "session-1",
    [PROVIDER_STATE_SCOPE]: claimConversationProviderState(options.sessionId ?? "session-1"),
    cacheRetention: options.cacheRetention,
    transport: options.transport ?? "sse",
    reasoningEffort: options.reasoningEffort ?? "low",
    asyncToolExecution: options.asyncToolExecution,
    openclawCodeModeToolSurface: options.openclawCodeModeToolSurface,
    onPayload: options.onPayload,
    signal: options.signal,
  } as never);
  return stream.result();
}

describe("native OpenAI Responses SSE continuation", () => {
  beforeEach(() => {
    cleanupSessionResources();
    sseState.clientHeaders.length = 0;
    sseState.outcomes.length = 0;
    sseState.requests.length = 0;
    let turn = 0;
    configureAiTransportHost({
      ...initialHost,
      plugin: {
        ...initialHost.plugin,
        resolveTransportTurnState: ({ context }) => {
          turn += 1;
          return {
            headers: {
              "x-openclaw-session-id": context.sessionId ?? "",
              "x-openclaw-turn-id": `turn-${turn}`,
              "x-openclaw-turn-attempt": "1",
            },
            metadata: {
              openclaw_session_id: context.sessionId ?? "",
              openclaw_turn_id: `turn-${turn}`,
              openclaw_turn_attempt: "1",
              openclaw_transport: context.transport,
            },
            websocket: { headers: { "x-openclaw-session-id": context.sessionId ?? "" } },
          };
        },
      },
    });
  });

  afterEach(async () => {
    cleanupSessionResources();
    configureAiTransportHost(initialHost);
    if (vi.isFakeTimers()) {
      await vi.runAllTimersAsync();
    }
    vi.useRealTimers();
  });

  it("retains prefix ownership through provider policies and observers while isolating mutating hooks", async () => {
    configureAiTransportHost({
      ...getAiTransportHost(),
      immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
    });
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      wrapStreamFnWithProviderPromptState({
        streamFn: createCodexNativeWebSearchWrapper(
          createOpenAITextVerbosityWrapper(
            createOpenAIFastModeWrapper(
              createOpenAIResponsesContextManagementWrapper(
                createOpenAIResponsesTransportStreamFn(),
              ),
            ),
            "low",
          ),
          { codeModeToolSurfaceEnabled: true, nativeWebSearchAllowedByToolPolicy: false },
        ),
        state: {},
        effectiveContextTokenBudget: 200_000,
      }),
      {
        runId: "prefix-owner",
        provider: astra.provider,
        model: astra.id,
        api: astra.api,
        trace: createDiagnosticTraceContext({}),
        nextCallId: () => "prefix-call",
        suppressPluginHooks: true,
      },
    );
    const text = "retained history must not be encoded again";
    const messages: Context["messages"] = [freezeJsonSnapshot(userMessage(text, 1))];
    const request = async (onPayload?: (payload: unknown) => void) => {
      sseState.outcomes.push(sdkUncitedCompletion(`resp_${sseState.requests.length}`, "answer"));
      const options = {
        apiKey: "synthetic-key",
        reasoningEffort: "low",
        onPayload,
      } satisfies OpenAIResponsesOptions;
      const stream = await wrapped(
        astra,
        { messages, tools: [functionTool("exec"), functionTool("wait")] },
        options,
      );
      for await (const event of stream) {
        void event;
      }
      const result = await stream.result();
      expect(result.stopReason).toBe("stop");
      expect(result).toHaveProperty("openclawResponsesInputReplay.reasoning.prefixHash");
      return result;
    };
    messages.push(freezeJsonSnapshot(await request()), freezeJsonSnapshot(userMessage("next", 2)));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      await request();
      expect(stringify.mock.calls.filter(([value]) => value === text)).toHaveLength(0);
    } finally {
      stringify.mockRestore();
    }
    expect(sseState.requests[1]?.input).toHaveProperty("0.content.0.text", text);
    await request((payload) => {
      const changed = payload as { input: [{ content: [{ text: string }] }] };
      changed.input[0].content[0].text = "hook edit";
    });
    expect(sseState.requests[2]?.input).toHaveProperty("0.content.0.text", "hook edit");
    expect(sseState.requests[0]?.input).toHaveProperty("0.content.0.text", text);
  });

  it.each(["short"] as const)(
    "continues stateful SSE turns with %s retention and matching affinity",
    async (cacheRetention) => {
      sseState.outcomes.push(
        sdkCompletion("resp_1", "first answer"),
        sdkCompletion("resp_2", "second answer"),
      );
      const firstUser = userMessage("first question", 1);
      const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: true });
      const requestModel = { ...model, compat: { sendSessionIdHeader: true } };
      const first = await run(
        { messages: [firstUser], tools: [] },
        { onPayload, cacheRetention },
        requestModel,
      );
      const second = await run(
        { messages: [firstUser, first, userMessage("second question", 2)], tools: [] },
        { onPayload, cacheRetention },
        requestModel,
      );

      expect(second.stopReason).toBe("stop");
      expect(sseState.clientHeaders).toMatchObject([
        { "x-openclaw-turn-id": "turn-1" },
        { "x-openclaw-turn-id": "turn-2" },
      ]);
      expect(sseState.clientHeaders.map((headers) => headers.session_id)).toEqual([
        "session-1",
        "session-1",
      ]);
      expect(sseState.requests[1]).toMatchObject({
        previous_response_id: "resp_1",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "second question" }],
          },
        ],
      });
    },
  );

  it.each([
    "archived",
    "two checkpoints",
    "two checkpoints across tasks",
    "already retained",
    "other model",
    "other session",
    "completed",
    "no deadline",
    "other turn",
    "yield and failed wakes",
    "wrong yield result",
    "unmarked yield",
    "unknown custom",
    "partial error",
    "new input after yield",
  ])("replays only the same compacted Persistent deadline: %s", async (scenario) => {
    const requestModel = { ...astra, id: "gpt-6.3-astra" };
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_old",
      deadline: "2026-12-08T14:00:00Z",
      reason: "turn_start",
    };
    const assistant = (id: string, withDeadline = false) => ({
      role: "assistant" as const,
      responseId: id,
      provider: requestModel.provider,
      api: requestModel.api,
      model: requestModel.id,
      stopReason: "toolUse" as const,
      timestamp: 1,
      usage: {
        input: 10,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 11,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [{ type: "toolCall" as const, id: `call_${id}`, name: "lookup", arguments: {} }],
      openclawResponsesInputReplay: {
        timing: {
          ...buildProviderReplayContext(requestModel, {
            sessionId: scenario === "other session" && id === "original" ? "other" : "session-1",
          }),
          items: [
            ...(withDeadline ? [{ index: 0, item: deadline }] : []),
            {
              index: withDeadline ? 1 : 0,
              item: {
                type: "current_time_reminder",
                id: `ctr_${id}`,
                current_time: "2026-12-07T14:01:00Z",
              },
            },
          ],
        },
      },
    });
    const original = assistant("original", scenario !== "no deadline");
    const first = assistant("one", scenario === "already retained");
    const last = assistant("two");
    const timestamp = "2026-12-07T14:01:00Z";
    const branch: SessionEntry[] = [];
    const add = (message: Extract<(typeof branch)[number], { type: "message" }>["message"]) => {
      branch.push({
        type: "message",
        id: String(branch.length),
        parentId: branch.at(-1)?.id ?? null,
        timestamp,
        message,
      });
    };
    const marker = (customType: string) =>
      branch.push({
        type: "custom_message",
        id: String(branch.length),
        parentId: branch.at(-1)?.id ?? null,
        timestamp,
        customType,
        display: false,
        content: "notice",
      });
    add({
      ...original,
      model: scenario === "other model" ? "other" : original.model,
      stopReason: scenario === "completed" ? "stop" : "toolUse",
    });
    if (scenario === "two checkpoints" || scenario === "two checkpoints across tasks") {
      if (scenario === "two checkpoints across tasks") {
        add(userMessage("another task"));
      }
      const kept = String(branch.length);
      add(assistant("earlier"));
      branch.push({
        type: "compaction",
        id: "earlier-checkpoint",
        parentId: kept,
        timestamp,
        firstKeptEntryId: kept,
        summary: "earlier summary",
        tokensBefore: 100,
      });
      add(assistant("later"));
    }
    if (scenario === "other turn") {
      add(userMessage("unrelated"));
    }
    if (
      [
        "yield and failed wakes",
        "wrong yield result",
        "unmarked yield",
        "unknown custom",
        "partial error",
        "new input after yield",
      ].includes(scenario)
    ) {
      add({
        ...assistant("pause"),
        content: [{ type: "toolCall", id: "call_pause", name: "sessions_yield", arguments: {} }],
      });
      add({
        role: "toolResult",
        toolCallId: scenario === "wrong yield result" ? "other" : "call_pause",
        toolName: "sessions_yield",
        isError: false,
        content: [],
        timestamp: 2,
      });
      if (scenario !== "unmarked yield") {
        marker("openclaw.sessions_yield");
      }
      add(userMessage("wake"));
      marker("openclaw.runtime-context");
      const error = {
        ...last,
        stopReason: "error" as const,
        content: scenario === "partial error" ? last.content : [],
        responseId: undefined,
        openclawResponsesInputReplay: undefined,
      };
      add(error);
      marker("run-failed-before-reply");
      add(userMessage("continue"));
      if (scenario === "new input after yield") {
        add(userMessage("other task"));
      }
      add(assistant("resumed"));
      add({
        role: "custom",
        customType: scenario === "unknown custom" ? "unrelated" : "openclaw.nested-tool.v1",
        display: false,
        content: "activity",
        timestamp: 3,
      });
    }
    const firstKeptEntryId = String(branch.length);
    add(first);
    branch.push({
      type: "compaction",
      id: "checkpoint",
      parentId: firstKeptEntryId,
      timestamp,
      firstKeptEntryId,
      summary: "summary",
      tokensBefore: 100,
    });

    const messages: Context["messages"] = [userMessage("summary")];
    for (const message of [first, last]) {
      messages.push(message, {
        role: "toolResult",
        toolName: "lookup",
        toolCallId: `call_${message.responseId}`,
        content: [{ type: "text", text: "done" }],
        timestamp: 2,
        isError: false,
      });
    }
    for (const text of ["resume", "follow-up"]) {
      const rejected = {
        ...last,
        content: [],
        responseId: undefined,
        openclawResponsesInputReplay: undefined,
        stopReason: "error" as const,
        errorMessage: "rejected",
      };
      messages.push(userMessage(text), rejected);
    }
    messages.push(userMessage("continue"));
    sseState.outcomes.push(sdkUncitedCompletion("resp_new", "ack"));
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      persistent: true,
      readBranch: () => branch,
      effectiveContextTokenBudget: 272000,
    });
    const options = {
      apiKey: "synthetic-key",
      sessionId: "session-1",
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session-1"),
    };
    const send = async () =>
      (await stream(requestModel, { messages, tools: [functionTool("lookup")] }, options)).result();
    if (
      !["archived", "two checkpoints", "already retained", "yield and failed wakes"].includes(
        scenario,
      )
    ) {
      await expect(send()).rejects.toThrow("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    const input = sseState.requests[0]?.input;
    if (!Array.isArray(input)) {
      throw new Error("Expected full history");
    }
    expect(
      input.filter(
        (item) =>
          item.type === "reasoning_deadline" ||
          item.type === "current_time_reminder" ||
          item.type === "configuration_update",
      ),
    ).toMatchObject([deadline, { id: "ctr_one" }, { id: "ctr_two" }]);
    expect(input.slice(1, 4)).toMatchObject([
      deadline,
      { id: "ctr_one" },
      { type: "function_call", call_id: "call_one" },
    ]);
    expect(JSON.stringify(input)).not.toContain("call_original");
  });

  it.each([
    "completed fixed-effort reply",
    "completed fixed-effort reply with runtime-context carrier",
    "completed fixed-effort reply with operatorMessage prompt update",
    "completed fixed-effort reply with JSON round-trip onPayload",
    "earlier thinking-only length turn dropped during normalization",
    "earlier turn identical length reply intact with no hook",
    "subsequent timed Persistent turn with identical reply text",
    "transformPayload redacts text in completed fixed-effort reply",
    "transformPayload replacement body redacts completed reply alongside same-turn idless length reply",
    "transformPayload redacts activation prompt to match earlier redacted user turn",
    "transformPayload replacement body redacts activation prompt to match earlier redacted user turn",
    "transformPayload replacement body drops partial and redacts completed reply",
    "transformPayload drops commentary leaving terminal answer",
    "archived deadline restored when onPayload strips fixed-effort reply",
    "in-place transformPayload redaction preserves unstored tool continuation",
    "ordinary uncompacted switch after length reply",
    "onPayload strips fixed-effort reply",
    "onPayload strips completed reply after truncated reply",
    "onPayload strips second turn completed reply leaving earlier turn completed reply",
    "onPayload strips completed reply after timed stop reply and truncated reply",
    "onPayload strips later stop reply with identical content to earlier length reply",
    "onPayload strips earlier stop reply with identical content to later length reply",
    "onPayload strips final text after fixed-effort tool call",
    "transformPayload moves configuration_update after the new user message",
    "transformPayload swaps activation prompt with cloned earlier user prompt",
    "transformPayload drops clock tool from configuration_update",
    "transformPayload strips completed reply leaving earlier retained tool call",
    "transformPayload strips completed reply leaving same-turn truncated reply",
    "transformPayload drops completed reply and redacts same-turn idless length reply",
    "nonterminal endTurn false reply",
    "thinking-only reply",
    "partial length reply",
    "aborted reply",
    "failed error reply",
    "unresolved tool continuation",
  ])("scopes compacted Persistent deadline recovery to the active run: %s", async (scenario) => {
    const requestModel = { ...astra, id: "gpt-6.3-astra", reasoning: true };
    const usage = {
      input: 10,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 11,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const retained = {
      role: "assistant" as const,
      responseId: "resp_compacted",
      provider: requestModel.provider,
      api: requestModel.api,
      model: requestModel.id,
      stopReason:
        scenario === "onPayload strips completed reply after timed stop reply and truncated reply"
          ? ("stop" as const)
          : ("toolUse" as const),
      timestamp: 1,
      usage,
      content:
        scenario === "onPayload strips completed reply after timed stop reply and truncated reply"
          ? [{ type: "text" as const, text: "Earlier timed Persistent reply." }]
          : [{ type: "toolCall" as const, id: "call_compacted", name: "lookup", arguments: {} }],
      openclawResponsesInputReplay: {
        timing: {
          ...buildProviderReplayContext(requestModel, { sessionId: "session-1" }),
          items: [
            {
              index: 0,
              item: {
                type: "current_time_reminder",
                id: "ctr_old",
                current_time: "2026-12-07T14:01:00Z",
              },
            },
          ],
        },
      },
    };
    const timestamp = "2026-12-07T14:01:00Z";
    const branch: SessionEntry[] = [
      { type: "message", id: "0", parentId: null, timestamp, message: userMessage("old start") },
      ...(scenario === "archived deadline restored when onPayload strips fixed-effort reply"
        ? [
            {
              type: "message" as const,
              id: "0.5",
              parentId: "0",
              timestamp,
              message: {
                role: "assistant" as const,
                responseId: "resp_archived_deadline",
                provider: requestModel.provider,
                api: requestModel.api,
                model: requestModel.id,
                stopReason: "toolUse" as const,
                timestamp: 0.5,
                usage,
                content: [
                  { type: "toolCall" as const, id: "call_archived", name: "lookup", arguments: {} },
                ],
                openclawResponsesInputReplay: {
                  timing: {
                    ...buildProviderReplayContext(requestModel, { sessionId: "session-1" }),
                    items: [
                      {
                        index: 0,
                        item: {
                          type: "reasoning_deadline",
                          id: "rd_archived",
                          deadline: "2026-12-08T14:00:00Z",
                          reason: "activated",
                        },
                      },
                    ],
                  },
                },
              },
            },
            {
              type: "message" as const,
              id: "0.6",
              parentId: "0.5",
              timestamp,
              message: {
                role: "toolResult" as const,
                toolName: "lookup",
                toolCallId: "call_archived",
                content: [{ type: "text" as const, text: "archived tool done" }],
                timestamp: 0.6,
                isError: false,
              },
            },
          ]
        : []),
      {
        type: "message",
        id: "1",
        parentId:
          scenario === "archived deadline restored when onPayload strips fixed-effort reply"
            ? "0.6"
            : "0",
        timestamp,
        message: retained,
      },
      {
        type: "compaction",
        id: "checkpoint",
        parentId: "1",
        timestamp,
        firstKeptEntryId: "1",
        summary: "summary",
        tokensBefore: 100,
      },
    ];
    const messages: Context["messages"] = [
      ...(scenario === "completed fixed-effort reply with runtime-context carrier"
        ? [
            {
              role: "user" as const,
              content: [{ type: "text" as const, text: "Runtime context carrier." }],
              timestamp: 0,
              runtimeContext: true as const,
            },
          ]
        : scenario === "completed fixed-effort reply with operatorMessage prompt update"
          ? [
              {
                role: "user" as const,
                content: [{ type: "text" as const, text: "Retained operator prompt update." }],
                timestamp: 0,
                operatorMessage: true as const,
              },
            ]
          : []),
      userMessage("summary"),
      retained,
      ...(scenario === "onPayload strips completed reply after timed stop reply and truncated reply"
        ? []
        : [
            {
              role: "toolResult" as const,
              toolName: "lookup",
              toolCallId: "call_compacted",
              content: [{ type: "text" as const, text: "done" }],
              timestamp: 2,
              isError: false,
            },
          ]),
    ];
    if (scenario === "ordinary uncompacted switch after length reply") {
      messages.length = 0;
      messages.push(
        userMessage("ordinary fixed effort", 1),
        {
          role: "assistant",
          responseId: "resp_ordinary_length",
          provider: requestModel.provider,
          api: requestModel.api,
          model: requestModel.id,
          stopReason: "length",
          timestamp: 2,
          usage,
          content: [{ type: "text", text: "Truncated ordinary reply." }],
        },
        userMessage("switch to persistent", 3),
      );
    } else {
      if (scenario === "earlier thinking-only length turn dropped during normalization") {
        messages.push(userMessage("earlier thinking-only turn", 2.1), {
          role: "assistant",
          responseId: "resp_thinking_length",
          provider: requestModel.provider,
          api: requestModel.api,
          model: requestModel.id,
          stopReason: "length",
          timestamp: 2.15,
          usage,
          content: [{ type: "thinking", thinking: "dropped reasoning" }],
        });
      }
      if (
        scenario ===
        "onPayload strips second turn completed reply leaving earlier turn completed reply"
      ) {
        messages.push(userMessage("earlier completed fixed effort", 2.2), {
          role: "assistant",
          responseId: "resp_first_fixed",
          provider: requestModel.provider,
          api: requestModel.api,
          model: requestModel.id,
          stopReason: "stop",
          timestamp: 2.3,
          usage,
          content: [{ type: "text", text: "Earlier fixed reply." }],
        });
      }
      if (
        scenario === "onPayload strips completed reply after truncated reply" ||
        scenario ===
          "onPayload strips completed reply after timed stop reply and truncated reply" ||
        scenario ===
          "onPayload strips later stop reply with identical content to earlier length reply" ||
        scenario === "earlier turn identical length reply intact with no hook"
      ) {
        messages.push(userMessage("truncated fixed effort", 2.5), {
          role: "assistant",
          responseId: "resp_truncated",
          provider: requestModel.provider,
          api: requestModel.api,
          model: requestModel.id,
          stopReason: "length",
          timestamp: 2.6,
          usage,
          content: [
            {
              type: "text",
              text:
                scenario ===
                  "onPayload strips later stop reply with identical content to earlier length reply" ||
                scenario === "earlier turn identical length reply intact with no hook"
                  ? "Fixed reply."
                  : "Truncated reply.",
            },
          ],
        });
      }
      if (scenario !== "unresolved tool continuation") {
        const stopReason =
          scenario === "completed fixed-effort reply" ||
          scenario === "completed fixed-effort reply with runtime-context carrier" ||
          scenario === "completed fixed-effort reply with operatorMessage prompt update" ||
          scenario === "completed fixed-effort reply with JSON round-trip onPayload" ||
          scenario === "earlier thinking-only length turn dropped during normalization" ||
          scenario === "earlier turn identical length reply intact with no hook" ||
          scenario === "subsequent timed Persistent turn with identical reply text" ||
          scenario === "transformPayload redacts text in completed fixed-effort reply" ||
          scenario ===
            "transformPayload replacement body redacts completed reply alongside same-turn idless length reply" ||
          scenario ===
            "transformPayload redacts activation prompt to match earlier redacted user turn" ||
          scenario ===
            "transformPayload replacement body redacts activation prompt to match earlier redacted user turn" ||
          scenario ===
            "transformPayload replacement body drops partial and redacts completed reply" ||
          scenario === "transformPayload drops commentary leaving terminal answer" ||
          scenario === "archived deadline restored when onPayload strips fixed-effort reply" ||
          scenario === "in-place transformPayload redaction preserves unstored tool continuation" ||
          scenario === "onPayload strips fixed-effort reply" ||
          scenario === "onPayload strips completed reply after truncated reply" ||
          scenario ===
            "onPayload strips second turn completed reply leaving earlier turn completed reply" ||
          scenario ===
            "onPayload strips completed reply after timed stop reply and truncated reply" ||
          scenario ===
            "onPayload strips later stop reply with identical content to earlier length reply" ||
          scenario ===
            "onPayload strips earlier stop reply with identical content to later length reply" ||
          scenario === "onPayload strips final text after fixed-effort tool call" ||
          scenario === "transformPayload moves configuration_update after the new user message" ||
          scenario === "transformPayload swaps activation prompt with cloned earlier user prompt" ||
          scenario === "transformPayload drops clock tool from configuration_update" ||
          scenario ===
            "transformPayload strips completed reply leaving earlier retained tool call" ||
          scenario ===
            "transformPayload strips completed reply leaving same-turn truncated reply" ||
          scenario ===
            "transformPayload drops completed reply and redacts same-turn idless length reply" ||
          scenario === "nonterminal endTurn false reply" ||
          scenario === "thinking-only reply"
            ? ("stop" as const)
            : scenario === "partial length reply"
              ? ("length" as const)
              : scenario === "aborted reply"
                ? ("aborted" as const)
                : ("error" as const);
        const content =
          scenario === "thinking-only reply"
            ? [
                {
                  type: "thinking" as const,
                  thinking: "",
                  thinkingSignature: JSON.stringify({
                    type: "reasoning",
                    id: "rs_fixed_only",
                    summary: [],
                    encrypted_content: "enc_fixed_only",
                  }),
                },
              ]
            : stopReason === "error"
              ? []
              : [{ type: "text" as const, text: "Fixed reply." }];
        messages.push(
          userMessage(
            scenario ===
              "transformPayload redacts activation prompt to match earlier redacted user turn" ||
              scenario ===
                "transformPayload replacement body redacts activation prompt to match earlier redacted user turn"
              ? "[REDACTED]"
              : "answer at fixed effort",
            3,
          ),
        );
        if (
          scenario ===
            "onPayload strips second turn completed reply leaving earlier turn completed reply" ||
          scenario ===
            "transformPayload replacement body redacts completed reply alongside same-turn idless length reply" ||
          scenario ===
            "transformPayload strips completed reply leaving same-turn truncated reply" ||
          scenario ===
            "transformPayload replacement body drops partial and redacts completed reply" ||
          scenario ===
            "transformPayload drops completed reply and redacts same-turn idless length reply"
        ) {
          messages.push({
            role: "assistant",
            responseId: "resp_second_truncated",
            provider: requestModel.provider,
            api: requestModel.api,
            model: requestModel.id,
            stopReason: "length",
            timestamp: 3.4,
            usage,
            content: [{ type: "text", text: "Second turn truncated." }],
          });
        }
        if (scenario === "transformPayload drops commentary leaving terminal answer") {
          messages.push({
            role: "assistant",
            responseId: "resp_commentary",
            provider: requestModel.provider,
            api: requestModel.api,
            model: requestModel.id,
            stopReason: "stop",
            endTurn: false,
            timestamp: 3.4,
            usage,
            content: [
              {
                type: "text",
                text: "Working commentary.",
                textSignature: JSON.stringify({ v: 1, id: "msg_commentary", phase: "commentary" }),
              },
            ],
          });
        }
        if (scenario === "onPayload strips final text after fixed-effort tool call") {
          messages.push(
            {
              role: "assistant",
              responseId: "resp_fixed_tool",
              provider: requestModel.provider,
              api: requestModel.api,
              model: requestModel.id,
              stopReason: "toolUse",
              timestamp: 3.5,
              usage,
              content: [{ type: "toolCall", id: "call_fixed_tool", name: "lookup", arguments: {} }],
            },
            {
              role: "toolResult",
              toolName: "lookup",
              toolCallId: "call_fixed_tool",
              content: [{ type: "text", text: "tool done" }],
              timestamp: 3.6,
              isError: false,
            },
          );
        }
        messages.push({
          role: "assistant",
          responseId: "resp_fixed",
          provider: requestModel.provider,
          api: requestModel.api,
          model: requestModel.id,
          stopReason,
          ...(scenario === "nonterminal endTurn false reply" ? { endTurn: false } : {}),
          timestamp: 4,
          usage,
          content,
        });
        if (
          scenario ===
          "onPayload strips earlier stop reply with identical content to later length reply"
        ) {
          messages.push(userMessage("later truncated fixed effort", 4.5), {
            role: "assistant",
            responseId: "resp_later_truncated",
            provider: requestModel.provider,
            api: requestModel.api,
            model: requestModel.id,
            stopReason: "length",
            timestamp: 4.6,
            usage,
            content: [{ type: "text", text: "Fixed reply." }],
          });
        }
        messages.push(userMessage("switch back to persistent", 5));
        if (scenario === "subsequent timed Persistent turn with identical reply text") {
          messages.push(
            {
              role: "assistant",
              responseId: "resp_persistent_same_text",
              provider: requestModel.provider,
              api: requestModel.api,
              model: requestModel.id,
              stopReason: "stop",
              timestamp: 6,
              usage,
              content: [{ type: "text", text: "Fixed reply." }],
              openclawResponsesInputReplay: {
                timing: {
                  ...buildProviderReplayContext(requestModel, { sessionId: "session-1" }),
                  items: [
                    {
                      index: 0,
                      item: {
                        type: "reasoning_deadline",
                        id: "rd_new",
                        deadline: "2026-12-13T12:00:00Z",
                        reason: "activated",
                      },
                    },
                    {
                      index: 1,
                      item: {
                        type: "current_time_reminder",
                        id: "ctr_new",
                        current_time: "2026-12-12T12:01:00Z",
                      },
                    },
                  ],
                },
              },
            },
            userMessage("follow-up in active persistent run", 7),
          );
        }
      }
    }
    sseState.outcomes.push(sdkUncitedCompletion("resp_fresh", "fresh persistent answer"));
    let redactedInPlaceCount = 0;
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      persistent: true,
      readBranch: () => branch,
      effectiveContextTokenBudget: 272_000,
      ...(scenario === "transformPayload moves configuration_update after the new user message"
        ? {
            transformPayload: (payload: unknown) => {
              if (!payload || typeof payload !== "object" || !("input" in payload)) {
                return payload;
              }
              const input = (payload as { input?: unknown }).input;
              if (!Array.isArray(input)) {
                return payload;
              }
              const updateIndex = input.findIndex(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  "type" in item &&
                  item.type === "configuration_update",
              );
              if (updateIndex < 0) {
                return payload;
              }
              const reordered = input.slice();
              const [update] = reordered.splice(updateIndex, 1);
              reordered.push(update);
              return { ...payload, input: reordered };
            },
          }
        : scenario === "transformPayload redacts text in completed fixed-effort reply"
          ? {
              transformPayload: (payload: unknown) => {
                if (!payload || typeof payload !== "object" || !("input" in payload)) {
                  return payload;
                }
                const input = (payload as { input?: unknown }).input;
                if (!Array.isArray(input)) {
                  return payload;
                }
                return {
                  ...payload,
                  input: input.map((item) =>
                    item &&
                    typeof item === "object" &&
                    "role" in item &&
                    item.role === "assistant" &&
                    JSON.stringify(item).includes("Fixed reply.")
                      ? Object.assign({}, item, {
                          content: [{ type: "output_text", text: "[REDACTED]", annotations: [] }],
                        })
                      : item,
                  ),
                };
              },
            }
          : scenario === "in-place transformPayload redaction preserves unstored tool continuation"
            ? {
                transformPayload: (payload: unknown) => {
                  if (!payload || typeof payload !== "object" || !("input" in payload)) {
                    return payload;
                  }
                  const input = (payload as { input?: unknown }).input;
                  if (!Array.isArray(input)) {
                    return payload;
                  }
                  for (const item of input) {
                    if (
                      item &&
                      typeof item === "object" &&
                      "role" in item &&
                      item.role === "assistant" &&
                      "content" in item &&
                      Array.isArray(item.content)
                    ) {
                      for (const part of item.content) {
                        if (
                          part &&
                          typeof part === "object" &&
                          "text" in part &&
                          part.text === "Fixed reply."
                        ) {
                          (part as { text: string }).text = "[REDACTED_IN_PLACE]";
                          redactedInPlaceCount += 1;
                        }
                      }
                    }
                  }
                  return payload;
                },
              }
            : scenario ===
                  "transformPayload strips completed reply leaving earlier retained tool call" ||
                scenario ===
                  "transformPayload strips completed reply leaving same-turn truncated reply"
              ? {
                  transformPayload: (payload: unknown) => {
                    if (!payload || typeof payload !== "object" || !("input" in payload)) {
                      return payload;
                    }
                    const input = (payload as { input?: unknown }).input;
                    if (!Array.isArray(input)) {
                      return payload;
                    }
                    return {
                      ...payload,
                      input: input.filter(
                        (item) =>
                          !(
                            item &&
                            typeof item === "object" &&
                            "role" in item &&
                            item.role === "assistant" &&
                            JSON.stringify(item).includes("Fixed reply.")
                          ),
                      ),
                    };
                  },
                }
              : scenario === "transformPayload drops commentary leaving terminal answer"
                ? {
                    transformPayload: (payload: unknown) => {
                      if (!payload || typeof payload !== "object" || !("input" in payload)) {
                        return payload;
                      }
                      const input = (payload as { input?: unknown }).input;
                      if (!Array.isArray(input)) {
                        return payload;
                      }
                      return {
                        ...payload,
                        input: input.filter(
                          (item) =>
                            !(
                              item &&
                              typeof item === "object" &&
                              "role" in item &&
                              item.role === "assistant" &&
                              JSON.stringify(item).includes("Working commentary.")
                            ),
                        ),
                      };
                    },
                  }
                : scenario ===
                    "transformPayload replacement body redacts completed reply alongside same-turn idless length reply"
                  ? {
                      transformPayload: (payload: unknown) => {
                        const replacement = structuredClone(payload);
                        if (
                          !replacement ||
                          typeof replacement !== "object" ||
                          !("input" in replacement)
                        ) {
                          return replacement;
                        }
                        const input = (replacement as { input?: unknown }).input;
                        if (!Array.isArray(input)) {
                          return replacement;
                        }
                        for (const item of input) {
                          if (
                            item &&
                            typeof item === "object" &&
                            "role" in item &&
                            item.role === "assistant" &&
                            "content" in item &&
                            Array.isArray(item.content) &&
                            JSON.stringify(item).includes("Fixed reply.")
                          ) {
                            for (const part of item.content) {
                              if (part && typeof part === "object" && "text" in part) {
                                (part as { text: string }).text = "[REDACTED]";
                              }
                            }
                          }
                        }
                        return replacement;
                      },
                    }
                  : scenario ===
                        "transformPayload redacts activation prompt to match earlier redacted user turn" ||
                      scenario ===
                        "transformPayload replacement body redacts activation prompt to match earlier redacted user turn"
                    ? {
                        transformPayload: (payload: unknown) => {
                          const target =
                            scenario ===
                            "transformPayload replacement body redacts activation prompt to match earlier redacted user turn"
                              ? structuredClone(payload)
                              : payload;
                          if (!target || typeof target !== "object" || !("input" in target)) {
                            return target;
                          }
                          const input = (target as { input?: unknown }).input;
                          if (!Array.isArray(input)) {
                            return target;
                          }
                          for (const item of input) {
                            if (
                              item &&
                              typeof item === "object" &&
                              "role" in item &&
                              item.role === "user" &&
                              "content" in item &&
                              item.content === "switch back to persistent"
                            ) {
                              (item as { content: unknown }).content = "[REDACTED]";
                            }
                          }
                          return target;
                        },
                      }
                    : scenario ===
                        "transformPayload replacement body drops partial and redacts completed reply"
                      ? {
                          transformPayload: (payload: unknown) => {
                            const replacement = structuredClone(payload);
                            if (
                              !replacement ||
                              typeof replacement !== "object" ||
                              !("input" in replacement)
                            ) {
                              return replacement;
                            }
                            const input = (replacement as { input?: unknown }).input;
                            if (!Array.isArray(input)) {
                              return replacement;
                            }
                            const partialIndex = input.findIndex(
                              (item) =>
                                item &&
                                typeof item === "object" &&
                                "role" in item &&
                                item.role === "assistant" &&
                                JSON.stringify(item).includes("Second turn truncated."),
                            );
                            if (partialIndex >= 0) {
                              input.splice(partialIndex, 1);
                            }
                            for (const item of input) {
                              if (
                                item &&
                                typeof item === "object" &&
                                "role" in item &&
                                item.role === "assistant" &&
                                "content" in item &&
                                Array.isArray(item.content) &&
                                JSON.stringify(item).includes("Fixed reply.")
                              ) {
                                for (const part of item.content) {
                                  if (part && typeof part === "object" && "text" in part) {
                                    (part as { text: string }).text = "[REDACTED]";
                                  }
                                }
                              }
                            }
                            return replacement;
                          },
                        }
                      : scenario ===
                          "transformPayload drops completed reply and redacts same-turn idless length reply"
                        ? {
                            transformPayload: (payload: unknown) => {
                              const target = payload;
                              if (!target || typeof target !== "object" || !("input" in target)) {
                                return target;
                              }
                              const input = (target as { input?: unknown }).input;
                              if (!Array.isArray(input)) {
                                return target;
                              }
                              const fixedIndex = input.findIndex(
                                (item) =>
                                  item &&
                                  typeof item === "object" &&
                                  "role" in item &&
                                  item.role === "assistant" &&
                                  JSON.stringify(item).includes("Fixed reply."),
                              );
                              if (fixedIndex >= 0) {
                                input.splice(fixedIndex, 1);
                              }
                              for (const item of input) {
                                if (
                                  item &&
                                  typeof item === "object" &&
                                  "role" in item &&
                                  item.role === "assistant" &&
                                  "content" in item &&
                                  Array.isArray(item.content) &&
                                  JSON.stringify(item).includes("Second turn truncated.")
                                ) {
                                  for (const part of item.content) {
                                    if (part && typeof part === "object" && "text" in part) {
                                      (part as { text: string }).text = "[REDACTED]";
                                    }
                                  }
                                }
                              }
                              return target;
                            },
                          }
                        : scenario ===
                            "transformPayload swaps activation prompt with cloned earlier user prompt"
                          ? {
                              transformPayload: (payload: unknown) => {
                                if (
                                  !payload ||
                                  typeof payload !== "object" ||
                                  !("input" in payload)
                                ) {
                                  return payload;
                                }
                                const input = (payload as { input?: unknown }).input;
                                if (!Array.isArray(input)) {
                                  return payload;
                                }
                                const earlierUserIndex = input.findIndex(
                                  (item) =>
                                    item &&
                                    typeof item === "object" &&
                                    "role" in item &&
                                    item.role === "user" &&
                                    JSON.stringify(item).includes("answer at fixed effort"),
                                );
                                const nextUserIndex = input.findIndex(
                                  (item) =>
                                    item &&
                                    typeof item === "object" &&
                                    "role" in item &&
                                    item.role === "user" &&
                                    JSON.stringify(item).includes("switch back to persistent"),
                                );
                                if (earlierUserIndex < 0 || nextUserIndex < 0) {
                                  return payload;
                                }
                                const swapped = input.slice();
                                swapped[earlierUserIndex] = structuredClone(input[nextUserIndex]);
                                swapped[nextUserIndex] = structuredClone(input[earlierUserIndex]);
                                return { ...payload, input: swapped };
                              },
                            }
                          : scenario ===
                              "transformPayload drops clock tool from configuration_update"
                            ? {
                                transformPayload: (payload: unknown) => {
                                  if (
                                    !payload ||
                                    typeof payload !== "object" ||
                                    !("input" in payload)
                                  ) {
                                    return payload;
                                  }
                                  const input = (payload as { input?: unknown }).input;
                                  if (!Array.isArray(input)) {
                                    return payload;
                                  }
                                  return {
                                    ...payload,
                                    input: input.map((item) =>
                                      item &&
                                      typeof item === "object" &&
                                      "type" in item &&
                                      item.type === "configuration_update"
                                        ? Object.assign({}, item, { tools: { add: [] } })
                                        : item,
                                    ),
                                  };
                                },
                              }
                            : {}),
    });
    const stripsFixedReply =
      scenario === "onPayload strips fixed-effort reply" ||
      scenario === "onPayload strips completed reply after truncated reply" ||
      scenario ===
        "onPayload strips second turn completed reply leaving earlier turn completed reply" ||
      scenario === "onPayload strips completed reply after timed stop reply and truncated reply" ||
      scenario ===
        "onPayload strips later stop reply with identical content to earlier length reply" ||
      scenario ===
        "onPayload strips earlier stop reply with identical content to later length reply" ||
      scenario === "onPayload strips final text after fixed-effort tool call";
    const options = {
      apiKey: "synthetic-key",
      sessionId: "session-1",
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session-1"),
      ...(scenario === "completed fixed-effort reply with JSON round-trip onPayload"
        ? {
            onPayload: (payload: unknown) => {
              const serialized = JSON.stringify(payload);
              return JSON.parse(serialized);
            },
          }
        : stripsFixedReply ||
            scenario === "archived deadline restored when onPayload strips fixed-effort reply"
          ? {
              onPayload: (payload: unknown) => {
                if (!payload || typeof payload !== "object" || !("input" in payload)) {
                  return payload;
                }
                const input = (payload as { input?: unknown }).input;
                if (!Array.isArray(input)) {
                  return payload;
                }
                const fixedIndex =
                  scenario ===
                  "onPayload strips earlier stop reply with identical content to later length reply"
                    ? input.findIndex(
                        (item) =>
                          item &&
                          typeof item === "object" &&
                          "role" in item &&
                          item.role === "assistant" &&
                          JSON.stringify(item).includes("Fixed reply."),
                      )
                    : input.findLastIndex(
                        (item) =>
                          item &&
                          typeof item === "object" &&
                          "role" in item &&
                          item.role === "assistant" &&
                          JSON.stringify(item).includes("Fixed reply."),
                      );
                return {
                  ...payload,
                  input: fixedIndex >= 0 ? input.filter((_, idx) => idx !== fixedIndex) : input,
                };
              },
            }
          : {}),
    };
    const send = async () =>
      (await stream(requestModel, { messages, tools: [functionTool("lookup")] }, options)).result();
    if (
      stripsFixedReply ||
      scenario === "transformPayload moves configuration_update after the new user message" ||
      scenario === "transformPayload swaps activation prompt with cloned earlier user prompt" ||
      scenario === "transformPayload drops clock tool from configuration_update" ||
      scenario === "transformPayload strips completed reply leaving earlier retained tool call" ||
      scenario === "transformPayload strips completed reply leaving same-turn truncated reply" ||
      scenario ===
        "transformPayload drops completed reply and redacts same-turn idless length reply"
    ) {
      const answer = await send();
      expect(answer.stopReason).toBe("error");
      expect(answer.errorMessage).toContain("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    if (scenario === "in-place transformPayload redaction preserves unstored tool continuation") {
      sseState.outcomes.length = 0;
      const call = { ...wireCall("lookup", "lookup_after_redact"), status: "completed" };
      sseState.outcomes.push(
        sdkEvents(
          outputItem("added", { ...call, arguments: "" }, 0),
          outputItem("done", call, 0),
          completedResponse("resp_tool_after_redact", [call], { store: false }),
        ),
        sdkUncitedCompletion("resp_final_after_redact", "tool continuation succeeded"),
      );
      const firstReply = await send();
      expect(firstReply.stopReason, firstReply.errorMessage).toBe("toolUse");
      const toolCall = firstReply.content.find((item) => item.type === "toolCall");
      if (!toolCall) {
        throw new Error("Expected lookup tool call");
      }
      messages.push(firstReply, {
        role: "toolResult",
        toolName: toolCall.name,
        toolCallId: toolCall.id,
        content: [{ type: "text", text: "tool ok" }],
        timestamp: 6,
        isError: false,
      });
      const secondReply = await send();
      expect(secondReply.stopReason, secondReply.errorMessage).toBe("stop");
      expect(sseState.requests).toHaveLength(2);
      expect(redactedInPlaceCount).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(sseState.requests[0]?.input)).toContain("Fixed reply.");
      return;
    }
    if (
      scenario !== "completed fixed-effort reply" &&
      scenario !== "completed fixed-effort reply with runtime-context carrier" &&
      scenario !== "completed fixed-effort reply with operatorMessage prompt update" &&
      scenario !== "completed fixed-effort reply with JSON round-trip onPayload" &&
      scenario !== "earlier thinking-only length turn dropped during normalization" &&
      scenario !== "earlier turn identical length reply intact with no hook" &&
      scenario !== "subsequent timed Persistent turn with identical reply text" &&
      scenario !== "transformPayload redacts text in completed fixed-effort reply" &&
      scenario !==
        "transformPayload replacement body redacts completed reply alongside same-turn idless length reply" &&
      scenario !==
        "transformPayload redacts activation prompt to match earlier redacted user turn" &&
      scenario !==
        "transformPayload replacement body redacts activation prompt to match earlier redacted user turn" &&
      scenario !== "transformPayload replacement body drops partial and redacts completed reply" &&
      scenario !== "transformPayload drops commentary leaving terminal answer" &&
      scenario !== "archived deadline restored when onPayload strips fixed-effort reply" &&
      scenario !== "ordinary uncompacted switch after length reply"
    ) {
      await expect(send()).rejects.toThrow("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(1);
    const input = sseState.requests[0]?.input;
    if (!Array.isArray(input)) {
      throw new Error("Expected full history");
    }
    if (scenario === "archived deadline restored when onPayload strips fixed-effort reply") {
      expect(input.some((item) => item.id === "rd_archived")).toBe(true);
      expect(input.some((item) => item.id === "ctr_old")).toBe(true);
      expect(input.some((item) => item.type === "configuration_update")).toBe(false);
      return;
    }
    if (scenario === "subsequent timed Persistent turn with identical reply text") {
      expect(input.some((item) => item.type === "configuration_update")).toBe(true);
      expect(input.some((item) => item.id === "ctr_old")).toBe(false);
      expect(input.some((item) => item.id === "rd_new")).toBe(true);
      return;
    }
    expect(input.slice(-2)).toMatchObject([
      {
        type: "configuration_update",
        reasoning: { experimental: { persistent: { deadline: "24h" } } },
      },
      { role: "user" },
    ]);
    expect(
      input.filter(
        (item) => item.type === "reasoning_deadline" || item.type === "current_time_reminder",
      ),
    ).toEqual([]);
  });

  it.each([true, false])("links settled Persistent turns only when stored: %s", async (stored) => {
    const requestModel = { ...astra, id: "gpt-6.3-astra", reasoning: true };
    const first = completedEvent("resp_done", "finished");
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_first",
      deadline: "2026-12-12T12:00:00Z",
      reason: "activated",
    };
    sseState.outcomes.push(
      sdkEvents(outputItem("done", deadline, 0), {
        ...first,
        response: {
          ...first.response,
          store: stored,
          output: [deadline, ...first.response.output],
        },
      }),
      sdkUncitedCompletion("resp_next", "next"),
    );
    const messages: Context["messages"] = [userMessage("start", 1)];
    const turn = async () => {
      const stream = wrapStreamFnWithProviderPromptState({
        streamFn: createOpenAIResponsesTransportStreamFn(),
        state: {},
        persistent: true,
        effectiveContextTokenBudget: 272_000,
      });
      const options = {
        apiKey: "synthetic-key",
        sessionId: "session-1",
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session-1"),
        onPayload: (payload: unknown) =>
          payload && typeof payload === "object" ? { ...payload, store: true } : payload,
      };
      return (await stream(requestModel, { messages, tools: [] }, options)).result();
    };
    const answer = await turn();
    expect(answer.stopReason).toBe("stop");
    messages.push(answer, userMessage("next", 2));
    expect((await turn()).stopReason).toBe("stop");
    if (stored) {
      expect(sseState.requests[1]?.previous_response_id).toBe("resp_done");
      expect(sseState.requests[1]?.input).toHaveLength(1);
    } else {
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]?.input).toMatchObject([
        { role: "user" },
        deadline,
        { role: "assistant" },
        { role: "user" },
      ]);
    }
  });

  it.each([
    "committed",
    "unstored",
    "unmarked",
    "other response",
    "changed call",
    "other result",
    "duplicate",
    "reordered",
    "wrong name",
    "missing",
    "different account",
    "other model",
  ])("binds a compacted Persistent tool result to its original response: %s", async (scenario) => {
    const requestModel = { ...astra, id: "gpt-6.3-astra", reasoning: true };
    const state: ProviderPromptState = {};
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state,
      persistent: true,
      effectiveContextTokenBudget: 272000,
    });
    const send = async (messages: Context["messages"], apiKey = "synthetic") =>
      (
        await stream(
          requestModel,
          { messages, tools },
          {
            apiKey,
            sessionId: "session-1",
            onPayload: (payload) =>
              payload && typeof payload === "object"
                ? { ...payload, store: scenario !== "unstored" }
                : payload,
          },
        )
      ).result();
    const tools = [functionTool("lookup")];
    const reasoning = {
      type: "reasoning",
      id: "rs_cut",
      summary: [],
      encrypted_content: "opaque",
    };
    const batch = [
      { ...wireCall("cut", "lookup"), status: "completed" },
      { ...wireCall("second", "lookup"), status: "completed" },
    ];
    sseState.outcomes.push(
      sdkEvents(
        outputItem("added", reasoning),
        outputItem("done", reasoning),
        ...batch.flatMap((tool, i) => [
          outputItem("added", { ...tool, arguments: "" }, i + 1),
          outputItem("done", tool, i + 1),
        ]),
        completedResponse("resp_cut", [reasoning, ...batch], { store: scenario !== "unstored" }),
      ),
      sdkUncitedCompletion("resp_end", "done"),
    );
    const result = await send([userMessage("original task")]);
    expect(result.stopReason, result.errorMessage).toBe("toolUse");
    const calls = result.content.filter((item) => item.type === "toolCall");
    expect(calls).toHaveLength(2);
    if (!calls[0] || !calls[1]) {
      throw new Error("Incomplete tool batch");
    }
    const firstCall = calls[0];
    if (scenario !== "unmarked") {
      state.persistentReasoning?.recordCompaction([result]);
    }
    const results = calls.map((call, i) => ({
      role: "toolResult" as const,
      toolName: scenario === "wrong name" ? "different" : call.name,
      toolCallId:
        scenario === "other result"
          ? "call_other"
          : scenario === "duplicate"
            ? firstCall.id
            : call.id,
      content: [{ type: "text" as const, text: `executed ${i}` }],
      isError: false,
      timestamp: 2,
    }));
    const messages: Context["messages"] = [
      userMessage("checkpoint"),
      {
        ...result,
        model: scenario === "other model" ? "other" : result.model,
        responseId: scenario === "other response" ? "resp_other" : result.responseId,
        content:
          scenario === "changed call"
            ? [{ ...calls[0], arguments: { changed: true } }, calls[1]]
            : calls,
      },
      ...(scenario === "reordered"
        ? results.toReversed()
        : scenario === "missing"
          ? results.slice(1)
          : results),
    ];
    const answer = await send(messages, scenario === "different account" ? "different" : undefined);
    if (scenario !== "committed" && scenario !== "unstored") {
      expect(answer.errorMessage).toContain("Persistent lost the response chain");
      expect(sseState.requests).toHaveLength(1);
      return;
    }
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(2);
    if (scenario === "unstored") {
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]?.input).toMatchObject([
        { role: "user" },
        reasoning,
        ...batch,
        { type: "function_call_output", call_id: "call_cut" },
        { type: "function_call_output", call_id: "call_second" },
      ]);
      return;
    }
    expect(sseState.requests[1]).toMatchObject({
      previous_response_id: "resp_cut",
      reasoning: { experimental: { persistent: { deadline: "24h" } } },
      input: [
        { type: "function_call_output", call_id: "call_cut", output: "executed 0" },
        { type: "function_call_output", call_id: "call_second", output: "executed 1" },
      ],
    });
  });

  it.each([
    { store: false, stored: false },
    { store: true, stored: true },
    { store: true, stored: false },
    { store: true, stored: true, maxTokens: 1024 },
  ])(
    "checks Persistent tool continuation after Fast Auto expires: %o",
    async ({ store, stored, maxTokens }) => {
      const requestModel = { ...astra, id: "gpt-6.3-astra", reasoning: true };
      const call = { ...wireCall("lookup", "lookup"), status: "completed" };
      const timing = [
        {
          type: "reasoning_deadline",
          id: "rd_1",
          deadline: "2026-12-12T12:00:00Z",
          reason: "activated",
        },
        { type: "current_time_reminder", id: "ctr_1", current_time: "2026-12-11T12:00:00Z" },
        { type: "clock_call", id: "cc_1", call_id: "time" },
        { type: "clock_call_output", id: "cco_1", call_id: "time", output: "2026-12-11T12:00:01Z" },
      ];
      sseState.outcomes.push(
        sdkEvents(
          ...timing.flatMap((item, index) => [
            outputItem("added", item, index),
            outputItem("done", item, index),
          ]),
          outputItem("added", { ...call, arguments: "" }, timing.length),
          outputItem("done", call, timing.length),
          completedResponse("resp_lookup", [...timing, call], { store: stored }),
        ),
        sdkUncitedCompletion("resp_answer", "finished"),
      );
      const messages: Context["messages"] = [userMessage("look up the result", 1)];
      const stream = wrapStreamFnWithProviderPromptState({
        streamFn: createOpenAIResponsesTransportStreamFn(),
        state: {},
        persistent: true,
        effectiveContextTokenBudget: 272_000,
      });
      const send = async (overrides: { serviceTier?: "priority"; maxTokens?: number }) => {
        const options = {
          ...overrides,
          apiKey: "synthetic-key",
          transport: "sse",
          reasoningEffort: "high",
          topP: 0.6,
          temperature: 0.3,
          onPayload: (payload: unknown) => {
            return payload && typeof payload === "object" ? { ...payload, store } : payload;
          },
        } satisfies OpenAIResponsesOptions;
        return (
          await stream(requestModel, { messages, tools: [functionTool("lookup")] }, options)
        ).result();
      };
      const first = await send({ serviceTier: "priority" });
      expect(first.errorMessage).toBeUndefined();
      expect(first.stopReason).toBe("toolUse");
      expect(sseState.requests[0]).toHaveProperty("service_tier", "priority");
      const tool = first.content.find((item) => item.type === "toolCall");
      if (!tool) {
        throw new Error(first.errorMessage ?? "Expected a lookup call");
      }
      messages.push(first, {
        role: "toolResult",
        toolCallId: tool.id,
        toolName: tool.name,
        content: [{ type: "text", text: "42" }],
        isError: false,
        timestamp: 2,
      });
      const second = await send({ maxTokens });
      if (maxTokens) {
        expect(second.errorMessage).toContain("Persistent lost the response chain");
        expect(sseState.requests).toHaveLength(1);
        return;
      }
      expect(second.errorMessage).toBeUndefined();
      expect(second.stopReason).toBe("stop");
      expect(sseState.requests).toHaveLength(2);
      expect(sseState.requests[1]).not.toHaveProperty("service_tier");
      for (const request of sseState.requests) {
        expect(request.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } } });
        expect(request.tools).toContainEqual({ type: "clock" });
        expect(request.store).toBe(store);
        expect(request).not.toHaveProperty("temperature");
        expect(request).not.toHaveProperty("top_p");
      }
      const followup = sseState.requests[1];
      const result = { type: "function_call_output", call_id: "call_lookup", output: "42" };
      if (stored) {
        expect(followup).toMatchObject({ previous_response_id: "resp_lookup", input: [result] });
      } else {
        expect(followup).not.toHaveProperty("previous_response_id");
        expect(sseState.requests[0]?.include).toContain("reasoning.encrypted_content");
        expect(followup?.input).toMatchObject([expect.anything(), ...timing, call, result]);
      }
    },
  );

  it("continues after a hosted web search answer with sources through effort and tool turns", async () => {
    const search = completedEvent("resp_search", "searched answer");
    const toolCall = { ...wireCall("lookup", "lookup"), status: "completed" };
    const toolTurn = completedEvent("resp_tool", "");
    sseState.outcomes.push(
      sdkEvents({
        ...search,
        response: {
          ...search.response,
          output: [
            {
              type: "web_search_call",
              id: "ws_1",
              status: "completed",
              action: { type: "search", query: "source" },
            },
            ...search.response.output,
          ],
        },
      }),
      sdkEvents(outputItem("added", { ...toolCall, arguments: "" }), outputItem("done", toolCall), {
        ...toolTurn,
        response: { ...toolTurn.response, output: [toolCall] },
      }),
      sdkCompletion("resp_final", "used lookup result"),
    );
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: true });
    const tools = [functionTool("lookup")];
    const messages: Context["messages"] = [userMessage("first question", 1)];
    const first = await run({ messages, tools }, { onPayload }, astra);
    expect(first.content).toContainEqual(
      expect.objectContaining({
        type: "text",
        text: "searched answer\n\n[source](https://example.test/source)",
      }),
    );
    messages.push(first, userMessage("second question", 2));
    const second = await run({ messages, tools }, { onPayload, reasoningEffort: "high" }, astra);
    expect(second.stopReason).toBe("toolUse");
    const call = second.content.find((block) => block.type === "toolCall");
    if (call?.type !== "toolCall") {
      throw new Error("Expected the lookup tool call");
    }
    messages.push(second, {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: "lookup result" }],
      isError: false,
      timestamp: 3,
    });
    const third = await run({ messages, tools }, { onPayload, reasoningEffort: "high" }, astra);

    expect(third.stopReason).toBe("stop");
    expect(sseState.requests[1]).toMatchObject({
      previous_response_id: "resp_search",
      reasoning: { effort: "low" },
      input: [
        { type: "configuration_update", reasoning: { effort: "high" } },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "second question" }],
        },
      ],
    });
    expect(sseState.requests[2]).toMatchObject({
      previous_response_id: "resp_tool",
      reasoning: { effort: "low" },
      input: [{ type: "function_call_output", call_id: "call_lookup", output: "lookup result" }],
    });
    expect(sseState.requests[2]?.input).toHaveLength(1);
  });

  it("never engages for a custom endpoint without the explicit opt-in, even with store:true forced (the host carries no trust signal on its own)", async () => {
    sseState.outcomes.push(
      sdkCompletion("resp_1", "first answer"),
      sdkCompletion("resp_2", "second answer"),
    );
    const firstUser = userMessage("first question", 1);
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: true });
    const first = await run(
      { messages: [firstUser], tools: [] },
      { onPayload },
      unoptedCustomEndpointModel,
    );
    await run(
      { messages: [firstUser, first, userMessage("second question", 2)], tools: [] },
      { onPayload },
      unoptedCustomEndpointModel,
    );

    expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
    expect(sseState.requests[1]?.input).toHaveLength(3);
  });

  it.each([{ transport: "websocket-cached", reset: "expiry" }] as const)(
    "preserves effort controls through $transport $reset and transcript reload",
    async ({ transport }) => {
      vi.useFakeTimers();
      sseState.outcomes.push(
        sdkCompletion("resp_1", "first answer"),
        sdkCompletion("resp_2", "second answer"),
        sdkCompletion("resp_3", "third answer"),
      );
      const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
      const options = { onPayload, transport };
      const messages: Context["messages"] = [userMessage("first question", 1)];
      const first = await run({ messages }, options, astra);
      messages.push(first, userMessage("second question", 2));
      const second = await run({ messages }, { ...options, reasoningEffort: "high" }, astra);
      messages.push(second, userMessage("third question", 3));
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      const serialized = JSON.stringify(messages);
      const third = await run(
        { messages: JSON.parse(serialized) },
        { ...options, reasoningEffort: "medium" },
        astra,
      );
      expect([first.stopReason, second.stopReason, third.stopReason]).toEqual([
        "stop",
        "stop",
        "stop",
      ]);
      const configuration = { type: "configuration_update", reasoning: { effort: "high" } };
      expect(sseState.requests[1]).toMatchObject({ reasoning: { effort: "low" } });
      expect(sseState.requests[1]?.input).toContainEqual(configuration);
      expect(sseState.requests[2]).toMatchObject({
        reasoning: { effort: "low", summary: "auto" },
        input: [
          { role: "user", content: [{ text: "first question" }] },
          { role: "assistant", content: [{ text: "first answer" }] },
          configuration,
          { role: "user", content: [{ text: "second question" }] },
          { role: "assistant", content: [{ text: "second answer" }] },
          { type: "configuration_update", reasoning: { effort: "medium" } },
          { role: "user", content: [{ text: "third question" }] },
        ],
      });
      expect(sseState.requests[2]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]).toHaveProperty("previous_response_id", "resp_1");
      expect(sseState.requests[2]).toHaveProperty("type", "response.create");
    },
  );

  it("round-trips reasoning state through the SQLite session transcript", async () => {
    configureAiTransportHost({
      ...initialHost,
      plugin: { ...initialHost.plugin, resolveTransportTurnState: () => undefined },
    });
    sseState.outcomes.push(
      sdkCompletion("resp_1", "first answer"),
      sdkCompletion("resp_2", "second answer"),
      sdkCompletion("resp_warm", "third answer"),
      sdkCompletion("resp_reloaded", "third answer"),
    );
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
    const messages: Context["messages"] = [userMessage("first question", 1)];
    messages.push(await run({ messages }, { onPayload }, astra), userMessage("second question", 2));
    messages.push(
      await run({ messages }, { onPayload, reasoningEffort: "high" }, astra),
      userMessage("third question", 3),
    );
    expect(sseState.requests[1]?.input).toContainEqual({
      type: "configuration_update",
      reasoning: { effort: "high" },
    });
    const options = {
      onPayload,
      reasoningEffort: "medium" as const,
      sessionId: "session-1",
    };
    expect((await run({ messages }, options, astra)).stopReason).toBe("stop");
    const expectedRequest = sseState.requests.at(-1);
    expect(expectedRequest).toMatchObject({
      reasoning: { effort: "low" },
    });
    expect(expectedRequest?.input).toEqual([
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({ role: "assistant" }),
      { type: "configuration_update", reasoning: { effort: "high" } },
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({ role: "assistant" }),
      { type: "configuration_update", reasoning: { effort: "medium" } },
      expect.objectContaining({ role: "user" }),
    ]);
    const dir = sessionDirs.make();
    const scope = {
      agentId: "main",
      sessionId: "session-1",
      sessionKey: "agent:main:responses-reasoning",
      storePath: path.join(dir, "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = SessionManager.open(scope, dir);
    for (const message of messages) {
      manager.appendMessage(message);
    }
    cleanupSessionResources();
    const reloaded = SessionManager.open(scope, dir).buildSessionContext().messages;
    expect(reloaded).toEqual(messages);
    const requestMessages = reloaded.map((message) => {
      if (message.role !== "user" && message.role !== "assistant") {
        throw new Error(`Unexpected persisted message role: ${message.role}`);
      }
      return message;
    });
    expect((await run({ messages: requestMessages }, options, astra)).stopReason).toBe("stop");
    expect(sseState.requests.at(-1)).toEqual(expectedRequest);
    expect(sseState.requests.at(-1)).not.toHaveProperty("previous_response_id");
  });

  it.each(["model", "mode", "compacted history", "edited history", "request settings"])(
    "resets durable effort controls after %s changes",
    async (change) => {
      sseState.outcomes.push(
        sdkCompletion("resp_1", "first answer"),
        sdkCompletion("resp_2", "second answer"),
        sdkCompletion("resp_3", "third answer"),
      );
      const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
      let messages: Context["messages"] = [userMessage("first question", 1)];
      const first = await run({ messages }, { onPayload }, astra);
      messages.push(first, userMessage("second question", 2));
      const second = await run({ messages }, { onPayload, reasoningEffort: "high" }, astra);
      messages.push(second, userMessage("third question", 3));
      expect(sseState.requests[1]?.input).toContainEqual({
        type: "configuration_update",
        reasoning: { effort: "high" },
      });
      cleanupSessionResources();
      if (change === "compacted history") {
        messages = [userMessage("compacted summary", 0), ...messages.slice(3)];
      } else if (change === "edited history") {
        messages[0] = userMessage("edited question", 1);
      }
      const serialized = JSON.stringify(messages);
      const third = await run(
        { messages: JSON.parse(serialized) },
        {
          reasoningEffort: "medium",
          onPayload: (payload) => ({
            ...onPayload(payload),
            ...(change === "mode" ? { reasoning: { effort: "medium", mode: "pro" } } : {}),
            ...(change === "request settings" ? { max_output_tokens: 512 } : {}),
          }),
        },
        change === "model" ? model : astra,
      );
      expect(third.stopReason).toBe("stop");
      expect(sseState.requests[2]).toMatchObject({ reasoning: { effort: "medium" } });
      expect(sseState.requests[2]?.input).not.toContainEqual(
        expect.objectContaining({ type: "configuration_update" }),
      );
    },
  );

  it("executes an Astra tool before SSE completes and returns its result once", async () => {
    const toolStarted = createDeferred();
    const releaseTool = createDeferred();
    const responseCompleted = createDeferred();
    const execute = vi.fn(async () => {
      toolStarted.resolve();
      await releaseTool.promise;
      return { content: [{ type: "text" as const, text: "lookup result" }], details: {} };
    });
    sseState.outcomes.push(
      {
        response: new Response(null, { status: 200 }),
        data: (async function* () {
          yield outputItem("added", { ...asyncCall, arguments: "" });
          yield outputItem("done", asyncCall);
          await withTestTimeout(toolStarted.promise, 5000, "Async tool did not start during SSE");
          const completed = completedEvent("resp_async", "independent answer");
          yield outputItem("done", completed.response.output[0], 1);
          responseCompleted.resolve();
          yield {
            ...completed,
            response: { ...completed.response, output: [asyncCall, ...completed.response.output] },
          };
        })(),
      },
      sdkUncitedCompletion("resp_final", "used lookup result"),
    );
    const agent = new Agent({
      initialState: {
        model: astra,
        thinkingLevel: "low",
        tools: [
          { ...functionTool("lookup"), label: "lookup", execute },
          {
            ...functionTool("sessions_yield"),
            label: "sessions_yield",
            async: false,
            execute: vi.fn(),
          },
        ],
      },
      streamFn: createOpenAIResponsesTransportStreamFn(),
      getApiKey: () => "test-key",
      sessionId: "async-agent",
      transport: "sse",
    });
    const prompt = agent.prompt("Start a lookup and explain something independent.");
    try {
      await withTestTimeout(
        responseCompleted.promise,
        5000,
        "SSE did not continue while the tool ran",
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(sseState.requests).toHaveLength(1);
      expect(sseState.requests[0]?.tools).toEqual([
        expect.objectContaining({ name: "lookup", async: true }),
        expect.not.objectContaining({ async: true }),
      ]);
      releaseTool.resolve();
      await prompt;
      expect(sseState.requests).toHaveLength(2);
      expect(execute).toHaveBeenCalledTimes(1);
      const replay = sseState.requests[1]?.input as Array<{
        type: string;
        call_id?: string;
        output?: string;
      }>;
      expect(replay.filter((item) => item.type === "function_call_output")).toEqual([
        { type: "function_call_output", call_id: "call_lookup", output: "lookup result" },
      ]);
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
        content: [expect.objectContaining({ text: "used lookup result" })],
      });
    } finally {
      releaseTool.resolve();
      agent.abort();
      await prompt;
    }
  });

  it("keeps Astra tools synchronous without sessions_yield to collect async results", async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "lookup result" }],
      details: {},
    }));
    const call = { ...wireCall("lookup", "lookup"), status: "completed" };
    const completed = completedEvent("resp_call", "");
    sseState.outcomes.push(
      sdkEvents(outputItem("added", { ...call, arguments: "" }), outputItem("done", call), {
        ...completed,
        response: { ...completed.response, output: [call] },
      }),
      sdkUncitedCompletion("resp_final", "used lookup result"),
    );
    const agent = new Agent({
      initialState: {
        model: astra,
        thinkingLevel: "low",
        tools: [
          { ...functionTool("lookup"), label: "lookup", execute },
          { ...functionTool("plugins"), label: "plugins", async: false, execute: vi.fn() },
        ],
      },
      streamFn: createOpenAIResponsesTransportStreamFn(),
      getApiKey: () => "test-key",
      sessionId: "sync-agent",
      transport: "sse",
    });
    await agent.prompt("Look it up and report.");
    expect(sseState.requests[0]?.tools).not.toContainEqual(
      expect.objectContaining({ async: true }),
    );
    expect(sseState.requests).toHaveLength(2);
    const replay = sseState.requests[1]?.input as Array<{ type: string }>;
    expect(replay.filter((item) => item.type === "function_call_output")).toEqual([
      { type: "function_call_output", call_id: "call_lookup", output: "lookup result" },
    ]);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [expect.objectContaining({ text: "used lookup result" })],
    });
  });

  it.each([
    { name: "code mode", requestModel: astra, enabled: true, codeMode: true, expected: false },
    {
      name: "API multi-agent",
      requestModel: astra,
      enabled: true,
      multiAgent: true,
      expected: false,
    },
  ])(
    "gates async advertisement and normalized calls for $name",
    async ({ requestModel, enabled, codeMode, multiAgent, expected }) => {
      const completed = completedEvent("resp_call", "");
      sseState.outcomes.push(
        sdkEvents(
          outputItem("added", { ...asyncCall, arguments: "" }),
          outputItem("done", asyncCall),
          { ...completed, response: { ...completed.response, output: [asyncCall] } },
        ),
      );
      const result = await run(
        { messages: [userMessage("call", 1)], tools: [functionTool("exec"), functionTool("wait")] },
        {
          asyncToolExecution: enabled,
          openclawCodeModeToolSurface: codeMode,
          onPayload: (payload) => ({
            ...payload,
            ...(multiAgent ? { multi_agent: { enabled: true } } : {}),
          }),
        },
        requestModel,
      );
      expect(result.stopReason).toBe("toolUse");
      const tools = sseState.requests[0]?.tools as Array<{ async?: boolean }>;
      expect(tools.every((tool) => tool.async === (expected ? true : undefined))).toBe(true);
      expect(result.content.find((item) => item.type === "toolCall")?.async).toBe(
        expected ? true : undefined,
      );
    },
  );

  it("keeps the session's sessions_yield synchronous so a yield pauses the response", async () => {
    sseState.outcomes.push(sdkCompletion("resp_wait", "waiting"));
    const sessionTools = toToolDefinitions([
      createSessionsYieldTool({ sessionId: "session" }),
      {
        ...functionTool("exec"),
        label: "exec",
        execute: async () => ({ content: [], details: {} }),
      },
    ]).map((definition) => wrapToolDefinition(definition));
    await run(
      { messages: [userMessage("wait", 1)], tools: sessionTools },
      { asyncToolExecution: true, onPayload: (payload) => payload },
      astra,
    );
    expect(sseState.requests[0]?.tools).toEqual([
      expect.objectContaining({ name: "exec", async: true }),
      expect.objectContaining({ name: "sessions_yield" }),
    ]);
    expect(sseState.requests[0]?.tools).not.toContainEqual(
      expect.objectContaining({ name: "sessions_yield", async: true }),
    );
  });

  it.each<{ rejection: string; error: { code: string; param?: string; status: number } }>([
    {
      rejection:
        "Previous response cannot be used for this organization due to Zero Data Retention.",
      error: { code: "unsupported_parameter", param: "previous_response_id", status: 400 },
    },
  ])(
    "recovers a continuation rejected with $error.code using full history",
    async ({ rejection, error }) => {
      sseState.outcomes.push(
        sdkCompletion("resp_1", "first answer"),
        Object.assign(new Error(`400 ${rejection}`), error),
        sdkCompletion("resp_2", "second answer"),
        sdkCompletion("resp_3", "third answer"),
      );
      const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: true });
      const firstUser = userMessage("first question", 1);
      const first = await run({ messages: [firstUser], tools: [] }, { onPayload });
      const secondContext = {
        messages: [firstUser, first, userMessage("second question", 2)],
        tools: [],
      };
      const second = await run(secondContext, { onPayload });
      expect(second.stopReason).toBe("stop");
      await run(
        {
          messages: [...secondContext.messages, second, userMessage("third question", 3)],
          tools: [],
        },
        { onPayload },
      );

      expect(sseState.requests).toHaveLength(4);
      expect(sseState.requests[1]).toMatchObject({ previous_response_id: "resp_1" });
      expect(sseState.requests[1]?.input).toHaveLength(1);
      expect(sseState.requests[2]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[2]?.input).toHaveLength(3);
      expect(sseState.requests[3]).toMatchObject({ previous_response_id: "resp_2" });
      expect(sseState.requests[3]?.input).toHaveLength(1);
    },
  );

  it.each([
    "continuation error without previous_response_id",
    "post-dispatch stream rejection",
    "abort",
  ])("does not commit after %s", async (failure) => {
    const controller = new AbortController();
    if (failure === "continuation error without previous_response_id") {
      sseState.outcomes.push(
        Object.assign(new Error("previous response not found"), {
          code: "previous_response_not_found",
          status: 400,
        }),
      );
    } else if (failure === "post-dispatch stream rejection") {
      sseState.outcomes.push(
        sdkEvents({
          type: "error",
          code: "previous_response_not_found",
          message: "previous response not found after stream acceptance",
        }),
      );
    } else {
      sseState.outcomes.push({
        data: (async function* () {
          controller.abort();
          yield completedEvent("resp_aborted", "ignored");
        })(),
        response: new Response(null, { status: 200 }),
      });
    }
    sseState.outcomes.push(sdkCompletion("resp_next", "next answer"));
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: true });
    const sessionId = `session-${failure}`;
    await run(
      { messages: [userMessage("first", 1)], tools: [] },
      {
        onPayload,
        sessionId,
        signal: failure === "abort" ? controller.signal : undefined,
      },
    );
    await run({ messages: [userMessage("next", 2)], tools: [] }, { onPayload, sessionId });

    expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
  });
});
