/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";

useMockCleanup({ unstubGlobals: true });

it("binds a cold edit only to the first verified account, not the offline hint", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({}));
  vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-b");
  vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = true;
    owner.start();
    await owner.restoring;
    expect(owner.durableScope).toBeNull();
    state.handleChatDraftChange("cold early edit");
    ready.mockReturnValue(true);
    owner.persistChangedState();
    await owner.restoring;
    const scope = owner.durableScope!;
    expect(scope.recoveryScope).toBe("account-b");
    expect(
      await drafts.readDurableComposerDraft({ ...scope, recoveryScope: "account-a" }),
    ).toMatchObject({ status: "not-found" });
    await expect
      .poll(() => drafts.readDurableComposerDraft(scope))
      .toMatchObject({ status: "found", draft: { text: "cold early edit" } });
    const tab = loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "";
    expect(tab).toBe("cold early edit");
    expect(owner.presentationOwner).toMatchObject({ recoveryScope: "account-b", client });
    owner.stop();
    state.chatMessage = "";
    expect(owner.restore()).toBe(true);
    expect(state.chatMessage).toBe("cold early edit");
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
