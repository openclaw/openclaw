import { expectDefined } from "@openclaw/normalization-core";
import { IDBFactory } from "fake-indexeddb";
/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationContext } from "../../app/context.ts";
import { loadSettings } from "../../app/settings.ts";
import { createGatewayRequestMock } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createInitializationContext,
  createGatewayBrowserClientFixture,
} from "./chat-application-context.test-support.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  createPaneTestHost,
  getPaneTestRuntime,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { applyChatPendingInputs, getChatPendingInputs } from "./chat-pending-inputs.ts";
import { createTestTranscript } from "./chat-view.test-helpers.ts";
import { releaseChatMediaResourceOwner } from "./components/chat-message-media.ts";
import { mountChatThread } from "./components/chat-thread.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import {
  observeChatCache,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import { buildInitialChatSubmission } from "./user-message-content.ts";
import "./chat-pane.tsx";

const transcriptOnlyHello = gatewayHelloForMethods(["chat.history"]);

describe("stored chat snapshot hydration", () => {
  afterEach(resetTranscriptTestDom);

  function createMountedPane(
    targetSessionKey: string,
    sharedMessages: ChatMessageCache,
    context: ApplicationContext,
  ) {
    // SAFETY: The fixture uses the real pane runtime and its forwarded test surface.
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    pane.sessionKey = targetSessionKey;
    pane.chatMessagesBySession = sharedMessages;
    pane.context = context;
    pane.context.gateway.snapshot.hello = transcriptOnlyHello;
    vi.spyOn(pane.context.sessions, "listBranches").mockResolvedValue([]);
    return pane;
  }

  function connectPane(pane: TestChatPane) {
    pane.context.gateway.snapshot.phase = "connected";
    pane.connectionGeneration += 1;
    pane.state.connectionEpoch = pane.connectionGeneration;
    pane.state.connected = true;
  }

  function startPane(pane: TestChatPane) {
    const stopAfterAttach = new Error("stop after attach");
    vi.spyOn(pane.chatState, "attach").mockImplementation(() => {
      throw stopAfterAttach;
    });
    expect(() => getPaneTestRuntime(pane).start()).toThrow(stopAfterAttach);
    if (pane.context.gateway.snapshot.phase === "connected") {
      connectPane(pane);
    }
    return pane.state;
  }

  function history(sessionKey: string, messages: unknown[], sessionId: string) {
    return {
      messages,
      sessionId,
      sessionInfo: { key: sessionKey, kind: "direct", sessionId, updatedAt: 1 },
    } satisfies ChatHistoryResult;
  }

  function heldHistoryPane(sessionKey: string) {
    const response = createDeferred<ChatHistoryResult>();
    const request = createGatewayRequestMock(() => response.promise);
    const client = createGatewayBrowserClientFixture({ request });
    const memory: ChatMessageCache = new Map();
    const pane = createMountedPane(sessionKey, memory, createInitializationContext(client));
    return { pane, memory, client, request, response };
  }

  async function writeStoredSnapshot(
    sessionKey: string,
    messages: ReturnType<typeof nativeHistoryMessage>[],
  ) {
    const writer = new SessionSnapshotStore();
    const key = resolveChatSnapshotKey(
      { settings: loadSettings(), client: { offlineRecoveryScope: "test-recovery-scope" } },
      { sessionKey },
    );
    writeSnapshotFixture(writer, key, {
      messages,
      pagination: { hasMore: false, completeSnapshot: true },
      sessionId: "persistent-session",
      deltaCursor: "saved-cursor",
    });
    await writer.flush();
    return key;
  }

  it.each([
    { phase: "connecting", socketBlocked: false },
    { phase: "connected", socketBlocked: false },
    { phase: "connecting", socketBlocked: true },
  ] as const)(
    "withholds ready history until the current read succeeds ($phase, blocked=$socketBlocked)",
    async ({ phase, socketBlocked }) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:first-paint";
      const cached = [nativeHistoryMessage(1, "cached first paint")];
      const key = await writeStoredSnapshot(sessionKey, cached);
      const { pane, client, request, response } = heldHistoryPane(sessionKey);
      const connect = createDeferred<boolean>();
      if (socketBlocked) {
        vi.spyOn(client, "connectSent", "get").mockReturnValue(connect.promise);
      }
      pane.context.gateway.snapshot.phase = phase;
      const store = new SessionSnapshotStore();
      pane.sessionSnapshotStore = store;
      try {
        expect((await store.warm(key))?.messages).toEqual(cached);
        const state = startPane(pane);
        expect(state.chatMessages).toEqual([]);
        if (phase === "connecting") {
          await loadChatHistory(state);
          expect(state.connected).toBe(false);
          expect(request).not.toHaveBeenCalled();
          expect(state.chatMessages).toEqual([]);
          connect.resolve(true);
          connectPane(pane);
        }
        const pending =
          phase === "connecting" ? resumePendingChatHistoryLoad(state) : loadChatHistory(state);
        expect(request).toHaveBeenCalledExactlyOnceWith(
          "chat.history",
          expect.objectContaining({ sessionKey }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        expect(request.mock.calls[0]?.[1]).not.toHaveProperty("cursor");
        expect(getAcceptedChatHistorySession(state)).toBeUndefined();
        expect(state.chatMessages).toEqual([]);
        const current = history(sessionKey, [nativeHistoryMessage(1, "live first paint")], "live");
        response.resolve(current);
        await pending;
        expect(getAcceptedChatHistorySession(state)).toEqual(current.sessionInfo);
        expect(state.chatMessages).toEqual(current.messages);
      } finally {
        pane.disconnectedCallback();
        await clearStoredChatSnapshots();
      }
    },
  );

  it.each([
    { next: "agent:main:main:thread:$ab", sameThread: false },
    { next: "AGENT:MAIN:MAIN:THREAD:$Ab", sameThread: true },
    { next: "agent:main:main:thread:$Ab", sameThread: true },
  ])("fences held Matrix history for $next", async ({ next, sameThread }) => {
    const originalKey = "agent:main:main:thread:$Ab";
    const { pane, memory, request, response } = heldHistoryPane(originalKey);
    try {
      const state = startPane(pane);
      const pending = loadChatHistory(state);
      expect(request.mock.calls[0]?.[1]).toMatchObject({ sessionKey: originalKey });
      if (next === originalKey) {
        connectPane(pane);
      } else {
        pane.setPaneSessionKey(next);
      }
      response.resolve(history(originalKey, [nativeHistoryMessage(1, "Obsolete reply")], "old"));
      await expect(pending).resolves.toBeUndefined();
      expect(state.chatMessages).toEqual([]);
      expect(memory.size).toBe(0);
      const current = history(next, [nativeHistoryMessage(1, "Current thread reply")], "current");
      request.mockResolvedValue(current);
      await loadChatHistory(state);
      expect(request.mock.calls.filter(([method]) => method === "chat.history")).toMatchObject([
        ["chat.history", { sessionKey: originalKey }, expect.anything()],
        ["chat.history", { sessionKey: next }, expect.anything()],
      ]);
      expect(getAcceptedChatHistorySession(state)).toEqual(current.sessionInfo);
      expect(state.chatMessages).toEqual(current.messages);
      const saved = readChatSessionSnapshot(memory, state, { sessionKey: next });
      expect(saved?.messages).toEqual(current.messages);
      expect(readChatSessionSnapshot(memory, state, { sessionKey: originalKey })).toBe(
        sameThread ? saved : null,
      );
    } finally {
      pane.disconnectedCallback();
    }
  });

  it.each(
    ["memory", "stored"].flatMap((cacheMode) =>
      ["Gateway Author", undefined].map((senderName) => ({ cacheMode, senderName })),
    ),
  )(
    "keeps one attributed initial source through $cacheMode remount, custody, and promotion ($senderName)",
    async ({ cacheMode, senderName }) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const mediaResponse = createDeferred<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => mediaResponse.promise),
      );
      const targetSessionKey = "agent:main:cached-initial";
      const runId = "cached-initial-send";
      const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
      const initial = history(targetSessionKey, [], "cached-initial-session");
      const active = {
        ...initial,
        sessionInfo: { ...initial.sessionInfo, hasActiveRun: true, status: "running" },
      } satisfies ChatHistoryResult;
      const request = createGatewayRequestMock(async () => active);
      const client = createGatewayBrowserClientFixture({ request });
      const context = createInitializationContext(client);
      context.chatSubmissions.retain(
        buildInitialChatSubmission(
          targetSessionKey,
          {
            text: "Keep the attributed initial image",
            createdAt: 1,
            sender: { id: "local-author", name: "Local Author" },
            attachments: [{ id: "cached-image", mimeType: "image/png", dataUrl }],
          },
          client,
          runId,
        ),
      );
      const sharedMessages: ChatMessageCache = new Map();
      const store = new SessionSnapshotStore(sharedMessages);
      observeChatCache(sharedMessages, store);
      const mount = (stored = false) => {
        const pane = createMountedPane(targetSessionKey, sharedMessages, context);
        if (stored) {
          pane.sessionSnapshotStore = store;
        }
        startPane(pane);
        return pane;
      };
      const first = mount();
      try {
        await loadChatHistory(first.state);
        const cached = readChatSessionSnapshot(sharedMessages, first.state, {
          sessionKey: targetSessionKey,
        });
        expect(cached?.messages).toEqual(first.state.chatMessages);
        expect(cached?.messages).toHaveLength(1);
        expect(cached?.messages[0]).toMatchObject({ __openclaw: { senderId: "local-author" } });
      } finally {
        first.disconnectedCallback();
      }
      await store.flush();
      if (cacheMode === "stored") {
        sharedMessages.clear();
        const key = resolveChatSnapshotKey(
          { settings: loadSettings(), client },
          { sessionKey: targetSessionKey },
        );
        expect((await store.warm(key))?.messages).toHaveLength(1);
      }
      const remounted = mount(cacheMode === "stored");
      const transcript = createTestTranscript();
      let view: ReturnType<typeof mountChatThread> | undefined;
      const renderPane = (): ReturnType<typeof mountChatThread> => {
        const props = {
          ...threadProps("cached-initial-pane", targetSessionKey, remounted.state.chatMessages),
          pendingInputs: getChatPendingInputs(remounted.state)?.page.items,
          assistantAttachmentAuthToken: "test-auth-token",
          connectionEpoch: remounted.state.connectionEpoch,
          mediaOwner: renderPane,
        };
        if (view) {
          view.update(props);
        } else {
          view = mountChatThread(props, transcript);
        }
        transcript.update();
        return view;
      };
      try {
        const response = createDeferred<ChatHistoryResult>();
        request.mockReturnValueOnce(response.promise);
        const pending = loadChatHistory(remounted.state);
        expect(request).toHaveBeenCalledTimes(2);
        expect(getAcceptedChatHistorySession(remounted.state)).toBeUndefined();
        response.resolve(active);
        await pending;
        expect(getAcceptedChatHistorySession(remounted.state)).toEqual(active.sessionInfo);
        const cached = readChatSessionSnapshot(sharedMessages, remounted.state, {
          sessionKey: targetSessionKey,
        });
        expect(cached?.messages).toEqual(remounted.state.chatMessages);
        const { container } = renderPane();
        transcript.start();
        flush();
        await vi.dynamicImportSettled();
        const displayed = await waitForSolid(() =>
          expectDefined(
            container.querySelector<HTMLImageElement>(".chat-message-image"),
            "remounted initial image",
          ),
        );
        Object.defineProperty(displayed, "naturalWidth", { value: 1 });
        displayed.dispatchEvent(new Event("load"));
        const expectRenderedInput = (text: string, author: string | undefined) => {
          expect(container.querySelectorAll(".chat-bubble")).toHaveLength(1);
          expect(container.querySelectorAll(".chat-message-image")).toHaveLength(1);
          expect(container.querySelector(".chat-message-image")).toBe(displayed);
          expect(displayed.getAttribute("src")).toBe(dataUrl);
          expect(container.querySelector('[aria-busy="true"]')).toBeNull();
          expect(container.textContent).toContain(text);
          const sender = container.querySelector(".chat-sender-name");
          if (author === undefined) {
            expect(sender).toBeNull();
          } else {
            expect(sender?.textContent?.trim()).toBe(author);
          }
        };
        expectRenderedInput("Keep the attributed initial image", "Local Author");
        const metadata = {
          id: "pending:cached-input",
          ...(senderName ? { senderName } : {}),
          media: [{ url: "media://inbound/cached-image", contentType: "image/png" }],
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        };
        const custodyMessage = {
          role: "user",
          content: "Gateway accepted the initial image",
          __openclaw: metadata,
        };
        applyChatPendingInputs(remounted.state, {
          total: 1,
          items: [
            { id: "cached-input", runId, acceptedAt: 1, state: "queued", message: custodyMessage },
          ],
        });
        renderPane();
        expect(remounted.state.chatMessages).toEqual([]);
        expect(
          getChatPendingInputs(remounted.state)?.page.items.map((item) => item.message),
        ).toEqual([custodyMessage]);
        expectRenderedInput(custodyMessage.content, senderName);
        expect(container.textContent).not.toContain("Keep the attributed initial image");
        expect(custodyMessage["__openclaw"]).toBe(metadata);
        const canonicalMessage = {
          ...custodyMessage,
          content: "Gateway persisted the initial image",
          __openclaw: {
            ...metadata,
            id: "cached-input",
            seq: 1,
            idempotencyKey: `${runId}:user`,
            runId: "execution-run",
          },
        };
        request.mockResolvedValue({
          ...initial,
          messages: [canonicalMessage],
          pendingInputs: { items: [], total: 0 },
        });
        await loadChatHistory(remounted.state);
        renderPane();
        expect(remounted.state.chatMessages).toEqual([canonicalMessage]);
        expectRenderedInput(canonicalMessage.content, senderName);
        expect(container.textContent).not.toContain(custodyMessage.content);
        expect(request.mock.calls.every(([method]) => method === "chat.history")).toBe(true);
      } finally {
        view?.unmount();
        releaseChatMediaResourceOwner(renderPane);
        transcript.dispose();
        remounted.disconnectedCallback();
        await store.flush();
        await clearStoredChatSnapshots();
      }
    },
  );

  it.each(["delayed", "immediate"] as const)(
    "keeps persistent history private through a %s network refresh",
    async (timing) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:persistent";
      const cached = [nativeHistoryMessage(1, "persistent history")];
      const key = await writeStoredSnapshot(sessionKey, cached);
      const current = history(
        sessionKey,
        [nativeHistoryMessage(1, "network history")],
        "network-session",
      );
      const { pane, memory, response, request } = heldHistoryPane(sessionKey);
      const store = new SessionSnapshotStore(memory);
      store.connect();
      observeChatCache(memory, store);
      pane.sessionSnapshotStore = store;
      try {
        const warming = store.warm(key);
        if (timing === "immediate") {
          response.resolve(current);
        }
        const state = startPane(pane);
        expect(state.chatMessages).toEqual([]);
        const pending = loadChatHistory(state);
        expect(request).toHaveBeenCalledExactlyOnceWith(
          "chat.history",
          expect.objectContaining({ sessionKey }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        if (timing === "delayed") {
          expect((await warming)?.messages).toEqual(cached);
          expect(state.chatMessages).toEqual([]);
          expect(getAcceptedChatHistorySession(state)).toBeUndefined();
          response.resolve(current);
        }
        await pending;
        expect(getAcceptedChatHistorySession(state)).toEqual(current.sessionInfo);
        expect(state.chatMessages).toEqual(current.messages);
        await warming;
        await store.flush();
        expect(state.chatMessages).toEqual(current.messages);
        expect((await store.read(key))?.messages).toEqual(current.messages);
      } finally {
        pane.disconnectedCallback();
        store.disconnect();
        await store.whenIdle();
        await clearStoredChatSnapshots();
      }
    },
  );

  it("merges an admitted prompt only with current Gateway history", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const sessionKey = "agent:main:first-turn-retry";
    const cached = [nativeHistoryMessage(1, "stored transcript")];
    const key = await writeStoredSnapshot(sessionKey, cached);
    const { pane, memory, client, request, response } = heldHistoryPane(sessionKey);
    const store = new SessionSnapshotStore();
    pane.sessionSnapshotStore = store;
    pane.context.chatSubmissions.retain(
      buildInitialChatSubmission(
        sessionKey,
        { attachments: [], createdAt: 1, text: "retry the rejected prompt" },
        client,
        "initial-run",
      ),
    );
    const prompt = expect.objectContaining({
      role: "user",
      content: [expect.objectContaining({ type: "text", text: "retry the rejected prompt" })],
    });
    try {
      const state = startPane(pane);
      expect(state.chatMessages).toEqual([prompt]);
      const pending = loadChatHistory(state);
      expect(request).toHaveBeenCalledOnce();
      expect((await store.warm(key))?.messages).toEqual(cached);
      expect(state.chatMessages).toEqual([prompt]);
      expect(getAcceptedChatHistorySession(state)).toBeUndefined();
      const message = nativeHistoryMessage(1, "current transcript");
      const current = history(sessionKey, [message], "current-session");
      const pagination = { hasMore: true as const, nextOffset: 1, totalMessages: 3 };
      response.resolve({
        ...current,
        ...pagination,
        deltaCursor: "current-cursor",
        sessionInfo: {
          ...current.sessionInfo,
          activeLeafEntryId: "current-leaf",
          hasActiveRun: true,
        },
      });
      await pending;
      expect(state.chatMessages).toEqual([message, prompt]);
      expect(state).toMatchObject({
        chatDisplayedLeafEntryId: "current-leaf",
        chatHistoryPagination: pagination,
        currentSessionId: "current-session",
      });
      expect(readChatSessionSnapshot(memory, state, { sessionKey })).toEqual({
        deltaCursor: "current-cursor",
        displayedLeafEntryId: "current-leaf",
        messages: [message, prompt],
        pagination,
        sessionId: "current-session",
        sessionState: expect.objectContaining({ runActive: true }),
        transcriptMetadata: expect.objectContaining({
          key: sessionKey,
          sessionId: "current-session",
        }),
      });
    } finally {
      pane.disconnectedCallback();
      await clearStoredChatSnapshots();
    }
  });
});
