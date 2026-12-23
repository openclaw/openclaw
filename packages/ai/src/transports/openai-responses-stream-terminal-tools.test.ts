import type { AssistantMessageEvent } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { makeOpenAIProviderModel } from "../providers/openai-provider.test-support.js";
import { isResponsesOutputLimitToolCallError } from "../providers/openai-responses-terminal-usage.js";
import { createAssistantOutput } from "./assistant-output.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import {
  blockEvent,
  completed,
  outputItem,
  runFixture,
  tool as responseTool,
  toolCall,
} from "./openai-responses-stream-parity.test-helpers.js";
import { failTransportStream } from "./transport-stream-shared.js";

const tool = (slot: number, overrides: Record<string, unknown> = {}) => ({
  ...responseTool(String(slot), JSON.stringify({ slot }), "completed"),
  ...overrides,
});
const added = (slot: number, overrides: Record<string, unknown> = {}) =>
  outputItem("added", tool(slot, { arguments: "", status: "in_progress", ...overrides }), slot);
const done = (slot: number, overrides: Record<string, unknown> = {}) =>
  outputItem("done", tool(slot, overrides), slot);
const argumentEvent = (type: string, slot: number, fields: Record<string, unknown>) => ({
  type: `response.function_call_arguments.${type}`,
  output_index: slot,
  item_id: `fc_${slot}`,
  ...fields,
});
const cipher = "synthetic-ciphertext";

it.each([
  { requests: 3, partial: true },
  { requests: 0, partial: false },
  { requests: 3, billed: 0, partial: false },
])(
  "renders Azure citations and meters the receipt, not output items: %j",
  async ({ requests, billed, partial }) => {
    const model = makeOpenAIProviderModel("azure-openai-responses", {
      provider: "azure-openai-responses",
      baseUrl: "https://example.openai.azure.com/openai/v1",
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    });
    const output = createAssistantOutput(model);
    async function* source() {
      const event = completed("resp", [
        {
          type: "web_search_call",
          id: "ws",
          status: "completed",
          action: { type: "search", query: "weather" },
        },
        {
          type: "message",
          id: "msg",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "Forecast",
              annotations: [
                {
                  type: "url_citation",
                  url: "https://weather.example/",
                  title: "Weather",
                  start_index: 0,
                  end_index: 8,
                },
              ],
            },
          ],
        },
      ]);
      yield {
        ...event,
        response: {
          ...event.response,
          usage: {
            input_tokens: 20,
            output_tokens: 10,
            total_tokens: 30,
            ...(billed === undefined ? {} : { cost_in_usd_ticks: billed }),
          },
          tool_usage: { web_search: { num_requests: requests } },
        },
      };
    }
    await processResponsesStream(source(), output, { push: () => {} }, model);
    expect(output.content).toContainEqual(
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("[Weather](https://weather.example/)"),
      }),
    );
    expect(output.usage.webSearchRequests).toBe(requests);
    expect(output.usage.cost.status === "partial").toBe(partial);
    if (billed === 0) {
      expect(output.usage.cost).toMatchObject({ total: 0, totalOrigin: "provider-billed" });
    }
  },
);

it.each([
  { added: true, itemOnly: false },
  { added: false, itemOnly: true },
  { added: false, itemOnly: false },
])(
  "keeps generated tool-call ids stable and unique (added=$added, item-only=$itemOnly)",
  async ({ added: hasAdded, itemOnly }) => {
    const runOnce = async () => {
      const model = makeOpenAIProviderModel(
        hasAdded || itemOnly ? "openai-responses" : "azure-openai-responses",
      );
      const output = createAssistantOutput(model);
      const events: AssistantMessageEvent[] = [];
      const item = {
        type: "function_call",
        name: "computer",
        arguments: '{"action":"screenshot"}',
        status: "completed",
        ...(itemOnly ? { id: "fc_item_only" } : {}),
      };
      async function* source() {
        if (hasAdded) {
          yield outputItem("added", { ...item, arguments: "", status: "in_progress" }, 0);
        }
        yield outputItem("done", item, 0);
        yield completed("resp_idless", [item]);
      }
      await processResponsesStream(
        source(),
        output,
        { push: (event) => events.push(event) },
        model,
      );
      expect(output.stopReason).toBe("toolUse");
      expect(output.content).toEqual([
        {
          type: "toolCall",
          id: expect.stringMatching(
            itemOnly ? /^call_[0-9a-f]{24}\|fc_item_only$/ : /^call_[0-9a-f]{24}$/,
          ),
          name: "computer",
          arguments: { action: "screenshot" },
        },
      ]);
      expect(events).toMatchObject([
        { type: "toolcall_start", contentIndex: 0 },
        { type: "toolcall_end", contentIndex: 0 },
      ]);
      const block = output.content[0];
      const end = events[1];
      if (block?.type !== "toolCall" || end?.type !== "toolcall_end") {
        throw new Error("missing tool-call lifecycle");
      }
      expect(end.toolCall.id).toBe(block.id);
      return block.id;
    };
    expect(await runOnce()).not.toBe(await runOnce());
  },
);

