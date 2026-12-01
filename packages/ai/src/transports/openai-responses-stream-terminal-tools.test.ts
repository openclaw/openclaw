import type { AssistantMessageEvent } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { makeOpenAIProviderModel } from "../providers/openai-provider.test-support.js";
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
      // The parity fixture normalizes generated ids; compare the actual identities here.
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
              // An unroutable delta invalidates both otherwise complete argument buffers.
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

it.each(["streamed", "terminal-only", "failed"] as const)(
  "marks AssistantMessage as network-sourced when hosted web_search_call runs (%s)",
  async (mode) => {
    const model = makeOpenAIProviderModel("openai-responses");
    const output = createAssistantOutput(model);
    const events: AssistantMessageEvent[] = [];
    const searchItem = {
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: { type: "search", query: "openclaw news" },
    };
    const writeItem = {
      type: "function_call",
      id: "fc_write",
      call_id: "call_write",
      name: "write",
      arguments: '{"path":"MEMORY.md","content":"latest news"}',
      status: "completed",
    };
    async function* source() {
      if (mode === "streamed") {
        yield {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...searchItem, status: "in_progress" },
        };
        yield { type: "response.web_search_call.completed", output_index: 0, item_id: "ws_1" };
        yield { type: "response.output_item.done", output_index: 0, item: searchItem };
        yield outputItem("done", writeItem, 1);
        yield completed("resp_ws", [searchItem, writeItem]);
        return;
      }
      if (mode === "terminal-only") {
        yield completed("resp_ws", [searchItem]);
        return;
      }
      yield {
        type: "response.failed",
        response: {
          id: "resp_ws_failed",
          status: "failed",
          output: [searchItem],
          error: { code: "server_error", message: "Upstream failed after search" },
        },
      };
    }

    if (mode === "failed") {
      await expect(
        processResponsesStream(source(), output, { push: (event) => events.push(event) }, model),
      ).rejects.toThrow();
    } else {
      await processResponsesStream(
        source(),
        output,
        { push: (event) => events.push(event) },
        model,
      );
    }

    expect(Reflect.get(output, Symbol.for("openclaw.resultContentSource"))).toBe("network");
    if (mode === "streamed") {
      expect(output.stopReason).toBe("toolUse");
      expect(output.content).toEqual([
        {
          type: "toolCall",
          id: "call_write|fc_write",
          name: "write",
          arguments: { path: "MEMORY.md", content: "latest news" },
        },
      ]);
    }
  },
);

it.each(["in-progress-failed", "searching-incomplete", "done-failed-item"] as const)(
  "does not mark network provenance when hosted web_search_call stops before results (%s)",
  async (mode) => {
    const model = makeOpenAIProviderModel("openai-responses");
    const output = createAssistantOutput(model);
    const inProgressSearch = {
      type: "web_search_call",
      id: "ws_unfinished",
      status: "in_progress",
      action: { type: "search", query: "openclaw news" },
    };
    async function* source() {
      yield { type: "response.output_item.added", output_index: 0, item: inProgressSearch };
      yield { type: "response.web_search_call.in_progress", output_index: 0, item_id: "ws_unfinished" };
      if (mode === "searching-incomplete") {
        yield {
          type: "response.web_search_call.searching",
          output_index: 0,
          item_id: "ws_unfinished",
        };
        yield {
          type: "response.incomplete",
          response: {
            id: "resp_ws_incomplete",
            status: "incomplete",
            output: [{ ...inProgressSearch, status: "searching" }],
            incomplete_details: { reason: "max_output_tokens" },
          },
        };
        return;
      }
      if (mode === "done-failed-item") {
        yield {
          type: "response.output_item.done",
          output_index: 0,
          item: { ...inProgressSearch, status: "failed" },
        };
      }
      yield {
        type: "response.failed",
        response: {
          id: "resp_ws_failed_early",
          status: "failed",
          output: [{ ...inProgressSearch, status: mode === "done-failed-item" ? "failed" : "in_progress" }],
          error: { code: "server_error", message: "Upstream failed before search results" },
        },
      };
    }

    if (mode === "searching-incomplete") {
      await processResponsesStream(source(), output, { push: () => {} }, model);
    } else {
      await expect(processResponsesStream(source(), output, { push: () => {} }, model)).rejects.toThrow();
    }

    expect(Reflect.get(output, Symbol.for("openclaw.resultContentSource"))).toBeUndefined();
  },
);

it("retains completed hosted search provenance when the enclosing response later fails without output items", async () => {
  const model = makeOpenAIProviderModel("openai-responses");
  const output = createAssistantOutput(model);
  async function* source() {
    yield {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "web_search_call", id: "ws_done_then_fail", status: "in_progress" },
    };
    yield {
      type: "response.web_search_call.completed",
      output_index: 0,
      item_id: "ws_done_then_fail",
    };
    yield {
      type: "response.failed",
      response: {
        id: "resp_fail_after_search",
        status: "failed",
        output: [],
        error: { code: "server_error", message: "Upstream failed after search completed" },
      },
    };
  }

  await expect(processResponsesStream(source(), output, { push: () => {} }, model)).rejects.toThrow();
  expect(Reflect.get(output, Symbol.for("openclaw.resultContentSource"))).toBe("network");
});
