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
it("does not trust a replacement client's offline hint for an unresolved edit", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const write = vi.spyOn(drafts, "writeDurableComposerDraft");
  const aClient = createTestGatewayClient(async () => ({ models: [] }));
  vi.spyOn(aClient, "recoveryScope", "get").mockReturnValue("account-a");
  vi.spyOn(aClient, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  vi.spyOn(aClient, "recoveryScopeReady", "get").mockReturnValue(false);
  const bClient = createTestGatewayClient(async () => ({ models: [] }));
  vi.spyOn(bClient, "recoveryScope", "get").mockReturnValue("account-b");
  vi.spyOn(bClient, "offlineRecoveryScope", "get").mockReturnValue("account-b");
  const bReady = vi.spyOn(bClient, "recoveryScopeReady", "get").mockReturnValue(false);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client: aClient });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = true;
    owner.start();
    await owner.restoring;
    state.handleChatDraftChange("first unresolved edit");
    Object.assign(state, { connected: false, client: bClient });
    state.handleChatDraftChange("replacement unresolved edit");
    owner.persistNow();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    const before = {
      tab: loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "",
      writes: write.mock.calls.map(([scope, draft]) => ({
        owner: scope.recoveryScope,
        text: draft.text,
      })),
    };
    bReady.mockReturnValue(true);
    state.connected = true;
    owner.persistChangedState();
    await owner.restoring;
    expect(before).toEqual({ tab: "", writes: [] });
    const verified = owner.durableScope!;
    expect(verified.recoveryScope).toBe("account-b");
    expect(owner.presentationOwner).toMatchObject({ client: bClient, recoveryScope: "account-b" });
    expect(state.chatMessage).toBe("");
    expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "").toBe("");
    expect(await drafts.readDurableComposerDraft(verified)).toMatchObject({ status: "not-found" });
    expect(
      await drafts.readDurableComposerDraft({ ...verified, recoveryScope: "account-a" }),
    ).toMatchObject({ status: "not-found" });
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
