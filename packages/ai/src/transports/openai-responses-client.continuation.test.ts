import { Hash } from "node:crypto";
import path from "node:path";
import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import { restoreSplitResponses } from "../../../../src/plugin-sdk/provider-stream-shared.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
} from "../../../../src/shared/immutable-data.js";
import { useSessionStoreTempDirs } from "../../../../src/test-utils/session-state-cleanup.js";
import { createDeferred, withTestTimeout } from "../../../../test/helpers/promise.js";
import { Agent } from "../../../agent-core/src/agent.js";
import {
  LEGACY_MISSING_TOOL_RESULT_TEXT,
  makeMissingToolResult,
  STOPPED_RUN_TOOL_RESULT_TEXT,
} from "../../../agent-core/src/harness/session/tool-result-pairing.js";
import { PROVIDER_STATE_SCOPE } from "../provider-types.js";
import { claimConversationProviderState, cleanupSessionResources } from "../session-resources.js";
import { encodeTextSignatureV1 } from "../utils/text-signature.js";
import { requestBody } from "./openai-responses-prompt-observer.test-support.js";
import type { SdkResponse } from "./openai-responses-sdk.test-support.js";
import {
  completedResponse,
  outputItem,
  userMessage,
  wireCall,
  wireMessage,
} from "./openai-stream-cases.test-support.js";
import { buildProviderReplayContext } from "./provider-replay-context.js";

