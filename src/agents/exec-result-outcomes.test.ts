import { once } from "node:events";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { runAgentLoop } from "../../packages/agent-core/src/agent-loop.js";
import { convertToLlm } from "../../packages/agent-core/src/harness/messages.js";
import type { SessionTreeEntry } from "../../packages/agent-core/src/harness/types.js";
import type { AgentLoopConfig, AgentMessage } from "../../packages/agent-core/src/types.js";
import { configureAiTransportHost, getAiTransportHost } from "../../packages/ai/src/host.js";
import { streamOpenAICodexResponses } from "../../packages/ai/src/providers/openai-chatgpt-responses.js";
import {
  closeServer,
  createJwt,
  createLoopbackModel,
  resetChatgptTransport,
} from "../../packages/ai/src/providers/openai-chatgpt-responses.test-helpers.js";
import { createAnthropicMessagesTransportStreamFn } from "../../packages/ai/src/transports/anthropic-transport-stream.js";
import { modelRequestBodyState } from "../../packages/ai/src/transports/model-request-body.js";
import { createOpenAICompletionsTransportStreamFn } from "../../packages/ai/src/transports/openai-completions-transport.js";
import {
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "../../packages/ai/src/transports/openai-responses-client.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createAttemptResults } from "./exec-result-offers.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

type Reply = {
  text?: string;
  refusal?: string;
  tool?: true;
  end?: "length" | "filter" | "failed" | "http error" | "retried" | "aborted" | "not sent";
};

const finished = vi.hoisted(() => [] as string[]);
const read = vi.hoisted(() => new Set<string>());
const wire = vi.hoisted(() => ({
  answer: (_body: string): object[] | undefined => undefined,
}));
// mock-isolation: results finish on cue; the loop, the receipts and the transports are real.
vi.mock("../sessions/wake.js", () => ({
  releaseOwedOfRun: vi.fn(),
  takeOwedForRun: () => {
    const text = finished.shift();
    return (
      text && {
        id: `exec:${text}`,
        text,
        isUnread: () => !read.has(text),
        confirm: async () => read.add(text),
      }
    );
  },
}));
vi.mock("../sessions/session-controller.message-injection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-controller.message-injection.js")>()),
  readReplyOperationPermissionCeiling: () => undefined,
}));
vi.mock("openai/resources/responses/ws.js", () => ({
  ResponsesWS: class {
    socket = { readyState: 1 };
    private events: object[] | undefined = [];
    private closed = createDeferredCore();
    sendRaw(body: string) {
      this.events = wire.answer(body);
    }
    close() {
      this.socket.readyState = 3;
      this.closed.resolve(undefined);
    }
    on() {
      return this;
    }
    stream() {
      const messages = this.read();
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: () => messages.next(),
        return: async () => {
          this.closed.resolve(undefined);
          return { done: true, value: undefined };
        },
      };
    }
    private async *read() {
      yield { type: "open" };
      if (!this.events) {
        await this.closed.promise;
      }
      for (const message of this.events ?? []) {
        yield { type: "message", message };
      }
    }
  },
}));

const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 };

function completionsEvents({ text, refusal, tool, end }: Reply): object[] {
  if (end === "failed") {
    return [{ error: { message: "the model failed", type: "server_error" } }];
  }
  const finish = { length: "length", filter: "content_filter" }[end as "length"];
  const call = { id: "call_1", type: "function", function: { name: "wait", arguments: "{}" } };
  return [
    { delta: { ...(text && { content: text }), ...(refusal && { refusal }) } },
    ...(tool ? [{ delta: { tool_calls: [{ index: 0, ...call }] } }] : []),
    { delta: {}, finish_reason: finish ?? (tool ? "tool_calls" : "stop") },
  ].map((choice) => ({ id: "chat_1", choices: [{ index: 0, ...choice }] }));
}

function responsesEvents({ text, refusal, tool, end }: Reply): object[] {
  if (end === "failed") {
    const error = { code: "server_error", message: "the model failed" };
    return [{ type: "response.failed", response: { id: "resp_1", status: "failed", error } }];
  }
  const content = [
    ...(text ? [{ type: "output_text", text, annotations: [] }] : []),
    ...(refusal ? [{ type: "refusal", refusal }] : []),
  ];
  const output = [
    ...(content.length > 0
      ? [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content }]
      : []),
    ...(tool
      ? [
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "wait",
            arguments: "{}",
            status: "completed",
          },
        ]
      : []),
  ];
  const reason = { length: "max_output_tokens", filter: "content_filter" }[end as "length"];
  const status = reason ? "incomplete" : "completed";
  return [
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
    ]),
    {
      type: `response.${status}`,
      response: {
        id: "resp_1",
        status,
        output,
        usage,
        ...(reason && { incomplete_details: { reason } }),
      },
    },
  ];
}

