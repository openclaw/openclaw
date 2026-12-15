import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSettings } from "../../app/settings.ts";
import { transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { createGatewayRequestMock } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
} from "./chat-application-context.test-support.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import {
  createPaneTestHost,
  getPaneTestRuntime,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { createTestTranscript } from "./chat-view.test-helpers.ts";
import { mountChatThread } from "./components/chat-thread.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "./components/chat-transcript.test-support.ts";
import { observeChatCache, type ChatMessageCache } from "./session-message-cache.ts";
import {
  CHAT_SNAPSHOT_STORE_NAME,
  openSessionSnapshotDatabase,
} from "./session-snapshot-database.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
/* @vitest-environment jsdom */
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";
import "./chat-pane.tsx";

describe("chat pane warm reload", () => {
  afterEach(resetTranscriptTestDom);

  it.each([
    { name: "current nonempty", priorProjection: false, empty: false },
    { name: "current empty", priorProjection: false, empty: true },
    {
      name: "prior reply projection with a valid cursor",
      priorProjection: true,
      empty: false,
    },
  ])(
    "restores $name through its admitted projection and cursor",
    async ({ priorProjection, empty }) => {
      installTranscriptDomMocks();
      vi.stubGlobal("indexedDB", new IDBFactory());
      const sessionKey = "agent:main:warm-reload";
      const remembered = nativeHistoryMessage(1, "The browser remembers this conversation.");
      const reply = {
        ...remembered,
        __openclaw: { ...remembered["__openclaw"], id: "reply", replyToId: "older-original" },
      };
      const currentReply = {
        ...reply,
        __openclaw: {
          ...reply["__openclaw"],
          replyToMessage: {
            ok: true,
            message: {
              role: "assistant",
              content: "Original reply preview",
              __openclaw: { id: "older-original" },
            },
          },
        },
      };
      const messages = empty ? [] : [priorProjection ? reply : remembered];
      const currentMessages = empty
        ? []
        : [
            priorProjection ? currentReply : remembered,
            nativeHistoryMessage(2, "A newer turn is present on the Gateway."),
          ];
      const writer = new SessionSnapshotStore();
      const snapshot = {
        deltaCursor: "warm-reload-cursor",
        messages,
        pagination: { hasMore: false, completeSnapshot: true } as const,
        sessionId: "warm-reload-session",
      };
      const snapshotKey = resolveChatSnapshotKey(
        { settings: loadSettings(), client: { offlineRecoveryScope: "test-recovery-scope" } },
        { sessionKey },
      );
      writeSnapshotFixture(writer, snapshotKey, snapshot);
      await writer.flush();
      if (priorProjection) {
        const database = await openSessionSnapshotDatabase();
        if (!database) {
          throw new Error("Expected snapshot database");
        }
        const transaction = database.transaction(CHAT_SNAPSHOT_STORE_NAME, "readwrite");
        const completed = transactionComplete(transaction);
        transaction.objectStore(CHAT_SNAPSHOT_STORE_NAME).put({
          cursorMatchesSnapshot: true,
          savedAt: Date.now(),
          sessionId: snapshot.sessionId,
          sessionKey: snapshotKey,
          snapshot,
        });
        await completed;
        database.close();
      }

      const memory: ChatMessageCache = new Map();
      const store = new SessionSnapshotStore(memory);
      observeChatCache(memory, store);
      const read = vi.spyOn(store, "read");
      // SAFETY: The fixture uses the real pane runtime and its forwarded test surface.
      const pane = createPaneTestHost(
        "openclaw-chat-runtime-test",
        ChatPaneRuntime,
      ) as unknown as TestChatPane;
      const context = createInitializationContext(
        createGatewayBrowserClientFixture({
          offlineRecoveryScope: "test-recovery-scope",
          recoveryScopeReady: false,
        }),
      );
      context.gateway.snapshot.phase = "connecting";
      pane.context = { ...context, sessions: createTestSessionCapability(context.gateway) };
      pane.sessionKey = sessionKey;
      pane.chatMessagesBySession = memory;
      pane.sessionSnapshotStore = store;
      const attached = new Error("pane state attached");
      vi.spyOn(pane.chatState, "attach").mockImplementation(() => {
        throw attached;
      });
      const sessionInfo = {
        key: sessionKey,
        kind: "direct",
        sessionId: snapshot.sessionId,
        updatedAt: 1,
      };
      const request = createGatewayRequestMock(async (_method, params) =>
        asOptionalRecord(params)?.cursor
          ? { kind: "delta", messages: [], deltaCursor: "warm-reload-next-cursor", sessionInfo }
          : {
              messages: currentMessages,
              sessionId: snapshot.sessionId,
              hasMore: false,
              deltaCursor: "warm-reload-next-cursor",
              sessionInfo,
            },
      );
      const client = createGatewayBrowserClientFixture({ request });
      const transcript = createTestTranscript();
      let view: ReturnType<typeof mountChatThread> | undefined;

      try {
        expect(() => getPaneTestRuntime(pane).start()).toThrow(attached);
        await loadChatHistory(pane.state, { startup: true });
        await read.mock.results[0]?.value;
        await chatHistoryRequests(pane.state).initialSnapshotHydration?.promise;
        expect(pane.state.chatMessages).toEqual(priorProjection ? [] : messages);
        expect(pane.state.connected).toBe(false);
        expect(request).not.toHaveBeenCalled();
        view = mountChatThread(
          {
            ...threadProps("warm-reload-pane", sessionKey, pane.state.chatMessages),
            mediaReadAllowed: false,
          },
          transcript,
        );
        const { container } = view;
        transcript.start();
        transcript.update();
        expect(container.querySelector(".chat-thread")?.hasAttribute("inert")).toBe(false);
        if (!empty && !priorProjection) {
          await waitForSolid(() =>
            expect(container.textContent).toContain("The browser remembers this conversation."),
          );
        }
        await store.flush();
        Object.assign(pane.state, { client, connected: true, connectionEpoch: 1 });
        await resumePendingChatHistoryLoad(pane.state);

        expect(pane.state.chatMessages).toEqual(priorProjection ? currentMessages : messages);
        view.update(threadProps("warm-reload-pane", sessionKey, pane.state.chatMessages));
        transcript.update();
        if (priorProjection && !empty) {
          await waitForSolid(() =>
            expect(container.textContent).toContain("A newer turn is present on the Gateway."),
          );
        }
        expect(request).toHaveBeenCalledExactlyOnceWith(
          "chat.startup",
          priorProjection
            ? expect.not.objectContaining({ cursor: expect.anything() })
            : expect.objectContaining({ sessionKey, cursor: "warm-reload-cursor" }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        await loadChatHistory(pane.state, { startup: true, deferBranches: true });
        expect(request).toHaveBeenLastCalledWith(
          "chat.startup",
          expect.objectContaining({ sessionKey, cursor: "warm-reload-next-cursor" }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        expect(pane.state.chatMessages).toEqual(priorProjection ? currentMessages : messages);
      } finally {
        view?.unmount();
        transcript.dispose();
        pane.disconnectedCallback();
        pane.context.sessions.dispose();
        await store.flush();
        await clearStoredChatSnapshots();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it("adopts an unchanged stored snapshot without scheduling another save", async () => {
    installTranscriptDomMocks();
    vi.stubGlobal("indexedDB", new IDBFactory());
    const sessionKey = "agent:main:unchanged-adoption";
    const messages = [
      nativeHistoryMessage(1, "The browser remembers this conversation."),
      nativeHistoryMessage(2, "A second saved answer."),
    ];
    const snapshot = {
      deltaCursor: "unchanged-cursor",
      messages,
      pagination: { hasMore: false, completeSnapshot: true } as const,
      sessionId: "unchanged-session",
    };
    const snapshotKey = resolveChatSnapshotKey(
      { settings: loadSettings(), client: { offlineRecoveryScope: "test-recovery-scope" } },
      { sessionKey },
    );
    const writer = new SessionSnapshotStore();
    writeSnapshotFixture(writer, snapshotKey, snapshot);
    await writer.flush();
    const original = await new SessionSnapshotStore().read(snapshotKey);

    const memory: ChatMessageCache = new Map();
    const store = new SessionSnapshotStore(memory);
    observeChatCache(memory, store);
    const schedule = vi.spyOn(store, "write");
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    // SAFETY: The fixture uses the real pane runtime and its forwarded test surface.
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    const context = createInitializationContext(
      createGatewayBrowserClientFixture({
        offlineRecoveryScope: "test-recovery-scope",
        recoveryScopeReady: false,
      }),
    );
    context.gateway.snapshot.phase = "connecting";
    pane.context = { ...context, sessions: createTestSessionCapability(context.gateway) };
    pane.sessionKey = sessionKey;
    pane.chatMessagesBySession = memory;
    pane.sessionSnapshotStore = store;
    const attached = new Error("pane state attached");
    vi.spyOn(pane.chatState, "attach").mockImplementation(() => {
      throw attached;
    });
    const sessionInfo = {
      key: sessionKey,
      kind: "direct",
      sessionId: snapshot.sessionId,
      updatedAt: 1,
    };
    const changedMessages = [
      nativeHistoryMessage(1, "The browser remembers this conversation."),
      nativeHistoryMessage(2, "A newer answer is present on the Gateway."),
    ];
    const request = createGatewayRequestMock(async () => ({
      messages: changedMessages,
      sessionId: snapshot.sessionId,
      hasMore: false,
      deltaCursor: "changed-cursor",
      sessionInfo,
    }));
    const client = createGatewayBrowserClientFixture({ request });

    try {
      expect(() => getPaneTestRuntime(pane).start()).toThrow(attached);
      await loadChatHistory(pane.state, { startup: true });
      await chatHistoryRequests(pane.state).initialSnapshotHydration?.promise;
      await store.flush();
      expect(pane.state.chatMessages).toEqual(messages);
      expect(schedule).toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(await new SessionSnapshotStore().read(snapshotKey)).toEqual(original);

      Object.assign(pane.state, { client, connected: true, connectionEpoch: 1 });
      await resumePendingChatHistoryLoad(pane.state);
      await store.flush();
      expect(put).toHaveBeenCalled();
      expect(await new SessionSnapshotStore().read(snapshotKey)).toMatchObject({
        messages: changedMessages,
        deltaCursor: "changed-cursor",
      });
    } finally {
      pane.disconnectedCallback();
      pane.context.sessions.dispose();
      await store.flush();
      await clearStoredChatSnapshots();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
