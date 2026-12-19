// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as blobDataUrl from "../../lib/blob-data-url.ts";
import * as attachmentStorage from "../../lib/chat/attachment-storage.ts";
import type { ChatAttachment, ChatGoalDraftMode } from "../../lib/chat/chat-types.ts";
import * as draftStore from "../../lib/chat/composer-draft-store.runtime.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import {
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import {
  loadChatComposerState as load,
  persistChatComposerState as persist,
} from "./composer-draft-storage.ts";
import { chatAttachmentPayloadSignature } from "./composer-draft.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import * as durableComposer from "./durable-composer-persistence.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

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

it("preserves the unread durable draft and resumes ordinary autosave when storage recovers", async () => {
  installOutboxBrowserStorage();
  vi.mocked(write).mockRestore();
  write = vi.spyOn(draftStore, "writeDurableComposerDraft");
  const state = createState();
  const persistence = new ChatComposerPersistence(() => state);
  const scope = persistence.durableScope!;
  const original = {
    draftId: "original",
    blob: new Blob(["saved bytes"], { type: "text/plain" }),
    mimeType: "text/plain",
    fileName: "saved.txt",
  };
  expect(
    await write(
      scope,
      {
        revision: 1,
        text: "Saved draft",
        attachmentVersion: 'attachments:["original"]',
        attachments: [original],
      },
      { expectedRevision: 0, writeId: "saved" },
    ),
  ).toMatchObject({ status: "persisted" });
  expect(
    persist(state, state.sessionKey, {
      draft: "Saved draft",
      draftRevision: 1,
      attachmentVersion: 'attachments:["original"]',
    }),
  ).toBe(true);
  const read = draftRead().mockResolvedValue({ status: "storage-failed" });
  cleanups.push(() => {
    persistence.stop();
    releaseChatAttachmentPayloads(state.chatAttachments);
  });
  persistence.restore();
  persistence.start();
  expect(persistence.restorePending).toBe(false);
  await persistence.restoring;
  expect(persistence.restorePending).toBe(false);
  expect(state.chatError).toContain("Couldn’t access your saved messages.");
  vi.mocked(write).mockClear();
  state.chatMessage = "Keep my edit";
  persistence.persistNow();
  await persistence.restoring;
  expect(state.chatError).toContain("Couldn’t access your saved messages.");
  expect(write).not.toHaveBeenCalled();
  expect(state.chatMessage).toBe("Keep my edit");
  state.chatAttachments = [
    {
      id: "fresh",
      mimeType: "text/plain",
      fileName: "fresh.txt",
      dataUrl: "data:text/plain;base64," + btoa("fresh bytes"),
    },
  ];
  read.mockRestore();
  persistence.schedule();
  persistence.persistNow();
  await vi.waitFor(async () => {
    const saved = await draftStore.readDurableComposerDraft(scope);
    expect(saved).toMatchObject({
      status: "found",
      draft: {
        text: "Keep my edit",
        attachments: [{ fileName: "saved.txt" }, { fileName: "fresh.txt" }],
      },
    });
    if (saved.status === "found") {
      expect(
        await Promise.all(saved.draft.attachments.map((file) => new Blob([file.blob]).text())),
      ).toEqual(["saved bytes", "fresh bytes"]);
    }
  });
  expect(state.chatError).toBeNull();
  persistence.stop();
  const reopened = createState();
  const restored = new ChatComposerPersistence(() => reopened);
  cleanups.push(() => {
    restored.stop();
    releaseChatAttachmentPayloads(reopened.chatAttachments);
  });
  restored.restore();
  restored.start();
  await restored.restoring;
  expect(reopened.chatMessage).toBe("Keep my edit");
  expect(reopened.chatAttachments?.map(getChatAttachmentDataUrl)).toEqual(
    ["saved bytes", "fresh bytes"].map((value) => "data:text/plain;base64," + btoa(value)),
  );
});

