// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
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

// Storage uses controlled promises; drain their restore/write continuations before assertions.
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

it("keeps recovered dictation in the draft and acks only after a write; replays leave edits alone", async () => {
  const read = draftRead().mockResolvedValue(missing);
  const settings = { gatewayUrl: "ws://dictation.test/control" };
  const state = createState({ settings });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  const update = (text: string) => {
    state.chatMessage = text;
    persistence.schedule();
  };
  update("Typed while offline");
  const recordings = [
    { recordingId: "one", text: "First final" },
    { recordingId: "two", text: "Second final" },
  ];
  await expect(
    persistence.restoreDictationDraft(recordings, () => true, update, false),
  ).resolves.toEqual({ status: "needs-insert" });
  expect(state.chatMessage).toBe("Typed while offline");
  expect(write).not.toHaveBeenCalled();
  vi.mocked(write).mockResolvedValueOnce({ status: "storage-failed" });
  await expect(
    persistence.restoreDictationDraft(recordings, () => true, update, true),
  ).resolves.toEqual({ status: "handled", acknowledge: [], restored: true });
  expect(state.chatMessage).toBe("Typed while offline\n\nFirst final\n\nSecond final");
  expectWrite(ownerScope, {
    text: state.chatMessage,
    dictationRecordingIds: ["one", "two"],
  });
  const fallbackState = createState({ settings });
  const fallback = new ChatComposerPersistence(() => fallbackState);
  cleanups.push(() => fallback.stop());
  fallback.restore();
  fallback.start();
  await fallback.restoring;
  const noDuplicate = vi.fn();
  vi.mocked(write).mockResolvedValueOnce({ status: "storage-failed" });
  await expect(
    fallback.restoreDictationDraft(recordings, () => true, noDuplicate, false),
  ).resolves.toEqual({ status: "handled", acknowledge: [], restored: false });
  expect(fallbackState.chatMessage).toBe("Typed while offline\n\nFirst final\n\nSecond final");
  expect(noDuplicate).not.toHaveBeenCalled();

  update("I edited the dictation");
  await expect(
    persistence.restoreDictationDraft(recordings, () => true, update, false),
  ).resolves.toEqual({ status: "handled", acknowledge: ["one", "two"], restored: false });
  expect(state.chatMessage).toBe("I edited the dictation");
  expectWrite(ownerScope, { text: state.chatMessage, dictationRecordingIds: ["one", "two"] });

  read.mockResolvedValue(
    foundDraft("I edited the dictation", {
      revision: persistence.draftRevision,
      dictationRecordingIds: ["one", "two"],
    }),
  );
  const reopenedState = createState({ settings });
  const reopened = persistenceFor(reopenedState);
  await reopened.restoring;
  const append = vi.fn();
  await expect(
    reopened.restoreDictationDraft(recordings, () => true, append, false),
  ).resolves.toEqual({ status: "handled", acknowledge: ["one", "two"], restored: false });
  expect(append).not.toHaveBeenCalled();
});

it("auto-fills an empty draft even when browser storage is unavailable, without acknowledging", async () => {
  const read = draftRead().mockResolvedValue(missing);
  const state = createState({ settings: { gatewayUrl: "ws://dictation-empty.test/control" } });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  read.mockResolvedValue({ status: "storage-failed" });
  vi.mocked(write).mockResolvedValue({ status: "storage-failed" });
  await expect(
    persistence.restoreDictationDraft(
      [{ recordingId: "empty", text: "Keep these words" }],
      () => true,
      (text) => {
        state.chatMessage = text;
      },
      false,
    ),
  ).resolves.toEqual({ status: "handled", acknowledge: [], restored: true });
  expect(state.chatMessage).toBe("Keep these words");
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
  // Scheduling must stay below the stored revision even if the test process pauses.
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
