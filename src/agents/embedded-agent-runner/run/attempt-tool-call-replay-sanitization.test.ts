import type { Context } from "@openclaw/llm-core";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { describe, expect, it, vi } from "vitest";
import * as pairingFacts from "../../../../packages/agent-core/src/harness/session/tool-pairing-facts.js";
import * as pairing from "../../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import type { StreamFn } from "../../runtime/index.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { textToolResult } from "../../test-helpers/sparse-transcript.test-support.js";
import { resolveReplayToolCallIdBase } from "../../tool-call-id.js";
import { transformTransportMessages } from "../../transport-message-transform.js";
import { createFakeStream } from "./attempt-stream.test-helpers.js";
import {
  sanitizeReplayToolCallIdsForStream,
  shouldApplyReplayToolCallIdSanitizer,
  wrapStreamFnSanitizeMalformedToolCalls,
} from "./attempt-tool-call-replay-sanitization.js";
import { wrapStreamFnTrimToolCallNames } from "./attempt-tool-call-stream-normalization.js";

type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;
type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;
function requireAssistantMessage(message: AgentMessage | undefined): AssistantMessage {
  if (!message || message.role !== "assistant") {
    throw new Error(`expected assistant message, got ${message?.role ?? "missing"}`);
  }
  return message;
}

function requireToolResultMessage(message: AgentMessage | undefined): ToolResultMessage {
  if (!message || message.role !== "toolResult") {
    throw new Error(`expected toolResult message, got ${message?.role ?? "missing"}`);
  }
  return message;
}

function assistantToolUseSummaries(message: AgentMessage | undefined) {
  const assistant = requireAssistantMessage(message);
  return assistant.content.map((content) => {
    const record = content as unknown as Record<string, unknown>;
    if (record.type !== "toolUse") {
      throw new Error(`expected toolUse content, got ${String(record.type)}`);
    }
    return { type: record.type, id: record.id, name: record.name };
  });
}

function toolResultSummary(message: AgentMessage | undefined) {
  const toolResult = requireToolResultMessage(message);
  const record = toolResult as unknown as Record<string, unknown>;
  return {
    role: toolResult.role,
    toolCallId: toolResult.toolCallId,
    toolUseId: record.toolUseId,
    toolName: toolResult.toolName,
    isError: toolResult.isError,
  };
}

function replayResult(
  toolCallId: string,
  toolName: string,
  text: string,
  toolUseId?: string,
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    ...(toolUseId === undefined ? {} : { toolUseId }),
  } as never;
}

function imageCall(id: string): AgentMessage {
  return {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "toolCall", id, name: "image_generate", arguments: { prompt: "QA lighthouse" } },
    ],
  } as never;
}

function captureStream(content: string | unknown[] = []) {
  return vi.fn((_model: unknown, _context: unknown, _options?: unknown) =>
    createFakeStream({ events: [], resultMessage: { role: "assistant", content } }),
  );
}

function forwardedMessages(
  baseFn: ReturnType<typeof captureStream>,
  index: number,
): AgentMessage[] {
  const call = baseFn.mock.calls[index];
  if (!call) {
    throw new Error("expected replay to reach the stream");
  }
  return (call[1] as { messages: AgentMessage[] }).messages;
}

function sanitizeOpenAIResponsesReplayForStream(messages: AgentMessage[]): AgentMessage[] {
  const baseFn = captureStream();
  const wrapped = wrapStreamFnSanitizeMalformedToolCalls(baseFn as never);
  void wrapped({ api: "openai-responses" } as never, { messages } as never);
  return forwardedMessages(baseFn, 0);
}

