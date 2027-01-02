import { assert, beforeEach, expect, it, vi } from "vitest";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { BlockReplyContext, GetReplyOptions, ReplyPayload } from "../types.js";
import { setupCliExecutionTest } from "./agent-runner-execution-cli.test-support.js";
import { loadActualRunCliAgentForTest } from "./agent-runner-execution.test-support.js";
import { prepareCliReplyPayload } from "./cli-reply-payload.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

const {
  state,
  execute,
  mockEvents: mockCliEvents,
} = await setupCliExecutionTest("claude-opus-4-6");

const scriptedCliProgram = String.raw`
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (!input.trim()) process.exit(2);
  const textDelta = (text) => ({ type: "content_block_delta", delta: { type: "text_delta", text } });
  const events = [
    { type: "init", session_id: "scripted-commentary" },
    ...[
      textDelta("The subprocess findings are durable."),
      { type: "content_block_start", index: 1,
        content_block: { type: "tool_use", id: "tool-scripted", name: "Read", input: {} } },
      textDelta("Subprocess final answer."),
      { type: "message_stop" },
    ].map((event) => ({ type: "stream_event", event })),
    { type: "result", session_id: "scripted-commentary", result: "Subprocess final answer." },
  ];
  process.stdout.write(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
});
`;

const cliBackendConfig = {
  command: process.execPath,
  args: ["-e", scriptedCliProgram],
  input: "stdin" as const,
  output: "jsonl" as const,
  jsonlDialect: "claude-stream-json" as const,
  sessionMode: "none" as const,
  systemPromptWhen: "never" as const,
};

beforeEach(() => {
  cliBackendConfig.args = ["-e", scriptedCliProgram];
  const backend = {
    id: "claude-cli",
    modelProvider: "anthropic",
    pluginId: "anthropic",
    bundleMcp: false,
    contextEngineHostCapabilities: ["thread-bootstrap-projection"] as const,
    config: cliBackendConfig,
  };
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: ({ backend: id }) =>
      id === backend.id ? { pluginId: backend.pluginId, backend } : undefined,
    resolveRuntimeCliBackends: () => [backend],
  });
});

function executeCliTurn(opts: InternalGetReplyOptions, blockStreamingEnabled: boolean) {
  return execute(
    opts,
    {
      agentId: "agent",
      sessionKey: "agent:agent:main",
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
      timeoutMs: 10_000,
    },
    { commandBody: "hi", blockStreamingEnabled, sessionKey: "agent:agent:main" },
  );
}

type ScriptedMessage = { blocks: Array<string | { tool: string }>; result?: string };

function scriptCliMessages(messages: ScriptedMessage[]) {
  const events: unknown[] = [{ type: "init", session_id: "scripted-notes" }];
  for (const [messageIndex, { blocks, result }] of messages.entries()) {
    const stream = (event: Record<string, unknown>) => events.push({ type: "stream_event", event });
    stream({ type: "message_start", message: { id: `message-${messageIndex}` } });
    for (const [index, block] of blocks.entries()) {
      const text = typeof block === "string";
      stream({
        type: "content_block_start",
        index,
        content_block: text
          ? { type: "text", text: "" }
          : { type: "tool_use", id: block.tool, name: "Read", input: {} },
      });
      if (text) {
        stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: block } });
      }
      stream({ type: "content_block_stop", index });
    }
    stream({ type: "message_stop" });
    if (result !== undefined) {
      events.push({ type: "result", session_id: "scripted-notes", result });
    }
  }
  const output = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
    cliBackendConfig.args = [
      "-e",
      `process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(${JSON.stringify(output)}))`,
    ];
    return (await loadActualRunCliAgentForTest())(params);
  });
}

function useRawBlockDelivery() {
  state.createBlockReplyDeliveryHandlerMock.mockImplementationOnce(
    (params: { onBlockReply: NonNullable<GetReplyOptions["onBlockReply"]> }) => params.onBlockReply,
  );
}

type Callback<K extends keyof GetReplyOptions> = NonNullable<GetReplyOptions[K]>;
function replySpies() {
  return {
    onBlockReply: vi.fn<Callback<"onBlockReply">>(async () => undefined),
    onPreparedBlockReply: vi.fn<Callback<"onPreparedBlockReply">>(async () => undefined),
    onPartialReply: vi.fn<Callback<"onPartialReply">>(async () => undefined),
    onItemEvent: vi.fn<Callback<"onItemEvent">>(async () => undefined),
  };
}