it.each([
  ["completed", cipher, "completed", undefined],
  ["completed-without-ciphertext", undefined, "completed", undefined],
  ["completed-null-ciphertext", null, "completed", undefined],
  ["length", cipher, "incomplete", undefined],
  ["output-limit-active", cipher, "incomplete", "active"],
  ["output-limit-rejected", cipher, "incomplete", "rejected"],
  ["conflicting-status", cipher, "incomplete", "active"],
  ["malformed-sibling", cipher, "completed", "malformed"],
  ["content-filter", cipher, "incomplete", undefined],
  ["failed", cipher, "failed", undefined],
] as const)(
  "delivers already-completed async calls on %s",
  async (ending, ciphertext, terminal, sibling) => {
    const reasoning = { type: "reasoning", id: "rs_deferred", summary: [] };
    const terminalOutput = [
      { ...reasoning, ...(ciphertext === undefined ? {} : { encrypted_content: ciphertext }) },
      tool(1, { async: true }),
      ...(sibling
        ? [tool(2, sibling === "malformed" ? { arguments: "{" } : { status: "incomplete" })]
        : []),
    ];
    const terminalEvent =
      terminal === "completed"
        ? completed("resp", terminalOutput)
        : {
            type: `response.${terminal}`,
            response: {
              id: "resp",
              status: ending === "conflicting-status" ? "completed" : terminal,
              ...(terminal === "failed"
                ? { error: { code: "server_error", message: "Synthetic failure" } }
                : {
                    output: terminalOutput,
                    incomplete_details: {
                      reason: ending === "content-filter" ? "content_filter" : "max_output_tokens",
                    },
                  }),
            },
          };
    const result = await runFixture(
      [
        { type: "response.output_item.added", output_index: 0, item: reasoning },
        { type: "response.output_item.done", output_index: 0, item: reasoning },
        added(1, { async: true }),
        done(1, { async: true }),
        ...(sibling ? [added(2)] : []),
        ...(sibling === "rejected" ? [done(2, { status: "incomplete" })] : []),
        terminalEvent,
      ],
      { asyncToolExecution: true },
    );
    expect(result.events.filter((event) => event.type === "toolcall_end")).toEqual([
      blockEvent("toolcall_end", 1),
    ]);
    expect(result.error === null).toBe(!sibling && terminal !== "failed");
    if (ending === "content-filter") {
      expect(result.stopReason).toBe("error");
    }
    expect(result.content[0]).toMatchObject({
      type: "thinking",
      encrypted: terminal !== "failed" && typeof ciphertext === "string",
    });
  },
);

it.each([
  [
    "anonymous unindexed completions before ambiguous terminal matching",
    [
      ...[0, 1].flatMap((slot) => {
        const anonymous = { id: undefined, call_id: undefined };
        return [
          { ...added(slot, anonymous), output_index: undefined },
          { type: "response.output_item.done", item: tool(slot, anonymous) },
        ];
      }),
      completed("resp", [tool(0), tool(1)]),
    ],
    expect.any(String),
  ],
  [
    "duplicate terminal calls",
    [added(0), completed("resp", [tool(0), tool(0)])],
    expect.any(String),
  ],
  [
    "active tools from an incomplete response",
    [
      added(0),
      {
        type: "response.incomplete",
        response: { id: "resp", status: "incomplete", output: [tool(0)] },
      },
    ],
    "Responses stream completed with unresolved tool calls",
  ],
] as const)("rejects %s without publishing tool completion", async (_name, events, error) => {
  const result = await runFixture(events);
  expect(result.error).toEqual(error);
  expect(result.events.filter((event) => event.type === "toolcall_end")).toEqual([]);
});

