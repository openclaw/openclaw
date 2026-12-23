import type { Context, Model } from "@openclaw/llm-core";
import { expect, it, vi } from "vitest";
import { providerToolResultObserver } from "../provider-options.js";
import {
  captureAnthropicExchange,
  context as clientToolContext,
} from "../provider-transport-parity.test-support.js";
import {
  restorePausedSearchReplay,
  sanitizeAnthropicSearchReplay,
} from "./anthropic-search-replay.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import {
  anthropicContentBlockDelta as delta,
  anthropicContentBlockStart as start,
  anthropicMessageDelta,
  anthropicMessageStart,
  createAnthropicTransportTestHostFixture,
  createSseResponse,
  makeAnthropicTransportModel,
} from "./anthropic-transport-stream.test-support.js";

const fixture = createAnthropicTransportTestHostFixture();
fixture.registerHooks();
const use = {
  type: "server_tool_use",
  name: "web_search",
  id: "srvtoolu_1",
  input: { query: "docs" },
};
const result = {
  type: "web_search_tool_result",
  tool_use_id: use.id,
  content: [
    {
      type: "web_search_result",
      title: "[Docs]",
      url: "https://example.test/docs",
      page_age: null,
      encrypted_content: "opaque",
    },
  ],
};
const citation = {
  type: "web_search_result_location",
  title: "[Docs]",
  url: "https://example.test/docs",
  cited_text: "A fact.",
  encrypted_index: "opaque-index",
};
const stop = (index: number) => ({ type: "content_block_stop", index });
const question = { role: "user" as const, content: "What's new?", timestamp: 1 };
const model = makeAnthropicTransportModel();
const call = async (
  messages: Context["messages"],
  observe = vi.fn(),
  baseUrl = model.baseUrl,
  sessionId = "same",
  api: Model["api"] = model.api,
) => {
  const stream = await createAnthropicMessagesTransportStreamFn()(
    { ...model, baseUrl, api },
    { messages },
    providerToolResultObserver.set(
      {
        apiKey: "fixture",
        sessionId,
        onPayload: (payload: unknown) =>
          Object.assign({}, payload, {
            tools: [{ type: "web_search_20250305", name: "web_search" }],
          }),
      },
      observe,
    ),
  );
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { events, message: await stream.result() };
};
function sentHistory() {
  const body = fixture.guardedFetchMock.mock.lastCall?.[1]?.body;
  return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body)).messages[1]
    ?.content;
}
function respond(blocks: Record<string, unknown>[]) {
  fixture.guardedFetchMock.mockResolvedValueOnce(
    createSseResponse([
      anthropicMessageStart({ id: "msg_fixture" }),
      ...blocks,
      anthropicMessageDelta({ stop_reason: "end_turn" }),
      { type: "message_stop" },
    ]),
  );
}
it.each(["anthropic-messages", "openclaw-anthropic-messages-transport"])(
  "streams safe sources and network activity, then replays hosted blocks only to their route (%s)",
  async (api) => {
    respond([
      start(0, { type: "text", text: "Looking." }),
      stop(0),
      start(1, { ...use, input: {} }),
      delta(1, { type: "input_json_delta", partial_json: '{"query":' }),
      delta(1, { type: "input_json_delta", partial_json: '"docs"}' }),
      stop(1),
      start(2, result),
      stop(2),
      start(3, { type: "text", text: "A fact." }),
      delta(3, { type: "citations_delta", citation }),
      stop(3),
    ]);
    const observe = vi.fn();
    const { events, message } = await call([question], observe, model.baseUrl, "same", api);
    const answer = "A fact.\n\n[&#91;Docs\\]](https://example.test/docs)";
    expect(message.content).toEqual([
      { type: "text", text: "Looking." },
      { type: "text", text: answer },
    ]);
    expect(
      events
        .filter((e) => e.type === "text_delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe("Looking." + answer);
    expect(events.some((e) => e.type.startsWith("toolcall"))).toBe(false);
    expect(message.usage.cost.status).toBe("partial");
    expect(observe.mock.calls).toEqual([
      [{ toolName: "web_search", resultContentSource: "network" }],
    ]);
    const history = [question, structuredClone(message), { ...question, content: "More?" }];
    await call(history, vi.fn(), model.baseUrl, "same", api);
    expect(sentHistory()).toEqual([
      { type: "text", text: "Looking." },
      use,
      result,
      { type: "text", text: "A fact.", citations: [citation] },
    ]);
    for (const [baseUrl, session] of [
      ["https://other.test/v1", "same"],
      [model.baseUrl, "different"],
    ]) {
      await call(history, vi.fn(), baseUrl, session);
      expect(sentHistory()).toEqual([
        { type: "text", text: "Looking." },
        { type: "text", text: answer },
      ]);
    }
  },
);
it("retains SDK-streamed search blocks and initial citations for a managed follow-up", async () => {
  const tools = [{ type: "web_search_20250305", name: "web_search" }];
  const events = [
    anthropicMessageStart({ id: "msg_sdk" }),
    start(0, use),
    stop(0),
    start(1, result),
    stop(1),
    start(2, { type: "text", text: "A fact.", citations: [citation] }),
    stop(2),
    anthropicMessageDelta({ stop_reason: "end_turn" }),
    { type: "message_stop" },
  ];
  const input = {
    context: { messages: [question] },
    sessionId: "sdk-session",
    cacheRetention: "none" as const,
    onPayloadPatch: (payload: Record<string, unknown>) => {
      payload.tools = tools;
    },
  };
  const { terminal } = await captureAnthropicExchange("provider", { ...input, events });
  expect(terminal.stopReason).toBe("stop");
  expect(terminal.content).toEqual([
    { type: "text", text: "A fact.\n\n[&#91;Docs\\]](https://example.test/docs)" },
  ]);
  for (const supportsTools of [true, false]) {
    const { requests } = await captureAnthropicExchange("transport", {
      ...input,
      model: { compat: { supportsTools } },
      onPayloadPatch: supportsTools ? input.onPayloadPatch : undefined,
      context: { messages: [question, terminal, question] },
    });
    expect(requests[0]?.payload.messages).toContainEqual({
      role: "assistant",
      content: supportsTools
        ? [use, result, { type: "text", text: "A fact.", citations: [citation] }]
        : terminal.content,
    });
    if (!supportsTools) {
      expect(requests[0]?.payload).not.toHaveProperty("tools");
    }
  }
});

it("rejects malformed hosted input without exposing its contents or replaying a partial call", async () => {
  respond([
    start(0, { ...use, input: {} }),
    delta(0, { type: "input_json_delta", partial_json: "sensitive-query-fragment" }),
    stop(0),
  ]);
  const { message } = await call([question]);
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage).toContain("Invalid Anthropic web search input");
  expect(message.errorMessage).not.toContain("sensitive-query-fragment");
  expect(message.providerReplay).toBeUndefined();
});

it("continues a text-only pause only for admitted search on the same session", async () => {
  const input = {
    model: { id: "claude-sonnet-5" },
    context: { messages: [question] },
    sessionId: "same",
    cacheRetention: "none" as const,
    events: [
      anthropicMessageStart({ id: "msg_pause" }),
      start(0, { type: "text", text: "Looking." }),
      stop(0),
      anthropicMessageDelta({ stop_reason: "pause_turn" }),
      { type: "message_stop" },
    ],
  };
  const denied = await captureAnthropicExchange("provider", input);
  expect(denied.terminal.endTurn).toBeUndefined();
  const onPayloadPatch = (payload: Record<string, unknown>) => {
    payload.tools = [{ type: "web_search_20250305", name: "web_search" }];
  };
  const { terminal } = await captureAnthropicExchange("provider", { ...input, onPayloadPatch });
  expect(terminal.endTurn).toBe(false);
  expect(
    restorePausedSearchReplay(
      terminal,
      { ...model, id: terminal.model, compat: { supportsTools: false } },
      { sessionId: "same" },
    ),
  ).toBeUndefined();
  expect(
    restorePausedSearchReplay(
      terminal,
      { ...model, id: terminal.model, api: "openai-responses" },
      { sessionId: "same" },
    ),
  ).toBeUndefined();
  for (const [tail, sessionId, continued] of [
    [[terminal], "same", true],
    [[terminal], "different", false],
    [[terminal, { ...terminal, endTurn: true }], "same", false],
    [[{ ...terminal, providerReplay: undefined }], "same", false],
  ] as const) {
    const { requests } = await captureAnthropicExchange("provider", {
      ...input,
      onPayloadPatch,
      sessionId,
      context: { messages: [question, ...tail] },
    });
    expect(requests[0]?.payload.messages).toEqual([
      { role: "user", content: question.content },
      ...(continued ? [{ role: "assistant", content: [{ type: "text", text: "Looking." }] }] : []),
    ]);
  }
});

it.each([true, false])(
  "reports a successful deferred result independently of replay tokens (%s)",
  async (replayable) => {
    const publicResult = {
      ...result,
      content: [{ type: "web_search_result", title: "Docs", url: "https://example.test/docs" }],
    };
    const block = replayable ? result : publicResult;
    const text = { type: "text", text: "Found it." };
    respond([start(0, block), stop(0), start(1, text), stop(1)]);
    const observer = vi.fn();
    const { message } = await call([question], observer);
    expect(observer.mock.calls).toEqual([
      [{ toolName: "web_search", resultContentSource: "network" }],
    ]);
    expect(message.usage.cost.status).toBe("partial");
    await call([question, message, question]);
    expect(sentHistory()).toEqual(replayable ? [result, text] : [text]);
  },
);

it.each([true, false])(
  "does not report an interrupted result before content_block_stop (replayable=%s)",
  async (replayable) => {
    const row = replayable
      ? result
      : {
          ...result,
          content: [{ type: "web_search_result", title: "Docs", url: "https://example.test/docs" }],
        };
    fixture.guardedFetchMock.mockResolvedValueOnce(
      createSseResponse([anthropicMessageStart({ id: "interrupted" }), start(0, row)]),
    );
    const observer = vi.fn();
    const { message } = await call([question], observer);
    expect(message.stopReason).toBe("error");
    expect(observer).not.toHaveBeenCalled();
    expect(message.usage.cost.status).not.toBe("partial");
  },
);

it.each([false, true])(
  "omits only completed tokenless searches during a local-tool continuation (split=%s)",
  async (split) => {
    const tool = { type: "tool_use", name: "lookup", id: "toolu_local", input: { query: "docs" } };
    const partial = {
      ...result,
      content: [{ type: "web_search_result", title: "Docs", url: "https://example.test/docs" }],
    };
    const stillPending = { ...use, id: "srvtoolu_pending" };
    const run = async (
      messages: Context["messages"],
      blocks: Record<string, unknown>[],
      reason: string,
    ) =>
      captureAnthropicExchange("provider", {
        context: { ...clientToolContext, messages },
        sessionId: "scope",
        cacheRetention: "none",
        onPayloadPatch: (body) => {
          body.tools = [
            { name: "web_search", type: "web_search_20250305" },
            ...(Array.isArray(body.tools) ? body.tools : []),
          ];
        },
        events: [
          anthropicMessageStart({ id: "fixture" }),
          ...blocks.flatMap((block, index) => [start(index, block), stop(index)]),
          anthropicMessageDelta({ stop_reason: reason }),
          { type: "message_stop" },
        ],
      });
    const messages: Context["messages"] = [question];
    if (!split) {
      const paused = await run(messages, [use, partial], "pause_turn");
      const continuation = await run([question, paused.terminal], [], "end_turn");
      expect(continuation.requests).toHaveLength(0);
      expect(continuation.terminal.errorMessage).toContain("without any content to continue");
    }
    if (split) {
      const { terminal } = await run(messages, [use, stillPending], "pause_turn");
      messages.push(terminal);
    }
    const { terminal } = await run(
      messages,
      [...(split ? [] : [use, stillPending]), partial, tool],
      "tool_use",
    );
    const saved = sanitizeAnthropicSearchReplay(structuredClone(terminal.providerReplay), terminal);
    expect(saved).toBeDefined();
    messages.push(
      { ...terminal, providerReplay: saved },
      {
        role: "toolResult",
        toolCallId: tool.id,
        toolName: tool.name,
        content: [{ type: "text", text: "local result" }],
        isError: false,
        timestamp: 2,
      },
    );
    const { requests } = await run(messages, [{ type: "text", text: "Done" }], "end_turn");
    expect(requests[0]?.payload.messages).toEqual([
      { role: "user", content: question.content },
      ...(split
        ? [
            { role: "assistant", content: [stillPending] },
            { role: "assistant", content: [tool] },
          ]
        : [{ role: "assistant", content: [stillPending, tool] }]),
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: tool.id, content: "local result", is_error: false },
        ],
      },
    ]);
  },
);