function anthropicEvents({ text, refusal, tool, end }: Reply): object[] {
  if (end === "failed") {
    return [{ type: "error", error: { type: "api_error", message: "the model failed" } }];
  }
  const spoken = text ?? refusal;
  const blocks = [
    ...(spoken
      ? [{ start: { type: "text", text: "" }, delta: { type: "text_delta", text: spoken } }]
      : []),
    ...(tool
      ? [
          {
            start: { type: "tool_use", id: "call_1", name: "wait", input: {} },
            delta: { type: "input_json_delta", partial_json: "{}" },
          },
        ]
      : []),
  ];
  const isRefused = refusal !== undefined || end === "filter";
  const stop_reason = isRefused
    ? "refusal"
    : end === "length"
      ? "max_tokens"
      : tool
        ? "tool_use"
        : "end_turn";
  const message = { id: "msg_1", type: "message", role: "assistant", content: [], usage };
  return [
    { type: "message_start", message },
    ...blocks.flatMap(({ start, delta }, index) => [
      { type: "content_block_start", index, content_block: start },
      { type: "content_block_delta", index, delta },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason }, usage },
    { type: "message_stop" },
  ];
}

const chatgpt = { provider: "openai", api: "openai-chatgpt-responses" };
const routes = {
  "Responses over SSE": {
    stream: createOpenAIResponsesTransportStreamFn(),
    model: { provider: "openai", api: "openai-responses" },
    events: responsesEvents,
  },
  "Responses over WebSocket": {
    stream: createOpenAIResponsesTransportStreamFn(),
    model: {
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    },
    events: responsesEvents,
    transport: "websocket",
  },
  "Azure Responses": {
    stream: createAzureOpenAIResponsesTransportStreamFn(),
    model: { provider: "azure", api: "azure-openai-responses" },
    events: responsesEvents,
  },
  "ChatGPT Responses over SSE": {
    stream: streamOpenAICodexResponses,
    model: chatgpt,
    events: responsesEvents,
  },
  "ChatGPT Responses over WebSocket": {
    stream: streamOpenAICodexResponses,
    model: chatgpt,
    events: responsesEvents,
    transport: "websocket",
  },
  Completions: {
    stream: createOpenAICompletionsTransportStreamFn(),
    model: { provider: "custom", api: "openai-completions" },
    events: completionsEvents,
  },
  "Anthropic Messages": {
    stream: createAnthropicMessagesTransportStreamFn(),
    model: { provider: "anthropic", api: "anthropic-messages" },
    events: anthropicEvents,
  },
} as const;

const NO = "I can't help with that.";
const outcomes: Record<string, Reply & { counts?: true }> = {
  "an answer": { text: "Done.", counts: true },
  "a tool call": { tool: true, counts: true },
  "text and a tool call": { text: "One moment.", tool: true, counts: true },
  "a refusal": { refusal: NO },
  "a refusal and a tool call": { refusal: NO, tool: true },
  "text, a refusal and a tool call": { text: "Hm. ", refusal: NO, tool: true },
  "a content filter": { text: "Do", end: "filter" },
  "a content filter and a tool call": { text: "Do", tool: true, end: "filter" },
  "a length limit": { text: "Do", end: "length" },
  "a length limit and a tool call": { text: "Do", tool: true, end: "length" },
  "an empty response": {},
  "a failed response": { end: "failed" },
  "an HTTP error": { end: "http error" },
  "an answer after a retry": { text: "Done.", end: "retried", counts: true },
  "a tool call after a retry": { tool: true, end: "retried", counts: true },
  "a refusal and a tool call after a retry": { refusal: NO, tool: true, end: "retried" },
  "an abort": { end: "aborted" },
  "an error before anything was sent": { end: "not sent" },
};

const originalHost = getAiTransportHost();
let server: WebSocketServer;
beforeEach(async () => {
  finished.length = 0;
  read.clear();
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
});
afterEach(async () => {
  resetChatgptTransport();
  configureAiTransportHost(originalHost);
  await closeServer(server, server.clients);
});

