/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { restoreMocksAndGlobals } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";

afterEach(restoreMocksAndGlobals);

it.each(["same route", "new route", "changed hint"] as const)(
  "retains an unverified edit through an offline reconciliation: %s",
  async (mode) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const database = new IDBFactory();
    vi.stubGlobal("indexedDB", database);
    const write = vi.spyOn(drafts, "writeDurableComposerDraft");
    const client = createTestGatewayClient(async () => ({ models: [] }));
    vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-a");
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    const hint = vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
    const htmlStyle = document.documentElement.style.cssText;
    const { pane, state } = createTestChatPane({ client });
    const owner = pane.chatState.composerPersistence;
    try {
      state.connected = false;
      owner.start();
      await owner.restoring;
      state.connected = true;
      state.handleChatDraftChange("unverified original");
      state.connected = false;
      if (mode === "new route") {
        state.sessionKey = "agent:main:replacement";
        state.chatMessage = "";
        owner.restore();
        state.handleChatDraftChange("replacement edit");
      }
      if (mode === "changed hint") {
        hint.mockReturnValue("account-b");
      }
      expect(owner.persistForRouteSwitchResult()).toEqual({ status: "conflict" });
      owner.persistChangedState();
      await owner.restoring;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(write).not.toHaveBeenCalled();
      expect(loadChatComposerState(state, state.sessionKey).snapshot).toBeNull();
      expect(owner.presentationOwner?.recoveryScope ?? "").not.toBe("account-b");
      hint.mockReturnValue("account-a");
      state.connected = true;
      ready.mockReturnValue(true);
      owner.persistChangedState();
      await owner.restoring;
      const text = mode === "new route" ? "replacement edit" : "unverified original";
      const scope = owner.durableScope!;
      await expect
        .poll(() => loadChatComposerState(state, state.sessionKey).snapshot?.draft)
        .toBe(text);
      await expect
        .poll(() => drafts.readDurableComposerDraft(scope))
        .toMatchObject({ status: "found", draft: { text } });
    } finally {
      owner.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);
