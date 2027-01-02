import { assert, expect, it, vi } from "vitest";
import { splitMediaFromOutput } from "../media/parse.js";
import type * as Cli from "./cli-output-contracts.js";
import { transformCliResultText } from "./cli-output-results.js";
import { parseCliOutput } from "./cli-output.js";
import {
  createClaudeParser,
  createPluginParser,
  joinJsonlFrames,
  claudeStreamEvent,
  claudeTextDelta,
  localCliBackend,
} from "./cli-output.test-helpers.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { resolveCliAssistantRows } from "./cli-runner/assistant-rows.js";
import { prepareCliRunTerminalReply } from "./cli-runner/terminal-reply.js";

type ParserOptions = Cli.CliJsonlStreamingParserOptions;
type ExpectedOutput = Pick<Cli.CliOutput, "text"> & Partial<Cli.CliOutput>;
function createParser(overrides: Partial<ParserOptions> = {}) {
  return createClaudeParser({
    backend: localCliBackend,
    providerId: "local-cli",
    ...overrides,
  });
}
function finishFrames(parser: ReturnType<typeof createParser>, ...frames: unknown[]) {
  const events = frames.map((frame) =>
    typeof frame === "string" ? claudeTextDelta(frame) : frame,
  );
  parser.push(joinJsonlFrames(...events, ""));
  parser.finish();
}
function result(text: string, fields: Record<string, unknown> = {}) {
  return { type: "result", result: text, ...fields };
}
function init(sessionId: string) {
  return { type: "init", session_id: sessionId };
}
const messageStart = claudeStreamEvent({ type: "message_start" });
const messageStop = claudeStreamEvent({ type: "message_stop" });

it.each(
  [0, 1, 3].flatMap((parentCalls) =>
    ["none", "before", "after"].flatMap((childPlacement) =>
      [1, 11].flatMap((scale) =>
        [0, 7].map((chunkSize) => ({ parentCalls, childPlacement, scale, chunkSize })),
      ),
    ),
  ),
)(
  "keeps current-call usage for $parentCalls parents, $childPlacement child, scale $scale, chunks $chunkSize",
  ({ parentCalls, childPlacement, scale, chunkSize }) => {
    const parser = createClaudeParser();
    const frames: unknown[] = [];
    const feed = (...next: unknown[]) => {
      frames.push(...next);
      const raw = joinJsonlFrames(...next, "");
      const width = chunkSize || raw.length;
      for (let offset = 0; offset < raw.length; offset += width) {
        parser.push(raw.slice(offset, offset + width));
      }
    };
    const child = {
      type: "assistant",
      parent_tool_use_id: "tool-child",
      message: {
        id: "child",
        usage: {
          input_tokens: 700 * scale,
          cache_read_input_tokens: 70_000 * scale,
          output_tokens: 70 * scale,
        },
        content: [],
      },
    };
    let current: { input: number; cacheRead: number; output: number } | undefined;
    if (childPlacement === "before") {
      feed(child);
      expect(parser.getOutput()?.usage).toBeUndefined();
    }
    for (let index = 1; index <= parentCalls; index++) {
      current = {
        input: 10 * scale * index,
        cacheRead: 100 * scale * index,
        output: scale * index,
      };
      const parentMessage = {
        id: `parent-${index}`,
        usage: {
          input_tokens: current.input,
          cache_read_input_tokens: current.cacheRead,
          output_tokens: current.output,
        },
      };
      feed(claudeStreamEvent({ type: "message_start", message: parentMessage }));
      expect(parser.hasTerminalResult()).toBe(false);
      expect(parser.getOutput()?.usage).toMatchObject(current);
      feed({ type: "assistant", message: { ...parentMessage, content: [] } }, messageStop);
    }
    if (childPlacement === "after") {
      feed(child);
    }
    expect(parser.hasTerminalResult()).toBe(false);
    expect(parser.getOutput()?.usage).toEqual(
      current ? expect.objectContaining(current) : undefined,
    );
    const total = { input: 900 * scale, cacheRead: 90_000 * scale, output: 90 * scale };
    feed(
      result("Done", {
        usage: {
          input_tokens: total.input,
          cache_read_input_tokens: total.cacheRead,
          output_tokens: total.output,
        },
      }),
    );
    parser.finish();
    expect(parser.hasTerminalResult()).toBe(true);
    const expected = current ?? total;
    const diagnostic = expect.objectContaining(total);
    expect(parser.getOutput()?.usage).toMatchObject(expected);
    expect(parser.getOutput()?.diagnosticUsage).toEqual(diagnostic);
    const buffered = parseCliOutput({
      raw: joinJsonlFrames(...frames),
      backend: localCliBackend,
      providerId: "local-cli",
      outputMode: "jsonl",
    });
    expect(buffered.usage).toMatchObject(expected);
    expect(buffered.diagnosticUsage).toEqual(diagnostic);
  },
);
it("refines only the current parent call when Claude reports partial usage", () => {
  const observed: number[] = [];
  const parser = createClaudeParser({ onContextTokens: (tokens) => observed.push(tokens) });
  const start = (id: string, usage?: Record<string, number>) =>
    claudeStreamEvent({ type: "message_start", message: { id, usage } });
  const delta = (usage: Record<string, number | null>) =>
    claudeStreamEvent({ type: "message_delta", usage });
  finishFrames(
    parser,
    start("first", { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 }),
    delta({ input_tokens: 100, cache_read_input_tokens: null, output_tokens: 40 }),
    delta({ output_tokens: 41 }),
    delta({ cache_read_input_tokens: 0, output_tokens: 42 }),
    start("second"),
    delta({ output_tokens: 9 }),
    result("Done", { usage: { input_tokens: 1100, output_tokens: 51 } }),
  );
  expect(observed).toEqual([1001, 1040, 1041, 142]);
  expect(parser.getOutput()).toMatchObject({
    usage: { input: 100, output: 42, cacheRead: 0 },
    diagnosticUsage: { input: 1100, output: 51 },
  });
});

