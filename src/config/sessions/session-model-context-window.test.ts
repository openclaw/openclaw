import type { AgentMessage } from "@openclaw/agent-core";
import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { projectSessionModelContext } from "./session-model-context-read.js";
import {
  selectBoundedModelRequests,
  type ModelContextRequest,
} from "./session-model-context-window.js";

const timestamp = "2026-01-01T00:00:00.000Z";
function entryBase(seq: number) {
  return { seq, id: `entry-${seq}`, parentId: seq > 0 ? `entry-${seq - 1}` : null, timestamp };
}
const request = (seq: number, message: AgentMessage): ModelContextRequest => ({
  entry: { ...entryBase(seq), type: "message", message },
  omitCheckpoint: false,
});

const sizing = (bytes: number[]) => (requests: readonly ModelContextRequest[]) =>
  new Map(requests.map(({ entry }) => [entry, bytes[entry.seq]!]));

const user = (seq: number, content = `request ${seq}`) =>
  request(seq, { role: "user", content, timestamp: seq });
const assistant = (
  seq: number,
  text: string,
  overrides: Partial<Parameters<typeof makeAgentAssistantMessage>[0]> = {},
) => request(seq, makeAgentAssistantMessage({ content: [{ type: "text", text }], ...overrides }));
function selectSeqs(requests: ModelContextRequest[], prefixBytes: number) {
  return selectBoundedModelRequests(
    requests,
    sizing([0, 300, 300, 300, 300]),
    { maxEvents: 4, maxBytes: 1000 },
    { count: 1, bytes: prefixBytes, hasUser: true, pairing: new Map() },
  ).map(({ entry }) => entry.seq);
}

it.each([false, true])(
  "keeps the opening request when its handoff goal cannot fit (compacted: %s)",
  (compacted) => {
    const entries = [
      user(0, "goal").entry,
      ...[1, 2].map(
        (seq) =>
          request(
            seq,
            Object.assign(
              { role: "user" as const, content: "attachment", timestamp: seq },
              { __openclaw: { lateMedia: true } },
            ),
          ).entry,
      ),
      user(3).entry,
      assistant(4, "earlier").entry,
    ];
    if (compacted) {
      entries.push({
        type: "compaction",
        ...entryBase(5),
        firstKeptEntryId: "entry-0",
        summary: "summary",
        tokensBefore: 100,
      });
    }
    const start = entries.length;
    const question = user(start, "switch request").entry;
    const answer = assistant(start + 1, "answer").entry;
    if (answer.type !== "message") {
      throw new Error("missing answer");
    }
    Object.assign(answer.message, {
      __openclaw: {
        contextHandoff: {
          omitted: 2,
          anchor: { goalEntryIds: ["entry-0", "entry-1", "entry-2"], total: 5 },
        },
      },
    });
    entries.push(question, answer);
    const context = projectSessionModelContext(
      {
        header: { type: "session", id: "handoff", version: 4 },
        entries,
        version: { generation: null, rawSeq: entries.length - 1, updatedAt: 1 },
        readModelEntries: (requests) => new Map(requests.map(({ entry }) => [entry, entry])),
        readModelEntrySizes: sizing(entries.map(() => 100)),
      },
      { maxBytes: 1000, maxEvents: 4, handoffRoute: "openai/test-model" },
    );
    expect(context.events.slice(-2)).toMatchObject([{ id: question.id }, { id: answer.id }]);
    expect(context.events).not.toContainEqual(expect.objectContaining({ id: "entry-0" }));
  },
);

it("retains the last inference model when command history and provider output leave the bounded window", () => {
  const entries = [
    assistant(0, "answer").entry,
    assistant(1, "Command completed", { provider: "openclaw", model: "command" }).entry,
    user(2, "next turn").entry,
  ];
  const context = projectSessionModelContext(
    {
      header: { type: "session", id: "bounded-model", version: 4 },
      entries,
      version: { generation: null, rawSeq: 2, updatedAt: 2 },
      readModelEntries: (requests) => new Map(requests.map(({ entry }) => [entry, entry])),
      readModelEntrySizes: (requests) => new Map(requests.map(({ entry }) => [entry, 100])),
    },
    { maxBytes: 1000, maxEvents: 1 },
  );
  expect(context.events).toEqual([
    { type: "session", id: "bounded-model", version: 4 },
    expect.objectContaining({ type: "model_change", provider: "openai", modelId: "test-model" }),
    expect.objectContaining({
      type: "message",
      message: { role: "user", content: "next turn", timestamp: 2 },
    }),
  ]);
});

