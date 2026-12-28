import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import * as pending from "../../config/sessions/session-accessor.pending-inputs.js";
import { getReplyFromConfig as getSdkReply } from "../../plugin-sdk/reply-runtime.js";
import * as globalHooks from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import * as mailbox from "../../sessions/session-controller.mailbox.js";
import { captureSelfSnooze } from "../../sessions/session-self-snooze.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { attachSteerBackend } from "./agent-runner-steer-adoption.test-support.js";
import {
  stageMailboxChannelInput,
  readMailboxChannelInput,
  finalizeMailboxChannelInput,
} from "./channel-queued-input.js";
import { dispatchReplyFromConfig } from "./dispatch-from-config.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { getReplyFromConfig } from "./get-reply.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { clearFollowupQueue } from "./queue/state.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import {
  prepareReplySourceInput,
  releaseReplyInputLane,
  retireUnadoptedReplySource,
} from "./reply-source-binding.js";
import { bindReplyInputLane } from "./reply-source-binding.types.js";
import { prepareReplyToolAuthority } from "./reply-tool-authority.js";
import { buildChannelSourceTurnId, setChannelSourceTurnId } from "./source-turn-id.js";

const preparation = vi.hoisted(() => ({
  hold: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("./get-reply-run-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./get-reply-run-helpers.js")>();
  return {
    ...actual,
    loadEmbeddedAgentRuntime: async () => {
      await preparation.hold?.();
      return actual.loadEmbeddedAgentRuntime();
    },
  };
});

vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(async () => ({
    payloads: [{ text: "Synthetic provider result" }],
    meta: { durationMs: 1 },
  })),
}));

async function setupReply(
  mode: "interrupt" | "followup" | "steer" | "collect",
  drop?: "old" | "new" | "summarize",
) {
  const state = await createOpenClawTestState({
    label: "cancelled-interrupt",
    env: { OPENCLAW_TEST_FAST: "0" },
  });
  onTestFinished(async () => {
    preparation.hold = undefined;
    await state.cleanup();
    clearRuntimeConfigSnapshot();
    vi.clearAllMocks();
  });
  const cfg = withFullRuntimeReplyConfig({
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        model: { primary: "mock-openai/gpt-4o" },
        models: { "mock-openai/gpt-4o": { agentRuntime: { id: "openclaw" } } },
      },
    },
    plugins: { enabled: false },
    messages: { queue: { mode, ...(drop ? { cap: 1, drop } : {}) } },
  });
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  return { cfg, state };
}

function sdkMessage(body = "/usage cost") {
  return finalizeInboundContext({
    Provider: "webchat",
    Surface: "webchat",
    ChatType: "direct",
    SessionKey: "agent:main:dashboard:usage",
    Body: body,
    CommandAuthorized: true,
  });
}

it("settles the session read without releasing input after the aggregate fails", async () => {
  const { cfg } = await setupReply("followup");
  const cache = await import("../../infra/session-cost-usage-cache-runtime.js");
  const session = await import("../../infra/session-cost-usage-reporting.js");
  const failure = new Error("aggregate unavailable");
  const events: string[] = [];
  const read = session.loadSessionCostSummary;
  using sessionRead = vi.spyOn(session, "loadSessionCostSummary");
  using aggregateRead = vi.spyOn(cache, "loadCostUsageSummary");
  sessionRead.mockImplementationOnce((params) =>
    read(params).finally(() => events.push("settled")),
  );
  aggregateRead.mockRejectedValueOnce(failure);
  const turnAdoptionLifecycle = {
    onAdopted: () => {},
    ...bindReplyInputLane(
      () => events.push("release"),
      () => false,
    ),
  };
  await expect(getSdkReply(sdkMessage(), { turnAdoptionLifecycle }, cfg)).rejects.toBe(failure);
  expect(events).toEqual(["settled"]);
});