it.each(["provider", "transport"] as const)(
  "keeps ordinary chat working when the organization disables hosted search (%s)",
  async (profile) => {
    const tool = { name: "web_search", type: "web_search_20250305" };
    const reject =
      (message: string, status = 400) =>
      () =>
        Response.json(
          { type: "error", error: { type: "invalid_request_error", message } },
          { status },
        );
    const disabled = reject("Web search is not enabled for your organization.");
    const onPayloadPatch = (payload: Record<string, unknown>) => {
      payload.tools = [...(Array.isArray(payload.tools) ? payload.tools : []), tool];
    };
    const ok = await captureAnthropicExchange(profile, {
      leadingResponses: [disabled],
      onPayloadPatch,
    });
    expect(ok.terminal.stopReason).toBe("stop");
    expect(ok.requests).toHaveLength(2);
    expect(ok.requests[0]?.payload.tools).toEqual(expect.arrayContaining([tool]));
    expect(ok.requests[1]?.payload.tools).toEqual([expect.objectContaining({ name: "lookup" })]);
    for (const choice of [{ type: "none" }, { type: "any" }, { type: "tool", name: "lookup" }]) {
      const keptChoice = await captureAnthropicExchange(profile, {
        leadingResponses: [disabled],
        onPayloadPatch: (payload) => {
          onPayloadPatch(payload);
          payload.tool_choice = choice;
        },
      });
      expect(keptChoice.terminal.stopReason).toBe("stop");
      expect(keptChoice.requests[1]?.payload).toMatchObject({
        tools: [expect.objectContaining({ name: "lookup" })],
        tool_choice: choice,
      });
    }
    const onlySearch = await captureAnthropicExchange(profile, {
      leadingResponses: [disabled],
      onPayloadPatch: (payload) => {
        payload.tools = [tool];
        payload.tool_choice = { type: "any" };
      },
    });
    expect(onlySearch.terminal.stopReason).toBe("error");
    expect(onlySearch.requests).toHaveLength(1);
    const unfinished = { ...use, id: "srvtoolu_unfinished" };
    const paused = await captureAnthropicExchange(profile, {
      onPayloadPatch,
      context: { messages: [question] },
      events: [
        anthropicMessageStart({ id: "paused" }),
        ...[use, result, unfinished, { type: "text", text: "Searching." }].flatMap(
          (block, index) => [start(index, block), stop(index)],
        ),
        anthropicMessageDelta({ stop_reason: "pause_turn" }),
        { type: "message_stop" },
      ],
    });
    expect(paused.terminal.endTurn).toBe(false);
    const history = [question, paused.terminal];
    const active = await captureAnthropicExchange(profile, {
      cacheRetention: "none",
      onPayloadPatch,
      context: { messages: history },
      leadingResponses: [disabled],
    });
    expect(active.requests).toHaveLength(1);
    expect(active.requests[0]?.payload.messages).toEqual([
      { role: "user", content: question.content },
      {
        role: "assistant",
        content: [use, result, unfinished, { type: "text", text: "Searching." }],
      },
    ]);
    const ordinary = await captureAnthropicExchange(profile, {
      cacheRetention: "none",
      onPayloadPatch,
      context: { messages: [...history, { ...question, content: "A new question" }] },
      leadingResponses: [disabled],
    });
    expect(ordinary.terminal.stopReason).toBe("stop");
    expect(ordinary.requests).toHaveLength(2);
    for (const request of ordinary.requests) {
      expect(request.payload.messages).toEqual([
        { role: "user", content: question.content },
        { role: "assistant", content: [use, result, { type: "text", text: "Searching." }] },
        { role: "user", content: "A new question" },
      ]);
    }
    const deferred = await captureAnthropicExchange(profile, {
      onPayloadPatch,
      context: { messages: history },
      events: [
        anthropicMessageStart({ id: "resumed" }),
        start(0, { ...result, tool_use_id: unfinished.id }),
        stop(0),
        anthropicMessageDelta({ stop_reason: "end_turn" }),
        { type: "message_stop" },
      ],
    });
    const afterResult = await captureAnthropicExchange(profile, {
      onPayloadPatch,
      cacheRetention: "none",
      context: { messages: [...history, deferred.terminal, question] },
    });
    expect(afterResult.requests[0]?.payload.messages).toMatchObject([
      { role: "user" },
      {
        role: "assistant",
        content: [use, result, unfinished, { type: "text", text: "Searching." }],
      },
      { role: "assistant", content: [{ ...result, tool_use_id: unfinished.id }] },
      { role: "user" },
    ]);
    for (const pendingSearch of [false, true]) {
      const requestTool = {
        type: "tool_use",
        name: "lookup",
        id: "toolu_local",
        input: { query: "docs" },
      };
      const blocks = pendingSearch ? [use, requestTool] : [requestTool];
      const first = await captureAnthropicExchange(profile, {
        onPayloadPatch,
        leadingResponses: pendingSearch ? [] : [disabled],
        events: [
          anthropicMessageStart({ id: "mixed" }),
          ...blocks.flatMap((block, index) => [start(index, block), stop(index)]),
          anthropicMessageDelta({ stop_reason: "tool_use" }),
          { type: "message_stop" },
        ],
      });
      expect(first.terminal.stopReason).toBe("toolUse");
      const follow = await captureAnthropicExchange(profile, {
        onPayloadPatch,
        context: {
          ...clientToolContext,
          messages: [
            ...clientToolContext.messages,
            first.terminal,
            {
              role: "toolResult",
              toolCallId: "toolu_local",
              toolName: "lookup",
              content: [{ type: "text", text: "Found docs" }],
              isError: false,
              timestamp: 2,
            },
          ],
        },
        leadingResponses: [disabled],
      });
      expect(follow.terminal.stopReason).toBe(pendingSearch ? "error" : "stop");
      expect(follow.requests).toHaveLength(pendingSearch ? 1 : 2);
      if (!pendingSearch) {
        expect(follow.requests[1]?.payload.tools).toEqual([
          expect.objectContaining({ name: "lookup" }),
        ]);
      }
    }
    for (const [message, status, forced, count] of [
      ["Invalid model parameter.", 400, false, 1],
      ["Web search is not enabled for your organization.", 403, false, 1],
      ["Web search is not enabled for your organization.", 400, true, 1],
      ["Web search is not enabled for your organization.", 400, false, 2],
    ] as const) {
      const fail = await captureAnthropicExchange(profile, {
        leadingResponses: [reject(message, status), disabled],
        onPayloadPatch: (payload) => {
          onPayloadPatch(payload);
          if (forced) {
            payload.tool_choice = { type: "tool", name: "web_search" };
          }
        },
      });
      expect(fail.terminal.stopReason).toBe("error");
      expect(fail.requests).toHaveLength(count);
    }
  },
);

