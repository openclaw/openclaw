import { expect, it } from "vitest";
import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { capToolResultForPersistence } from "../../../../../src/agents/session-tool-result-guard.payload.js";
import { sanitizeChatHistoryMessages } from "../../../../../src/gateway/chat-display-projection.sanitize.js";
import { projectAgentToolActivity } from "../../../../../src/infra/agent-activity-events.js";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { summarizeToolGroup } from "../../../lib/chat/tool-call-grouping.ts";
import { summarizeOperations } from "./chat-activity-summary.ts";

type Details = Record<string, unknown>;
type Call = {
  name: string;
  args: Details;
  details: Details;
  isError?: boolean;
  blocked?: boolean;
};

const session = (details: Details, extra: Partial<Call> = {}): Call => ({
  name: "sessions_send",
  args: { label: "Ops" },
  details,
  ...extra,
});
const channel = (details: Details): Call => ({
  name: "message",
  args: { action: "send" },
  details,
});
const pending = (status: string) => ({ status, delivered: false, message: "Do not resend." });

const sends = {
  sent: session({ status: "ok" }),
  failed: session({ status: "error", targetDisposition: "not_accepted" }, { isError: true }),
  blocked: session(
    { status: "blocked", deniedReason: "plugin-before-tool-call" },
    { isError: true, blocked: true },
  ),
  unconfirmed: session({ status: "error", error: "The connection closed." }, { isError: true }),
  held: channel(pending("review_pending")),
  queued: session({ status: "queued" }),
  deferred: session({ status: "started", retained: { acceptance: "not_accepted" } }),
  notAttempted: session({ status: "skipped", deniedReason: "steering" }, { isError: true }),
};
type Outcome = keyof typeof sends;
type TargetOutcome = Exclude<Outcome, "deferred">;

const targets: Record<TargetOutcome, Details> = {
  sent: { ok: true, result: { messageId: "message-1", channelId: "room" } },
  failed: { ok: false, error: "Unknown target" },
  blocked: { ok: false, error: "Blocked by policy" },
  unconfirmed: { ok: false, error: "The connection closed.", sentBeforeError: true },
  held: { ok: true, payload: pending("review_pending") },
  queued: { ok: true, payload: pending("delivery_queued") },
  notAttempted: { ok: false, attempted: false, error: "Canceled before this target." },
};

function broadcast(...outcomes: TargetOutcome[]): Call {
  const sent = outcomes.filter((outcome) => outcome === "sent").length;
  return {
    name: "message",
    args: { action: "broadcast" },
    details: {
      results: outcomes.map((outcome, index) => ({
        channel: "chat",
        to: `room-${index}`,
        ...targets[outcome],
      })),
      ...(sent
        ? { messageDelivery: { status: "settled", partialDelivery: sent < outcomes.length } }
        : {}),
    },
  };
}

function saved({ name, details, isError = false }: Call, toolCallId: string) {
  const persisted = capToolResultForPersistence(
    { role: "toolResult", toolCallId, toolName: name, content: [], details, isError, timestamp: 1 },
    8_000,
  );
  const [message] = sanitizeChatHistoryMessages([persisted], 8_000);
  return (message as { details?: unknown }).details;
}

function summarize(calls: Call[], reloaded: boolean) {
  const cards = new Map<AgentActivityItem, ToolCard>();
  for (const [index, call] of calls.entries()) {
    const { name, args, isError = false } = call;
    const id = `call-${index}`;
    const details = reloaded ? saved(call, id) : call.details;
    const activity = projectAgentToolActivity({
      toolCallId: id,
      name,
      args,
      phase: "result",
      isError,
      status: call.blocked && !reloaded ? "blocked" : undefined,
      result: { details: call.details },
    });
    cards.set(activity, { id, name, args, details, activity });
  }
  const summary = summarizeToolGroup([...cards.keys()], { cards, describe: summarizeOperations });
  return [summary.label, summary.issue].filter(Boolean).join(" · ");
}

