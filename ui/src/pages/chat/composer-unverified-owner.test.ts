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

it.each(["account-a", "account-b"] as const)(
  "does not write a superseding unverified offline edit under a stale hint before verifying %s",
  async (verified) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const database = new IDBFactory();
    vi.stubGlobal("indexedDB", database);
    const write = vi.spyOn(drafts, "writeDurableComposerDraft");
    const client = createTestGatewayClient(async () => ({ models: [] }));
    const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-a");
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
    const htmlStyle = document.documentElement.style.cssText;
    const { pane, state } = createTestChatPane({ client });
    const owner = pane.chatState.composerPersistence;
    const session = state.sessionKey;
    try {
      state.connected = false;
      owner.start();
      await owner.restoring;
      const a = owner.durableScope!;
      state.connected = true;
      state.handleChatDraftChange("first unverified edit");
      state.connected = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.advanceTimersByTime(200);
      state.handleChatDraftChange("superseding unverified edit");
      vi.advanceTimersByTime(200);
      vi.useRealTimers();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      const tabBefore = loadChatComposerState(state, session).snapshot?.draft ?? "";
      const durableBefore = await drafts.readDurableComposerDraft(a);
      const earlyWrites = write.mock.calls.map(([scope, draft]) => ({
        owner: scope.recoveryScope,
        text: draft.text,
      }));
      account.mockReturnValue(verified);
      state.connected = true;
      ready.mockReturnValue(true);
      owner.persistChangedState();
      await owner.restoring;
      const target = owner.durableScope!;
      if (verified === "account-a") {
        await expect
          .poll(() => loadChatComposerState(state, session).snapshot?.draft)
          .toBe("superseding unverified edit");
        await expect
          .poll(() => drafts.readDurableComposerDraft(a))
          .toMatchObject({ status: "found", draft: { text: "superseding unverified edit" } });
      } else {
        expect(state.chatMessage).toBe("");
        expect(loadChatComposerState(state, session).snapshot?.draft ?? "").toBe("");
        expect(await drafts.readDurableComposerDraft(target)).toMatchObject({
          status: "not-found",
        });
      }
      expect({ tabBefore, durableBefore, earlyWrites }).toEqual({
        tabBefore: "",
        durableBefore: expect.objectContaining({ status: "not-found" }),
        earlyWrites: [],
      });
    } finally {
      vi.useRealTimers();
      owner.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);

it("saves a cold edit to both stores only after the first owner is verified", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({ models: [] }));
  vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-a");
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
    await expect
      .poll(() => drafts.readDurableComposerDraft(scope))
      .toMatchObject({ status: "found", draft: { text: "cold early edit" } });
    const tab = loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "";
    expect(tab).toBe("cold early edit");
    expect(owner.presentationOwner).toMatchObject({ recoveryScope: "account-a", client });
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