it("replays canonical tool pairs across attempts without classifying them and repairs a changed history", () => {
  const classify = vi.spyOn(pairingFacts, "classifyToolPairingFacts");
  const extract = vi.spyOn(pairing, "extractToolCallsFromAssistant");
  try {
    const messages = [
      imageCall("call_a"),
      replayResult("call_a", "image_generate", "saved output"),
    ];
    const model = makeProviderModelFixture({
      api: "openai-responses",
      provider: "openai",
      id: "synthetic",
      baseUrl: "https://example.test",
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      const prepared = sanitizeOpenAIResponsesReplayForStream([...messages]);
      expect(transformTransportMessages(prepared as Context["messages"], model)).toEqual(messages);
      expect(prepared[1]).toBe(messages[1]);
    }
    expect(classify).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    requireToolResultMessage(messages[1]).toolCallId = "orphan";
    const repaired = sanitizeOpenAIResponsesReplayForStream([...messages]);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(repaired[1]).toMatchObject({ toolCallId: "call_a", isError: true });
    expect(JSON.stringify(repaired)).not.toContain("saved output");
  } finally {
    classify.mockRestore();
    extract.mockRestore();
  }
});

describe("sanitizeReplayToolCallIdsForStream", () => {
  it("skips strict stream id sanitization when provider policy opts out", () => {
    expect(
      shouldApplyReplayToolCallIdSanitizer({
        sanitizeToolCallIds: false,
        isOpenAIResponsesApi: false,
      }),
    ).toBe(false);
    expect(
      shouldApplyReplayToolCallIdSanitizer({
        sanitizeToolCallIds: true,
        toolCallIdMode: "strict",
        isOpenAIResponsesApi: false,
      }),
    ).toBe(true);
    expect(
      shouldApplyReplayToolCallIdSanitizer({
        sanitizeToolCallIds: true,
        toolCallIdMode: "strict",
        isOpenAIResponsesApi: true,
      }),
    ).toBe(false);
  });

  it("drops orphaned tool results after strict id sanitization", () => {
    const messages: AgentMessage[] = [
      replayResult("call_function_av7cbkigmk7x1", "read", "stale", "call_function_av7cbkigmk7x1"),
    ];

    expect(
      sanitizeReplayToolCallIdsForStream({
        messages,
        mode: "strict",
        repairToolUseResultPairing: true,
      }),
    ).toStrictEqual([]);
  });

  it("keeps same-turn repeated calls and results aligned after id rewriting", () => {
    const rawId = "exec_0";
    const out = sanitizeReplayToolCallIdsForStream({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "toolUse", id: rawId, name: "exec", input: { cmd: "first" } },
            { type: "toolUse", id: rawId, name: "exec", input: { cmd: "second" } },
          ],
        } as never,
        replayResult(rawId, "exec", "first result", rawId),
        replayResult(rawId, "exec", "second result", rawId),
      ],
      mode: "strict",
      repairToolUseResultPairing: true,
    });

    expect(out.map((message) => message.role)).toEqual(["assistant", "toolResult", "toolResult"]);
    expect(assistantToolUseSummaries(out[0])).toEqual([
      { type: "toolUse", id: "exec0", name: "exec" },
      { type: "toolUse", id: "exec02", name: "exec" },
    ]);
    expect(toolResultSummary(out[1])).toMatchObject({
      toolCallId: "exec0",
      toolUseId: "exec0",
      isError: false,
    });
    expect(toolResultSummary(out[2])).toMatchObject({
      toolCallId: "exec02",
      toolUseId: "exec02",
      isError: false,
    });
  });

  it.each([new Set(["other_tool"])])(
    "preserves signed-thinking replay ids with current tools %s",
    (allowedToolNames) => {
      const rawId = "call_1";
      const out = sanitizeReplayToolCallIdsForStream({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "internal", thinkingSignature: "sig_1" },
              { type: "toolUse", id: rawId, name: "read", input: { path: "." } },
            ],
          } as never,
          replayResult(rawId, "read", "ok", rawId),
        ],
        mode: "strict",
        allowedToolNames,
        preserveReplaySafeThinkingToolCallIds: true,
        repairToolUseResultPairing: true,
      });

      expect(out.map((message) => message.role)).toEqual(["assistant", "toolResult"]);
      expect(requireAssistantMessage(out[0]).content[1]).toMatchObject({
        type: "toolUse",
        id: "call_1",
        name: "read",
      });
      expect(toolResultSummary(out[1])).toEqual({
        role: "toolResult",
        toolCallId: "call_1",
        toolUseId: "call_1",
        toolName: "read",
        isError: false,
      });
    },
  );

  it("keeps real tool results for aborted assistant spans", () => {
    const rawId = "call_function_av7cbkigmk7x1";
    const out = sanitizeReplayToolCallIdsForStream({
      messages: [
        {
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "toolUse", id: rawId, name: "read", input: { path: "." } }],
        } as never,
        replayResult(rawId, "read", "partial", rawId),
        {
          role: "user",
          content: [{ type: "text", text: "retry" }],
        } as never,
      ],
      mode: "strict",
      repairToolUseResultPairing: true,
    });

    expect(out.map((message) => message.role)).toEqual(["assistant", "toolResult", "user"]);
    expect(requireAssistantMessage(out[0]).stopReason).toBe("aborted");
    expect(assistantToolUseSummaries(out[0])).toEqual([
      { type: "toolUse", id: "callfunctionav7cbkigmk7x1", name: "read" },
    ]);
    expect(toolResultSummary(out[1])).toEqual({
      role: "toolResult",
      toolCallId: "callfunctionav7cbkigmk7x1",
      toolUseId: "callfunctionav7cbkigmk7x1",
      toolName: "read",
      isError: false,
    });
  });
});

