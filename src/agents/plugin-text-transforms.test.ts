import { getRuntimeContextDataRanges, setRuntimeContextDataRanges } from "@openclaw/llm-core/types";
import { expectDefined } from "@openclaw/normalization-core";
import type { AssistantMessageEvent, Context, Model, ToolCall } from "openclaw/plugin-sdk/llm";
import { expect, it } from "vitest";
import { mergePluginTextTransforms, wrapStreamFnTextTransforms } from "./plugin-text-transforms.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { createQueuedAssistantStream } from "./test-helpers/assistant-event-stream.test-support.js";

const model = {
  api: "openai-responses",
  provider: "test",
  id: "test-model",
} as Model<"openai-responses">;

function makeAssistantMessage(content: string | ToolCall) {
  return makeAgentAssistantMessage({
    content: typeof content === "string" ? [{ type: "text", text: content }] : [content],
    stopReason: typeof content === "string" ? "stop" : "toolUse",
    provider: "test",
  });
}
function toolCall(name: string, args: ToolCall["arguments"]): ToolCall {
  return { type: "toolCall", id: name, name, arguments: args };
}

async function runTransform(
  transforms: Omit<Parameters<typeof wrapStreamFnTextTransforms>[0], "streamFn">,
  context: Context,
  sourceEvents: AssistantMessageEvent[],
) {
  let input: Context | undefined;
  const stream = await wrapStreamFnTextTransforms({
    ...transforms,
    streamFn: (_model, prepared) => {
      input = prepared;
      return createQueuedAssistantStream((push) => sourceEvents.forEach(push));
    },
  })(model, context);
  const events = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { input, events, result: await stream.result() };
}

it("retains an accepted recording only when the input transform preserves its text", async () => {
  const { createReadAudioReceiver, isReadAudioBlock } = await import("./read-audio.js");
  const receive = expectDefined(
    createReadAudioReceiver(new AbortController().signal, true, true),
    "audio receiver",
  );
  const clip = receive({ data: Buffer.from("clip"), mimeType: "audio/wav" });
  const { input } = await runTransform(
    { input: [{ from: "unrelated", to: "changed" }] },
    {
      messages: [
        {
          role: "toolResult",
          toolCallId: "clip",
          toolName: "read",
          content: [clip, { type: "text", text: "unrelated" }],
          isError: false,
          timestamp: 1,
        },
      ],
    },
    [{ type: "done", reason: "stop", message: makeAssistantMessage("done") }],
  );
  const message = input?.messages[0];
  if (message?.role !== "toolResult" || message.content[0]?.type !== "text") {
    throw new Error("missing tool result");
  }
  expect(isReadAudioBlock(message.content[0])).toBe(true);
  expect(message.content[1]).toEqual({ type: "text", text: "changed" });
});

it.each([undefined, false])(
  "transforms transport text with system prompt option %s",
  async (transformSystemPrompt) => {
    const { input, events, result } = await runTransform(
      {
        ...mergePluginTextTransforms(
          { input: [{ from: /red basket/g, to: "paper ticket" }] },
          {
            input: [{ from: "paper ticket", to: "blue basket" }],
            output: [
              { from: /blue basket/g, to: "red basket" },
              { from: /right shelf/g, to: "left shelf" },
            ],
          },
        ),
        transformSystemPrompt,
      },
      {
        systemPrompt: "Use red basket",
        messages: [
          { role: "user", content: "Use red basket" },
          {
            role: "user",
            content: [
              { type: "text", text: "Use red basket" },
              { type: "image", url: "data:image/png;base64,abc" },
            ],
          },
        ],
      } as Context,
      [
        {
          type: "text_delta",
          contentIndex: 0,
          delta: "blue basket on the right shelf",
          partial: makeAssistantMessage("blue basket on the right shelf"),
        },
        {
          type: "done",
          reason: "stop",
          message: makeAssistantMessage("final blue basket on the right shelf"),
        },
      ],
    );

    expect(input?.systemPrompt).toBe(
      transformSystemPrompt === false ? "Use red basket" : "Use blue basket",
    );
    expect(input?.messages).toEqual([
      { role: "user", content: "Use blue basket" },
      {
        role: "user",
        content: [
          { type: "text", text: "Use blue basket" },
          { type: "image", url: "data:image/png;base64,abc" },
        ],
      },
    ]);
    expect(events[0]).toMatchObject({ type: "text_delta", delta: "red basket on the left shelf" });
    expect(result.content).toEqual([{ type: "text", text: "final red basket on the left shelf" }]);
  },
);

it("omits a mixed replacement without losing the next independently labelled quote", async () => {
  const text = 'Keep: "first" and "second".';
  const message = { role: "user" as const, timestamp: 0, content: text };
  const ranges = ['"first"', '"second"'].map((quote) => ({
    start: text.indexOf(quote),
    end: text.indexOf(quote) + quote.length,
  }));
  setRuntimeContextDataRanges(message, ranges);
  const { input } = await runTransform(
    { input: [{ from: /: "first"/, to: ": rewritten" }] },
    { messages: [message] },
    [{ type: "done", reason: "stop", message: makeAssistantMessage("ok") }],
  );
  const row = input?.messages[0];
  if (row?.role !== "user" || typeof row.content !== "string") {
    throw new Error("expected the rewritten carrier");
  }
  const rewritten = row.content;
  expect(rewritten).toBe('Keep: rewritten and "second".');
  expect(
    getRuntimeContextDataRanges(row)?.map(({ start, end }) => rewritten.slice(start, end)),
  ).toEqual(['"second"']);
  expect(getRuntimeContextDataRanges({ ...row, content: "A later rewrite" })).toBeUndefined();
  expect(getRuntimeContextDataRanges(message)).toEqual(ranges);
});

it("applies output replacements to structured tool-call arguments", async () => {
  const partialToolCall = toolCall("search", {
    query: "[MASKED]",
    nested: { note: "ask [MASKED] again" },
    entries: ["[MASKED]", 7],
  });
  const finalToolCall = toolCall("send_msg", { text: "[MASKED]" });
  const partial = makeAssistantMessage(partialToolCall);
  const { events, result } = await runTransform(
    { output: [{ from: /\[MASKED\]/g, to: "John" }] },
    { messages: [] },
    [
      { type: "toolcall_delta", contentIndex: 0, delta: '{"query":"[MASKED]"}', partial },
      { type: "toolcall_end", contentIndex: 0, toolCall: partialToolCall, partial },
      { type: "done", reason: "toolUse", message: makeAssistantMessage(finalToolCall) },
    ],
  );
  const deltaEvent = events.find((event) => event.type === "toolcall_delta");
  const expectedTool = {
    name: "search",
    arguments: {
      query: "John",
      nested: { note: "ask John again" },
      entries: ["John", 7],
    },
  };
  expect(deltaEvent?.delta).toBe('{"query":"[MASKED]"}');
  expect(deltaEvent?.partial?.content[0]).toMatchObject(expectedTool);

  const endEvent = events.find((event) => event.type === "toolcall_end");
  expect(endEvent?.toolCall?.name).toBe(expectedTool.name);
  expect(endEvent?.toolCall?.arguments).toEqual(expectedTool.arguments);

  expect(result.content[0]).toMatchObject({
    name: "send_msg",
    arguments: { text: "John" },
  });
});
