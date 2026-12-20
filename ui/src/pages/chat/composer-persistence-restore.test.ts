// @vitest-environment node
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as blobDataUrl from "../../lib/blob-data-url.ts";
import { attachmentBlob } from "../../lib/chat/attachment-storage.ts";
import type { ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { requestResult } from "../../lib/chat/control-ui-database.runtime.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import {
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  loadChatComposerState as load,
  persistChatComposerState as persist,
} from "./composer-draft-storage.ts";
import { resolveChatComposerDurableScope } from "./composer-persistence-state.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import * as durableComposer from "./durable-composer-persistence.ts";

type ReadResult = Awaited<ReturnType<typeof draftStore.readDurableComposerDraft>>;
type FoundResult = Extract<ReadResult, { status: "found" }>;
type FoundDraft = FoundResult["draft"];
let write = draftStore.writeDurableComposerDraft;
const retireDraft = () =>
  vi.spyOn(draftStore, "retireDurableComposerDraft").mockResolvedValue({ status: "persisted" });
const draftRead = () => vi.spyOn(draftStore, "readDurableComposerDraft");
const missing: ReadResult = { status: "not-found", revision: 0 };
const foundDraft = (text: string, fields: Partial<FoundDraft> = {}): FoundResult => ({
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

const pendingDictation = {
  ...missing,
  writeId: "pending-dictation",
  pendingDictationIds: ["recording"],
};

function tabDraft(chatMessage = "") {
  const state = createState({ chatMessage });
  expect(persist(state, state.sessionKey, { draftRevision: 50 })).toBe(true);
  return state;
}

function insertTranscript(persistence: ChatComposerPersistence) {
  return persistence
    .dictationRecovery("session", () => true)!
    .commit(
      "recording",
      (draft) => (draft ? `${draft}\n\nTranscript` : "Transcript"),
      () => true,
    );
}

it("inserts dictation over a revision-zero stub despite a newer empty tab draft", async () => {
  draftRead().mockResolvedValue(pendingDictation);
  const state = tabDraft();
  const persistence = persistenceFor(state);
  expect(persistence.draftRevision).toBe(50);
  await expect(insertTranscript(persistence)).resolves.toBe("saved");
  expect(write).toHaveBeenCalledOnce();
  const options = vi.mocked(write).mock.calls[0]![2];
  expect(options.expectedRevision).toBe(0);
  expect(options).not.toHaveProperty("expectedWriteId");
  expect(state.chatMessage).toBe("Transcript");
  expect(load(state, state.sessionKey).snapshot?.draft).toBe("Transcript");
});

it("waits for the winning tab draft and appends dictation against its actual write ID", async () => {
  draftRead().mockResolvedValue({
    ...foundDraft("Older", { revision: 10, writeId: "old-10" }),
    pendingDictationIds: ["recording"],
  });
  const pending = createDeferred<Awaited<ReturnType<typeof write>>>();
  vi.mocked(write).mockReturnValueOnce(pending.promise);
  const state = tabDraft("Tab A");
  const persistence = persistenceFor(state);
  const saving = insertTranscript(persistence);
  await settleStorage();
  const writesBeforeSave = vi.mocked(write).mock.calls.length;
  pending.resolve({ status: "persisted" });
  await expect(saving).resolves.toBe("saved");
  expect(writesBeforeSave).toBe(1);
  expectWrite(
    ownerScope,
    { text: "Tab A", revision: 50 },
    expect.objectContaining({
      expectedRevision: 10,
      expectedWriteId: "old-10",
    }),
  );
  expectWrite(
    ownerScope,
    { text: "Tab A\n\nTranscript" },
    expect.objectContaining({
      expectedRevision: 50,
      expectedWriteId: vi.mocked(write).mock.calls[0]![2].writeId,
    }),
  );
  expect(state.chatMessage).toBe("Tab A\n\nTranscript");
});

it("uses the durable baseline for a pending edit and the edit for the next dictation", async () => {
  draftRead().mockResolvedValue({ status: "not-found", revision: 10, writeId: "clear" });
  const state = tabDraft();
  const persistence = persistenceFor(state);
  await persistence.restoring;
  state.chatMessage = "Edit";
  persistence.schedule();
  await expect(insertTranscript(persistence)).resolves.toBe("saved");
  expect(write).toHaveBeenCalledTimes(2);
  const [edit, dictation] = vi.mocked(write).mock.calls;
  expect(edit![2]).toMatchObject({ expectedRevision: 10, expectedWriteId: "clear" });
  expect(dictation![2]).toMatchObject({
    expectedRevision: edit![1].revision,
    expectedWriteId: edit![2].writeId,
  });
  expect(state.chatMessage).toBe("Edit\n\nTranscript");
});

it.each(["persisted", "conflict"] as const)(
  "retries dictation only once after expiry (retry %s)",
  async (status) => {
    const read = draftRead().mockResolvedValue({
      status: "not-found",
      revision: 50,
      writeId: "clear",
    });
    const state = tabDraft();
    const persistence = persistenceFor(state);
    await persistence.restoring;
    read
      .mockResolvedValueOnce(pendingDictation)
      .mockResolvedValue({ status: "not-found", revision: 5, writeId: "another-clear" });
    vi.mocked(write)
      .mockResolvedValueOnce({ status: "conflict" })
      .mockResolvedValueOnce({ status });
    await expect(insertTranscript(persistence)).resolves.toBe(
      status === "persisted" ? "saved" : undefined,
    );
    expect(write).toHaveBeenCalledTimes(2);
    const [first, retry] = vi.mocked(write).mock.calls;
    expect(first![2]).toMatchObject({ expectedRevision: 50, expectedWriteId: "clear" });
    expect(retry![2]).toMatchObject({ expectedRevision: 0, writeId: first![2].writeId });
    expect(retry![2]).not.toHaveProperty("expectedWriteId");
    expect(state.chatMessage).toBe(status === "persisted" ? "Transcript" : "");
  },
);

it.each([
  { revision: 55, text: "Competing tab draft" },
  { revision: 50, text: "Tab B" },
])(
  "restores the competing draft at revision $revision before offering Insert",
  async ({ revision, text }) => {
    const read = draftRead().mockResolvedValue(
      foundDraft("Tab A", { revision: 50, writeId: "tab-a" }),
    );
    const state = tabDraft("Tab A");
    const persistence = persistenceFor(state);
    await persistence.restoring;
    read.mockResolvedValue(foundDraft(text, { revision, writeId: "tab-b" }));
    vi.mocked(write).mockResolvedValueOnce({ status: "conflict" });
    const result = await insertTranscript(persistence);
    expect(result).toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    expect(vi.mocked(write).mock.calls[0]![2]).toMatchObject({
      expectedRevision: 50,
      expectedWriteId: "tab-a",
    });
    expect(state.chatMessage).toBe(text);
    if (revision > 50) {
      expect(load(state, state.sessionKey).snapshot?.draft).toBe(text);
    }
    await expect(insertTranscript(persistence)).resolves.toBe("saved");
    expect(load(state, state.sessionKey).snapshot?.draft).toBe(`${text}\n\nTranscript`);
    expect(write).toHaveBeenCalledTimes(2);
    expectWrite(
      ownerScope,
      { text: `${text}\n\nTranscript` },
      expect.objectContaining({
        expectedRevision: revision,
        expectedWriteId: "tab-b",
      }),
    );
  },
);

it("consumes the IndexedDB recording once and reloads a single transcript", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  onTestFinished(async () => {
    await requestResult(factory.deleteDatabase("openclaw-control-ui"));
  });
  vi.mocked(write).mockRestore();
  vi.mocked(draftStore.prepareDurableComposerRecovery).mockRestore();
  const state = tabDraft();
  const scope = resolveChatComposerDurableScope(state)!;
  await expect(
    draftStore.updatePendingComposerDictation(scope, {
      add: "recording",
      isCurrent: () => true,
    }),
  ).resolves.toEqual({ status: "persisted" });
  await expect(draftStore.readDurableComposerDraft(scope)).resolves.toEqual(pendingDictation);
  const persistence = persistenceFor(state);
  await expect(insertTranscript(persistence)).resolves.toBe("saved");
  const stored = await draftStore.readDurableComposerDraft(scope);
  expect(stored).toMatchObject({ status: "found", draft: { text: "Transcript" } });
  expect(stored).not.toHaveProperty("pendingDictationIds");
  persistence.stop();
  const reloaded = createState();
  const replay = new ChatComposerPersistence(() => reloaded);
  cleanups.push(() => replay.stop());
  expect(replay.restore()).toBe(true);
  replay.start();
  await replay.restoring;
  expect(await replay.dictationRecovery("session", () => true)!.list()).toEqual([]);
  await expect(insertTranscript(replay)).resolves.toBe("handled");
  expect(reloaded.chatMessage).toBe("Transcript");
  expect(await draftStore.readDurableComposerDraft(scope)).toEqual(stored);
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

it("restores updates replays and clears a Matrix draft without changing its stored scope", async () => {
  const sessionKey = "agent:main:main:thread:$Ab";
  const storedKey = sessionKey.toLowerCase();
  const scopeKey = `chat:v3:${storedKey}\u0000agent:main`;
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
  const seed = createState({ sessionKey: storedKey, chatMessage: "Saved Matrix draft" });
  expect(persist(seed, storedKey, { draftRevision: 7 })).toBe(true);
  const state = createState({ sessionKey });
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
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ scopeKey }));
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
    foundDraft("Updated Matrix draft", { ...updated[1], attachments, writeId: "replayed" }),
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
});
