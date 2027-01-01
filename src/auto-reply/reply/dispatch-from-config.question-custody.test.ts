import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { expectPendingQuestionAnswerClaimable } from "../../agents/harness/gateway-question-claim.test-support.js";
import type { AgentQuestionDispatcher } from "../../agents/harness/gateway-question-dispatch.js";
import { registerPendingAgentQuestion } from "../../agents/harness/gateway-question.js";
import {
  createAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
} from "../../agents/harness/host-private-capabilities.js";
import { clearAgentHarnesses } from "../../agents/harness/registry.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  resolveReplyCompletion,
} from "../../agents/reply-completion.js";
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { onDiagnosticEvent, type DiagnosticEventPayload } from "../../infra/diagnostic-events.js";
import { EmbeddedQuestionBroker } from "../../infra/embedded-question-broker.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import type { MsgContext } from "../templating.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { runReplyQuestionInput } from "./agent-runner-question-input.js";
import { runActiveReplySteer } from "./agent-runner-steer-adoption.js";
import {
  attachSteerBackend,
  createSteerParams,
} from "./agent-runner-steer-adoption.test-support.js";
import {
  createDispatcher,
  diagnosticMocks,
  emptyConfig,
  hookMocks,
  mocks,
  resetPluginTtsAndThreadMocks,
  sessionBindingMocks,
  sessionStoreMocks,
  setDiscordTestRegistry,
  ttsMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import {
  automaticDirectReplyConfig,
  automaticGroupReplyConfig,
  createReplyOperation,
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  firstToolResultPayload,
  installCaptionedVoiceTestPlugin,
  requireToolResultHandler,
  setNoAbort,
  getSessionControllerOperation,
} from "./dispatch-from-config.test-support.js";
import type {
  DispatchFromConfigParams,
  DispatchFromConfigResult,
} from "./dispatch-from-config.types.js";
import { resetInboundDedupe } from "./inbound-dedupe.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import { admitFollowupRunLifecycle, completeFollowupRunLifecycle } from "./queue/lifecycle.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import type { ReplyDispatcherWithTypingOptions } from "./reply-dispatcher.types.js";
import {
  REPLY_OPERATION_RUN_STATE,
  resolveReplyOperationRunState,
  type ReplyOperationRunState,
  type ReplyPreRunRejectionCode,
} from "./reply-operation-run-state.js";
import { withQuestionCreator } from "./reply-run-question.test-support.js";
import { bindReplySourceToFollowup } from "./reply-source-binding.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);

function requireRunState(options: GetReplyOptions | undefined) {
  const state = resolveReplyOperationRunState(options);
  if (!state) {
    throw new Error("missing dispatch run state");
  }
  return state;
}

describe("question custody", () => {
  beforeEach(() => {
    describe0BeforeEach0();
    setNoAbort();
  });
  afterEach(() => {
    controllerTesting.resetSessionControllerForTest();
    resetInboundDedupe();
    clearAgentHarnesses();
  });
  it("delivers deterministic exec approval tool payloads in groups with progress suppression", async () => {
    const dispatcher = createDispatcher();
    const payload = {
      text: "Approval required.\n\n```txt\n/approve 117ba06d allow-once\n```",
      channelData: {
        execApproval: {
          approvalId: "117ba06d-1111-2222-3333-444444444444",
          approvalSlug: "117ba06d",
          allowedDecisions: ["allow-once", "allow-always", "deny"],
        },
      },
    } satisfies ReplyPayload;
    const expected = structuredClone(payload);
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", ChatType: "group" }),
      cfg: automaticGroupReplyConfig,
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onToolResult?.(payload);
        const runState = requireRunState(opts);
        runState.replyCompletion = resolveReplyCompletion(
          runState.replyCompletion?.expectation ?? "required",
          "blocked",
        );
        return {} satisfies ReplyPayload;
      },
      replyOptions: { suppressDefaultToolProgressMessages: true },
    });

    expect(dispatcher.sendToolResult).toHaveBeenCalledExactlyOnceWith(expected);
    expect(firstToolResultPayload(dispatcher)?.channelData).toStrictEqual(expected.channelData);
    expect(await dispatcher.waitForIdle()).toMatchObject({
      counts: { tool: { delivered: 1 }, final: { delivered: 0 } },
    });
  });
  it("delivers approval-unavailable notices when verbose tool progress is disabled", async () => {
    const payload = {
      text: "Exec approval is unavailable.",
      channelData: {
        execApprovalUnavailable: { reason: "no-approval-route" },
      },
    } satisfies ReplyPayload;
    const finalReply = { text: "The command could not run without an approval route." };
    const dispatcher = createDispatcher();
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", ChatType: "direct" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await requireToolResultHandler(opts?.onToolResult)(payload);
        return finalReply;
      },
    });

    expect(dispatcher.sendToolResult).toHaveBeenCalledWith(payload);
    expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith(finalReply);
  });

  function createQuestionDispatch(name: string) {
    const key = `agent:main:discord:direct:question-${name}`;
    const sessionId = `question-${name}`;
    sessionStoreMocks.currentEntry = { sessionId, updatedAt: Date.now() };
    const operation = createReplyOperation({ sessionKey: key, sessionId, resetTriggered: false });
    const cancel = vi.fn();
    operation.attachBackend({ kind: "cli", runId: "independent-question-run", cancel });
    operation.setPhase("running");
    const ctx = buildTestCtx({
      Provider: "discord",
      Surface: "discord",
      ChatType: "direct",
      From: "user:question-fixture",
      To: "channel:question-fixture",
      SessionKey: key,
      MessageSid: `question-answer-${name}`,
      BodyForAgent: "answer",
    });
    const resolveAnswer = vi.fn(async (sessionCtx: MsgContext, opts?: GetReplyOptions) => {
      const text = sessionCtx.BodyForAgent;
      if (typeof text !== "string") {
        throw new Error("missing question answer text");
      }
      // Mirrors agent-runner-run.ts: channel turns bind their source before the probe.
      const followupRun = createQueueTestRun({ prompt: text, messageId: sessionCtx.MessageSid });
      followupRun.run.sessionKey = key;
      followupRun.turnAdoptionLifecycle = opts?.turnAdoptionLifecycle;
      expect(bindReplySourceToFollowup(opts, followupRun)).toBeDefined();
      const result = await runReplyQuestionInput({
        commandBody: text,
        followupRun,
        sessionKey: key,
        sessionCtx,
        opts,
      });
      expect(result.handled).toBe(true);
      return result.handled ? result.payload : undefined;
    });
    const dispatcher = createDispatcher();
    return {
      operation,
      cancel,
      ctx,
      dispatcher,
      resolveAnswer,
      expectActive() {
        expect(cancel).not.toHaveBeenCalled();
        expect(operation.result).toBeNull();
        expect(getSessionControllerOperation(key)).toBe(operation);
      },
      expectError(text: string, reason: string) {
        expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining(text), isError: true }),
        );
        expect(diagnosticMocks.logMessageProcessed).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "error", reason }),
        );
      },
      dispatch(overrides: Partial<DispatchFromConfigParams> = {}) {
        return dispatchReplyFromConfig({
          ctx,
          cfg: { ...automaticDirectReplyConfig, diagnostics: { enabled: true } },
          dispatcher,
          replyOptions: { turnAdoptionLifecycle: { onAdopted: async () => {} } },
          replyResolver: resolveAnswer,
          ...overrides,
        });
      },
      register(params: Omit<Parameters<typeof registerPendingAgentQuestion>[0], "sessionKey">) {
        const authority = createAgentQuestionAnswerAuthority({
          sessionKey: key,
          fingerprint: "question-custody-fixture",
          project: () => "question-custody-fixture",
          assertActive: () => {},
        });
        const question = withAgentQuestionAnswerAuthority(authority, () =>
          registerPendingAgentQuestion({ sessionKey: key, ...params }),
        );
        question.attachRegistration(Promise.resolve());
        return question;
      },
    };
  }

  describe("dispatch input custody after a question response", () => {
    it.each([
      { outcome: "confirmed", failure: "settlement-error" },
      { outcome: "indeterminate", failure: "source-abort" },
    ])("does not replay $outcome input after $failure", async ({ outcome, failure }) => {
      const fixture = createQuestionDispatch(`${outcome}-${failure}`);
      const abort = new AbortController();
      const cleanupError = new Error("source settlement failed");
      const onAdopted = vi.fn(async () => {
        throw new Error("source adoption closed");
      });
      const onSettled = vi.fn(async () => {
        if (failure === "source-abort") {
          abort.abort();
        } else {
          throw cleanupError;
        }
      });
      const resolver = vi.fn(async (_ctx: MsgContext, opts?: GetReplyOptions) => {
        const state = requireRunState(opts);
        state.admission =
          outcome === "confirmed"
            ? { status: "accepted", mode: "steer" }
            : { status: "skipped", reason: "question-response-indeterminate" };
        const input = createQueueTestRun({ prompt: "answer", messageId: fixture.ctx.MessageSid });
        input.run.sessionKey = fixture.ctx.SessionKey;
        input.turnAdoptionLifecycle = opts?.turnAdoptionLifecycle;
        const source = bindReplySourceToFollowup(opts, input);
        if (!source) {
          throw new Error("Dispatch did not carry its source input");
        }
        await admitFollowupRunLifecycle(input).catch(() => {});
        completeFollowupRunLifecycle(input, "consumed");
        await source.custody.settling;
        return undefined;
      });
      try {
        const first = fixture.dispatch({
          cfg: automaticDirectReplyConfig,
          dispatcher: createDispatcher(),
          replyOptions: {
            abortSignal: abort.signal,
            turnAdoptionLifecycle: { onAdopted, onSettled },
          },
          replyResolver: resolver,
        });
        if (failure === "settlement-error") {
          await expect(first).rejects.toBe(cleanupError);
        } else {
          await expect(first).resolves.toMatchObject({ queuedFinal: false });
        }
        const replay = vi.fn(async () => ({ text: "must not replay" }));
        await fixture.dispatch({
          cfg: automaticDirectReplyConfig,
          replyResolver: replay,
        });
        expect(replay).not.toHaveBeenCalled();
        expect(onAdopted).toHaveBeenCalledOnce();
        expect(onSettled).toHaveBeenCalledOnce();
        fixture.expectActive();
      } finally {
        fixture.operation.complete();
      }
    });

    it("delivers a host question refusal when the agent owns normal replies", async () => {
      const fixture = createQuestionDispatch("host-refusal");
      const abort = new AbortController();
      const onAbandoned = vi.fn(() => abort.abort());
      const onAdopted = vi.fn(async () => {});
      const onSettled = vi.fn();
      const question = registerPendingAgentQuestion({
        sessionKey: fixture.operation.key,
        questionId: "ask_unbound_source",
        questions: [{ id: "answer", header: "Answer", question: "Continue?" }],
        answer: Promise.resolve({ status: "pending" }),
      });
      question.attachRegistration(Promise.resolve());
      try {
        await fixture.dispatch({
          replyOptions: {
            sourceReplyDeliveryMode: "message_tool_only",
            abortSignal: abort.signal,
            turnAdoptionLifecycle: { onAdopted, onSettled, onAbandoned },
          },
          replyResolver: (ctx, opts) => {
            requireRunState(opts).preRunRejection = "session-directive-rejected";
            return fixture.resolveAnswer(ctx, opts);
          },
        });
        fixture.expectError("The answer was not sent", "question-response-refused");
        expect(onAbandoned).not.toHaveBeenCalled();
        expect(onAdopted).not.toHaveBeenCalled();
        expect(onSettled).toHaveBeenCalledOnce();
        await expectPendingQuestionAnswerClaimable(fixture.operation.key, true);
        await fixture.dispatch();
        expect(fixture.resolveAnswer).toHaveBeenCalledOnce();
        expect(fixture.dispatcher.sendFinalReply).toHaveBeenCalledOnce();
        fixture.expectActive();
      } finally {
        question.dispose();
        fixture.operation.complete();
      }
    });

    it("reports an incomplete multi-question answer and keeps the question open", async () => {
      const fixture = createQuestionDispatch("incomplete-answer");
      const { dispatcher, resolveAnswer: replyResolver } = fixture;
      const onResolved = vi.fn();
      const broker = new EmbeddedQuestionBroker(createTestGatewayScheduler(), (event) => {
        if (event.event === "question.resolved") {
          onResolved(event.payload);
        }
      });
      const questionId = "ask_incomplete_answer";
      const questions = [
        { id: "destination", header: "Where", question: "Where to?" },
        { id: "budget", header: "Budget", question: "How much?" },
      ];
      broker.request({
        id: questionId,
        sessionKey: fixture.operation.key,
        questions: questions.map(({ id, ...question }) => ({
          ...question,
          questionId: id,
          options: [],
        })),
      });
      const onResumed = vi.fn();
      const answer = broker.waitAnswer({ id: questionId, includeResolutionId: true });
      const resumed = answer.then(onResumed);
      const gatewayCall: AgentQuestionDispatcher = {
        version: 2,
        call: async ({ method, params, authority }) => {
          if (authority.kind === "source-bound") {
            authority.assertCurrent();
          }
          return broker.call(method, params);
        },
      };
      const question = fixture.register({ questionId, questions, gatewayCall, answer });
      // Telegram aborts an abandoned turn, dropping the notice, and replays its update.
      const onAdopted = vi.fn(async () => {});
      const onSettled = vi.fn();
      const onAbandoned = vi.fn();
      const answerQuestion = (text: string, messageId: string) =>
        fixture.dispatch({
          ctx: { ...fixture.ctx, agentText: text, MessageSid: messageId },
          replyOptions: {
            sourceReplyDeliveryMode: "message_tool_only",
            turnAdoptionLifecycle: { onAdopted, onSettled, onAbandoned },
          },
        });
      try {
        await answerQuestion("Lisbon", "incomplete-answer");
        expect(onAdopted).toHaveBeenCalledOnce();
        expect(onSettled).toHaveBeenCalledOnce();
        expect(onAbandoned).not.toHaveBeenCalled();
        expect(dispatcher.sendFinalReply).toHaveBeenCalledOnce();
        fixture.expectError(
          "The answer was not accepted: question 'budget'",
          "question-response-rejected",
        );
        expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining("still open") }),
        );
        await expectPendingQuestionAnswerClaimable(fixture.operation.key, true);
        expect(broker.get({ id: questionId }).question).toMatchObject({ status: "pending" });
        expect(broker.get({ id: questionId }).question.answers).toBeUndefined();
        expect(onResolved).not.toHaveBeenCalled();
        expect(onResumed).not.toHaveBeenCalled();
        expect(fixture.cancel).not.toHaveBeenCalled();

        await answerQuestion("Lisbon", "incomplete-answer");
        expect(replyResolver).toHaveBeenCalledOnce();
        expect(dispatcher.sendFinalReply).toHaveBeenCalledOnce();
        expect(onResolved).not.toHaveBeenCalled();

        await answerQuestion("1: Lisbon\n2: 2000", "complete-answer");
        const answered = {
          status: "answered",
          answers: { answers: { destination: ["Lisbon"], budget: ["2000"] } },
        };
        expect(broker.get({ id: questionId }).question).toMatchObject(answered);
        await resumed;
        expect(onResolved).toHaveBeenCalledExactlyOnceWith({
          id: questionId,
          ...answered,
          resolvedBy: "plain-text",
        });
        expect(onResumed).toHaveBeenCalledOnce();
        expect(replyResolver).toHaveBeenCalledTimes(2);
        expect(dispatcher.sendFinalReply).toHaveBeenCalledOnce();

        await answerQuestion("1: Lisbon\n2: 2000", "complete-answer");
        expect(replyResolver).toHaveBeenCalledTimes(2);
        expect(onResolved).toHaveBeenCalledOnce();
        expect(onResumed).toHaveBeenCalledOnce();
        expect(fixture.cancel).not.toHaveBeenCalled();
      } finally {
        question.dispose();
        broker.stop();
        await resumed;
        fixture.operation.complete();
      }
    });

    it.each([
      { code: "INVALID_REQUEST", reason: "QUESTION_ID_IN_USE" },
      { code: "UNAVAILABLE", reason: "QUESTION_INVALID_ANSWER" },
    ])("does not report $code/$reason as an invalid answer", async ({ code, reason }) => {
      const fixture = createQuestionDispatch(`rejection-${code}-${reason}`);
      const { dispatcher } = fixture;
      const error = new GatewayClientRequestError({
        code,
        message: "question request failed",
        details: { reason },
      });
      const question = fixture.register({
        questionId: "ask_rejection_control",
        questions: [{ id: "answer", header: "Answer", question: "Continue?" }],
        answer: Promise.resolve({ status: "pending" }),
        gatewayCall: {
          version: 2,
          call: async () => {
            throw error;
          },
        },
      });
      try {
        const result = fixture.dispatch();
        if (code === "UNAVAILABLE") {
          await expect(result).resolves.toMatchObject({
            queuedFinal: true,
          });
          await expectPendingQuestionAnswerClaimable(fixture.operation.key, false);
          expect(dispatcher.sendFinalReply).toHaveBeenCalledOnce();
          fixture.expectError("confirmation was lost", "question-response-indeterminate");
        } else {
          await expect(result).rejects.toBe(error);
          await expectPendingQuestionAnswerClaimable(fixture.operation.key, true);
          expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
          expect(diagnosticMocks.logMessageProcessed).toHaveBeenCalledWith(
            expect.objectContaining({ outcome: "error", error: String(error) }),
          );
        }
        expect(dispatcher.sendFinalReply).not.toHaveBeenCalledWith(
          expect.objectContaining({ text: expect.stringContaining("The answer was not accepted") }),
        );
        expect(diagnosticMocks.logMessageProcessed).not.toHaveBeenCalledWith(
          expect.objectContaining({ reason: "question-response-rejected" }),
        );
        fixture.expectActive();
      } finally {
        question.dispose();
        fixture.operation.complete();
      }
    });

    it("still permits retry when the source failed before any input custody transfer", async () => {
      const fixture = createQuestionDispatch("before-custody");
      const error = new Error("failure before input dispatch");
      try {
        await expect(
          fixture.dispatch({
            cfg: automaticDirectReplyConfig,
            dispatcher: createDispatcher(),
            replyResolver: async () => {
              throw error;
            },
          }),
        ).rejects.toBe(error);
        const retry = vi.fn(async () => ({ text: "retry is safe" }));
        await fixture.dispatch({
          cfg: automaticDirectReplyConfig,
          dispatcher: createDispatcher(),
          replyResolver: retry,
        });
        expect(retry).toHaveBeenCalledOnce();
        expect(fixture.cancel).not.toHaveBeenCalled();
      } finally {
        fixture.operation.complete();
      }
    });
  });

  describe("unconfirmed steering notices", () => {
    const notice =
      "OpenClaw could not confirm that input. It was not sent again; check the conversation before retrying.";
    type Steer = () => Promise<ReplyPayload | undefined>;
    type Message = {
      to?: string;
      accountId?: string;
      threadId?: number;
      ctx?: Partial<MsgContext>;
      cfg?: OpenClawConfig;
      delivery?: Partial<ReplyDispatcherWithTypingOptions>;
      replyOptions?: GetReplyOptions;
      resolve?: (steer: Steer) => ReturnType<Steer>;
    };

    async function withUnconfirmedRun(
      name: string,
      test: (run: {
        send: (message?: Message) => {
          sent: string[];
          result: Promise<DispatchFromConfigResult>;
        };
        loseConfirmations: () => Promise<void>;
      }) => Promise<void>,
    ) {
      const { dispatchInboundMessageWithBufferedDispatcher } = await import("../dispatch.js");
      const key = `agent:main:unconfirmed-${name}`;
      const source = createQueueTestRun(
        { prompt: "also check the logs", originatingChannel: "telegram" },
        { messageProvider: "telegram", senderId: "alice" },
      );
      await withQuestionCreator(key, source, async (operation, fingerprint) => {
        sessionStoreMocks.currentEntry = { sessionId: operation.sessionId, updatedAt: Date.now() };
        const submitted = createDeferred();
        const confirmation = createDeferred();
        const pending: Promise<unknown>[] = [];
        let submissions = 0;
        attachSteerBackend(operation, fingerprint, {
          runId: "accepted-backing-work",
          queueMessage: async (_message, options) => {
            options?.onQueueAccepted?.(true);
            submissions += 1;
            if (submissions === pending.length) {
              submitted.resolve();
            }
            await confirmation.promise;
            return { transcriptCommit: "unconfirmed", errorMessage: "confirmation lost" };
          },
        });
        const send = (message: Message = {}) => {
          const messageId = `${name}-${pending.length}`;
          const to = message.to ?? "telegram:alice";
          const sent: string[] = [];
          const result = dispatchInboundMessageWithBufferedDispatcher({
            ctx: buildTestCtx({
              Provider: "telegram",
              Surface: "telegram",
              OriginatingChannel: "telegram",
              OriginatingTo: to,
              From: "telegram:alice",
              To: to,
              AccountId: message.accountId,
              MessageThreadId: message.threadId,
              SessionKey: key,
              MessageSid: messageId,
              BodyForAgent: source.prompt,
              ...message.ctx,
            }),
            cfg: { ...automaticDirectReplyConfig, ...message.cfg },
            dispatcherOptions: {
              ...message.delivery,
              deliver: async (payload, info) => {
                sent.push(payload.text ?? "");
                return await message.delivery?.deliver?.(payload, info);
              },
            },
            replyOptions: {
              turnAdoptionLifecycle: { onAdopted: async () => {} },
              ...message.replyOptions,
            },
            replyResolver: async (sessionCtx, opts) => {
              const steer = async () => {
                const followupRun = {
                  ...source,
                  messageId,
                  originatingTo: to,
                  originatingAccountId: message.accountId,
                  originatingThreadId: message.threadId,
                  turnAdoptionLifecycle: opts?.turnAdoptionLifecycle,
                };
                bindReplySourceToFollowup(opts, followupRun);
                const reply = await runActiveReplySteer(
                  createSteerParams(key, followupRun, operation, {
                    opts,
                    sessionCtx,
                    replyOperationRunState: requireRunState(opts),
                    runFollowup: async () => {},
                  }),
                );
                expect(requireRunState(opts).admission).toEqual({
                  status: "skipped",
                  reason: "question-response-indeterminate",
                });
                return reply === "handled" ? undefined : reply;
              };
              return message.resolve ? message.resolve(steer) : steer();
            },
          });
          pending.push(result);
          return { sent, result };
        };
        try {
          await test({
            send,
            loseConfirmations: async () => {
              await submitted.promise;
              confirmation.resolve();
            },
          });
        } finally {
          confirmation.resolve();
          await Promise.allSettled(pending);
          clearSessionQueues([key], "reset");
        }
      });
    }

    it("tells each chat, thread, and account once per run", async () => {
      for (const name of ["first", "second"]) {
        await withUnconfirmedRun(name, async ({ send, loseConfirmations }) => {
          const family = { to: "telegram:family" };
          const thread = { ...family, threadId: 7 };
          const account = { accountId: "second-bot" };
          const messages = [
            undefined,
            undefined,
            undefined,
            family,
            family,
            thread,
            thread,
            account,
            account,
          ].map((message) => send(message));
          await loseConfirmations();
          const [, repeated] = await Promise.all(messages.map(({ result }) => result));
          expect(messages.map(({ sent }) => sent)).toEqual([
            [notice],
            [],
            [],
            [notice],
            [],
            [notice],
            [],
            [notice],
            [],
          ]);
          expect(repeated).not.toHaveProperty("deferredToActiveRun");
          expect(repeated).not.toHaveProperty("noVisibleReplyFallbackEligible");
        });
      }
    });

    it.each<{ outcome: string; told: boolean; sent?: string[]; first: () => Message }>([
      {
        outcome: "fails while sending",
        told: true,
        first: () => ({
          delivery: {
            deliver: async () => {
              throw new Error("connection reset");
            },
          },
        }),
      },
      {
        outcome: "is sent without a message id",
        told: true,
        first: () => ({
          delivery: {
            deliver: async () => ({
              visibleReplySent: false,
              suppression: { reason: "adapter_returned_no_identity" },
            }),
          },
        }),
      },
      {
        outcome: "is kept for a later retry",
        told: true,
        first: () => ({
          delivery: {
            deliver: async () => {
              const cause = new PlatformMessageNotDispatchedError("offline", { cause: undefined });
              const error = new OutboundDeliveryError("offline", { cause });
              error.queueCustody = "held";
              throw error;
            },
          },
        }),
      },
      {
        outcome: "may have been sent, but not confirmed",
        told: true,
        first: () => ({
          delivery: { deliver: async () => ({ visibleReplySent: true, ambiguous: true }) },
        }),
      },
      {
        outcome: "fails before sending",
        told: false,
        first: () => ({
          delivery: {
            deliver: async () => {
              throw new PlatformMessageNotDispatchedError("offline", { cause: undefined });
            },
          },
        }),
      },
      {
        outcome: "is refused by the platform",
        told: false,
        first: () => ({
          delivery: {
            deliver: async () => {
              throw new PlatformMessageNotDispatchedError("messages_tab_disabled", {
                cause: undefined,
                retryable: false,
              });
            },
          },
        }),
      },
      {
        outcome: "is hidden by the channel",
        told: false,
        first: () => ({ delivery: { deliver: async () => ({ visibleReplySent: false }) } }),
      },
      {
        outcome: "is canceled by a hook",
        told: false,
        sent: [],
        first: () => ({
          delivery: { beforeDeliver: (payload) => (payload.text === notice ? null : payload) },
        }),
      },
      {
        outcome: "is emptied by a hook",
        told: false,
        sent: [],
        first: () => ({
          delivery: {
            beforeDeliver: (payload) =>
              payload.text === notice ? { ...payload, text: "" } : payload,
          },
        }),
      },
      {
        outcome: "is emptied by a message_sending plugin",
        told: false,
        sent: [""],
        first: () => {
          hookMocks.runner.hasHooks.mockImplementation((name) => name === "message_sending");
          hookMocks.runner.runMessageSending.mockResolvedValueOnce({ content: "" });
          return {};
        },
      },
      {
        outcome: "is dropped by a channel transform",
        told: false,
        sent: [],
        first: () => ({ delivery: { transformReplyPayload: () => null } }),
      },
      {
        outcome: "is blocked by the send policy",
        told: false,
        sent: [],
        first: () => ({ cfg: { session: { sendPolicy: { default: "deny" } } } }),
      },
      {
        outcome: "is aborted before sending",
        told: false,
        sent: [],
        first: () => {
          const abort = new AbortController();
          return {
            replyOptions: { abortSignal: abort.signal },
            resolve: async (steer) => {
              const reply = await steer();
              abort.abort();
              return reply;
            },
          };
        },
      },
    ])("counts a notice that $outcome as told: $told", async ({ outcome, told, sent, first }) => {
      await withUnconfirmedRun(
        outcome.replaceAll(" ", "-"),
        async ({ send, loseConfirmations }) => {
          const messages = [send(first()), send(), send()];
          await loseConfirmations();
          await Promise.all(messages.map(({ result }) => result));
          expect(messages.map((message) => message.sent)).toEqual([
            sent ?? [notice],
            told ? [] : [notice],
            [],
          ]);
        },
      );
    });

    function createWaitingMessage() {
      const queued = createDeferred();
      const message: Message = {
        delivery: {
          transformReplyPayload: (payload) => {
            queued.resolve();
            return payload;
          },
        },
      };
      return {
        message,
        waits: async () => {
          await queued.promise;
          await new Promise(setImmediate);
        },
      };
    }

    it.each([
      { outcome: "arrives", first: [notice], second: [] },
      { outcome: "is refused", first: [notice], second: [notice] },
      { outcome: "is canceled", first: [], second: [notice] },
    ])("waits until the first notice $outcome", async ({ outcome, first, second }) => {
      await withUnconfirmedRun(
        `slow-${outcome.replaceAll(" ", "-")}`,
        async ({ send, loseConfirmations }) => {
          const later = createWaitingMessage();
          const messages = [
            send({
              delivery: {
                beforeDeliver: async (payload) => {
                  await later.waits();
                  return outcome === "is canceled" && payload.text === notice ? null : payload;
                },
                deliver: async () => {
                  if (outcome === "is refused") {
                    throw new PlatformMessageNotDispatchedError("refused", {
                      cause: undefined,
                      retryable: false,
                    });
                  }
                },
              },
            }),
            send(later.message),
          ];
          await loseConfirmations();
          await Promise.all(messages.map(({ result }) => result));
          expect(messages.map(({ sent }) => sent)).toEqual([first, second]);
        },
      );
    });

    it("sends one notice when the later message is ready first", async () => {
      await withUnconfirmedRun("later-first", async ({ send, loseConfirmations }) => {
        const later = createWaitingMessage();
        const messages = [
          send({
            resolve: async (steer) => {
              const reply = await steer();
              await later.waits();
              return reply;
            },
          }),
          send(later.message),
        ];
        await loseConfirmations();
        await vi.waitFor(() => expect(messages.map(({ sent }) => sent)).toEqual([[notice], []]));
        await Promise.all(messages.map(({ result }) => result));
        expect(messages.map(({ sent }) => sent)).toEqual([[notice], []]);
      });
    });

    type RouteResult = Awaited<ReturnType<typeof mocks.routeReply>>;
    const routed: Message = { ctx: { Provider: "slack", Surface: "slack" } };
    const routedTexts = () => mocks.routeReply.mock.calls.map(([params]) => params.payload.text);
    const routeFirstNotice = (route: () => Promise<RouteResult>, sendStarted = true) =>
      mocks.routeReply.mockImplementationOnce(async ({ beforeDeliver }) => {
        if (sendStarted) {
          await beforeDeliver?.();
        }
        return await route();
      });
    const notSent = (options?: { retryable: false }) => ({
      ok: false,
      delivered: false,
      cause: new PlatformMessageNotDispatchedError("offline", { cause: undefined, ...options }),
    });

    it("shares one notice between a direct and a routed reply", async () => {
      await withUnconfirmedRun("direct-and-routed", async ({ send, loseConfirmations }) => {
        const delivered = createDeferred();
        const direct = send({ delivery: { deliver: async () => await delivered.promise } });
        const other = send({
          ...routed,
          resolve: async (steer) => {
            const reply = await steer();
            await vi.waitFor(() => expect(direct.sent).toEqual([notice]));
            setTimeout(delivered.resolve, 20);
            return reply;
          },
        });
        await loseConfirmations();
        await Promise.all([direct.result, other.result]);
        expect([direct.sent, routedTexts()]).toEqual([[notice], []]);
      });
    });

    it.each<{ outcome: string; told: boolean; sendStarted?: false; result: RouteResult }>([
      { outcome: "arrived", told: true, result: { ok: true, delivered: true } },
      {
        outcome: "is kept for a later retry",
        told: true,
        result: { ...notSent(), queueCustody: "held" },
      },
      {
        outcome: "may have arrived",
        told: true,
        result: { ok: true, delivered: false, ambiguous: true },
      },
      {
        outcome: "failed for an unknown reason",
        told: true,
        result: { ok: false, delivered: false, cause: new Error("connection reset") },
      },
      {
        outcome: "failed for an unknown reason before the send started",
        told: false,
        sendStarted: false,
        result: { ok: false, delivered: false, cause: new Error("no channel adapter") },
      },
      {
        outcome: "is kept for a later retry before the send started",
        told: true,
        sendStarted: false,
        result: { ...notSent(), queueCustody: "held" },
      },
      {
        outcome: "arrived in part",
        told: true,
        result: {
          ...notSent(),
          cause: createChannelPartialDeliveryError(notSent().cause, {
            messageIds: ["first-part"],
            visibleReplySent: true,
          }),
        },
      },
      { outcome: "failed before sending", told: false, result: notSent() },
      {
        outcome: "was refused by the platform",
        told: false,
        result: notSent({ retryable: false }),
      },
      {
        outcome: "was canceled by a hook",
        told: false,
        result: { ok: true, delivered: false, suppressed: true },
      },
    ])(
      "counts a routed notice that $outcome as told: $told",
      async ({ outcome, told, sendStarted, result }) => {
        await withUnconfirmedRun(
          `routed-${outcome.replaceAll(" ", "-")}`,
          async ({ send, loseConfirmations }) => {
            const firstRoute = createDeferred<RouteResult>();
            routeFirstNotice(() => firstRoute.promise, sendStarted);
            const batch = [send(routed), send(routed), send(routed)];
            await loseConfirmations();
            await vi.waitFor(() => expect(routedTexts()).toEqual([notice]));
            firstRoute.resolve(result);
            await Promise.all(batch.map((message) => message.result));
            await send(routed).result;
            expect(routedTexts()).toEqual(told ? [notice] : [notice, notice]);
          },
        );
      },
    );

    it.each([
      { waiting: "another message still waits", others: 1, last: notice },
      { waiting: "nobody else waits", others: 0, last: MISSING_REPLY_NOTICE_TEXT },
    ])(
      "does not count on an aborted message to send the notice when $waiting",
      async ({ waiting, others, last }) => {
        await withUnconfirmedRun(
          `routed-abort-${waiting.replaceAll(" ", "-")}`,
          async ({ send, loseConfirmations }) => {
            const firstRoute = createDeferred<RouteResult>();
            mocks.routeReply.mockReturnValueOnce(firstRoute.promise);
            const abort = new AbortController();
            const first = send(routed);
            const aborted = send({ ...routed, replyOptions: { abortSignal: abort.signal } });
            const rest = Array.from({ length: others }, () => send(routed));
            await loseConfirmations();
            await vi.waitFor(() => expect(routedTexts()).toEqual([notice]));
            abort.abort();
            await aborted.result;
            expect(routedTexts()).toEqual([notice]);
            firstRoute.resolve(notSent());
            await Promise.all([first, ...rest].map((message) => message.result));
            expect(routedTexts()).toEqual([notice, last]);
          },
        );
      },
    );

    it("passes the notice on until one is sent", async () => {
      await withUnconfirmedRun("routed-chain", async ({ send, loseConfirmations }) => {
        mocks.routeReply
          .mockResolvedValueOnce(notSent())
          .mockResolvedValueOnce(notSent({ retryable: false }));
        const batch = Array.from({ length: 5 }, () => send(routed));
        await loseConfirmations();
        await Promise.all(batch.map((message) => message.result));
        expect(routedTexts()).toEqual([notice, notice, notice]);
      });
    });

    it("counts the text that replaces a failed voice notice", async () => {
      installCaptionedVoiceTestPlugin("telegram");
      ttsMocks.state.synthesizeFinalAudio = true;
      const voice: Message = { ...routed, cfg: { tts: { auto: "always" } } };
      await withUnconfirmedRun("routed-voice", async ({ send, loseConfirmations }) => {
        mocks.routeReply.mockResolvedValueOnce(notSent());
        const first = send(voice);
        await loseConfirmations();
        await first.result;
        await send(voice).result;
        expect(
          mocks.routeReply.mock.calls.map(([{ payload }]) => [payload.text, payload.mediaUrl]),
        ).toEqual([
          [notice, expect.any(String)],
          [notice, undefined],
        ]);
      });
    });

    it.each([
      { when: "before the send starts", sendStarted: false, texts: [notice, notice] },
      { when: "after the send started", sendStarted: true, texts: [notice] },
    ])(
      "does not keep the others waiting when a routed notice throws $when",
      async ({ when, sendStarted, texts }) => {
        await withUnconfirmedRun(
          `routed-throw-${when.replaceAll(" ", "-")}`,
          async ({ send, loseConfirmations }) => {
            routeFirstNotice(async () => {
              throw new Error("route crashed");
            }, sendStarted);
            const batch = [send(routed), send(routed)];
            await loseConfirmations();
            const [first] = await Promise.allSettled(batch.map((message) => message.result));
            expect(first).toMatchObject({ reason: new Error("route crashed") });
            expect(routedTexts()).toEqual(texts);
          },
        );
      },
    );

    it("still says that an answer is missing when nobody else can send the notice", async () => {
      await withUnconfirmedRun("alone", async ({ send, loseConfirmations }) => {
        mocks.routeReply.mockResolvedValueOnce(notSent());
        const only = send(routed);
        await loseConfirmations();
        await only.result;
        expect(routedTexts()).toEqual([notice, MISSING_REPLY_NOTICE_TEXT]);
      });
    });

    const completionOwner = (owns: boolean): Message => ({
      replyOptions: {
        onQueuedFollowupReplyBatch: Object.assign(async () => {}, { ownsCompletion: () => owns }),
      },
    });
    it.each<{ surface: string; request: Message }>([
      { surface: "a native command", request: { ctx: { CommandSource: "native" } } },
      { surface: "a request that owns its completion", request: completionOwner(true) },
      { surface: "a request that may own its completion later", request: completionOwner(false) },
    ])("answers each unconfirmed input from $surface", async ({ surface, request }) => {
      await withUnconfirmedRun(
        surface.replaceAll(" ", "-"),
        async ({ send, loseConfirmations }) => {
          const messages = [send(), send(), send(request), send(request)];
          await loseConfirmations();
          await Promise.all(messages.map(({ result }) => result));
          expect(messages.map(({ sent }) => sent)).toEqual([[notice], [], [notice], [notice]]);
        },
      );
    });
  });
});