async function play(
  route: (typeof routes)[keyof typeof routes],
  outcome: Reply,
  finishes: "before" | "after",
) {
  const usesSocket = "transport" in route;
  const model = makeProviderModelFixture({
    id: "gpt-5.5",
    baseUrl:
      usesSocket && route.stream === streamOpenAICodexResponses
        ? createLoopbackModel(server).baseUrl
        : "https://provider.invalid/v1",
    ...route.model,
  } as never);
  const replies: Reply[] = [{ tool: true }, outcome, { text: "All done." }];
  const requests: string[] = [];
  let isRetry = false;
  let wasRead = false;
  let controller = new AbortController();
  const next = (body: string): Reply => {
    const reply = replies[0]!;
    if (reply.end === "retried" && !isRetry) {
      isRetry = true;
      return { end: "http error" };
    }
    replies.shift();
    requests.push(body);
    if (replies.length === 0) {
      wasRead = read.has("result");
    }
    if (reply.end === "aborted") {
      setTimeout(() => controller.abort(new Error("stopped")), 5);
    }
    return reply;
  };
  const answer = (body: string) => {
    const reply = next(body);
    if (reply.end === "aborted") {
      return undefined;
    }
    return route.events(reply.end === "http error" ? { end: "failed" } : reply);
  };
  wire.answer = answer;
  server.removeAllListeners("connection");
  server.on("connection", (socket) => {
    socket.on("message", (data: Buffer) => {
      answer(data.toString("utf8"))?.forEach((event) => socket.send(JSON.stringify(event)));
    });
  });
  vi.stubGlobal("WebSocket", WebSocket);
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const sent = Buffer.from(await new Response(init?.body).arrayBuffer());
    const isPacked = new Headers(init?.headers).get("content-encoding") === "zstd";
    const reply = next((isPacked ? zstdDecompressSync(sent) : sent).toString("utf8"));
    if (reply.end === "http error") {
      return Response.json(
        { error: { message: "try again", type: "server_error" } },
        { status: 500, headers: { "retry-after-ms": "1", "retry-after": "0" } },
      );
    }
    const events = reply.end === "aborted" ? [] : route.events(reply);
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        for (const event of events) {
          const type = Reflect.get(event, "type");
          const name = typeof type === "string" ? `event: ${type}\n` : "";
          stream.enqueue(new TextEncoder().encode(`${name}data: ${JSON.stringify(event)}\n\n`));
        }
        if (reply.end === "aborted") {
          init?.signal?.addEventListener("abort", () => stream.error(init.signal!.reason));
          return;
        }
        if (route.events === completionsEvents) {
          stream.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        }
        stream.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  configureAiTransportHost({ ...originalHost, buildModelFetch: () => fetch as never });
  vi.stubGlobal("fetch", fetch);

  const branch: SessionTreeEntry[] = [];
  // SAFETY: only the identity and the settlement of the run are read here.
  const run = { ownerSettlement: createDeferredCore().promise } as ReplyOperation;
  const attempt = createAttemptResults(run, "run", () => branch);
  let isFinished = false;
  const finishDue = () => {
    if (!isFinished && replies.length <= (finishes === "before" ? 2 : 1)) {
      isFinished = true;
      finished.push("result");
    }
  };
  const context = {
    systemPrompt: "",
    messages: [] as AgentMessage[],
    tools: [
      {
        name: "wait",
        label: "wait",
        description: "waits",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          finishDue();
          return { content: [{ type: "text", text: "waited" }], details: {} };
        },
      },
    ],
  };
  const ask = async (content: string) => {
    controller = new AbortController();
    const messages = await runAgentLoop(
      [{ role: "user", content, timestamp: 1 }],
      context as never,
      { model, convertToLlm, backgroundResults: attempt } as unknown as AgentLoopConfig,
      (event) => {
        if (event.type === "message_end" && event.message.role === "custom") {
          const { role: _role, timestamp: _timestamp, ...entry } = event.message;
          const timestamp = new Date().toISOString();
          const id = `entry-${branch.length}`;
          branch.push({ type: "custom_message", id, parentId: null, timestamp, ...entry });
        }
      },
      controller.signal,
      (async (requested: never, input: never, options: object) => {
        const callOptions = {
          ...options,
          apiKey: createJwt(),
          transport: usesSocket ? route.transport : "sse",
          maxRetries: outcome.end === "retried" ? 1 : 0,
          onPayload: () => {
            if (replies[0]!.end === "not sent") {
              requests.push("");
              replies.shift();
              throw new Error("refused before the request");
            }
          },
        };
        modelRequestBodyState(callOptions).onDispatch = (texts) => attempt.noteSent(texts);
        attempt.startCall();
        return await route.stream(requested, input, callOptions as never);
      }) as never,
    );
    context.messages.push(...messages);
  };
  await ask("start");
  while (replies.length > 0) {
    finishDue();
    await ask("go on");
  }
  return { requests, wasRead };
}

it.each(
  Object.entries(routes).flatMap(([name, route]) =>
    Object.entries(outcomes).map(([ending, outcome]) => ({ name, route, ending, outcome })),
  ),
)(
  "$name confirms only a turn that counts, and keeps its route, after $ending",
  async ({ route, outcome }) => {
    const taken = await play(route, outcome, "before");
    expect(taken.wasRead).toBe(outcome.counts === true);
    expect(taken.requests.at(-1)!.split("exec:result")).toHaveLength(2);
    expect(read).toContain("result");

    read.clear();
    const later = await play(route, outcome, "after");
    expect(later.requests.at(-2)).not.toContain("exec:result");
    expect(later.requests.at(-1)!.split("exec:result")).toHaveLength(2);
    expect(read).toContain("result");
  },
);
