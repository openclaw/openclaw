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

it("does not use a stale offline owner after an unverified edit and route replacement", async () => {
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
  try {
    state.connected = false;
    owner.start();
    await owner.restoring;
    state.connected = true;
    state.handleChatDraftChange("original unverified text");
    state.connected = false;
    state.sessionKey = "agent:main:replacement";
    state.chatMessage = "";
    owner.restore();
    const a = owner.durableScope!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    state.handleChatDraftChange("replacement unverified text");
    vi.advanceTimersByTime(200);
    vi.useRealTimers();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    const tabBefore = loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "";
    const durableBefore = await drafts.readDurableComposerDraft(a);
    const earlyWrites = write.mock.calls.map(([scope, draft]) => ({
      owner: scope.recoveryScope,
      text: draft.text,
    }));
    account.mockReturnValue("account-b");
    state.connected = true;
    ready.mockReturnValue(true);
    owner.persistChangedState();
    await owner.restoring;
    expect({ tabBefore, durableBefore, earlyWrites }).toEqual({
      tabBefore: "",
      durableBefore: expect.objectContaining({ status: "not-found" }),
      earlyWrites: [],
    });
    expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "").toBe("");
    expect(await drafts.readDurableComposerDraft(owner.durableScope!)).toMatchObject({
      status: "not-found",
    });
  } finally {
    vi.useRealTimers();
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