describe("reused raw tool-call id replay", () => {
  const rawId = "call-exec";
  const model = makeProviderModelFixture({
    api: "openai-completions",
    provider: "localai",
    id: "local-model",
    baseUrl: "https://example.test",
  });

  function toolTurn(id: string): AgentMessage {
    return {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolUse", id, name: "exec", input: {} }],
    } as unknown as AgentMessage;
  }

  // Runs one streamed tool-call response through the trim wrapper and returns the ids
  // the model output carries after ingestion normalization.
  async function ingestStreamedIds(
    history: AgentMessage[],
    ids: string[] = [rawId],
  ): Promise<string[]> {
    const base: StreamFn = () => {
      const message = {
        role: "assistant",
        stopReason: "toolUse",
        content: ids.map((id) => ({ type: "toolCall", id, name: "exec", arguments: {} })),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "toolUse", message: message as never });
      stream.end();
      return stream;
    };
    const wrapped = wrapStreamFnTrimToolCallNames(base, undefined, undefined, (id) =>
      resolveReplayToolCallIdBase(id, "strict"),
    );
    const stream = await wrapped(model, { messages: history } as never);
    const result = (await stream.result()) as { content?: Array<{ type?: string; id?: string }> };
    return (result.content ?? [])
      .filter((block) => block.type === "toolCall")
      .map((block) => block.id ?? "");
  }

  it("assigns one fresh id at ingestion so live continuation and reload replay the same id", async () => {
    const storedTurn = toolTurn(rawId);
    const storedResult = replayResult(rawId, "exec", "done", rawId);
    const stored = [storedTurn, storedResult];
    // Live continuation: stored history already carries the sanitized id.
    const liveHistory = sanitizeReplayToolCallIdsForStream({
      messages: stored,
      mode: "strict",
      repairToolUseResultPairing: true,
    });
    const [liveNewId] = await ingestStreamedIds([...liveHistory]);
    // After reload: the transcript holds the raw id twice.
    const [reloadNewId] = await ingestStreamedIds([...stored]);

    expect(liveNewId).toBeTruthy();
    expect(liveNewId).not.toBe(rawId);
    expect(liveNewId).not.toBe("callexec");
    expect(reloadNewId).toBe(liveNewId);
  });

  it("treats two sibling reused ids as duplicates in the raw form", async () => {
    const [first, second] = await ingestStreamedIds([], [rawId, rawId]);
    expect(first).toBe(rawId);
    expect(second).not.toBe(rawId);
    expect(second).not.toBe("callexec");
  });

  it("compares a reused long id against the capped replay base", async () => {
    const longId = `call_${"a".repeat(60)}`;
    const storedTurn = toolTurn(longId);
    const storedResult = replayResult(longId, "exec", "done", longId);
    const liveHistory = sanitizeReplayToolCallIdsForStream({
      messages: [storedTurn, storedResult],
      mode: "strict",
      repairToolUseResultPairing: true,
    });
    const [liveNewId] = await ingestStreamedIds([...liveHistory], [longId]);
    const [reloadNewId] = await ingestStreamedIds([storedTurn, storedResult], [longId]);

    expect(liveNewId).not.toBe(longId);
    expect(reloadNewId).toBe(liveNewId);
  });
});