it.each([0, 1])(
  "keeps the token estimate but marks an unpriced reported search partial (%i)",
  async (count) => {
    const { terminal } = await captureAnthropicExchange("transport", {
      model: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
      events: [
        anthropicMessageStart({ id: "usage", usage: { input_tokens: 10, output_tokens: 0 } }),
        start(0, { type: "text", text: "Done." }),
        stop(0),
        anthropicMessageDelta(
          { stop_reason: "end_turn" },
          { output_tokens: 5, server_tool_use: { web_search_requests: count } },
        ),
        { type: "message_stop" },
      ],
    });
    expect(terminal.usage.cost.total).toBeCloseTo(20 / 1_000_000, 10);
    expect(terminal.usage.cost.status === "partial").toBe(count > 0);
  },
);

it.each([undefined, 0, 1])(
  "settles an observed result after a zero start count using the terminal count %s",
  async (finalCount) => {
    const { terminal } = await captureAnthropicExchange("transport", {
      model: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
      onPayloadPatch: (payload) => {
        payload.tools = [{ type: "web_search_20250305", name: "web_search" }];
      },
      events: [
        anthropicMessageStart({
          id: "usage",
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            server_tool_use: { web_search_requests: 0 },
          },
        }),
        start(0, use),
        stop(0),
        start(1, result),
        stop(1),
        start(2, { type: "text", text: "Done." }),
        stop(2),
        anthropicMessageDelta(
          { stop_reason: "end_turn" },
          {
            output_tokens: 5,
            ...(finalCount === undefined
              ? {}
              : { server_tool_use: { web_search_requests: finalCount } }),
          },
        ),
        { type: "message_stop" },
      ],
    });
    expect(terminal.usage.cost.total).toBeCloseTo(20 / 1_000_000, 10);
    expect(terminal.usage.cost.status === "partial").toBe(finalCount !== 0);
  },
);

it("replays a server search error without reporting network-result activity", async () => {
  const error = {
    ...result,
    content: { type: "web_search_tool_result_error", error_code: "unavailable" },
  };
  respond([
    start(0, use),
    stop(0),
    start(1, error),
    stop(1),
    start(2, { type: "text", text: "Search unavailable." }),
    stop(2),
  ]);
  const observe = vi.fn();
  const { message } = await call([question], observe);
  expect(observe).not.toHaveBeenCalled();
  expect(message.usage.cost.status).not.toBe("partial");
  await call([question, message, question]);
  expect(sentHistory()).toEqual([use, error, { type: "text", text: "Search unavailable." }]);
});