it.each(["costs", "cost today"])("keeps /usage %s in turn order", async (arg) => {
  const { cfg } = await setupReply("followup");
  const release = vi.fn();
  const turnAdoptionLifecycle = { onAdopted: vi.fn(), ...bindReplyInputLane(release, () => false) };
  const reply = await getSdkReply(sdkMessage(`/usage ${arg}`), { turnAdoptionLifecycle }, cfg);
  expect(Array.isArray(reply) ? reply[0]?.text : reply?.text).toContain("Usage cost");
  expect(release).not.toHaveBeenCalled();
});

it("cancels a direct SDK cost report after input release", async () => {
  const { cfg } = await setupReply("followup");
  const controller = new AbortController();
  const reason = new Error("cost lookup canceled");
  const reply = getSdkReply(
    sdkMessage(),
    {
      abortSignal: controller.signal,
      turnAdoptionLifecycle: {
        onAdopted: () => {},
        ...bindReplyInputLane(
          () => controller.abort(reason),
          () => false,
        ),
      },
    },
    cfg,
  );
  await expect(reply).rejects.toBe(reason);
});

it("returns the direct SDK reply while a cost report is pending", async () => {
  const { cfg } = await setupReply("followup");
  const cost = await prepareReplySourceInput(sdkMessage(), cfg, undefined);
  try {
    releaseReplyInputLane(cost.options);
    expect(cost.input?.phase).toBe("replying");
    const reply = await getSdkReply(sdkMessage("What is next?"), undefined, cfg);
    expect(Array.isArray(reply) ? reply[0] : reply).toMatchObject({
      text: "Synthetic provider result",
    });
  } finally {
    retireUnadoptedReplySource(cost.input);
  }
});

it.each(["no transport ID", "declined audio placeholder"])(
  "delivers a prepared message after a mailbox wait: %s",
  async (mode) => {
    const { cfg } = await setupReply("followup");
    const sessionKey = "agent:main:telegram:direct:101";
    const sessionId = "mailbox-preparation";
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const target = { sessionKey, sessionId, storePath, agentId: "main" };
    await replaceSessionEntry(target, { sessionId, updatedAt: Date.now() });
    const audio = mode === "declined audio placeholder";
    const text = audio ? "Spoken words" : "Hello";
    const prepared = audio ? "Transcript:\nSpoken words" : text;
    const writes: unknown[] = [];
    if (audio) {
      globalHooks.initializeGlobalHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_message_write",
            handler: (event) => {
              const message = asOptionalRecord(asOptionalRecord(event)?.message);
              if (message?.role === "user") {
                writes.push(message.content);
                return { block: message.content === "<media:audio>" };
              }
              return undefined;
            },
          },
        ]),
      );
      onTestFinished(globalHooks.resetGlobalHookRunner);
    }
    const active = createReplyOperation({
      sessionKey,
      sessionId,
      resetTriggered: false,
      target: captureSessionTarget({ agentId: "main", sessionKey, storeScope: storePath }),
    });
    active.setPhase("running");
    const claim = mailbox.claimSessionControllerTask;
    using observed = vi
      .spyOn(mailbox, "claimSessionControllerTask")
      .mockImplementationOnce((...args) => {
        const pendingClaim = claim(...args);
        active.complete();
        return pendingClaim;
      });
    const raw = audio ? "<media:audio>" : text;
    const dispatcher = createReplyDispatcher({ deliver: async () => {} });
    try {
      await dispatchReplyFromConfig({
        cfg,
        dispatcher,
        ctx: finalizeInboundContext({
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          SessionKey: sessionKey,
          SenderId: "101",
          From: "telegram:101",
          To: "telegram:101",
          OriginatingChannel: "telegram",
          OriginatingTo: "telegram:101",
          MessageSid: audio ? "voice-1" : undefined,
          Body: raw,
          RawBody: raw,
          BodyForAgent: raw,
        }),
        replyResolver: (ctx, options) =>
          getReplyFromConfig(
            audio
              ? {
                  ...ctx,
                  Body: text,
                  BodyForAgent: text,
                  Transcript: text,
                  MediaUnderstandingTranscriptText: prepared,
                }
              : ctx,
            options,
            cfg,
          ),
      });
      expect(observed).toHaveBeenCalledOnce();
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      if (audio) {
        expect(writes).toEqual([raw, "Transcript:\nSpoken words"]);
      }
      const users = (await loadTranscriptEvents(target)).flatMap((event) => {
        const message = asOptionalRecord(asOptionalRecord(event)?.message);
        return message?.role === "user" ? [message.content] : [];
      });
      expect(users).toEqual([prepared]);
      expect((await listSessionPendingInputs(target)).items).toEqual([]);
    } finally {
      active.complete();
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }
  },
);

