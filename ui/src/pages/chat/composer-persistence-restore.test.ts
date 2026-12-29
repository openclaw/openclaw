// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as blobDataUrl from "../../lib/blob-data-url.ts";
import { attachmentBlob } from "../../lib/chat/attachment-storage.ts";
import type { ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import {
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  loadChatComposerState as load,
  persistChatComposerState as persist,
} from "./composer-draft-storage.ts";
import { chatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import * as durableComposer from "./durable-composer-persistence.ts";

type ReadResult = Awaited<ReturnType<typeof draftStore.readDurableComposerDraft>>;
type FoundDraft = Extract<ReadResult, { status: "found" }>["draft"];
let write = draftStore.writeDurableComposerDraft;
const retireDraft = () =>
  vi.spyOn(draftStore, "retireDurableComposerDraft").mockResolvedValue({ status: "persisted" });
const draftRead = () => vi.spyOn(draftStore, "readDurableComposerDraft");
const missing: ReadResult = { status: "not-found", revision: 0 };
const foundDraft = (text: string, fields: Partial<FoundDraft> = {}): ReadResult => ({
  status: "found",
  draft: { revision: 1, text, attachments: [], writeId: "stored", ...fields },
});
type State = NonNullable<ReturnType<ConstructorParameters<typeof ChatComposerPersistence>[0]>>;
const cleanups: (() => void)[] = [];
function persistenceFor(state: State, keepOwner = false, release = () => {}) {
  let owner: State | undefined = state;
  const persistence = new ChatComposerPersistence(() => owner);
  cleanups.push(() => {
    owner = keepOwner ? owner : undefined;
    persistence.stop();
    release();
  });
  persistence.start();
  return persistence;
}
function pendingRestore(state: State) {
  const pending = createDeferred<ReadResult>();
  const read = draftRead().mockReturnValue(pending.promise);
  const persistence = persistenceFor(state, false, () => pending.resolve(missing));
  return { pending, read, persistence };
}
function expectWrite(
  scope: unknown,
  draft: Record<string, unknown>,
  options: unknown = expect.anything(),
) {
  expect(write).toHaveBeenCalledWith(scope, expect.objectContaining(draft), options);
}
const ownerScope = expect.objectContaining({ recoveryScope: "test-owner" });
const createState = (overrides: Partial<State> = {}): State => ({
  settings: { gatewayUrl: "ws://gateway.test/control" },
  sessionKey: "agent:main:restore",
  chatMessage: "",
  chatAttachments: [],
  chatQueue: [],
  chatGoalDraftMode: null,
  chatReplyTarget: null,
  client: { recoveryScope: "test-owner", recoveryScopeReady: true },
  connected: true,
  selectedChatSessionIncognito: false,
  ...overrides,
});

const settleStorage = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

beforeEach(() => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  vi.spyOn(draftStore, "prepareDurableComposerRecovery").mockResolvedValue({
    status: "ready",
    entries: [],
  });
  write = vi
    .spyOn(draftStore, "writeDurableComposerDraft")
    .mockResolvedValue({ status: "persisted" });
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      cleanup();
    }
    await settleStorage();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("keeps recovered dictation out of presentation when its draft write fails", async () => {
  draftRead().mockResolvedValue({ ...missing, pendingDictationIds: ["recording"] });
  const state = createState({ settings: { gatewayUrl: "ws://dictation-empty.test/control" } });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  vi.mocked(write).mockResolvedValue({ status: "storage-failed" });
  const recovery = persistence.dictationRecovery("session", () => true)!;
  await expect(
    recovery.commit(
      "recording",
      () => "Keep these words",
      () => true,
    ),
  ).resolves.toBeUndefined();
  expect(state.chatMessage).toBe("");
  expect(await recovery.list()).toEqual(["recording"]);
});

it("keeps the observed writer when draft reconciliation rejects", async () => {
  const state = createState({ chatMessage: "Local draft" });
  expect(persist(state, state.sessionKey, { draftRevision: 50 })).toBe(true);
  draftRead().mockResolvedValue(foundDraft("Older", { revision: 10, writeId: "stored" }));
  vi.mocked(write).mockRejectedValueOnce(new Error("write failed"));
  const persistence = persistenceFor(state);
  await persistence.restoring;
  expect(state.chatError).toBe(chatComposerDraftStorageError());
  const recovery = persistence.dictationRecovery("session", () => true)!;
  const append = (draft: string) => `${draft} spoken`;
  await expect(recovery.commit("recording", append, () => true)).resolves.toBe("saved");
  expect(state.chatMessage).toBe("Local draft spoken");
  expect(vi.mocked(write).mock.calls[1]![2]).toMatchObject({
    expectedRevision: 10,
    expectedWriteId: "stored",
  });
});

it.each([
  { boundary: "gateway", privateSource: false },
  { boundary: "credential", privateSource: false },
  { boundary: "gateway", privateSource: true },
  { boundary: "credential", privateSource: true },
])("captures $boundary ownership (private=$privateSource)", async ({ boundary, privateSource }) => {
  draftRead().mockResolvedValue(missing);
  const retire = retireDraft();
  const state = createState({
    selectedChatSessionIncognito: privateSource,
    chatMessage: "initial",
  });
  const persistence = persistenceFor(state);
  await settleStorage();
  const sourceScope = persistence.durableScope;
  state.chatMessage = "captured";
  persistence.schedule();
  if (boundary === "gateway") {
    state.settings = { gatewayUrl: "ws://destination.test/control" };
  } else {
    state.client = { recoveryScope: "destination-owner", recoveryScopeReady: true };
  }
  state.selectedChatSessionIncognito = !privateSource;
  state.chatMessage = "destination";
  if (privateSource) {
    expect(persist(state)).toBe(true);
  }
  const destinationKey = storageTargetForComposer(state).key;
  const destinationMetadata = sessionStorage.getItem(destinationKey);
  vi.mocked(write).mockClear();
  retire.mockClear();
  persistence.persistNow();
  await settleStorage();
  expect(retire).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(destinationKey)).toBe(destinationMetadata);
  if (privateSource) {
    expect(write).not.toHaveBeenCalled();
    expect(load(state, state.sessionKey).snapshot?.draft).toBe("destination");
  } else {
    expectWrite(sourceScope, { text: "captured" });
  }
  expect(state.chatMessage).toBe("destination");
});

it("retires the durable draft when a write notification reveals Incognito metadata", async () => {
  draftRead().mockResolvedValue(foundDraft("previous"));
  const retire = retireDraft();
  const state = createState();
  const persistence = persistenceFor(state, true);
  await settleStorage();
  const capturedScope = persistence.durableScope;
  expect(capturedScope).not.toBeNull();
  vi.mocked(write).mockClear();
  const unsubscribe = subscribeStoredChatOutboxChanges(() => {
    state.selectedChatSessionIncognito = true;
    persistence.persistChangedState();
  });
  cleanups.push(unsubscribe);
  state.chatMessage = "";
  persistence.schedule();
  persistence.persistNow();
  await settleStorage();
  expect(state).toMatchObject({ selectedChatSessionIncognito: true, chatMessage: "" });
  expect(retire).toHaveBeenCalledWith(capturedScope, expect.any(Number));
  expect(write).not.toHaveBeenCalled();
});

it("saves an edit made while a warm connection is resolving the same recovery scope", async () => {
  draftRead().mockResolvedValue(missing);
  const client = {
    recoveryScope: "test-owner",
    offlineRecoveryScope: "test-owner",
    recoveryScopeReady: false,
  };
  const state = createState({ client, connected: false });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  state.connected = true;
  state.chatMessage = "early edit";
  persistence.schedule();
  expect(write).not.toHaveBeenCalled();
  client.recoveryScopeReady = true;
  persistence.persistChangedState();
  await settleStorage();
  expect(load(state, state.sessionKey).snapshot?.draft).toBe("early edit");
  expectWrite(ownerScope, { text: "early edit" });
  expect(write).toHaveBeenCalledTimes(1);
});

it("does not move an edit across a recovery scope change during initialization", async () => {
  draftRead().mockResolvedValue(missing);
  const client = {
    recoveryScope: "test-owner",
    offlineRecoveryScope: "test-owner",
    recoveryScopeReady: false,
  };
  const state = createState({ client, connected: false });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  state.connected = true;
  state.chatMessage = "private edit";
  persistence.schedule();
  client.recoveryScope = "different-owner";
  client.recoveryScopeReady = true;
  persistence.persistChangedState();
  await persistence.restoring;
  expect(state.chatMessage).toBe("");
  expect(load(state, state.sessionKey).snapshot).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("retires private tab input when a pending snapshot predates the authenticated owner", async () => {
  const retire = retireDraft();
  const client = { recoveryScope: "", recoveryScopeReady: false };
  const state = createState({ connected: false, client, chatMessage: "old private" });
  expect(persist(state)).toBe(false);
  const persistence = persistenceFor(state);
  state.chatMessage = "current private";
  persistence.schedule();
  state.connected = true;
  Object.assign(client, { recoveryScope: "authenticated-owner", recoveryScopeReady: true });
  state.selectedChatSessionIncognito = true;
  persistence.persistChangedState();
  await settleStorage();
  const stored = sessionStorage.getItem(storageTargetForComposer(state).key);
  expect(stored ?? "").not.toContain("old private");
  expect(stored ?? "").not.toContain("current private");
  expect(state.chatMessage).toBe("current private");
  expect(retire).toHaveBeenCalledWith(
    expect.objectContaining({ recoveryScope: "authenticated-owner" }),
    expect.any(Number),
  );
});

it.each([false, true])(
  "restores metadata without replacing pre-auth edits (%s)",
  async (edited) => {
    const goalMode: ChatGoalDraftMode = { action: "start", sessionId: "saved-session" };
    draftRead().mockResolvedValue(foundDraft("saved", { goalMode }));
    const client = {
      recoveryScope: "",
      recoveryScopeReady: false,
      offlineRecoveryScope: "test-owner",
    };
    const state = createState({ connected: false, client, chatMessage: "saved" });
    expect(persist(state, state.sessionKey, { draftRevision: 1 })).toBe(true);
    const persistence = persistenceFor(state);
    if (edited) {
      state.chatMessage = "pre-auth edit";
      persistence.schedule();
    }
    state.connected = true;
    Object.assign(client, { recoveryScope: "test-owner", recoveryScopeReady: true });
    persistence.persistChangedState();
    await settleStorage();
    expect(state).toMatchObject({
      chatMessage: edited ? "pre-auth edit" : "saved",
      chatGoalDraftMode: edited ? null : goalMode,
    });
    if (edited) {
      expectWrite(ownerScope, { text: "pre-auth edit" });
    } else {
      expect(write).not.toHaveBeenCalled();
    }
  },
);

it("reports a failed draft read without consuming the warning for a later failed save", async () => {
  draftRead().mockResolvedValue({ status: "storage-failed" });
  vi.mocked(write).mockResolvedValue({ status: "storage-failed" });
  const state = createState();
  const persistence = persistenceFor(state);
  await settleStorage();
  expect(state.chatError).toContain("Couldn’t access your saved messages.");
  expect(write).not.toHaveBeenCalled();
  state.chatMessage = "Keep my edit";
  persistence.persistNow();
  await settleStorage();
  expect(state.chatError).toContain("Couldn’t save the previous draft.");
  expect(state.chatMessage).toBe("Keep my edit");
});

it("retires pending restoration on stop and restores again after restart", async () => {
  const state = createState();
  const { pending, persistence } = pendingRestore(state);
  await settleStorage();
  persistence.stop();
  pending.resolve(foundDraft("Saved draft"));
  await settleStorage();
  expect(state.chatMessage).toBe("");
  expect(load(state, state.sessionKey).snapshot).toBeNull();

  persistence.start();
  await settleStorage();
  expect(state.chatMessage).toBe("Saved draft");
  expect(load(state, state.sessionKey).snapshot?.draft).toBe("Saved draft");
});

it("captures once per restore admission while pending, settled, reset, and switching scope", async () => {
  const capture = vi.spyOn(durableComposer, "captureDurableChatAttachments");
  const state = createState({ chatMessage: "Saved draft" });
  expect(persist(state, state.sessionKey, { draftRevision: 1 })).toBe(true);
  const { pending, read, persistence } = pendingRestore(state);
  const expectUncaptured = (repeat = 1) => {
    capture.mockClear();
    for (let index = 0; index < repeat; index++) {
      persistence.persistChangedState();
    }
    expect(capture).not.toHaveBeenCalled();
  };
  expect(capture).toHaveBeenCalled();
  expectUncaptured(3);
  await settleStorage();
  pending.resolve(missing);
  await settleStorage();
  expectWrite(
    ownerScope,
    { revision: 1, text: "Saved draft", attachments: [] },
    expect.objectContaining({ expectedRevision: 0 }),
  );
  expectUncaptured(3);
  persistence.restore();
  capture.mockClear();
  persistence.persistChangedState();
  expect(capture).toHaveBeenCalledOnce();
  expectUncaptured();
  await settleStorage();
  state.sessionKey = "agent:main:other";
  persistence.persistChangedState();
  await settleStorage();
  expect(read).toHaveBeenLastCalledWith(
    expect.objectContaining({ scopeKey: expect.stringContaining("agent:main:other") }),
  );
  expectUncaptured();
});

it("retries an intentional clear against the durable revision found after a conflict", async () => {
  const state = createState();
  const { pending, read, persistence } = pendingRestore(state);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const saved = foundDraft("Previous draft", { revision: 1 });
  read.mockResolvedValue(saved);
  vi.mocked(write).mockResolvedValueOnce({ status: "conflict" });

  state.chatMessage = "New draft";
  persistence.schedule();
  state.chatMessage = "";
  persistence.schedule();
  pending.resolve(saved);
  await settleStorage();
  persistence.persistNow();
  await settleStorage();

  expectWrite(ownerScope, { text: "" }, expect.objectContaining({ expectedRevision: 0 }));
  expectWrite(
    ownerScope,
    { text: "", revision: persistence.draftRevision },
    expect.objectContaining({ expectedRevision: 1 }),
  );
});

it("keeps a synchronous reply cancellation when an older stored draft has a higher revision", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  const storedRevision = nextDraftRevision() + 100;
  const previousReply = { messageId: "previous", text: "Previous selection" };
  const state = createState({ chatReplyTarget: previousReply });
  expect(persist(state, state.sessionKey, { draftRevision: 1 })).toBe(true);
  const { pending, persistence } = pendingRestore(state);
  state.chatReplyTarget = null;
  persistence.schedule();
  await settleStorage();
  pending.resolve(
    foundDraft("Older saved draft", {
      revision: storedRevision,
      replyTarget: previousReply,
    }),
  );
  await settleStorage();
  expect(state).toMatchObject({ chatMessage: "", chatReplyTarget: null });
});

it("keeps prompt navigation when the saved draft is rehydrated on handoff", async () => {
  const state = createState();
  const draft = "Ask @Sam tomorrow";
  const mentions = [{ profileId: "sam", start: 4, end: 8 }];
  persist(state, state.sessionKey, { draft, mentions, draftRevision: 1 });
  state.chatInputRecall = {
    sessionKey: state.sessionKey,
    items: ["Earlier prompt"],
    index: 0,
    draft: { chatMessage: draft, chatMentions: mentions },
  };
  state.chatMessage = "Earlier prompt";
  draftRead().mockResolvedValue(foundDraft(draft, { mentions }));
  persistenceFor(state);
  await settleStorage();
  expect(state.chatMessage).toBe("Earlier prompt");
  expect(state.chatInputRecall?.draft.chatMentions).toEqual(mentions);
  expect(write).not.toHaveBeenCalled();
});

it.each([false, true])(
  "restores and publishes a winning durable draft after conflict (pending edit: %s)",
  async (pendingEdit) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stored: ReadResult = missing;
    draftRead().mockImplementation(async () => stored);
    const pendingWrite =
      createDeferred<Awaited<ReturnType<typeof draftStore.writeDurableComposerDraft>>>();
    vi.mocked(write)
      .mockReturnValueOnce(pendingWrite.promise)
      .mockResolvedValue({ status: "conflict" });
    const state = createState();
    const restored = vi.fn();
    const persistence = new ChatComposerPersistence(() => state, restored);
    try {
      persistence.start();
      await settleStorage();
      restored.mockClear();
      state.chatMessage = "First local draft";
      persistence.schedule();
      persistence.persistNow();
      await settleStorage();
      expectWrite(ownerScope, { text: "First local draft" });
      if (pendingEdit) {
        state.chatMessage = "Second local draft";
        persistence.schedule();
      }
      const winner = "@Alex review the notes";
      const mentions = [{ profileId: "alex", start: 0, end: 5 }];
      if (pendingEdit) {
        state.chatInputRecall = {
          sessionKey: state.sessionKey,
          items: [winner],
          index: 0,
          draft: { chatMessage: state.chatMessage },
        };
        state.chatMessage = winner;
      }
      stored = foundDraft(winner, { revision: persistence.draftRevision + 100, mentions });
      pendingWrite.resolve({ status: "conflict" });
      await settleStorage();
      expect(state).toMatchObject({ chatMessage: winner, chatMentions: mentions });
      expect(load(state, state.sessionKey).snapshot).toMatchObject({ draft: winner, mentions });
      if (pendingEdit) {
        expectWrite(ownerScope, { text: "Second local draft" });
      }
      const settledWrites = vi.mocked(write).mock.calls.length;
      vi.runAllTimers();
      await settleStorage();
      expect(write).toHaveBeenCalledTimes(settledWrites);
      expect(state.chatMessage).toBe(winner);
      expect(restored).toHaveBeenCalledOnce();
    } finally {
      persistence.stop();
      pendingWrite.resolve({ status: "conflict" });
      vi.useRealTimers();
    }
  },
);

it("persists empty goal selection and versions cancellation", () => {
  const state = createState({ client: null, connected: false });
  const persistence = new ChatComposerPersistence(() => state);
  persistence.start();
  state.chatGoalDraftMode = { action: "start", sessionId: "session-a" };
  persistence.schedule();
  persistence.persistNow();
  const revision = load(state, state.sessionKey).revisions.latestAttempt;
  const restored = createState({ client: null, connected: false });
  expect(new ChatComposerPersistence(() => restored).restore()).toBe(true);
  expect(restored).toMatchObject({
    chatGoalDraftMode: state.chatGoalDraftMode,
    chatReplyTarget: state.chatReplyTarget,
  });
  state.chatGoalDraftMode = null;
  state.chatReplyTarget = null;
  persistence.schedule();
  persistence.persistNow();
  expect(load(state, state.sessionKey).revisions.latestAttempt).toBeGreaterThan(revision);
  expect(load(state, state.sessionKey).snapshot).toBeNull();
  persistence.stop();
});

it("ignores a Matrix draft read that finishes after switching event ID case", async () => {
  const first = "agent:main:main:thread:$Ab";
  const second = "agent:main:main:thread:$ab";
  const state = createState({ sessionKey: first, chatMessage: "First" });
  expect(persist(state, first)).toBe(true);
  expect(persist(state, second, { draft: "Second" })).toBe(true);
  const { pending, read, persistence } = pendingRestore(state);
  await settleStorage();
  const restoring = persistence.restoring;
  state.sessionKey = second;
  state.agentsList = { defaultId: "main", mainKey: "main", scope: "per-sender" };
  read.mockResolvedValue(missing);
  persistence.restore();
  persistence.persistChangedState();
  pending.resolve(foundDraft("Late first draft", { revision: Date.now() + 1000 }));
  await restoring;
  await persistence.restoring;
  expect(state.chatMessage).toBe("Second");
  expect(load(state, first).snapshot?.draft).toBe("First");
});

it("restores, updates and clears only the selected Matrix draft", async () => {
  const sessionKey = "agent:main:main:thread:$Ab";
  const sibling = "agent:main:main:thread:$ab";
  const attachment = {
    id: "restored-file",
    mimeType: "text/plain",
    dataUrl: "data:text/plain;base64,YQ==",
  };
  const storedAttachment = {
    mimeType: "text/plain",
    blob: new Blob(["a"], { type: "text/plain" }),
  };
  vi.spyOn(blobDataUrl, "readBlobAsDataUrl").mockResolvedValue(attachment.dataUrl);
  const state = createState({ sessionKey });
  expect(persist(state, sessionKey, { draft: "Saved Matrix draft", draftRevision: 7 })).toBe(true);
  expect(load(state, sibling).snapshot).toBeNull();
  expect(persist(state, sibling, { draft: "Sibling" })).toBe(true);
  const read = draftRead().mockResolvedValue(
    foundDraft("Saved Matrix draft", {
      revision: 7,
      attachmentVersion: "saved-attachment",
      attachments: [storedAttachment],
    }),
  );
  const persistence = new ChatComposerPersistence(() => state);
  cleanups.push(() => persistence.stop());
  expect(persistence.restore()).toBe(true);
  persistence.start();
  await persistence.restoring;
  await settleStorage();
  const scopeKey = read.mock.calls[0]?.[0].scopeKey;
  expect(scopeKey).toContain(sessionKey);
  expect(state).toMatchObject({
    chatMessage: "Saved Matrix draft",
    chatAttachments: [
      expect.objectContaining({ mimeType: attachment.mimeType, dataUrl: attachment.dataUrl }),
    ],
  });
  expect(persistence.durableScope?.scopeKey).toBe(scopeKey);
  state.chatMessage = "Updated Matrix draft";
  persistence.schedule();
  persistence.persistNow();
  await settleStorage();
  expectWrite(expect.objectContaining({ scopeKey }), {
    text: "Updated Matrix draft",
    attachments: [expect.objectContaining({ mimeType: "text/plain" })],
  });
  const updated = vi.mocked(write).mock.calls.at(-1)!;
  const attachments = updated[1].attachments.map(({ blob, ...metadata }) => ({
    ...metadata,
    blob: attachmentBlob(blob, metadata.mimeType),
  }));
  expect(await attachments[0]!.blob.text()).toBe("a");
  expect(updated[2]).toMatchObject({ expectedRevision: 7 });
  persistence.stop();
  read.mockResolvedValue(
    foundDraft("Updated Matrix draft", {
      ...updated[1],
      attachments,
      goalAttachments: undefined,
      writeId: "replayed",
    }),
  );
  const reloaded = createState({ sessionKey });
  const replay = new ChatComposerPersistence(() => reloaded);
  cleanups.push(() => replay.stop());
  expect(replay.restore()).toBe(true);
  replay.start();
  await replay.restoring;
  await settleStorage();
  expect(reloaded.chatMessage).toBe("Updated Matrix draft");
  expect(replay.durableScope?.scopeKey).toBe(scopeKey);
  reloaded.chatMessage = "";
  reloaded.chatAttachments = [];
  replay.schedule();
  replay.persistNow();
  await settleStorage();
  expectWrite(expect.objectContaining({ scopeKey }), { text: "", attachments: [] });
  expect(vi.mocked(write).mock.calls.every(([scope]) => scope.scopeKey === scopeKey)).toBe(true);
  expect(load(reloaded, sibling).snapshot?.draft).toBe("Sibling");
});

it("rejects another public destination without changing the unverified private selection", async () => {
  draftRead().mockResolvedValue(missing);
  const client = {
    recoveryScope: "test-owner",
    offlineRecoveryScope: "test-owner",
    recoveryScopeReady: true,
  };
  const publicKey = "agent:main:explicit-public";
  const state = createState({ client, sessionKey: publicKey, chatMessage: "public saved draft" });
  expect(persist(state)).toBe(true);
  const persistence = persistenceFor(state);
  await persistence.restoring;
  client.recoveryScopeReady = false;
  persistence.persistChangedState();
  state.connected = false;
  state.sessionKey = "agent:main:dashboard:incognito-example";
  state.selectedChatSessionIncognito = true;
  state.chatMessage = "private memory";
  const tabKey = storageTargetForComposer(state).key;
  const store = JSON.parse(sessionStorage.getItem(tabKey)!) as {
    sessions: Record<string, { draft: string; queue: never[]; draftRevision: number }>;
  };
  store.sessions[storedChatOutboxScopeKey({ sessionKey: state.sessionKey, agentId: "main" })] = {
    draft: "private input awaiting verification",
    queue: [],
    draftRevision: 1,
  };
  sessionStorage.setItem(tabKey, JSON.stringify(store));
  const before = sessionStorage.getItem(tabKey);
  expect(persistence.restore({ sessionKey: publicKey })).toBe(false);
  expect(state.chatMessage).toBe("private memory");
  expect(sessionStorage.getItem(tabKey)).toBe(before);
});

it("defers an explicit private destination while the public selection is unverified", async () => {
  draftRead().mockResolvedValue(missing);
  const client = {
    recoveryScope: "test-owner",
    offlineRecoveryScope: "test-owner",
    recoveryScopeReady: true,
  };
  const privateKey = "agent:main:dashboard:incognito-example";
  const state = createState({ client, chatMessage: "public draft" });
  expect(persist(state)).toBe(true);
  const tabKey = storageTargetForComposer(state).key;
  const store = JSON.parse(sessionStorage.getItem(tabKey)!) as {
    sessions: Record<string, { draft: string; queue: never[]; draftRevision: number }>;
  };
  store.sessions[storedChatOutboxScopeKey({ sessionKey: privateKey, agentId: "main" })] = {
    draft: "legacy private input",
    queue: [],
    draftRevision: 1,
  };
  sessionStorage.setItem(tabKey, JSON.stringify(store));
  const persistence = persistenceFor(state);
  await persistence.restoring;
  client.recoveryScopeReady = false;
  persistence.persistChangedState();
  state.connected = false;
  const stored = sessionStorage.getItem(tabKey);
  expect(persistence.restore({ sessionKey: privateKey })).toBe(false);
  expect(sessionStorage.getItem(tabKey)).toBe(stored);
});

it("rejects a restore for another session without overwriting the selected draft", async () => {
  draftRead().mockResolvedValue(missing);
  const source = "agent:main:restore-source";
  const destination = "agent:main:restore-destination";
  const goalMode: ChatGoalDraftMode = { action: "start", sessionId: "destination-goal" };
  const state = createState({ sessionKey: source, chatMessage: "source draft" });
  expect(persist(state)).toBe(true);
  expect(persist(state, destination, { draft: "destination draft", goalMode })).toBe(true);
  const persistence = persistenceFor(state);
  await persistence.restoring;
  state.chatMessage = "source pending edit";
  persistence.schedule();
  const restored = persistence.restore({ sessionKey: destination });
  persistence.persistNow();
  await settleStorage();
  expect(load(state, source).snapshot?.draft).toBe("source pending edit");
  expect(load(state, source).snapshot?.goalMode ?? null).toBeNull();
  expect(load(state, destination).snapshot).toMatchObject({
    draft: "destination draft",
    goalMode,
  });
  expect(restored).toBe(false);
  expect(state.chatMessage).toBe("source pending edit");
  state.sessionKey = destination;
  expect(persistence.restore()).toBe(true);
  expect(state.chatMessage).toBe("destination draft");
  expect(state.chatGoalDraftMode).toEqual(goalMode);
  persistence.persistNow();
  await settleStorage();
  expect(load(state, source).snapshot?.draft).toBe("source pending edit");
});
