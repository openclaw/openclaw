/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import * as draftReads from "../../lib/chat/composer-draft-store.ts";
import {
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { restoreMocksAndGlobals } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { clearSubmittedComposerState } from "./chat-send-composer.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";

afterEach(restoreMocksAndGlobals);
it.each(["switch", "send", "submit"] as const)(
  "baseline verified draft stays out of the composer after %s, even with a late read",
  async (action) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const database = new IDBFactory();
    vi.stubGlobal("indexedDB", database);
    const request = makeRequestMock({
      "chat.history": { messages: [], sessionId: "current" },
      "chat.send": ({ idempotencyKey }: { idempotencyKey: string }) => ({
        status: "started",
        runId: idempotencyKey,
        messageSeq: 1,
      }),
    });
    const client = createTestGatewayClient(request);
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue(client.recoveryScope);
    const htmlStyle = document.documentElement.style.cssText;
    const { pane, state } = createTestChatPane({ client });
    const persistence = pane.chatState.composerPersistence;
    const release = Promise.withResolvers<void>();
    try {
      state.connected = false;
      persistence.start();
      await persistence.restoring;
      const source = state.sessionKey;
      const scope = persistence.durableScope!;
      expect(scope).toMatchObject({ recoveryScope: client.recoveryScope });
      state.connected = true;
      ready.mockReturnValue(true);
      persistence.persistChangedState();
      await persistence.restoring;
      const text = "Only in the original conversation";
      state.handleChatDraftChange(text);
      expect(pane.chatState.composerDraft.read().draft).toBe(text);
      expect(persistence.durableScope).toEqual(scope);
      if (action === "send") {
        persistence.persistNow();
      }
      ready.mockReturnValue(true);
      persistence.persistChangedState();
      expect(loadChatComposerState(state, source).snapshot?.draft).toBe(text);
      await expect
        .poll(() => drafts.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { text },
        });
      if (action === "submit") {
        await loadChatHistory(state, { deferBranches: true });
      }
      persistence.stop();
      state.chatMessage = "";
      expect(persistence.restore()).toBe(true);
      expect(state.chatMessage).toBe(text);
      const readInitial = draftReads.readInitialChatDraft;
      const captured = Promise.withResolvers<Awaited<ReturnType<typeof readInitial>>>();
      vi.spyOn(draftReads, "readInitialChatDraft").mockImplementationOnce(async (key) => {
        const saved = await readInitial(key);
        captured.resolve(saved);
        await release.promise;
        return saved;
      });
      persistence.start();
      const pending = persistence.restoring;
      expect(await captured.promise).toMatchObject({ status: "found", draft: { text } });
      if (action === "switch") {
        state.sessionKey = "agent:main:other";
        state.chatMessage = "";
        expect(persistence.restore()).toBe(false);
        persistence.start();
      } else {
        if (action === "submit") {
          await state.handleSendChat();
          expect(requestCalls(request, "chat.send").map(([, payload]) => payload)).toEqual([
            expect.objectContaining({ sessionKey: source, message: text }),
          ]);
          expect(state.chatRunId).toBeTruthy();
        } else {
          const cleared = clearSubmittedComposerState(state, text, [], undefined, null);
          expect(cleared.previousDraft).toBe(text);
        }
        await expect
          .poll(() => drafts.readDurableComposerDraft(scope))
          .toMatchObject({
            status: "not-found",
          });
      }
      expect(state.chatMessage).toBe("");
      release.resolve();
      await pending;
      await persistence.restoring;
      expect(state.chatMessage).toBe("");
      persistence.stop();
      persistence.restore();
      persistence.start();
      await persistence.restoring;
      expect(state.chatMessage).toBe("");
      if (action === "submit") {
        expect(requestCalls(request, "chat.send")).toHaveLength(1);
        expect(pane.chatState.composerDraft.read().draft).toBe("");
      }
      if (action === "switch") {
        expect(loadChatComposerState(state, source).snapshot?.draft).toBe(text);
        expect(await drafts.readDurableComposerDraft(scope)).toMatchObject({
          status: "found",
          draft: { text },
        });
      }
    } finally {
      release.resolve();
      persistence.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);