it("retires pending restoration on stop and restores again after restart", async () => {
  const state = createState();
  const { pending, read, persistence } = pendingRestore(state);
  const changed = vi.fn();
  persistence.subscribe(changed);
  expect(persistence.restorePending).toBe(false);
  await settleStorage();
  expect(read).toHaveBeenCalledOnce();
  persistence.stop();
  expect(persistence.restorePending).toBe(false);
  pending.resolve(foundDraft("Saved draft"));
  await settleStorage();
  expect(state.chatMessage).toBe("");
  expect(load(state, state.sessionKey).snapshot).toBeNull();

  persistence.start();
  expect(persistence.restorePending).toBe(false);
  await settleStorage();
  expect(persistence.restorePending).toBe(false);
  expect(state.chatMessage).toBe("Saved draft");
  expect(load(state, state.sessionKey).snapshot?.draft).toBe("Saved draft");
  expect(read).toHaveBeenCalledTimes(2);
  expect(changed).not.toHaveBeenCalled();
});

it.each([false, true])(
  "blocks goal-edit rollback until the original bytes are restored (tab metadata: %s)",
  async (tabMetadata) => {
    const goalMode: ChatGoalDraftMode = {
      action: "edit",
      goalId: "saved-goal",
      previousDraft: { chatMessage: "Conversation draft" },
    };
    const state = createState(
      tabMetadata ? { chatMessage: "Edit objective", chatGoalDraftMode: goalMode } : {},
    );
    if (tabMetadata) {
      expect(persist(state, state.sessionKey, { draftRevision: 1 })).toBe(true);
    }
    const bytes = createDeferred<string>();
    const hydrate = vi.spyOn(blobDataUrl, "readBlobAsDataUrl").mockReturnValue(bytes.promise);
    draftRead().mockResolvedValue(
      foundDraft("Edit objective", {
        goalMode,
        attachments: [],
        goalPreviousAttachments: [
          { blob: new Blob(["original"]), mimeType: "text/plain", fileName: "original.txt" },
        ],
      }),
    );
    const persistence = persistenceFor(state, false, () =>
      bytes.resolve("data:text/plain,original"),
    );
    const changed = vi.fn();
    persistence.subscribe(changed);
    expect(persistence.restorePending).toBe(tabMetadata);
    await settleStorage();
    expect(hydrate).toHaveBeenCalledOnce();
    expect(persistence.restorePending).toBe(true);
    expect(
      state.chatGoalDraftMode?.action === "edit" &&
        state.chatGoalDraftMode.previousDraft.chatAttachments,
    ).toBeFalsy();
    bytes.resolve("data:text/plain,original");
    await persistence.restoring;
    expect(persistence.restorePending).toBe(false);
    expect(state.chatGoalDraftMode).toMatchObject({
      action: "edit",
      previousDraft: {
        chatMessage: "Conversation draft",
        chatAttachments: [{ fileName: "original.txt", dataUrl: "data:text/plain,original" }],
      },
    });
    expect(changed).toHaveBeenCalledTimes(tabMetadata ? 1 : 2);
  },
);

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