function expectSummary(calls: Call[], expected: string) {
  expect({ live: summarize(calls, false), reloaded: summarize(calls, true) }).toEqual({
    live: expected,
    reloaded: expected,
  });
}

it.each([
  ["sent", "Sent message", "Sent 2 messages", "Sent 2 messages", "Sent 4 messages"],
  [
    "failed",
    "Couldn’t send message",
    "2 messages failed",
    "2 messages failed",
    "4 messages failed",
  ],
  [
    "blocked",
    "Couldn’t send message",
    "2 messages failed",
    "2 messages failed",
    "4 messages failed",
  ],
  ["unconfirmed", "Delivery unconfirmed", "2 unconfirmed", "2 unconfirmed", "4 unconfirmed"],
  [
    "held",
    "Message held for review",
    "2 held for review",
    "2 held for review",
    "4 held for review",
  ],
  ["queued", "Message queued", "2 queued", "2 queued", "4 queued"],
  ["notAttempted", "Message not sent", "2 not sent", "2 not sent", "4 not sent"],
] as const)(
  "counts every recipient of %s sends, live and reloaded",
  (outcome, one, several, oneBroadcast, broadcasts) => {
    expectSummary([sends[outcome]], one);
    expectSummary([sends[outcome], sends[outcome]], several);
    expectSummary([broadcast(outcome, outcome)], oneBroadcast);
    expectSummary([broadcast(outcome, outcome), broadcast(outcome, outcome)], broadcasts);
  },
);

it.each([
  ["sent", "failed", "1 sent · 1 failed"],
  ["sent", "blocked", "1 sent · 1 failed"],
  ["sent", "unconfirmed", "1 sent · 1 unconfirmed"],
  ["sent", "held", "1 sent · 1 held for review"],
  ["sent", "queued", "1 sent · 1 queued"],
  ["sent", "notAttempted", "1 sent · 1 not sent"],
  ["failed", "blocked", "2 messages failed"],
  ["failed", "unconfirmed", "1 failed · 1 unconfirmed"],
  ["failed", "held", "1 failed · 1 held for review"],
  ["failed", "queued", "1 failed · 1 queued"],
  ["failed", "notAttempted", "1 failed · 1 not sent"],
  ["blocked", "unconfirmed", "1 failed · 1 unconfirmed"],
  ["blocked", "held", "1 failed · 1 held for review"],
  ["blocked", "queued", "1 failed · 1 queued"],
  ["blocked", "notAttempted", "1 failed · 1 not sent"],
  ["unconfirmed", "held", "1 unconfirmed · 1 held for review"],
  ["unconfirmed", "queued", "1 unconfirmed · 1 queued"],
  ["unconfirmed", "notAttempted", "1 not sent · 1 unconfirmed"],
  ["held", "queued", "1 held for review · 1 queued"],
  ["held", "notAttempted", "1 not sent · 1 held for review"],
  ["queued", "notAttempted", "1 not sent · 1 queued"],
] as const)("tells %s and %s recipients apart, live and reloaded", (first, second, expected) => {
  expectSummary([sends[first], sends[second]], expected);
  expectSummary([sends[second], sends[first]], expected);
  expectSummary([broadcast(first, second)], expected);
  expectSummary([broadcast(first), broadcast(second)], expected);
  expectSummary([broadcast(first), sends[second]], expected);
});

it("counts deferred sends, which broadcasts do not have", () => {
  expectSummary([sends.deferred], "Message deferred");
  expectSummary([sends.deferred, sends.deferred], "2 deferred");
  expectSummary(
    [sends.sent, sends.deferred, broadcast("queued")],
    "1 sent · 1 deferred · 1 queued",
  );
});

