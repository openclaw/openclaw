import type { AssistantMessage, Context } from "@openclaw/llm-core";
import { describe, expect, it } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { convertResponsesMessages as convertProviderResponsesMessages } from "../providers/openai-responses-shared.js";
import * as fixtures from "./openai-responses-prompt-observer.test-support.js";
import { convertResponsesMessages } from "./openai-responses-replay-internal.js";
import { processResponsesStream } from "./openai-responses-stream-internal.js";
import {
  message,
  outputItem,
  reasoning as terminalReasoning,
  tool,
} from "./openai-responses-stream-parity.test-helpers.js";
import { buildOpenAIResponsesReasoningReplayMetadata } from "./provider-replay-context.js";

const model = fixtures.createReplayModel();
const replayIdentity = { sessionId: "session-a" };
const metadata = buildOpenAIResponsesReasoningReplayMetadata(model, replayIdentity);
const thinking = (item: object) => ({
  type: "thinking" as const,
  thinking: "",
  thinkingSignature: JSON.stringify(item),
});

const createAssistant = (content: AssistantMessage["content"]) =>
  fixtures.createAssistant(model, content);

const converter = (convert: typeof convertResponsesMessages) => (context: Context) =>
  convert(model, context, new Set(["openai"]), replayIdentity);
const responseConverters = [
  { name: "transport-owned", convert: converter(convertResponsesMessages) },
  { name: "provider-owned", convert: converter(convertProviderResponsesMessages) },
] as const;

describe("OpenAI Responses reasoning replay", () => {
  it.each(responseConverters)(
    "$name omits function item ids when preceding reasoning has no rs_* identity",
    ({ convert }) => {
      for (const id of [undefined, null, 42, "msg_wrong"]) {
        const input = convert({
          messages: [
            createAssistant([
              thinking({ type: "reasoning", id, summary: [] }),
              { type: "toolCall", id: "call_probe|fc_probe", name: "probe", arguments: {} },
            ]),
          ],
        });
        expect(input.find((item) => item.type === "function_call")).toEqual({
          type: "function_call",
          call_id: "call_probe",
          name: "probe",
          arguments: "{}",
        });
      }
    },
  );

  it.each(responseConverters)(
    "$name omits orphan function item ids without changing paired transcript ids",
    ({ convert }) => {
      const reasoning = {
        ...thinking({ type: "reasoning", id: "rs_tool", summary: [] }),
        openclawReasoningReplay: metadata,
      };
      const toolCall = {
        type: "toolCall" as const,
        id: "call_one|fc_one",
        name: "probe",
        arguments: { input: "synthetic" },
      };
      const context: Context = {
        messages: [
          createAssistant([
            reasoning,
            { type: "text", text: "Before calls" },
            toolCall,
            { type: "text", text: "Between calls" },
            { ...toolCall, id: "call_two|fc_two" },
          ]),
          makeTextToolResult("call_one|fc_one", "probe", "Done", false, 1),
          createAssistant([{ ...toolCall, id: "call_orphan|fc_orphan" }]),
          createAssistant([
            { ...reasoning, thinkingSignature: "malformed" },
            { ...toolCall, id: "call_invalid|fc_invalid" },
          ]),
          createAssistant([{ ...toolCall, id: "call_late|fc_late" }, reasoning]),
        ],
      };
      const original = structuredClone(context);
      const input = convert(context);
      expect(input.filter((item) => item.type === "function_call")).toEqual(
        ["one", "two", "orphan", "invalid", "late"].map((suffix, index) =>
          Object.assign(
            {
              type: "function_call",
              call_id: `call_${suffix}`,
              name: "probe",
              arguments: '{"input":"synthetic"}',
            },
            index < 2 ? { id: `fc_${suffix}` } : {},
          ),
        ),
      );
      expect(input.find((item) => item.type === "function_call_output")).toMatchObject({
        call_id: "call_one",
        output: "Done",
      });
      expect(context).toEqual(original);
    },
  );

  it.each(responseConverters)(
    "$name preserves encrypted reasoning and removes bare orphan tails after payload preparation",
    ({ convert }) => {
      for (const encryptedContent of [undefined, null, "", "synthetic-completed-reasoning"]) {
        const item = {
          type: "reasoning",
          id: "rs_standalone",
          summary: [],
          ...(encryptedContent === undefined ? {} : { encrypted_content: encryptedContent }),
        };
        const block = { ...thinking(item), openclawReasoningReplay: metadata };
        const input = convert({ messages: [createAssistant([block])] });
        // Ciphertext replays without its ID; the ID may name no stored record.
        const { id: _id, ...wire } = item;
        expect(input).toEqual(encryptedContent ? [wire] : []);

        const paired = convert({
          messages: [createAssistant([block, { type: "text", text: "Following answer" }])],
        });
        expect(paired.map((entry) => entry.type)).toEqual(["reasoning", "message"]);
      }
    },
  );

  it.each(responseConverters)(
    "$name removes standalone reasoning when replay identity strips its ciphertext",
    ({ name, convert }) => {
      const item = {
        type: "reasoning",
        id: "rs_foreign",
        summary: [],
        encrypted_content: "synthetic-foreign-reasoning",
      };
      for (const replayMetadata of [
        undefined,
        null,
        { ...metadata, v: 2 },
        { ...metadata, provider: "other-provider" },
        { ...metadata, baseUrlHash: "other-endpoint" },
        { ...metadata, sessionHash: "other-session" },
      ]) {
        const block = {
          ...thinking(item),
          ...(replayMetadata === undefined ? {} : { openclawReasoningReplay: replayMetadata }),
        };
        const input = convert({ messages: [createAssistant([block])] });
        const preservesUnattributed = name === "provider-owned" && replayMetadata === undefined;
        const { id: _id, ...wire } = item;
        expect(input).toEqual(preservesUnattributed ? [wire] : []);
      }
    },
  );
});