it.each([{}, { cacheRead: 0, cacheWrite: 0 }])("keeps plugin cache counters %j", (cache) => {
  const usage = { input: 12, output: 5, ...cache };
  const parser = createPluginParser({
    parseJsonlEvent: () => ({ kind: "result", text: "Done", usage }),
  });
  finishFrames(parser, { type: "summary" });
  const parsed = parser.getOutput();
  expect(parsed?.usage).toEqual(usage);
  expect(parsed?.diagnosticUsage).toMatchObject(usage);
  expect(parsed?.diagnosticUsage?.cacheRead).toBe(parsed?.usage?.cacheRead);
  expect(parsed?.diagnosticUsage?.cacheWrite).toBe(parsed?.usage?.cacheWrite);
});

it("keeps terminal-only usage available without publishing live context", () => {
  const onContextTokens = vi.fn();
  const parser = createPluginParser({
    onContextTokens,
    parseJsonlEvent: () => ({ kind: "result", text: "Done", usage: { input: 120, output: 5 } }),
  });
  finishFrames(parser, { type: "summary" });
  expect(parser.getOutput()?.usage).toMatchObject({ input: 120, output: 5 });
  expect(onContextTokens).not.toHaveBeenCalled();
});

function message(text: string) {
  return [messageStart, claudeTextDelta(text)];
}
function reply(text: string) {
  return [claudeTextDelta(text), result(text)];
}
const draftMessage = [...message("Draft."), messageStop];
const toolProtocol = '<invoke name="Bash">\n<parameter name="command">echo 1';
function toolStart(id = "tool-1", index?: number) {
  return claudeStreamEvent({
    type: "content_block_start",
    ...(index === undefined ? {} : { index }),
    content_block: {
      type: "tool_use",
      id,
      name: "Read",
      ...(index === undefined ? {} : { input: {} }),
    },
  });
}
function itemMessage(text: string) {
  return { type: "item.completed", item: { type: "agent_message", text } };
}
function assistant(content: unknown[], model = "claude-sonnet-4-6") {
  return {
    type: "assistant",
    message: { model, role: "assistant", content },
  };
}
function syntheticNoResponse(text = "No response requested.", model = "<synthetic>") {
  return assistant([{ type: "text", text }], model);
}
function nativeInit(tools: string[], fields: Record<string, unknown> = {}) {
  return { type: "system", subtype: "init", tools, ...fields };
}
function expectOutput(
  parser: ReturnType<typeof createParser>,
  sessionId: string,
  expected: ExpectedOutput,
) {
  expect(parser.getOutput()).toEqual({ sessionId, usage: undefined, ...expected });
}
const stoppedFailure = {
  errorText:
    "Claude CLI ended the turn without a reply (terminal_reason: hook_stopped, stop_reason: tool_use).",
  terminalFailure: {
    reason: "turn_stopped",
    terminalReason: "hook_stopped",
    stopReason: "tool_use",
  },
} satisfies Partial<Cli.CliOutput>;

it.each<[name: string, frames: unknown[], expected: string[][]]>([
  [
    "fresh and warm parent initialization",
    [
      nativeInit(["Read", "Bash", "mcp__openclaw__automations"], {
        session_id: "reused-session",
      }),
      result("first turn complete"),
      nativeInit(["Read"], { session_id: "reused-session" }),
      result("warm turn complete"),
      nativeInit([], { session_id: "replacement-session" }),
    ],
    [["Read", "Bash", "mcp__openclaw__automations"], ["Read"], []],
  ],
  [
    "subagent and non-initialization exclusion",
    [
      nativeInit(["Read"], { parent_tool_use_id: null }),
      nativeInit(["Bash"], { parent_tool_use_id: "child-call" }),
      { type: "system", subtype: "status", tools: [] },
      { type: "assistant", tools: ["Write"] },
    ],
    [["Read"]],
  ],
])("observes native tools across chunked %s", (_name, frames, expected) => {
  const snapshots: unknown[] = [];
  const parser = createClaudeParser({ onNativeTools: (tools) => snapshots.push(tools) });
  const first = JSON.stringify(frames[0]);
  parser.push(first.slice(0, -2));
  expect(snapshots).toEqual([]);
  parser.push(first.slice(-2) + "\n" + joinJsonlFrames(...frames.slice(1)));
  parser.finish();
  expect(snapshots).toEqual(expected);
});

