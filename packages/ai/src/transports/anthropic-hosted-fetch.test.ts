import type { Context } from "@openclaw/llm-core";
import { expect, it, vi } from "vitest";
import {
  createDeferred,
  awaitGateBeforeSettlement,
  withinTest,
} from "../../../../test/helpers/promise.js";
import {
  providerToolActivityObserver,
  providerToolResultObserver,
  type ProviderToolActivity,
} from "../provider-options.js";
import { sanitizeAnthropicSearchReplay } from "./anthropic-search-replay.js";
import { createAnthropicMessagesTransportStreamFn } from "./anthropic-transport-stream.js";
import {
  anthropicContentBlockDelta as delta,
  anthropicContentBlockStart as start,
  anthropicMessageDelta,
  anthropicMessageStart,
  createAnthropicTransportTestHostFixture,
  createSseResponse,
  makeAnthropicTransportModel,
  serializeSseEvents,
} from "./anthropic-transport-stream.test-support.js";

const fixture = createAnthropicTransportTestHostFixture();
fixture.registerHooks();
const url = "https://example.org/article";
const use = { type: "server_tool_use", name: "web_fetch", id: "srvtoolu_fetch", input: { url } };
const html = { type: "text", media_type: "text/plain", data: "Article contents" };
const pdf = { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" };
const result = (source: typeof pdf) => ({
  type: "web_fetch_tool_result",
  tool_use_id: use.id,
  content: {
    type: "web_fetch_result",
    url,
    retrieved_at: null,
    content: { type: "document", source, title: "Article", citations: { enabled: true } },
  },
});
const tools = [{ type: "web_fetch_20250910", name: "web_fetch" }];
const search = [{ type: "web_search_20250305", name: "web_search" }];
const stop = (index: number) => ({ type: "content_block_stop", index });
const question = { role: "user" as const, content: "Read " + url, timestamp: 1 };
const text = { type: "text", text: "An answer." };
function respond(events: object[], stop_reason = "end_turn") {
  fixture.guardedFetchMock.mockResolvedValueOnce(
    createSseResponse([
      anthropicMessageStart({ id: "msg_fetch" }),
      ...events.map((e) => ({ ...e })),
      anthropicMessageDelta({ stop_reason }),
      { type: "message_stop" },
    ]),
  );
}
async function request(
  messages: Context["messages"],
  wireTools = tools,
  sessionId = "session",
  observe = vi.fn(),
) {
  const activity: ProviderToolActivity[] = [];
  const options = providerToolResultObserver.set(
    {
      apiKey: "fixture",
      sessionId,
      onPayload: (payload: unknown) => Object.assign({}, payload, { tools: wireTools }),
    },
    observe,
  );
  providerToolActivityObserver.set(options, (e) => activity.push(e));
  const stream = await createAnthropicMessagesTransportStreamFn()(
    makeAnthropicTransportModel(),
    { messages },
    options,
  );
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  const body = fixture.guardedFetchMock.mock.lastCall?.[1]?.body;
  return {
    message: await stream.result(),
    events,
    activity,
    history: JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body)).messages,
  };
}
it("reports running fetch before the document is available on a refusal-buffered route", async ({
  signal,
}) => {
  const started = createDeferred();
  const releaseResult = createDeferred();
  const activity: string[] = [];
  const encoder = new TextEncoder();
  fixture.guardedFetchMock.mockResolvedValueOnce(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              serializeSseEvents([
                anthropicMessageStart({ id: "msg_running" }),
                start(0, use),
                stop(0),
              ]),
            ),
          );
        },
        async pull(controller) {
          await releaseResult.promise;
          controller.enqueue(
            encoder.encode(
              serializeSseEvents([
                start(1, result(html)),
                stop(1),
                start(2, text),
                stop(2),
                anthropicMessageDelta({ stop_reason: "end_turn" }),
                { type: "message_stop" },
              ]),
            ),
          );
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  const options = {
    apiKey: "fixture",
    onPayload: (payload: unknown) => Object.assign({}, payload, { tools }),
  };
  providerToolActivityObserver.set(options, (event) => {
    activity.push(event.status);
    if (event.status === "running") {
      started.resolve();
    }
  });
  const stream = await createAnthropicMessagesTransportStreamFn()(
    makeAnthropicTransportModel({ id: "claude-haiku-5-5" }),
    { messages: [question] },
    options,
  );
  const done = stream.result();
  try {
    await withinTest(
      awaitGateBeforeSettlement(started.promise, done, "ended before reporting fetch"),
      signal,
    );
    expect(activity).toEqual(["running"]);
  } finally {
    releaseResult.resolve();
    await done;
  }
  expect(activity).toEqual(["running", "completed"]);
});

