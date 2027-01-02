import { describe, expect, it, vi } from "vitest";
import { markAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { accountAgentTurn } from "./agent-runner-result-accounting.js";
import { createTestFinalizationContext } from "./agent-runner-result-accounting.persistence.test-support.js";
import { prepareReplyAgentPayloads } from "./agent-runner-result-payloads.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import { resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { createTurn } from "./followup-delivery.test-helpers.js";
import { createMockFollowupRun, createMockReplyOperation } from "./test-helpers.js";

function createContext() {
  const followupRun = createMockFollowupRun({
    originatingChannel: "discord",
    originatingTo: "channel:automation",
    run: { messageProvider: "discord", terminalReplyExpectation: "required" },
  });
  const { replyOperation, failMock } = createMockReplyOperation();
  const context = createTestFinalizationContext(followupRun, replyOperation);
  context.sessionCtx = { Provider: "discord", Surface: "discord", To: "channel:automation" };
  context.execution.automation = {
    result: { outcome: "no_change", summary: "Nothing new." },
    includeReasoning: true,
  };
  return { context, failMock };
}

async function prepare(lane: "ordinary" | "queued", context: FinalizeReplyAgentRunInput) {
  const accounting = await accountAgentTurn(context);
  if (lane === "ordinary") {
    const prepared = await prepareReplyAgentPayloads({ context, accounting });
    return prepared.kind === "continue"
      ? prepared.guardedReplyPayloads
      : prepared.value
        ? [prepared.value].flat()
        : [];
  }
  const decision = await resolveFollowupDeliveryDecision({
    turn: createTurn({
      queued: context.followupRun,
      operation: context.replyOperation,
      config: context.cfg,
    }),
    execution: { runId: context.runId, outcome: context.execution },
    accounting,
    opts: context.opts,
  });
  return decision.kind === "deliver" ? decision.payloads : [];
}

describe.each(["ordinary", "queued"] as const)("%s automation final delivery", (lane) => {
  it.each([false, true])("keeps no_change quiet (committed source reply=%s)", async (committed) => {
    const { context, failMock } = createContext();
    const delivered = { text: "Already sent.", sourceReplyFinal: true };
    if (committed) {
      context.execution.result.sourceReplyDeliveryState = "delivered";
      context.execution.result.messagingToolSourceReplyPayloads = [delivered];
    }
    context.execution.result.payloads = [
      { text: "Unsent explanation." },
      { text: "Reasoning", isReasoning: true },
      { mediaUrl: "https://example.invalid/unsent.png" },
    ];
    const onAgentRunTerminalOutcome = vi.fn();
    context.opts = { reasoningPayloadsEnabled: true, onAgentRunTerminalOutcome };

    expect(await prepare(lane, context)).toEqual([]);
    if (committed) {
      expect(context.execution.result.sourceReplyDeliveryState).toBe("delivered");
      expect(context.execution.result.messagingToolSourceReplyPayloads).toEqual([delivered]);
    }
    expect(failMock).not.toHaveBeenCalled();
    expect(onAgentRunTerminalOutcome).not.toHaveBeenCalled();
  });

  it("keeps a terminal failure visible after record_result no_change", async () => {
    const { context } = createContext();
    context.execution.status = "failed";
    context.execution.terminalFailurePayload = markAgentRunFailureReplyPayload({
      text: "Terminal failure",
    });
    context.execution.result.payloads = [{ text: "Hidden reasoning", isReasoning: true }];

    expect(await prepare(lane, context)).toMatchObject([
      { text: "Terminal failure", isError: true },
    ]);
  });

  it("does not silence a pending continuation recorded as no_change", async () => {
    const { context } = createContext();
    context.execution.result.meta = {
      durationMs: 0,
      yielded: true,
      yieldAcknowledgment: "Still checking.",
    };
    context.execution.result.payloads = [{ text: "Hidden reasoning", isReasoning: true }];

    expect(await prepare(lane, context)).toMatchObject([{ text: "Still checking." }]);
  });

  it.each([
    { includeReasoning: true, final: "Update found.", expected: ["Reasoning", "Update found."] },
    { includeReasoning: false, final: "Update found.", expected: ["Update found."] },
    { includeReasoning: true, final: undefined, expected: [] },
  ])("delivers reasoning only beside an opted-in final: $includeReasoning/$final", async (row) => {
    const { context } = createContext();
    context.execution.automation = {
      result: { outcome: "progress", summary: "Progress recorded." },
      includeReasoning: row.includeReasoning,
    };
    context.followupRun.run.terminalReplyExpectation = "optional";
    context.execution.result.payloads = [
      { text: "Reasoning", isReasoning: true },
      ...(row.final ? [{ text: row.final }] : []),
    ];
    context.opts = { reasoningPayloadsEnabled: !row.includeReasoning };

    expect((await prepare(lane, context)).map((payload) => payload.text)).toEqual(row.expected);
  });

  it("keeps a cron wake unthreaded and honors explicit iMessage reply tags", async () => {
    const event = { kind: "internal_system", sourceTool: "cron" } as const;
    const followupRun = createMockFollowupRun({
      originatingChannel: "imessage",
      originatingTo: "chat_id:123",
      originatingReplyToMode: "all",
      messageId: "wake-occurrence-1",
      messageIdChannel: "imessage",
      run: {
        messageProvider: "imessage",
        inputProvenance: event,
      },
    });
    const { replyOperation } = createMockReplyOperation();
    const context = createTestFinalizationContext(followupRun, replyOperation);
    context.replyToChannel = "imessage";
    context.replyToMode = "all";
    context.sessionCtx = {
      Provider: "imessage",
      Surface: "imessage",
      OriginatingChannel: "imessage",
      OriginatingTo: "chat_id:123",
      ReplyToMode: "all",
      InternalTurnSource: "event",
      InputProvenance: event,
      MessageSid: followupRun.messageId,
    };
    context.execution.result.payloads = [
      { text: "The timer is done." },
      { text: "[[reply_to:msg-guid-42]] Follow-up note." },
    ];

    const prepared = await prepare(lane, context);
    expect(prepared.map(({ text, replyToId }) => ({ text, replyToId }))).toEqual([
      { text: "The timer is done.", replyToId: undefined },
      { text: "Follow-up note.", replyToId: "msg-guid-42" },
    ]);
  });
});

it("posts an exec wake as a top-level final while retaining an explicit Talk quote", async () => {
  const { context } = createContext();
  context.execution.automation = undefined;
  context.followupRun.originatingChannel = "nextcloud-talk";
  context.followupRun.run.messageProvider = "nextcloud-talk";
  context.replyToChannel = "nextcloud-talk";
  context.replyToMode = "all";
  context.sessionCtx = {
    Provider: "nextcloud-talk",
    Surface: "nextcloud-talk",
    InternalTurnSource: "event",
    InputProvenance: { kind: "internal_system", sourceTool: "exec" },
    MessageSid: "42ab1234-2222-4333-8444-555555555555",
  };
  context.execution.result.payloads = [
    { text: "The build passed." },
    { text: "[[reply_to:321]] An explicit follow-up." },
  ];

  const payloads = await prepare("ordinary", context);

  expect(payloads.map(({ text, replyToId }) => ({ text, replyToId }))).toEqual([
    { text: "The build passed.", replyToId: undefined },
    { text: "An explicit follow-up.", replyToId: "321" },
  ]);
});