it.each(["empty", "busy-first", "idle-first", "raw-restart", "raw-restart-changed", "snooze"])(
  "finalizes a waiting channel source: %s",
  async (mode) => {
    const { cfg } = await setupReply("followup");
    const sessionKey = "agent:main:telegram:direct:101";
    const sessionId = "mailbox-redelivery";
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const sessionEntry = { sessionId, updatedAt: Date.now() };
    const target = { sessionKey, sessionId, storePath, agentId: "main", sessionEntry, config: cfg };
    await replaceSessionEntry(target, sessionEntry);
    const ctx = finalizeInboundContext({
      Provider: "telegram",
      ChatType: "direct",
      SessionKey: sessionKey,
      SenderId: "101",
      From: "telegram:101",
      To: "telegram:101",
      MessageSid: "19",
      RawBody: mode === "empty" ? "" : mode === "snooze" ? "Question" : "/think high Question",
      BodyForAgent: mode === "snooze" ? "Question" : "/think high Question",
      Body: mode === "snooze" ? "Question" : "/think high Question",
    });
    const idempotencyKey = buildChannelSourceTurnId({
      provider: "telegram",
      conversationId: "telegram:101",
      messageId: "19",
    });
    setChannelSourceTurnId(ctx, idempotencyKey);
    const input = { text: "Question", idempotencyKey };
    const earlier = mode === "snooze" ? captureSelfSnooze(target) : undefined;
    earlier?.admit();
    onTestFinished(() => {
      earlier?.release();
    });
    const idle = () =>
      createUserTurnTranscriptRecorder({ input, target, reclaimCancelledSourceTurn: true });
    const source = await prepareReplySourceInput(ctx, cfg, {});
    if (!source.input) {
      throw new Error("Missing mailbox source");
    }
    try {
      if (mode === "idle-first") {
        const first = idle();
        expect(await first.stageApproved?.({ runId: "idle", assertCurrent() {} })).toBe(true);
        await settleUserTurnPendingInput(first, undefined, new Error("before start"));
      }
      expect(
        await stageMailboxChannelInput(
          {
            ctx,
            cfg,
            agentId: "main",
            dispatchOperationSessionKey: sessionKey,
            operationSessionStoreEntry: { entry: sessionEntry, storePath },
            replyOptions: source.options,
            dispatcher: createReplyDispatcher({ deliver: async () => {} }),
            resolveOperationExpectedSessionId: () => sessionId,
          },
          source.input,
          () => {},
        ),
      ).toBe(true);
      const waiting = readMailboxChannelInput(source.input);
      if (mode === "idle-first") {
        expect(waiting).toBeUndefined();
        expect(source.options.userTurnTranscriptRecorder).toBeUndefined();
        expect((await listSessionPendingInputs(target)).items).toMatchObject([
          { state: "cancelled", endCause: "failed" },
        ]);
      } else {
        if (!waiting) {
          throw new Error("Raw input was not staged");
        }
        expect(waiting.recorder.message?.content).toBe(
          mode === "snooze" ? "Question" : "/think high Question",
        );
        if (mode === "raw-restart" || mode === "raw-restart-changed") {
          waiting.recorder.finishPendingInput?.("cancelled", "restart-unrecoverable");
          await waiting.recorder.waitForPendingInputSettlement?.();
          retireUnadoptedReplySource(source.input);
          await source.input.settlement.promise;
          await closeOpenClawAgentDatabasesAsync();
          closeOpenClawAgentDatabasesForTest();
          const before = await listSessionPendingInputs(target);
          const raw =
            mode === "raw-restart-changed" ? "/think low Question" : "/think high Question";
          const delivery = getReplyFromConfig(
            {
              ...ctx,
              RawBody: raw,
              BodyForAgent: raw,
              Body: raw,
              CommandBody: raw,
              CommandAuthorized: true,
              CommandSource: "text",
            },
            {},
            cfg,
          );
          if (mode === "raw-restart-changed") {
            await expect(delivery).rejects.toThrow("Pending input idempotency key conflicts");
            expect(await listSessionPendingInputs(target)).toEqual(before);
            return;
          }
          const delivered = await delivery;
          expect(Array.isArray(delivered) ? delivered[0] : delivered).toMatchObject({
            text: "Synthetic provider result",
          });
          expect((await listSessionPendingInputs(target)).items).toEqual([]);
          const users = (await loadTranscriptEvents(target)).flatMap((event) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            return message?.role === "user" ? [message.content] : [];
          });
          expect(users).toEqual(["Question"]);
          return;
        }
        if (earlier) {
          expect(earlier.current()).toBe(false);
          const later = captureSelfSnooze(target);
          later.admit();
          try {
            const result = await getReplyFromConfig({ ...ctx }, source.options, cfg);
            expect(Array.isArray(result) ? result[0] : result).toMatchObject({
              text: "Synthetic provider result",
            });
            expect((await listSessionPendingInputs(target)).items).toEqual([]);
            expect(later.current()).toBe(true);
          } finally {
            later.release();
          }
          return;
        }
        const recorder = await finalizeMailboxChannelInput(
          waiting,
          mode === "empty" ? undefined : input,
          target,
          source.options,
        );
        if (mode === "empty") {
          expect(recorder).toBeUndefined();
          expect(source.options.userTurnTranscriptRecorder).toBeUndefined();
          expect(readMailboxChannelInput(source.input)).toBeUndefined();
          expect((await listSessionPendingInputs(target)).items).toMatchObject([
            { state: "cancelled" },
          ]);
          return;
        }
        await settleUserTurnPendingInput(recorder, undefined, new Error("before start"));
      }
      const retry = idle();
      expect(await retry.stageApproved?.({ runId: "retry", assertCurrent() {} })).toBe(true);
      expect((await retry.persistApproved())?.message.content).toBe("Question");
      await settleUserTurnPendingInput(retry);
      expect((await listSessionPendingInputs(target)).items).toEqual([]);
    } finally {
      retireUnadoptedReplySource(source.input);
      await source.input.settlement.promise;
    }
  },
);

