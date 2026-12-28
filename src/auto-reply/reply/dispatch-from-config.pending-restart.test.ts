import assert from "node:assert/strict";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import { resolveRequesterToolPolicies } from "../../agents/requester-tool-policy.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { prepareSessionPendingInputDedupeRecovery } from "../../config/sessions/session-accessor.pending-inputs.js";
import { prepareSqliteScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import { captureSessionQueuedInputsForRestart } from "../../config/sessions/session-pending-input-history.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { continueSessionQueuedInputs } from "../../gateway/queued-chat-inputs.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import * as mailbox from "../../sessions/session-controller.mailbox.js";
import { readUserTurnRequesterOrigin } from "../../sessions/user-turn-transcript-admission.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { buildChannelUserTurnSender } from "../../sessions/user-turn-transcript.metadata.js";
import type { UserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.types.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { claimInboundDedupe, resetInboundDedupe } from "./inbound-dedupe.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx, createRoutedTestCtx } from "./test-ctx.js";

type Recorder = ReturnType<typeof createUserTurnTranscriptRecorder>;
async function cancel(...recorders: (Recorder | undefined)[]) {
  for (const recorder of recorders) {
    recorder?.finishPendingInput?.("cancelled", "failed");
  }
  for (const recorder of recorders) {
    await recorder?.waitForPendingInputSettlement?.();
  }
}
async function configureRestart(state: OpenClawTestState, tools?: OpenClawConfig["tools"]) {
  const cfg = {
    agents: {
      ownership: "explicit" as const,
      entries: { main: {} },
      defaults: { workspace: state.workspaceDir },
    },
    plugins: { enabled: false },
    ...(tools ? { tools } : {}),
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  onTestFinished(() => clearRuntimeConfigSnapshot());
  return cfg;
}

function dispatchRetriedInput(
  recorder: Recorder,
  params: Parameters<typeof dispatchReplyFromConfig>[0],
) {
  return recorder.withPendingInput?.(() =>
    dispatchReplyFromConfig({ ...params, replyOptions: { userTurnTranscriptRecorder: recorder } }),
  );
}

async function seedSource(
  target: Omit<UserTurnTranscriptTarget, "sessionEntry">,
  runId: string,
  text: string,
  timestamp?: number,
) {
  const sessionEntry = { sessionId: target.sessionId, updatedAt: Date.now() };
  await replaceSessionEntry(target, sessionEntry);
  return () =>
    createUserTurnTranscriptRecorder({
      target: { ...target, sessionEntry },
      pendingInputRequestFingerprint: `${runId}-request`,
      input: { text, timestamp, idempotencyKey: `${runId}:user` },
    });
}

it.each(["admit", "abort", "fail", "chat.send", "rotate", "rotate-busy"])(
  "records one waiting mailbox input: %s",
  async (end) => {
    await withOpenClawTestState({ label: "channel-mailbox" }, async (state) => {
      const cfg = await configureRestart(state);
      const gateway = end === "chat.send";
      const rotates = end === "rotate" || end === "rotate-busy";
      const admitted = gateway || end === "admit" || rotates;
      const sessionKey = gateway ? "agent:main:dashboard:queued" : "agent:main:telegram:direct:42";
      const sessionId = "channel-mailbox";
      const storePath = resolveDefaultSessionStorePath("main");
      const target = { agentId: "main", sessionKey, sessionId, storePath, config: cfg };
      const createRecorder = await seedSource(target, "chat-send", "Queued text");
      const supplied = gateway ? createRecorder() : undefined;
      const stage = supplied && vi.spyOn(supplied, "stageApproved");
      await supplied?.stageApproved?.({ runId: "chat-send", assertCurrent() {} });
      const start = (id: string, mailboxClaim?: mailbox.SessionControllerMailboxClaim) => {
        const operation = createReplyOperation({
          sessionKey,
          sessionId: id,
          mailboxClaim,
          resetTriggered: false,
          target: captureSessionTarget({ agentId: "main", sessionKey, storeScope: storePath }),
        });
        operation.setPhase("running");
        return operation;
      };
      const active = start(sessionId);
      let successor: typeof active | undefined;
      const waitingAgain = Promise.withResolvers<void>();
      let successorClaim: mailbox.SessionControllerMailboxClaim | undefined;
      const controller = new AbortController();
      const waiting = Promise.withResolvers<mailbox.SessionControllerInput>();
      const claim = mailbox.claimSessionControllerTask;
      using observed = vi
        .spyOn(mailbox, "claimSessionControllerTask")
        .mockImplementation((input, ...args) => {
          const selected = claim(input, ...args);
          if (successor) {
            waitingAgain.resolve();
          } else if (end === "rotate-busy") {
            void selected
              .then(() => {
                const priority = mailbox.reserveSessionControllerSource(sessionKey, {
                  policy: { mode: "interrupt" },
                  target: input.target,
                });
                return claim(priority, (next) => {
                  successorClaim = next;
                  successor = start("successor", next);
                });
              })
              .catch(waitingAgain.reject);
          }
          waiting.resolve(input);
          return selected;
        });
      const ctx = createRoutedTestCtx(
        gateway ? "webchat" : "telegram",
        gateway ? sessionKey : "telegram:42",
        {
          SessionKey: sessionKey,
          From: "telegram:42",
          SenderId: "42",
          MessageSid: "7",
          MessageSidFull: "42:7",
          Body: "Queued text",
          BodyForAgent: "Queued text",
          RawBody: "Queued text",
          CommandBody: "Queued text",
          CommandSource: undefined,
        },
      );
      resetInboundDedupe();
      const dispatch = dispatchReplyFromConfig({
        ctx,
        cfg,
        dispatcher: createReplyDispatcher({ deliver: async () => {} }),
        replyOptions: { abortSignal: controller.signal, userTurnTranscriptRecorder: supplied },
        replyResolver: async (_ctx, opts) => {
          if (end === "fail") {
            throw new Error("synthetic resolver failure");
          }
          await opts?.userTurnTranscriptRecorder?.persistApproved();
          return { text: "Delivered" };
        },
      });
      try {
        const input = await Promise.race([
          waiting.promise,
          dispatch.then(() => {
            throw new Error("dispatch did not wait");
          }),
        ]);
        expect(observed).toHaveBeenCalledOnce();
        expect((await listSessionPendingInputs(target)).items).toMatchObject([
          {
            state: "queued",
            message: {
              content: "Queued text",
              ...(gateway
                ? { idempotencyKey: "chat-send:user" }
                : {
                    idempotencyKey: expect.stringMatching(/^channel-user:v1:/u),
                    __openclaw: { transport: { channel: "telegram", messageId: "42:7" } },
                  }),
            },
          },
        ]);
        expect(await loadTranscriptEvents(target)).toEqual([]);
        if (rotates) {
          active.updateSessionId("successor");
          await replaceSessionEntry(target, { sessionId: "successor", updatedAt: Date.now() });
        }
        if (end === "abort") {
          controller.abort();
        } else {
          active.complete();
        }
        if (end === "rotate-busy") {
          await Promise.race([
            waitingAgain.promise,
            dispatch.then(() => {
              throw new Error("Missed the second wait");
            }),
          ]);
          expect(observed).toHaveBeenCalledTimes(2);
          expect(
            (await listSessionPendingInputs(target)).items.some((row) => row.state === "queued"),
          ).toBe(false);
          expect(
            (await listSessionPendingInputs({ ...target, sessionId: "successor" })).items,
          ).toMatchObject([{ state: "queued", message: { content: "Queued text" } }]);
          successor?.complete();
          if (successorClaim) {
            mailbox.releaseSessionControllerClaim(successorClaim);
          }
        }
        if (end === "fail") {
          await expect(dispatch).rejects.toThrow("synthetic resolver failure");
        } else {
          await dispatch;
        }
        if (end === "fail" || end === "abort") {
          await Promise.allSettled([input.settlement.promise]);
        } else {
          await input.settlement.promise;
        }
        if (rotates) {
          expect(
            (await listSessionPendingInputs(target)).items.some((row) => row.state === "queued"),
          ).toBe(false);
          target.sessionId = "successor";
        }
        if (stage) {
          expect(stage).toHaveBeenCalledOnce();
        }
        expect((await listSessionPendingInputs(target)).items.map((row) => row.state)).toEqual(
          admitted ? [] : ["cancelled"],
        );
        expect(
          (await loadTranscriptEvents(target)).filter(
            (event) => asOptionalRecord(event)?.type === "message",
          ),
        ).toHaveLength(admitted ? 1 : 0);
      } finally {
        controller.abort();
        active.complete();
        successor?.complete();
        if (successorClaim) {
          mailbox.releaseSessionControllerClaim(successorClaim);
        }
        await Promise.allSettled([dispatch]);
        await cancel(supplied);
        resetInboundDedupe();
      }
    });
  },
);

it("dispatches an explicitly retried input despite its prior inbound dedupe receipt", async () => {
  await withOpenClawTestState({ label: "pending-input-live-retry" }, async (state) => {
    const cfg = await configureRestart(state);
    const sessionKey = "agent:main:pending-restart";
    const sessionId = "pending-restart-session";
    const runId = "pending-restart-input";
    const target = { agentId: "main", sessionKey, sessionId, config: cfg };
    const message = "Deliver this exact source after the update";
    const createRecorder = await seedSource(target, runId, message, 100);
    const source = createRecorder();
    const ctx = createRoutedTestCtx("webchat", sessionKey, {
      AgentId: "main",
      From: "gateway-owner",
      SessionKey: sessionKey,
      MessageSid: runId,
      Body: message,
      BodyForAgent: message,
      CommandBody: message,
      CommandSource: undefined,
      CommandAuthorized: true,
    });
    resetInboundDedupe();
    const dispatcher = createReplyDispatcher({ deliver: async () => {} });
    let resumed: ReturnType<typeof createRecorder> | undefined;
    try {
      expect(await source.stageApproved?.({ runId, assertCurrent: () => {} })).toBe(true);
      const original = (await listSessionPendingInputs(target)).items[0];
      expect(original).toBeDefined();
      const claim = claimInboundDedupe(ctx);
      assert(claim.status === "claimed", "Original input did not acquire inbound dedupe");
      claim.commit();
      await cancel(source);
      resumed = createRecorder();
      expect(
        await resumed.stageApproved?.({ runId, retryCancelled: true, assertCurrent: () => {} }),
      ).toBe(true);
      expect((await listSessionPendingInputs(target)).items).toEqual([
        { ...original, state: "queued" },
      ]);
      expect(claimInboundDedupe(ctx).status).toBe("duplicate");

      const recorder = resumed;
      const replyResolver = vi.fn(async () => {
        expect(claimInboundDedupe(ctx).status).toBe("inflight");
        await recorder.persistApproved();
        return { text: "Input delivered" };
      });
      await dispatchRetriedInput(recorder, { ctx, cfg, dispatcher, replyResolver });
      expect(replyResolver).toHaveBeenCalledOnce();
      expect((await listSessionPendingInputs(target)).items).toEqual([]);
      const transcript = await loadTranscriptEvents(target);
      const userMessages = transcript.filter((event) => {
        const record = asOptionalRecord(event);
        return record?.type === "message" && asOptionalRecord(record.message)?.role === "user";
      });
      expect(userMessages).toMatchObject([
        { message: { content: message, idempotencyKey: `${runId}:user` } },
      ]);
    } finally {
      await cancel(resumed, source);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      resetInboundDedupe();
    }
  });
});

it.each([
  "initial",
  "inflight",
  "cache-miss",
  "consumed",
  "session",
  "input",
  "revoked",
  "revoked-after-read",
] as const)(
  "keeps completed inbound receipts bound to one exact live retry source (%s)",
  async (control) => {
    await withOpenClawTestState({ label: "pending-input-dedupe-controls" }, async () => {
      setRuntimeConfigSnapshot({});
      onTestFinished(() => clearRuntimeConfigSnapshot());
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dedupe",
        sessionId: "dedupe-session",
      };
      const runId = "dedupe-source";
      let current = true;
      const createRecorder = await seedSource(target, runId, "Keep this exact input");
      const assertCurrent = () => {
        if (!current) {
          throw new Error("source revoked");
        }
      };
      const original = createRecorder();
      let recorder = original;
      const ctx = buildTestCtx({
        Provider: "webchat",
        SessionKey: target.sessionKey,
        MessageSid: runId,
      });
      resetInboundDedupe();
      let restoreClock: (() => void) | undefined;
      try {
        expect(await original.stageApproved?.({ runId, assertCurrent })).toBe(true);
        const first = claimInboundDedupe(ctx);
        assert(first.status === "claimed", "Original input did not acquire inbound dedupe");
        first.commit();
        if (control !== "initial") {
          await cancel(original);
          recorder = createRecorder();
          expect(
            await recorder.stageApproved?.({ runId, retryCancelled: true, assertCurrent }),
          ).toBe(true);
        }
        const claim = async (scope = target, sourceRunId = runId) =>
          claimInboundDedupe(ctx, {
            reclaimPendingInput: await prepareSessionPendingInputDedupeRecovery(scope, sourceRunId),
          });
        let activeClaim: ReturnType<typeof claimInboundDedupe> | undefined;
        if (control === "consumed") {
          await recorder.withPendingInput?.(() => recorder.persistApproved());
        } else if (control === "cache-miss") {
          const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20 * 60_000 + 1);
          restoreClock = () => clock.mockRestore();
        } else if (control === "inflight") {
          first.release();
          activeClaim = claimInboundDedupe(ctx);
          expect(activeClaim.status).toBe("claimed");
        }
        let result: ReturnType<typeof claimInboundDedupe> | undefined;
        if (control === "revoked-after-read") {
          await recorder.withPendingInput?.(async () => {
            const reclaimPendingInput = await prepareSessionPendingInputDedupeRecovery(
              target,
              runId,
            );
            current = false;
            expect(() => claimInboundDedupe(ctx, { reclaimPendingInput })).toThrow(
              "source revoked",
            );
          });
          current = true;
        } else if (control === "revoked") {
          await expect(async () =>
            recorder.withPendingInput?.(() => {
              current = false;
              return claim();
            }),
          ).rejects.toThrow("source revoked");
          current = true;
        } else {
          result = await recorder.withPendingInput?.(() =>
            claim(
              control === "session" ? { ...target, sessionId: "replacement-session" } : target,
              control === "input" ? "another-source" : runId,
            ),
          );
          expect(result?.status).toBe(
            control === "cache-miss"
              ? "claimed"
              : control === "inflight"
                ? "inflight"
                : "duplicate",
          );
        }
        if (control === "initial" || control === "consumed") {
          expect(claimInboundDedupe(ctx).status).toBe("duplicate");
          return;
        }
        activeClaim?.release?.();
        const recovered =
          control === "cache-miss" ? result : await recorder.withPendingInput?.(() => claim());
        assert(recovered?.status === "claimed", "Retried input did not acquire inbound dedupe");
        recovered.commit();
        first.release();
        first.commit();
        expect((await recorder.withPendingInput?.(() => claim()))?.status).toBe("duplicate");
      } finally {
        restoreClock?.();
        resetInboundDedupe();
        current = true;
        await cancel(recorder, original);
      }
    });
  },
);

it("answers a queued channel message that Gateway restart replay could not restore (#203464)", async () => {
  await withOpenClawTestState({ label: "pending-input-channel-restart" }, async (state) => {
    const cfg = await configureRestart(state);
    const sessionKey = "agent:main:discord:channel:restart";
    const target = {
      agentId: "main",
      sessionKey,
      sessionId: "channel-restart",
      storePath: resolveDefaultSessionStorePath("main"),
      config: cfg,
    };
    const sessionEntry = { sessionId: target.sessionId, updatedAt: Date.now() };
    await replaceSessionEntry(target, sessionEntry);
    const message = "Queued behind a running turn before the restart";
    const ctx = createRoutedTestCtx("discord", "channel:restart", {
      AgentId: "main",
      SessionKey: sessionKey,
      MessageSid: "discord-message-1",
      SenderId: "discord-user-1",
      SenderName: "Ada",
      Body: message,
      BodyForAgent: message,
      CommandBody: message,
      CommandAuthorized: true,
    });
    const createNativeRecorder = () =>
      createUserTurnTranscriptRecorder({
        target: { ...target, sessionEntry },
        pendingInputRequestFingerprint: "discord-message-1-request",
        reclaimCancelledSourceTurn: true,
        input: {
          text: message,
          idempotencyKey: "discord:default:channel:restart:discord-message-1",
          sender: buildChannelUserTurnSender(ctx),
        },
      });
    const queued = createNativeRecorder();
    let redelivered: Recorder | undefined;
    const dispatcher = createReplyDispatcher({ deliver: async () => {} });
    try {
      expect(
        await queued.stageApproved?.({ runId: "run-before-restart", assertCurrent() {} }),
      ).toBe(true);
      const [staged] = (await listSessionPendingInputs(target)).items;
      expect(staged).toMatchObject({ state: "queued" });

      (await captureSessionQueuedInputsForRestart(target, [target])).preserve();
      await cancel(queued);
      rotateAgentEventLifecycleGeneration();
      expect((await listSessionPendingInputs(target)).items).toMatchObject([
        { id: staged!.id, state: "queued" },
      ]);
      const physical = await prepareSqliteScope(target);
      assert(physical.path, "Expected the session's physical database");
      const warn = vi.fn();
      await continueSessionQueuedInputs(
        { logGateway: { warn } } as unknown as GatewayRequestContext,
        { ...target, storePath: physical.path },
        { signal: new AbortController().signal, assertCurrent() {} },
      );
      expect((await listSessionPendingInputs(target)).items).toMatchObject([
        { id: staged!.id, state: "cancelled", endCause: "restart-unrecoverable" },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("was not sent after restart"));

      resetInboundDedupe();
      redelivered = createNativeRecorder();
      expect(
        await redelivered.stageApproved?.({ runId: "run-after-restart", assertCurrent() {} }),
      ).toBe(true);
      expect((await listSessionPendingInputs(target)).items).toMatchObject([
        { id: staged!.id, state: "queued" },
      ]);
      const recorder = redelivered;
      const replyResolver = vi.fn(async () => {
        await recorder.persistApproved();
        return { text: "Answered after restart" };
      });
      await dispatchRetriedInput(recorder, { ctx, cfg, dispatcher, replyResolver });
      expect(replyResolver).toHaveBeenCalledOnce();
      expect((await listSessionPendingInputs(target)).items).toEqual([]);
      const userMessages = (await loadTranscriptEvents(target)).filter((event) => {
        const record = asOptionalRecord(event);
        return record?.type === "message" && asOptionalRecord(record.message)?.role === "user";
      });
      expect(userMessages).toMatchObject([{ message: { content: message } }]);
    } finally {
      await cancel(redelivered, queued);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      resetInboundDedupe();
    }
  });
});

const deniedUuid = "123e4567-e89b-12d3-a456-426614174000";
const signalOrigin = {
  sessionKey: "agent:main:signal:direct:+15550001111",
  messageProvider: "signal",
  chatType: "direct",
  senderId: "+15550001111",
} as const;
const aliasedSignalOrigin = { ...signalOrigin, senderAliases: [`uuid:${deniedUuid}`] };

async function redeliverInputAfterRestart(
  state: OpenClawTestState,
  queuedOrigin: RequesterOrigin,
  redeliveredOrigin: RequesterOrigin,
) {
  const cfg = await configureRestart(state, {
    toolsBySender: { [`id:uuid:${deniedUuid}`]: { deny: ["exec"] } },
  });
  const target = {
    agentId: "main",
    sessionKey: queuedOrigin.sessionKey,
    sessionId: "signal-session",
    config: cfg,
  };
  const sessionEntry = { sessionId: target.sessionId, updatedAt: Date.now() };
  await replaceSessionEntry(target, sessionEntry);
  const create = (requesterOrigin: RequesterOrigin) =>
    createUserTurnTranscriptRecorder({
      target: { ...target, sessionEntry },
      reclaimCancelledSourceTurn: true,
      input: {
        text: "run the deploy",
        timestamp: 100,
        idempotencyKey: `${queuedOrigin.sessionKey}:1700000000000`,
        requesterOrigin,
      },
    });
  const queued = create(queuedOrigin);
  expect(await queued.stageApproved?.({ runId: "run-before-restart", assertCurrent() {} })).toBe(
    true,
  );
  const [saved] = (await listSessionPendingInputs(target)).items;
  await cancel(queued);
  rotateAgentEventLifecycleGeneration();

  const redelivered = create(redeliveredOrigin);
  onTestFinished(() => cancel(redelivered));
  expect(
    await redelivered.stageApproved?.({ runId: "run-after-restart", assertCurrent() {} }),
  ).toBe(true);
  expect((await listSessionPendingInputs(target)).items).toMatchObject([
    { id: saved!.id, state: "queued" },
  ]);
  return { cfg, saved, origin: readUserTurnRequesterOrigin(redelivered) };
}

it("continues an input queued before sender aliases existed when it is redelivered with aliases", async () => {
  await withOpenClawTestState({ label: "sender-alias-upgrade" }, async (state) => {
    const { saved } = await redeliverInputAfterRestart(state, signalOrigin, aliasedSignalOrigin);

    expect(JSON.stringify(saved?.message)).not.toContain("senderAliases");
  });
});

it("continues a WhatsApp group input from a LID sender when redelivered with its phone alias", async () => {
  await withOpenClawTestState({ label: "sender-alias-whatsapp-lid" }, async (state) => {
    // Main records the unmapped LID as the sender; this build keeps it and adds the phone alias.
    const queued = {
      sessionKey: "agent:main:whatsapp:group:123@g.us",
      messageProvider: "whatsapp",
      chatType: "group",
      groupId: "123@g.us",
      senderId: "777@lid",
    } as const;
    const { saved } = await redeliverInputAfterRestart(state, queued, {
      ...queued,
      senderAliases: ["+999", "999@s.whatsapp.net"],
    });

    expect(JSON.stringify(saved?.message)).not.toContain("senderAliases");
  });
});

it("matches tool policy for an input queued without sender aliases on the main sender id only", async () => {
  await withOpenClawTestState({ label: "sender-alias-legacy-row" }, async (state) => {
    const { cfg, saved, origin } = await redeliverInputAfterRestart(
      state,
      signalOrigin,
      signalOrigin,
    );

    expect(JSON.stringify(saved?.message)).not.toContain("senderAliases");
    expect(origin).toMatchObject(signalOrigin);
    expect(origin?.senderAliases).toBeUndefined();
    const execDenied = (toolsBySender: Record<string, { deny: string[] }>) =>
      resolveRequesterToolPolicies({
        config: { ...cfg, tools: { toolsBySender } },
        agentId: "main",
        requesterOrigin: origin,
      }).senderPolicy?.deny?.includes("exec") ?? false;
    expect(execDenied({ [`id:${signalOrigin.senderId}`]: { deny: ["exec"] } })).toBe(true);
    expect(execDenied({ [`id:uuid:${deniedUuid}`]: { deny: ["exec"] } })).toBe(false);
  });
});

it("keeps a UUID deny for an aliased input redelivered after a restart", async () => {
  await withOpenClawTestState({ label: "sender-alias-restart" }, async (state) => {
    const { cfg, origin } = await redeliverInputAfterRestart(
      state,
      aliasedSignalOrigin,
      aliasedSignalOrigin,
    );

    expect(origin?.senderAliases).toEqual([`uuid:${deniedUuid}`]);
    expect(
      resolveRequesterToolPolicies({ config: cfg, agentId: "main", requesterOrigin: origin })
        .senderPolicy?.deny,
    ).toContain("exec");
  });
});