it.each([
  ["with", { provider: "openai", category: "refusal" }],
  ["without", undefined],
] as const)(
  "records a refusal %s a refusal part before an output-limited incomplete call fails",
  async (variant, providerRefusal) => {
    const refusal = {
      type: "message",
      id: "msg_refusal",
      role: "assistant",
      status: "completed",
      content: [{ type: "refusal", refusal: "I cannot help." }],
    };
    const result = await runFixture([
      added(0),
      {
        type: "response.incomplete",
        response: {
          id: "resp",
          status: "incomplete",
          output: [tool(0), ...(variant === "with" ? [refusal] : [])],
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
    ]);
    expect(result.error).toBe("Responses stream completed with unresolved tool calls");
    expect(result.providerRefusal).toEqual(providerRefusal);
  },
);

it.each([
  ["refusal item", false],
  ["refusal completion event", false],
  ["plain answer", true],
] as const)(
  "keeps %s evidence after a rejected incomplete call when the terminal omits it",
  async (kind, recoverable) => {
    const model = makeOpenAIProviderModel("openai-responses");
    const output = createAssistantOutput(model);
    const refusal = { type: "refusal", refusal: "I cannot help." };
    const part =
      kind === "plain answer"
        ? { type: "output_text", text: "Partial answer.", annotations: [] }
        : refusal;
    let error: unknown;
    try {
      await processResponsesStream(
        (async function* () {
          yield added(0);
          yield done(0, { status: "incomplete" });
          yield kind === "refusal completion event"
            ? {
                type: "response.refusal.done",
                output_index: 1,
                item_id: "msg_1",
                content_index: 0,
                refusal: refusal.refusal,
              }
            : outputItem(
                "done",
                {
                  type: "message",
                  id: "msg_1",
                  role: "assistant",
                  status: "completed",
                  content: [part],
                },
                1,
              );
          yield {
            type: "response.incomplete",
            response: {
              id: "resp",
              status: "incomplete",
              output: [tool(0, { status: "incomplete" })],
              incomplete_details: { reason: "max_output_tokens" },
            },
          };
        })(),
        output,
        { push: () => undefined },
        model,
      );
    } catch (cause) {
      error = cause;
    }
    failTransportStream({ stream: { push: () => undefined, end: () => undefined }, output, error });

    expect(error).toBeDefined();
    expect(output.diagnostics?.some(({ type }) => type === "provider_refusal")).toBe(!recoverable);
    expect(isResponsesOutputLimitToolCallError(output)).toBe(recoverable);
  },
);

it("keeps the tool rejection when a drained content-part event has no part", async () => {
  const result = await runFixture([
    added(0),
    done(0, { status: "incomplete" }),
    {
      type: "response.content_part.done",
      output_index: 1,
      item_id: "msg_1",
      content_index: 0,
      part: null,
    },
    {
      type: "response.incomplete",
      response: {
        id: "resp",
        status: "incomplete",
        output: [tool(0, { status: "incomplete" })],
        incomplete_details: { reason: "max_output_tokens" },
      },
    },
  ]);
  expect(result.error).not.toBeNull();
  expect(result.error).not.toMatch(/Cannot read|TypeError/);
  expect(result.providerRefusal).toBeUndefined();
});

it("completes an unindexed call exactly once when its item-done event is missing", async () => {
  const item = tool(0, { arguments: '{"slot":0,"id":9007199254740993}' });
  const result = await runFixture([
    { ...added(0), output_index: undefined },
    completed("resp", [item]),
  ]);
  expect(result.error).toBeNull();
  expect(result.stopReason).toBe("toolUse");
  expect(result.events).toEqual([blockEvent("toolcall_start"), blockEvent("toolcall_end")]);
  expect(result.content).toEqual([
    toolCall("call_0|fc_0", "lookup", { slot: 0, id: "9007199254740993" }),
  ]);
});

it.each([
  ["malformed arguments", { arguments: '{"slot":' }],
  ["incomplete status", { status: "incomplete" }],
  ["changed name", { name: "delete_record" }],
])("rejects a terminal batch with later %s before any tool completes", async (_name, override) => {
  const result = await runFixture([
    added(0),
    added(1),
    completed("resp", [tool(0), tool(1, override)]),
  ]);
  expect(result.error).not.toBeNull();
  expect(result.events.filter((event) => event.type === "toolcall_end")).toEqual([]);
});

it("rejects a changed completed call identity before another active call completes", async () => {
  const result = await runFixture([
    done(0),
    added(1),
    completed("resp", [tool(0, { call_id: "call_conflicting" }), tool(1)]),
  ]);
  expect(result.error).toBe("Responses stream changed output item identity");
  expect(result.events.filter((event) => event.type === "toolcall_end")).toEqual([
    blockEvent("toolcall_end"),
  ]);
});

it.each([false, true])(
  "prefers streamed arguments unless marked unreliable (%s)",
  async (unreliable) => {
    const streamedArgs = JSON.stringify(
      unreliable ? { slot: 9 } : { if_match: '"rev-4"', object_id: "x" },
    );
    const doneArgs = JSON.stringify(
      unreliable ? { slot: 0 } : { if_match: '"rev-1"', object_id: "x" },
    );
    const result = await runFixture([
      added(0),
      argumentEvent("delta", 0, { delta: streamedArgs }),
      ...(unreliable
        ? [
            added(1),
            {
              type: "response.function_call_arguments.delta",
              item_id: "fc_unknown",
              delta: streamedArgs,
            },
          ]
        : [argumentEvent("done", 0, { name: "lookup", arguments: streamedArgs })]),
      done(0, { arguments: doneArgs }),
      completed("resp", [
        tool(0, { arguments: unreliable ? doneArgs : streamedArgs }),
        ...(unreliable ? [tool(1)] : []),
      ]),
    ]);
    expect(result.error).toBeNull();
    expect(result.content[0]).toEqual(
      expect.objectContaining({
        arguments: unreliable ? { slot: 0 } : { if_match: '"rev-4"', object_id: "x" },
      }),
    );
  },
);