it.each<[name: string, frames: unknown[], expected: ExpectedOutput]>([
  [
    "exact synthetic empty terminal",
    [syntheticNoResponse()],
    {
      text: "",
      errorText: "Claude CLI returned a synthetic no-response result.",
      terminalFailure: { reason: "synthetic_no_response" },
    },
  ],
  ["ordinary lookalike", [syntheticNoResponse(undefined, "claude-sonnet-4-6")], { text: "" }],
  ["different synthetic text", [syntheticNoResponse("No reply needed.")], { text: "" }],
  ["real text", [syntheticNoResponse(), "real answer"], { text: "real answer" }],
  [
    "tool activity",
    [
      assistant([{ type: "tool_use", id: "tool-1", name: "Read", input: {} }]),
      syntheticNoResponse(),
    ],
    { text: "" },
  ],
])("classifies %s without confusing legitimate empty replies", (_name, frames, expected) => {
  const parser = createClaudeParser();
  finishFrames(
    parser,
    ...frames,
    result("", { subtype: "success", session_id: "synthetic-session" }),
  );
  expectOutput(parser, "synthetic-session", expected);
});

it.each<[name: string, frames: unknown[], terminalReason: string, expected: ExpectedOutput]>([
  ["empty hook-stopped turn", [], "hook_stopped", { text: "", ...stoppedFailure }],
  [
    "hook stop after streamed reply",
    ["streamed answer"],
    "hook_stopped",
    { text: "streamed answer" },
  ],
  ["backgrounded turn", [], "background_requested", { text: "" }],
  [
    "hook stop after an interim result",
    [
      result("Agent is running. I'll let you know when it finishes.", {
        subtype: "success",
        terminal_reason: "completed",
      }),
    ],
    "hook_stopped",
    { text: "", ...stoppedFailure },
  ],
])("judges delivery for the current %s", (_name, frames, terminalReason, expected) => {
  const parser = createClaudeParser();
  finishFrames(
    parser,
    ...frames,
    result("", {
      subtype: "success",
      is_error: false,
      session_id: "hook-stopped",
      stop_reason: "tool_use",
      terminal_reason: terminalReason,
    }),
  );
  expectOutput(parser, "hook-stopped", expected);
});

it.each([
  ["incomplete tool protocol", toolProtocol, true],
  ["plain prose", "partial answer", false],
  ["fenced example", "Example:\n```xml\n" + toolProtocol, false],
  ["first-line indented example", "    " + toolProtocol.replace("\n", "\n    "), false],
] as const)(
  "retains only usable interrupted %s without synthetic callbacks",
  (_name, text, rejected) => {
    const parseJsonlEvent = vi.fn(() => null);
    const parser = createClaudeParser({ parseJsonlEvent });
    const frame = claudeTextDelta(text);
    finishFrames(parser, frame);
    expect(parser.hasTerminalResult()).toBe(false);
    expect(parser.getOutput()).toMatchObject({ text: rejected ? "" : text.trim() });
    expect(parser.getOutput()?.errorText).toEqual(rejected ? expect.any(String) : undefined);
    expect(parseJsonlEvent).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(frame),
      expect.objectContaining({ backendId: "claude-cli" }),
    );
  },
);

it("keeps incomplete tool markup in a completed explanation", () => {
  const text = "Example:\n" + toolProtocol;
  const parser = createClaudeParser();
  finishFrames(parser, claudeTextDelta(text), result(text));
  expect(parser.getOutput()).toMatchObject({ text });
  expect(parser.getOutput()?.errorText).toBeUndefined();
});

it("rejects interrupted protocol projected by a custom Claude parser", () => {
  const parser = createClaudeParser({
    parseJsonlEvent: () => ({ kind: "text", text: toolProtocol }),
  });
  finishFrames(parser, { type: "custom-assistant", text: toolProtocol });
  expect(parser.getOutput()).toMatchObject({ text: "", errorText: expect.any(String) });
});

it.each<
  [
    name: string,
    frames: unknown[],
    expectedText: string,
    expectedRawFinalText?: string,
    checkDelta?: true | "reconstruct",
  ]
