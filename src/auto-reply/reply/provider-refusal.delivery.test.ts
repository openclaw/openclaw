import { expect, it, vi } from "vitest";
import { markReplyOperationUserReplyAccepted } from "../../sessions/reply-operation-accepted-reply.js";
import { POSSIBLE_TOOL_SIDE_EFFECTS_NOTE } from "../../shared/assistant-error-format.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../shared/provider-refusal-notice.test-support.js";
import {
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
} from "../reply-payload.js";
import { resolveTerminalAgentRunFailurePayload } from "./agent-runner-failure-reply.js";
import { accountAgentTurn } from "./agent-runner-result-accounting.js";
import { createTestFinalizationContext } from "./agent-runner-result-accounting.persistence.test-support.js";
import { prepareReplyAgentPayloads } from "./agent-runner-result-payloads.js";
import { resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import { createTurn } from "./followup-delivery.test-helpers.js";
import { createMockFollowupRun, createMockReplyOperation } from "./test-helpers.js";

async function selectRefusalReply({
  lane,
  withMedia,
  completion,
  internal = false,
  readyReply = false,
  deliveredDuplicate = false,
  metadataOnly = false,
  provisionalNotice = false,
  required = false,
  accepted = false,
  messageToolOnly = false,
  privatePartial = false,
}: {
  lane: "ordinary" | "queued";
  withMedia: boolean;
  completion?: "delivered" | "pending" | "blocked";
  internal?: boolean;
  readyReply?: boolean;
  deliveredDuplicate?: boolean;
  metadataOnly?: boolean;
  provisionalNotice?: boolean;
  required?: boolean;
  accepted?: boolean;
  messageToolOnly?: boolean;
  privatePartial?: boolean;
}) {
  const followupRun = createMockFollowupRun({
    originatingChannel: "discord",
    originatingTo: "channel:refusal-proof",
    run: {
      messageProvider: "discord",
      terminalReplyExpectation: internal && !required ? "optional" : "required",
      sourceReplyDeliveryMode: messageToolOnly ? "message_tool_only" : "automatic",
      ...(internal
        ? { inputProvenance: { kind: "internal_system" as const, sourceTool: "test" } }
        : {}),
    },
  });
  const { replyOperation } = createMockReplyOperation();
  if (accepted) {
    markReplyOperationUserReplyAccepted(replyOperation, "result-required");
  }
  const context = createTestFinalizationContext(followupRun, replyOperation);
  const onObservedReplyDelivery = vi.fn();
  context.opts = { ...context.opts, onObservedReplyDelivery };
  context.sessionCtx = { Provider: "discord", Surface: "discord", To: "channel:refusal-proof" };
  const refusal = PROVIDER_REFUSAL_NOTICE;
  const text = `${refusal} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
  const notice = { text: provisionalNotice ? refusal : text, isError: true };
  const media = { mediaUrl: "https://example.invalid/tool-result.png" };
  const ready = { text: "Ready answer." };
  if (messageToolOnly) {
    markReplyPayloadForSourceSuppressionDelivery(media);
    markReplyPayloadForSourceSuppressionDelivery(ready);
  }
  context.execution.status = "failed";
  context.execution.result = {
    payloads: [
      ...(metadataOnly ? [] : [notice]),
      ...(withMedia ? [media] : []),
      ...(privatePartial ? [{ text: "Private unfinished notes." }] : []),
      ...(readyReply || deliveredDuplicate ? [ready] : []),
    ],
    meta: {
      durationMs: 0,
      stopReason: "error",
      error: { kind: "incomplete_turn", message: text },
      terminalReply: { disposition: "visible", text },
    },
  };
  if (deliveredDuplicate) {
    context.execution.result.messagingToolSentTexts = ["Ready answer."];
    context.execution.result.messagingToolSentTargets = [
      {
        tool: "message",
        provider: "discord",
        to: "channel:refusal-proof",
        text: "Ready answer.",
      },
    ];
  }
  if (completion === "delivered" || completion === "pending") {
    context.execution.result.sourceReplyDeliveryState = completion;
  } else if (completion === "blocked") {
    context.execution.result.didSendDeterministicApprovalPrompt = true;
  }
  context.execution.terminalFailurePayload = await resolveTerminalAgentRunFailurePayload({
    result: context.execution.result,
    run: {
      ...followupRun.run,
      replyOperation,
      scheduledAutomation: followupRun.run.scheduledAutomation !== undefined,
      currentInboundEventKind: followupRun.currentInboundEventKind,
    },
    visibleReplyDelivered: async () => false,
  });
  const accounting = await accountAgentTurn(context);
  const payloads =
    lane === "ordinary"
      ? await prepareReplyAgentPayloads({ context, accounting }).then((prepared) =>
          prepared.kind === "continue"
            ? prepared.guardedReplyPayloads
            : prepared.value
              ? [prepared.value].flat()
              : [],
        )
      : await resolveFollowupDeliveryDecision({
          turn: createTurn({ queued: followupRun, operation: replyOperation, config: context.cfg }),
          execution: { runId: context.runId, outcome: context.execution },
          accounting,
        }).then((decision) => (decision.kind === "deliver" ? decision.payloads : []));
  return { payloads, text, media, onObservedReplyDelivery };
}

it.each([
  { lane: "ordinary", withMedia: false, provisionalNotice: false },
  { lane: "ordinary", withMedia: true, provisionalNotice: false },
  { lane: "queued", withMedia: false, provisionalNotice: false },
  { lane: "queued", withMedia: true, provisionalNotice: false },
  { lane: "ordinary", withMedia: false, provisionalNotice: true },
  { lane: "ordinary", withMedia: true, provisionalNotice: true },
  { lane: "queued", withMedia: false, provisionalNotice: true },
  { lane: "queued", withMedia: true, provisionalNotice: true },
] as const)(
  "delivers refusal in $lane reply (media=$withMedia, provisional=$provisionalNotice)",
  async (testCase) => {
    const { payloads, text, media } = await selectRefusalReply(testCase);
    expect(payloads.filter((payload) => payload.text === text)).toHaveLength(1);
    expect(payloads.filter((payload) => payload.mediaUrl === media.mediaUrl)).toHaveLength(
      testCase.withMedia ? 1 : 0,
    );
    expect(payloads).toHaveLength(testCase.withMedia ? 2 : 1);
  },
);

it.each(
  (["ordinary", "queued"] as const).flatMap((lane) =>
    (["delivered", "pending", "blocked"] as const).flatMap((completion) =>
      [false, true].map((withMedia) => ({ lane, completion, withMedia })),
    ),
  ),
)("suppresses refusal in $lane reply after $completion (media=$withMedia)", async (testCase) => {
  const { payloads, text } = await selectRefusalReply(testCase);
  expect(payloads.some((payload) => payload.text === text)).toBe(false);
});

it.each([false, true])("suppresses internal queued refusal (media=%s)", async (withMedia) => {
  const { payloads, text } = await selectRefusalReply({
    lane: "queued",
    withMedia,
    internal: true,
  });
  expect(payloads.some((payload) => payload.text === text)).toBe(false);
});

it.each(
  (["ordinary", "queued"] as const).flatMap((lane) =>
    [false, true].map((withMedia) => ({ lane, withMedia })),
  ),
)("keeps the ready $lane reply without a refusal (media=$withMedia)", async (testCase) => {
  const { payloads, text } = await selectRefusalReply({ ...testCase, readyReply: true });
  expect(payloads.some((payload) => payload.text === text)).toBe(false);
  expect(payloads.filter((payload) => payload.text === "Ready answer.")).toHaveLength(1);
});

it("suppresses refusal after ordinary preparation deduplicates a delivered reply", async () => {
  const { payloads, text, media, onObservedReplyDelivery } = await selectRefusalReply({
    lane: "ordinary",
    withMedia: true,
    deliveredDuplicate: true,
  });
  expect(onObservedReplyDelivery).toHaveBeenCalledTimes(1);
  expect(
    payloads.some((payload) => payload.text === text || payload.text === "Ready answer."),
  ).toBe(false);
  expect(payloads.filter((payload) => payload.mediaUrl === media.mediaUrl)).toHaveLength(1);
});

it.each([false, true])(
  "preserves ordinary internal media without a refusal (metadataOnly=%s)",
  async (metadataOnly) => {
    const { payloads, text, media } = await selectRefusalReply({
      lane: "ordinary",
      withMedia: true,
      internal: true,
      metadataOnly,
    });
    expect(payloads.some((payload) => payload.text === text)).toBe(false);
    expect(payloads.filter((payload) => payload.mediaUrl === media.mediaUrl)).toHaveLength(1);
  },
);

it.each(["ordinary", "queued"] as const)(
  "delivers metadata-only refusal in %s reply",
  async (lane) => {
    const { payloads, text, media } = await selectRefusalReply({
      lane,
      withMedia: true,
      metadataOnly: true,
    });
    expect(payloads.filter((payload) => payload.text === text)).toHaveLength(1);
    expect(payloads.filter((payload) => payload.mediaUrl === media.mediaUrl)).toHaveLength(1);
    expect(payloads).toHaveLength(2);
  },
);

it.each(
  (["ordinary", "queued"] as const).flatMap((lane) =>
    (["required", "accepted"] as const).map((expectation) => ({ lane, expectation })),
  ),
)(
  "delivers metadata-only refusal for $expectation internal $lane reply",
  async ({ lane, expectation }) => {
    const { payloads, text } = await selectRefusalReply({
      lane,
      withMedia: true,
      internal: true,
      metadataOnly: true,
      required: expectation === "required",
      accepted: expectation === "accepted",
    });
    expect(payloads.filter((payload) => payload.text === text)).toHaveLength(1);
    expect(payloads).toHaveLength(2);
  },
);

it("suppresses metadata-only refusal for optional internal ordinary reply without media", async () => {
  const { payloads, text } = await selectRefusalReply({
    lane: "ordinary",
    withMedia: false,
    internal: true,
    metadataOnly: true,
  });
  expect(payloads.some((payload) => payload.text === text)).toBe(false);
});

it.each(["ordinary", "queued"] as const)(
  "delivers refusal beside marked media despite private text in %s reply",
  async (lane) => {
    const { payloads, text, media } = await selectRefusalReply({
      lane,
      withMedia: true,
      messageToolOnly: true,
      privatePartial: true,
    });
    const deliverable = payloads.filter(
      (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    );
    expect(deliverable).toEqual([
      expect.objectContaining({ mediaUrl: media.mediaUrl }),
      expect.objectContaining({ text }),
    ]);
  },
);

it.each(["ordinary", "queued"] as const)(
  "keeps a marked ready answer without a refusal in %s reply",
  async (lane) => {
    const { payloads, text, media } = await selectRefusalReply({
      lane,
      withMedia: true,
      messageToolOnly: true,
      privatePartial: true,
      readyReply: true,
    });
    const deliverable = payloads.filter(
      (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    );
    expect(deliverable).toEqual([
      expect.objectContaining({ mediaUrl: media.mediaUrl }),
      expect.objectContaining({ text: "Ready answer." }),
    ]);
    expect(payloads.some((payload) => payload.text === text)).toBe(false);
  },
);
