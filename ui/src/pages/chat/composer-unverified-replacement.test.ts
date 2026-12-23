/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { restoreMocksAndGlobals } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";

afterEach(restoreMocksAndGlobals);

it("does not write a replacement client's unresolved edit to the former account", async () => {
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
    state.connected = false;
    owner.start();
    await owner.restoring;
    const oldScope = owner.durableScope!;
    Object.assign(state, { client: bClient, connected: true });
    state.handleChatDraftChange("new client unverified edit");
    owner.persistNow();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    const old = await drafts.readDurableComposerDraft(oldScope);
    const earlyWrites = write.mock.calls.map(([scope, draft]) => ({
      owner: scope.recoveryScope,
      text: draft.text,
    }));
    bReady.mockReturnValue(true);
    owner.persistChangedState();
    await owner.restoring;
    expect({ old, earlyWrites }).toEqual({
      old: expect.objectContaining({ status: "not-found" }),
      earlyWrites: [],
    });
    expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "").toBe("");
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});

it("does not clear a prior account's saved draft by entering private mode while unverified", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({ models: [] }));
  vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-a");
  vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = true;
    owner.start();
    await owner.restoring;
    state.handleChatDraftChange("prior saved draft");
    owner.persistNow();
    const a = owner.durableScope!;
    await expect
      .poll(() => drafts.readDurableComposerDraft(a))
      .toMatchObject({ status: "found", draft: { text: "prior saved draft" } });
    const tabKey = storageTargetForComposer(state).key;
    const tab = sessionStorage.getItem(tabKey);
    expect(tab).toContain("prior saved draft");
    ready.mockReturnValue(false);
    state.handleChatDraftChange("unverified draft");
    state.connected = false;
    state.selectedChatSessionIncognito = true;
    owner.persistChangedState();
    await owner.restoring;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    const saved = await drafts.readDurableComposerDraft(a);
    expect({ saved, tab: sessionStorage.getItem(tabKey) }).toMatchObject({
      saved: { status: "found", draft: { text: "prior saved draft" } },
      tab,
    });
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});

it("cleans both verified destination stores when an unresolved owner is replaced by Incognito", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const write = vi.spyOn(drafts, "writeDurableComposerDraft");
  const client = createTestGatewayClient(async () => ({ models: [] }));
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-b");
  const hint = vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-b");
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = true;
    owner.start();
    await owner.restoring;
    state.handleChatDraftChange("destination saved before Incognito metadata");
    owner.persistNow();
    const destination = owner.durableScope!;
    const tabKey = storageTargetForComposer(state).key;
    await expect
      .poll(() => drafts.readDurableComposerDraft(destination))
      .toMatchObject({
        status: "found",
        draft: { text: "destination saved before Incognito metadata" },
      });
    expect(sessionStorage.getItem(tabKey)).toContain("destination saved before Incognito metadata");
    account.mockReturnValue("account-a");
    hint.mockReturnValue("account-a");
    owner.persistChangedState();
    await owner.restoring;
    expect(state.chatMessage).toBe("");
    ready.mockReturnValue(false);
    state.handleChatDraftChange("unverified account-a text");
    account.mockReturnValue("account-b");
    hint.mockReturnValue("account-b");
    ready.mockReturnValue(true);
    state.selectedChatSessionIncognito = true;
    owner.persistChangedState();
    await owner.restoring;
    expect(state.chatMessage).toBe("");
    expect(sessionStorage.getItem(tabKey) ?? "").not.toContain(
      "destination saved before Incognito metadata",
    );
    await expect
      .poll(() => drafts.readDurableComposerDraft(destination))
      .toMatchObject({
        status: "not-found",
      });
    expect(write.mock.calls.some(([, draft]) => draft.text === "unverified account-a text")).toBe(
      false,
    );
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