describe("wrapStreamFnSanitizeMalformedToolCalls", () => {
  it("rechecks the next request after in-place changes", () => {
    const assistant = imageCall("call_image");
    const messages = [assistant, textToolResult("call_image", "image_generate", "done")];
    const baseFn = captureStream();
    const wrapped = wrapStreamFnSanitizeMalformedToolCalls(baseFn as never);

    void wrapped({ api: "openai-responses" } as never, { messages } as never);
    expect(forwardedMessages(baseFn, 0)).toBe(messages);

    messages.pop();
    void wrapped({ api: "openai-responses" } as never, { messages } as never);
    expect(forwardedMessages(baseFn, 1)[1]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_image",
      isError: true,
      content: [{ type: "text", text: "aborted" }],
    });

    const call = requireAssistantMessage(assistant).content[0];
    if (!call || call.type !== "toolCall") {
      throw new Error("expected image tool call");
    }
    call.name = "";
    void wrapped({ api: "openai-responses" } as never, { messages } as never);
    expect(forwardedMessages(baseFn, 2)).toEqual([]);
  });

  it.each(["openai-responses"])(
    "preserves completed removed-tool history without advertising it to %s",
    (api) => {
      const assistant = {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call_old", name: "removed_plugin", arguments: {} }],
      };
      const result = textToolResult("call_old", "removed_plugin", "completed-action-id", {
        isError: false,
      });
      const tools = [{ name: "read", parameters: { type: "object", properties: {} } }];
      const baseFn = captureStream();
      const wrapped = wrapStreamFnSanitizeMalformedToolCalls(baseFn as never, new Set(["read"]));
      void wrapped({ api } as never, { messages: [assistant, result], tools } as never);
      const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[]; tools: unknown };
      expect(context.messages).toEqual([assistant, result]);
      expect(context.tools).toBe(tools);
    },
  );

  it("preserves valid Bedrock tool calls while merging appended user turns", () => {
    const assistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
    };
    const baseFn = captureStream();
    const wrapped = wrapStreamFnSanitizeMalformedToolCalls(baseFn as never, new Set(["read"]), {
      validateAnthropicTurns: true,
      validateGeminiTurns: false,
      preserveSignatures: true,
      dropThinkingBlocks: false,
    });
    void wrapped(
      { api: "bedrock-converse-stream" } as never,
      {
        messages: [
          assistant,
          { role: "user", content: "earlier" },
          { role: "user", content: "continue" },
        ],
      } as never,
    );
    const context = baseFn.mock.calls[0]?.[1] as { messages: AgentMessage[] };
    expect(context.messages[0]).toBe(assistant);
    expect(context.messages).toEqual([
      assistant,
      {
        role: "user",
        content: [
          { type: "text", text: "earlier" },
          { type: "text", text: "continue" },
        ],
        timestamp: undefined,
      },
    ]);
  });

  it("repairs OpenAI Responses pairing even when replay inputs do not change", () => {
    const messages: AgentMessage[] = [
      imageCall("call_mock_image_generate_2"),
      {
        role: "assistant",
        stopReason: "stop",
        content: "Worked: the QA lighthouse image completed.",
      } as never,
    ];
    const baseFn = captureStream("ok");
    const wrapped = wrapStreamFnSanitizeMalformedToolCalls(
      baseFn as never,
      new Set(["image_generate"]),
      undefined,
      "openai",
    );

    void wrapped({ api: "openai-responses" } as never, { messages } as never, {} as never);

    const forwardedContext = baseFn.mock.calls[0]?.[1] as {
      messages?: AgentMessage[];
    };
    expect(forwardedContext.messages?.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(forwardedContext.messages?.[1]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_mock_image_generate_2",
      toolName: "image_generate",
      isError: true,
      content: [{ type: "text", text: "aborted" }],
    });
  });
});

