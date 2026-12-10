import { expect, it } from "vitest";
import { prepareModelPromptProjection } from "../sessions/user-turn-transcript.message.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import { validateAnthropicTurns, validateGeminiTurns } from "./embedded-agent-helpers/turns.js";
import { castAgentMessages as asMessages } from "./test-helpers/agent-message-fixtures.js";
import { textToolResult } from "./test-helpers/sparse-transcript.test-support.js";

const text = (value: string) => ({ type: "text", text: value });
const user = (value: string | unknown[]) => ({
  role: "user",
  content: typeof value === "string" ? [text(value)] : value,
});
const assistant = (content: unknown[]) => ({ role: "assistant", content });
const call = (type: string, id = "tool-1") => ({ type, id, name: "gateway", arguments: {} });
const thinking = { type: "thinking", thinking: "internal", thinkingSignature: "sig_1" };
const signed = () => [thinking, call("toolCall")];
const resultBlock = (value: string) => ({
  type: "toolResult",
  toolUseId: "tool-1",
  content: [text(value)],
});

function checkToolTurn(content: unknown[], following: unknown[], expected: unknown[], fields = {}) {
  const wrap = (blocks: unknown[]) =>
    asMessages([user("Use tool"), { ...assistant(blocks), ...fields }, ...following]);
  expect(validateAnthropicTurns(wrap(content))).toEqual(wrap(expected));
}

it("returns empty history unchanged", () => {
  expect(validateGeminiTurns([])).toStrictEqual([]);
  expect(validateAnthropicTurns([])).toStrictEqual([]);
});

it("merges Gemini assistant content with the latest usage and stop reason", () => {
  const latest = { usage: { input: 10, output: 10 }, stopReason: "end_turn" };
  const messages = asMessages([
    { ...assistant([text("Part 1")]), usage: { input: 10, output: 5 } },
    { ...assistant([text("Part 2")]), ...latest },
  ]);
  expect(validateGeminiTurns(messages)).toEqual([
    { ...assistant([text("Part 1"), text("Part 2")]), ...latest },
  ]);
});

it("merges a stopped partial into a neighbouring reply without its zero usage or Gateway identity", () => {
  const reply = {
    ...assistant([text("Earlier reply")]),
    provider: "openai",
    model: "gpt-5.4",
    usage: { input: 10, output: 5 },
    stopReason: "stop",
  };
  const stopped = {
    ...assistant([text("partial"), text(STOPPED_PARTIAL_MODEL_TAG)]),
    provider: "openclaw",
    model: "gateway-injected",
    usage: { input: 0, output: 0 },
    stopReason: "stop",
    openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
  };
  // Whichever side the partial is on, the merged turn keeps the real reply's usage and model.
  expect(validateGeminiTurns(asMessages([reply, stopped]))).toEqual([
    {
      ...reply,
      content: [text("Earlier reply"), text("partial"), text(STOPPED_PARTIAL_MODEL_TAG)],
    },
  ]);
  expect(validateGeminiTurns(asMessages([stopped, reply]))).toEqual([
    {
      ...reply,
      content: [text("partial"), text(STOPPED_PARTIAL_MODEL_TAG), text("Earlier reply")],
    },
  ]);
});

it("preserves signed tool-result pairing across an injected assistant without merging", () => {
  const result = {
    ...resultBlock("done"),
    role: "toolResult",
    toolName: "gateway",
    isError: false,
  };
  const source = { ...assistant(signed()), stopReason: "toolUse" };
  const injected = { ...assistant([text("delivered")]), stopReason: "stop" };
  expect(
    validateAnthropicTurns(asMessages([user("Use tool"), source, injected, result]), {
      mergeConsecutiveTurns: false,
    }),
  ).toEqual([user("Use tool"), source, injected, result]);
});

it("preserves each user projection and the timestamp when merging turns", () => {
  const projected = prepareModelPromptProjection(user("after"), "projected");
  expect(
    validateAnthropicTurns(asMessages([{ ...user("before"), timestamp: 1000 }, projected])),
  ).toEqual([{ ...user([text("before"), text("projected")]), timestamp: 1000 }]);
});

it.each([0, 1] as const)(
  "retains original content with an unsupported projection on row %s",
  (index) => {
    const messages: [ReturnType<typeof user>, ReturnType<typeof user>] = [
      user("before"),
      user("after"),
    ];
    const invalid = { ...messages[index], __openclaw: { modelPromptProjection: { version: 99 } } };
    messages[index] = invalid;
    expect(validateAnthropicTurns(asMessages(messages))).toMatchObject([
      { role: "user", content: [text("before"), text("after")] },
    ]);
  },
);

const legacy = [call("functionCall"), text("Checking")];
const omitted = [text("[tool calls omitted]")];
it.each<[string, unknown[], unknown[], unknown[], Record<string, unknown>?]>([
  ["aborted dangling call", [call("toolUse")], [user("Hello")], [], { stopReason: "aborted" }],
  [
    "unmatched sibling",
    [call("toolUse"), call("toolUse", "tool-2"), text("Done")],
    [user([resultBlock("Result 1"), text("Thanks")])],
    [call("toolUse"), text("Done")],
  ],
  [
    "legacy result after a user",
    legacy,
    [
      user("waiting"),
      { role: "tool", toolCallId: "tool-1", content: [text("data")] },
      user("Continue"),
    ],
    legacy,
  ],
  [
    "signed embedded result",
    [thinking, call("toolUse")],
    [user([resultBlock("ok"), text("Continue")])],
    omitted,
  ],
  [
    "signed wrong-name result",
    signed(),
    [textToolResult("tool-1", "exec", "wrong tool", { isError: false }), user("Continue")],
    omitted,
  ],
])("repairs %s", (_name, content, following, expected, fields) => {
  checkToolTurn(content, following, expected, fields);
});
