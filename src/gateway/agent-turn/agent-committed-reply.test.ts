import { beforeEach, expect, it, vi } from "vitest";
import {
  transcriptMessage,
  useTranscriptFixture,
} from "../session-transcript-fixtures.test-support.js";
import { readCommittedAgentReply } from "./agent-committed-reply.js";

const entriesRead = vi.hoisted(() => vi.fn());
// mock-isolation: counts the entries the real reader returns.
vi.mock("../session-transcript-readers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-transcript-readers.js")>();
  return {
    ...actual,
    readSessionMessagesAroundIdWithStatsAsync: async (
      ...args: Parameters<typeof actual.readSessionMessagesAroundIdWithStatsAsync>
    ) => {
      const page = await actual.readSessionMessagesAroundIdWithStatsAsync(...args);
      entriesRead(page.messages.length);
      return page;
    },
  };
});

const { writeTranscript } = useTranscriptFixture("agent-committed-reply-");
const readReply = async (messages: Record<string, unknown>[]) => {
  const scope = await writeTranscript(
    "main",
    messages.map((message, index) =>
      transcriptMessage(`m${index}`, index ? `m${index - 1}` : null, message),
    ),
  );
  return (await readCommittedAgentReply(scope, "run-1", `m${messages.indexOf(sent)}`)).result;
};
const countEntriesRead = () => entriesRead.mock.calls.reduce((sum, [count]) => sum + count, 0);
const filler = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ role: "user", content: `other ${index}` }));
const sent = { role: "user", idempotencyKey: "run-1:user", content: "hi" };
const resumed = {
  role: "user",
  idempotencyKey: "resume-row",
  provenance: { kind: "internal_system", sourceTool: "restart", runId: "run-1" },
  content: "resume",
};
const resumedFrom = (runId: string) => ({
  ...resumed,
  provenance: { ...resumed.provenance, runId },
});
const answer = (text: string, runId?: string, stopReason = "stop") => ({
  role: "assistant",
  stopReason,
  content: [{ type: "text", text }],
  ...(runId ? { __openclaw: { runId } } : {}),
});

beforeEach(() => entriesRead.mockClear());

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
  [
    "a turn resumed after several restarts",
    [sent, resumed, resumedFrom("run-2"), resumedFrom("run-3"), answer("mine", "run-4")],
    ["mine"],
  ],
  [
    "a turn cut again after it was resumed",
    [
      sent,
      resumed,
      answer("cut", "run-2", "aborted"),
      resumedFrom("run-2"),
      answer("mine", "run-3"),
    ],
    ["mine"],
  ],
  [
    "a resumed turn when an earlier publication reported first",
    [
      sent,
      resumed,
      resumedFrom("run-2"),
      { ...answer("Published", "run-8"), openclawGitHubPublicationStatus: "published" },
      answer("mine", "run-3"),
    ],
    ["mine"],
  ],
  [
    "a resumed turn when an automation result arrived first",
    [
      sent,
      resumed,
      { ...answer("Automation", "run-8"), provider: "openclaw", model: "automation-result" },
      answer("mine", "run-2"),
    ],
    ["mine"],
  ],
  [
    "a resumed turn when another one was resumed later",
    [sent, resumed, answer("mine", "run-2"), resumedFrom("run-8"), answer("other", "run-9")],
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
  [
    "a turn that left text and an image",
    [
      sent,
      {
        ...answer("", "run-1"),
        content: [
          { type: "text", text: "mine" },
          { type: "image", url: "/media/1" },
        ],
      },
    ],
    ["mine\n\nThe reply also has an attachment. Open agent:main:main to see it."],
  ],
])("returns the saved reply of %s", async (_label, messages, texts) => {
  const result = await readReply(messages);
  expect(result.payloads?.map((payload) => payload.text)).toEqual(texts);
});

it.each([
  ["nothing", [sent]],
  ["only another message", [sent, answer("injected")]],
  ["only the reply of another resumed turn", [sent, resumedFrom("run-8"), answer("x", "run-9")]],
  [
    "only the reply of a later message's resumed turn",
    [sent, resumed, { role: "user", content: "next" }, resumedFrom("run-8"), answer("x", "run-9")],
  ],
  [
    "only the reply of a turn that resumed another run",
    [sent, resumed, answer("cut", "run-2", "aborted"), resumedFrom("run-8"), answer("x", "run-9")],
  ],
  ["only an aborted reply", [sent, answer("cut", "run-1", "aborted")]],
  [
    "only the text streamed before a stop",
    [
      sent,
      {
        ...answer("cut", "run-1"),
        openclawAbort: { aborted: true, origin: "rpc", runId: "run-1" },
      },
    ],
  ],
])("says the turn was interrupted when it left %s", async (_label, messages) => {
  await expect(readReply(messages)).rejects.toThrow(
    "Your message already arrived in agent:main:main, but its turn was interrupted",
  );
});

it("reads only from the sent message onward", async () => {
  const result = await readReply([...filler(1_000), sent, answer("mine", "run-1"), ...filler(300)]);
  expect(result.payloads?.map((payload) => payload.text)).toEqual(["mine"]);
  expect(countEntriesRead()).toBe(100);
});

it("finds a reply past the first page", async () => {
  const work = Array.from({ length: 250 }, () => ({ role: "toolResult", content: "step" }));
  const result = await readReply([sent, ...work, answer("mine", "run-1")]);
  expect(result.payloads?.map((payload) => payload.text)).toEqual(["mine"]);
  expect(countEntriesRead()).toBe(252);
});

it("points to the chat when the reply is not within reach", async () => {
  await expect(readReply([sent, ...filler(2_500)])).rejects.toThrow(
    "Your message already arrived in agent:main:main and was not run again. Open that chat to see the reply.",
  );
  expect(countEntriesRead()).toBeLessThanOrEqual(2_000);
});