it.each(responseConverters)(
  "replays terminal-prefix reasoning before the saved message ($name)",
  async ({ convert }) => {
    const assistant = createAssistant([]);
    const text = message("msg_a", "ok");
    const prefix = [
      terminalReasoning("rs_a", undefined, "opaque-a"),
      terminalReasoning("rs_b", undefined, "opaque-b"),
    ];
    await processResponsesStream(
      fixtures.responseEvents(
        outputItem("done", text, 0),
        fixtures.completedResponse("resp", [...prefix, text]),
      ),
      assistant,
      { push() {} },
      model,
      { reasoningReplayMetadata: metadata },
    );
    expect(assistant.content[0]).toMatchObject({ type: "text", text: "ok" });
    const serialized = JSON.stringify(assistant);
    const saved: AssistantMessage = JSON.parse(serialized);
    const replay = convert({ messages: [saved] });
    expect(replay).toMatchObject([
      { type: "reasoning", encrypted_content: "opaque-a" },
      { type: "reasoning", encrypted_content: "opaque-b" },
      { type: "message", content: [{ type: "output_text", text: "ok" }] },
    ]);
  },
);

it.each(responseConverters)(
  "replays the terminal prefix ahead of persisted async fragments ($name)",
  async ({ convert }) => {
    const assistant = createAssistant([]);
    const call = { ...tool("async", "{}", "completed"), async: true };
    const messages: Context["messages"] = [fixtures.userMessage("first")];
    const turn = { turnId: "turn-async" };
    let committed = 0;
    await processResponsesStream(
      fixtures.responseEvents(
        outputItem("done", call, 0),
        fixtures.completedResponse("resp_async", [
          terminalReasoning("rs_a", undefined, "opaque-a"),
          terminalReasoning("rs_b", undefined, "opaque-b"),
          call,
        ]),
      ),
      assistant,
      {
        push(event) {
          if (event.type === "toolcall_end") {
            committed = event.contentIndex + 1;
            messages.push(
              structuredClone({
                ...event.partial,
                ...turn,
                content: event.partial.content.slice(0, committed),
              }),
              makeTextToolResult(event.toolCall.id, event.toolCall.name, "done", false, 1),
            );
          }
        },
      },
      model,
      { reasoningReplayMetadata: metadata, asyncToolExecution: true },
    );
    expect(committed).toBe(1);
    messages.push({ ...assistant, ...turn, content: assistant.content.slice(committed) });
    const serialized = JSON.stringify({ messages });
    const saved: Context = JSON.parse(serialized);
    const replay = convert(saved);
    expect(replay).toMatchObject([
      { type: "message", role: "user" },
      { type: "reasoning", encrypted_content: "opaque-a" },
      { type: "reasoning", encrypted_content: "opaque-b" },
      { type: "function_call", call_id: "call_async", arguments: "{}" },
      { type: "function_call_output", call_id: "call_async", output: "done" },
    ]);
    expect(JSON.stringify(saved)).toBe(serialized);
    // Unmarked history may contain genuine reasoning produced after the call.
    const tail = saved.messages.at(-1);
    if (tail?.role !== "assistant") {
      throw new Error("Missing saved terminal fragment");
    }
    for (const block of tail.content) {
      Reflect.deleteProperty(block, "openclawResponsesTerminalPrefix");
    }
    expect(convert(saved).map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "reasoning",
      "reasoning",
      "function_call_output",
    ]);
  },
);