it("reuses rollback bytes before autosave and across attachment changes", async () => {
  const attachment = (id: string, text: string): ChatAttachment => ({
    id,
    mimeType: "text/plain",
    fileName: `${id}.txt`,
    dataUrl: `data:text/plain;base64,${btoa(text)}`,
  });
  const originalText = "Original pasted text\n".repeat(1_000);
  const removed = attachment("removed-original", originalText);
  const retained = attachment("retained-original", "Retained original");
  const addition = attachment("active-addition", "Active addition");
  cleanups.push(() => releaseChatAttachmentPayloads([removed, retained, addition]));
  draftRead().mockResolvedValue(missing);
  const decode = vi.spyOn(Uint8Array, "fromBase64");
  const state = createState({
    chatMessage: "Ordinary draft",
    chatAttachments: [removed, retained],
  });
  const persistence = persistenceFor(state);
  await persistence.restoring;
  await settleStorage();
  state.chatGoalDraftMode = {
    action: "edit",
    goalId: "goal",
    previousDraft: {
      chatMessage: state.chatMessage,
      chatAttachments: [{ ...removed }, { ...retained }],
    },
  };
  state.chatMessage = "Edited objective";
  persistence.schedule();
  state.chatAttachments = [retained, addition];
  releaseChatAttachmentPayloads([removed]);
  const edit = () => {
    state.chatMessage += "!";
    persistence.schedule();
  };
  for (let index = 0; index < 4; index++) {
    edit();
  }
  expect.soft(decode).toHaveBeenCalledTimes(3);
  state.chatAttachments = [addition, retained];
  edit();
  state.chatAttachments = [addition];
  releaseChatAttachmentPayloads([retained]);
  edit();
  edit();
  expect.soft(decode).toHaveBeenCalledTimes(3);
  persistence.persistNow();
  await settleStorage();
  const rollback = vi.mocked(write).mock.calls.at(-1)?.[1].goalPreviousAttachments;
  expect(rollback).toHaveLength(2);
  for (const [index, text] of [originalText, "Retained original"].entries()) {
    const entry = rollback?.[index];
    expect(
      typeof entry === "object" && entry.blob instanceof Blob ? await entry.blob.text() : null,
    ).toBe(text);
  }
  edit();
  expect(decode).toHaveBeenCalledTimes(3);
  expect(getChatAttachmentDataUrl({ id: removed.id, mimeType: removed.mimeType })).toBeNull();
  expect(getChatAttachmentDataUrl({ id: retained.id, mimeType: retained.mimeType })).toBeNull();
  state.chatGoalDraftMode = {
    action: "edit",
    goalId: "other-goal",
    previousDraft: {
      chatMessage: "Another ordinary draft",
      chatAttachments: [attachment(removed.id, "Different original")],
    },
  };
  edit();
  persistence.persistNow();
  await settleStorage();
  const changed = vi.mocked(write).mock.calls.at(-1)?.[1].goalPreviousAttachments?.[0];
  expect(
    typeof changed === "object" && changed.blob instanceof Blob ? await changed.blob.text() : null,
  ).toBe("Different original");
});

it.each([false, true])(
  "preserves unsaved payloads after conflict (original-only: %s)",
  async (originalOnly) => {
    installOutboxBrowserStorage();
    vi.spyOn(attachmentStorage, "usesTemporaryWebKitStorage").mockReturnValue(originalOnly);
    draftRead().mockResolvedValue(
      foundDraft("Ordinary draft", {
        attachments: [{ draftId: "saved-a", blob: new Blob(["A"]), mimeType: "text/plain" }],
        attachmentVersion: 'attachments:["saved-a"]',
      }),
    );
    const state = createState();
    const persistence = persistenceFor(state);
    await settleStorage();
    await persistence.restoring;
    expect(state.chatAttachments).toHaveLength(1);
    const original = state.chatAttachments![0]!;
    const addition = registerChatAttachmentPayload({
      attachment: { id: "live-b", mimeType: "text/plain" },
      dataUrl: "data:text/plain;base64,Qg==",
      file: new File(["B"], "b.txt", { type: "text/plain" }),
    });
    cleanups.push(() =>
      releaseChatAttachmentPayloads([
        original,
        addition,
        ...(state.chatAttachments ?? []),
        ...(state.chatGoalDraftMode?.action === "edit"
          ? (state.chatGoalDraftMode.previousDraft.chatAttachments ?? [])
          : []),
      ]),
    );
    vi.mocked(write).mockResolvedValue({ status: "storage-failed" });
    state.chatAttachments = [original, addition];
    persistence.schedule();
    persistence.persistNow();
    await settleStorage();
    expectWrite(ownerScope, {
      attachments: expect.arrayContaining([expect.objectContaining({ draftId: "live-b" })]),
    });
    if (originalOnly) {
      state.chatGoalDraftMode = {
        action: "edit",
        goalId: "goal",
        previousDraft: {
          chatMessage: state.chatMessage,
          chatAttachments: [...state.chatAttachments],
          attachmentSignature: chatAttachmentPayloadSignature(state.chatAttachments),
        },
      };
      state.chatMessage = "Edited objective";
      persistence.schedule();
      state.chatAttachments = [original];
      releaseChatAttachmentPayloads([addition]);
      expect(getChatAttachmentDataUrl(addition)).toBeNull();
      persistence.schedule();
      persistence.persistNow();
      await settleStorage();
      expect(vi.mocked(write).mock.calls.at(-1)?.[1].goalPreviousAttachments?.[1]).toEqual(
        expect.objectContaining({ blob: expect.any(ArrayBuffer) }),
      );
    }
    vi.mocked(write)
      .mockResolvedValueOnce({ status: "conflict" })
      .mockResolvedValue({ status: "persisted" });
    state.chatMessage += "!";
    persistence.schedule();
    persistence.persistNow();
    await settleStorage();
    await persistence.restoring;
    await settleStorage();
    expect(state.chatAttachments?.map(getChatAttachmentDataUrl)).toEqual(
      (originalOnly ? ["QQ=="] : ["QQ==", "Qg=="]).map((text) => "data:text/plain;base64," + text),
    );
    if (originalOnly) {
      expect(
        state.chatGoalDraftMode?.action === "edit"
          ? state.chatGoalDraftMode.previousDraft.chatAttachments?.map(getChatAttachmentDataUrl)
          : null,
      ).toEqual(["data:text/plain;base64,QQ==", "data:text/plain;base64,Qg=="]);
    }
    expectWrite(
      ownerScope,
      { text: originalOnly ? "Edited objective!" : "Ordinary draft!" },
      expect.objectContaining({ expectedRevision: 1 }),
    );
  },
);

