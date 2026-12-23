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
import { loadChatComposerState, persistChatComposerState } from "./composer-draft-storage.ts";

afterEach(restoreMocksAndGlobals);

it("binds a cold edit only to the first verified account, not the offline hint", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({ models: [] }));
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

it.each([
  ["empty", "account-a"],
  ["empty", "account-b"],
  ["saved", "account-b"],
  ["pending", "account-b"],
] as const)(
  "resolves a cold offline hint with %s input when the first account is %s",
  async (input, verified) => {
    vi.stubGlobal("sessionStorage", createStorageMock());
    const database = new IDBFactory();
    vi.stubGlobal("indexedDB", database);
    const write = vi.spyOn(drafts, "writeDurableComposerDraft");
    const client = createTestGatewayClient(async () => ({ models: [] }));
    const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("");
    vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    const htmlStyle = document.documentElement.style.cssText;
    const { pane, state } = createTestChatPane({ client });
    const owner = pane.chatState.composerPersistence;
    try {
      state.connected = false;
      owner.start();
      await owner.restoring;
      const hinted = owner.durableScope!;
      expect(hinted.recoveryScope).toBe("account-a");
      if (input !== "empty") {
        state.handleChatDraftChange("already owned offline input");
        if (input === "saved") {
          owner.persistNow();
          await expect
            .poll(() => drafts.readDurableComposerDraft(hinted))
            .toMatchObject({
              status: "found",
              draft: { text: "already owned offline input" },
            });
        }
      }
      state.connected = true;
      owner.persistChangedState();
      state.handleChatDraftChange("edit during first initialization");
      account.mockReturnValue(verified);
      ready.mockReturnValue(true);
      owner.persistChangedState();
      await owner.restoring;
      const target = owner.durableScope!;
      expect(target.recoveryScope).toBe(verified);
      if (input === "empty") {
        expect(state.chatMessage).toBe("edit during first initialization");
        expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft).toBe(
          "edit during first initialization",
        );
        await expect
          .poll(() => drafts.readDurableComposerDraft(target))
          .toMatchObject({
            status: "found",
            draft: { text: "edit during first initialization" },
          });
      } else {
        expect(state.chatMessage).toBe("");
        expect(await drafts.readDurableComposerDraft(target)).toMatchObject({
          status: "not-found",
        });
      }
      if (verified !== "account-a") {
        expect(
          write.mock.calls.some(
            ([scope, draft]) =>
              scope.recoveryScope === "account-a" &&
              draft.text === "edit during first initialization",
          ),
        ).toBe(false);
      }
    } finally {
      owner.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);

it("does not invent an empty edit when a cold offline hint resolves to a stored account", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({ models: [] }));
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("");
  vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = false;
    owner.start();
    await owner.restoring;
    const destination = { ...owner.durableScope!, recoveryScope: "account-b" };
    await expect(
      drafts.writeDurableComposerDraft(
        destination,
        { revision: 1, text: "saved account-b draft", attachments: [] },
        { expectedRevision: 0, writeId: "saved-account-b" },
      ),
    ).resolves.toMatchObject({ status: "persisted" });
    state.connected = true;
    owner.persistChangedState();
    account.mockReturnValue("account-b");
    ready.mockReturnValue(true);
    owner.persistChangedState();
    await owner.restoring;
    await expect.poll(() => state.chatMessage).toBe("saved account-b draft");
    expect(await drafts.readDurableComposerDraft(destination)).toMatchObject({
      status: "found",
      draft: { text: "saved account-b draft" },
    });
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});

it("restores the first verified account's tab-only draft without inventing an edit", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({ models: [] }));
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-b");
  vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  const htmlStyle = document.documentElement.style.cssText;
  const { pane, state } = createTestChatPane({ client });
  const owner = pane.chatState.composerPersistence;
  try {
    state.connected = true;
    state.chatMessage = "tab-only account-b draft";
    expect(persistChatComposerState(state)).toBe(true);
    state.chatMessage = "";
    account.mockReturnValue("");
    ready.mockReturnValue(false);
    state.connected = false;
    owner.start();
    await owner.restoring;
    state.connected = true;
    owner.persistChangedState();
    account.mockReturnValue("account-b");
    ready.mockReturnValue(true);
    owner.persistChangedState();
    await owner.restoring;
    expect(state.chatMessage).toBe("tab-only account-b draft");
    expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft).toBe(
      "tab-only account-b draft",
    );
  } finally {
    owner.stop();
    document.documentElement.style.cssText = htmlStyle;
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
