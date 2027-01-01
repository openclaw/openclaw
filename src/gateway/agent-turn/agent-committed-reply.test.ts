import { beforeEach, expect, it, vi } from "vitest";
import { readCommittedAgentReply } from "./agent-committed-reply.js";

const readSessionMessagesAsync = vi.hoisted(() => vi.fn());
// mock-isolation: the fixture is the stored chat.
vi.mock("../session-transcript-readers.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readSessionMessagesAsync,
}));

const session = { sessionId: "s1", sessionKey: "agent:main:main" };
const sent = { role: "user", idempotencyKey: "run-1:user", content: "hi" };
const resumed = {
  role: "user",
  idempotencyKey: "resume-row",
  provenance: { kind: "internal_system", sourceTool: "restart", runId: "run-1" },
  content: "resume",
};
const answer = (text: string, runId?: string, stopReason = "stop") => ({
  role: "assistant",
  stopReason,
  content: [{ type: "text", text }],
  ...(runId ? { __openclaw: { runId } } : {}),
});

beforeEach(() => readSessionMessagesAsync.mockReset());

it.each([
  ["its own turn", [sent, answer("mine", "run-1"), answer("injected")], ["mine"]],
  [
    "the resumed turn",
    [sent, answer("cut", "run-1", "aborted"), resumed, answer("note"), answer("mine", "run-2")],
    ["mine"],
  ],
  [
    "its own turn when the chat went on",
    [sent, answer("mine", "run-1"), { role: "user", content: "next" }, answer("other", "run-3")],
    ["mine"],
  ],
  ["a silent turn", [sent, answer("NO_REPLY", "run-1")], []],
  [
    "a turn that delivered its reply and then ended silently",
    [
      sent,
      {
        ...answer("mine", "run-1"),
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          sourceTurnId: "run-1",
        },
      },
      answer("NO_REPLY", "run-1"),
    ],
    ["mine"],
  ],
  [
    "a turn that only left an image",
    [sent, { ...answer("", "run-1"), content: [{ type: "image", url: "/media/1" }] }],
    ["The reply has no text. Open agent:main:main to see it."],
  ],
])("returns the saved reply of %s", async (_label, messages, texts) => {
  readSessionMessagesAsync.mockResolvedValue(messages);
  const result = await readCommittedAgentReply(session, "run-1");
  expect(result.payloads?.map((payload) => payload.text)).toEqual(texts);
});

it.each([
  ["nothing", [sent]],
  ["only another message", [sent, answer("injected")]],
  ["only an aborted reply", [sent, answer("cut", "run-1", "aborted")]],
])("says the turn was interrupted when it left %s", async (_label, messages) => {
  readSessionMessagesAsync.mockResolvedValue(messages);
  await expect(readCommittedAgentReply(session, "run-1")).rejects.toThrow(
    "Your message already arrived in agent:main:main, but its turn was interrupted",
  );
});
