import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { QuestionWaitAnswerResult } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferred, withinTest, withTestTimeout } from "../../../test/helpers/promise.js";
import {
  claimEmbeddedPendingUserInputAnswer,
  steerActiveSessionWithOptionalDeliveryWait,
} from "../../agents/embedded-agent-runner/run/attempt-queue-message.js";
import { createTestCheckpoint, waitForGate } from "../../agents/entered-gate.test-support.js";
import { expectPendingQuestionAnswerClaimable } from "../../agents/harness/gateway-question-claim.test-support.js";
import {
  QuestionAnswerUnconfirmedError,
  type AgentQuestionDispatcher,
} from "../../agents/harness/gateway-question-dispatch.js";
import { registerPendingAgentQuestion } from "../../agents/harness/gateway-question.js";
import {
  callGatewayTool,
  withQuestionGateway,
} from "../../agents/harness/gateway-question.test-support.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  noteReplyOperationSourceReply,
  owesJoinedChannelReply,
} from "../../sessions/reply-operation-steered-input.js";
import type { ReplyBackendMessageInjectionV2 } from "../../sessions/session-controller.backend-contracts.js";
import type { ReplyBackendQueueMessageResult } from "../../sessions/session-controller.contracts.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { captureSessionControllerSourceSettlement } from "../../sessions/session-controller.mailbox.js";
import { expectNoCalls as expectNotCalled } from "../../test-utils/mock-call-assertions.js";
import { runReplyQuestionInput } from "./agent-runner-question-input.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import {
  attachSteerBackend,
  createSteerParams,
} from "./agent-runner-steer-adoption.test-support.js";
import { MessageInjectionWithdrawnError } from "./message-injection-authority.js";
import { enqueueFollowupRun, type FollowupRun } from "./queue.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import { getExistingFollowupQueue } from "./queue/state.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";
import { withQuestionCreator } from "./reply-run-question.test-support.js";
import { attachScheduledClaim, createQueueTestRun } from "./reply-tool-authority.test-support.js";
import { shouldWaitForAutomation } from "./steering-delivery-preparation.js";

const text = "candidate committed answer";
type QueueOptions = Parameters<typeof steerActiveSessionWithOptionalDeliveryWait>[2];
type SteerParams = Parameters<typeof runActiveReplySteer>[0];

function startSteer(
  key: string,
  run: FollowupRun,
  operation: SteerParams["providedReplyOperation"],
  followup: SteerParams["runFollowup"],
  state?: ReplyOperationRunState,
) {
  return runActiveReplySteer(
    createSteerParams(key, run, operation, {
      replyOperationRunState: state,
      sourceTurnId: run.messageId,
      runFollowup: followup,
    }),
  );
}

