import type { AssistantMessage, Context } from "@openclaw/llm-core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import {
  captureAgent,
  makeAssistantMessage,
  makeCall,
  makeTool,
  reply,
} from "../../../agent-core/src/agent-loop.test-support.js";
import { setInternalToolRepeatPolicy } from "../../../agent-core/src/internal-hooks.js";
import { getAiTransportHost } from "../host.js";
import { createZeroUsage } from "../usage.test-support.js";
import {
  anthropicContentBlockDelta,
  anthropicContentBlockStart,
  anthropicMessageDelta,
  anthropicMessageStart,
  createSseResponse,
  installAnthropicTransportTestHost,
  makeAnthropicTransportModel,
} from "./anthropic-transport-stream.test-support.js";

const { buildGuardedModelFetchMock, guardedFetchMock } = vi.hoisted(() => ({
  buildGuardedModelFetchMock: vi.fn(),
  guardedFetchMock: vi.fn(),
}));

let createAnthropicMessagesTransportStreamFn: typeof import("./anthropic-transport-stream.js").createAnthropicMessagesTransportStreamFn;

function signedAs(kind: string): string {
  const field = (number: number, bytes: number[]) => [(number << 3) | 2, bytes.length, ...bytes];
  const label = [...new TextEncoder().encode(kind)];
  const metadata = field(1, [0x08, 0x14, 0x18, 0x02, 0x38, 0x01, ...field(8, label)]);
  const bytes = [0x08, 0x04, ...field(2, [...metadata, ...field(2, [1, 2, 3, 4])])];
  return btoa(String.fromCharCode(...bytes));
}

const update = "Os sete PRs já estão na main.";
const updateSignature = signedAs("narration");
const reasoningSignature = signedAs("thinking");
const displayUpdate = {
  type: "text",
  text: update,
  textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
};
const shownUpdate = {
  type: "text" as const,
  text: update,
  textSignature: JSON.stringify({ v: 1, anthropicProgressUpdate: updateSignature }),
};

async function streamRequest(messages?: Context["messages"], thinkingEnabled = true) {
  const model = makeAnthropicTransportModel();
  const stream = await createAnthropicMessagesTransportStreamFn()(
    model,
    {
      messages: messages ?? [makeUserMessage("did you land the 7 PRs?", 0)],
      tools: [{ name: "wait", description: "wait", parameters: { type: "object" } }],
    },
    { apiKey: "sk-ant-api", ...(thinkingEnabled ? { reasoning: "high" } : {}) },
  );
  const events: Array<{ type: string; contentIndex?: number }> = [];
  for await (const event of stream) {
    events.push(event);
  }
  return { events, result: await stream.result() };
}

function sentAssistantContent(): unknown[] {
  const [, init] = guardedFetchMock.mock.calls.at(-1) ?? [];
  const payload = JSON.parse(String(init?.body)) as {
    messages: Array<{ role: string; content: unknown }>;
  };
  return payload.messages.filter((message) => message.role === "assistant").map((m) => m.content);
}