>([
  ["no result envelope", ["hello"], "hello", undefined, true],
  ["empty result envelope", ["hello", " world", result("")], "hello world"],
  [
    "tool split inside one message",
    [...message("Before."), toolStart(), ...reply("DONE")],
    "Before.\n\nDONE",
    "DONE",
  ],
  [
    "pre-tool text and reconstructible deltas without a commentary consumer",
    [...message("Before."), toolStart(), messageStop, messageStart, ...reply("DONE")],
    "Before.\n\nDONE",
    "DONE",
    "reconstruct",
  ],
  [
    "tool-split tagged reasoning newline",
    [
      ...message("Before."),
      toolStart(),
      ...message("<reasoning>Thought.</reasoning>\nFinal answer."),
      result("Final answer."),
    ],
    "Before.\n\nFinal answer.",
    "Final answer.",
    "reconstruct",
  ],
  [
    "toolless closer after tool-using message",
    [...message("Before."), toolStart(), "After.", messageStop, messageStart, ...reply("DONE")],
    "Before.\n\nAfter.\n\nDONE",
    "DONE",
  ],
  [
    "existing newlines at message boundaries",
    [...message("Before.\n\n"), toolStart(), messageStart, ...reply("DONE")],
    "Before.\n\nDONE",
    "DONE",
  ],
  [
    "tool split after an ordinary boundary",
    [...draftMessage, ...message("Before."), toolStart(), ...reply("DONE")],
    "Before.\n\nDONE",
    "DONE",
  ],
  [
    "fresh message starting with a tool call",
    [...draftMessage, messageStart, toolStart(), ...reply("Fresh answer.")],
    "Fresh answer.",
  ],
  [
    "message boundary without a tool split",
    [...draftMessage, messageStart, ...reply("Final answer.")],
    "Final answer.",
  ],
  [
    "suffix match inside one message",
    [messageStart, "discarded draft authoritative result", result("authoritative result")],
    "authoritative result",
  ],
  [
    "divergent streamed text",
    ["draft wording", result("authoritative result")],
    "authoritative result",
  ],
])(
  "resolves streamed/result precedence for %s",
  (_name, frames, expectedText, expectedRawFinalText, checkDelta) => {
    const deltas: Parameters<ParserOptions["onAssistantDelta"]>[0][] = [];
    const sessionIds: string[] = [];
    const parser = createParser({
      onAssistantDelta: (delta) => deltas.push(delta),
      onSessionId: (id) => sessionIds.push(id),
    });
    finishFrames(parser, init("session-stream"), ...frames);
    expectOutput(parser, "session-stream", {
      text: expectedText,
      ...(expectedRawFinalText === undefined ? {} : { rawFinalText: expectedRawFinalText }),
    });
    if (checkDelta === true) {
      expect(deltas).toEqual([
        { text: "hello", delta: "hello", sessionId: "session-stream", usage: undefined },
      ]);
      expect(sessionIds).toEqual(["session-stream"]);
    }
    if (checkDelta === "reconstruct") {
      expect(deltas.map((entry) => entry.delta).join("")).toBe(expectedText);
      expect(deltas.at(-1)?.text).toBe(expectedText);
    }
  },
);

it.each([
  [false, "Interim."],
  [true, "Interim."],
  [false, "NO_REPLY"],
] as const)(
  "preserves narration positions after a held reply and a discarded draft (omit: %s, held: %s)",
  (omitPreToolText, held) => {
    const answer = "    The file names two colors.";
    const chunks: string[] = [];
    const native: string[] = [];
    const parser = createClaudeParser({
      omitPreToolText,
      onAssistantDelta: ({ delta }) => chunks.push(delta),
      onNativeReply: ({ text }) => native.push(text),
    });
    finishFrames(
      parser,
      init("indented-reply"),
      ...message(held),
      { ...assistant([{ type: "text", text: held }]), uuid: "saved-interim" },
      toolStart("first-read", 1),
      claudeStreamEvent({ type: "content_block_stop", index: 1 }),
      messageStop,
      result(held, { openclaw_interim_result: true }),
      ...draftMessage,
      ...message("First.\n\n"),
      { ...assistant([{ type: "text", text: "First.\n\n" }]), uuid: "saved-prefix" },
      claudeTextDelta("Reading the file."),
      toolStart("read", 1),
      claudeStreamEvent({ type: "content_block_stop", index: 1 }),
      messageStop,
      ...message(answer),
      { ...assistant([{ type: "text", text: answer }]), uuid: "native-answer" },
      result(answer),
    );
    expect(chunks.join("")).toBe(
      `${held}\n\nDraft.\n\nFirst.\n\nReading the file.\n\n    The file names two colors.`,
    );
    const streamed = "First.\n\nReading the file.\n\n    The file names two colors.";
    const output = parser.getOutput();
    assert(output);
    expect(output).toMatchObject({
      text: `${held}\n${omitPreToolText ? answer.trim() : streamed}`,
      ...(omitPreToolText ? { streamedTextParts: [held, streamed] } : {}),
      rawFinalText: answer,
      preToolText: [{ offset: `${held}\n\nFirst.\n\n`.length, text: "Reading the file." }],
    });
    expect(native).toEqual([held, "First.", answer]);
    const mapped = transformCliResultText(output, [{ from: "file", to: "document" }]);
    const prepared = prepareCliRunTerminalReply(
      buildPreparedCliRunContext({ provider: "claude-cli" }),
      mapped,
    );
    expect(
      resolveCliAssistantRows({
        output: mapped,
        deliveryText: (mapped.streamedTextParts ?? prepared.textParts)?.join("\n\n"),
        finalMessageText: answer,
        cliSessionId: "indented-reply",
        sourceReplyWasDelivered: false,
        nativeReplies: [],
      }).nativeReplies,
    ).toMatchObject([{ text: "Reading the document." }]);
  },
);