const sseState = vi.hoisted(() => ({
  clientHeaders: [] as Array<Record<string, string>>,
  outcomes: [] as Array<Error | SdkResponse>,
  requests: [] as Array<Record<string, unknown>>,
  requestBodies: [] as Uint8Array<ArrayBuffer>[],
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
    sendRaw(request: string) {
      this.send(JSON.parse(request));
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
import { isPromptCachePrewarmRefusal } from "./anthropic-prewarm.js";
import { createOpenAIResponsesTransportStreamFn } from "./openai-responses-client.js";
import * as responsesContinuation from "./openai-responses-continuation.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
import {
  preserveCompactedTransition,
  responsesInputFingerprint,
} from "./openai-responses-input-replay.js";
import * as responsesJsonProjection from "./openai-responses-json-projection.js";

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

function sdkRateLimited(responseId: string): SdkResponse {
  return sdkEvents(
    { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
    {
      type: "response.failed",
      response: {
        id: responseId,
        status: "failed",
        output: [],
        error: { code: "rate_limit_exceeded", message: "Rate limit reached. Try again in 1s." },
      },
    },
  );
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
    cacheRetentionDefault?: "none" | "short" | "long";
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
    cacheRetentionDefault: options.cacheRetentionDefault,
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
    sseState.requestBodies.length = 0;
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
    vi.unstubAllEnvs();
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

  it("only fingerprints once when a cold SSE turn keeps its saved effort", async () => {
    sseState.outcomes.push(
      sdkUncitedCompletion("resp_cold_1", "first answer"),
      sdkUncitedCompletion("resp_cold_2", "second answer"),
    );
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
    const history = "first question ".repeat(2048);
    const firstUser = userMessage(history, 1);
    configureAiTransportHost({ ...getAiTransportHost(), requiresManagedTransport: () => true });
    const first = await run({ messages: [firstUser] }, { onPayload }, astra);
    expect(first).toHaveProperty("openclawResponsesInputReplay.reasoning.prefixHash");
    cleanupSessionResources();
    configureAiTransportHost({ ...getAiTransportHost(), requiresManagedTransport: () => false });
    const hashUpdate = vi.spyOn(Hash.prototype, "update");
    try {
      const result = await run(
        { messages: [firstUser, first, userMessage("second question", 2)] },
        { onPayload },
        astra,
      );
      expect(result.stopReason).toBe("stop");
      expect(
        hashUpdate.mock.calls.filter(
          ([value]) => typeof value === "string" && value.includes(history),
        ),
      ).toHaveLength(1);
      expect(result).toHaveProperty("openclawResponsesInputReplay.reasoning.prefixHash");
      expect(sseState.requests[1]?.input).toHaveLength(3);
    } finally {
      hashUpdate.mockRestore();
    }
  });

  it("skips history comparison for an unchanged effort on unstored SSE", async () => {
    sseState.outcomes.push(
      sdkUncitedCompletion("resp_unstored_1", "first answer"),
      sdkUncitedCompletion("resp_unstored_2", "second answer"),
    );
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
    const firstUser = userMessage("first question", 1);
    const first = await run({ messages: [firstUser] }, { onPayload }, astra);
    const project = vi.spyOn(responsesJsonProjection, "projectJsonPair");
    try {
      const result = await run(
        { messages: [firstUser, first, userMessage("second question", 2)] },
        { onPayload },
        astra,
      );
      expect(result.stopReason).toBe("stop");
      expect(project).not.toHaveBeenCalled();
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(sseState.requests[1]?.input).toHaveLength(3);
    } finally {
      project.mockRestore();
    }
  });

  it("hashes only the new input tail of an unstored request after a mutable payload hook", async () => {
    configureAiTransportHost({
      ...getAiTransportHost(),
      immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData },
    });
    const text = "x".repeat(2 * 1024 * 1024);
    const firstAnswer = "first answer ".repeat(512);
    const messages = [freezeJsonSnapshot(userMessage(text, 1))];
    const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
    sseState.outcomes.push(
      sdkUncitedCompletion("resp_prefix_1", firstAnswer),
      sdkUncitedCompletion("resp_prefix_2", "second answer"),
    );
    const first = await run({ messages }, { onPayload }, astra);
    const stringify = vi.spyOn(JSON, "stringify");
    let second: AssistantMessage;
    try {
      second = await run(
        {
          messages: [
            ...messages,
            freezeJsonSnapshot(first),
            freezeJsonSnapshot(userMessage("second question", 2)),
          ],
        },
        { onPayload },
        astra,
      );
      const oldBytes = stringify.mock.calls.reduce(
        (bytes, [value]) =>
          bytes + (value === text || value === firstAnswer ? Buffer.byteLength(value) : 0),
        0,
      );
      expect(oldBytes).toBe(0);
    } finally {
      stringify.mockRestore();
    }
    const request = sseState.requests[1] as responsesContinuation.ResponsesContinuationRequest;
    const terminal = completedEvent("resp_prefix_2", "second answer").response.output;
    expect(second).toHaveProperty(
      "openclawResponsesInputReplay.reasoning.prefixHash",
      responsesContinuation.responsesContinuationPrefixFingerprint(request.input ?? [], terminal),
    );
    expect(request.input).toHaveProperty("0.content.0.text", text);
  });

  it.each([
    { cacheRetentionDefault: "none", env: undefined, expected: "none" },
    { cacheRetentionDefault: "long", env: undefined, expected: "long" },
    { cacheRetentionDefault: "none", env: "long", expected: "long" },
  ] as const)(
    "retains $expected for default $cacheRetentionDefault and env $env across stored HTTP continuations",
    async ({ cacheRetentionDefault, env, expected }) => {
      vi.stubEnv("OPENCLAW_CACHE_RETENTION", env);
      const requestModel = { ...model, compat: { sendSessionIdHeader: true } };
      const firstUser = userMessage("first question", 1);
      const streamFn = createOpenAIResponsesTransportStreamFn();
      const options = {
        apiKey: "test-key",
        sessionId: "default-continuation",
        [PROVIDER_STATE_SCOPE]: claimConversationProviderState("default-continuation"),
        transport: "sse" as const,
        cacheRetentionDefault,
        onPayload: (payload: unknown) => ({ ...(payload as Record<string, unknown>), store: true }),
      };
      sseState.outcomes.push(
        sdkCompletion("resp_default_1", "first answer"),
        sdkCompletion("resp_default_2", "second answer"),
      );
      const first = await (
        await streamFn(requestModel, { messages: [firstUser] }, options)
      ).result();
      const second = await (
        await streamFn(
          requestModel,
          { messages: [firstUser, first, userMessage("next", 2)] },
          options,
        )
      ).result();
      expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
      expect(sseState.requests[1]?.previous_response_id).toBe("resp_default_1");
      for (const request of sseState.requests) {
        expect(request.prompt_cache_key).toBe(
          expected === "none" ? undefined : "default-continuation",
        );
        expect(request.prompt_cache_options).toEqual(
          expected === "long" ? { ttl: "30m" } : undefined,
        );
      }
      expect(sseState.clientHeaders.map((headers) => headers.session_id)).toEqual(
        expected === "none"
          ? [undefined, undefined]
          : ["default-continuation", "default-continuation"],
      );
      expect(options).not.toHaveProperty("cacheRetention");
    },
  );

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

  it("does not read dialogue content to guard timing across a payload hook", () => {
    const content = vi.fn(() => "question");
    const message = {
      role: "user",
      get content() {
        return content();
      },
    };
    const reminder = { type: "current_time_reminder", id: "ctr", current_time: "12:00" };
    const payload = { input: [message, reminder] };
    const validate = preserveCompactedTransition(payload, "hook");
    expect(validate(payload)).toBe(payload);
    reminder.current_time = "13:00";
    expect(() => validate(payload)).toThrow("Persistent lost the response chain");
    expect(content).not.toHaveBeenCalled();
  });

  it.each([
    "archived",
    "two checkpoints",
    "two checkpoints across tasks",
    "already retained",
    "other model",
    "other session",
    "completed",
    "no deadline",
    "fixed reply before return",
    "fixed reply with nonterminal final item",
    "fixed reply with terminal final item",
    "fixed reply made nonterminal by adapter",
    "fixed reply removed from request",
    "fixed reply truncated",
    "fixed reply followed by truncation",
    "fixed reply with late reminder",
    "fixed reply with developer preface",
    "fixed reply with final policy preface",
    "fixed reply with final policy redacting user",
    "fixed reply with final policy redacting assistant",
    "fixed reply with final policy redacting ambiguous assistant",
    "fixed reply with final policy copying truncated text",
    "fixed reply with final policy changing assistant identity",
    "fixed reply with earlier assistant text redacted",
    "fixed reply with unstored tool commentary",
    "fixed reply with final policy redacting before unstored tool commentary",
    "fixed reply with final policy reordering users",
    "fixed reply with early hook reordering users",
    "fixed reply with early hook redacting user",
    "fixed reply with final policy redacting image",
    "fixed reply with final policy moving activation",
    "fixed reply with final policy restoring reminder",
    "fixed reply duplicated by hook",
    "fixed reply with extra trailing dialogue",
    "fixed reply rebuilt without trailing commentary",
    "fixed reply with copied payload",
    "fixed reply with second reminder moved",
    "fixed reply with unrelated reminder",
    "fixed reply with overridden reasoning",
    "fixed reply replaced in place",
    "fixed reply removed by adapter",
    "fixed reply rebuilt unchanged",
    "fixed reply edited by adapter",
    "fixed reply with different response identity",
    "fixed reply with changed timing identity",
    "fixed reply truncated by adapter",
    "fixed reply reordered after user",
    "other turn",
    "yield and failed wakes",
    "wrong yield result",
    "unmarked yield",
    "unknown custom",
    "partial error",
    "new input after yield",
  ])("replays only the same compacted Persistent deadline: %s", async (scenario) => {
    const requestModel: Model = {
      ...astra,
      id: "gpt-6.3-astra",
      input:
        scenario === "fixed reply with final policy redacting image"
          ? ["text", "image"]
          : astra.input,
    };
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
    const original = assistant(
      "original",
      scenario !== "no deadline" && !scenario.startsWith("fixed reply"),
    );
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
    const host = getAiTransportHost();
    const convert = vi.fn(host.transformTransportMessages);
    configureAiTransportHost({ ...host, transformTransportMessages: convert });
    if (scenario.startsWith("fixed reply")) {
      const { openclawResponsesInputReplay: _timing, ...fixed } = last;
      const redactsAmbiguous =
        scenario === "fixed reply with final policy redacting ambiguous assistant" ||
        scenario === "fixed reply with final policy copying truncated text";
      if (scenario === "fixed reply with earlier assistant text redacted" || redactsAmbiguous) {
        messages.push({
          ...fixed,
          responseId: "partial",
          stopReason: "length",
          content: [{ type: "text", text: "Earlier partial reply.", textSignature: "msg_partial" }],
        });
      }
      if (scenario === "fixed reply removed from request") {
        messages.push({
          ...fixed,
          responseId: "truncated",
          stopReason: "length",
          content: [{ type: "text", text: "Fixed-effort reply." }],
        });
      }
      const markedFinal = scenario.endsWith(" final item");
      const textSignature = markedFinal
        ? encodeTextSignatureV1("msg_fixed", "final_answer")
        : redactsAmbiguous || scenario === "fixed reply with different response identity"
          ? "msg_fixed"
          : undefined;
      messages.push({
        ...fixed,
        responseId: "fixed",
        stopReason: scenario === "fixed reply truncated" ? "length" : "stop",
        ...(markedFinal ? { endTurn: scenario === "fixed reply with terminal final item" } : {}),
        content: [
          {
            type: "text",
            text: "Fixed-effort reply.",
            ...(textSignature ? { textSignature } : {}),
          },
        ],
      });
      if (scenario === "fixed reply followed by truncation") {
        messages.push(userMessage("another question"), {
          ...fixed,
          responseId: "later",
          stopReason: "length",
          content: [{ type: "text", text: "Partial answer." }],
        });
      }
    }
    const image = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const redactedImage = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAUwAOw==";
    messages.push(
      scenario === "fixed reply with final policy redacting image"
        ? {
            ...userMessage("continue"),
            content: [
              { type: "text", text: "continue" },
              { type: "image", mimeType: "image/gif", data: image },
            ],
          }
        : userMessage("continue"),
    );
    if (scenario === "fixed reply rebuilt without trailing commentary") {
      const { openclawResponsesInputReplay: _timing, ...commentary } = last;
      messages.push({
        ...commentary,
        responseId: "progress",
        content: [
          {
            type: "text",
            text: "Looking that up.",
            textSignature: encodeTextSignatureV1("msg_progress", "commentary"),
          },
        ],
      });
    }
    if (scenario === "fixed reply with late reminder") {
      messages.push({ ...first, responseId: "later" });
    } else if (scenario === "fixed reply reordered after user") {
      const deferred = {
        ...last,
        responseId: "fixed",
        stopReason: "length" as const,
        openclawResponsesInputReplay: {
          afterResponseId: "two",
          before: [
            responsesInputFingerprint({
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "continue" }],
            }),
          ],
          after: [],
        },
      };
      messages.push(deferred);
    }
    const unstoredTool = scenario.endsWith("unstored tool commentary");
    if (unstoredTool) {
      const output = [
        { ...deadline, id: "rd_new" },
        { ...wireMessage("msg_progress", "Looking that up."), phase: "commentary" },
        wireCall("fresh", "lookup"),
      ];
      sseState.outcomes.push(
        sdkEvents(
          ...output.map((item, index) => outputItem("done", item, index)),
          completedResponse("resp_lookup", output, { store: false }),
        ),
      );
    }
    sseState.outcomes.push(sdkUncitedCompletion("resp_new", "ack"));
    const native = createOpenAIResponsesTransportStreamFn();
    const transport = vi.fn<typeof native>((targetModel, context, options) => {
      if (scenario === "fixed reply rebuilt without trailing commentary") {
        context.messages = context.messages.filter(
          (item) => item.role !== "assistant" || item.responseId !== "progress",
        );
      }
      if (scenario === "fixed reply removed by adapter") {
        context.messages = context.messages.filter(
          (message) => message.role !== "assistant" || message.responseId !== "fixed",
        );
      }
      if (scenario === "fixed reply with changed timing identity") {
        context.messages = context.messages.map((item) =>
          item.role === "assistant" && item.responseId === "two"
            ? {
                ...last,
                openclawResponsesInputReplay: {
                  ...last.openclawResponsesInputReplay,
                  timing: {
                    ...last.openclawResponsesInputReplay.timing,
                    items: [
                      {
                        index: 0,
                        item: {
                          type: "current_time_reminder",
                          id: "ctr_rebuilt",
                          current_time: "2026-12-07T14:01:00Z",
                        },
                      },
                    ],
                  },
                },
              }
            : item,
        );
      }
      const fixed = context.messages.findLast(
        (item) => item.role === "assistant" && item.responseId === "fixed",
      );
      if (fixed?.role === "assistant") {
        if (scenario === "fixed reply made nonterminal by adapter") {
          fixed.endTurn = false;
        }
        if (scenario === "fixed reply truncated by adapter") {
          fixed.stopReason = "length";
        }
        if (scenario === "fixed reply rebuilt unchanged") {
          fixed.timestamp++;
        }
        if (scenario === "fixed reply edited by adapter") {
          fixed.content = [{ type: "text", text: "Edited answer." }];
        }
        if (scenario === "fixed reply with different response identity") {
          fixed.responseId = "another-response";
        }
      }
      return native(targetModel, context, options);
    });
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: transport,
      state: {},
      persistent: true,
      readBranch: () => branch,
      effectiveContextTokenBudget: 272000,
      transformPayload: scenario.startsWith("fixed reply with final policy")
        ? async (payload) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected final Responses input");
            }
            const index = payload.input.findIndex((item) => item.type === "configuration_update");
            expect(index).toBeGreaterThanOrEqual(0);
            if (scenario === "fixed reply with final policy moving activation") {
              payload.input.push(...payload.input.splice(index, 1));
            } else if (scenario === "fixed reply with final policy reordering users") {
              const previous = payload.input.findLastIndex(
                (item, i) => i < index && item.role === "user",
              );
              const current = payload.input.findIndex(
                (item, i) => i > index && item.role === "user",
              );
              expect(previous).toBeGreaterThanOrEqual(0);
              expect(current).toBeGreaterThan(index);
              [payload.input[current], payload.input[previous]] = [
                payload.input[previous],
                payload.input[current],
              ];
            } else if (unstoredTool) {
              const fixed = payload.input
                .slice(0, index)
                .findLast((item) => item.role === "assistant");
              expect(fixed.content[0].text).toBe("Fixed-effort reply.");
              fixed.content[0].text = "Redacted answer";
            } else if (scenario === "fixed reply with final policy restoring reminder") {
              payload.input.push({
                type: "current_time_reminder",
                id: "ctr_two",
                current_time: "2026-12-07T14:01:00Z",
              });
            } else if (scenario === "fixed reply with final policy changing assistant identity") {
              const reply = payload.input.findLast((item) => item.role === "assistant");
              reply.id = "msg_replacement";
            } else if (scenario === "fixed reply with final policy redacting ambiguous assistant") {
              for (const reply of payload.input.filter((item) => item.role === "assistant")) {
                reply.content[0].text = "Redacted answer";
              }
            } else if (
              scenario === "fixed reply with final policy redacting assistant" ||
              scenario === "fixed reply with final policy copying truncated text"
            ) {
              const reply = payload.input.findLast((item) => item.role === "assistant");
              reply.content[0].text =
                scenario === "fixed reply with final policy copying truncated text"
                  ? "Earlier partial reply."
                  : "Redacted answer";
            } else if (scenario === "fixed reply with final policy redacting image") {
              const lastUser = payload.input.findLast((item) => item.role === "user");
              const part = lastUser.content.find(
                (block: { type: string }) => block.type === "input_image",
              );
              expect(part.image_url).toBe("data:image/gif;base64," + image);
              part.image_url = redactedImage;
            } else if (scenario === "fixed reply with final policy redacting user") {
              const lastUser = payload.input.findLast((item) => item.role === "user");
              lastUser.content = [{ type: "input_text", text: "Redacted question" }];
            } else {
              payload.input.unshift({ role: "developer", content: "Use metric units." });
            }
            return payload;
          }
        : undefined,
      finalizePayload:
        scenario === "fixed reply removed from request"
          ? (payload) => {
              if (Array.isArray(payload.input)) {
                const lastAssistant = payload.input.findLastIndex(
                  (item) => item.role === "assistant",
                );
                payload.input = payload.input.filter((_, index) => index !== lastAssistant);
              }
            }
          : undefined,
    });
    const options = {
      apiKey: "synthetic-key",
      sessionId: "session-1",
      [PROVIDER_STATE_SCOPE]: claimConversationProviderState("session-1"),
      onPayload: (() => {
        if (scenario.startsWith("fixed reply with early hook")) {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            const current = payload.input.findLastIndex((item) => item.role === "user");
            const previous = payload.input.findLastIndex(
              (item, i) => i < current && item.role === "user",
            );
            expect(payload.input[current].content[0].text).toBe("continue");
            expect(payload.input[previous].content[0].text).toBe("follow-up");
            if (scenario === "fixed reply with early hook redacting user") {
              payload.input[current].content[0].text = "Redacted question";
            } else {
              [payload.input[current], payload.input[previous]] = [
                payload.input[previous],
                payload.input[current],
              ];
            }
          };
        }
        if (scenario === "fixed reply with earlier assistant text redacted") {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            const earlier = payload.input.find(
              (item) =>
                item.role === "assistant" && item.content[0]?.text === "Earlier partial reply.",
            );
            earlier.content[0].text = "Redacted partial reply";
          };
        }
        if (scenario === "fixed reply with developer preface") {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            return {
              ...payload,
              input: [{ role: "developer", content: "Use metric units." }, ...payload.input],
            };
          };
        }
        if (scenario === "fixed reply with copied payload") {
          return (payload: unknown): unknown => {
            const serialized = JSON.stringify(payload);
            return JSON.parse(serialized);
          };
        }
        if (scenario === "fixed reply with overridden reasoning") {
          return (payload: unknown) => {
            if (!isRecord(payload)) {
              throw new Error("Expected Responses request");
            }
            return { ...payload, reasoning: { effort: "low", summary: "auto" } };
          };
        }
        if (scenario === "fixed reply with extra trailing dialogue") {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            return {
              ...payload,
              input: [...payload.input, wireMessage("msg_note", "Local note.")],
            };
          };
        }
        if (scenario === "fixed reply with unrelated reminder") {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            return {
              ...payload,
              input: [
                ...payload.input,
                {
                  type: "current_time_reminder",
                  id: "ctr_unrelated",
                  current_time: deadline.deadline,
                },
              ],
            };
          };
        }
        if (
          scenario === "fixed reply with second reminder moved" ||
          scenario === "fixed reply duplicated by hook" ||
          scenario === "fixed reply replaced in place"
        ) {
          return (payload: unknown) => {
            if (!isRecord(payload) || !Array.isArray(payload.input)) {
              throw new Error("Expected Responses input");
            }
            if (scenario === "fixed reply with second reminder moved") {
              const index = payload.input.findIndex((item) => item.id === "ctr_two");
              expect(index).toBeGreaterThanOrEqual(0);
              payload.input.push(...payload.input.splice(index, 1));
            } else {
              const index = payload.input.findLastIndex((item) => item.role === "assistant");
              const reply = payload.input[index];
              if (scenario === "fixed reply duplicated by hook") {
                payload.input.splice(index, 0, structuredClone(reply));
              } else {
                reply.content[0].text = "Different reply.";
              }
            }
          };
        }
        return undefined;
      })(),
    };
    if (unstoredTool) {
      const execute = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "found" }],
        details: {},
      }));
      const agent = new Agent({
        initialState: {
          model: requestModel,
          thinkingLevel: "high",
          messages,
          tools: [{ ...functionTool("lookup"), label: "Lookup", execute }],
        },
        streamFn: stream,
        getApiKey: () => "synthetic-key",
        sessionId: "session-1",
        transport: "sse",
      });
      await agent.continue();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
      expect(sseState.requests).toHaveLength(2);
      const encoded = await Promise.all(
        sseState.requestBodies.map((body) => requestBody({ body })),
      );
      expect(encoded).toHaveLength(2);
      const replay = encoded[1]?.input;
      if (!Array.isArray(replay)) {
        throw new Error("Expected a full replay");
      }
      if (scenario.startsWith("fixed reply with final policy")) {
        expect(sseState.requests[0]?.input).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            content: [expect.objectContaining({ text: "Fixed-effort reply." })],
          }),
        );
        for (const request of encoded) {
          expect(request.input).toContainEqual(
            expect.objectContaining({
              role: "assistant",
              content: [expect.objectContaining({ text: "Redacted answer" })],
            }),
          );
        }
      }
      expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
      expect(replay.slice(-4)).toMatchObject([
        { type: "reasoning_deadline", id: "rd_new" },
        { role: "assistant", phase: "commentary", id: "msg_progress" },
        { type: "function_call", call_id: "call_fresh" },
        { type: "function_call_output", call_id: "call_fresh", output: "found" },
      ]);
      expect(replay.filter((item) => item.type === "configuration_update")).toHaveLength(1);
      return;
    }
    const send = async () =>
      (await stream(requestModel, { messages, tools: [functionTool("lookup")] }, options)).result();
    const reopens = [
      "two checkpoints across tasks",
      "completed",
      "no deadline",
      "fixed reply with nonterminal final item",
      "fixed reply truncated",
      "other turn",
      "wrong yield result",
      "unmarked yield",
      "unknown custom",
      "partial error",
      "new input after yield",
    ].includes(scenario);
    const succeeds = [
      "archived",
      "two checkpoints",
      "already retained",
      "yield and failed wakes",
      "fixed reply before return",
      "fixed reply with terminal final item",
      "fixed reply rebuilt unchanged",
      "fixed reply with final policy redacting user",
      "fixed reply with final policy redacting assistant",
      "fixed reply with final policy redacting image",
      "fixed reply with early hook redacting user",
      "fixed reply with earlier assistant text redacted",
      "fixed reply with final policy preface",
      "fixed reply with developer preface",
      "fixed reply with copied payload",
      "fixed reply with overridden reasoning",
      "fixed reply followed by truncation",
    ].includes(scenario);
    if (!succeeds && !reopens) {
      if (
        scenario === "fixed reply with final policy restoring reminder" ||
        scenario === "fixed reply with final policy moving activation" ||
        scenario === "fixed reply with final policy reordering users" ||
        scenario === "fixed reply with early hook reordering users" ||
        scenario === "fixed reply with final policy redacting ambiguous assistant" ||
        scenario === "fixed reply with final policy copying truncated text" ||
        scenario === "fixed reply with final policy changing assistant identity" ||
        scenario === "fixed reply replaced in place" ||
        scenario === "fixed reply duplicated by hook" ||
        scenario === "fixed reply with extra trailing dialogue" ||
        scenario === "fixed reply rebuilt without trailing commentary" ||
        scenario === "fixed reply with second reminder moved" ||
        scenario === "fixed reply with unrelated reminder" ||
        scenario === "fixed reply removed from request" ||
        scenario === "fixed reply removed by adapter" ||
        scenario === "fixed reply edited by adapter" ||
        scenario === "fixed reply made nonterminal by adapter" ||
        scenario === "fixed reply with different response identity" ||
        scenario === "fixed reply with changed timing identity" ||
        scenario === "fixed reply truncated by adapter"
      ) {
        const rejected = await send();
        expect(rejected.stopReason).toBe("error");
        expect(rejected.errorMessage).toContain("Persistent lost the response chain");
      } else {
        await expect(send()).rejects.toThrow("Persistent lost the response chain");
        expect(transport).not.toHaveBeenCalled();
      }
      expect(sseState.requests).toHaveLength(0);
      return;
    }
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(1);
    expect(sseState.requestBodies).toHaveLength(1);
    const body = await requestBody({ body: sseState.requestBodies[0] });
    const input = body.input;
    if (!Array.isArray(input)) {
      throw new Error("Expected full history");
    }
    if (scenario === "fixed reply with terminal final item") {
      expect(input.at(-3)).toMatchObject({ role: "assistant", phase: "final_answer" });
    }
    if (scenario === "fixed reply with overridden reasoning") {
      expect(body).not.toHaveProperty("reasoning");
      expect(input.filter((item) => item.type === "configuration_update")).toMatchObject([
        { reasoning: { experimental: { persistent: { deadline: "24h" } } } },
      ]);
    }
    expect(convert).toHaveBeenCalledTimes(scenario === "fixed reply rebuilt unchanged" ? 2 : 1);
    if (scenario === "fixed reply with earlier assistant text redacted") {
      expect(input.at(-4)).toMatchObject({
        role: "assistant",
        content: [{ text: "Redacted partial reply" }],
      });
    }
    if (scenario === "fixed reply with final policy redacting assistant") {
      expect(input.at(-3)).toMatchObject({
        role: "assistant",
        content: [{ text: "Redacted answer" }],
      });
    }
    if (scenario === "fixed reply with final policy redacting image") {
      expect(input.at(-1)).toMatchObject({
        role: "user",
        content: [
          { type: "input_text", text: "continue" },
          { type: "input_image", image_url: redactedImage },
        ],
      });
    }
    if (
      scenario === "fixed reply with final policy redacting user" ||
      scenario === "fixed reply with early hook redacting user"
    ) {
      expect(input.at(-1)).toMatchObject({
        role: "user",
        content: [{ text: "Redacted question" }],
      });
    }
    if (
      scenario === "fixed reply with developer preface" ||
      scenario === "fixed reply with final policy preface"
    ) {
      expect(input[0]).toMatchObject({ role: "developer", content: "Use metric units." });
    }
    if (scenario.startsWith("fixed reply")) {
      expect(input.slice(-3)).toMatchObject([
        { role: "assistant" },
        { type: "configuration_update" },
        { role: "user" },
      ]);
      expect(input.filter((item) => item.type === "configuration_update")).toHaveLength(1);
      expect(
        input.filter((item) => ["reasoning_deadline", "current_time_reminder"].includes(item.type)),
      ).toEqual([]);
      expect(
        input.filter((item) => item.type === "function_call_output").map((item) => item.call_id),
      ).toEqual(["call_one", "call_two"]);
      return;
    }
    if (reopens) {
      expect(
        input.filter((item) => "type" in item && /_(update|deadline|reminder)$/.test(item.type)),
      ).toEqual([input.at(-2)]);
      expect(input.slice(-2)).toMatchObject([
        { type: "configuration_update" },
        { role: "user", content: [{ text: "continue" }] },
      ]);
      return;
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

  describe("compacted Persistent chat whose first kept reply lost its deadline", () => {
    const requestModel: Model = { ...astra, id: "gpt-6.3-astra", reasoning: true };
    const usage = {
      input: 10,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 11,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const deadline = {
      type: "reasoning_deadline",
      id: "rd_old",
      deadline: "2026-12-08T14:00:00Z",
      reason: "turn_start",
    };
    type StoredReply = AssistantMessage & { openclawResponsesInputReplay?: unknown };
    const reply = (id: string, withDeadline = false): StoredReply => ({
      role: "assistant",
      responseId: id,
      provider: requestModel.provider,
      api: requestModel.api,
      model: requestModel.id,
      stopReason: "toolUse",
      timestamp: 1,
      usage,
      content: [{ type: "toolCall", id: `call_${id}`, name: "lookup", arguments: {} }],
      openclawResponsesInputReplay: {
        timing: {
          ...buildProviderReplayContext(requestModel, { sessionId: "session-1" }),
          items: [
            ...(withDeadline ? [deadline] : []),
            {
              type: "current_time_reminder",
              id: `ctr_${id}`,
              current_time: "2026-12-07T14:01:00Z",
            },
          ].map((item, index) => ({ index, item })),
        },
      },
    });
    const result = (id: string) => ({
      role: "toolResult" as const,
      toolName: "lookup",
      toolCallId: `call_${id}`,
      content: [{ type: "text" as const, text: "done" }],
      timestamp: 2,
      isError: false,
    });
    const failed: StoredReply = {
      ...reply("failed"),
      stopReason: "error",
      content: [],
      openclawResponsesInputReplay: undefined,
    };
    const card: StoredReply = {
      ...failed,
      provider: "openclaw",
      model: "automation-result",
      stopReason: "stop",
      content: [{ type: "text", text: "Automation finished." }],
    };
    const approval = {
      role: "custom" as const,
      customType: "openclaw:shell-approval-outcome",
      display: false,
      content: "approved",
      timestamp: 2,
    };
    type StoredMessage = Extract<SessionEntry, { type: "message" }>["message"];
    const compactedBranch = (before: StoredMessage[], keptRows: StoredMessage[]) => {
      const branch: SessionEntry[] = [];
      const base = () => ({
        id: String(branch.length),
        parentId: branch.at(-1)?.id ?? null,
        timestamp: "2026-12-07T14:01:00Z",
      });
      for (const message of [...before, ...keptRows, reply("kept")]) {
        branch.push({ ...base(), type: "message", message });
      }
      const firstKeptEntryId = String(before.length);
      branch.push({
        ...base(),
        type: "compaction",
        firstKeptEntryId,
        summary: "summary",
        tokensBefore: 100,
      });
      return branch;
    };
    const open = (before: StoredMessage[], keptRows: StoredMessage[] = []) => {
      const branch = compactedBranch(before, keptRows);
      const stream = wrapStreamFnWithProviderPromptState({
        streamFn: createOpenAIResponsesTransportStreamFn(),
        state: {},
        persistent: true,
        readBranch: () => branch,
        effectiveContextTokenBudget: 272_000,
      });
      return async (messages: Context["messages"], options: Parameters<typeof stream>[2] = {}) =>
        (
          await stream(
            requestModel,
            { messages, tools: [functionTool("lookup")] },
            { apiKey: "synthetic-key", sessionId: "session-1", ...options },
          )
        ).result();
    };
    const kept = [userMessage("summary"), reply("kept"), result("kept")];
    const controls = (input: unknown) => {
      if (!Array.isArray(input)) {
        throw new Error("Expected full history");
      }
      return input.flatMap((item, index) =>
        /_(update|deadline|reminder)$/.test(item.type ?? "") ? [[index, item.id ?? item.type]] : [],
      );
    };

    it.each<[string, StoredMessage[]]>([
      ["automation card", [card]],
      ["approval row", [approval]],
      ["failed request", [failed]],
    ])("keeps the original deadline past an OpenClaw row: %s", async (_name, rows) => {
      sseState.outcomes.push(sdkUncitedCompletion("resp_next", "done"));
      const answer = await open([reply("original", true), result("original"), ...rows])([
        ...kept,
        userMessage("continue"),
      ]);
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      expect(controls(sseState.requests[0]?.input)).toEqual([
        [1, "rd_old"],
        [2, "ctr_kept"],
      ]);
    });

    it.each<[string, StoredMessage, Context["messages"][number], number]>([
      ["approval row", approval, userMessage("approved"), 2],
      ["failed request", failed, failed, 1],
    ])(
      "keeps the original deadline when the kept history starts with: %s",
      async (_name, row, shown, index) => {
        sseState.outcomes.push(sdkUncitedCompletion("resp_next", "done"));
        const answer = await open(
          [reply("original", true), result("original")],
          [row],
        )([userMessage("summary"), shown, ...kept.slice(1), userMessage("continue")]);
        expect(answer.stopReason, answer.errorMessage).toBe("stop");
        expect(controls(sseState.requests[0]?.input)).toEqual([
          [index, "rd_old"],
          [index + 1, "ctr_kept"],
        ]);
      },
    );

    it.each<[string, StoredMessage[]]>([
      [
        "distant deadline",
        [
          reply("original", true),
          result("original"),
          userMessage("next"),
          card,
          userMessage("more"),
        ],
      ],
      ["view without older rows", []],
    ])("opens one new window at the new input and keeps it: %s", async (_name, before) => {
      const fresh = { ...deadline, id: "rd_new" };
      const later = [
        { type: "current_time_reminder", id: "ctr_later", current_time: "2026-12-07T14:02:00Z" },
        wireMessage("msg_later", "still here"),
      ];
      const call = { ...wireCall("fresh", "lookup"), status: "completed" };
      sseState.outcomes.push(
        sdkEvents(
          outputItem("done", fresh, 0),
          outputItem("added", { ...call, arguments: "" }, 1),
          outputItem("done", call, 1),
          completedResponse("resp_tool", [fresh, call], { store: false }),
        ),
        sdkUncitedCompletion("resp_done", "done"),
        sdkEvents(
          ...later.map((item, index) => outputItem("done", item, index)),
          completedResponse("resp_later", later),
        ),
        sdkUncitedCompletion("resp_ping", "."),
      );
      const messages: Context["messages"] = [...kept, userMessage("background command finished")];
      const send = open(before);
      const first = await send(messages);
      expect(first.stopReason, first.errorMessage).toBe("toolUse");
      expect(controls(sseState.requests[0]?.input)).toEqual([[3, "configuration_update"]]);
      const tool = first.content.find((item) => item.type === "toolCall");
      messages.push(first, { ...result("fresh"), toolCallId: tool?.id ?? "" });
      const second = await send(messages);
      expect(second.stopReason, second.errorMessage).toBe("stop");
      messages.push(second, userMessage("next question"));
      const window = [
        [3, "configuration_update"],
        [5, "rd_new"],
      ];
      const third = await open(before)(messages);
      expect(third.stopReason, third.errorMessage).toBe("stop");
      const ping = await open(before)([...messages, third, userMessage(".")], {
        cachePrewarm: true,
      });
      expect(ping.stopReason, ping.errorMessage).toBe("stop");
      expect(sseState.requests).toHaveLength(4);
      for (const request of sseState.requests.slice(1)) {
        expect(controls(request.input).slice(0, 2)).toEqual(window);
      }
      expect(controls(sseState.requests[3]?.input).slice(2)).toEqual([
        [expect.any(Number), "ctr_later"],
      ]);
    });

    const stopped = makeMissingToolResult({
      toolCallId: "call_kept",
      text: STOPPED_RUN_TOOL_RESULT_TEXT.user,
    });
    it.each<[string, Context["messages"], number]>([
      ["a stopped tool call", [...kept.slice(0, 2), stopped], 3],
      ["a reply OpenClaw recorded itself", [...kept, { ...card, model: "acp-runtime" }], 4],
    ])("opens one new window for a new message after %s", async (_name, messages, index) => {
      sseState.outcomes.push(sdkUncitedCompletion("resp_next", "done"));
      const answer = await open([])([...messages, userMessage("continue")]);
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      expect(sseState.requests).toHaveLength(1);
      expect(controls(sseState.requests[0]?.input)).toEqual([[index, "configuration_update"]]);
    });

    const fixedReply: StoredReply = {
      ...failed,
      stopReason: "stop",
      content: [{ type: "text", text: "Fixed-effort reply." }],
    };
    it.each<[string, Context["messages"]]>([
      ["lost deadline", [...kept, userMessage(".")]],
      [
        "lost deadline and background result",
        [...kept, userMessage("Automation finished."), userMessage(".")],
      ],
      ["fixed-effort reply", [userMessage("question"), fixedReply, userMessage(".")]],
      [
        "fixed-effort reply and background result",
        [
          userMessage("question"),
          fixedReply,
          userMessage("Automation finished."),
          userMessage("."),
        ],
      ],
    ])("does not let a keep-warm ping open a window: %s", async (_name, messages) => {
      const ping = await open([])(messages, { cachePrewarm: true });
      expect(ping.stopReason).toBe("error");
      expect(isPromptCachePrewarmRefusal(ping.errorMessage)).toBe(true);
      expect(sseState.requests).toHaveLength(0);
    });

    it.each<[string, Context["messages"]]>([
      ["tool continuation", kept],
      ["unanswered tool call", [...kept.slice(0, 2), userMessage("continue")]],
      ["stopped tool call without new input", [...kept.slice(0, 2), stopped]],
      [
        "one stopped and one missing tool result",
        [
          userMessage("summary"),
          {
            ...reply("kept"),
            content: ["call_kept", "call_missing"].map((id) => ({
              type: "toolCall" as const,
              id,
              name: "lookup",
              arguments: {},
            })),
          },
          stopped,
          makeMissingToolResult({ toolCallId: "call_missing" }),
          userMessage("continue"),
        ],
      ],
      [
        "placeholder for a missing tool result",
        [
          ...kept.slice(0, 2),
          makeMissingToolResult({ toolCallId: "call_kept" }),
          userMessage("continue"),
        ],
      ],
      [
        "legacy placeholder for a missing tool result",
        [
          ...kept.slice(0, 2),
          {
            ...result("kept"),
            isError: true,
            content: [{ type: "text", text: LEGACY_MISSING_TOOL_RESULT_TEXT }],
          },
          userMessage("continue"),
        ],
      ],
      [
        "later reply from another model",
        [
          ...kept,
          {
            ...failed,
            model: "other-model",
            stopReason: "length",
            content: [{ type: "text", text: "Partial" }],
          },
          userMessage("continue"),
        ],
      ],
      [
        "later reply on another route",
        [
          ...kept,
          {
            ...failed,
            stopReason: "length",
            content: [{ type: "text", text: "Partial" }],
            openclawResponsesInputReplay: {
              timing: {
                ...buildProviderReplayContext(
                  { ...requestModel, baseUrl: "https://other.example/v1" },
                  { sessionId: "session-1" },
                ),
                items: [],
              },
            },
          } satisfies StoredReply,
          userMessage("continue"),
        ],
      ],
      [
        "partial reply",
        [
          ...kept,
          userMessage("continue"),
          { ...failed, stopReason: "length", content: [{ type: "text", text: "Partial" }] },
        ],
      ],
      [
        "runtime context only",
        [
          ...kept,
          {
            ...userMessage("runtime facts"),
            runtimeContext: { retained: false },
          },
        ],
      ],
      [
        "system update only",
        [...kept, { ...userMessage("update"), operatorMessage: { turnScoped: false } }],
      ],
    ])("refuses to open a window: %s", async (_name, messages) => {
      await expect(open([])(messages)).rejects.toMatchObject({ code: "persistent_chain_lost" });
      expect(sseState.requests).toHaveLength(0);
    });

    it.each<[string, (input: Record<string, unknown>[]) => unknown[]]>([
      ["dialogue", (input) => input.slice(1)],
      ["tool result", (input) => input.filter((item) => item.type !== "function_call_output")],
    ])("refuses to open a window over rewritten history: %s", async (_name, rewrite) => {
      const answer = await open([])([...kept, userMessage("continue")], {
        onPayload: (payload) => {
          if (!isRecord(payload) || !Array.isArray(payload.input)) {
            throw new Error("Expected Responses input");
          }
          return { ...payload, input: rewrite(payload.input.filter(isRecord)) };
        },
      });
      expect(answer.errorCode).toBe("persistent_chain_lost");
      expect(sseState.requests).toHaveLength(0);
    });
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

  it.each(
    [
      "original",
      "replace",
      "prepend",
      "append",
      "remove",
      "hook",
      "hook with prefix removal",
      "hook with prior reply removal",
      "hook with cloned prior reply removal",
      "insert older reply and remove historical user",
      "remove historical user",
      "rewrite historical reply and remove user",
      "add developer and remove historical user",
      "prepend older user and remove historical user",
      "normalize draft metadata",
      "lost state",
      "lost with guidance",
      "lost with queued context",
      "lost after abort",
      "new input",
    ].flatMap((change) =>
      [
        { pathway: "direct", asyncLookup: false },
        { pathway: "agent", asyncLookup: false },
        { pathway: "agent-blocks", asyncLookup: false },
        { pathway: "adapter", asyncLookup: false },
        { pathway: "direct", asyncLookup: true },
        { pathway: "adapter", asyncLookup: true },
        { pathway: "adapter", asyncLookup: true, keepEndTurn: true },
      ].map(({ pathway, asyncLookup, keepEndTurn = false }) => ({
        change,
        pathway,
        asyncLookup,
        keepEndTurn,
      })),
    ),
  )(
    "continues a compacted split tool round only with the original draft ($pathway, async=$asyncLookup, keepEndTurn=$keepEndTurn, change=$change)",
    async ({ change, pathway, asyncLookup, keepEndTurn }) => {
      const editHistory =
        change.endsWith("remove historical user") ||
        change === "rewrite historical reply and remove user";
      const requestModel = asyncLookup ? astra : { ...astra, id: "gpt-6.3-astra", reasoning: true };
      const state: ProviderPromptState = {};
      const stream = wrapStreamFnWithProviderPromptState({
        streamFn: createOpenAIResponsesTransportStreamFn(),
        state,
        persistent: true,
        effectiveContextTokenBudget: 272000,
      });
      const start = (messages: Context["messages"]) =>
        stream(
          requestModel,
          {
            messages,
            tools: asyncLookup
              ? [functionTool("lookup"), { ...functionTool("sessions_yield"), async: false }]
              : [functionTool("lookup")],
          },
          {
            apiKey: "synthetic",
            sessionId: "session-1",
            asyncToolExecution: asyncLookup,
            onPayload: (payload) => {
              if (!isRecord(payload)) {
                return payload;
              }
              if (editHistory && Array.isArray(payload.input) && payload.input.length > 2) {
                expect(payload.input[1]).toMatchObject({ role: "assistant" });
                expect(payload.input[2]).toMatchObject({ role: "user" });
                if (change === "rewrite historical reply and remove user") {
                  payload.input[1] = wireMessage("msg_previous", "Normalized.");
                }
                payload.input.splice(2, 1);
                if (change === "add developer and remove historical user") {
                  payload.input.unshift({ role: "developer", content: "Keep it short." });
                } else if (change === "prepend older user and remove historical user") {
                  payload.input.unshift({ role: "user", content: "Earlier context." });
                } else if (change === "insert older reply and remove historical user") {
                  payload.input.splice(1, 0, wireMessage("msg_earlier", "Earlier reply."));
                }
              }
              if (change === "normalize draft metadata" && Array.isArray(payload.input)) {
                for (const item of payload.input) {
                  if (isRecord(item) && item.role === "assistant") {
                    delete item.id;
                    if (Array.isArray(item.content)) {
                      for (const part of item.content) {
                        if (isRecord(part)) {
                          delete part.annotations;
                        }
                      }
                    }
                  }
                }
              }
              if (change.startsWith("hook") && Array.isArray(payload.input)) {
                const callIndex = payload.input.findIndex(
                  (item: unknown) => isRecord(item) && item.type === "function_call",
                );
                if (callIndex >= 0) {
                  payload.input.splice(callIndex, 0, wireMessage("msg_inserted", "Extra."));
                  if (change === "hook with prefix removal") {
                    payload.input.splice(0, 1);
                  } else if (change.endsWith("prior reply removal")) {
                    expect(payload.input[1]).toMatchObject({ role: "assistant" });
                    payload.input.splice(1, 1);
                    if (change === "hook with cloned prior reply removal") {
                      payload.input = structuredClone(payload.input);
                    }
                  }
                }
              }
              return { ...payload, store: true };
            },
          },
        );
      const send = async (messages: Context["messages"]) => (await start(messages)).result();
      const output = [
        {
          ...wireCall("split", "lookup"),
          status: "completed",
          ...(asyncLookup ? { async: true } : {}),
        },
        wireMessage("msg_draft", "Checking."),
      ];
      sseState.outcomes.push(
        sdkEvents(
          ...output.map((item, index) => outputItem("done", item, index)),
          completedResponse("resp_split", output, { store: true }),
        ),
        sdkUncitedCompletion("resp_end", "Done."),
      );
      const original = await send([userMessage("original task")]);
      expect(original.stopReason, original.errorMessage).toBe("toolUse");
      const [call, draft] = original.content;
      if (call?.type !== "toolCall" || draft?.type !== "text") {
        throw new Error("Expected a call followed by a draft");
      }
      if (asyncLookup) {
        expect(call.async).toBe(true);
      }
      const extra = {
        ...draft,
        text: "Extra.",
        textSignature: JSON.stringify({ v: 1, id: "msg_extra", phase: "final_answer" }),
      };
      const prefix: AssistantMessage["content"] = [call];
      const tail = [draft];
      if (change === "prepend") {
        prefix.unshift(extra);
      } else if (change === "append") {
        tail.push(extra);
      } else if (change === "remove") {
        tail.pop();
      } else if (change === "replace") {
        tail[0] = { ...draft, text: "Changed." };
      }
      const round: Context["messages"] = [
        { ...original, content: prefix },
        {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "observed" }],
          isError: false,
          timestamp: 2,
        },
        {
          ...original,
          stopReason: "stop",
          endTurn: false,
          openclawSplitAnswer: true,
          content: tail,
        },
      ];
      const snapshot = structuredClone(round);
      state.persistentReasoning?.recordCompaction(round);
      const messages: Context["messages"] = [userMessage("checkpoint"), ...round];
      if (change.endsWith("prior reply removal") || editHistory) {
        messages.splice(
          1,
          0,
          {
            ...original,
            responseId: "resp_previous",
            stopReason: "stop",
            content: [{ type: "text", text: "Previous reply." }],
          },
          userMessage("Look it up."),
        );
      }
      if (change.startsWith("lost ") || change === "new input") {
        delete state.persistentReasoning;
        if (change === "lost with queued context") {
          messages.push({
            ...userMessage("Earlier update."),
            content: [{ type: "text", text: "Earlier update." }],
            runtimeContext: {},
            operatorMessage: { turnScoped: true },
          });
        }
        if (change !== "lost state") {
          messages.push({
            ...userMessage("Use the existing result."),
            runtimeContext: {},
            operatorMessage: { turnScoped: true },
          });
        }
        if (change === "new input") {
          messages.push(userMessage("Next question"));
        }
      }
      const standardFields = (row: Context["messages"][number]): Context["messages"][number] => {
        if (pathway.startsWith("agent") && row.role === "user") {
          const content =
            pathway !== "agent-blocks"
              ? row.content
              : typeof row.content === "string"
                ? [{ type: "text" as const, text: row.content }]
                : structuredClone(row.content);
          return { role: row.role, content, timestamp: row.timestamp };
        }
        if (row.role !== "assistant") {
          return row;
        }
        return {
          role: row.role,
          content: row.content,
          responseId: row.responseId,
          stopReason: row.stopReason,
          ...(keepEndTurn ? { endTurn: row.endTurn } : {}),
          api: row.api,
          provider: row.provider,
          model: row.model,
          usage: row.usage,
          timestamp: row.timestamp,
        };
      };
      const resume = async () => {
        if (pathway === "direct") {
          return send(messages);
        }
        if (pathway === "adapter") {
          return send(restoreSplitResponses(messages).map(standardFields));
        }
        const agent = new Agent({
          initialState: {
            model: requestModel,
            messages:
              change === "lost after abort"
                ? [
                    {
                      role: "custom",
                      customType: "openclaw:turn-aborted",
                      display: false,
                      content: "Stopped earlier.",
                      timestamp: 0,
                    },
                    ...messages,
                  ]
                : messages,
          },
          convertToLlm: (rows) =>
            rows
              .filter(
                (row): row is Context["messages"][number] =>
                  row.role === "assistant" || row.role === "user" || row.role === "toolResult",
              )
              .map(standardFields),
          streamFn: (_model, context) => start(context.messages),
        });
        await agent.continue();
        const last = agent.state.messages.at(-1);
        if (last?.role !== "assistant") {
          throw new Error("Expected a continuation response");
        }
        return last;
      };
      const answer = await resume();
      expect(round).toEqual(snapshot);
      if (change === "new input") {
        expect(answer.stopReason, answer.errorMessage).toBe("stop");
        expect(sseState.requests).toHaveLength(2);
        expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
        return;
      }
      if (change !== "original" && !editHistory && change !== "normalize draft metadata") {
        expect(answer.errorMessage).toContain("Persistent lost the response chain");
        expect(sseState.requests).toHaveLength(1);
        return;
      }
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      expect(sseState.requests[1]).toMatchObject({
        previous_response_id: "resp_split",
        input: [{ type: "function_call_output", call_id: "call_split", output: "observed" }],
      });
    },
  );

  it.each([
    "committed",
    "edit previous reply",
    "remove previous reply",
    "remove previous user",
    "rewrite previous history",
    "insert previous reply",
    "unstored",
    "unmarked",
    "other response",
    "changed call",
    "other result",
    "duplicate",
    "reordered",
    "async reversed",
    "mixed reversed",
    "async duplicate",
    "wrong name",
    "missing",
    "different account",
    "other model",
    "rate limited",
  ])("binds a compacted Persistent tool result to its original response: %s", async (scenario) => {
    const mixed = scenario === "mixed reversed";
    const parallel = mixed || scenario.startsWith("async ");
    const editHistory = scenario.includes("previous ");
    let editedHistory = false;
    const requestModel = parallel ? astra : { ...astra, id: "gpt-6.3-astra", reasoning: true };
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
            asyncToolExecution: parallel,
            sessionId: "session-1",
            onPayload: (payload) => {
              if (!isRecord(payload)) {
                return payload;
              }
              if (editHistory && Array.isArray(payload.input)) {
                const index = payload.input.findIndex(
                  (item: unknown) => isRecord(item) && item.role === "assistant",
                );
                if (index >= 0) {
                  if (
                    scenario === "remove previous user" ||
                    scenario === "rewrite previous history"
                  ) {
                    expect(payload.input[index + 1]).toMatchObject({ role: "user" });
                    payload.input.splice(index + 1, 1);
                  }
                  if (scenario === "insert previous reply") {
                    const start = payload.input.findIndex(
                      (item: unknown) => isRecord(item) && item.type === "function_call",
                    );
                    expect(start).toBeGreaterThan(index);
                    payload.input.splice(start, 0, wireMessage("msg_history", "Earlier reply."));
                  } else if (scenario === "remove previous reply") {
                    payload.input.splice(index, 1);
                  } else if (scenario !== "remove previous user") {
                    payload.input[index] = wireMessage("msg_previous", "Normalized.");
                  }
                  editedHistory = true;
                }
              }
              return { ...payload, store: scenario !== "unstored" };
            },
          },
        )
      ).result();
    const tools = [
      functionTool("lookup"),
      ...(parallel ? [{ ...functionTool("sessions_yield"), async: false as const }] : []),
    ];
    const reasoning = {
      type: "reasoning",
      id: "rs_cut",
      summary: [],
      encrypted_content: "opaque",
    };
    const batch = [
      { ...wireCall("cut", "lookup"), status: "completed", ...(parallel ? { async: true } : {}) },
      {
        ...wireCall("second", "lookup"),
        status: "completed",
        ...(parallel && !mixed ? { async: true } : {}),
      },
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
    if (parallel) {
      expect(calls.map((call) => Boolean(call.async))).toEqual([true, !mixed]);
    }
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
          : scenario === "duplicate" || scenario === "async duplicate"
            ? firstCall.id
            : call.id,
      content: [{ type: "text" as const, text: `executed ${i}` }],
      isError: false,
      timestamp: 2,
    }));
    const messages: Context["messages"] = [
      userMessage("checkpoint"),
      ...(editHistory
        ? [
            {
              ...result,
              responseId: "resp_previous",
              stopReason: "stop" as const,
              content: [{ type: "text" as const, text: "Previous reply." }],
            },
            userMessage("Look it up."),
          ]
        : []),
      {
        ...result,
        model: scenario === "other model" ? "other" : result.model,
        responseId: scenario === "other response" ? "resp_other" : result.responseId,
        content:
          scenario === "changed call"
            ? [{ ...calls[0], arguments: { changed: true } }, calls[1]]
            : calls,
      },
      ...(scenario === "reordered" || parallel
        ? results.toReversed()
        : scenario === "missing"
          ? results.slice(1)
          : results),
    ];
    if (scenario === "rate limited") {
      sseState.outcomes.unshift(sdkRateLimited("resp_failed"));
      expect((await send(messages)).stopReason).toBe("error");
      expect(sseState.requests.pop()).toHaveProperty("previous_response_id", "resp_cut");
    }
    const answer = await send(messages, scenario === "different account" ? "different" : undefined);
    if (editHistory) {
      expect(editedHistory).toBe(true);
    }
    if (scenario === "async reversed" || mixed) {
      expect(messages.slice(-2)).toMatchObject([
        { role: "toolResult", toolCallId: calls[1].id, content: [{ text: "executed 1" }] },
        { role: "toolResult", toolCallId: firstCall.id, content: [{ text: "executed 0" }] },
      ]);
    }
    if (
      ![
        "committed",
        "edit previous reply",
        "remove previous reply",
        "remove previous user",
        "rewrite previous history",
        "insert previous reply",
        "unstored",
        "rate limited",
        "async reversed",
        "mixed reversed",
      ].includes(scenario)
    ) {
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
    { store: true, stored: true, interrupt: "degenerate_output" },
    { store: false, stored: false, interrupt: "degenerate_output" },
    { store: true, stored: true, interrupt: "cancelled" },
    { store: true, stored: true, interrupt: "rate_limit_exceeded" },
    { store: false, stored: false, interrupt: "rate_limit_exceeded" },
  ])(
    "checks Persistent tool continuation after Fast Auto expires: %o",
    async ({ store, stored, maxTokens, interrupt }) => {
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
      const send = async (overrides: {
        serviceTier?: "priority";
        maxTokens?: number;
        signal?: AbortSignal;
      }) => {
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
      if (interrupt === "rate_limit_exceeded") {
        sseState.outcomes.unshift(sdkRateLimited("resp_failed"));
        expect((await send({})).stopReason).toBe("error");
      } else if (interrupt) {
        const controller = new AbortController();
        sseState.outcomes.unshift({
          response: new Response(null, { status: 200 }),
          data: (async function* () {
            yield outputItem("added", { ...wireCall("partial", "lookup"), arguments: "" });
            controller.abort(Object.assign(new Error("Interrupted"), { code: interrupt }));
            throw controller.signal.reason;
          })(),
        });
        expect((await send({ signal: controller.signal })).stopReason).toBe("aborted");
        messages.push(userMessage("Continue from the saved results.", 3));
      }
      const second = await send({ maxTokens });
      if (maxTokens) {
        expect(second.errorMessage).toContain("Persistent lost the response chain");
        expect(second.errorCode).toBe("persistent_chain_lost");
        expect(sseState.requests).toHaveLength(1);
        return;
      }
      expect(second.errorMessage).toBeUndefined();
      expect(second.stopReason).toBe("stop");
      expect(sseState.requests).toHaveLength(interrupt ? 3 : 2);
      expect(sseState.requests[1]).not.toHaveProperty("service_tier");
      for (const request of sseState.requests) {
        expect(request.reasoning).toEqual({ experimental: { persistent: { deadline: "24h" } } });
        expect(request.tools).toContainEqual({ type: "clock" });
        expect(request.store).toBe(store);
        expect(request).not.toHaveProperty("temperature");
        expect(request).not.toHaveProperty("top_p");
      }
      const followup = sseState.requests.at(-1);
      const result = { type: "function_call_output", call_id: "call_lookup", output: "42" };
      const tail =
        interrupt && interrupt !== "rate_limit_exceeded" ? [result, { role: "user" }] : [result];
      if (stored) {
        expect(followup).toMatchObject({ previous_response_id: "resp_lookup", input: tail });
      } else {
        expect(followup).not.toHaveProperty("previous_response_id");
        expect(sseState.requests[0]?.include).toContain("reasoning.encrypted_content");
        expect(followup?.input).toMatchObject([expect.anything(), ...timing, call, ...tail]);
      }
    },
  );

  it("retries the first Persistent request after a rate limit", async () => {
    sseState.outcomes.push(
      sdkRateLimited("resp_failed"),
      sdkUncitedCompletion("resp_answer", "finished"),
    );
    const stream = wrapStreamFnWithProviderPromptState({
      streamFn: createOpenAIResponsesTransportStreamFn(),
      state: {},
      persistent: true,
      effectiveContextTokenBudget: 272_000,
    });
    const send = async () =>
      (
        await stream(
          { ...astra, id: "gpt-6.3-astra", reasoning: true },
          { messages: [userMessage("start", 1)] },
          { apiKey: "synthetic-key" },
        )
      ).result();
    expect((await send()).stopReason).toBe("error");
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(sseState.requests).toHaveLength(2);
    expect(sseState.requests[1]).not.toHaveProperty("previous_response_id");
    expect(sseState.requests[1]?.input).toEqual(sseState.requests[0]?.input);
  });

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

  it.each([
    { transport: "websocket-cached", reset: "expiry", cacheRetentionDefault: undefined },
    { transport: "websocket-cached", reset: "expiry", cacheRetentionDefault: "long" },
  ] as const)(
    "preserves effort controls through $transport $reset and transcript reload with $cacheRetentionDefault cache default",
    async ({ transport, cacheRetentionDefault }) => {
      vi.useFakeTimers();
      sseState.outcomes.push(
        sdkCompletion("resp_1", "first answer"),
        sdkCompletion("resp_2", "second answer"),
        sdkCompletion("resp_3", "third answer"),
      );
      const onPayload = (payload: Record<string, unknown>) => ({ ...payload, store: false });
      const options = { onPayload, transport, cacheRetentionDefault };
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