function mockCommentary(source: string, itemId: string, finalText: string) {
  mockCliEvents(
    [["item", { kind: "preamble", itemId, progressText: source }]],
    [{ text: finalText }],
    {},
    (params) => {
      expect(params.emitCommentaryText).toBe(true);
    },
  );
}

it("delivers commentary from a real JSONL CLI subprocess", async () => {
  useRawBlockDelivery();
  state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) =>
    (await loadActualRunCliAgentForTest())(params),
  );
  const { onBlockReply } = replySpies();
  const result = await executeCliTurn({ onBlockReply }, true);

  expect(state.runCliAgentMock.mock.calls[0]?.[0]).toMatchObject({ emitCommentaryText: true });
  assert(result.kind === "success");
  expect(result.runResult.payloads).toEqual([{ text: "Subprocess final answer." }]);
  expect(onBlockReply).toHaveBeenCalledOnce();
  expect(onBlockReply.mock.calls[0]?.[0]).toMatchObject({
    text: "The subprocess findings are durable.",
  });
});

it("keeps draft-owned CLI commentary out of completed answer blocks", async () => {
  useRawBlockDelivery();
  scriptCliMessages([
    { blocks: ["Checking.", { tool: "one" }] },
    { blocks: ["First answer."], result: "First answer." },
    { blocks: ["Counting.", { tool: "two" }] },
    { blocks: ["Second answer."], result: "Second answer." },
  ]);
  const { onBlockReply, onItemEvent } = replySpies();
  const opts = {
    onBlockReply,
    onItemEvent,
    commentaryProgressEnabled: true,
    draftOwnsCommentaryProgress: true,
  };
  const result = await executeCliTurn(opts, true);
  assert(result.kind === "success");
  expect(
    onItemEvent.mock.calls
      .filter(([item]) => item.kind === "preamble")
      .map(([item]) => [item.progressText, item.suppressDurableProgress]),
  ).toEqual([
    ["Checking.", undefined],
    ["Counting.", undefined],
  ]);
  expect(onBlockReply).not.toHaveBeenCalled();
  expect(result.runResult.payloads?.map((payload) => payload.text)).toEqual([
    "First answer.",
    "Second answer.",
  ]);
});

it.each([true, false])(
  "delivers pre-tool attachments once while a draft owns the public milestone (blocks=%s)",
  async (blocks) => {
    useRawBlockDelivery();
    const sources = ["/tmp/weekly.pdf", "https://example.invalid/export.csv?sig=test"];
    scriptCliMessages([
      { blocks: ["Checking.\nMEDIA:" + sources[0] + "\nMEDIA:" + sources[1], { tool: "one" }] },
      { blocks: ["Done."], result: "Done." },
    ]);
    const { onBlockReply, onItemEvent } = replySpies();
    const result = await executeCliTurn(
      {
        onBlockReply,
        onItemEvent,
        commentaryProgressEnabled: true,
        draftOwnsCommentaryProgress: true,
      },
      blocks,
    );
    assert(result.kind === "success");
    expect(onBlockReply.mock.calls.map(([reply]) => isReplyPayloadTerminalContent(reply))).toEqual([
      false,
    ]);
    expect(onBlockReply.mock.calls.map(([reply]) => [reply.mediaUrls, reply.text])).toEqual([
      [sources, undefined],
    ]);
    expect(
      onItemEvent.mock.calls
        .filter(([item]) => item.kind === "preamble")
        .map(([item]) => item.progressText),
    ).toEqual(["Checking."]);
    expect(result.runResult.payloads).toEqual([{ text: "Done." }]);
  },
);

it("delivers a pre-tool file through the durable tool route when a queued draft has no block callbacks", async () => {
  const file = "/tmp/weekly.pdf";
  scriptCliMessages([
    { blocks: ["Checking.\nMEDIA:" + file, { tool: "one" }] },
    { blocks: ["Done."], result: "Done." },
  ]);
  const { onItemEvent } = replySpies();
  const onToolResult = vi.fn<Callback<"onToolResult">>(async () => true);
  const result = await executeCliTurn(
    {
      onItemEvent,
      onToolResult,
      commentaryProgressEnabled: true,
      draftOwnsCommentaryProgress: true,
    },
    false,
  );
  assert(result.kind === "success");
  expect(
    onToolResult.mock.calls.map(([reply]) => [
      reply.mediaUrls,
      reply.text,
      isReplyPayloadTerminalContent(reply),
    ]),
  ).toEqual([[[file], undefined, false]]);
  expect(result.runResult.payloads).toEqual([{ text: "Done." }]);
});

