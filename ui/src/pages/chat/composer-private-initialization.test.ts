/* @vitest-environment jsdom */
import { setImmediate as settle } from "node:timers/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { restoreMocksAndGlobals } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";

afterEach(restoreMocksAndGlobals);
function fixture() {
  const style = document.documentElement.style.cssText;
  onTestFinished(() => {
    document.documentElement.style.cssText = style;
  });
  vi.stubGlobal("sessionStorage", createStorageMock());
  vi.spyOn(drafts, "prepareDurableComposerRecovery").mockResolvedValue({
    status: "ready",
    entries: [],
  });
  vi.spyOn(drafts, "readDurableComposerDraft").mockResolvedValue({
    status: "not-found",
    revision: 0,
  });
  const writes = vi
    .spyOn(drafts, "writeDurableComposerDraft")
    .mockResolvedValue({ status: "persisted" });
  const retire = vi
    .spyOn(drafts, "retireDurableComposerDraft")
    .mockResolvedValue({ status: "persisted" });
  const client = createTestGatewayClient(async () => ({ models: [] }));
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("account-a");
  const hint = vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  const { pane, state } = createTestChatPane({ client });
  const context = pane.context;
  Object.assign(pane, { paneId: "p1", stagedAttachmentGatewayOwner: client });
  state.settings = { ...state.settings, gatewayUrl: context.gateway.connection.gatewayUrl };
  const persistence = pane.chatState.composerPersistence;
  const verify = (name: string) => {
    account.mockReturnValue(name);
    hint.mockReturnValue(name);
    ready.mockReturnValue(true);
    state.connected = true;
    context.gateway.snapshot.hello = {
      type: "hello-ok",
      protocol: 1,
      auth: { role: "operator", scopes: [], recoveryScope: name },
    };
  };
  return {
    state,
    pane,
    client,
    context,
    ready,
    hint,
    account,
    verify,
    persistence,
    writes,
    retire,
  };
}

it.each(["account-a", "account-b", "B hello before edit"])(
  "private composer follows the verified owner after reconnect: %s",
  async (verified) => {
    const { pane, state, ready, verify, persistence, writes } = fixture();
    verify("account-a");
    state.selectedChatSessionIncognito = true;
    persistence.start();
    await persistence.restoring;
    state.handleChatDraftChange("A private");
    persistence.persistNow();
    expect(pane.chatState.composerDraft.read().draft).toBe("A private");
    if (verified === "B hello before edit") {
      verify("account-b");
    }
    ready.mockReturnValue(false);
    state.handleChatDraftChange("A private pending");
    expect(pane.chatState.composerDraft.read().draft).toBe("A private pending");
    verify(verified === "B hello before edit" ? "account-b" : verified);
    persistence.persistChangedState();
    await persistence.restoring;
    await settle();
    expect(writes).not.toHaveBeenCalled();
    const expected = verified === "account-a" ? "A private pending" : "";
    expect({
      state: state.chatMessage,
      presentation: pane.chatState.composerDraft.read().draft,
    }).toEqual({ state: expected, presentation: expected });
  },
);

it.each(["restore", "start", "verified cleanup"])(
  "private lifecycle preserves A's stored tab input until verification: %s",
  async (action) => {
    const { state, ready, verify, persistence } = fixture();
    verify("account-a");
    persistence.start();
    await persistence.restoring;
    state.handleChatDraftChange("A saved before reconnect");
    persistence.persistNow();
    await settle();
    const key = storageTargetForComposer(state).key;
    const saved = sessionStorage.getItem(key);
    expect(saved).toContain("A saved before reconnect");
    ready.mockReturnValue(false);
    state.handleChatDraftChange("unverified edit");
    state.connected = false;
    state.selectedChatSessionIncognito = true;
    expect(storageTargetForComposer(state).key).toBe(key);
    if (action === "verified cleanup") {
      verify("account-a");
    }
    if (action === "start") {
      persistence.stop();
      expect(sessionStorage.getItem(key)).toBe(saved);
      persistence.start();
    } else {
      persistence.restore({ preserveCurrent: true });
    }
    const observed = sessionStorage.getItem(key);
    if (action === "verified cleanup") {
      expect(observed ?? "").not.toContain("A saved before reconnect");
      return;
    }
    verify("account-b");
    persistence.persistChangedState();
    await persistence.restoring;
    expect({ beforeProof: observed, afterProof: sessionStorage.getItem(key) }).toEqual({
      beforeProof: saved,
      afterProof: saved,
    });
  },
);

it.each([false, true])(
  "keeps a retained cold private draft with its first verified account (observed reconnect=%s)",
  async (observed) => {
    const { state, pane, ready, account, hint, verify, persistence, writes } = fixture();
    account.mockReturnValue("");
    hint.mockReturnValue(undefined);
    ready.mockReturnValue(false);
    state.connected = true;
    state.selectedChatSessionIncognito = true;
    persistence.start();
    state.handleChatDraftChange("private account-a input");
    verify("account-a");
    persistence.persistChangedState();
    await persistence.restoring;
    expect(state.chatMessage).toBe("private account-a input");
    if (observed) {
      ready.mockReturnValue(false);
      persistence.persistChangedState();
    }
    verify("account-b");
    persistence.persistChangedState();
    await persistence.restoring;
    await settle();
    expect(state.chatMessage).toBe("");
    expect(pane.chatState.composerDraft.read().draft).toBe("");
    expect(writes).not.toHaveBeenCalled();
  },
);

it.each(["restore", "start", "persist"] as const)(
  "defers private storage cleanup without an earlier unverified edit: %s",
  async (action) => {
    const { state, ready, verify, persistence } = fixture();
    try {
      verify("account-a");
      persistence.start();
      await persistence.restoring;
      state.handleChatDraftChange("account-a stored before private metadata");
      persistence.persistNow();
      await settle();
      const key = storageTargetForComposer(state).key;
      const stored = sessionStorage.getItem(key);
      expect(stored).toContain("account-a stored before private metadata");
      ready.mockReturnValue(false);
      state.connected = false;
      state.selectedChatSessionIncognito = true;
      if (action === "restore") {
        persistence.restore({ preserveCurrent: true });
      } else if (action === "start") {
        persistence.start();
      } else {
        persistence.persistChangedState();
      }
      await settle();
      expect(sessionStorage.getItem(key)).toBe(stored);
      verify("account-b");
      persistence.persistChangedState();
      await persistence.restoring;
      expect(sessionStorage.getItem(key)).toBe(stored);
      expect(state.chatMessage).toBe("");
    } finally {
      persistence.stop();
    }
  },
);
