import { randomUUID } from "node:crypto";
import { assert, expect, it, onTestFinished, vi, type Mock } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import {
  deliveredMessageTextKey,
  progressPostKey,
} from "../../agents/embedded-agent-helpers/messaging-dedupe.js";
import {
  projectEmbeddedMessageDeliveryFact,
  readDeliveredMessageText,
  recordSourceReplySettlement,
} from "../../agents/embedded-agent-message-delivery.js";
import { applyProgressPostMutation } from "../../agents/embedded-agent-messaging-evidence.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { hasPendingGeneratedMediaTaskForSessionKey } from "../../agents/media-generation-activity.js";
import {
  admitMediaHandle,
  resetGeneratedMediaTaskActivityForTests,
} from "../../agents/media-generation-activity.test-support.js";
import {
  createRequesterAcknowledgmentGate,
  createRequesterYieldCallback,
} from "../../agents/openclaw-tools.requester-yield.js";
import { createSubagentRunParams } from "../../agents/subagent-test-fixtures.test-helpers.js";
import {
  markRequesterTurnYielded,
  registerSubagentRun,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { MediaGenerationTaskHandle } from "../../agents/tools/media-generate-background-completion.js";
import { createMediaGenerationTaskLifecycle } from "../../agents/tools/media-generate-background-shared.js";
import {
  createSessionsYieldTool,
  type SessionsYieldCallback,
} from "../../agents/tools/sessions-yield-tool.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  noteReplyOperationSourceReply,
  noteReplyOperationSteeredUserInput,
} from "../../sessions/reply-operation-steered-input.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { createBlockReplySource, setBlockReplyDelivery } from "./block-reply-delivery.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import * as pendingToolTaskDrain from "./pending-tool-task-drain.js";
import type { InternalFollowupRun } from "./queue/types.js";
import { prepareReplySourceInput } from "./reply-source-binding.js";

type WaitingStatusFixture = {
  createMinimalRun: (params?: {
    opts?: InternalGetReplyOptions;
    currentInboundEventKind?: "room_event";
    runtimePolicySessionKey?: string;
    sessionCtx?: { Provider: string; Surface: string };
    runOverrides?: { messageProvider: string };
  }) => {
    followupRun: InternalFollowupRun;
    run: () => Promise<ReplyPayload | ReplyPayload[] | undefined>;
  };
  runEmbeddedAgentMock: Pick<Mock, "mockImplementationOnce">;
};

export async function mockAcceptedWaitingStatusRun(
  runner: WaitingStatusFixture["runEmbeddedAgentMock"],
  result:
    | EmbeddedAgentRunResult
    | ((params: RunEmbeddedAgentInternalParams) => Promise<EmbeddedAgentRunResult>),
  completionTarget?: "parent",
): Promise<void> {
  const testState = await createOpenClawTestState({ label: "reply-waiting-child" });
  await resetSubagentRegistryForTests({ persist: false });
  onTestFinished(async () => {
    await resetSubagentRegistryForTests({ persist: false });
    await testState.cleanup();
  });
  await captureRuntimeConfigAsyncReader()();
  runner.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
    assert(params.preparedRunAdmission);
    assert(params.sessionKey);
    await params.preparedRunAdmission.admit("embedded");
    const spawn = {
      runId: randomUUID(),
      childSessionKey: "agent:main:subagent:waiting-child",
      expectsCompletionMessage: true,
    };
    const requester = {
      requesterSessionKey: params.sessionKey,
      requesterAgentId: params.agentId,
      requesterTurnRunId: params.runId,
    };
    await registerSubagentRun(
      createSubagentRunParams({ ...spawn, ...requester, queued: true, completionTarget }),
    );
    const runResult = typeof result === "function" ? await result(params) : result;
    if (runResult.meta.yielded) {
      expect(await markRequesterTurnYielded(requester)).toBe(1);
    }
    return { ...runResult, acceptedSessionSpawns: [spawn] };
  });
}

