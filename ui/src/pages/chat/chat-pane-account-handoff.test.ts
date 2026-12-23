/* @vitest-environment jsdom */
import { setImmediate as settle } from "node:timers/promises";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import * as drafts from "../../lib/chat/composer-draft-store.runtime.ts";
import * as draftReads from "../../lib/chat/composer-draft-store.ts";
import {
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { restorePaneStagedAttachments } from "./chat-pane-attachment-handoff.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { clearSubmittedComposerState } from "./chat-send-composer.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";

useMockCleanup({ unstubGlobals: true });
it("keeps A offline input with A when a same-client B hello replaces the pane before recovery settles", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  vi.spyOn(drafts, "prepareDurableComposerRecovery").mockResolvedValue({
    status: "ready",
    entries: [],
  });
  vi.spyOn(drafts, "readDurableComposerDraft").mockResolvedValue({
    status: "not-found",
    revision: 0,
  });
  const write = vi
    .spyOn(drafts, "writeDurableComposerDraft")
    .mockResolvedValue({ status: "persisted" });
  let account = "account-a";
  let ready = false;
  const client = createTestGatewayClient(async () => ({}));
  vi.spyOn(client, "recoveryScope", "get").mockImplementation(() => account);
  vi.spyOn(client, "offlineRecoveryScope", "get").mockImplementation(() => account);
  vi.spyOn(client, "recoveryScopeReady", "get").mockImplementation(() => ready);
  const { pane, state } = createTestChatPane({ client });
  const context = pane.context;
  Object.assign(pane, { paneId: "p1", stagedAttachmentGatewayOwner: client });
  Object.assign(state, {
    settings: context.gateway.connection,
    chatMessage: "A offline draft",
    selectedChatSessionIncognito: false,
    connected: false,
  });
  pane.chatState.attach(state);
  const persistence = pane.chatState.composerPersistence;
  persistence.start();
  await settle();
  ready = true;
  state.connected = true;
  persistence.persistChangedState();
  ready = false;
  state.connected = false;
  expect(
    admitStoredChatComposerQueueItemResult(
      state,
      captureChatOutboxAdmission(state, state.sessionKey),
      { id: "a-queue", text: "A queued work", createdAt: 1 },
    ),
  ).toBe("admitted");
  const attachment: ChatAttachment = {
    id: "a-attachment",
    mimeType: "text/plain",
    dataUrl: "data:text/plain;base64,QQ==",
    fileName: "a-only.txt",
  };
  state.chatMessage = "A newer private draft";
  state.chatAttachments = [attachment];
  persistence.schedule();
  persistence.persistNow();
  await settle();
  const original = loadChatComposerState(state, state.sessionKey).snapshot;
  expect(original?.draft).toBe("A newer private draft");
  account = "account-b";
  context.gateway.snapshot.hello = {
    type: "hello-ok",
    protocol: 1,
    auth: { role: "operator", scopes: [], recoveryScope: account },
  };
  pane.disconnectedCallback();
  ready = true;
  const destination = {
    ...state,
    client,
    connected: true,
    chatMessage: "",
    chatAttachments: [] as ChatAttachment[],
    chatQueue: [],
  };
  restorePaneStagedAttachments(context, "p1", destination, client);
  const b = new ChatComposerPersistence(() => destination);
  b.start();
  b.persistChangedState();
  await settle();
  expect(destination).toMatchObject({ chatMessage: "", chatAttachments: [] });
  expect(loadChatComposerState(destination, destination.sessionKey).snapshot?.draft ?? "").toBe("");
  expect(
    write.mock.calls
      .filter(([scope]) => scope.recoveryScope === "account-b")
      .some(([, draft]) => draft.text.includes("A newer") || draft.attachments.length),
  ).toBe(false);
  account = "account-a";
  expect(loadChatComposerState(destination, destination.sessionKey).snapshot).toMatchObject({
    draft: "A newer private draft",
    queue: [{ id: "a-queue" }],
  });
  expect(
    write.mock.calls.some(
      ([scope, draft]) =>
        scope.recoveryScope === "account-a" &&
        draft.text === "A newer private draft" &&
        draft.attachments.length === 1,
    ),
  ).toBe(true);
  b.stop();
});

it.each(["switch", "send", "submit"] as const)(
  "keeps a restored pre-init edit out of the composer after %s, even with a late read",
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
      const text = "Only in the original conversation";
      state.handleChatDraftChange(text);
      expect(pane.chatState.composerDraft.read().draft).toBe(text);
      expect(persistence.durableScope).toBeNull();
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
      await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
    }
  },
);

it("saves an edit typed after a verified connection drops", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({}));
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  vi.spyOn(client, "offlineRecoveryScope", "get").mockReturnValue(client.recoveryScope);
  const { pane, state } = createTestChatPane({ client });
  const persistence = pane.chatState.composerPersistence;
  try {
    pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, client, phase: "connected" });
    persistence.start();
    await persistence.restoring;
    const scope = persistence.durableScope!;
    ready.mockReturnValue(false);
    pane.applyGatewaySnapshot({ ...pane.context.gateway.snapshot, client, phase: "reconnecting" });
    state.handleChatDraftChange("typed while offline");
    persistence.persistNow();
    expect(loadChatComposerState(state, state.sessionKey).snapshot?.draft).toBe(
      "typed while offline",
    );
    await expect
      .poll(() => drafts.readDurableComposerDraft(scope))
      .toMatchObject({ status: "found", draft: { text: "typed while offline" } });
  } finally {
    persistence.stop();
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});

it("keeps a sent draft cleared after a replacement client reconnects", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const database = new IDBFactory();
  vi.stubGlobal("indexedDB", database);
  const client = createTestGatewayClient(async () => ({}));
  const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(true);
  const replacement = createTestGatewayClient(() => new Promise(() => {}));
  const replacementReady = vi
    .spyOn(replacement, "recoveryScopeReady", "get")
    .mockReturnValue(false);
  for (const candidate of [client, replacement]) {
    vi.spyOn(candidate, "recoveryScope", "get").mockReturnValue("account-a");
    vi.spyOn(candidate, "offlineRecoveryScope", "get").mockReturnValue("account-a");
  }
  const { pane, state } = createTestChatPane({ client });
  const persistence = pane.chatState.composerPersistence;
  const { snapshot } = pane.context.gateway;
  try {
    pane.applyGatewaySnapshot({ ...snapshot, client, phase: "connected" });
    persistence.start();
    await persistence.restoring;
    const scope = persistence.durableScope!;
    state.handleChatDraftChange("already sent");
    persistence.persistNow();
    await expect
      .poll(() => drafts.readDurableComposerDraft(scope))
      .toMatchObject({ status: "found", draft: { text: "already sent" } });
    ready.mockReturnValue(false);
    pane.applyGatewaySnapshot({ ...snapshot, client: replacement, phase: "reconnecting" });
    state.handleChatDraftChange("");
    persistence.persistNow();
    replacementReady.mockReturnValue(true);
    pane.applyGatewaySnapshot({ ...snapshot, client: replacement, phase: "connected" });
    persistence.persistChangedState();
    await persistence.restoring;
    expect(state.chatMessage).toBe("");
    await expect
      .poll(() => drafts.readDurableComposerDraft(scope))
      .toMatchObject({ status: "not-found" });
  } finally {
    persistence.stop();
    await requestResult(database.deleteDatabase((await openControlUiDatabase()).name));
  }
});
