// @vitest-environment jsdom
import { createComponent, createSignal, merge } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { extractText } from "../../lib/chat/message-extract.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { chatItemGroups } from "./chat-agent-run-grouping.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { admitQueuedMessageForSession } from "./chat-outbox-admission.test-support.ts";
import { buildPendingInputQueueItems, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { steerableQueuedMessage } from "./chat-queue.ts";
import { retryQueuedChatMessage, steerQueuedChatMessage } from "./chat-send-actions.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { renderChatQueueSolid } from "./components/chat-composer-queue.tsx";
import { ChatSendStatus } from "./components/chat-message-send-status-view.tsx";
import { projectTranscriptChain } from "./components/chat-transcript-message-index.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import { applyChatCacheSnapshot, readChatSessionSnapshot } from "./session-message-cache.ts";

useChatSendBrowserFixture();
afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it.each(["custody", "receipt", "retry", "remount", "deferred", "deferred-remount"] as const)(
  "reconciles steering placement through %s and history",
  async (ackMode) => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const sessionKey = "agent:main:queue-steer";
    const original = nativeMessage("user", "Original prompt", 1, {
      id: "original",
      seq: 1,
      idempotencyKey: "active-run:user",
    });
    const queued = {
      id: "queued-steer",
      text: "Take over the other work too",
      createdAt: 2_000,
      sendRunId: "steer-send",
      sendState: "waiting-idle" as const,
      sessionKey,
      agentId: "main",
    };
    const history: ChatHistoryResult = {
      messages: [original],
      sessionId: "queue-steer-session",
      sessionInfo: {
        key: sessionKey,
        sessionId: "queue-steer-session",
        kind: "direct",
        hasActiveRun: true,
        activeRunIds: ["active-run"],
        status: "running",
      },
      inFlightRun: { runId: "active-run", text: "Already visible output.", startedAt: 5_000 },
    };
    const requested = createDeferred();
    const ack = createDeferred<unknown>();
    const retryRequested = createDeferred();
    const retryAck = createDeferred<unknown>();
    let requests = 0;
    let host = makeChatHost({
      sessionKey,
      chatMessagesBySession: new Map(),
      requestHandlers: {
        "chat.history": history,
        "chat.send": () => {
          if (++requests > 1) {
            retryRequested.resolve();
            return retryAck.promise;
          }
          requested.resolve();
          return ack.promise;
        },
      },
    });
    let transport = createDeferred();
    let chatSending = host.chatSending;
    Object.defineProperty(host, "chatSending", {
      get: () => chatSending,
      set: (value: boolean) => {
        const wasSending = chatSending;
        chatSending = value;
        if (wasSending && !value) {
          transport.resolve();
        }
      },
    });
    vi.spyOn(host.sessions, "reconcileMutation").mockResolvedValue({ status: "refreshed" });
    vi.spyOn(host.sessions, "listBranches").mockResolvedValue([]);
    await loadChatHistory(host);
    expect(
      admitQueuedMessageForSession(
        host,
        captureChatOutboxAdmission(host, sessionKey, "main"),
        queued,
      ),
    ).toBe(true);
    const container = document.createElement("div");
    const recovery = document.createElement("div");
    document.body.append(container, recovery);
    let sending: Promise<void> | undefined;
    const [queueProps, setQueueProps] = createSignal<Parameters<typeof renderChatQueueSolid>[0]>({
      queue: [],
      onQueueRemove: vi.fn(),
    });
    mountSolid(() => createComponent(renderChatQueueSolid, merge(queueProps)), { container });
    const [sendState, setSendState] = createSignal<ReturnType<typeof readPendingSendStatus>>(null);
    mountSolid(
      () =>
        createComponent(ChatSendStatus, {
          get status() {
            return sendState();
          },
          actions: {
            onRetryQueuedMessage: (id) => {
              sending = retryQueuedChatMessage(host, id, { source: "user" });
            },
          },
        }),
      { container: recovery },
    );
    const snapshot = () => {
      const pending = getChatPendingInputs(host);
      const inputs = pending
        ? [...pending.page.items.filter((input) => !input.queued), ...pending.queuedInputs]
        : [];
      const display = selectChatInputDisplay(host.chatMessages, host.chatQueue, inputs);
      let sendStatus: ReturnType<typeof readPendingSendStatus> = null;
      const messageText = (message: unknown) => {
        const status = readPendingSendStatus(message);
        if (status?.id === queued.id) {
          sendStatus = status;
        }
        return extractText(message);
      };
      setQueueProps({
        canAbort: true,
        queue: host.chatQueue,
        displayQueue: [...buildPendingInputQueueItems(display.queuedInputs), ...display.queue],
        onQueueSteer: (id) => {
          sending = steerQueuedChatMessage(host, id);
        },
        onQueueRemove: vi.fn(),
      });
      const thread = projectTranscriptChain(
        buildChatItems({
          paneId: "queue-steer-lifecycle",
          sessionKey,
          runId: host.chatRunId,
          messages: host.chatMessages,
          queue: host.chatQueue,
          pendingInputs: inputs,
          toolMessages: host.chatToolMessages ?? [],
          streamSegments: host.chatStreamSegments ?? [],
          stream: host.chatStream,
          streamStartedAt: host.chatStreamStartedAt,
          showToolCalls: true,
        }),
        { sessionKey, runWorking: true, searchActive: false },
      ).transcriptItems.flatMap((item) =>
        item.kind === "stream-run"
          ? item.parts.flatMap((part) => (part.kind === "stream" ? [part.text] : []))
          : item.kind === "agent-run-frame"
            ? item.parts.flatMap((part) =>
                part.kind === "stream-run"
                  ? part.parts.flatMap((stream) => (stream.kind === "stream" ? [stream.text] : []))
                  : chatItemGroups(part).flatMap((group) =>
                      group.messages.map(({ message }) => messageText(message)),
                    ),
              )
            : chatItemGroups(item).flatMap((group) =>
                group.messages.map(({ message }) => messageText(message)),
              ),
      );
      setSendState(sendStatus);
      flush();
      return {
        thread,
        queue: [...container.querySelectorAll(".chat-queue__item")].map((item) =>
          item.textContent?.includes(queued.text) ? queued.text : "other queued input",
        ),
      };
    };
    try {
      expect(snapshot()).toEqual({
        thread: [original.content, "Already visible output."],
        queue: [queued.text],
      });
      container.querySelector<HTMLButtonElement>(".chat-queue__steer")!.click();
      await requested.promise;
      const delivered = [original.content, "Already visible output.", queued.text];
      expect.soft(snapshot(), "request dispatch").toEqual({ thread: delivered, queue: [] });
      let deferred = false;
      let consumed = false;
      let continued = false;
      let prefixPersisted = false;
      let steerPersisted = false;
      const continueOutput = () => {
        continued = true;
        history.inFlightRun!.text = prefixPersisted
          ? "Later output."
          : "Already visible output. Later output.";
        handleChatGatewayEvent(host, {
          sessionKey,
          runId: "active-run",
          state: "delta",
          message: { role: "assistant", content: history.inFlightRun!.text },
        });
      };
      const expected = () => ({
        thread: [
          original.content,
          ...(prefixPersisted ? ["Already visible output."] : []),
          ...(!deferred && steerPersisted ? [queued.text] : []),
          ...(prefixPersisted
            ? continued
              ? ["Later output."]
              : []
            : [continued ? "Already visible output. Later output." : "Already visible output."]),
          ...(!deferred && !steerPersisted ? [queued.text] : []),
        ],
        queue: deferred && !consumed ? [queued.text] : [],
      });
      if (ackMode === "retry") {
        ack.reject(new Error("Steer rejected"));
        await transport.promise;
        expect.soft(snapshot(), "rejected delivery").toEqual(expected());
        expect
          .soft(host.chatQueue, "rejected source")
          .toMatchObject([{ id: queued.id, sendState: "failed" }]);
        const retry = recovery.querySelector<HTMLButtonElement>(".chat-send-status__retry");
        expect(retry?.textContent?.trim()).toBe("Retry");
        continueOutput();
        expect.soft(snapshot(), "output after rejected delivery").toEqual(expected());
        transport = createDeferred();
        retry!.click();
        await retryRequested.promise;
        expect.soft(snapshot(), "retry retains original run ownership").toEqual(expected());
      }
      (ackMode === "retry" ? retryAck : ack).resolve({
        runId: queued.sendRunId,
        status: "started",
        ...(ackMode === "receipt" || ackMode === "remount" ? { messageSeq: 3 } : {}),
      });
      await transport.promise;
      expect(host.chatRunId).toBe("active-run");
      expect.soft(snapshot(), "ACK").toEqual(expected());
      if (ackMode === "custody" || ackMode === "retry" || ackMode.startsWith("deferred")) {
        deferred = ackMode.startsWith("deferred");
        history.pendingInputs = {
          items: [
            {
              id: "accepted-steer",
              runId: queued.sendRunId,
              message: { role: "user", content: queued.text, timestamp: 10_000 },
              acceptedAt: 10_000,
              state: "queued",
              ...(deferred ? { queued: true as const } : {}),
            },
          ],
          total: 1,
          queuedCount: deferred ? 1 : 0,
        };
      }
      await loadChatHistory(host);
      expect.soft(snapshot(), "history before persisted copy").toEqual(expected());
      if (ackMode === "remount" || ackMode === "deferred-remount") {
        history.messages = [
          original,
          nativeMessage("assistant", "Already visible output.", 5_000, {
            id: "pre-steer",
            seq: 2,
            runId: "active-run",
          }),
        ];
        prefixPersisted = true;
        history.inFlightRun!.text = "";
        applySessionMessagePayload(
          host,
          { message: history.messages[1], runId: "active-run" },
          true,
          { kind: "live", activeRunId: "active-run" },
        );
        expect(snapshot(), "live reply saved before history refresh").toEqual(expected());
        await loadChatHistory(host);
        const cached = readChatSessionSnapshot(host.chatMessagesBySession!, host, { sessionKey });
        expect(cached).not.toBeNull();
        const previous = host;
        host = makeChatHost({
          sessionKey,
          client: previous.client,
          chatSubmissions: previous.chatSubmissions,
          chatMessagesBySession: previous.chatMessagesBySession,
          requestHandlers: { "chat.history": history },
        });
        vi.spyOn(host.sessions, "reconcileMutation").mockResolvedValue({ status: "refreshed" });
        vi.spyOn(host.sessions, "listBranches").mockResolvedValue([]);
        previous.sessions.dispose();
        applyChatCacheSnapshot(host, cached!);
        await loadChatHistory(host);
        expect.soft(snapshot(), "new pane keeps authoritative input placement").toEqual(expected());
      }
      consumed = true;
      history.pendingInputs = { items: [], total: 0, queuedCount: 0 };
      history.inputReceipts = [
        {
          runId: queued.sendRunId,
          state: "consumed",
          consumedByEventId: "persisted-steer",
        },
      ];
      await loadChatHistory(host);
      expect.soft(snapshot(), "consumption before the transcript page").toEqual(expected());
      if (!continued) {
        continueOutput();
      }
      expect.soft(snapshot(), "continued output").toEqual(expected());
      const steer = nativeMessage("user", queued.text, 10_000, {
        id: "persisted-steer",
        seq: 3,
        idempotencyKey: `${queued.sendRunId}:user`,
        steerTargetRunId: "active-run",
      });
      deferred = false;
      steerPersisted = true;
      applySessionMessagePayload(host, { message: steer }, true, {
        kind: "live",
        activeRunId: "active-run",
      });
      history.messages = [...history.messages!, steer];
      history.pendingInputs = { items: [], total: 0, queuedCount: 0 };
      history.inFlightRun!.text = prefixPersisted
        ? "Later output."
        : "Already visible output. Later output.";
      await loadChatHistory(host);
      expect.soft(snapshot(), "persisted copy replaces optimistic").toEqual(expected());
      history.messages = [
        original,
        nativeMessage("assistant", "Already visible output.", 5_000, {
          id: "pre-steer",
          seq: 2,
          runId: "active-run",
        }),
        steer,
        nativeMessage("assistant", "Later output.", 11_000, {
          id: "post-steer",
          seq: 4,
          runId: "active-run",
        }),
      ];
      history.inFlightRun = undefined;
      history.sessionInfo = {
        ...history.sessionInfo!,
        hasActiveRun: false,
        activeRunIds: [],
        status: "done",
        lastRunId: "active-run",
      };
      await loadChatHistory(host);
      expect.soft(snapshot(), "finished history").toEqual({
        thread: [original.content, "Already visible output.", queued.text, "Later output."],
        queue: [],
      });
    } finally {
      ack.resolve({ runId: queued.sendRunId, status: "started" });
      retryAck.resolve({ runId: queued.sendRunId, status: "started" });
      await sending;
      if (host.chatSending) {
        await transport.promise;
      }
      host.sessions.dispose();
    }
  },
);

