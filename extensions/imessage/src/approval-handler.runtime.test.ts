import { beforeEach, expect, it, vi } from "vitest";
import { imessageApprovalNativeRuntime as native } from "./approval-handler.runtime.js";
import { maybeResolveIMessageApprovalPollVote } from "./approval-polls.js";
import { handleIMessageApprovalReaction } from "./approval-reactions.js";
import { pollVote, resolvedApproval } from "./test-support/approval.js";

const APPROVER = "+15551230000";
const CHAT_GUID = `iMessage;-;${APPROVER}`;
const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendPoll: vi.fn(),
  resolve: vi.fn(),
  pollSendReturnsPollGuid: true,
}));

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
// mock-isolation: keep transport effects in test-owned doubles.
vi.mock("./send.js", () => ({ sendMessageIMessage: mocks.send }));
// mock-isolation: keep the shared bridge cache under test control.
vi.mock("./private-api-status.js", () => ({
  getCachedIMessagePrivateApiStatus: () => ({
    available: true,
    selectors: { pollPayloadMessage: true },
    rpcMethods: ["poll.send"],
    cliCapabilities: {
      pollSendSupportsNoComment: true,
      pollSendReturnsPollGuid: mocks.pollSendReturnsPollGuid,
    },
  }),
}));
// mock-isolation: keep transport effects in test-owned doubles.
vi.mock("./actions.runtime.js", () => ({
  imessageActionsRuntime: {
    sendPoll: mocks.sendPoll,
    resolveChatGuidForTarget: async () => CHAT_GUID,
  },
}));
// mock-isolation: exercise approval handling without a live gateway.
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({
  resolveApprovalOverGateway: mocks.resolve,
}));

beforeEach(() => {
  mocks.resolve.mockReset().mockImplementation(resolvedApproval);
});

const cfg = { channels: { imessage: { service: "imessage" as const, allowFrom: [APPROVER] } } };

function deliverPending(approvalId: string) {
  const target = { to: APPROVER, accountId: "default" };
  return native.transport.deliverPending({
    cfg,
    accountId: "default",
    context: { accountId: "default" },
    preparedTarget: target,
    plannedTarget: { surface: "origin", reason: "preferred", target },
    request: {
      id: approvalId,
      request: { command: "echo hi" },
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    },
    approvalKind: "exec",
    view: {
      approvalKind: "exec",
      approvalId,
      phase: "pending",
      title: "Exec approval required",
      metadata: [],
      commandText: "echo hi",
      actions: [],
      expiresAtMs: Date.now() + 60_000,
    },
    pendingPayload: {
      text: "prompt with tapback hint",
      pollText: "prompt",
      allowedDecisions: ["allow-once", "deny"],
    },
  });
}

it("sends a tapback prompt when the bridge cannot identify the poll it sent", async () => {
  mocks.pollSendReturnsPollGuid = false;
  mocks.sendPoll.mockReset();
  mocks.send.mockReset().mockResolvedValue({ messageId: "prompt", guid: "prompt" });

  const entry = await deliverPending("exec-old-bridge");

  expect(entry?.poll).toBeUndefined();
  expect(mocks.sendPoll).not.toHaveBeenCalled();
  expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual(["prompt with tapback hint"]);
});

it("falls back to tapbacks when a poll send returns no message GUID", async () => {
  mocks.pollSendReturnsPollGuid = true;
  const approvalId = "exec-no-guid";
  const fallbackGuid = "fallback";
  mocks.send
    .mockReset()
    .mockResolvedValueOnce({ messageId: "prompt", guid: "prompt" })
    .mockResolvedValueOnce({ messageId: fallbackGuid, guid: fallbackGuid });
  mocks.sendPoll.mockReset().mockResolvedValue({
    messageId: "ok",
    pollOptions: [
      { id: "allow", text: "👍 Allow Once" },
      { id: "deny", text: "👎 Deny" },
    ],
  });

  const entry = await deliverPending(approvalId);

  expect(entry?.poll).toBeUndefined();
  expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual([
    "prompt",
    "prompt with tapback hint",
  ]);
  await expect(
    maybeResolveIMessageApprovalPollVote({
      cfg,
      accountId: "default",
      message: pollVote(
        "actual-poll",
        [{ option_id: "allow", participant: APPROVER, event_type: "selected" }],
        { chat_guid: CHAT_GUID },
      ),
    }),
  ).resolves.toBe(true);
  expect(mocks.resolve).not.toHaveBeenCalled();

  await handleIMessageApprovalReaction({
    cfg,
    accountId: "default",
    message: {
      sender: APPROVER,
      is_reaction: true,
      is_reaction_add: true,
      reaction_emoji: "👍",
      reacted_to_guid: fallbackGuid,
    },
    bodyText: "",
  });
  expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ approvalId, decision: "allow-once", senderId: APPROVER }),
  );
});
