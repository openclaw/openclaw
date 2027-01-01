// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import { setGatewayRequestTracer } from "../../api/gateway-request-trace.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import * as payloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  readStoredOutboxStore,
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { requestCalls, makeChatHost, findChatSendPayload } from "./chat-host.test-support.ts";
import { row, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { createTestPageState } from "./chat-page-state.test-support.ts";
import { resolveChatPaneFollowUpMode } from "./chat-pane-state.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { removeQueuedMessage } from "./chat-queue.ts";
import {
  flushChatQueueForEvent,
  moveQueuedChatMessage,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage,
  steerQueuedChatMessage,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { splitUnreadSteers } from "./chat-unread-steers.ts";
import { updateStoredChatComposerQueueItems } from "./composer-queue-persistence.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, updateQueuedMessageEdit } from "./queued-message-edit.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";

type TestChatHost = ReturnType<typeof makeChatHost>;
const requireRecord = createRequireRecord("object", "expected-label");

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  setGatewayRequestTracer(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chat submission handoff", () => {
  it("reserves the send trace before attachment storage yields to another click", async () => {
    const storing = createDeferred();
    const allowStorage = createDeferred();
    const writePayload = payloadStore.writeOutboxPayload;
    vi.spyOn(payloadStore, "writeOutboxPayload").mockImplementation(async (...args) => {
      storing.resolve();
      await allowStorage.promise;
      return writePayload(...args);
    });
    const release = vi.fn();
    const capture = vi.fn((_runId: string) => release);
    setGatewayRequestTracer({
      request: () => undefined,
      chatReply: () => {},
      captureChatSend: capture,
    });
    const host = makeChatHost({
      chatMessage: "Read the attachment",
      chatAttachments: [
        { id: "trace-attachment", dataUrl: "data:text/plain;base64,aQ==", mimeType: "text/plain" },
      ],
      requestHandlers: { "chat.send": { status: "started" } },
    });
    const sending = handleSendChat(host);
    try {
      await awaitGateBeforeSettlement(
        storing.promise,
        sending,
        "submission did not store its attachment",
      );
      expect(capture).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      document.body.appendChild(document.createElement("button")).click();
    } finally {
      allowStorage.resolve();
      await sending;
    }
    expect(capture).toHaveBeenCalledExactlyOnceWith(findChatSendPayload(host).idempotencyKey);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(["opener", "inherited", "steer"] as const)(
    "retains the original display target for a %s across outbox recovery without sending it",
    async (mode) => {
      const dispatched = createDeferred();
      const ack = createDeferred<unknown>();
      const host = makeChatHost({
        currentSessionId: "physical-session",
        chatRunId: mode === "opener" ? null : "working",
        chatFollowUpMode: "steer",
        requestHandlers: {
          "chat.send": () => {
            dispatched.resolve();
            return ack.promise;
          },
        },
      });
      const sending = handleSendChat(
        host,
        "Update the summary",
        mode === "steer" ? { followUpMode: "steer" } : {},
      );
      await dispatched.promise;
      const stored = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "stored input");
      ack.resolve({ runId: stored.sendRunId, status: "started" });
      await sending;
      expect(stored.waitingForInjection).toBe(mode === "opener" ? undefined : true);
      expect(findChatSendPayload(host).queueMode).toBe(mode === "opener" ? undefined : "steer");
    },
  );

  it.each([{ ids: [] }, { ids: ["one"] }, { ids: ["one", "two"] }])(
    "marks a session-level steer as unread until the agent takes it ($ids)",
    async ({ ids }) => {
      const dispatched = createDeferred();
      const ack = createDeferred<unknown>();
      const host = makeChatHost({
        sessionKey: "main",
        currentSessionId: "physical-session",
        chatRunId: null,
        sessionsResult: {
          ...sessionsResult(
            [row("main", { hasActiveRun: true, status: "running", activeRunIds: ids })],
            0,
          ),
          path: "",
        },
        requestHandlers: {
          "chat.send": () => {
            dispatched.resolve();
            return ack.promise;
          },
        },
      });
      const sending = handleSendChat(host, "Update the summary", { followUpMode: "steer" });
      await dispatched.promise;
      const stored = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "stored steer");
      ack.resolve({ runId: stored.sendRunId, status: "started" });
      await sending;
      expect(stored.waitingForInjection).toBe(true);
      expect(findChatSendPayload(host)).not.toHaveProperty("waitingForInjection");
      expect(readPendingSendStatus(host.chatMessages.at(-1))?.state).toBe("sending");
    },
  );

  it("keeps a setup-held original ahead of a steer through dispatch, custody, and persistence", async () => {
    const originalRunId = "setup-run";
    const original = {
      id: "original-input",
      runId: originalRunId,
      acceptedAt: 10_000,
      state: "queued" as const,
      message: { role: "user", content: "Original request", timestamp: 10_000 },
    };
    const pendingInputs = { items: [original], total: 1 };
    const dispatched = createDeferred();
    const ack = createDeferred<unknown>();
    const host = makeChatHost({
      currentSessionId: "setup-session",
      chatRunId: originalRunId,
      requestHandlers: {
        "chat.history": {
          sessionId: "setup-session",
          messages: [],
          pendingInputs,
          sessionInfo: row("agent:main", { hasActiveRun: true, status: "running" }),
        },
        "chat.send": () => {
          dispatched.resolve();
          return ack.promise;
        },
      },
    });
    const rows = () =>
      buildChatItems(
        createProps({
          messages: splitUnreadSteers(host.chatMessages, {
            runId: host.chatRunId,
          }).read,
          queue: host.chatQueue,
          pendingInputs: getChatPendingInputs(host)?.page.items,
          runId: host.chatRunId,
          runWorking: true,
        }),
      ).flatMap((item) =>
        item.kind === "group" ? item.messages.map(({ message }) => extractText(message)) : [],
      );
    await loadChatHistory(host);
    expect(rows()).toEqual(["Original request"]);
    const sending = handleSendChat(host, "Later steer", { followUpMode: "steer" });
    await dispatched.promise;
    const steer = expectDefined(host.chatQueue.at(-1), "steer submission");
    ack.resolve({ runId: steer.sendRunId, status: "accepted" });
    try {
      expect(rows()).toEqual(["Original request"]);
    } finally {
      await sending;
    }
    applyChatPendingInputs(host, {
      items: [
        ...pendingInputs.items,
        {
          id: "steer-input",
          runId: steer.sendRunId,
          acceptedAt: 9_000,
          state: "queued",
          message: { role: "user", content: "Later steer", timestamp: 9_000 },
        },
      ],
      total: 2,
    });
    expect(rows()).toEqual(["Original request", "Later steer"]);
    for (const [index, input] of [
      original,
      {
        ...original,
        id: "steer-input",
        runId: steer.sendRunId,
        message: { role: "user", content: "Later steer", timestamp: 9_000 },
      },
    ].entries()) {
      applySessionMessagePayload(
        host,
        {
          message: {
            ...input.message,
            __openclaw: {
              id: input.id,
              seq: index + 1,
              idempotencyKey: input.runId + ":user",
              ...(index === 1 ? { steerTargetRunId: originalRunId } : {}),
            },
          },
        },
        true,
        { kind: "history-delta" },
      );
      expect(rows()).toEqual(["Original request", "Later steer"]);
    }
  });

  it("queues identical messages from distinct user actions while coalescing re-entry", async () => {
    const sent = createDeferred<unknown>();
    const host = makeChatHost({
      requestHandlers: { "chat.send": () => sent.promise },
    });
    const firstAction = new Event("submit");
    const secondAction = new Event("submit");

    const first = handleSendChat(host, "same prompt", undefined, firstAction);
    const reentry = handleSendChat(host, "same prompt", undefined, firstAction);
    const second = handleSendChat(host, "same prompt", undefined, secondAction);

    await waitForFast(() =>
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1),
    );
    expect(host.chatQueue).toHaveLength(2);
    expect(host.chatQueue.map((item) => item.text)).toEqual(["same prompt", "same prompt"]);

    sent.resolve({ runId: host.chatQueue[0]?.sendRunId, status: "started" });
    await Promise.all([first, reentry, second]);
  });

  async function submitAcrossBrowserInput(
    host: TestChatHost,
    duringYield: (queued: ChatQueueItem) => void | Promise<void>,
  ): Promise<boolean | undefined> {
    const channel = new MessageChannel();
    const resume = channel.port2.postMessage.bind(channel.port2);
    const yielded = createDeferred();
    vi.spyOn(channel.port2, "postMessage").mockImplementation(() => yielded.resolve());
    vi.spyOn(globalThis, "MessageChannel").mockImplementationOnce(function () {
      return channel;
    });
    const submission = handleSendChat(host, undefined, undefined, new Event("submit"));
    try {
      await Promise.race([
        yielded.promise,
        submission.then(() => {
          throw new Error("Submission ended without yielding after admission");
        }),
      ]);
      const queued = expectDefined(listStoredChatOutboxes(host)[0]?.queue.at(-1), "admitted row");
      await duringYield(queued);
    } finally {
      resume(undefined);
      await submission;
      channel.port1.close();
      channel.port2.close();
    }
    return submission;
  }

  it("starts normally when history confirms idle during the input yield", async () => {
    const idle = idleChatHistory();
    idle.sessionInfo.sessionId = "idle-session";
    const history = createDeferred<typeof idle>();
    const host = makeChatHost({
      chatMessage: "Start the next task",
      settings: { chatFollowUpMode: "steer" },
      requestHandlers: {
        "chat.startup": () => history.promise,
        "chat.history": () => Promise.reject(new Error("Refresh unavailable")),
        "chat.send": { status: "started", messageSeq: 1 },
      },
    });
    const loading = loadChatHistory(host, { startup: true, deferBranches: true });
    await submitAcrossBrowserInput(host, async () => {
      history.resolve(idle);
      await loading;
      await loadChatHistory(host, { deferBranches: true });
    });
    expect(findChatSendPayload(host)).not.toHaveProperty("queueMode");
  });

  it.each([
    "branch",
    "session",
    "branch after idle submit",
    "first confirmed leaf",
    "empty view after idle submit",
  ] as const)(
    "keeps the submitted target when history changes the %s during the input yield",
    async (change) => {
      const late = change === "empty view after idle submit";
      const empty = late || change === "first confirmed leaf";
      const initial = idleChatHistory();
      initial.sessionInfo.sessionId = "original";
      if (!late) {
        initial.sessionInfo.activeLeafEntryId = empty ? null : "displayed";
      }
      const refresh = createDeferred<ChatHistoryResult>();
      const host = makeChatHost({
        requestHandlers: {
          "chat.history": vi.fn().mockResolvedValueOnce(initial).mockReturnValue(refresh.promise),
          "chat.send": { status: "started" },
        },
      });
      await loadChatHistory(host, { deferBranches: true });
      const idleSubmit = late || change === "branch after idle submit";
      const loading = idleSubmit ? undefined : loadChatHistory(host, { deferBranches: true });
      host.chatMessage = "Against the displayed conversation";
      await submitAcrossBrowserInput(host, async () => {
        const read =
          loading ?? loadChatHistory(host, { deferBranches: true, reconcileBeforeSend: !late });
        refresh.resolve({
          messages: empty ? [{ role: "assistant", content: "First reply" }] : [],
          sessionInfo: {
            ...initial.sessionInfo,
            sessionId: change === "session" ? "replacement" : "original",
            activeLeafEntryId: "other-branch",
          },
        });
        await read;
        expect(host.chatDisplayedLeafEntryId).toBe("other-branch");
      });
      if (change === "session") {
        await flushChatQueueForEvent(host);
        expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
        expect(host.chatQueue).toMatchObject([{ sendAttempts: 0 }]);
      } else {
        expect(findChatSendPayload(host)).toMatchObject({
          sessionId: "original",
          expectedLeafEntryId: empty ? "other-branch" : "displayed",
        });
      }
    },
  );

  it("does not retarget a submitted message on a passive wake after branch recovery fails", async () => {
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "original";
    initial.sessionInfo.activeLeafEntryId = "displayed";
    const next = {
      ...initial,
      sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "other-branch" },
    };
    const host = makeChatHost({
      chatMessage: "For the displayed branch",
      requestHandlers: {
        "chat.history": vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockRejectedValueOnce(new Error("No branch receipt"))
          .mockResolvedValue(next),
        "chat.send": { status: "started" },
      },
    });
    await loadChatHistory(host, { deferBranches: true });
    await submitAcrossBrowserInput(host, async () => {
      await loadChatHistory(host, { deferBranches: true, reconcileBeforeSend: true });
    });
    await loadChatHistory(host, { deferBranches: true });
    await flushChatQueueForEvent(host);
    expect(host.chatDisplayedLeafEntryId).toBe("other-branch");
    expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
    expect(host.chatQueue).toMatchObject([
      { sendAttempts: 0, sendState: "failed", text: "For the displayed branch" },
    ]);
    const failed = expectDefined(host.chatQueue[0], "unsent message");
    await retryQueuedChatMessage(host, failed.id, { source: "user" });
    expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    expect(findChatSendPayload(host)).toMatchObject({ expectedLeafEntryId: "other-branch" });
    host.sessions.dispose();
  });

  it("sends Steer as Steer when it is the inherited default", async () => {
    const host = makeChatHost({
      chatRunId: "active-run",
      chatFollowUpMode: "steer",
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host, "Ordinary send");
    expect(findChatSendPayload(host)).toHaveProperty("queueMode", "steer");
  });

  it("steers past a message that waits for the end of the turn when Steer is the default", async () => {
    const host = makeChatHost({
      chatRunId: "active-run",
      chatFollowUpMode: "steer",
      requestHandlers: { "chat.send": { status: "started" } },
    });
    await handleSendChat(host, "After the turn", { followUpMode: "queue" });
    await handleSendChat(host, "Read this now");
    expect(requestCalls(host.request, "chat.send").map((call) => call[1])).toMatchObject([
      { message: "After the turn", queueMode: "followup" },
      { message: "Read this now", queueMode: "steer" },
    ]);
  });

  it.each(["server", "reconnect", "startup"] as const)(
    "keeps the default at Steer while another message waits (%s)",
    (source) => {
      const host = createTestPageState(makeChatHost({ chatRunId: "active-run" }));
      host.chatEffectiveQueueMode = "steer";
      const config = createInitializationContext().runtimeConfig.state;
      expect(resolveChatPaneFollowUpMode(host, undefined, config)).toBe("steer");
      if (source === "server") {
        applyChatPendingInputs(host, {
          queuedCount: 1,
          total: 1,
          items: [
            {
              id: "first",
              runId: "first",
              acceptedAt: 1,
              state: "queued",
              queued: true,
              message: { role: "user", content: "First instruction" },
            },
          ],
        });
      } else if (source === "startup") {
        host.chatRunId = null;
        host.currentSessionId = null;
        host.chatLoading = true;
      } else {
        host.chatQueue = [
          {
            id: "first",
            text: "First instruction",
            createdAt: 1,
            sendAttempts: 1,
            sendState: "waiting-reconnect",
          },
        ];
      }
      expect(resolveChatPaneFollowUpMode(host, undefined, config)).toBe(
        source === "startup" ? undefined : "steer",
      );
      host.settings.chatFollowUpMode = "steer";
      expect(resolveChatPaneFollowUpMode(host, undefined, config)).toBe("steer");
    },
  );

  it.each([{ policy: "default" }, { policy: "steer" }, { policy: "queue" }] as const)(
    "preserves $policy input handoff but only Steer can pass an older offline message",
    async ({ policy }) => {
      const host = makeChatHost({
        chatMessage: "follow up on the active run",
        connected: false,
        chatFollowUpMode: policy === "default" ? "steer" : undefined,
        settings: { chatFollowUpMode: policy === "default" ? undefined : policy },
        requestHandlers: {
          "chat.history": {
            messages: [],
            sessionInfo: row("agent:main", { hasActiveRun: true, status: "running" }),
          },
          "chat.send": (params: unknown) => ({
            runId: requireRecord(params, "active-run default send").idempotencyKey,
            status: "started",
          }),
        },
      });
      await handleSendChat(host, "older queued input");
      host.connected = true;
      host.chatRunId = "active-run";
      const predecessor = expectDefined(host.chatQueue[0], "offline message");
      let handoffState: ChatQueueItem["sendState"];
      const accepted = await submitAcrossBrowserInput(host, (queued) => {
        expect(queued).toMatchObject({ sendState: "waiting-idle", sendAttempts: 0 });
        expect(queued.queueMode).toBe(
          { default: undefined, steer: "steer", queue: "followup" }[policy],
        );
        handoffState = host.chatQueue.find((item) => item.id === queued.id)?.sendState;
        expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      });

      expect(accepted).toBe(true);
      if (policy !== "steer") {
        expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
        expect(host.chatQueue.map((item) => item.text)).toEqual([
          "older queued input",
          "follow up on the active run",
        ]);
        await steerQueuedChatMessage(host, host.chatQueue[1]!.id);
      }
      expect(findChatSendPayload(host)).toMatchObject({
        message: "follow up on the active run",
        queueMode: "steer",
      });
      expect(host.chatQueue).toMatchObject([{ id: predecessor.id, sendAttempts: 0 }]);
      expect(handoffState).toBe("submitting");
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "retires an event-backed submission removed during the browser input yield (connected: %s)",
    async (connected) => {
      const host = makeChatHost({
        connected,
        requestHandlers: {},
        chatMessage: "discard before delivery",
        chatReplyTarget: { messageId: "quoted-message", text: "original quote" },
      });
      const accepted = await submitAcrossBrowserInput(host, (queued) => {
        expect(host.chatMessage).toBe("");
        expect(host.chatReplyTarget).toBeNull();
        expect(queued).toMatchObject({
          sendState: connected ? "waiting-idle" : "waiting-reconnect",
          sendAttempts: 0,
        });
        expect(host.chatQueue[0]?.sendState).toBe(connected ? "submitting" : "waiting-reconnect");
        expect(queued.text).toContain("discard before delivery");
        expect(removeQueuedMessage(host, queued.id)).toBe("removed");
        host.chatMessage = "next draft";
      });

      expect(accepted).toBe(true);
      expect(host.lastError).toBeNull();
      expect(host.chatReplyTarget).toBeNull();
      expect(host.chatMessage).toBe("next draft");
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(host.chatQueue).toEqual([]);
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it.each(["client", "epoch", "session", "recovery owner"])(
    "retires an event-backed continuation after its %s changes during the browser input yield",
    async (change) => {
      const host = makeChatHost({ requestHandlers: {}, chatMessage: "old owner input" });
      const originalTarget = storageTargetForComposer(host);
      const newReply = { messageId: "same-message", text: "new owner quote" };
      host.chatReplyTarget = { messageId: newReply.messageId, text: "old owner quote" };
      let admitted: ChatQueueItem | undefined;
      const accepted = await submitAcrossBrowserInput(host, (queued) => {
        admitted = queued;
        if (change === "client") {
          host.client = createTestGatewayClient(host.request);
        } else if (change === "epoch") {
          host.connectionEpoch += 1;
        } else if (change === "session") {
          host.sessionKey = "agent:main:other";
        } else {
          vi.spyOn(
            expectDefined(host.client, "submission client"),
            "recoveryScope",
            "get",
          ).mockReturnValue("new-owner");
        }
        host.chatMessage = "new owner draft";
        host.chatReplyTarget = newReply;
      });
      expect(accepted).toBe(true);
      expect(host.request).not.toHaveBeenCalled();
      expect(host.lastError).toBeNull();
      expect(host.chatMessage).toBe("new owner draft");
      expect(host.chatReplyTarget).toBe(newReply);
      const stored = readStoredOutboxStore(sessionStorage, originalTarget);
      expect(admitted).toMatchObject({ sessionKey: "agent:main", sendAttempts: 0 });
      expect(Object.values(stored.sessions).flatMap((scope) => scope.queue ?? [])).toEqual([
        admitted,
      ]);
      if (change === "recovery owner") {
        expect(listStoredChatOutboxes(host)).toEqual([]);
      }
    },
  );

  it("keeps a replacement and a newer reply after the browser input yield", async () => {
    const host = makeChatHost({
      connected: false,
      requestHandlers: {},
      chatMessage: "original text",
      chatReplyTarget: { messageId: "same-message", text: "original quote" },
    });
    const newerReply = { messageId: "same-message", text: "selected again" };
    const accepted = await submitAcrossBrowserInput(host, async (queued) => {
      expect(beginQueuedMessageEdit(host, queued.id)).toBe("started");
      expect(updateQueuedMessageEdit(host, "replacement text")).toBe(true);
      expect(
        await handleSendChat(host, "replacement text", { resumeQueuedMessageEditId: queued.id }),
      ).toBe(true);
      host.chatMessage = "new draft";
      host.chatReplyTarget = newerReply;
    });
    expect(accepted).toBe(true);
    expect(host.lastError).toBeNull();
    expect(host.chatMessage).toBe("new draft");
    expect(host.chatReplyTarget).toBe(newerReply);
    expect(listStoredChatOutboxes(host)[0]?.queue).toEqual([
      expect.objectContaining({ text: "replacement text", sendAttempts: 0 }),
    ]);
    expect(host.request).not.toHaveBeenCalled();
  });

  it("defers a recipient-only queue replacement made during the browser input yield", async () => {
    const text = "@Alex please review";
    const originalMentions = [{ profileId: "profile-first", start: 0, end: 5 }];
    const replacementMentions = [{ profileId: "profile-second", start: 0, end: 5 }];
    const host = makeChatHost({
      chatMessage: text,
      chatMentions: originalMentions,
      requestHandlers: {
        "chat.history": () => idleChatHistory(),
        "chat.send": (params: unknown) => ({
          runId: requireRecord(params, "replacement recipient send").idempotencyKey,
          status: "started",
        }),
      },
    });
    let replacement: ChatQueueItem | undefined;
    const accepted = await submitAcrossBrowserInput(host, (queued) => {
      expect(queued.mentions).toEqual(originalMentions);
      replacement = { ...queued, mentions: replacementMentions };
      expect(
        updateStoredChatComposerQueueItems(
          host,
          host.sessionKey,
          [{ expected: queued, next: replacement }],
          queued.agentId,
        ),
      ).toBe("committed");
    });

    expect(accepted).toBe(true);
    expect(host.request).not.toHaveBeenCalled();
    expect(listStoredChatOutboxes(host)[0]?.queue).toEqual([replacement]);

    await flushChatQueueForEvent(host);
    const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
    expect(sends.map(([, params]) => params)).toEqual([
      expect.objectContaining({ message: text, mentions: replacementMentions }),
    ]);
  });

  it.each(["edit hold", "reorder"])(
    "uses canonical queue arbitration after a browser input %s",
    async (change) => {
      const host = makeChatHost({
        connected: false,
        requestHandlers: {
          "chat.history": () => idleChatHistory(),
          "chat.send": (params: unknown) => ({
            runId: requireRecord(params, "canonical queued send").idempotencyKey,
            status: "started",
          }),
        },
        chatMessage: "first input",
      });
      const accepted = await submitAcrossBrowserInput(host, async (queued) => {
        await handleSendChat(host, "second input");
        if (change === "edit hold") {
          expect(beginQueuedMessageEdit(host, queued.id)).toBe("started");
          expect(updateQueuedMessageEdit(host, "correction in progress")).toBe(true);
        } else {
          moveQueuedChatMessage(host, queued.id, host.chatQueue[1]!.id);
        }
        host.connected = true;
      });
      expect(accepted).toBe(true);
      expect(host.lastError).toBeNull();
      const sends = host.request.mock.calls.filter(([method]) => method === "chat.send");
      if (change === "edit hold") {
        expect(sends).toEqual([]);
        expect(host.chatQueuedEdit?.draftText).toBe("correction in progress");
      } else {
        expect(sends.map(([, params]) => requireRecord(params, "send").message)).toEqual([
          "second input",
        ]);
      }
    },
  );

  it.each([
    { ack: "started", connected: true },
    { ack: "ok", connected: false },
  ])(
    "does not reacquire a $ack send advanced by reconnect during the browser input yield (initially connected: $connected)",
    async ({ ack, connected }) => {
      const host = makeChatHost({
        connected,
        requestHandlers: {
          "chat.history": () => idleChatHistory(),
          "chat.send": (params: unknown) => ({
            runId: requireRecord(params, "reconnect send").idempotencyKey,
            status: ack,
          }),
        },
        chatMessage: "one admitted turn",
      });
      let queueAfterReconnect: ChatQueueItem[] = [];
      const accepted = await submitAcrossBrowserInput(host, async (queued) => {
        expect(queued).toMatchObject({
          sendState: connected ? "waiting-idle" : "waiting-reconnect",
          sendAttempts: 0,
        });
        expect(host.chatQueue[0]?.sendState).toBe(connected ? "submitting" : "waiting-reconnect");
        if (connected) {
          host.connected = false;
          markQueuedChatSendsWaitingForReconnect(host);
          expect(host.chatQueue[0]).toMatchObject({
            sendState: "waiting-reconnect",
            sendAttempts: 0,
          });
          expect(host.request).not.toHaveBeenCalled();
        }
        host.connected = true;
        await resumeStoredChatOutboxes(host);
        expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(
          1,
        );
        queueAfterReconnect = [...host.chatQueue];
      });
      expect(accepted).toBe(true);
      expect(host.lastError).toBeNull();
      expect(host.chatQueue).toEqual(queueAfterReconnect);
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    },
  );

  it.each([
    { mode: "inherited" as const, command: "/status" },
    { mode: "steer" as const, command: "/status" },
    { mode: "inherited" as const, command: "/restart" },
    { mode: "steer" as const, command: "/restart" },
  ])(
    "keeps server text slash command $command out of optimistic steering during a live reply ($mode)",
    async ({ mode, command }) => {
      const dispatched = createDeferred();
      const ack = createDeferred<unknown>();
      const host = makeChatHost({
        currentSessionId: "physical-session",
        chatRunId: "working",
        chatFollowUpMode: "steer",
        requestHandlers: {
          "chat.send": () => {
            dispatched.resolve();
            return ack.promise;
          },
        },
      });
      const sending = handleSendChat(
        host,
        command,
        mode === "steer" ? { followUpMode: "steer" } : {},
      );
      await dispatched.promise;
      const stored = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "stored command");
      expect(findChatSendPayload(host)).toMatchObject({ message: command, queueMode: "steer" });
      expect(stored.waitingForInjection).toBeUndefined();
      expect(host.chatMessages).toEqual([]);
      ack.resolve({ runId: stored.sendRunId, status: "started" });
      await sending;
      expect(splitUnreadSteers(host.chatMessages, { runId: "working" }).unread.size).toBe(0);
    },
  );

  it("preserves steering for widgetPrompt slash-prefixed prompts and interrupt mode for server slash commands", async () => {
    const dispatchedWidget = createDeferred();
    const widgetAck = createDeferred<unknown>();
    const widgetHost = makeChatHost({
      currentSessionId: "physical-session",
      chatRunId: "working",
      chatFollowUpMode: "steer",
      requestHandlers: {
        "chat.send": () => {
          dispatchedWidget.resolve();
          return widgetAck.promise;
        },
      },
    });
    const widgetSending = handleSendChat(widgetHost, "/literal-prompt", {
      widgetPrompt: true,
      followUpMode: "steer",
    });
    await dispatchedWidget.promise;
    const storedWidget = expectDefined(
      listStoredChatOutboxes(widgetHost)[0]?.queue[0],
      "stored widget prompt",
    );
    expect(findChatSendPayload(widgetHost)).toMatchObject({
      message: "/literal-prompt",
      widgetPrompt: true,
      queueMode: "steer",
    });
    expect(storedWidget).toMatchObject({
      waitingForInjection: true,
    });
    widgetAck.resolve({ runId: storedWidget.sendRunId, status: "started" });
    await widgetSending;

    const dispatchedInterrupt = createDeferred();
    const interruptAck = createDeferred<unknown>();
    const interruptHost = makeChatHost({
      currentSessionId: "physical-session",
      chatRunId: "working",
      chatFollowUpMode: "interrupt",
      requestHandlers: {
        "chat.send": () => {
          dispatchedInterrupt.resolve();
          return interruptAck.promise;
        },
      },
    });
    const interruptSending = handleSendChat(interruptHost, "/restart", {
      followUpMode: "interrupt",
    });
    await dispatchedInterrupt.promise;
    const storedInterrupt = expectDefined(
      listStoredChatOutboxes(interruptHost)[0]?.queue[0],
      "stored interrupt command",
    );
    expect(findChatSendPayload(interruptHost)).toMatchObject({
      message: "/restart",
      queueMode: "interrupt",
    });
    interruptAck.resolve({ runId: storedInterrupt.sendRunId, status: "started" });
    await interruptSending;
  });

  it.each(["steer", "followup"] as const)(
    "keeps the session-row reply after a %s /restart starts",
    async (mode) => {
      const host = makeChatHost({
        sessionKey: "main",
        currentSessionId: "physical-session",
        chatRunId: null,
        chatFollowUpMode: "followup",
        sessionsResult: {
          ...sessionsResult(
            [row("main", { hasActiveRun: true, status: "running", activeRunIds: ["live-run"] })],
            0,
          ),
          path: "",
        },
        requestHandlers: {
          "chat.send": () => ({ status: "started", runId: "command-run" }),
        },
      });
      await handleSendChat(host, "/restart", mode === "steer" ? { followUpMode: "steer" } : {});
      expect(findChatSendPayload(host)).toMatchObject({ message: "/restart", queueMode: mode });
      expect(host.chatRunId).toBeNull();
      expect(splitUnreadSteers(host.chatMessages, { runId: "live-run" }).unread.size).toBe(0);
    },
  );

  it("keeps session-row active run ownership and clears steering metadata on retry for explicit Steer /restart", async () => {
    let attempts = 0;
    const retryDispatched = createDeferred();
    const retryAck = createDeferred<unknown>();
    const host = makeChatHost({
      sessionKey: "main",
      currentSessionId: "physical-session",
      chatRunId: null,
      sessionsResult: {
        ...sessionsResult(
          [row("main", { hasActiveRun: true, status: "running", activeRunIds: ["live-run"] })],
          0,
        ),
        path: "",
      },
      requestHandlers: {
        "chat.send": () => {
          attempts += 1;
          if (attempts === 1) {
            return Promise.reject(new Error("Temporary network failure"));
          }
          retryDispatched.resolve();
          return retryAck.promise;
        },
      },
    });
    await handleSendChat(host, "/restart", { followUpMode: "steer" });
    const failed = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "failed command");
    expect(failed.sendState).toBe("failed");
    expect(failed.waitingForInjection).toBeUndefined();

    const restored = { ...failed, waitingForInjection: true as const };
    expect(
      updateStoredChatComposerQueueItems(
        host,
        host.sessionKey,
        [{ expected: failed, next: restored }],
        failed.agentId,
      ),
    ).toBe("committed");
    expect(listStoredChatOutboxes(host)[0]?.queue[0]?.waitingForInjection).toBe(true);
    const transitions: Array<{
      sendState: string | undefined;
      waitingForInjection: boolean | undefined;
    }> = [];
    const unsubscribe = subscribeStoredChatOutboxChanges(() => {
      const current = listStoredChatOutboxes(host)[0]?.queue[0];
      if (current) {
        transitions.push({
          sendState: current.sendState,
          waitingForInjection: current.waitingForInjection,
        });
      }
    });
    const retrying = retryQueuedChatMessage(host, failed.id, { source: "user" });
    await retryDispatched.promise;
    unsubscribe();
    expect(transitions[0]).toEqual({
      sendState: "waiting-idle",
      waitingForInjection: undefined,
    });
    const retried = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "retried command");
    expect(retried.sendState).toBe("waiting-reconnect");
    expect(retried.waitingForInjection).toBeUndefined();
    expect(host.chatMessages).toEqual([]);
    retryAck.resolve({ runId: retried.sendRunId, status: "started" });
    await retrying;
    expect(host.chatRunId).toBeNull();
    const ackedMessage = expectDefined(
      host.chatMessages[0] as { ["__openclaw"]?: Record<string, unknown> } | undefined,
      "acked local /restart message",
    );
    expect(ackedMessage["__openclaw"]?.kind).toBeUndefined();
    expect(ackedMessage["__openclaw"]?.state).toBeUndefined();
    expect(splitUnreadSteers(host.chatMessages, { runId: "live-run" }).unread.size).toBe(0);
  });

  it("normalizes pasted control characters like leading DEL before predicting optimistic steering", async () => {
    const dispatched = createDeferred();
    const ack = createDeferred<unknown>();
    const host = makeChatHost({
      sessionKey: "main",
      currentSessionId: "physical-session",
      chatRunId: "active-run",
      chatStream: "Partial reply",
      chatStreamStartedAt: 1_000,
      requestHandlers: {
        "chat.send": () => {
          dispatched.resolve();
          return ack.promise;
        },
      },
    });
    const sending = handleSendChat(host, "\u007f/status");
    await dispatched.promise;
    const queued = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "queued DEL command");
    expect(queued.waitingForInjection).toBeUndefined();
    expect(host.chatMessages).toEqual([]);
    ack.resolve({ runId: queued.sendRunId, status: "started" });
    await sending;
  });
});