describe("question response custody through reply adoption", () => {
  it("lets an announcing job answer a channel while keeping web chat separate", () => {
    const runId = "announcing-channel";
    registerAgentRunContext(runId, {
      cronRunsByJobId: new Map([["job", { nextCheckEnabled: false }]]),
    });
    try {
      expect(shouldWaitForAutomation(runId, "telegram")).toBe(false);
      expect(shouldWaitForAutomation(runId, "webchat")).toBe(true);
    } finally {
      clearAgentRunContext(runId);
    }
  });
  const chat = { channel: "telegram", to: "1001", accountId: "default" };
  it.for([
    { label: "the same chat", route: chat, joins: true },
    { label: "the same topic", route: { ...chat, threadId: 7 }, threadId: 7, joins: true },
    { label: "another chat", route: { ...chat, to: "1002" }, joins: false },
    { label: "another topic", route: { ...chat, threadId: 7 }, threadId: 8, joins: false },
    { label: "another bot account", route: { ...chat, accountId: "second" }, joins: false },
    { label: "no resolved chat", route: undefined, joins: false },
    {
      label: "the same chat and a webhook",
      route: chat,
      delivery: {
        mode: "announce" as const,
        completionDestination: { mode: "webhook" as const, to: "https://example.invalid/hook" },
      },
      joins: false,
    },
  ])("joins=$joins when the job reports to $label", async (row) => {
    const message = createQueueTestRun({
      prompt: "check in",
      messageId: row.label,
      originatingChannel: "telegram",
      originatingTo: "1001",
      originatingThreadId: row.threadId,
    });
    await withQuestionCreator(
      `agent:main:${row.label}`,
      message,
      async (operation, fingerprint) => {
        const queueMessage = vi.fn(async () => {});
        const state: ReplyOperationRunState = {};
        const release = attachScheduledClaim(operation, row.route, row.delivery);
        try {
          attachSteerBackend(operation, fingerprint, { runId: "scheduled-work", queueMessage });
          await startSteer(`agent:main:${row.label}`, message, operation, vi.fn(), state);
        } finally {
          release();
        }
        expect(queueMessage).toHaveBeenCalledTimes(row.joins ? 1 : 0);
        expect(owesJoinedChannelReply(operation)).toBe(row.joins);
        if (!row.joins) {
          expect(state.admission).toMatchObject({ mode: "followup" });
        }
      },
    );
  });
  it.for([
    { label: "the job's report was still being sent", withdrawn: false },
    { label: "the message was taken back before the agent read it", withdrawn: true },
  ])(
    "counts a message as joined only once the agent has it: $label",
    async ({ label, withdrawn }) => {
      const key = `agent:main:${label}`;
      const message = createQueueTestRun({
        prompt: "check in",
        messageId: label,
        originatingChannel: "telegram",
        originatingTo: "1001",
      });
      await withQuestionCreator(key, message, async (operation, fingerprint) => {
        let owedWhileQueued: boolean | undefined;
        const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
          async (_text, options) => {
            options?.onQueueAccepted?.(true);
            owedWhileQueued = owesJoinedChannelReply(operation);
            if (withdrawn) {
              throw new MessageInjectionWithdrawnError("taken back");
            }
            noteReplyOperationSourceReply(operation);
          },
        );
        const release = attachScheduledClaim(operation, chat);
        try {
          attachSteerBackend(operation, fingerprint, { runId: "scheduled-work", queueMessage });
          await startSteer(key, message, operation, vi.fn(), {});
        } finally {
          release();
        }
        expect(queueMessage).toHaveBeenCalledOnce();
        expect(owedWhileQueued).toBe(false);
        expect(owesJoinedChannelReply(operation)).toBe(!withdrawn);
      });
    },
  );
  const owners = ["hidden", "silent", "checking", "no_change"];
  it.for(owners)("queues behind %s runs", async (mode, { signal }) => {
    const key = `agent:main:${mode}-followup`;
    const first = createQueueTestRun({
      prompt: "first input",
      messageId: `${mode}-first`,
      originatingChannel: mode === "checking" || mode === "no_change" ? "webchat" : "telegram",
    });
    const firstEntered = createDeferred();
    const secondEntered = createDeferred();
    const releaseFirst = createDeferred();
    const followup = vi.fn(async (run: FollowupRun) => {
      if (run.messageId === first.messageId) {
        firstEntered.resolve();
        await releaseFirst.promise;
      } else {
        secondEntered.resolve();
      }
    });
    try {
      await withQuestionCreator(key, first, async (operation, fingerprint) => {
        const queueMessage = vi.fn(async () => {});
        attachSteerBackend(operation, fingerprint, {
          runId: "accepted-backing-work",
          queueMessage,
          claimPendingUserInputAnswer: (message, options, assertCurrent, kind) =>
            claimEmbeddedPendingUserInputAnswer(message, options, key, undefined, {
              kind,
              assertCurrent,
            }),
        });
        registerAgentRunContext(
          "accepted-backing-work",
          mode === "silent"
            ? { sessionEventDelivery: false }
            : mode === "hidden"
              ? { isControlUiVisible: false, projectSessionMessages: false }
              : {
                  cronRunsByJobId: new Map([
                    [
                      "job",
                      {
                        nextCheckEnabled: false,
                        ...(mode === "no_change"
                          ? { result: { outcome: "no_change" as const } }
                          : {}),
                      },
                    ],
                  ]),
                },
        );
        for (const run of [
          first,
          { ...first, prompt: "second input", messageId: `${mode}-second` },
        ]) {
          const state: ReplyOperationRunState = {};
          const adoption = startSteer(key, run, operation, followup, state);
          if (mode === "checking" && run !== first) {
            const input = run.controllerInput;
            if (!input) {
              throw new Error("Missing parked control input");
            }
            input.steer = {
              timing: "after-tool",
              requestedAtSequence: input.sequence,
              retry: async () => undefined,
            };
          }
          await adoption;
          expect(state.admission).toEqual({
            status: "accepted",
            mode: "followup",
            reason: "steering-unavailable",
          });
        }
        expect(queueMessage).not.toHaveBeenCalled();
        operation.complete();
      });
      await withinTest(firstEntered.promise, signal);
      expect(followup).toHaveBeenCalledOnce();
      expect(followup.mock.calls[0]?.[0].prompt).toBe("first input");
      releaseFirst.resolve();
      await withinTest(secondEntered.promise, signal);
      expect(followup.mock.calls.map(([run]) => run.prompt)).toEqual([
        "first input",
        "second input",
      ]);
    } finally {
      releaseFirst.resolve();
      await Promise.allSettled(followup.mock.results.map((result) => result.value));
      clearAgentRunContext("accepted-backing-work");
      clearSessionQueues([key], "reset");
    }
  });

  it("cancels a waiting steer without waiting for its predecessor's acceptance", async () => {
    const key = "agent:main:waiting-steer-abort";
    const first = createQueueTestRun({ prompt: "first input", messageId: "first-input" });
    await withQuestionCreator(key, first, async (operation, fingerprint) => {
      const backendEntered = createTestCheckpoint();
      const firstOutcome = createDeferred();
      const firstAdopted = vi.fn(async () => {});
      const firstAbandoned = vi.fn();
      const secondDeferred = createDeferred();
      const source = new AbortController();
      const abandoned = vi.fn();
      const settled = vi.fn();
      const adopted = vi.fn(async () => {});
      const followup = vi.fn(async (_run: FollowupRun) => {});
      first.turnAdoptionLifecycle = { onAdopted: firstAdopted, onAbandoned: firstAbandoned };
      const second: FollowupRun = {
        ...first,
        prompt: "waiting input",
        messageId: "waiting-input",
        abortSignal: source.signal,
        turnAdoptionLifecycle: {
          onDeferred: () => secondDeferred.resolve(),
          onAdopted: adopted,
          onAbandoned: abandoned,
          onSettled: settled,
        },
      };
      const queueMessage = vi.fn((_message: string) => {
        backendEntered.resolve();
        return firstOutcome.promise;
      });
      attachSteerBackend(operation, fingerprint, {
        runId: "accepted-backing-work",
        queueMessage,
      });
      const firstSteer = startSteer(key, first, operation, followup);
      let waitingSteer: ReturnType<typeof startSteer> | undefined;
      try {
        await backendEntered.waitBefore(firstSteer, "first steer did not reach backend injection");
        waitingSteer = startSteer(key, second, operation, followup);
        await secondDeferred.promise;
        source.abort(new Error("cancel source waiting for predecessor acceptance"));
        await expect(
          withTestTimeout(waitingSteer, 1_000, "cancelled steer still waits for predecessor"),
        ).resolves.toBe("handled");
        expect(abandoned).toHaveBeenCalledOnce();
        expect(settled).toHaveBeenCalledOnce();
        expectNotCalled(adopted, firstAdopted, firstAbandoned);
        expect(queueMessage.mock.calls.map(([message]) => message)).toEqual(["first input"]);
        expect(
          enqueueFollowupRun(
            key,
            createQueueTestRun({ prompt: "waiting input", messageId: second.messageId }),
            { mode: "followup", debounceMs: 0 },
            "message-id",
            followup,
            false,
          ),
        ).toBe(true);
      } finally {
        firstOutcome.resolve();
        await Promise.allSettled([firstSteer, waitingSteer]);
        clearSessionQueues([key], "reset");
      }
    });
  });

  it.each(["confirmed", "unconfirmed", "disk-full", "backend-error"] as const)(
    "retains accepted input until its %s outcome settles",
    async (confirmation) => {
      const key = `agent:main:accepted-steer-abort-${confirmation}`;
      const run = createQueueTestRun({ prompt: text, messageId: `accepted-${confirmation}` });
      await withQuestionCreator(key, run, async (operation, fingerprint) => {
        const source = new AbortController();
        const accepted = createTestCheckpoint();
        const delivery = createDeferred<void | ReplyBackendQueueMessageResult>();
        const adopted = vi.fn(async () => {});
        const abandoned = vi.fn();
        const settled = vi.fn();
        const cancel = vi.fn();
        const followup = vi.fn(async (_run: FollowupRun) => {});
        run.abortSignal = source.signal;
        run.turnAdoptionLifecycle = {
          onAdopted: adopted,
          onAbandoned: abandoned,
          onSettled: settled,
        };
        attachSteerBackend(operation, fingerprint, {
          runId: "accepted-backing-work",
          cancel,
          queueMessage: (_message, options, assertCurrent) => {
            assertCurrent();
            options?.onQueueAccepted?.(true);
            accepted.resolve();
            return delivery.promise;
          },
        });
        const state: ReplyOperationRunState = {};
        const adoption = startSteer(key, run, operation, followup, state);
        void adoption.catch(() => undefined);
        const tryDuplicate = () =>
          enqueueFollowupRun(
            key,
            {
              ...createQueueTestRun({ prompt: text, messageId: run.messageId }),
              run: { ...run.run },
            },
            { mode: "followup", debounceMs: 0 },
            "message-id",
            followup,
            false,
          );
        try {
          await accepted.waitBefore(adoption, "steering finished before backend acceptance");
          if (confirmation !== "backend-error") {
            source.abort(new Error("source released while accepted input awaits confirmation"));
          }
          expectNotCalled(abandoned, settled, adopted);
          expect(tryDuplicate()).toBe(false);
          expect(followup).not.toHaveBeenCalled();
          const siblingSource = new AbortController();
          const siblingSettled = vi.fn();
          const siblingCleanup = vi.fn(async (_run: FollowupRun) => {});
          const sibling = createQueueTestRun({ prompt: "cancel sibling", messageId: "sibling" });
          sibling.run = { ...run.run };
          sibling.abortSignal = siblingSource.signal;
          sibling.turnAdoptionLifecycle = { onAdopted: async () => {}, onSettled: siblingSettled };
          expect(
            enqueueFollowupRun(
              key,
              sibling,
              { mode: "followup", debounceMs: 0 },
              "message-id",
              siblingCleanup,
              false,
            ),
          ).toBe(true);
          siblingSource.abort();
          await captureSessionControllerSourceSettlement(sibling.controllerInput!);
          expect(siblingSettled).toHaveBeenCalledOnce();
          expect(siblingCleanup).toHaveBeenCalledExactlyOnceWith(sibling);
          expectNotCalled(abandoned, settled);
          expect(tryDuplicate()).toBe(false);
          if (confirmation === "confirmed") {
            delivery.resolve();
            await expect(adoption).resolves.toBe("handled");
            expect(state.admission).toEqual({ status: "accepted", mode: "steer" });
          } else {
            const errorMessage =
              confirmation === "backend-error"
                ? "backend failed after accepting input"
                : "transcript confirmation lost";
            if (confirmation === "backend-error") {
              delivery.reject(new Error("backend failed after accepting input"));
            } else {
              delivery.resolve({
                transcriptCommit: "unconfirmed",
                errorMessage,
                ...(confirmation === "disk-full"
                  ? { cause: Object.assign(new Error("write failed"), { code: "ENOSPC" }) }
                  : {}),
              });
            }
            const result = await adoption;
            expect(state.admission).toEqual({
              status: "skipped",
              reason: "question-response-indeterminate",
            });
            expect(result).toMatchObject({
              isError: true,
              text:
                confirmation === "disk-full"
                  ? "The disk is full, so OpenClaw could not confirm your last message. Free up space on the computer running OpenClaw, then check the conversation before sending it again."
                  : "OpenClaw could not confirm that input. It was not sent again; check the conversation before retrying.",
            });
          }
          expect(adopted).toHaveBeenCalledOnce();
          expect(settled).toHaveBeenCalledOnce();
          expectNotCalled(abandoned, followup, cancel);
          expect(tryDuplicate()).toBe(false);
          expect(operation.abortSignal.aborted).toBe(false);
        } finally {
          delivery.resolve();
          await adoption.catch(() => undefined);
          clearSessionQueues([key], "reset");
        }
      });
    },
  );

  it.for(["accepted", "rejected", "indeterminate", "withdrawn"] as const)(
    "settles older steering without replaying younger accepted input: %s",
    async (outcome, { signal }) => {
      const key = "agent:main:steer-outcome-" + outcome;
      const first = createQueueTestRun({ prompt: "first", messageId: "first" });
      const abandoned = vi.fn();
      const followup = vi.fn(async (_run: FollowupRun) => {});
      onTestFinished(() => void clearSessionQueues([key], "reset"));
      const wait = (gate: PromiseLike<unknown>, work: PromiseLike<unknown>, message: string) =>
        waitForGate(gate, work, message, signal);
      await withQuestionCreator(key, first, async (operation, fingerprint) => {
        const second: FollowupRun = { ...first, prompt: "second", messageId: "second" };
        const accepted = createDeferred();
        const nativeOutcome = createDeferred<void | ReplyBackendQueueMessageResult>();
        const secondParked = createDeferred();
        const secondQueued = createDeferred();
        second.turnAdoptionLifecycle = {
          onDeferred: () => secondParked.resolve(),
          onAdopted: async () => {},
        };
        first.turnAdoptionLifecycle = { onAdopted: async () => {}, onAbandoned: abandoned };
        const queueMessage = vi.fn((message: string, options: QueueOptions) => {
          if (message === "first") {
            options?.onQueueAccepted?.(true);
            accepted.resolve();
            return nativeOutcome.promise;
          }
          secondQueued.resolve();
          return Promise.resolve();
        });
        attachSteerBackend(operation, fingerprint, {
          runId: "accepted-backing-work",
          queueMessage,
        });
        const firstSteer = startSteer(key, first, operation, followup);
        let secondSteer: ReturnType<typeof startSteer> | undefined;
        try {
          await wait(accepted.promise, firstSteer, "first steer ended before native acceptance");
          secondSteer = startSteer(key, second, operation, followup);
          await wait(
            secondParked.promise,
            secondSteer,
            "second steer ended before source admission",
          );
          await wait(
            secondQueued.promise,
            secondSteer,
            "second steer ended before backend injection",
          );
          expect(queueMessage.mock.calls.map(([message]) => message)).toEqual(["first", "second"]);
          expect(first.controllerInput?.phase).toBe("injecting");
          await expect(secondSteer).resolves.toBe("handled");
          expect(first.controllerInput?.phase).toBe("injecting");
          if (outcome === "accepted") {
            nativeOutcome.resolve();
          } else {
            nativeOutcome.reject(
              outcome === "indeterminate"
                ? new QuestionAnswerUnconfirmedError("native input outcome unknown")
                : outcome === "withdrawn"
                  ? new MessageInjectionWithdrawnError("exact input removed at delivery deadline")
                  : new Error("native queue rejected after acceptance"),
            );
          }
          await Promise.all([firstSteer, secondSteer]);
          await captureSessionControllerSourceSettlement(second.controllerInput!);
          expect(queueMessage.mock.calls.map(([message]) => message)).toEqual(["first", "second"]);
          expectNotCalled(followup, abandoned);
          expect(second.controllerInput?.phase).toBe("consumed");
          expect(getExistingFollowupQueue(key)?.items.map((run) => run.messageId) ?? []).toEqual(
            outcome === "withdrawn" ? ["first"] : [],
          );
          operation.complete();
        } finally {
          nativeOutcome.resolve();
          await Promise.allSettled([firstSteer, secondSteer]);
        }
      });
      await withinTest(captureSessionControllerSourceSettlement(first.controllerInput!), signal);
      expect(followup.mock.calls.map(([run]) => run)).toEqual(
        outcome === "withdrawn" ? [first] : [],
      );
      expect(abandoned).not.toHaveBeenCalled();
      expect(first.controllerInput?.phase).toBe("consumed");
    },
  );

  const questionSourceAuthorityChanges = [
    "next-model",
    "tool-cap",
    "permission",
    "sender",
    "source-closure",
    "legacy-dispatcher",
  ] as const;
  it.each(questionSourceAuthorityChanges)(
    "uses creator policy and incoming source authority for %s",
    async (change) => {
      const key = `agent:main:question-caller-${change}`;
      const run = createQueueTestRun({ prompt: text });
      run.run.senderIsOwner = true;
      run.run.traceAuthorized = true;
      run.run.messageProvider = "webchat";
      run.run.config = { tools: { toolsBySender: { "*": { allow: [] } } } };
      await withQuestionCreator(key, run, async (operation) => {
        const source = new AbortController();
        const committed = vi.fn();
        const legacyCall = vi.fn(async () => ({ status: "answered" }));
        const gatewayCall: AgentQuestionDispatcher = {
          version: 2,
          call: async ({ authority }) => {
            expect(authority.kind).toBe("source-bound");
            await Promise.resolve();
            if (change === "source-closure") {
              source.abort();
            }
            if (authority.kind === "source-bound") {
              authority.assertCurrent();
            }
            committed();
            return { status: "answered" };
          },
        };
        const claim = registerPendingAgentQuestion({
          questionId: `ask_caller_${change}`,
          sessionKey: key,
          questions: [{ id: "answer", header: "Answer", question: "Continue?" }],
          gatewayCall: change === "legacy-dispatcher" ? legacyCall : gatewayCall,
          answer: Promise.resolve({ status: "pending" }),
        });
        claim.attachRegistration(Promise.resolve());
        const adopted = vi.fn(async () => {});
        const settled = vi.fn();
        const state: ReplyOperationRunState = {};
        const incoming: FollowupRun = {
          ...run,
          toolsAllow: change === "tool-cap" ? [] : undefined,
          turnAdoptionLifecycle: { onAdopted: adopted, onSettled: settled },
          run: {
            ...run.run,
            provider: "next-provider",
            model: "next-model",
            senderIsOwner: change !== "sender",
          },
        };
        try {
          const result = await runReplyQuestionInput({
            commandBody: text,
            followupRun: incoming,
            sessionKey: key,
            sessionCtx: { Provider: "webchat", SenderId: run.run.senderId },
            sessionEntry:
              change === "permission"
                ? { sessionId: run.run.sessionId, updatedAt: 0, permissionMode: "guarded" }
                : undefined,
            opts: { abortSignal: source.signal, [REPLY_OPERATION_RUN_STATE]: state },
          });
          expect(operation.result).toBeNull();
          if (change === "legacy-dispatcher") {
            expect(result).toEqual({ handled: false });
            expectNotCalled(legacyCall, adopted, settled);
            expect(state.admission).toBeUndefined();
            await expectPendingQuestionAnswerClaimable(key, true);
          } else if (change === "next-model") {
            expect(result).toEqual({ handled: true, payload: undefined });
            expect(committed).toHaveBeenCalledOnce();
            expect(adopted).toHaveBeenCalledOnce();
            expect(settled).toHaveBeenCalledOnce();
          } else {
            expect(result).toMatchObject({ handled: true, payload: { isError: true } });
            expect(state.admission).toEqual({
              status: "skipped",
              reason: "question-response-refused",
            });
            expectNotCalled(committed, adopted, settled);
            await expectPendingQuestionAnswerClaimable(key, true);
          }
        } finally {
          claim.dispose();
        }
      });
    },
  );

  it("keeps source-bound input in visible FIFO when a V1 backend cannot answer a pending question", async ({
    signal,
  }) => {
    const key = "agent:main:question-v1-fallback";
    const id = "ask_v1_fallback";
    const first = createQueueTestRun({ prompt: text, messageId: "v1-first" });
    const firstEntered = createDeferred();
    const secondEntered = createDeferred();
    const releaseFirst = createDeferred();
    const followup = vi.fn(async (run: FollowupRun) => {
      if (run.messageId === first.messageId) {
        firstEntered.resolve();
        await releaseFirst.promise;
      } else {
        secondEntered.resolve();
      }
    });
    await withQuestionGateway(async (fixture) => {
      let claim: ReturnType<typeof registerPendingAgentQuestion> | undefined;
      let answerOutcome: Promise<unknown> | undefined;
      try {
        await withQuestionCreator(key, first, async (operation, fingerprint) => {
          const second: FollowupRun = { ...first, prompt: "next input", messageId: "v1-second" };
          const question = { header: "Answer", question: "Continue?", isOther: true, options: [] };
          claim = registerPendingAgentQuestion({
            questionId: id,
            sessionKey: key,
            questions: [{ id: "answer", ...question }],
          });
          const registration = callGatewayTool(
            "question.request",
            {},
            {
              id,
              sessionKey: key,
              timeoutMs: 60_000,
              questions: [{ questionId: "answer", ...question }],
            },
          );
          claim.attachRegistration(registration);
          await withinTest(registration, signal);
          const answer = callGatewayTool(
            "question.waitAnswer",
            { timeoutMs: 70_000 },
            { id, timeoutMs: 60_000, includeResolutionId: true },
          ) as Promise<QuestionWaitAnswerResult>;
          answerOutcome = answer.catch(() => undefined);
          claim.setAnswer(answer);
          await withinTest(fixture.waitStarted, signal);
          const cancel = vi.fn(() => fixture.backingRun.abort());
          const queueMessage = vi.fn(async () => {
            throw new Error("V1 backend must not receive source-bound question input");
          });
          operation.attachBackend({
            kind: "embedded",
            runId: "accepted-backing-work",
            toolAuthorityFingerprint: fingerprint,
            supportsTranscriptCommitWait: true,
            cancel,
            messageInjection: { isAvailable: () => true, queueMessage },
          });
          operation.setPhase("running");
          for (const run of [first, second]) {
            const state: ReplyOperationRunState = {};
            await withinTest(startSteer(key, run, operation, followup, state), signal);
            expect(state.admission).toEqual({
              status: "accepted",
              mode: "followup",
              reason: "steering-unavailable",
            });
          }
          expect(getExistingFollowupQueue(key)?.items.map((run) => run.prompt)).toEqual([
            text,
            "next input",
          ]);
          expectNotCalled(followup, queueMessage, cancel);
          expect(operation.abortSignal.aborted).toBe(false);
          expect(fixture.backingRun.signal.aborted).toBe(false);
          expect(
            fixture.requests.filter((request) => request.method === "question.resolve"),
          ).toEqual([]);
          expect(getSessionControllerOperation(key)).toBe(operation);
          expect(fixture.manager.get(id)?.status).toBe("pending");
          await expectPendingQuestionAnswerClaimable(key, true);
          operation.complete();
        });
        await withinTest(firstEntered.promise, signal);
        expect(followup).toHaveBeenCalledOnce();
        expect(followup.mock.calls[0]?.[0].prompt).toBe(text);
        releaseFirst.resolve();
        await withinTest(secondEntered.promise, signal);
        expect(followup.mock.calls.map(([run]) => run.prompt)).toEqual([text, "next input"]);
        expect(fixture.manager.get(id)?.status).toBe("pending");
      } finally {
        releaseFirst.resolve();
        if (fixture.manager.get(id)?.status === "pending") {
          fixture.manager.cancel(id, "test-cleanup");
        }
        await answerOutcome;
        claim?.dispose();
        await Promise.allSettled(followup.mock.results.map((result) => result.value));
        clearSessionQueues([key], "reset");
      }
    });
    expect(getSessionControllerOperation(key)).toBeUndefined();
    expect(getExistingFollowupQueue(key)).toBeUndefined();
  });
});
