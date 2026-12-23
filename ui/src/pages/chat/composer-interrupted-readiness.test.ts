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

it.each([
  "same",
  "newer edit",
  "different owner",
  "retired",
  "private",
  "different route",
] as const)(
  "rechecks draft ownership after disconnect during recovery initialization: %s",
  async (mode) => {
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
    const source = state.sessionKey;
    try {
      state.connected = false;
      owner.start();
      await owner.restoring;
      const original = owner.durableScope!;
      expect(original).toMatchObject({ recoveryScope: "account-a" });
      state.connected = true;
      expect(owner.durableScope).toBeNull();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      state.handleChatDraftChange("early edit");
      const revision = owner.draftRevision;
      state.connected = false;
      expect(owner.durableScope).toEqual(original);
      vi.advanceTimersByTime(200);
      vi.useRealTimers();
      expect(loadChatComposerState(state, source).snapshot).toBeNull();
      expect(await drafts.readDurableComposerDraft(original)).toMatchObject({
        status: "not-found",
      });
      expect(write).not.toHaveBeenCalled();
      state.connected = true;
      if (mode === "newer edit") {
        state.handleChatDraftChange("later edit");
        expect(owner.draftRevision).toBeGreaterThan(revision);
      } else if (mode === "different owner") {
        account.mockReturnValue("account-b");
      } else if (mode === "retired") {
        client.retireOfflineRecoveryScope();
      } else if (mode === "private") {
        state.selectedChatSessionIncognito = true;
      } else if (mode === "different route") {
        state.sessionKey = "agent:main:replacement";
        state.chatMessage = "";
        owner.restore();
      }
      ready.mockReturnValue(true);
      owner.persistChangedState();
      await owner.restoring;
      const target = owner.durableScope;
      if (mode === "same" || mode === "newer edit") {
        const text = mode === "same" ? "early edit" : "later edit";
        expect(target).toEqual(original);
        await expect
          .poll(async () => {
            const saved = await drafts.readDurableComposerDraft(original);
            return {
              tab: loadChatComposerState(state, source).snapshot?.draft === text,
              durable: saved.status === "found" && saved.draft.text === text,
            };
          })
          .toEqual({ tab: true, durable: true });
        expect(owner.presentationOwner).toMatchObject({ recoveryScope: "account-a", client });
        if (mode === "same") {
          expect(owner.draftRevision).toBe(revision);
        }
        expect(loadChatComposerState(state, source)).toMatchObject({
          snapshot: { draft: text },
          revisions: { committed: owner.draftRevision },
        });
        await expect
          .poll(() => drafts.readDurableComposerDraft(original))
          .toMatchObject({ status: "found", draft: { text, revision: owner.draftRevision } });
        expect(write).toHaveBeenCalledTimes(1);
        owner.stop();
        state.chatMessage = "";
        expect(owner.restore()).toBe(true);
        expect(state.chatMessage).toBe(text);
        owner.start();
        await owner.restoring;
        expect(owner.durableScope).toEqual(original);
        expect(pane.chatState.composerDraft.read().draft).toBe(text);
      } else {
        if (mode === "private" || mode === "retired") {
          expect(target).toBeNull();
        } else {
          expect(target).not.toEqual(original);
          expect(target?.recoveryScope).toBe(
            mode === "different owner" ? "account-b" : "account-a",
          );
          expect(state.chatMessage).toBe("");
          expect(await drafts.readDurableComposerDraft(target!)).toMatchObject({
            status: "not-found",
          });
        }
        expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "").toBe("");
        expect(await drafts.readDurableComposerDraft(original)).toMatchObject({
          status: "not-found",
        });
        expect(write.mock.calls.some(([, draft]) => draft.text === "early edit")).toBe(false);
      }
    } finally {
      vi.useRealTimers();
      owner.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);

it.each([
  ["start", "account-a"],
  ["start", "account-b"],
  ["update", "account-a"],
  ["update", "account-b"],
] as const)(
  "holds the first offline edit after observing unverified %s until %s is verified",
  async (observation, verified) => {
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
      const original = owner.durableScope!;
      if (observation === "update") {
        owner.start();
        await owner.restoring;
      }
      state.connected = true;
      if (observation === "start") {
        owner.start();
      } else {
        owner.persistChangedState();
      }
      await owner.restoring;
      state.connected = false;
      state.handleChatDraftChange("first edit after interruption");
      owner.persistNow();
      expect(loadChatComposerState(state, state.sessionKey).snapshot).toBeNull();
      expect(await drafts.readDurableComposerDraft(original)).toMatchObject({
        status: "not-found",
      });
      expect(write).not.toHaveBeenCalled();
      account.mockReturnValue(verified);
      ready.mockReturnValue(true);
      state.connected = true;
      owner.persistChangedState();
      await owner.restoring;
      if (observation === "start" || verified === "account-a") {
        const target = owner.durableScope!;
        expect(target.recoveryScope).toBe(verified);
        await expect
          .poll(() => drafts.readDurableComposerDraft(target))
          .toMatchObject({
            status: "found",
            draft: { text: "first edit after interruption" },
          });
        expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft).toBe(
          "first edit after interruption",
        );
        if (verified !== "account-a") {
          expect(await drafts.readDurableComposerDraft(original)).toMatchObject({
            status: "not-found",
          });
        }
      } else {
        expect(state.chatMessage).toBe("");
        expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft ?? "").toBe("");
        expect(await drafts.readDurableComposerDraft(original)).toMatchObject({
          status: "not-found",
        });
        expect(write).not.toHaveBeenCalled();
      }
    } finally {
      owner.stop();
      document.documentElement.style.cssText = htmlStyle;
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);
