import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import {
  settleDurableDelivery,
  settlePendingFinalDelivery,
} from "../../infra/outbound/delivery-completion.js";
import { createPendingFinalFixture } from "../../infra/outbound/delivery-queue.test-helpers.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../../infra/system-events.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { dispatchRoutedChannelTurn } from "./lifecycle.js";
import type { ChannelTurnDeliveryAdapter } from "./types.js";

const dispatchCore = vi.hoisted(() => vi.fn());
const sendNotice = vi.hoisted(() => vi.fn());
const appendAssistantMessageToSessionTranscript = vi.hoisted(() => vi.fn());
const resolveDurableSupport = vi.hoisted(() => vi.fn());

vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessageWithRoutedChannelDispatcher: dispatchCore,
}));
vi.mock("../session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session.js")>()),
  recordInboundSession: vi.fn(async () => undefined),
}));
vi.mock("../../gateway/server-lifecycle-runtime-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/server-lifecycle-runtime-context.js")>()),
  getGatewayLifecycleRuntime: () => ({ sendNotice }),
}));
vi.mock("../../infra/outbound/deliver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/outbound/deliver.js")>()),
  resolveOutboundDurableFinalDeliverySupport: resolveDurableSupport,
}));
vi.mock("../../config/sessions/transcript.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/transcript.js")>()),
  appendAssistantMessageToSessionTranscript,
  readRecentUserAssistantTextForSession: vi.fn(async () => []),
}));