it("maps a narration span through the same non-global replacement as the delivered reply", () => {
  const source = "red two, red three.\n\n";
  const observed = { messageId: "step", text: source, offset: 9, timestamp: 1, line: 1 };
  const output = transformCliResultText(
    { text: `red one\n\n${source}Done.`, preToolText: [observed] },
    [{ from: "red", to: "blue" }],
  );
  const native = (externalId: string, sourceText: string, line: number) => ({
    cliSessionId: "native",
    messageId: "step",
    externalId,
    sourceText,
    line,
    timestamp: 1,
    text: sourceText.trimEnd().replace("red", "blue"),
  });
  const final = native("last", "Done.", 5);
  const recover = (nativeReplies: Cli.CliNativeReply[]) =>
    resolveCliAssistantRows({
      output,
      deliveryText: output.text,
      finalMessageText: final.text,
      cliSessionId: "native",
      sourceReplyWasDelivered: false,
      nativeReplies,
    }).nativeReplies;
  expect(recover([final])).toContainEqual({ ...observed, sourceText: source, offset: 10 });
  const saved = [native("one", "red two, ", 2), native("two", "red three.", 3), final];
  expect(recover(saved)).toEqual(saved);
});

const checkingMessage = [...message("Checking now."), toolStart("toolu_1", 1), messageStop];
const finalMessage = [...message("Final answer"), messageStop];
it.each<[name: string, frames: unknown[], expected: string, commentary?: boolean]>([
  ["a tool call after stored item text", [itemMessage("Checking now."), toolStart()], ""],
  ["a new message after stored item text", [itemMessage("Checking now."), messageStart], ""],
  [
    "a tool item after stored item text",
    [itemMessage("Checking now."), { type: "item.completed", item: { type: "command_execution" } }],
    "",
  ],
  [
    "item text after an earlier boundary",
    [messageStart, toolStart(), itemMessage("All done.")],
    "All done.",
  ],
  ["a streamed final answer", finalMessage, "Final answer", true],
  [
    "a final answer after pre-tool commentary",
    [...checkingMessage, ...finalMessage],
    "Final answer",
    true,
  ],
  ["a tool-only ending after commentary", checkingMessage, "", true],
])("records the final message across %s", (_name, frames, expected, commentary) => {
  const parser = commentary
    ? createClaudeParser({ onCommentaryText: () => undefined })
    : createParser();
  finishFrames(
    parser,
    init(commentary ? "session-commentary-final" : "session-items"),
    ...frames,
    result(""),
  );
  const output = parser.getOutput();
  expect(output?.rawFinalText ?? output?.text.trim()).toBe(expected);
});

it("judges post-interim-result segments on their own stream state", () => {
  const deltas: Array<{ text: string; delta: string }> = [];
  const parser = createParser({ onAssistantDelta: (delta) => deltas.push(delta) });
  finishFrames(
    parser,
    init("session-interim"),
    messageStart,
    ...reply("Interim answer."),
    ...message("Pre-tool follow-up."),
    toolStart("tool-2"),
    ...reply("DONE"),
  );
  expect(parser.getOutput()?.text).toBe("Interim answer.\nPre-tool follow-up.\n\nDONE");
  expect(deltas.at(-1)?.text).toBe("Interim answer.\n\nPre-tool follow-up.\n\nDONE");
  expect(deltas.map((entry) => entry.delta).join("")).toBe(
    "Interim answer.\n\nPre-tool follow-up.\n\nDONE",
  );
});

it.each<[name: string, frames: unknown[], expected: string[]]>([
  ["no preceding text", [toolStart("toolu_1", 0)], []],
  [
    "consecutive tool blocks",
    ["First, checking files.", toolStart("toolu_1", 1), toolStart("toolu_2", 2)],
    ["First, checking files."],
  ],
  [
    "new text segments",
    ["Reading the file now.", toolStart("toolu_a", 1), " Now searching.", toolStart("toolu_b", 3)],
    ["Reading the file now.", "Now searching."],
  ],
])("emits commentary once for %s", (_name, frames, expected) => {
  const commentaryTexts: string[] = [];
  const parser = createClaudeParser({ onCommentaryText: (text) => commentaryTexts.push(text) });
  finishFrames(parser, init("session-commentary"), ...frames);
  expect(commentaryTexts).toEqual(expected);
});

