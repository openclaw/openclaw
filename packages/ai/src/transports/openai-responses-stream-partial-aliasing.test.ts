import { expect, it, vi } from "vitest";
import { collect } from "../../../../test/helpers/async-iterable.js";
import type { ProviderRequestObservation } from "../provider-options.js";
import { createResponsesAssistantOutput } from "../providers/openai-responses-shared.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { AssistantMessageEventStream } from "../utils/event-stream.js";
import { onLlmRequestActivity } from "../utils/llm-request-activity.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import {
  expectReplaceAppendText,
  argumentDelta,
  completedResponse,
  outputItem,
  wireCall,
  wireMessage,
  type TextOrDelta,
} from "./openai-stream-cases.test-support.js";

const model = makeProviderModel("openai-responses", "openai", "gpt-5.5", {
  baseUrl: "https://api.openai.com/v1",
});

const WIRE_TEXT = "夜班巡检记录：雾笛、备用灯与无线电均正常。";

function reasoningThenMessageEvents(firstDelta: string, secondDelta: string): unknown[] {
  const textEvent = (phase: "delta" | "done", text: string) => ({
    type: `response.output_text.${phase}`,
    item_id: "msg_1",
    content_index: 0,
    [phase === "delta" ? "delta" : "text"]: text,
  });
  const summary = { type: "summary_text", text: "Considering the answer." };
  return [
    { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    outputItem("added", { type: "reasoning", id: "rs_1", status: "in_progress" }),
    { type: "response.reasoning_summary_part.added", part: { type: "summary_text", text: "" } },
    { type: "response.reasoning_summary_text.delta", delta: "Considering the answer." },
    { type: "response.reasoning_summary_text.done", text: "Considering the answer." },
    { type: "response.reasoning_summary_part.done", part: summary },
    outputItem("done", { type: "reasoning", id: "rs_1", status: "completed" }),
    outputItem("added", { type: "message", id: "msg_1", status: "in_progress" }, 1),
    {
      type: "response.content_part.added",
      item_id: "msg_1",
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    textEvent("delta", firstDelta),
    textEvent("delta", secondDelta),
    textEvent("done", `${firstDelta}${secondDelta}`),
    outputItem("done", wireMessage("msg_1", `${firstDelta}${secondDelta}`), 1),
    { type: "response.completed", response: { id: "resp_1", status: "completed" } },
  ];
}

async function* sourceOf(events: readonly unknown[]) {
  yield* events;
}

async function runResponses(
  events: readonly unknown[],
  options?: Parameters<typeof processResponsesStream>[4],
) {
  const output = { ...createResponsesAssistantOutput(model), timestamp: 0 };
  const stream = new AssistantMessageEventStream();
  const collected = collect(stream);
  const requestObservation: ProviderRequestObservation = {};
  await processResponsesStream(sourceOf(events), output, stream, model, {
    ...options,
    requestObservation,
  });
  expect(output.diagnostics?.map((item) => item.type) ?? []).not.toContain(
    "provider_response_buffered",
  );
  expect(output.diagnostics?.map((item) => item.type) ?? []).not.toContain(
    "provider_output_snapshot",
  );
  stream.end();
  return { output, emitted: await collected, snapshot: requestObservation.snapshot };
}

it.each([false, true])(
  "observes validated async tool arguments before deferred delivery (streamed=%s)",
  async (streamed) => {
    const pending = { type: "reasoning", id: "rs_pending", summary: [] };
    const call = {
      ...wireCall("lookup", "lookup", '{"query":"cats"}'),
      status: "completed",
      async: true,
    };
    const answer = wireMessage("answer", "live");
    const { snapshot, emitted } = await runResponses(
      [
        outputItem("added", pending, 0),
        outputItem("done", pending, 0),
        outputItem("added", { ...call, arguments: "", status: "in_progress" }, 1),
        ...(streamed ? [argumentDelta(call.id, call.arguments, 1)] : []),
        outputItem("done", call, 1),
        outputItem("added", { ...answer, content: [] }, 2),
        { type: "response.output_text.delta", output_index: 2, item_id: "answer", delta: "live" },
        outputItem("done", answer, 2),
        completedResponse("resp_async", [pending, call, answer]),
      ],
      { asyncToolExecution: true },
    );
    const types = emitted.map((event) => event.type);
    expect(types).toContain("text_delta");
    expect(types.indexOf("toolcall_end")).toBeGreaterThan(types.indexOf("text_delta"));
    expect(snapshot?.kind === "initial").toBe(!streamed);
  },
);

it.each(["refusal", "output_text"] as const)(
  "keeps the first %s snapshot bound without replaying its text",
  async (kind) => {
    const seed = "First.";
    const suffix = " More.";
    const part =
      kind === "refusal"
        ? { type: kind, refusal: seed }
        : { type: kind, text: seed, annotations: [] };
    const { output, emitted, snapshot } = await runResponses([
      outputItem("added", { id: "msg_seed", type: "message", role: "assistant", content: [] }, 0),
      {
        type: "response.content_part.added",
        output_index: 0,
        content_index: 0,
        item_id: "msg_seed",
        part,
      },
      {
        type: `response.${kind}.delta`,
        output_index: 0,
        content_index: 0,
        item_id: "msg_seed",
        delta: suffix,
      },
      outputItem("done", { id: "msg_seed", type: "message", role: "assistant", content: null }, 0),
      completedResponse("resp_seed", []),
    ]);
    expect(
      emitted.filter((event) => event.type === "text_delta").map((event) => event.delta),
    ).toEqual([suffix]);
    expect(output.content).toMatchObject([{ type: "text", text: seed + suffix }]);
    expect(snapshot).toEqual({ kind: "initial", timestamp: expect.any(Number) });
  },
);

it.each([
  { type: "response.content_part.done", part: { type: "output_text", text: "First." } },
  { type: "response.content_part.done", part: { type: "refusal", refusal: "First." } },
  { type: "response.output_text.done", text: "First." },
  { type: "response.refusal.done", refusal: "First." },
])("preserves arrival order before text finalization: %j", async (snapshot) => {
  const refusal = snapshot.type === "response.refusal.done" || snapshot.part?.type === "refusal";
  const answer = refusal
    ? { ...wireMessage("answer", "First."), content: [{ type: "refusal", refusal: "First." }] }
    : wireMessage("answer", "First.");
  const thinking = { type: "reasoning", id: "plan", summary: [] };
  const done = { ...snapshot, output_index: 0, item_id: "answer", content_index: 0 };
  const live = {
    type: "response.reasoning_text.delta",
    output_index: 1,
    item_id: "plan",
    delta: "live",
  };
  for (const liveFirst of [true, false]) {
    const { emitted, snapshot: observed } = await runResponses([
      outputItem("added", { ...answer, content: [] }, 0),
      outputItem("added", thinking, 1),
      {
        type: "response.content_part.done",
        output_index: 0,
        part: { type: "output_text", text: "" },
      },
      { ...done, output_index: 2, item_id: "unknown" },
      ...(liveFirst ? [live, done] : [done, live]),
      outputItem("done", answer, 0),
      outputItem("done", thinking, 1),
      completedResponse("resp", []),
    ]);
    expect(emitted.filter((e) => e.type === "thinking_delta").map((e) => e.delta)).toEqual([
      "live",
    ]);
    expect(emitted.filter((e) => e.type === "text_delta")).toEqual([]);
    expect(emitted.filter((e) => e.type === "text_end").map((e) => e.content)).toEqual(["First."]);
    expect(observed).toEqual({
      kind: liveFirst ? "subsequent" : "initial",
      timestamp: expect.any(Number),
    });
  }
});

it.each([false, true])(
  "uses a populated item as a bound only before live output (live=%s)",
  async (live) => {
    const seed = wireMessage("seed", "snapshot");
    const { snapshot: observed } = await runResponses([
      ...(live
        ? [
            outputItem("added", { type: "reasoning", id: "prior", summary: [] }),
            {
              type: "response.reasoning_text.delta",
              output_index: 0,
              item_id: "prior",
              delta: "plan",
            },
            outputItem("done", { type: "reasoning", id: "prior", summary: [] }),
          ]
        : []),
      outputItem("added", seed, 1),
      outputItem("done", seed, 1),
      completedResponse("resp", []),
    ]);
    expect(observed?.kind === "initial").toBe(!live);
  },
);

it.each([
  { source: "item", text: "\n", buffered: false },
  { source: "item", text: "plan", buffered: true },
  { source: "response.reasoning_summary_part.added", text: " \n", buffered: false },
  { source: "response.reasoning_summary_part.added", text: "plan", buffered: true },
  { source: "response.reasoning_summary_part.done", text: "plan", buffered: true },
  { source: "response.reasoning_summary_text.done", text: "plan", buffered: true },
  { source: "response.reasoning_text.done", text: "plan", buffered: true },
  { source: "response.reasoning_text.done", text: " \n", buffered: false },
  { source: "response.content_part.done", text: "plan", buffered: true },
  { source: "response.content_part.added", text: "plan", buffered: true },
])(
  "classifies reasoning $source before live text (buffered=$buffered)",
  async ({ source, text, buffered }) => {
    for (const retained of [true, false]) {
      const summary = { type: "summary_text", text };
      const item = {
        type: "reasoning",
        id: "reasoning",
        summary: source === "item" ? [summary] : [],
      };
      const part = source.includes("content_part") ? { type: "reasoning_text", text } : summary;
      const snapshot = {
        type: source,
        output_index: 0,
        ...(source.includes("_part.") ? { part } : { text }),
      };
      const { output, snapshot: observed } = await runResponses([
        outputItem("added", item),
        ...(source === "item" ? [] : [snapshot]),
        outputItem("done", { ...item, summary: retained ? [{ type: "summary_text", text }] : [] }),
        outputItem("added", { type: "message", id: "answer", content: [] }, 1),
        { type: "response.output_text.delta", output_index: 1, item_id: "answer", delta: "live" },
        outputItem("done", wireMessage("answer", "live"), 1),
        completedResponse("resp", []),
      ]);
      const reasoning = output.content[0];
      expect(reasoning?.type).toBe("thinking");
      expect(reasoning?.type === "thinking" && reasoning.thinking.trim()).toBe(
        retained ? text.trim() : "",
      );
      expect(output.content[1]).toMatchObject({ type: "text", text: "live" });
      expect(observed?.kind === "initial").toBe(retained && buffered);
    }
  },
);

it("consumer replace/append state stays byte-exact with the wire text", async () => {
  for (const firstDelta of [WIRE_TEXT.slice(0, 9), WIRE_TEXT.slice(0, 2)]) {
    const { output, emitted } = await runResponses(
      reasoningThenMessageEvents(firstDelta, WIRE_TEXT.slice(firstDelta.length)),
    );
    expectReplaceAppendText(emitted, WIRE_TEXT);
    const transportText = output.content
      .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("");
    expect(transportText).toBe(WIRE_TEXT);
    const liveBlocks = new Set(output.content);
    const partialBlocks = emitted.flatMap((event) => (event as TextOrDelta).partial?.content ?? []);
    for (const type of ["text", "thinking"]) {
      const blocks = partialBlocks.filter((block) => block.type === type);
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(liveBlocks.has(block)).toBe(type === "thinking");
      }
    }
  }
});

it("distinguishes physical activity from output advancement and repeated snapshots", async () => {
  const controller = new AbortController();
  const onActivity = vi.fn();
  const unsubscribe = onLlmRequestActivity(controller.signal, onActivity);
  try {
    const snapshot = outputItem("done", {
      id: "reasoning_activity",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Synthetic snapshot" }],
    });
    const hosted = { id: "hosted_activity", type: "web_search_call", status: "completed" };
    const events = [
      { type: "response.created", response: { id: "resp_activity" } },
      { type: "response.in_progress", response: { id: "resp_activity" } },
      outputItem("added", { id: "reasoning_activity", type: "reasoning", summary: [] }),
      {
        type: "response.reasoning_text.delta",
        output_index: 0,
        delta: "Synthetic hidden progress",
      },
      { type: "response.reasoning_text.delta", output_index: 0, delta: "" },
      structuredClone(snapshot),
      structuredClone(snapshot),
      ...(["added", "done", "done"] as const).map((phase) => outputItem(phase, { ...hosted }, 1)),
      completedResponse("resp_activity", []),
    ];
    await runResponses(events, { signal: controller.signal });
    expect(onActivity.mock.calls).toEqual(
      [false, false, true, true, false, true, false, false, false, false, true].map((progress) => [
        progress,
        900_000,
      ]),
    );
  } finally {
    unsubscribe();
  }
});