describe("Anthropic progress updates", () => {
  beforeAll(async () => {
    ({ createAnthropicMessagesTransportStreamFn } =
      await import("./anthropic-transport-stream.js"));
  });

  beforeEach(() => {
    installAnthropicTransportTestHost({
      coreTransportHost: getAiTransportHost(),
      buildModelFetch: buildGuardedModelFetchMock,
      guardedFetch: guardedFetchMock,
    });
  });

  it("shows a progress-update thinking block as text and keeps reasoning hidden", async () => {
    const thinkingDelta = (index: number, thinking: string) =>
      anthropicContentBlockDelta(index, { type: "thinking_delta", thinking });
    const signatureDelta = (index: number, signature: string) =>
      anthropicContentBlockDelta(index, { type: "signature_delta", signature });
    guardedFetchMock.mockResolvedValueOnce(
      createSseResponse([
        anthropicMessageStart({ id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } }),
        anthropicContentBlockStart(0, { type: "thinking", thinking: "", signature: "" }),
        thinkingDelta(0, "Checking the PR states."),
        signatureDelta(0, reasoningSignature),
        { type: "content_block_stop", index: 0 },
        anthropicContentBlockStart(1, { type: "thinking", thinking: "", signature: "" }),
        thinkingDelta(1, update),
        signatureDelta(1, updateSignature),
        { type: "content_block_stop", index: 1 },
        anthropicContentBlockStart(2, { type: "tool_use", id: "toolu_1", name: "wait", input: {} }),
        { type: "content_block_stop", index: 2 },
        anthropicMessageDelta({ stop_reason: "tool_use" }, { input_tokens: 5, output_tokens: 9 }),
        { type: "message_stop" },
      ]),
    );

    const { events, result } = await streamRequest();

    expect(result.content.slice(0, 2)).toEqual([
      {
        type: "thinking",
        thinking: "Checking the PR states.",
        thinkingSignature: reasoningSignature,
      },
      shownUpdate,
    ]);
    const updateEvents = events.filter((event) => event.contentIndex === 1).map((e) => e.type);
    expect(updateEvents.slice(-3)).toEqual(["text_start", "text_delta", "text_end"]);
    expect(updateEvents).not.toContain("thinking_end");
  });

  it("asks for an answer after the denied call when only signed progress follows it", async () => {
    const executed: string[] = [];
    const text = { type: "text" as const, text: "Finished." };
    const { agent, requests } = captureAgent(
      [makeTool("read", executed)],
      { initialState: { model: makeAnthropicTransportModel() } },
      [
        Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
        [makeCall("read", "toolu_denied"), shownUpdate],
        [text],
      ],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Read the file.");
    expect(executed).toHaveLength(19);
    expect(requests).toHaveLength(3);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: [text],
    });
    const history = requests[2] ?? [];
    expect(history.at(-1)).toMatchObject({ operatorMessage: { turnScoped: true } });
    const original = history.findLast((message) => message.role === "assistant");
    expect(original).toMatchObject({ stopReason: "toolUse", openclawSplitAnswer: true });
    expect(original?.content.at(-1)).toEqual(shownUpdate);
    const stored = agent.state.messages.find(
      (message) =>
        message.role === "assistant" &&
        message.content.some((block) => block.type === "toolCall" && block.id === "toolu_denied"),
    );
    expect(stored).toMatchObject({
      openclawSplitAnswer: true,
      content: [expect.objectContaining({ id: "toolu_denied" }), shownUpdate],
    });
    expect(stored).toHaveProperty("openclawDisplayContent", [
      makeCall("read", "toolu_denied"),
      displayUpdate,
    ]);
  });

  it("stores signed progress as commentary during a hosted search pause and before a lookup", async () => {
    const model = makeAnthropicTransportModel();
    const terminal = { ...makeAssistantMessage([shownUpdate]), endTurn: false };
    const lookup = makeCall("lookup", "toolu_lookup");
    const confirmed = { type: "text" as const, text: "Confirmed." };
    const responses = [
      terminal,
      makeAssistantMessage([shownUpdate, lookup]),
      makeAssistantMessage([confirmed]),
    ];
    const { agent, requests } = captureAgent([makeTool("lookup")], {
      initialState: { model },
      streamFn: () => {
        const next = responses.shift();
        if (!next) {
          throw new Error("Unexpected provider request");
        }
        return reply(next);
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Check.");
    expect(requests).toHaveLength(3);
    expect(requests[1]?.at(-1)).toMatchObject({ content: [shownUpdate], endTurn: false });
    expect(requests[2]?.at(-2)).toMatchObject({ content: [shownUpdate, lookup] });
    expect(agent.state.messages.filter((row) => row.role === "assistant")).toMatchObject([
      { content: [shownUpdate], openclawDisplayContent: [displayUpdate] },
      { content: [shownUpdate, lookup], openclawDisplayContent: [displayUpdate, lookup] },
      { content: [confirmed] },
    ]);
  });

  it.each(["pause", "tagged", "plain", "media"])(
    "keeps signed progress separate from the displayed answer without a local lookup (%s)",
    async (mode) => {
      const final = { type: "text" as const, text: "Confirmed." };
      const paused = mode === "pause";
      const media = mode === "media";
      const tagged = mode === "tagged";
      const raw = [
        shownUpdate,
        ...(paused
          ? []
          : [
              {
                ...final,
                text: tagged ? "<final>Confirmed.</final>" : media ? "Draft." : final.text,
              },
            ]),
      ];
      const delivery = { mediaUrls: ["https://example.test/result.png"] };
      const first = {
        ...makeAssistantMessage(raw),
        endTurn: !paused,
        ...(media ? { openclawDelivery: delivery } : {}),
      };
      const { agent, requests } = captureAgent(tagged ? [makeTool("read")] : [], {
        initialState: { model: makeAnthropicTransportModel() },
        streamFn: () => reply(requests.length === 1 ? first : makeAssistantMessage([final])),
      });
      setInternalToolRepeatPolicy(agent, {
        enabled: true,
        recoveryAttempts: 1,
        enforceFinalTag: tagged || media,
      });
      await agent.prompt("Check.");
      expect(requests).toHaveLength(paused ? 2 : 1);
      const stored = agent.state.messages[1];
      expect(stored).toMatchObject({ content: raw });
      if (media) {
        expect(stored).toHaveProperty("openclawDelivery", delivery);
      }
      expect(stored).toHaveProperty(
        "openclawDisplayContent",
        paused || media
          ? [displayUpdate]
          : [
              displayUpdate,
              { ...final, textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
            ],
      );
    },
  );

  it("returns a shown progress update to Anthropic as its signed thinking block", async () => {
    const model = makeAnthropicTransportModel();
    const assistant: AssistantMessage = {
      role: "assistant",
      provider: model.provider,
      api: "anthropic-messages",
      model: model.id,
      stopReason: "toolUse",
      timestamp: 1,
      usage: createZeroUsage(),
      content: [shownUpdate, { type: "toolCall", id: "toolu_1", name: "wait", arguments: {} }],
    };
    const question = makeUserMessage("did you land them?", 0);
    await streamRequest([
      question,
      assistant,
      {
        role: "toolResult",
        toolCallId: "toolu_1",
        toolName: "wait",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 2,
      },
    ]);
    expect(sentAssistantContent()).toEqual([
      [
        { type: "thinking", thinking: update, signature: updateSignature },
        { type: "tool_use", id: "toolu_1", name: "wait", input: {} },
      ],
    ]);

    const completed = {
      ...assistant,
      stopReason: "stop" as const,
      content: [shownUpdate],
    };
    await streamRequest([question, completed, makeUserMessage("thanks", 3)], false);
    expect(sentAssistantContent()).toEqual([[{ type: "text", text: update }]]);
  });

  it("handles 64-bit and malformed varints in progress-update signatures", async () => {
    const hi = Array<number>(9).fill(0xff);
    const raw = atob(updateSignature);
    const sig = (v: number[]) => btoa(String.fromCharCode(0x18, ...v) + raw);
    const sigs = [sig([0x80, 0xc8, 0xe2, 0xe1, 0xc1, 0x33]), sig([...hi, 1]), sig([...hi, 2])];
    const sse = [...sigs, btoa(raw + String.fromCharCode(0x18, 0x80))].flatMap((signature, i) => [
      anthropicContentBlockStart(i, { type: "thinking", thinking: update, signature }),
      { type: "content_block_stop", index: i },
    ]);
    guardedFetchMock.mockResolvedValueOnce(createSseResponse([...sse, { type: "message_stop" }]));
    const types = (await streamRequest()).result.content.map((block) => block.type);
    expect(types).toEqual(["text", "text", "thinking", "thinking"]);
  });
});