it.each([
  ["MEDIA:/tmp/orders.png\nDone.", "Reading back."],
  ["[[audio_as_voice]]\nMEDIA:/tmp/orders.ogg\nDone.", ""],
])(
  "carries pre-tool media directives through commentary into the answer (%j)",
  (expected, preview) => {
    const commentaryTexts: string[] = [];
    const parser = createClaudeParser({
      onCommentaryText: (text) => commentaryTexts.push(text),
    });
    const directive = expected.split("\nDone.")[0];
    finishFrames(
      parser,
      init("session-commentary-media"),
      ...message(`${preview ? `${preview}\n` : ""}${directive}`),
      toolStart("toolu_1", 1),
      messageStop,
      ...message("Done."),
      messageStop,
      result("Done."),
    );
    expect(commentaryTexts).toEqual(preview ? [preview] : []);
    expect(parser.getOutput()?.text).toBe(expected);
  },
);

it("does not duplicate pre-tool media the final answer repeats", () => {
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-commentary-media-dedup"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("MEDIA:/tmp/orders.png\nDone."),
    messageStop,
    result("MEDIA:/tmp/orders.png\nDone."),
  );
  expect(parser.getOutput()?.text).toBe("MEDIA:/tmp/orders.png\nDone.");
});

it("leaves media with durably delivered commentary", () => {
  const commentaryTexts: string[] = [];
  const parser = createClaudeParser({
    carryCommentaryMedia: false,
    onCommentaryText: (text) => commentaryTexts.push(text),
  });
  finishFrames(
    parser,
    init("session-commentary-media-durable"),
    ...message("Reading back.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  expect(commentaryTexts).toEqual(["Reading back.\nMEDIA:/tmp/orders.png"]);
  expect(parser.getOutput()?.text).toBe("Done.");
});

it("keeps a new file when the answer text repeats, without echoing the caption", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-repeat-new-file"),
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("Reading back.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["Done.", "MEDIA:/tmp/orders.png"]);
  expect(parser.getOutput()?.textParts).toEqual([
    "Done.",
    "MEDIA:/tmp/orders.png",
    "All finished.",
  ]);
});

it("keeps a commentary file in the completed reply for delivery reconciliation", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-sent-commentary-file"),
    ...message("Reading back.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    result("", { openclaw_interim_result: true }),
    ...message("Started."),
    messageStop,
    result("Started.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["MEDIA:/tmp/orders.png\nStarted."]);
});

it.each([
  ["", "MEDIA:/tmp/orders.png", "visible"],
  ["NO_REPLY", "", "silent"],
])(
  "terminal result %j keeps recovered media only when not silent",
  (resultText, expectedText, disposition) => {
    const parser = createClaudeParser({ onCommentaryText: () => undefined });
    finishFrames(
      parser,
      init("session-media-only-terminal"),
      ...message("MEDIA:/tmp/orders.png"),
      toolStart("toolu_1", 1),
      messageStop,
      result(resultText),
    );
    const output = parser.getOutput();
    assert(output);
    const prepared = prepareCliRunTerminalReply(
      buildPreparedCliRunContext({ provider: "claude-cli" }),
      output,
    );
    expect(prepared.text).toBe(expectedText);
    expect(prepared.terminalReply.disposition).toBe(disposition);
  },
);

it("preserves a quoted media reference through carryover serialization", () => {
  const url = "https://example.com/video.mp4?token=abc,";
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-quoted-media"),
    ...message(`Reading back.\nMEDIA:"${url}"`),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  const text = parser.getOutput()?.text ?? "";
  expect(text).toContain(`MEDIA:"${url}"`);
  expect(splitMediaFromOutput(text).mediaUrls).toEqual([url]);
});

it("keeps recovered media out of a silent interim result and carries it to the next answer", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-silent-interim-media"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    result("NO_REPLY", { openclaw_interim_result: true }),
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["NO_REPLY", "MEDIA:/tmp/orders.png\nDone."]);
});

it("preserves an explicit hook stop when recovered media has no completed reply", () => {
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-hook-stopped-media"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    result("", {
      subtype: "success",
      is_error: false,
      session_id: "hook-stopped-media",
      stop_reason: "tool_use",
      terminal_reason: "hook_stopped",
    }),
  );
  expectOutput(parser, "hook-stopped-media", { text: "", ...stoppedFailure });
});

it("collapses a repeated answer after a file-bearing interim result", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-repeat-after-file"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  expect(completed).toEqual(["MEDIA:/tmp/orders.png\nDone."]);
  expect(parser.getOutput()?.textParts).toEqual(["MEDIA:/tmp/orders.png\nDone."]);
});

it("round-trips a single-quoted media reference with embedded punctuation", () => {
  const url = '/tmp/report.png":draft';
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-quoted-punctuation-media"),
    ...message(`MEDIA:'${url}'`),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  const text = parser.getOutput()?.text ?? "";
  expect(splitMediaFromOutput(text).mediaUrls).toEqual([url]);
});