type Resolver = NonNullable<DispatchFromConfigParams["replyResolver"]>;
const telegramContext = {
  From: "user1",
  To: "telegram:2000",
  Provider: "telegram",
  Surface: "telegram",
  ChatType: "direct",
} as const;

const REJECTED_MODEL = "openai/REJECTED_PRIVATE_TOKEN";
const SESSION_KEY = "agent:main:session";
const cfg: OpenClawConfig = {
  diagnostics: { enabled: true, otel: { enabled: true, traces: true, captureContent: true } },
  messages: { visibleReplies: "automatic" },
};

async function dispatch(
  replyResolver: Resolver,
  overrides: Partial<DispatchFromConfigParams> = {},
) {
  const dispatcher = overrides.dispatcher ?? createDispatcher();
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Body: "hello", SessionKey: SESSION_KEY }),
    cfg,
    dispatcher,
    replyResolver,
    ...overrides,
  });
  return dispatcher;
}

async function dispatchReplyFixture(
  body: string,
  messageId: string,
  reply: ReplyPayload,
  rejection?: ReplyPreRunRejectionCode,
) {
  return dispatch(async () => reply, {
    ctx: buildTestCtx({
      Body: body,
      CommandBody: body,
      CommandAuthorized: true,
      ...telegramContext,
      SessionKey: SESSION_KEY,
      MessageSid: messageId,
    }),
    replyOptions: { [REPLY_OPERATION_RUN_STATE]: { preRunRejection: rejection } },
  });
}