it("still delivers completed assistant blocks when a draft owns CLI milestones", async () => {
  useRawBlockDelivery();
  mockCliEvents(
    [
      ["item", { kind: "preamble", itemId: "progress-1", progressText: "Checking." }],
      ["assistant", { completedText: "Answer block.", assistantMessageIndex: 0 }],
    ],
    [{ text: "Done." }],
    {},
  );
  const { onBlockReply, onItemEvent } = replySpies();
  const opts = {
    onBlockReply,
    onItemEvent,
    commentaryProgressEnabled: true,
    draftOwnsCommentaryProgress: true,
  };
  await executeCliTurn(opts, true);
  expect(onBlockReply.mock.calls.map(([payload]) => payload.text)).toEqual(["Answer block."]);
  expect(onItemEvent).toHaveBeenCalledExactlyOnceWith({
    kind: "preamble",
    itemId: "progress-1",
    progressText: "Checking.",
  });
});

const progressNotes = Array.from({ length: 13 }, (_, index) => ({
  blocks: [`Progress note ${index + 1}.`, { tool: `tool-${index + 1}` }],
}));
const answer = "**It probably did not work.**\n\n- First detail.\n- Second detail.";

it.each<{
  name: string;
  messages: ScriptedMessage[];
  preview?: boolean;
  expected: string[];
  expectedMedia?: string[];
  expectedVoice?: boolean;
}>([
  {
    name: "sends only the answer after a run of progress notes",
    messages: [...progressNotes, { blocks: [answer], result: answer }],
    expected: [answer],
  },
  {
    name: "sends only the text after a tool call inside one message",
    messages: [{ blocks: ["Checking.", { tool: "tool-1" }, "Done."], result: "Done." }],
    expected: ["Done."],
  },
  {
    name: "keeps a multi-block answer whole",
    messages: [
      { blocks: ["Checking.", { tool: "tool-1" }] },
      { blocks: ["Part one. ", "Part two."], result: "Part one. Part two." },
    ],
    expected: ["Part one. Part two."],
  },
  {
    name: "keeps an answer that was completed before background work resumed",
    messages: [
      { blocks: ["First answer."], result: "First answer." },
      { blocks: ["Checking.", { tool: "tool-1" }] },
      { blocks: ["Second answer."], result: "Second answer." },
    ],
    expected: ["First answer.", "Second answer."],
  },
  {
    name: "omits notes from every completed answer",
    messages: [
      { blocks: ["Checking.", { tool: "tool-1" }] },
      { blocks: ["First answer."], result: "First answer." },
      { blocks: ["Checking again.", { tool: "tool-2" }] },
      { blocks: ["Second answer."], result: "Second answer." },
    ],
    expected: ["First answer.", "Second answer."],
  },
  {
    name: "keeps attachments declared in omitted notes",
    messages: [
      {
        blocks: [
          "Here are the files.\nMEDIA:https://example.com/chart.png\n[report](file:///tmp/my%20report.pdf)",
          { tool: "tool-1" },
        ],
      },
      {
        blocks: ["Both are ready.\nMEDIA:https://example.com/chart.png"],
        result: "Both are ready.\nMEDIA:https://example.com/chart.png",
      },
    ],
    expected: ["Both are ready."],
    expectedMedia: ["/tmp/my report.pdf", "https://example.com/chart.png"],
  },
  {
    name: "sends a repeated answer again after more tool work",
    messages: [
      { blocks: ["Tests pass."], result: "Tests pass." },
      { blocks: ["Rerunning.", { tool: "tool-1" }] },
      { blocks: ["Tests pass."], result: "Tests pass." },
    ],
    expected: ["Tests pass.", "Tests pass."],
  },
  {
    name: "keeps a voice tag for audio repeated in the answer",
    messages: [
      { blocks: ["[[audio_as_voice]]\nMEDIA:/tmp/note.ogg", { tool: "tool-1" }] },
      { blocks: ["Listen.\nMEDIA:/tmp/note.ogg"], result: "Listen.\nMEDIA:/tmp/note.ogg" },
    ],
    expected: ["Listen."],
    expectedMedia: ["/tmp/note.ogg"],
    expectedVoice: true,
  },
  {
    name: "keeps a voice tag for audio declared only in the answer",
    messages: [
      { blocks: ["[[audio_as_voice]] Recording.", { tool: "tool-1" }] },
      { blocks: ["Listen.\nMEDIA:/tmp/note.ogg"], result: "Listen.\nMEDIA:/tmp/note.ogg" },
    ],
    expected: ["Listen."],
    expectedMedia: ["/tmp/note.ogg"],
    expectedVoice: true,
  },
  {
    name: "keeps streamed text when the run ends without a result",
    messages: [{ blocks: ["Checking.", { tool: "tool-1" }] }, { blocks: ["Partial answer."] }],
    expected: ["Checking.\n\nPartial answer."],
  },
  {
    name: "keeps text that a live preview already showed",
    messages: [
      { blocks: ["Checking.", { tool: "tool-1" }] },
      { blocks: ["Done."], result: "Done." },
    ],
    preview: true,
    expected: ["Checking.\n\nDone."],
  },
])("$name", async ({ messages, preview, expected, expectedMedia = [], expectedVoice }) => {
  scriptCliMessages(messages);
  const { onPartialReply } = replySpies();
  const result = await executeCliTurn(preview ? { onPartialReply } : {}, false);
  assert(result.kind === "success");
  const replies = result.runResult.payloads?.map((payload) =>
    prepareCliReplyPayload(payload.text ?? ""),
  );
  expect(replies?.map((reply) => reply.text)).toEqual(expected);
  expect(replies?.flatMap((reply) => reply.mediaUrls ?? [])).toEqual(expectedMedia);
  expect(replies?.some((reply) => reply.audioAsVoice === true)).toBe(expectedVoice ?? false);
});