export function registerWaitingStatusCases({
  createMinimalRun,
  runEmbeddedAgentMock,
}: WaitingStatusFixture): void {
  it.each([
    { scenario: "a waiting reply", acknowledgment: "I’ll reply when the review is done." },
    { scenario: "a second yield without a reply" },
    {
      scenario: "a webchat-only reply with a Telegram origin",
      recoveryChannel: "webchat",
      visible: true,
    },
    { scenario: "progress already sent", progress: "sent", visible: true },
    { scenario: "only partial progress delivery", progress: "partial" },
    { scenario: "the only progress post deleted", deletion: "confirmed" },
    { scenario: "a visible progress card", progress: "card", visible: true },
    { scenario: "the only progress card deleted", progress: "card", deletion: "confirmed" },
    { scenario: "a visible Discord file", progress: "file", visible: true },
    { scenario: "the only Discord file deleted", progress: "file", deletion: "confirmed" },
    { scenario: "another progress post still visible", deletion: "one of two", visible: true },
    { scenario: "an unconfirmed deletion", deletion: "unconfirmed", visible: true },
  ])("handles the original user request with $scenario", async (testCase) => {
    const { acknowledgment, progress, deletion, visible } = testCase;
    const hasPost = deletion || progress === "card" || progress === "file";
    const channel = progress === "file" ? "discord" : hasPost ? "slack" : "telegram";
    const { options } = await prepareReplySourceInput(
      {
        SessionKey: "main",
        Provider: channel,
        SenderId: "sender-42",
        InboundEventKind: "user_request",
      },
      {},
      { runId: randomUUID() },
    );
    const onYield = vi.fn<SessionsYieldCallback>();
    let first: unknown;
    await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, async (params) => {
      const operation = findSessionControllerOperationByRunId(params.runId);
      assert(operation);
      const posts = readSourceReplyProgress(operation);
      const route =
        channel === "discord"
          ? { channelId: "222", accountId: "work" }
          : { channelId: "C1", teamId: "T1" };
      const send = (messageId: string) => {
        const sendResult =
          channel === "discord"
            ? ({
                channel,
                to: "channel:222",
                via: "direct",
                mediaUrl: "file:///tmp/report.pdf",
                deliveryStatus: "sent",
                mediaDelivered: 1,
                result: {
                  channel,
                  messageId,
                  target: { kind: "channel", id: route.channelId },
                  receipt: createMessageReceiptFromOutboundResults({
                    results: [{ channel, channelId: route.channelId, messageId }],
                    kind: "media",
                  }),
                },
              } as const)
            : undefined;
        const payload = { ok: true, messageId, sentBeforeError: progress === "partial" };
        const result = {
          kind: "send",
          action: "send",
          channel,
          handledBy: sendResult ? "core" : "plugin",
          to: sendResult?.to ?? "chat",
          accountId: route.accountId,
          dryRun: false,
          payload: sendResult ?? payload,
          sendResult,
          toolResult:
            channel === "slack"
              ? {
                  content: [],
                  details: payload,
                  [Symbol.for("openclaw.messageAction.sentPost")]: {
                    ...route,
                    messageIds: [messageId],
                    text: progress === "card" ? "" : "Checking.",
                  },
                }
              : undefined,
        } satisfies Parameters<typeof projectEmbeddedMessageDeliveryFact>[0];
        const delivery = projectEmbeddedMessageDeliveryFact(result, true);
        assert(
          delivery?.status === "settled" && delivery.partialDelivery === (progress === "partial"),
        );
        recordSourceReplySettlement({
          result,
          delivery,
          operation,
          progress: hasPost ? posts : undefined,
          currentSourceReply: true,
          final: false,
        });
        if (sendResult) {
          expect(
            readDeliveredMessageText({ details: { messageDelivery: delivery } }),
          ).toBeUndefined();
          expect(deliveredMessageTextKey in delivery).toBe(false);
          expect(progressPostKey in delivery).toBe(false);
        }
      };
      if (progress || deletion) {
        send("1");
        if (deletion) {
          assert(posts);
          if (deletion === "one of two") {
            send("2");
          }
          applyProgressPostMutation(posts, "delete", channel, undefined, {
            content: [],
            details: { ok: true },
            ...(deletion === "unconfirmed"
              ? {}
              : {
                  [Symbol.for("openclaw.messageAction.appliedMutation")]: {
                    ...route,
                    messageId: "1",
                  },
                }),
          });
        }
        expect(operation.sourceReplyDelivered).toBe(false);
      }
      const requester = {
        requesterSessionKey: params.sessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: params.runId,
      };
      const tool = createSessionsYieldTool({
        sessionId: params.sessionId,
        claimYield: createRequesterYieldCallback(requester),
        claimAcknowledgmentGate: createRequesterAcknowledgmentGate(requester),
        onYield,
      });
      const response = await tool.execute("wait", { message: "private handoff" });
      expect(JSON.stringify(response)).not.toContain("private handoff");
      first = response.details;
      if (!onYield.mock.calls.length) {
        const retry = await tool.execute("retry", { acknowledgment });
        expect(retry.details).toMatchObject({ status: "yielded" });
      }
      return {
        payloads: [],
        meta: { durationMs: 0, yielded: true, yieldAcknowledgment: onYield.mock.calls[0]?.[1] },
      };
    });
    const { followupRun, run } = createMinimalRun({
      opts: options,
      sessionCtx: { Provider: channel, Surface: channel },
      runOverrides: { messageProvider: channel },
    });
    if (testCase.recoveryChannel) {
      followupRun.recoveryRoute = { channel: testCase.recoveryChannel };
    }
    const result = await run();
    expect(first).toMatchObject({
      status: visible ? "yielded" : "acknowledgment_required",
    });
    expect(onYield).toHaveBeenCalledOnce();
    if (acknowledgment) {
      expect(result).toMatchObject({ text: acknowledgment, replyToId: "msg" });
    } else {
      expect(result).toBeUndefined();
    }
  });

  it("retains pending media ownership for an explicit external NO_REPLY turn", async () => {
    onTestFinished(resetGeneratedMediaTaskActivityForTests);
    let handle: MediaGenerationTaskHandle | undefined;
    runEmbeddedAgentMock.mockImplementationOnce(async (params: RunEmbeddedAgentInternalParams) => {
      assert(params.preparedRunAdmission);
      assert(params.sessionKey);
      await params.preparedRunAdmission.admit("embedded");
      handle = admitMediaHandle({
        taskId: "webchat-waiting-image",
        runId: `tool:image_generate:${randomUUID()}`,
        requesterSessionKey: params.sandboxSessionKey ?? params.sessionKey,
        requesterAgentId: params.agentId,
        taskLabel: "waiting image",
      });
      return {
        payloads: [],
        meta: {
          durationMs: 0,
          continuationPending: true,
          terminalReply: prepareAgentRunTerminalReply({ rawText: "NO_REPLY" }).terminalReply,
        },
      };
    });
    const { run } = createMinimalRun({
      sessionCtx: { Provider: "whatsapp", Surface: "whatsapp" },
      runOverrides: { messageProvider: "whatsapp" },
    });

    const result = await run();

    assert(handle);
    expect(
      hasPendingGeneratedMediaTaskForSessionKey(
        handle.requesterSessionKey,
        handle.requesterAgentId,
      ),
    ).toBe(true);
    expect(result).toBeUndefined();
  });

  it.each([
    {
      label: "implicit continuation",
      meta: { continuationPending: true as const },
    },
    { label: "yield without acknowledgment", meta: { yielded: true } },
    {
      label: "explicit acknowledgment",
      meta: { yielded: true, yieldAcknowledgment: "Research started; results will follow." },
    },
    {
      label: "silent yield with an unsent acknowledgment",
      meta: {
        yielded: true,
        yieldAcknowledgment: "Unsent confirmation",
        terminalReply: { disposition: "silent" as const },
      },
    },
  ])("offers progress without inventing a waiting reply for $label", async ({ meta }) => {
    await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, {
      payloads: [],
      meta: { durationMs: 0, ...meta },
    });
    const onPendingContinuation = vi.fn();
    const draft = { push: vi.fn(), retire: vi.fn() };
    const adoptContinuationProgressDraft = vi.fn<
      NonNullable<InternalGetReplyOptions["adoptContinuationProgressDraft"]>
    >((adopt) => adopt(draft));
    const { run } = createMinimalRun({
      opts: { onPendingContinuation, adoptContinuationProgressDraft },
    });

    const result = await run();
    expect(onPendingContinuation).toHaveBeenCalledOnce();
    if ("terminalReply" in meta || !("yieldAcknowledgment" in meta)) {
      expect(result).toBeUndefined();
      if (!("continuationPending" in meta)) {
        expect(adoptContinuationProgressDraft).toHaveReturnedWith(true);
      }
    } else {
      expect(result).toMatchObject({
        text: meta.yieldAcknowledgment,
        replyToId: "msg",
      });
      assert(result && !Array.isArray(result));
      expect(getReplyPayloadMetadata(result)).toMatchObject({
        continuationStatus: true,
        deliverDespiteSourceReplySuppression: true,
      });
    }
  });

  it.each([
    { label: "an unanswered steer", steer: true, expected: "floor" },
    {
      label: "an unanswered steer after an earlier reply",
      steer: true,
      replyBeforeSteer: true,
      expected: "floor",
    },
    {
      label: "an unanswered steer with an acknowledgment",
      steer: true,
      acknowledgment: "On it; results soon.",
      expected: "ack",
    },
    {
      label: "an earlier-reply turn with an acknowledgment",
      steer: true,
      replyBeforeSteer: true,
      acknowledgment: "On it; results soon.",
      expected: "ack",
    },
    { label: "a steer answered by a message", steer: true, replyAfterSteer: true },
    {
      label: "a steer followed by explicit silence",
      steer: true,
      terminalReply: { disposition: "silent" as const },
    },
    { label: "an optional turn with a steer", steer: true, optional: true },
    { label: "no steer", steer: false },
    { label: "an earlier reply and no steer", steer: false, replyBeforeSteer: true },
  ])(
    "acknowledges steered input on a yielded turn with $label",
    async ({
      steer,
      replyBeforeSteer,
      replyAfterSteer,
      acknowledgment,
      terminalReply,
      optional,
      expected,
    }) => {
      await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, async (params) => {
        const operation = findSessionControllerOperationByRunId(params.runId);
        assert(operation);
        if (replyBeforeSteer) {
          noteReplyOperationSourceReply(operation);
        }
        if (steer) {
          noteReplyOperationSteeredUserInput(operation);
        }
        if (replyAfterSteer) {
          operation.markSourceReplyDelivered();
        }
        return {
          payloads: [],
          ...(replyBeforeSteer || replyAfterSteer
            ? {
                sourceReplyDeliveryState: "missing" as const,
                messagingToolSentTexts: ["Working on it"],
                messagingToolSentTargets: [
                  {
                    tool: "message",
                    provider: "telegram",
                    to: "chat",
                    text: "Working on it",
                    sourceReplyFinal: false,
                  },
                ],
              }
            : {}),
          meta: {
            durationMs: 0,
            yielded: true,
            ...(acknowledgment ? { yieldAcknowledgment: acknowledgment } : {}),
            ...(terminalReply ? { terminalReply } : {}),
            ...(optional ? { terminalReplyExpectation: "optional" as const } : {}),
          },
        };
      });
      const { run } = createMinimalRun(
        optional ? { currentInboundEventKind: "room_event" } : undefined,
      );

      const result = await run();

      if (!expected) {
        expect(result).toBeUndefined();
        return;
      }
      expect(result).toMatchObject({
        text:
          expected === "ack"
            ? acknowledgment
            : "Got your message. Still working on it; the result will follow.",
        replyToId: "msg",
      });
      assert(result && !Array.isArray(result));
      expect(getReplyPayloadMetadata(result)).toMatchObject({
        continuationStatus: true,
        deliverDespiteSourceReplySuppression: true,
      });
    },
  );

  it.each([
    { label: "no children", acceptedSessionSpawns: [], delivered: true },
    {
      label: "a fire-and-forget child",
      acceptedSessionSpawns: [
        {
          runId: "fire-and-forget",
          childSessionKey: "agent:main:subagent:fire-and-forget",
          expectsCompletionMessage: false,
        },
      ],
      delivered: true,
    },
    {
      label: "a shared main session",
      acceptedSessionSpawns: [],
      runtimePolicySessionKey: "agent:main:telegram:default:direct:42",
      delivered: true,
    },
    { label: "a failed run", acceptedSessionSpawns: [], delivered: false },
    {
      label: "a failed run on a card that closes itself",
      acceptedSessionSpawns: [],
      delivered: false,
      fail: vi.fn(),
    },
  ])(
    "hands the progress card to a media-run continuation with $label",
    async ({ acceptedSessionSpawns, runtimePolicySessionKey, delivered, fail }) => {
      onTestFinished(resetGeneratedMediaTaskActivityForTests);
      let handle: MediaGenerationTaskHandle | undefined;
      runEmbeddedAgentMock.mockImplementationOnce(
        async (params: RunEmbeddedAgentInternalParams) => {
          assert(params.preparedRunAdmission);
          assert(params.sessionKey);
          await params.preparedRunAdmission.admit("embedded");
          handle = admitMediaHandle({
            taskId: "waiting-image",
            runId: `tool:image_generate:${randomUUID()}`,
            requesterSessionKey: params.sandboxSessionKey ?? params.sessionKey,
            requesterAgentId: params.agentId,
            taskLabel: "waiting image",
          });
          return {
            payloads: [],
            meta: { durationMs: 0, continuationPending: true },
            acceptedSessionSpawns,
          };
        },
      );
      const onPendingContinuation = vi.fn();
      const onReplyPending = vi.fn();
      const { run } = createMinimalRun({
        opts: { onPendingContinuation, onReplyPending },
        runtimePolicySessionKey,
      });

      const result = await run();
      expect(result).toMatchObject({
        text: "I’m continuing this work and will send the result when it is ready.",
      });
      expect(onReplyPending).toHaveBeenCalledOnce();
      await onPendingContinuation.mock.calls[0]?.[0]?.settle(true);
      assert(result && !Array.isArray(result) && handle);
      const draft = { push: vi.fn(), retire: vi.fn(), fail };
      expect(getReplyPayloadMetadata(result)?.progressContinuation?.adopt(draft)).toBe(true);
      const item = { itemId: handle.runId, kind: "subagent", title: "Image generation" };
      expect(draft.push.mock.calls).toEqual([[{ ...item, phase: "update", status: "running" }]]);
      const lifecycle = createMediaGenerationTaskLifecycle("image");
      if (delivered) {
        lifecycle.completeTaskRun({ handle, count: 1 });
        expect(draft.retire).toHaveBeenCalledOnce();
      } else {
        lifecycle.failTaskRun({ handle });
        expect(draft.push.mock.calls.at(-1)).toEqual([{ ...item, phase: "end", status: "failed" }]);
        expect(draft.retire).not.toHaveBeenCalled();
        if (fail) {
          expect(fail.mock.calls).toEqual([[]]);
        }
      }
    },
  );

  it.each([false, true])(
    "uses direct delivery completeness at settlement for waiting status (complete=%s)",
    async (completeAtSettlement) => {
      const source = createBlockReplySource();
      source.setComplete(completeAtSettlement);
      const onBlockReply = vi.fn(async (payload: ReplyPayload) => {
        await source.run(async () => {
          setBlockReplyDelivery(Promise.resolve({ outcome: "delivered" }), payload);
        });
      });
      await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, async (params) => {
        await params.onBlockReply?.({
          text: "Delivered caption",
          mediaUrls: ["https://example.com/direct.png"],
        });
        source.setComplete(!completeAtSettlement);
        return {
          payloads: [],
          meta: { durationMs: 0, yielded: true, yieldAcknowledgment: "Waiting sentinel" },
        };
      });
      const { run } = createMinimalRun({ opts: { onBlockReply } });

      const result = await run();

      expect(onBlockReply).toHaveBeenCalledOnce();
      if (completeAtSettlement) {
        expect(result).toBeUndefined();
      } else {
        expect(result).toMatchObject({ text: "Waiting sentinel", replyToId: "msg" });
      }
    },
  );

  it.each([
    { phase: "deferred cleanup", late: "final", earlierSuccess: false },
    { phase: "deferred cleanup", late: "progress", earlierSuccess: false },
    { phase: "deferred cleanup", late: "progress", earlierSuccess: true },
    { phase: "task drain", late: "final", earlierSuccess: false },
    { phase: "task drain", late: "progress", earlierSuccess: false },
    { phase: "task drain", late: "progress", earlierSuccess: true },
  ])(
    "settles $late delivery during $phase without redundant replies (earlier success=$earlierSuccess)",
    async ({ phase, late, earlierSuccess }) => {
      const transportStarted = createDeferred();
      const releaseTransport = createDeferred();
      const delivered: string[] = [];
      let lateDelivery: Promise<void> | undefined;
      const events: string[] = [];
      const onBlockReply = vi.fn(async (payload: ReplyPayload) => {
        if (payload.text === "Late caption") {
          transportStarted.resolve();
          await releaseTransport.promise;
          events.push("delivered");
        }
        delivered.push(payload.text ?? "");
      });
      const onToolResult = vi.fn(async () => {
        await lateDelivery;
        events.push("tool completed");
      });
      const originalDrain = pendingToolTaskDrain.drainPendingToolTasks;
      const drainSpy =
        phase === "task drain"
          ? vi
              .spyOn(pendingToolTaskDrain, "drainPendingToolTasks")
              .mockImplementation((options) => {
                events.push("drain started");
                const draining = originalDrain(options);
                releaseTransport.resolve();
                return draining;
              })
          : undefined;
      await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, async (params) => {
        if (earlierSuccess) {
          await params.onBlockReply?.({
            text: "Earlier caption",
            mediaUrls: ["https://example.com/earlier.png"],
          });
        }
        lateDelivery = Promise.resolve(
          params.onBlockReply?.({
            text: "Late caption",
            mediaUrls: ["https://example.com/late.png"],
            isCommentary: late === "progress",
          }),
        );
        await transportStarted.promise;
        if (phase === "task drain") {
          void params.onToolResult?.({ text: "Pending tool delivery" });
        }
        params.onDeferredLifecycleOwner?.({
          beginRetryWait: () => undefined,
          discard: () => undefined,
          complete: async () => {
            if (phase === "deferred cleanup") {
              releaseTransport.resolve();
              await lateDelivery;
            }
            events.push("cleanup completed");
          },
        });
        return {
          payloads: [],
          meta: { durationMs: 0, yielded: true, yieldAcknowledgment: "Waiting sentinel" },
        };
      });
      const { run } = createMinimalRun({
        opts: {
          onBlockReply,
          onToolResult,
          forceToolResultProgress: true,
          commentaryPayloadsEnabled: true,
        },
      });

      try {
        const result = await run();

        expect(delivered).toEqual(
          earlierSuccess ? ["Earlier caption", "Late caption"] : ["Late caption"],
        );
        expect(events).toEqual(
          phase === "task drain"
            ? ["cleanup completed", "drain started", "delivered", "tool completed"]
            : ["delivered", "cleanup completed"],
        );
        if (earlierSuccess || late === "final") {
          expect(result).toBeUndefined();
        } else {
          expect(result).toMatchObject({ text: "Waiting sentinel", replyToId: "msg" });
        }
      } finally {
        releaseTransport.resolve();
        await lateDelivery;
        drainSpy?.mockRestore();
      }
    },
  );

  it.each([
    { label: "no acknowledgment", warning: true },
    { label: "explicit status", acknowledgment: "Research started; results will follow." },
    {
      label: "room event",
      acknowledgment: "Research started; results will follow.",
      roomEvent: true,
      warning: true,
    },
    { label: "empty acknowledgment", acknowledgment: "[[reply_to_current]]", warning: true },
  ])("resolves an earlier tool warning with $label", async (testCase) => {
    const toolWarning = setReplyPayloadMetadata(
      { text: "⚠️ Bash failed", isError: true },
      { toolErrorWarning: { toolName: "bash" } },
    );
    await mockAcceptedWaitingStatusRun(runEmbeddedAgentMock, {
      payloads: [toolWarning],
      meta: { durationMs: 0, yielded: true, yieldAcknowledgment: testCase.acknowledgment },
    });
    const { run } = createMinimalRun({
      currentInboundEventKind: testCase.roomEvent ? "room_event" : undefined,
    });

    await expect(run()).resolves.toMatchObject({
      text: testCase.warning ? "⚠️ Bash failed" : testCase.acknowledgment,
      ...(testCase.warning ? { isError: true } : {}),
      replyToId: "msg",
    });
  });
}