it("reserves pending recovery payload bytes before selecting the visible model suffix", () => {
  const pendingMessage = {
    ...makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text: "accepted" }],
    }),
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  };
  const pending = request(0, pendingMessage).entry;
  const entries = [pending, assistant(1, "older").entry, user(2, "latest").entry];
  let acquired: number[] = [];
  const context = projectSessionModelContext(
    {
      header: { type: "session", id: "pending-budget", version: 4 },
      entries,
      version: { generation: null, rawSeq: 2, updatedAt: 2 },
      readModelEntries: (requests) => {
        acquired = requests.map(({ entry }) => entry.seq);
        return new Map(requests.map(({ entry }) => [entry, entry]));
      },
      readModelEntrySizes: sizing([300, 400, 400]),
    },
    { maxBytes: 1000, maxEvents: 10 },
  );
  expect(acquired).toEqual([2, 0]);
  expect(context.events).toContainEqual(
    expect.objectContaining({ id: pending.id, message: pendingMessage }),
  );
});

it("preserves a newest tool turn using headroom when its final reply arrives", () => {
  const requests = [
    user(0, "older history"),
    user(1, "current request"),
    assistant(2, "", {
      content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
      stopReason: "toolUse",
    }),
    request(3, {
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      content: [{ type: "text", text: "large result" }],
      timestamp: 2,
      isError: false,
    }),
    assistant(4, "final reply"),
    user(5, "continue"),
  ];
  const readSizes = sizing([4000, 500, 1000, 7500, 300, 100]);
  for (const end of [4, 5, 6]) {
    const limits = { maxBytes: end === 6 ? 7000 : 10_000, maxEvents: 100 };
    expect(selectBoundedModelRequests(requests.slice(0, end), readSizes, limits)).toEqual(
      requests.slice(end === 6 ? 4 : 1, end),
    );
  }
});

it("keeps the current turn's request when its tool frames exceed the byte cap, never orphaning a result", () => {
  const requests = [
    user(0, "task"),
    ...[1, 3].flatMap((seq) => [
      assistant(seq, "", {
        content: [{ type: "toolCall", id: `call-${seq}`, name: "read", arguments: {} }],
        stopReason: "toolUse",
      }),
      request(seq + 1, {
        role: "toolResult",
        toolCallId: `call-${seq}`,
        toolName: "read",
        content: [{ type: "text", text: "screenshot" }],
        timestamp: seq + 1,
        isError: false,
      }),
    ]),
    assistant(5, "failed"),
  ];
  expect(
    selectBoundedModelRequests(requests, sizing([100, 50, 600, 50, 600, 50]), {
      maxBytes: 1000,
      maxEvents: 100,
    }).map(({ entry }) => entry.seq),
  ).toEqual([0, 3, 4, 5]);
  const displaced = [
    requests[0]!,
    requests[1]!,
    user(2),
    { ...requests[2]!, entry: { ...requests[2]!.entry, ...entryBase(3) } },
    assistant(4, "failed"),
  ];
  expect(
    selectBoundedModelRequests(displaced, sizing([100, 100, 100, 850, 50]), {
      maxBytes: 1000,
      maxEvents: 100,
    }).map(({ entry }) => entry.seq),
  ).toEqual([4]);
});

it("reserves the compaction event slot before deciding that history exceeds the byte cap", () => {
  const boundary: ModelContextRequest = {
    entry: {
      type: "compaction",
      ...entryBase(0),
      id: "boundary",
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 100,
    },
    omitCheckpoint: false,
  };
  const requests = [boundary, ...[1, 2, 3].map((seq) => user(seq))];
  expect(
    selectBoundedModelRequests(requests, sizing([100, 400, 400, 400]), {
      maxBytes: 1000,
      maxEvents: 3,
    }),
  ).toEqual([boundary, ...requests.slice(-2)]);
});

it.each([
  { prefixBytes: 0, reply: false, selected: [2, 3, 4] },
  { prefixBytes: 100, reply: false, selected: [3, 4] },
  { prefixBytes: 100, reply: true, selected: [2, 3, 4] },
])(
  "keeps byte cutoff and atomic headroom (prefix: $prefixBytes, reply: $reply)",
  ({ prefixBytes, reply, selected }) => {
    const requests = [1, 2, 3, 4].map((seq) =>
      reply ? assistant(seq, `reply ${seq}`) : user(seq),
    );
    expect(selectSeqs(requests, prefixBytes)).toEqual(selected);
  },
);