it.each([
  "new",
  "idle",
  "followup",
  "explicit",
  "no-id",
  "steer",
  "absorb",
  "prepared",
  "rotate-queue",
  "collect",
  "summarize",
  "reset",
  "detached",
  "old",
  "drop-new",
  "edit",
  "edit-hook",
] as const)("records Telegram queue lifecycle: %s", async (mode) => {
  const mixed = mode === "collect" || mode === "summarize";
  const { cfg } = await setupReply(
    mode === "absorb" || mode === "steer"
      ? "steer"
      : mixed || mode === "reset"
        ? "collect"
        : "followup",
    mode === "drop-new" ? "new" : mode === "old" || mode === "summarize" ? mode : undefined,
  );
  const edited = mode === "edit" || mode === "edit-hook";
  const storedEdit = mode === "edit-hook" ? "Ticket: New text" : "New text";
  if (mode === "edit-hook") {
    globalHooks.initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_message_write",
          handler: (event) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            if (message?.role === "user" && message.content === "New text") {
              return { message: { ...message, content: "Ticket: New text" } };
            }
            return undefined;
          },
        },
      ]),
    );
    onTestFinished(globalHooks.resetGlobalHookRunner);
  }
  const parked = Promise.withResolvers<void>();
  const adoption = createEnteredGate();
  const sessionKey = "agent:main:telegram:direct:123";
  const sessionId = "telegram-followup";
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  const scope = { agentId: "main", sessionKey, sessionId, storePath };
  if (mode !== "new") {
    await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
  }
  const active =
    mode === "idle" || mode === "new"
      ? undefined
      : createReplyOperation({
          sessionKey,
          sessionId,
          resetTriggered: false,
          target: captureSessionTarget({ agentId: "main", sessionKey, storeScope: storePath }),
        });
  if (mode === "steer") {
    active?.attachBackend({ kind: "embedded", cancel() {} });
  }
  active?.setPhase("running");
  const controller = new AbortController();
  const inbound = (id: string | undefined, body: string, bot = false) =>
    finalizeInboundContext({
      SenderIsBot: bot,
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "direct",
      SessionKey: sessionKey,
      SenderId: "123",
      From: "telegram:123",
      To: "telegram:123",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:123",
      MessageSid: id,
      Body: body,
      RawBody: body,
      ...(mode === "explicit"
        ? {
            CommandBody: "/followup Follow up",
            CommandAuthorized: true,
            CommandSource: "text" as const,
          }
        : {}),
    });
  const ctx = inbound(
    mode === "no-id" ? undefined : "99",
    mode === "explicit" ? "/followup Follow up" : "Follow up",
  );
  const source = await prepareReplySourceInput(ctx, cfg, {
    abortSignal: controller.signal,
    turnAdoptionLifecycle:
      mode === "detached"
        ? { admission: "exclusive", onAdopted: adoption.wait }
        : edited
          ? { admission: "exclusive", onAdopted() {}, readQueuedEdit: async () => "New text" }
          : mode === "absorb"
            ? { admission: "exclusive", onAdopted() {}, onDeferred: () => parked.resolve() }
            : undefined,
  });
  if (mode === "prepared" || mode === "rotate-queue") {
    if (!source.input) {
      throw new Error("Missing channel input");
    }
    const raw = inbound("99", "/think high Follow up");
    const id = buildChannelSourceTurnId({
      provider: "telegram",
      conversationId: "telegram:123",
      messageId: "99",
    });
    setChannelSourceTurnId(raw, id);
    setChannelSourceTurnId(ctx, id);
    await stageMailboxChannelInput(
      {
        ctx: raw,
        cfg,
        agentId: "main",
        dispatchOperationSessionKey: sessionKey,
        operationSessionStoreEntry: { storePath, entry: loadSessionEntry(scope) },
        replyOptions: source.options,
        dispatcher: createReplyDispatcher({ deliver: async () => {} }),
        resolveOperationExpectedSessionId: () => sessionId,
      },
      source.input,
      () => {},
    );
    expect(source.options.userTurnTranscriptRecorder?.message?.content).toBe(
      "/think high Follow up",
    );
    if (mode === "rotate-queue") {
      active?.updateSessionId("next");
      await replaceSessionEntry(scope, { sessionId: "next", updatedAt: Date.now() });
      scope.sessionId = "next";
    } else {
      ctx.InboundAccessAuthorized = true;
      ctx.Transcript = "Spoken words";
      ctx.media = [{ path: "voice.ogg", contentType: "audio/ogg", transcribed: true }];
      source.options.media = [
        { path: "photo.png", contentType: "image/png", hydrationSuppressed: true },
      ];
    }
  }
  const reply = getReplyFromConfig(ctx, source.options, cfg);
  try {
    if (mode === "absorb") {
      await Promise.race([
        parked.promise,
        reply.then(() => {
          throw new Error("No parked steer");
        }),
      ]);
    } else {
      await reply;
    }
    if (active) {
      expect(source.input?.custody.enqueued).toBe(true);
      if (mode === "rotate-queue") {
        expect(readMailboxChannelInput(source.input)).toBeUndefined();
        expect(
          (await listSessionPendingInputs({ ...scope, sessionId })).items.some(
            (row) => row.state === "queued",
          ),
        ).toBe(false);
      }
      if (mode === "prepared") {
        const recorder = source.input?.source?.userTurnTranscriptRecorder;
        expect(recorder).toBe(source.options.userTurnTranscriptRecorder);
        expect(recorder?.message).toMatchObject({
          content: "Transcript:\nSpoken words\n\nFollow up",
          __openclaw: {
            senderId: "123",
            media: [{ transcribed: true }, { contentType: "image/png" }],
            mediaImageLayout: { suppressedFactIndexes: [1] },
          },
        });
        expect((await listSessionPendingInputs(scope)).items).toMatchObject([
          { state: "queued", message: recorder?.message },
        ]);
        active.complete();
        await source.input?.settlement.promise;
        expect((await listSessionPendingInputs(scope)).items).toEqual([]);
        return;
      }
      expect((await listSessionPendingInputs(scope)).items).toMatchObject([
        {
          state: "queued",
          message: {
            content: "Follow up",
            ...(mode === "no-id"
              ? { idempotencyKey: expect.any(String) }
              : {
                  idempotencyKey: expect.stringMatching(/^channel-user:v1:/u),
                  __openclaw: { transport: { messageId: "99" } },
                }),
          },
        },
      ]);
      const send = async (id: string, body: string, bot = false) => {
        const next = inbound(id, body, bot);
        const other = await prepareReplySourceInput(next, cfg, { abortSignal: controller.signal });
        try {
          await getReplyFromConfig(next, other.options, cfg);
          return other.input;
        } finally {
          retireUnadoptedReplySource(other.input);
        }
      };
      if (mixed) {
        const bot = await send("100", "Bot reply", true);
        expect(bot?.source?.userTurnTranscriptRecorder?.getPendingInputMessage?.()).toBeUndefined();
        expect(bot?.custody.enqueued).toBe(true);
        const tail = mode === "summarize" ? await send("101", "Tail") : undefined;
        if (tail) {
          expect(tail.mailbox.summarySources).toHaveLength(2);
        }
        active.complete();
        await Promise.all([
          source.input?.settlement.promise,
          bot?.settlement.promise,
          tail?.settlement.promise,
        ]);
        expect((await listSessionPendingInputs(scope)).items).toEqual([]);
        const messages = (await loadTranscriptEvents(scope)).flatMap((event) => {
          const message = asOptionalRecord(asOptionalRecord(event)?.message);
          return message?.role === "user" ? [message.content] : [];
        });
        expect(messages).toEqual(["Follow up", ...(tail ? ["Tail"] : []), "Bot reply"]);
        return;
      }
      if (mode === "detached" || mode === "followup" || mode === "old" || mode === "drop-new") {
        const run = source.input?.source;
        if (!run) {
          throw new Error("Missing queued message");
        }
        if (mode === "detached") {
          active.complete();
          await adoption.waitForEntry(
            source.input!.settlement.promise,
            "Follow-up settled before adoption",
          );
          expect(source.input?.mailbox.inFlight.has(run)).toBe(true);
          mailbox.detachSessionControllerSources([run]);
          expect(source.input?.mailbox.items).not.toContain(run);
        }
        if (mode === "old") {
          await send("100", "Replacement");
          await source.input?.settlement.promise;
          expect((await listSessionPendingInputs(scope)).items).toContainEqual(
            expect.objectContaining({ state: "cancelled", endCause: "overflow" }),
          );
        }
        const before = await listSessionPendingInputs(scope);
        using stage = vi.spyOn(pending, "stageSessionPendingInput");
        if (mode === "drop-new") {
          await send("100", "Refused");
        } else {
          await send("99", "Follow up");
        }
        expect(await listSessionPendingInputs(scope)).toEqual(before);
        expect(stage).not.toHaveBeenCalled();
        if (mode === "detached") {
          adoption.release();
          await source.input?.settlement.promise;
          expect((await listSessionPendingInputs(scope)).items).toEqual([]);
          return;
        }
        if (mode === "old") {
          clearFollowupQueue(sessionKey, "reset", source.input?.mailbox);
          return;
        }
      }
      if (mode === "absorb") {
        const run = source.input?.source;
        if (!run) {
          throw new Error("Missing steer source");
        }
        await active.bindToolAuthoritySnapshotAsync(prepareReplyToolAuthority(run));
        const fingerprint = await active.bindToolAuthorityRouteAsync(run.run);
        attachSteerBackend(active, fingerprint, {
          runId: "active-channel-run",
          async queueMessage() {
            throw new Error("Expected awaited steering");
          },
          async queueMessageAsync(_text, options, injection) {
            await injection.prepareCurrent();
            injection.assertCurrent();
            options?.onQueueAccepted?.(true);
            await options?.userTurnTranscriptRecorder?.persistApproved();
          },
        });
        await reply;
        expect(source.input?.consumingTurnSettlement).toBe(active.ownerSettlement);
      } else if (
        mode === "followup" ||
        mode === "rotate-queue" ||
        mode === "drop-new" ||
        edited ||
        mode === "no-id" ||
        mode === "explicit"
      ) {
        active.complete();
      } else if (mode === "reset") {
        clearFollowupQueue(sessionKey, "reset", source.input?.mailbox);
      } else {
        controller.abort();
      }
    }
    retireUnadoptedReplySource(source.input);
    await source.input?.settlement.promise;
    if (mode === "new") {
      const created = loadSessionEntry({ agentId: "main", sessionKey, storePath });
      if (!created) {
        throw new Error("First message did not create a session");
      }
      scope.sessionId = created.sessionId;
    }
    const cancelled = mode === "steer" || mode === "reset";
    expect((await listSessionPendingInputs(scope)).items.map((row) => row.state)).toEqual(
      cancelled ? ["cancelled"] : [],
    );
    if (edited) {
      expect(source.input?.source?.userTurnTranscriptRecorder?.message?.content).toBe(storedEdit);
      expect(vi.mocked(runEmbeddedAgent).mock.calls.at(-1)?.[0].prompt).toContain("New text");
    }
    const users = (await loadTranscriptEvents(scope)).flatMap((event) => {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      return message?.role === "user" ? [message.content] : [];
    });
    expect(users).toEqual(cancelled ? [] : [edited ? storedEdit : "Follow up"]);
  } finally {
    adoption.release();
    controller.abort();
    retireUnadoptedReplySource(source.input);
    active?.complete();
    await Promise.allSettled([reply]);
  }
});

