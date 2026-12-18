import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { nextEventLoopTurn } from "../../../../test/helpers/promise.js";
import { createVerifiedDiscordSourceScope } from "../../../channels/inbound-event/verified-requester-source.js";
import type { Context } from "../../../llm/types.js";
import {
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { captureReplyMessageInjectionTarget } from "../../../sessions/session-controller.message-injection.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { beginSessionControllerSteer } from "../../../sessions/session-controller.steer.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { prepareParticipationTestRun } from "../../participation-ceiling.test-support.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { handleEmbeddedAttemptPromptError } from "./attempt-prompt-submit.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./attempt-sessions-yield.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";

export function registerPreparationSteeringTests() {
  it("does not inject an owner's message into a participating turn", async () => {
    const prepared = prepareCatalogExecutor({
      attempt: {
        admittedRunContext: await prepareParticipationTestRun({
          kind: "send",
          profileId: "guest",
          sessionKey: "agent:main:participant",
        }).preparedRunAdmission.admit("embedded"),
      },
    });
    try {
      expect(prepared.queueHandle.messageInjectionV2?.isAvailable()).toBe(false);
      await expect(prepared.queueHandle.queueMessage("owner input")).rejects.toThrow();
    } finally {
      prepared.subscription.unsubscribe();
    }
  });

  it("withholds verified Discord source facts while steering is pending and after acceptance", async () => {
    const source = {
      version: 1,
      provider: "discord",
      accountId: "test-account",
      senderId: "original-sender",
      channelId: "native-channel",
      guildId: "test-guild",
      channelType: 0,
    } as const;
    const sourceScope = createVerifiedDiscordSourceScope(source);
    expect(sourceScope.read()).toBeUndefined();
    const { session } = await createTestSession();
    const stream = prepareCatalogExecutor({
      activeSession: session,
      attempt: { verifiedDiscordSourceScope: sourceScope },
    });
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const queue = stream.queueHandle.messageInjectionV2!;
    let steering: ReturnType<NonNullable<typeof queue.queueMessageAsync>> | undefined;
    try {
      expect(sourceScope.read()).toEqual(source);
      steering = queue.queueMessageAsync!(
        "A different requester joined",
        {},
        {
          assertCurrent: () => {},
          compatAssertCurrent: () => {},
          prepareCurrent: async () => {
            entered.resolve();
            await release.promise;
          },
        },
        "source-bound",
      );
      await Promise.race([
        entered.promise,
        steering.then(() => {
          throw new Error("Steering settled before the preparation gate opened");
        }),
      ]);
      expect(sourceScope.read()).toBeUndefined();
      release.resolve();
      await steering;
      expect(sourceScope.read()).toBeUndefined();
    } finally {
      release.resolve();
      try {
        await steering;
      } finally {
        stream.subscription.unsubscribe();
      }
    }
  });

  it("withholds verified Discord source facts from a retained reader after stream closure", async () => {
    const sourceScope = createVerifiedDiscordSourceScope({
      version: 1,
      provider: "discord",
      accountId: "test-account",
      senderId: "original-sender",
      channelId: "native-channel",
      guildId: "test-guild",
      channelType: 0,
    });
    const { session } = await createTestSession();
    const stream = prepareCatalogExecutor({
      activeSession: session,
      attempt: { verifiedDiscordSourceScope: sourceScope },
    });
    const read = sourceScope.read;
    try {
      expect(read()?.senderId).toBe("original-sender");
    } finally {
      stream.subscription.unsubscribe();
    }
    expect(read()).toBeUndefined();
  });

  it("steers at the next model boundary past a source committed to a separate turn", async () => {
    const sessionKey = "agent:main:queued-native-predecessor";
    const fingerprint = "synthetic-compatible-steering-tools";
    const operation = createReplyOperation({
      sessionKey,
      sessionId: "session-output-schema",
      resetTriggered: false,
    });
    operation.setPhase("running");
    const older = reserveSessionControllerSource(sessionKey, { policy: { mode: "followup" } });
    const correction = reserveSessionControllerSource(sessionKey, { policy: { mode: "steer" } });
    const requests: Context[] = [];
    const started = vi.fn();
    let task: ReturnType<typeof claimSessionControllerTask> | undefined;
    let admission: ReturnType<typeof beginSessionControllerSteer> | undefined;
    const { session } = await createTestSession({
      customTools: [
        {
          name: "work",
          label: "Work",
          description: "Complete one synthetic work batch",
          parameters: Type.Object({}),
          async execute() {
            task = claimSessionControllerTask(older, started);
            const target = captureReplyMessageInjectionTarget(operation);
            if (!target) {
              throw new Error("Missing real runtime target");
            }
            admission = beginSessionControllerSteer({
              input: correction,
              target,
              text: "Correct the ongoing work",
              options: {
                waitForTranscriptCommit: true,
                isInboundUserMessage: true,
                toolAuthorityFingerprint: fingerprint,
              },
            });
            await nextEventLoopTurn();
            return { content: [{ type: "text" as const, text: "Batch complete" }], details: {} };
          },
        },
      ],
    });
    const prepared = prepareCatalogExecutor({
      activeSession: session,
      replyOperation: operation,
      sessionKey,
      attempt: { toolAuthorityFingerprint: fingerprint },
    });
    streamMocks.streamSimple.mockImplementation((model, context) => {
      requests.push(context);
      const first = requests.length === 1;
      return createAssistantResultStream(
        createAssistant(
          model,
          first ? [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] : "Done",
          first ? "toolUse" : "stop",
        ),
      );
    });
    try {
      await session.prompt("Continue working");
      expect(started).not.toHaveBeenCalled();
      expect(requests).toHaveLength(2);
      expect(requests[1]?.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          content: [{ type: "text", text: "Correct the ongoing work" }],
        }),
      );
      await expect((await admission)?.outcome).resolves.toMatchObject({ status: "accepted" });
    } finally {
      operation.complete();
      if (task) {
        const claim = await task;
        releaseSessionControllerClaim(claim);
        await claim.settlement.promise;
      }
      const attempt = await admission;
      await attempt?.outcome;
      retireSessionControllerInput(older);
      retireSessionControllerInput(correction);
      prepared.subscription.unsubscribe();
    }
  });

  it.each([true, false])(
    "saves pending peer mail only for a yielding receiver (yield: %s)",
    async (yielded) => {
      const { session } = await createTestSession();
      const run = new AbortController();
      const stream = prepareCatalogExecutor({ activeSession: session, runAbortController: run });
      const text = "Report for the active task";
      try {
        await stream.queueHandle.queueMessage(text, {
          waitForTranscriptCommit: false,
          userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
            input: { text, provenance: { kind: "inter_session", sourceTool: "sessions_send" } },
            target: createTestUserTurnTranscriptTarget(),
          }),
        });
        run.abort(yielded ? SESSIONS_YIELD_ABORT_REASON : "user_abort");
        await handleEmbeddedAttemptPromptError({
          activeSession: session,
          attempt: { runId: "receiver", sessionId: session.sessionId },
          error: new Error("aborted", { cause: run.signal.reason }),
          markYieldAborted() {},
          withOwnedTranscriptWrite: async (write) => write(),
          yieldAbortSettled: null,
          yieldDetected: yielded,
          yieldMessage: null,
          withdrawnYieldMail: stream.withdrawnYieldMail,
        });
        const saved = session.sessionManager
          .buildSessionContext()
          .messages.filter((message) => JSON.stringify(message).includes(text));
        expect(saved).toHaveLength(yielded ? 1 : 0);
        expect(session.getSteeringMessages()).toEqual([]);
      } finally {
        stream.subscription.unsubscribe();
      }
    },
  );

  it.each([true, false])(
    "withdraws preparation-time steering on closure (wait for commit: %s)",
    async (waitForTranscriptCommit) => {
      const { session } = await createTestSession();
      vi.useFakeTimers();
      const prepared = prepareCatalogExecutor({ activeSession: session });
      const abort = new AbortController();
      const accepted = createDeferredCore<boolean>();
      const settled = vi.fn();
      await session.steer("unrelated control");
      const receipt = prepared.queueHandle
        .queueMessage("queued during preparation", {
          waitForTranscriptCommit,
          abortSignal: abort.signal,
          onQueueAccepted: accepted.resolve,
          onQueueSettled: settled,
        })
        .then(
          () => ({ error: undefined }),
          (error: unknown) => ({ error }),
        );
      try {
        await expect(accepted.promise).resolves.toBe(true);
        expect(settled).not.toHaveBeenCalled();
        prepared.stopAcceptingSteerMessages();
        await vi.advanceTimersByTimeAsync(0);

        expect(settled).toHaveBeenCalledOnce();
        expect(session.getSteeringMessages()).toEqual(["unrelated control"]);
        expect(await receipt).toEqual({
          error: waitForTranscriptCommit
            ? expect.objectContaining({ name: "MessageInjectionWithdrawnError" })
            : undefined,
        });
        expect(prepared.queueHandle.isAborted?.()).toBe(false);
      } finally {
        abort.abort();
        await vi.advanceTimersByTimeAsync(0);
        await receipt;
        prepared.subscription.unsubscribe();
        vi.useRealTimers();
      }
    },
  );
}