it("hides Steer for Gateway-queued server text slash commands while keeping early dispatch for browser-held commands and literal slash prompts", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const serverCommand = {
    id: "queued-command",
    runId: "cmd-run",
    acceptedAt: 2_000,
    state: "queued" as const,
    queued: true as const,
    message: {
      ...nativeMessage("user", "/restart", 2_000, { id: "pending:queued-command" }),
      __openclaw: { id: "pending:queued-command", serverTextSlashCommand: true },
    },
  };
  const literalSlashPrompt = {
    id: "queued-literal",
    runId: "literal-run",
    acceptedAt: 3_000,
    state: "queued" as const,
    queued: true as const,
    message: {
      ...nativeMessage("user", "/literal-path", 3_000, { id: "pending:queued-literal" }),
      __openclaw: { id: "pending:queued-literal", suppressCommandInterpretation: true },
    },
  };
  const widgetSlashPrompt = {
    id: "queued-widget",
    runId: "widget-run",
    acceptedAt: 4_000,
    state: "queued" as const,
    queued: true as const,
    message: {
      ...nativeMessage("user", "/widget-prompt", 4_000, { id: "pending:queued-widget" }),
      __openclaw: { id: "pending:queued-widget", widgetPrompt: true },
    },
  };
  const browserHeldCommand = {
    id: "browser-held-status",
    text: "/status",
    createdAt: 5_000,
    sendState: "waiting-idle" as const,
  };
  const markerPrefixedSlashPrompt = {
    id: "queued-marker-slash",
    runId: "marker-slash-run",
    acceptedAt: 4_500,
    state: "queued" as const,
    queued: true as const,
    message: nativeMessage("user", "[message_id: example]\n/status", 4_500, {
      id: "pending:queued-marker-slash",
    }),
  };
  const byteCappedCommand = {
    id: "queued-oversized-command",
    runId: "oversized-cmd-run",
    acceptedAt: 4_750,
    state: "queued" as const,
    queued: true as const,
    message: {
      ...nativeMessage("user", "[chat.history omitted: message too large]", 4_750, {
        id: "pending:queued-oversized-command",
      }),
      __openclaw: { id: "pending:queued-oversized-command", serverTextSlashCommand: true },
    },
  };
  expect(steerableQueuedMessage([browserHeldCommand], undefined)?.id).toBe("browser-held-status");
  const displayQueue = [
    ...buildPendingInputQueueItems([
      serverCommand,
      literalSlashPrompt,
      widgetSlashPrompt,
      markerPrefixedSlashPrompt,
      byteCappedCommand,
    ]),
    browserHeldCommand,
  ];
  mountSolid(
    () =>
      createComponent(renderChatQueueSolid, {
        canAbort: true,
        queue: [browserHeldCommand],
        displayQueue,
        onQueueSteer: vi.fn(),
        onQueueRemove: vi.fn(),
      }),
    { container },
  );
  flush();
  const rowFor = (id: string) =>
    container.querySelector<HTMLElement>(`[data-chat-queue-item="${id}"]`);
  expect(rowFor("pending-input:queued-command")?.textContent).toContain("/restart");
  expect(rowFor("pending-input:queued-command")?.querySelector(".chat-queue__steer")).toBeNull();
  expect(
    rowFor("pending-input:queued-oversized-command")?.querySelector(".chat-queue__steer"),
  ).toBeNull();
  expect(
    rowFor("pending-input:queued-literal")?.querySelector(".chat-queue__steer"),
  ).not.toBeNull();
  expect(rowFor("pending-input:queued-widget")?.querySelector(".chat-queue__steer")).not.toBeNull();
  expect(rowFor("pending-input:queued-marker-slash")?.textContent).toContain("/status");
  expect(
    rowFor("pending-input:queued-marker-slash")?.querySelector(".chat-queue__steer"),
  ).not.toBeNull();
  expect(rowFor("browser-held-status")?.querySelector(".chat-queue__steer")).not.toBeNull();
});