it("adds every outcome across sends and broadcasts", () => {
  expectSummary(
    [...Object.values(sends), broadcast("sent", "sent", "blocked"), broadcast("queued", "held")],
    "3 sent · 3 failed · 1 not sent · 1 unconfirmed · 1 deferred · 2 held for review · 2 queued",
  );
  expectSummary([broadcast("sent", "sent"), sends.sent], "Sent 3 messages");
});

it("counts confirmed replies and polls with the other sends", () => {
  const confirmed = (action: string): Call => ({
    ...channel({ ok: true, messageId: "message-1" }),
    args: { action },
  });
  expectSummary([confirmed("reply"), sends.sent], "Sent 2 messages");
  expectSummary([confirmed("poll"), confirmed("reply"), sends.blocked], "2 sent · 1 failed");
  const lost = { ...channel({ error: "The connection closed." }), args: { action: "reply" } };
  expectSummary([{ ...lost, isError: true }, sends.sent], "1 sent · 1 unconfirmed");
});

it("keeps an explicit channel failure apart from an unconfirmed send", () => {
  const failed = { ok: false, deliveryStatus: "failed" };
  expectSummary([{ ...channel(failed), isError: true }], "Message delivery failed");
  expectSummary(
    [{ ...channel({ ...failed, sentBeforeError: true }), isError: true }],
    "Delivery unconfirmed",
  );
});

it("counts a confirmed send whose original call is missing", () => {
  const call = { ...channel({ ok: true, deliveryStatus: "sent" }), args: {} };
  expectSummary([call], "Sent message");
  expectSummary([call, sends.sent], "Sent 2 messages");
});

it("reads a recipient's outcome from the payload as well as the send result", () => {
  const call = broadcast("sent");
  const results = [
    { ok: true, result: { channel: "chat" }, payload: { messageId: "message-1" } },
    { ok: true, result: { deliveryStatus: "sent" }, payload: { status: "delivered" } },
    { ok: true, payload: { status: "suppressed" } },
    { ok: true, result: { channel: "chat" }, payload: { deliveryStatus: "suppressed" } },
  ];
  expectSummary([{ ...call, details: { ...call.details, results } }], "2 sent · 2 not sent");
});

it.each([
  ["message", undefined],
  ["mcp__openclaw__message", undefined],
  ["dispatch_action", "message"],
  ["dispatch_action", "mcp__openclaw__message"],
])(
  "keeps the counts of a broadcast whose saved receipt was shortened (%s, %s)",
  (name, dispatched) => {
    const outcomes = Array.from({ length: 200 }, (): TargetOutcome => "sent");
    const call = broadcast(...outcomes, "failed", "queued");
    const receipt = { broadcastTargets: { sent: 200, failed: 1, queued: 1 } };
    const calls: Call[] = [
      dispatched
        ? {
            name,
            args: { id: dispatched, args: call.args },
            details: { tool: { name: dispatched }, result: { details: call.details } },
          }
        : { ...call, name },
    ];
    expect(saved(calls[0]!, "call-0")).toEqual(
      dispatched ? { tool: { name: "message" }, result: { details: receipt } } : receipt,
    );
    expectSummary(calls, "200 sent · 1 failed · 1 queued");
  },
);

it.each([
  [
    { messageDelivery: { status: "settled", partialDelivery: true } },
    "Broadcast partially delivered",
  ],
  [{ messageDelivery: { status: "failed" } }, "Broadcast failed"],
  [{ status: "blocked" }, "Broadcast failed"],
  [{ messageDelivery: { status: "settled", partialDelivery: false } }, "Broadcast message"],
  [
    {
      messageDelivery: { status: "settled", partialDelivery: true },
      results: [targets.sent, { to: "room" }],
    },
    "Broadcast partially delivered",
  ],
])(
  "does not guess a count when a broadcast receipt lacks its recipients (%j)",
  (details, expected) => {
    const call = { ...broadcast(), details };
    expectSummary([call], expected);
    expectSummary([call, call], expected);
  },
);