it.each([html, pdf])(
  "shows document citations, records network evidence, and replays a $media_type fetch",
  async (source) => {
    const fetched = result(source);
    const citation = {
      ...(source.type === "base64"
        ? { type: "page_location", start_page_number: 1, end_page_number: 1 }
        : { type: "char_location", start_char_index: 0, end_char_index: 3 }),
      document_title: "Article",
      document_index: 0,
      cited_text: "Art",
      file_id: null,
    };
    respond([
      start(0, { ...use, input: {} }),
      delta(0, { type: "input_json_delta", partial_json: JSON.stringify(use.input) }),
      stop(0),
      start(1, fetched),
      stop(1),
      start(2, text),
      delta(2, { type: "citations_delta", citation }),
      stop(2),
    ]);
    const observe = vi.fn();
    const { message, events, activity } = await request([question], tools, "session", observe);
    const visible = { type: "text", text: text.text + "\n\n[Article](" + url + ")" };
    expect(message.content).toEqual([visible]);
    expect(events.some((e) => e.type.startsWith("toolcall"))).toBe(false);
    expect(events.map((event) => event.type)).not.toContain("provider_tool_activity");
    expect(activity).toEqual(
      ["running", "completed"].map((status) => ({
        type: "provider_tool_activity",
        toolName: "web_fetch",
        toolCallId: use.id,
        status,
      })),
    );
    expect(observe).toHaveBeenCalledExactlyOnceWith({
      toolName: "web_fetch",
      resultContentSource: "network",
    });
    const history = [question, structuredClone(message), question];
    expect((await request(history)).history[1].content).toEqual([use, fetched, visible]);
    expect((await request(history, tools, "different")).history[1].content).toEqual([visible]);
    respond(
      source.type === "base64"
        ? [start(0, { ...text, citations: [citation] }), stop(0)]
        : [start(0, text), delta(0, { type: "citations_delta", citation }), stop(0)],
    );
    const citedHistory = await request(history, []);
    expect(citedHistory.history[1].content).toEqual([use, fetched, visible]);
    expect(citedHistory.message.content).toEqual([visible]);
    expect(citedHistory.activity).toEqual([]);
  },
);

it.each(["url_not_allowed", "url_not_accessible", "max_uses_exceeded"])(
  "replays %s without claiming a successful network fetch",
  async (code) => {
    const failed = {
      type: "web_fetch_tool_result",
      tool_use_id: use.id,
      content: { type: "web_fetch_tool_result_error", error_code: code },
    };
    respond([start(0, use), stop(0), start(1, failed), stop(1), start(2, text), stop(2)]);
    const observe = vi.fn();
    const { message, activity } = await request([question], tools, "session", observe);
    expect(activity.map((e) => e.status)).toEqual(["running", "failed"]);
    expect(observe).not.toHaveBeenCalled();
    expect((await request([question, message, question])).history[1].content).toEqual([
      use,
      failed,
      text,
    ]);
  },
);

it("bounds PDF replay at collection time without truncating the base64 into an invalid PDF", async () => {
  const fetched = result({ ...pdf, data: "AAAA".repeat(300_000) });
  respond([start(0, use), stop(0), start(1, fetched), stop(1)], "pause_turn");
  const { message } = await request([question]);
  expect(message.endTurn).toBe(false);
  expect(JSON.stringify(message).length).toBeLessThan(4096);
  const { history } = await request([question, structuredClone(message)]);
  expect(history[1].content).toEqual([
    use,
    {
      ...fetched,
      content: {
        ...fetched.content,
        content: {
          ...fetched.content.content,
          source: {
            type: "text",
            media_type: "text/plain",
            data: expect.stringContaining("omitted"),
          },
        },
      },
    },
  ]);
});

it("ignores unadmitted fetch events on a search-only turn", async () => {
  respond([start(0, use), stop(0), start(1, result(html)), stop(1), start(2, text), stop(2)]);
  const observe = vi.fn();
  const { message, activity } = await request([question], search, "session", observe);
  expect(activity).toEqual([]);
  expect(message.content).toEqual([text]);
  expect(message.providerReplay).toBeUndefined();
  expect(observe).not.toHaveBeenCalled();
});

it("matches a paused server use to the result in a later request", async () => {
  respond([start(0, use), stop(0)], "pause_turn");
  const { message: paused } = await request([question]);
  expect(paused.endTurn).toBe(false);
  const nextQuestion = { ...question, content: "Use a new topic instead." };
  const abandoned = await request([question, paused, nextQuestion]);
  expect(JSON.stringify(abandoned.history)).not.toContain(use.id);
  expect(abandoned.history.at(-1)).toMatchObject({
    role: "user",
    content: [{ type: "text", text: nextQuestion.content }],
  });
  respond([start(0, result(html)), stop(0), start(1, text), stop(1)]);
  const observe = vi.fn();
  const { activity, history } = await request([question, paused], tools, "session", observe);
  expect(history[1].content).toEqual([use]);
  expect(activity.map((e) => e.status)).toEqual(["completed"]);
  expect(observe).toHaveBeenCalledExactlyOnceWith({
    toolName: "web_fetch",
    resultContentSource: "network",
  });
});

it("reapplies the aggregate document budget and removes extra fields at transcript sanitation", () => {
  const route = { provider: "anthropic", api: "anthropic-messages", model: "claude-fixture" };
  const doc = result({ ...html, data: "x".repeat(33_000) });
  const recorded = {
    ...route,
    type: "anthropic-hosted-web",
    v: 1,
    data: JSON.stringify(
      [doc, doc].map((block) => ({ index: 0, block: { ...block, unwanted: "discard me" } })),
    ),
  };
  const sanitized = sanitizeAnthropicSearchReplay(recorded, route);
  expect(sanitized?.data).toContain("omitted");
  expect(sanitized?.data).not.toContain("discard me");
  expect(sanitized?.data.length).toBeLessThan(35_000);
  expect(sanitizeAnthropicSearchReplay(sanitized, route)).toEqual(sanitized);
});