it.each(["NO_REPLY\nDone.", "Done.\nNO_REPLY"])(
  "keeps carried files when the final caption is normalized (%j)",
  (finalText) => {
    const parser = createClaudeParser({ onCommentaryText: () => undefined });
    finishFrames(
      parser,
      init("session-normalized-caption-media"),
      ...message("MEDIA:/tmp/orders.png"),
      toolStart("toolu_1", 1),
      messageStop,
      ...message(finalText),
      messageStop,
      result(finalText),
    );
    const output = parser.getOutput();
    assert(output);
    const prepared = prepareCliRunTerminalReply(
      buildPreparedCliRunContext({ provider: "claude-cli" }),
      output,
    );
    expect(prepared.text).toBe("MEDIA:/tmp/orders.png\nDone.");
    expect(prepared.terminalReply.disposition).toBe("visible");
  },
);

it("preserves an authored file-only reply when Claude stops after a tool", () => {
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-hook-stopped-authored-file"),
    ...message("Checking."),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("MEDIA:/tmp/orders.png"),
    messageStop,
    result("", {
      subtype: "success",
      is_error: false,
      session_id: "hook-stopped-authored-file",
      stop_reason: "tool_use",
      terminal_reason: "hook_stopped",
    }),
  );
  const output = parser.getOutput();
  expect(output?.text).toBe("MEDIA:/tmp/orders.png");
  expect(output?.errorText).toBeUndefined();
  expect(output?.terminalFailure).toBeUndefined();
});

it("keeps a rewritten attachment at the same path when the caption repeats", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-rewritten-repeat-file"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("Reading back.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_2", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["MEDIA:/tmp/orders.png\nDone.", "MEDIA:/tmp/orders.png"]);
  expect(parser.getOutput()?.textParts).toEqual([
    "MEDIA:/tmp/orders.png\nDone.",
    "MEDIA:/tmp/orders.png",
    "All finished.",
  ]);
});

it("round-trips a media reference containing both quote types", () => {
  const url = `/tmp/report's"final".png,`;
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-both-quotes-media"),
    ...message(`MEDIA:'${url}'`),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  const text = parser.getOutput()?.text ?? "";
  expect(splitMediaFromOutput(text).mediaUrls).toEqual([url]);
});

it("keeps every rewritten attachment when the caption repeats three times", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-rewritten-repeat-file-thrice"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("Reading back.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_2", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("Reading back again.\nMEDIA:/tmp/orders.png"),
    toolStart("toolu_3", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual([
    "MEDIA:/tmp/orders.png\nDone.",
    "MEDIA:/tmp/orders.png",
    "MEDIA:/tmp/orders.png",
  ]);
  expect(parser.getOutput()?.textParts).toEqual([
    "MEDIA:/tmp/orders.png\nDone.",
    "MEDIA:/tmp/orders.png",
    "MEDIA:/tmp/orders.png",
    "All finished.",
  ]);
});

it("normalizes an early caption before prepending recovered media", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    onCommentaryText: () => undefined,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-early-normalized-caption-media"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("NO_REPLY\nDone."),
    messageStop,
    result("NO_REPLY\nDone.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["MEDIA:/tmp/orders.png\nDone."]);
  expect(parser.getOutput()?.textParts).toEqual(["MEDIA:/tmp/orders.png\nDone.", "All finished."]);
});

it("preserves an exact filename containing apostrophes separated by a space", () => {
  const url = `/tmp/report' 'final".png`;
  const parser = createClaudeParser({ onCommentaryText: () => undefined });
  finishFrames(
    parser,
    init("session-apostrophe-space-media"),
    ...message(`MEDIA:"${url}"`),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("Done."),
    messageStop,
    result("Done."),
  );
  const output = parser.getOutput();
  assert(output);
  expect(splitMediaFromOutput(output.text).mediaUrls).toEqual([url]);
  const prepared = prepareCliRunTerminalReply(
    buildPreparedCliRunContext({ provider: "claude-cli" }),
    output,
  );
  expect(splitMediaFromOutput(prepared.text).mediaUrls).toEqual([url]);
});

it("carries media past a silent interim result when streaming is off", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({
    omitPreToolText: true,
    onCompletedReply: (text) => completed.push(text),
  });
  finishFrames(
    parser,
    init("session-silent-interim-media-streaming-off"),
    ...message("MEDIA:/tmp/orders.png"),
    toolStart("toolu_1", 1),
    messageStop,
    ...message("NO_REPLY"),
    messageStop,
    result("NO_REPLY", { openclaw_interim_result: true }),
    ...message("Done."),
    messageStop,
    result("Done.", { openclaw_interim_result: true }),
    ...message("All finished."),
    messageStop,
    result("All finished."),
  );
  expect(completed).toEqual(["NO_REPLY", "MEDIA:/tmp/orders.png\nDone."]);
});