it.each([
  {
    source: "[[reply_to:target]] [[audio_as_voice]] The durable findings live here.",
    expected: {
      text: "The durable findings live here.",
      replyToId: "target",
      replyToTag: true,
      audioAsVoice: true,
    },
  },
  {
    source: "Literal `[[reply_to:target]] [[audio_as_voice]]` findings.",
    expected: {
      text: "Literal `[[reply_to:target]] [[audio_as_voice]]` findings.",
      replyToId: undefined,
      audioAsVoice: undefined,
    },
  },
])(
  "prepares completed CLI commentary for block streaming: $source",
  async ({ source, expected }) => {
    useRawBlockDelivery();
    mockCommentary(source, "commentary-durable-1", "Short final wrap-up.");

    const { onBlockReply, onPreparedBlockReply, onItemEvent } = replySpies();
    const result = await executeCliTurn(
      {
        onBlockReply,
        onPreparedBlockReply,
        onItemEvent,
        commentaryProgressEnabled: false,
        progressPreambleEnabled: true,
      },
      true,
    );

    await vi.waitFor(() => {
      expect(onPreparedBlockReply).toHaveBeenCalledOnce();
      expect(onPreparedBlockReply.mock.calls[0]?.[0].payload).toMatchObject(expected);
      expect(onBlockReply).not.toHaveBeenCalled();
      expect(onItemEvent).toHaveBeenCalledExactlyOnceWith({
        itemId: "commentary-durable-1",
        kind: "preamble",
        progressText: source,
        suppressDurableProgress: true,
      });
    });
    assert(result.kind === "success");
    expect(result.runResult.payloads).toEqual([{ text: "Short final wrap-up." }]);
  },
);

