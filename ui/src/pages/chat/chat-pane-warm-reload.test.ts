import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { loadSettings } from "../../app/settings.ts";
import { transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { createGatewayRequestMock } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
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
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { disposeChatView, renderChatInto, renderChatView } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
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
    "withholds $name until startup succeeds and uses only the returned cursor",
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
      const warming = store.warm(snapshotKey);
      // SAFETY: The fixture uses the real pane runtime and its forwarded test surface.
      const pane = createPaneTestHost(
        "openclaw-chat-runtime-test",
        ChatPaneRuntime,
      ) as unknown as TestChatPane;
      const sessionInfo = {
        key: sessionKey,
        kind: "direct",
        sessionId: snapshot.sessionId,
        updatedAt: 1,
      } as const;
      const response = createDeferred<ChatHistoryResult>();
      const request = createGatewayRequestMock(async (_method, params) =>
        asOptionalRecord(params)?.cursor
          ? { kind: "delta", messages: [], deltaCursor: "warm-reload-delta-cursor", sessionInfo }
          : response.promise,
      );
      const context = createInitializationContext(
        createGatewayBrowserClientFixture({
          request,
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
      const client = createGatewayBrowserClientFixture({ request });
      const props = () => ({
        paneId: "warm-reload-pane",
        sessionKey,
        historyState: pane.state,
        connected: pane.state.connected,
        loading: pane.state.chatLoading,
        messages: pane.state.chatMessages,
        mediaReadAllowed: pane.state.connected,
        replyMessageAccess: {
          revision: 0,
          navigationId: null,
          read: pane.readReplyMessage,
          open: pane.openReplyMessage,
        },
      });
      let container: HTMLElement | undefined;
      try {
        expect(() => getPaneTestRuntime(pane).start()).toThrow(attached);
        await loadChatHistory(pane.state, { startup: true });
        if (priorProjection) {
          expect(await warming).toBeNull();
        } else {
          expect(await warming).toMatchObject(snapshot);
        }
        expect(pane.state.connected).toBe(false);
        expect(request).not.toHaveBeenCalled();
        const view = renderChatView(props());
        container = view;
        const expectWithheld = () => {
          expect(getAcceptedChatHistorySession(pane.state)).toBeUndefined();
          expect(pane.state.chatMessages).toEqual([]);
          expect(view.querySelector(".chat-thread")?.hasAttribute("inert")).toBe(false);
          expect(
            view.querySelector('.chat-thread [role="status"][aria-busy="true"]'),
          ).not.toBeNull();
          expect(view.textContent).not.toContain("The browser remembers this conversation.");
          expect(view.textContent).not.toContain("Original reply preview");
          expect(view.textContent).not.toContain("A newer turn is present on the Gateway.");
        };
        expectWithheld();
        pane.connectionGeneration += 1;
        Object.assign(context.gateway.snapshot, { client, phase: "connected" });
        Object.assign(pane.state, {
          client,
          connected: true,
          connectionEpoch: pane.connectionGeneration,
        });
        const pending = resumePendingChatHistoryLoad(pane.state);
        expect(request).toHaveBeenCalledExactlyOnceWith(
          "chat.startup",
          expect.objectContaining({ sessionKey }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        expect(request.mock.calls[0]?.[1]).not.toHaveProperty("cursor");
        renderChatInto(view, props());
        expectWithheld();
        response.resolve({
          messages: currentMessages,
          sessionId: snapshot.sessionId,
          hasMore: false,
          deltaCursor: "warm-reload-next-cursor",
          sessionInfo,
        });
        await pending;
        expect(getAcceptedChatHistorySession(pane.state)).toEqual(sessionInfo);
        expect(pane.state.chatMessages).toEqual(currentMessages);
        renderChatInto(view, props());
        const expectCurrent = () => {
          expect(view.querySelector(".chat-thread")?.hasAttribute("inert")).toBe(false);
          expect(view.querySelector(".chat-thread-inner")).not.toBeNull();
          if (empty) {
            expect(view.querySelector(".agent-chat__empty")?.textContent).toBe("No messages yet");
            expect(view.querySelector(".chat-bubble")).toBeNull();
          } else {
            expect(view.textContent).toContain("The browser remembers this conversation.");
            expect(view.textContent).toContain("A newer turn is present on the Gateway.");
          }
          if (priorProjection) {
            expect(view.querySelector(".chat-reply-attribution__excerpt")?.textContent).toContain(
              "Original reply preview",
            );
          }
        };
        await waitForSolid(expectCurrent);
        await loadChatHistory(pane.state, { startup: true, deferBranches: true });
        expect(request).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenLastCalledWith(
          "chat.startup",
          expect.objectContaining({ sessionKey, cursor: "warm-reload-next-cursor" }),
          { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
        );
        expect(getAcceptedChatHistorySession(pane.state)).toEqual(sessionInfo);
        expect(pane.state.chatMessages).toEqual(currentMessages);
        renderChatInto(view, props());
        expectCurrent();
      } finally {
        if (container) {
          disposeChatView(container);
        }
        resetChatViewState();
        pane.disconnectedCallback();
        pane.context.sessions.dispose();
        await store.flush();
        await clearStoredChatSnapshots();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );
});