describe("sanitizeOpenAIResponsesReplayForStream", () => {
  it("preserves completed encrypted reasoning after an async tool fragment and steering", () => {
    const assistant: Omit<AssistantMessage, "content"> = {
      role: "assistant",
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.6-luna",
      responseId: "resp_async",
      stopReason: "toolUse",
      timestamp: 1,
      usage: {
        input: 1,
        output: 1,
        totalTokens: 2,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    const reasoning: AssistantMessage = {
      ...assistant,
      content: [
        {
          type: "thinking",
          thinking: "",
          thinkingSignature: JSON.stringify({
            type: "reasoning",
            id: "rs_async",
            summary: [],
            encrypted_content: "synthetic-completed-reasoning",
          }),
        },
      ],
    };
    const messages: AgentMessage[] = [
      { role: "user", content: "Check the status", timestamp: 0 },
      {
        ...assistant,
        content: [
          { type: "toolCall", id: "call_async", name: "lookup", arguments: {}, async: true },
        ],
      },
      reasoning,
      makeTextToolResult("call_async", "lookup", "Ready", false, 2),
      { role: "user", content: "Include the queued update", timestamp: 3 },
    ];

    const replay = sanitizeOpenAIResponsesReplayForStream(messages);
    expect(replay).toContainEqual(reasoning);
    expect(replay.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "user",
    ]);
  });

  it("normalizes live responses continuations before pi-ai splits ids", () => {
    const longCallId = `call_${"x".repeat(120)}`;
    const longItemId = `notfc_${"y".repeat(120)}`;
    const rawToolCallId = `${longCallId}|${longItemId}`;
    const messages: AgentMessage[] = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: rawToolCallId, name: "noop", arguments: {} }],
      } as never,
      replayResult(rawToolCallId, "noop", "ok"),
    ];

    const out = sanitizeOpenAIResponsesReplayForStream(messages);
    const assistant = out[0] as Extract<AgentMessage, { role: "assistant" }>;
    const toolCall = assistant.content.find(
      (block) =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "toolCall" &&
        typeof (block as { id?: unknown }).id === "string",
    ) as { id: string } | undefined;

    expect(toolCall?.id).toMatch(/^call_[A-Za-z0-9_-]{1,59}\|fc_[A-Za-z0-9_-]{1,61}$/);
    expect(toolCall?.id).not.toBe(rawToolCallId);
    expect((out[1] as Extract<AgentMessage, { role: "toolResult" }>).toolCallId).toBe(toolCall?.id);
  });

  it("repairs dangling OpenAI Responses tool calls from async resume replay", () => {
    const messages: AgentMessage[] = [
      {
        role: "user",
        content: "Image generation check. Generate an image of a QA lighthouse.",
      } as never,
      imageCall("call_mock_image_generate_1"),
      textToolResult(
        "call_mock_image_generate_1",
        "image_generate",
        "Background task started for image generation.",
        { isError: false },
      ) as never,
      {
        role: "custom",
        content: "Image generation started; wait for completion.",
      } as never,
      {
        role: "user",
        content: "The image is ready for the original chat.",
      } as never,
      imageCall("call_mock_image_generate_2"),
      {
        role: "assistant",
        stopReason: "stop",
        content: "Worked: the QA lighthouse image completed.",
      } as never,
    ];

    const out = sanitizeOpenAIResponsesReplayForStream(messages);
    const danglingAssistant = out[5] as AssistantMessage;
    const danglingToolCall = danglingAssistant.content.find(
      (block) =>
        Boolean(block) &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "toolCall",
    ) as { id?: string } | undefined;
    const danglingResult = out[6] as Extract<AgentMessage, { role: "toolResult" }>;

    expect(out.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "custom",
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(danglingResult.toolCallId).toBe(danglingToolCall?.id);
    expect(danglingResult.toolName).toBe("image_generate");
    expect(danglingResult.isError).toBe(true);
    expect(danglingResult.content).toEqual([{ type: "text", text: "aborted" }]);
  });
});