it("preserves live goal-edit files after a legacy attachment-version conflict", async () => {
  installOutboxBrowserStorage();
  const read = draftRead().mockResolvedValue(
    foundDraft("Ordinary draft", {
      attachmentVersion: "legacy-active-version",
      attachments: [{ draftId: "original", blob: new Blob(["local"]), mimeType: "text/plain" }],
    }),
  );
  const state = createState();
  const persistence = persistenceFor(state);
  await settleStorage();
  await persistence.restoring;
  state.chatGoalDraftMode = {
    action: "edit",
    goalId: "goal",
    previousDraft: {
      chatMessage: state.chatMessage,
      chatAttachments: [...state.chatAttachments!],
      attachmentSignature: chatAttachmentPayloadSignature(state.chatAttachments ?? []),
    },
  };
  state.chatMessage = "Local objective";
  persistence.schedule();
  read.mockResolvedValue(
    foundDraft("Peer draft", {
      revision: 2,
      attachmentVersion: "peer-active-version",
      attachments: [
        { draftId: "original", blob: new Blob(["older peer bytes"]), mimeType: "text/plain" },
        { draftId: "peer-only", blob: new Blob(["peer"]), mimeType: "text/plain" },
      ],
    }),
  );
  vi.mocked(write)
    .mockResolvedValueOnce({ status: "conflict" })
    .mockResolvedValue({ status: "persisted" });
  persistence.persistNow();
  await settleStorage();
  await persistence.restoring;
  await settleStorage();
  expect(state.chatMessage).toBe("Local objective");
  expect(state.chatAttachments?.map(getChatAttachmentDataUrl)).toEqual([
    "data:text/plain;base64,bG9jYWw=",
  ]);
  const saved = vi.mocked(write).mock.calls.at(-1)!;
  expect(saved[1]).toMatchObject({
    text: "Local objective",
    attachments: [{ draftId: "original" }],
    goalPreviousAttachments: [0],
  });
  expect(
    await attachmentStorage.attachmentBlob(saved[1].attachments[0]!.blob, "text/plain").text(),
  ).toBe("local");
  expect(saved[2].expectedRevision).toBe(2);
});