it.each(["raw", "prepared", "both"] as const)(
  "forwards native CLI input through the %s sink without model normalization",
  async (mode) => {
    useRawBlockDelivery();
    const button = {
      label: "Blue",
      action: { type: "question", questionId: "question-1", optionValue: "Blue" },
    } as const;
    const nativePayload: ReplyPayload = setReplyPayloadMetadata(
      {
        text: "Which color?",
        presentation: { blocks: [{ type: "buttons", buttons: [button] }] },
      },
      { deliverDespiteSourceReplySuppression: true },
    );
    const nativeContext: BlockReplyContext = {
      assistantMessageIndex: 11,
      deliveryIntentId: "native-question-1",
    };
    const { onBlockReply, onPreparedBlockReply, onPartialReply } = replySpies();
    const onToolResult = vi.fn<NonNullable<GetReplyOptions["onToolResult"]>>(async () => true);
    state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      if (mode !== "prepared") {
        expect(params.onBlockReply).toBe(onBlockReply);
      }
      await params.onBlockReply?.(nativePayload, nativeContext);
      await params.onPartialReply?.({ text: "Fallback question" });
      await params.onToolResult?.({ text: "Queued question" });
      return { payloads: [{ text: "Answered." }], meta: {} };
    });

    await executeCliTurn(
      {
        ...(mode !== "prepared" ? { onBlockReply } : {}),
        ...(mode !== "raw" ? { onPreparedBlockReply } : {}),
        onPartialReply,
        onToolResult,
      },
      false,
    );

    if (mode === "prepared") {
      expect(onBlockReply).not.toHaveBeenCalled();
      expect(onPreparedBlockReply).toHaveBeenCalledOnce();
      const [plan, context] = onPreparedBlockReply.mock.calls[0]!;
      expect(plan.payload).toMatchObject(nativePayload);
      expect(plan.payload.replyToId).toBeUndefined();
      expect(getReplyPayloadMetadata(plan.payload)?.deliverDespiteSourceReplySuppression).toBe(
        true,
      );
      expect(context).toBe(nativeContext);
    } else {
      expect(onBlockReply).toHaveBeenCalledExactlyOnceWith(nativePayload, nativeContext);
      expect(onPreparedBlockReply).not.toHaveBeenCalled();
    }
    expect(onPartialReply).toHaveBeenCalledWith({ text: "Fallback question" });
    expect(onToolResult).toHaveBeenCalledWith({ text: "Queued question" });
  },
);

it.each(
  [false, true].flatMap((completed) =>
    ["NO_REPLY", "An ordinary caption."].map((text) => ({ text, completed })),
  ),
)(
  "keeps prepared CLI payload facts through normalization (completed=$completed): $text",
  async ({ text, completed }) => {
    const { createBlockReplyDeliveryHandler } =
      await vi.importActual<typeof import("./reply-delivery.js")>("./reply-delivery.js");
    const normalizeMediaPaths = vi.fn(async (payload: ReplyPayload) => {
      expect(payload.mediaUrls).toEqual(["https://example.invalid/attachment.txt"]);
      return copyReplyPayloadMetadata(payload, {
        ...payload,
        text: "Attachment preparation failed.",
        mediaUrl: undefined,
        mediaUrls: undefined,
      });
    });
    state.createBlockReplyDeliveryHandlerMock.mockImplementationOnce(
      (params: Parameters<typeof createBlockReplyDeliveryHandler>[0]) =>
        createBlockReplyDeliveryHandler({ ...params, normalizeMediaPaths }),
    );
    state.runCliAgentMock.mockImplementationOnce(async (params: { runId: string }) => {
      const { emitAgentEvent } = await import("../../infra/agent-events.js");
      emitAgentEvent({
        runId: params.runId,
        stream: completed ? "assistant" : "item",
        data: completed
          ? {
              completedText: `${text}\nMEDIA:https://example.invalid/attachment.txt`,
              assistantMessageIndex: 0,
            }
          : {
              kind: "preamble",
              itemId: "commentary-silence",
              progressText: `${text}\nMEDIA:https://example.invalid/attachment.txt`,
            },
      });
      return { payloads: [{ text: "Final answer." }], meta: {} };
    });
    const { onPreparedBlockReply } = replySpies();

    await executeCliTurn({ onPreparedBlockReply }, !completed);

    expect(normalizeMediaPaths).toHaveBeenCalledOnce();
    expect(onPreparedBlockReply).toHaveBeenCalledOnce();
    expect(onPreparedBlockReply.mock.calls[0]?.[0].payload.text).toBe(
      "Attachment preparation failed.",
    );
  },
);

it("delivers commentary payloads without block streaming", async () => {
  useRawBlockDelivery();
  mockCommentary("A durable commentary update.", "commentary-payload-1", "Final answer.");

  const { onBlockReply } = replySpies();
  const result = await executeCliTurn({ onBlockReply, commentaryPayloadsEnabled: true }, false);

  await vi.waitFor(() => {
    expect(onBlockReply).toHaveBeenCalledOnce();
    expect(onBlockReply.mock.calls[0]?.[0]).toMatchObject({
      text: "A durable commentary update.",
      isCommentary: true,
    });
  });
  assert(result.kind === "success");
  expect(result.runResult.payloads).toEqual([{ text: "Final answer." }]);
});