describe("final delivery custody end to end", () => {
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-final-custody-e2e-");
  let storePath: string;
  const sessionKey = "agent:main:telegram:direct:chat-1";
  const route = { channel: "telegram", accountId: "default" };
  const context = { ...route, to: "chat-1" };
  let completion: ReturnType<typeof createPendingFinalFixture>["completion"];
  const locator = () => ({ sessionKey, storePath });
  const entry = () => loadSessionEntry(locator());
  const settle = (state: "queued" | "unknown") =>
    settlePendingFinalDelivery(completion, state, ["prepared"]);
  const visible = async () => ({ visibleReplySent: true });
  const finalPayload = (bindCustody: boolean, custody = completion) => {
    const payload = { text: "the final answer" };
    return bindCustody
      ? setReplyPayloadMetadata(payload, { pendingFinalDeliveryCompletion: custody })
      : payload;
  };
  const dispatch = (delivery: ChannelTurnDeliveryAdapter) =>
    dispatchRoutedChannelTurn({
      cfg: { session: { store: storePath } },
      ...route,
      route: { agentId: "main", sessionKey },
      ctxPayload: {
        CommandAuthorized: false,
        To: "chat-1",
        SessionKey: sessionKey,
        Surface: "telegram",
      },
      delivery,
    });
  const expectNoExtraMessage = () => {
    expect(sendNotice).not.toHaveBeenCalled();
    expect(appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    resetSystemEventsForTest();
    sendNotice.mockResolvedValue({ suppressed: false });
    appendAssistantMessageToSessionTranscript.mockResolvedValue({ ok: true });
    storePath = path.join(sessionDirs.make(), "sessions.json");
    const fixture = createPendingFinalFixture(storePath, "delivery-e2e", sessionKey, {
      text: "the final answer",
      context,
      now: Date.now(),
    });
    completion = fixture.completion;
    await replaceSessionEntry(locator(), {
      ...fixture.entry,
      status: "done",
      delivery: { kind: "external", route, context, origin: {} },
    });
  });

  const runTurn = (deliver: typeof visible, bindCustody = true) => {
    dispatchCore.mockImplementationOnce(async (params) => {
      await params.dispatcherOptions.deliver(finalPayload(bindCustody), { kind: "final" });
      return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
    });
    return dispatch({ deliver });
  };
  const freshTurn = () => runTurn(visible, false);
  function queueFinal(prepared: boolean, custody = completion, beforeIdle = Promise.resolve()) {
    dispatchCore.mockImplementationOnce(async (params) => {
      const dispatcher = createReplyDispatcher(params.dispatcherOptions);
      const payload = finalPayload(true, custody);
      if (prepared) {
        dispatcher.sendPreparedReply(
          "final",
          expectDefined(createStructuredOutboundPayloadPlan([payload])[0], "prepared final"),
        );
      } else {
        dispatcher.sendFinalReply(payload);
      }
      dispatcher.markComplete();
      await beforeIdle;
      const settledReceipt = await dispatcher.waitForIdle();
      return { queuedFinal: true, counts: dispatcher.getQueuedCounts(), settledReceipt };
    });
  }

  it.each(["prepared", "queued"] as const)(
    "keeps custody while a %s send is live",
    async (state) => {
      if (state === "queued") {
        await settle("queued");
      }
      const sending = createDeferred();
      const finish = createDeferred();
      const attempt = runTurn(async () => {
        sending.resolve();
        const finalization = finish.promise.then(visible);
        return state === "queued" ? { visibleReplySent: false, finalization } : await finalization;
      });
      await sending.promise;
      try {
        await freshTurn();
        expectNoExtraMessage();

        const duplicate = vi.fn(visible);
        await runTurn(duplicate);
        expect(duplicate).not.toHaveBeenCalled();
        await freshTurn();
        expectNoExtraMessage();
      } finally {
        finish.resolve();
        await attempt;
      }
      await freshTurn();
      expectNoExtraMessage();
    },
  );

  it("preserves ambiguous sends after deferred admission refusal", async () => {
    await settle("unknown");
    const admittedEntry = await readSessionEntryReadOnlyInWorker(locator());
    const platformSend = vi.fn();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const buffered = createDeferred();
      const flush = createDeferred();
      queueFinal(false, { ...completion }, buffered.promise.then(flush.resolve));
      await expect(
        dispatch({
          deliverWithProviderMessageSending: async (_payload, info) => {
            buffered.resolve();
            return {
              visibleReplySent: false,
              finalization: flush.promise.then(async () => {
                await info.onPlatformSendDispatch();
                platformSend();
                return visible();
              }),
            };
          },
        }),
      ).resolves.toMatchObject({ dispatched: true });
      const afterReplay = await readSessionEntryReadOnlyInWorker(locator());
      expect(afterReplay?.pendingFinalDelivery).toEqual(admittedEntry?.pendingFinalDelivery);
    }
    expect(platformSend).not.toHaveBeenCalled();
    expectNoExtraMessage();
  });

  it.each([
    { failure: "rejected", operation: "raw", state: "suppressed" },
    { failure: "retryable", operation: "prepared", state: "prepared" },
    { failure: "queue-owned", operation: "raw", state: "queued" },
  ] as const)("records $failure/$operation failures", async ({ failure, operation, state }) => {
    const cause = new PlatformMessageNotDispatchedError("sender preflight failed", {
      cause: undefined,
      retryable: failure !== "rejected",
    });
    const error =
      failure === "queue-owned"
        ? Object.assign(new OutboundDeliveryError(cause.message, { cause }), {
            queueCustody: "held",
          })
        : cause;
    resolveDurableSupport.mockImplementationOnce(async () => {
      if (failure === "queue-owned") {
        await settle("queued");
      }
      throw error;
    });
    queueFinal(operation === "prepared");
    const deliver = vi.fn(visible);
    const onError = vi.fn();
    await dispatch({ deliver, durable: {}, onError });

    expect(entry()?.pendingFinalDelivery?.deliveries).toEqual([
      { id: completion.deliveryId, state },
    ]);
    expect(deliver).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, { kind: "final" });
    expect(peekSystemEvents(sessionKey)).toEqual(
      failure === "rejected"
        ? ["Your previous reply was not delivered: sender preflight failed"]
        : [],
    );

    await freshTurn();
    expectNoExtraMessage();
  });

  it("settles a live thread refusal from queue admission before any transport send", async () => {
    const reason = "This thread is closed.";
    const admitDeferredDelivery = vi.fn(() => ({ status: "permanent_rejection" as const, reason }));
    const sendText = vi.fn();
    const deliver = vi.fn(visible);
    const onError = vi.fn();
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: route.channel,
          source: "test",
          plugin: {
            ...createChannelTestPluginBase({
              id: route.channel,
              capabilities: { chatTypes: ["direct"], threads: true },
            }),
            message: {
              id: route.channel,
              durableFinal: { capabilities: { text: true }, admitDeferredDelivery },
              send: { text: sendText },
            },
          },
        },
      ]),
    );
    try {
      resolveDurableSupport.mockResolvedValueOnce({ ok: true });
      queueFinal(false);
      await dispatch({ deliver, durable: { threadId: "007" }, onError });
      expect(admitDeferredDelivery).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ phase: "live", to: context.to, threadId: "007" }),
      );
      expect(entry()?.pendingFinalDelivery?.deliveries).toEqual([
        { id: completion.deliveryId, state: "suppressed" },
      ]);
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: reason, retryable: false }),
        { kind: "final" },
      );
      expect(sendText).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      expect(peekSystemEvents(sessionKey)).toEqual([
        "Your previous reply was not delivered: " + reason,
      ]);
      await freshTurn();
      expectNoExtraMessage();
    } finally {
      resetPluginRuntimeStateForTest();
    }
  });

  it("keeps an ambiguous final unknown without a warning on later turns", async () => {
    const ambiguous = new Error("socket closed before response");
    await expect(runTurn(() => Promise.reject(ambiguous))).rejects.toBe(ambiguous);
    const recorded = entry()?.pendingFinalDelivery;
    expect(recorded?.deliveries).toEqual([{ id: completion.deliveryId, state: "unknown" }]);

    const nextTurn = vi.fn(visible);
    await runTurn(nextTurn, false);
    expect(nextTurn).toHaveBeenCalledOnce();
    expectNoExtraMessage();

    await closeOpenClawAgentDatabasesAsync(path.dirname(storePath));
    closeOpenClawAgentDatabasesForTest(path.dirname(storePath));
    await settleDurableDelivery(completion, { platformSendStarted: true });
    await freshTurn();
    expect(entry()?.pendingFinalDelivery).toEqual(recorded);
    expectNoExtraMessage();
  });
});