describe("dispatchReplyFromConfig pre-run directive rejection", () => {
  let processedEvents: Extract<DiagnosticEventPayload, { type: "message.processed" }>[];
  let unsubscribe: () => void;

  beforeEach(() => {
    clearAgentHarnesses();
    controllerTesting.resetSessionControllerForTest();
    setDiscordTestRegistry();
    resetInboundDedupe();
    resetPluginTtsAndThreadMocks();
    mocks.routeReply
      .mockReset()
      .mockResolvedValue({ ok: true, delivered: true, messageId: "mock" });
    sessionBindingMocks.listBySession.mockReset().mockReturnValue([]);
    sessionBindingMocks.resolveByConversation.mockReset().mockReturnValue(null);
    sessionStoreMocks.currentEntry = undefined;
    sessionStoreMocks.loadSessionStoreEntry
      .mockReset()
      .mockImplementation(() => sessionStoreMocks.currentEntry);
    diagnosticMocks.logMessageProcessed.mockClear();
    diagnosticMocks.logMessageDispatchCompleted.mockClear();
    processedEvents = [];
    unsubscribe = onDiagnosticEvent((event) => {
      if (event.type === "message.processed") {
        processedEvents.push(event);
      }
    });
    diagnosticMocks.forwardToRealPipeline = true;
  });

  afterEach(() => {
    unsubscribe();
    diagnosticMocks.forwardToRealPipeline = false;
    hookMocks.runner.hasHooks.mockReset().mockReturnValue(false);
    hookMocks.runner.runBeforeDispatch.mockReset().mockResolvedValue(undefined);
  });

  it("completes a handled before_dispatch turn without waiting for queued delivery", async () => {
    hookMocks.runner.hasHooks.mockImplementation((hookName) => hookName === "before_dispatch");
    hookMocks.runner.runBeforeDispatch.mockResolvedValue({
      handled: true,
      text: "handled by hook",
    });
    const deliveryGate = createDeferred();
    const dispatcher = createReplyDispatcher({ deliver: () => deliveryGate.promise });
    try {
      const pending = dispatch(async () => undefined, {
        ctx: buildTestCtx({
          Body: "hello",
          ...telegramContext,
          SessionKey: SESSION_KEY,
          MessageSid: "handled-1",
        }),
        dispatcher,
      });
      await pending;
      expect(processedEvents).toEqual([
        expect.objectContaining({ outcome: "completed", reason: "before_dispatch_handled" }),
      ]);
      expect(diagnosticMocks.logMessageProcessed).toHaveBeenCalledWith(
        expect.not.objectContaining({ finalResponse: expect.anything() }),
      );
    } finally {
      deliveryGate.resolve();
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }
  });

  it("emits one safe skipped event without changing the reply or the next turn", async () => {
    const reason = "session-directive-rejected";
    const reply = { text: `Model "${REJECTED_MODEL}" is not allowed.`, isError: true };
    const dispatcher = await dispatchReplyFixture(
      `/model ${REJECTED_MODEL} -s`,
      "1",
      reply,
      reason,
    );

    expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith(reply);
    expect(processedEvents).toEqual([
      expect.objectContaining({
        type: "message.processed",
        agentId: "main",
        channel: "telegram",
        sessionKey: SESSION_KEY,
        messageId: "1",
        outcome: "skipped",
        reason,
      }),
    ]);
    expect(processedEvents[0]?.error).toBeUndefined();
    expect(JSON.stringify(processedEvents)).not.toContain(REJECTED_MODEL);
    for (const diagnostic of [
      diagnosticMocks.logMessageProcessed,
      diagnosticMocks.logMessageDispatchCompleted,
    ]) {
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "skipped", reason }),
      );
      expect(diagnostic.mock.calls[0]?.[0].error).toBeUndefined();
    }
    const nextReply = { text: "Agent reply." };
    const nextDispatcher = await dispatchReplyFixture("hello again", "2", nextReply);

    expect(nextDispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith(nextReply);
    expect(processedEvents).toMatchObject([
      { messageId: "1", outcome: "skipped", reason: "session-directive-rejected" },
      { messageId: "2", outcome: "completed" },
    ]);
    expect(processedEvents[1]?.reason).toBeUndefined();
  });

  it.each<[string, ReplyPayload[] | undefined, string?, boolean?]>([
    [
      "delivered reply",
      [{ text: "internal reasoning trace", isReasoning: true }, { text: "Agent reply." }],
    ],
    ["sentinel", undefined, "NO_REPLY"],
    ["delivery failure", undefined, "model answer", true],
  ])("captures only model output for %s", async (_label, replies, raw, failed) => {
    const pending = dispatch(async (_ctx, options) => {
      if (raw !== undefined) {
        options?.onRawLlmResponse?.(raw);
      }
      if (failed) {
        throw new Error("final delivery failed");
      }
      return replies;
    });
    if (failed) {
      await pending.catch(() => undefined);
    } else {
      await pending;
    }
    expect(diagnosticMocks.logMessageProcessed).toHaveBeenCalledWith(
      raw === undefined
        ? expect.not.objectContaining({ finalResponse: expect.anything() })
        : expect.objectContaining({ finalResponse: raw, ...(failed ? { outcome: "error" } : {}) }),
    );
  });

  it.each<[string, ReplyOperationRunState, boolean, string, string?]>([
    ["agent failure", {}, true, "error"],
    [
      "queue cap",
      { admission: { status: "skipped", reason: "queue-cap" } },
      false,
      "skipped",
      "queue-cap",
    ],
    [
      "injection abort",
      { messageInjectionAborted: true },
      false,
      "skipped",
      "reply_operation_aborted",
    ],
  ])(
    "preserves the terminal %s over a rejection fact",
    async (_label, state, failed, outcome, reason) => {
      const runState: ReplyOperationRunState = {
        ...state,
        preRunRejection: "session-directive-rejected",
      };
      await dispatch(
        async (_ctx, opts) => {
          Object.assign(runState, state);
          if (failed) {
            opts?.onAgentRunTerminalOutcome?.("failed");
          }
          return { text: "Existing terminal reply." };
        },
        { replyOptions: { [REPLY_OPERATION_RUN_STATE]: runState } },
      );

      expect(processedEvents).toMatchObject([{ outcome }]);
      expect(processedEvents[0]?.reason).toBe(reason);
      expect(processedEvents[0]?.error).toBeUndefined();
    },
  );
});