it("preserves a queued successor when interrupt input is canceled during runtime preparation", async () => {
  const { cfg } = await setupReply("interrupt");
  const sessionKey = "agent:main:dashboard:cancelled-interrupt";
  const queuedCancellation = new AbortController();
  const admission = {
    sessionKey,
    agentId: "main",
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    abortSignal: queuedCancellation.signal,
  };
  const enteredPreparationGate = createEnteredGate();
  const enteredBlockerGate = createEnteredGate();
  const controller = new AbortController();
  preparation.hold = enteredPreparationGate.wait;
  const canceledReply = getReplyFromConfig(
    finalizeInboundContext({
      Provider: "webchat",
      Surface: "webchat",
      ChatType: "direct",
      SessionKey: sessionKey,
      Body: "Replace the earlier request",
    }),
    { abortSignal: controller.signal },
    cfg,
  ).catch((error: unknown) => error);

  let blocker: Promise<void> | undefined;
  let successor: Promise<PromiseSettledResult<string>[]> | undefined;
  try {
    await enteredPreparationGate.waitForEntry(
      canceledReply,
      "Reply ended before reaching runtime preparation",
    );
    controller.abort(new Error("Input canceled by the user"));
    blocker = withSessionTurn(admission, enteredBlockerGate.wait);
    await enteredBlockerGate.entered;
    successor = Promise.allSettled([
      withSessionTurn(
        { ...admission, sessionId: "successor-session" },
        async () => "successor completed",
      ),
    ]);

    enteredPreparationGate.release();
    await canceledReply;
    enteredBlockerGate.release();
    await blocker;
    expect(await successor).toEqual([{ status: "fulfilled", value: "successor completed" }]);
  } finally {
    enteredPreparationGate.release();
    enteredBlockerGate.release();
    queuedCancellation.abort(new Error("test cleanup"));
    await Promise.allSettled([canceledReply, blocker, successor]);
  }
});