it("delivers completed shared-prefix results before settlement and retains retry boundaries", () => {
  const results = ["Hi", "History matters.", "Final answer."];
  const completed: string[] = [];
  const indices: number[] = [];
  const parser = createClaudeParser({
    onCompletedReply: (text, index) => {
      completed.push(text);
      indices.push(index);
    },
  });
  for (const text of results.slice(0, 2)) {
    parser.push(
      joinJsonlFrames(result(text, { subtype: "success", openclaw_interim_result: true }), ""),
    );
  }
  expect(completed).toEqual(results.slice(0, 2));
  expect(indices).toEqual([0, 1]);
  finishFrames(parser, result("Final answer.", { subtype: "success" }));
  expect(completed).toEqual(results.slice(0, 2));
  expect(parser.getOutput()).toMatchObject({ text: results.join("\n"), textParts: results });
});

it.each(["Checking.\n\n", "MEDIA:/tmp/chart.png\n\n"])(
  "does not redeliver a bare repeat of an answer that followed %j",
  (note) => {
    const completed: string[] = [];
    const parser = createClaudeParser({
      omitPreToolText: true,
      onCompletedReply: (text) => completed.push(text),
    });
    const held = result("Tests pass.", { openclaw_interim_result: true });
    finishFrames(
      parser,
      init("bare-repeat"),
      ...message(note),
      toolStart("run", 1),
      messageStop,
      ...message("Tests pass."),
      messageStop,
      held,
      held,
      result("Tests pass."),
    );
    expect(completed).toHaveLength(1);
    expect(parser.getOutput()?.textParts).toEqual(completed);
  },
);

it("does not redeliver repeated or empty held result acknowledgments", () => {
  const completed: string[] = [];
  const parser = createClaudeParser({ onCompletedReply: (text) => completed.push(text) });
  for (const text of [
    "First answer.",
    "",
    "First answer.",
    "Second answer.",
    "Second answer.",
    "",
  ]) {
    parser.push(
      joinJsonlFrames(result(text, { subtype: "success", openclaw_interim_result: true }), ""),
    );
  }
  parser.finish();
  expect(completed).toEqual(["First answer.", "Second answer."]);
  expect(parser.getOutput()).toMatchObject({
    text: "First answer.\nSecond answer.",
    textParts: ["First answer.", "Second answer."],
  });
  expect(parser.hasTerminalResult()).toBe(false);
  parser.push(joinJsonlFrames(result("Second answer.", { subtype: "success" }), ""));
  expect(parser.hasTerminalResult()).toBe(true);
  expect(parser.getOutput()?.textParts).toEqual(["First answer.", "Second answer."]);
});

it.each([
  {
    subtype: "error_during_execution",
    is_error: true,
    result: "Failed answer",
    errors: ["synthetic failure"],
  },
  { subtype: "success", result: "", terminal_reason: "hook_stopped", stop_reason: "tool_use" },
])("does not dispatch failed held results: $subtype $terminal_reason", (fields) => {
  const completed: string[] = [];
  const parser = createClaudeParser({ onCompletedReply: (text) => completed.push(text) });
  finishFrames(parser, { type: "result", ...fields, openclaw_interim_result: true });
  expect(completed).toEqual([]);
  expect(parser.getOutput()?.errorText).toBeTruthy();
});

it.each<[name: string, frames: unknown[], expected: unknown[]]>([
  [
    "initialization and assistant frames forward their raw model field",
    [
      nativeInit(["Read"], { model: "claude-opus-5-5-20261101" }),
      assistant([{ type: "text", text: "Working" }], "claude-opus-5-5-20261101"),
      result("done"),
    ],
    ["claude-opus-5-5-20261101", "claude-opus-5-5-20261101"],
  ],
  [
    "frames without a named model forward the raw value",
    [nativeInit(["Read"]), assistant([{ type: "text", text: "Working" }], ""), result("done")],
    [undefined, ""],
  ],
  [
    "subagent frames never forward",
    [
      { ...nativeInit(["Read"], { model: "sub-init" }), parent_tool_use_id: "child-call" },
      {
        ...assistant([{ type: "text", text: "Child work" }], "sub-model"),
        parent_tool_use_id: "child-call",
      },
      assistant([{ type: "text", text: "Parent work" }], "claude-haiku-4-5-20251001"),
      result("done"),
    ],
    ["claude-haiku-4-5-20251001"],
  ],
  [
    "the synthetic marker forwards raw for downstream filtering",
    [nativeInit(["Read"]), syntheticNoResponse(), result("done")],
    [undefined, "<synthetic>"],
  ],
])("forwards parent serving model fields: %s", (_name, frames, expected) => {
  const observed: unknown[] = [];
  const parser = createClaudeParser({ onObservedModel: (model) => observed.push(model) });
  parser.push(joinJsonlFrames(...frames, ""));
  parser.finish();
  expect(observed).toEqual(expected);
});