it("waits for recovery before retrying an intentional clear against a durable conflict", async () => {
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
  expect(write).not.toHaveBeenCalled();
  pending.resolve(saved);
  await settleStorage();
  persistence.persistNow();
  await settleStorage();

  expect(vi.mocked(write).mock.calls.every((call) => call[2].expectedRevision === 1)).toBe(true);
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
    installOutboxBrowserStorage();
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
      state.chatAttachments = [
        { id: "unsaved-local", mimeType: "text/plain", dataUrl: "data:text/plain;base64,QQ==" },
      ];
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
      stored = foundDraft(winner, {
        revision: persistence.draftRevision + 100,
        mentions,
        attachments: [{ draftId: "peer-file", mimeType: "text/plain", blob: new Blob(["peer"]) }],
      });
      if (pendingEdit) {
        expect(state.chatInputRecall?.draft.chatMessage).toBe("Second local draft");
      }
      pendingWrite.resolve({ status: "conflict" });
      await settleStorage();
      expect(state).toMatchObject({ chatMessage: winner, chatMentions: mentions });
      expect(load(state, state.sessionKey).snapshot).toMatchObject({ draft: winner, mentions });
      expect(write).toHaveBeenCalledOnce();
      const settledWrites = vi.mocked(write).mock.calls.length;
      vi.runAllTimers();
      await settleStorage();
      expect(write).toHaveBeenCalledTimes(settledWrites);
      expect(state.chatMessage).toBe(winner);
      expect(state.chatAttachments?.map(getChatAttachmentDataUrl)).toEqual([
        "data:text/plain;base64,cGVlcg==",
      ]);
      releaseChatAttachmentPayloads(state.chatAttachments ?? []);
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
    blob: attachmentStorage.attachmentBlob(blob, metadata.mimeType),
  }));
  expect(await attachments[0]!.blob.text()).toBe("a");
  expect(updated[2]).toMatchObject({ expectedRevision: 7 });
  persistence.stop();
  const { goalPreviousAttachments, ...savedDraft } = updated[1];
  expect(goalPreviousAttachments).toBeUndefined();
  read.mockResolvedValue(
    foundDraft("Updated Matrix draft", { ...savedDraft, attachments, writeId: "replayed" }),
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

it.each([false, true])("samples each restore decision once (newer input: %s)", async (changed) => {
  const scope = {
    gatewayOwner: "ws://restore-count.test",
    recoveryScope: "owner",
    scopeKey: "chat:v3:agent:main:count",
  };
  const bytes = createDeferred<string>();
  const original = new Blob(["A"], { type: "text/plain" });
  const read = vi.spyOn(blobDataUrl, "readBlobAsDataUrl").mockReturnValue(bytes.promise);
  draftRead().mockResolvedValue(
    foundDraft("Saved draft", {
      attachments: [original, new Blob(["B"], { type: "text/plain" })].map((blob) => ({
        blob,
        draftId: "shared",
        mimeType: "text/plain",
      })),
      goalMode: { action: "edit", goalId: "goal", previousDraft: { chatMessage: "Original" } },
      goalPreviousAttachments: [0],
    }),
  );
  const conflict = vi.fn();
  const apply = vi.fn();
  const current = vi.fn(() => ({ scope, signature: "original", revision: 0 }));
  const persistence = new durableComposer.DurableChatComposerPersistence(vi.fn(), conflict);
  persistence.restore(
    scope,
    () => ({ latestRevision: 0, signature: "original", onCurrentWins: vi.fn() }),
    current,
    apply,
  );
  await settleStorage();
  if (changed) {
    current.mockImplementation(() => ({ scope, signature: "newer", revision: 2 }));
  }
  bytes.resolve("data:text/plain;base64,QQ==");
  await persistence.restoring;
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0]?.[0]).toBe(original);
  expect(current).toHaveBeenCalledTimes(changed ? 3 : 2);
  expect(apply).toHaveBeenCalledTimes(changed ? 0 : 1);
  expect(conflict).toHaveBeenCalledTimes(changed ? 1 : 0);
});
