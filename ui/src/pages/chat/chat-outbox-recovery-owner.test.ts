// @vitest-environment jsdom
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import { createComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import {
  notifyStoredChatOutboxChanges,
  readStoredOutboxStore,
  storageTargetForComposer,
  storageTargetForGateway,
  type StoredComposerRecovery,
} from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  answerConfirmDialog,
  createModalDialogTestFixture,
  waitForConfirmDialogActions,
} from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  createComposerContainer,
  createComposerProps,
  renderComposerInto,
} from "./chat-composer.test-support.ts";
import { PaneOutboxRecovery } from "./chat-outbox-recovery.tsx";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatComposerPersistenceState } from "./composer-persistence-state.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";

type DraftStore = typeof import("../../lib/chat/composer-draft-store.runtime.ts");
const recoveryIo = vi.hoisted(() => ({
  confirm: vi.fn<(typeof import("../../components/confirm-dialog.ts"))["showConfirmDialog"]>(),
  prepare: vi.fn<DraftStore["prepareDurableComposerRecovery"]>(),
  readDraft: vi.fn<DraftStore["readDurableComposerDraft"]>(),
}));

// mock-isolation: Defer confirmation to test retirement while keeping recovery storage real.
vi.mock("../../components/confirm-dialog.ts", () => ({
  showConfirmDialog: recoveryIo.confirm,
}));
// mock-isolation: Keep durable I/O separate from real session-storage recovery and retirement.
vi.mock("../../lib/chat/composer-draft-store.runtime.ts", () => ({
  prepareDurableComposerRecovery: recoveryIo.prepare,
  readDurableComposerDraft: recoveryIo.readDraft,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("sessionStorage", createStorageMock());
  recoveryIo.prepare.mockResolvedValue({ status: "ready", entries: [] });
  recoveryIo.readDraft.mockResolvedValue({ status: "not-found", revision: 0 });
});

afterEach(async () => {
  document.body.replaceChildren();
  await Promise.resolve();
  flush();
  vi.unstubAllGlobals();
});

async function mountRecovery(
  kind: "draft" | "queue" = "draft",
  sessionKey = "agent:main:main",
  recovery?: StoredComposerRecovery,
) {
  const request = vi.fn(async () => ({}));
  const host: Parameters<typeof PaneOutboxRecovery>[0]["state"] & ChatComposerPersistenceState = {
    settings: { gatewayUrl: "ws://recovery-owner.test" },
    connected: true,
    client: createTestGatewayClient(request),
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
    sessionKey,
    currentSessionId: "current-session",
    connectionEpoch: 1,
    chatMessage: "",
    chatAttachments: [],
    chatQueue: [],
    chatMessages: [],
  };
  const preview =
    recovery?.session.queue?.[0]?.text ??
    (kind === "draft" ? "Saved input for explicit review" : "Saved queued input");
  const target = recovery
    ? storageTargetForComposer(host)
    : storageTargetForGateway(host.settings.gatewayUrl);
  sessionStorage.setItem(
    !recovery && kind === "draft" ? target.previousKey : target.key,
    JSON.stringify({
      version: !recovery && kind === "draft" ? 2 : 4,
      gatewayOwner: host.settings.gatewayUrl,
      recovery: recovery ? { fixture: recovery } : {},
      sessions: recovery
        ? {}
        : {
            [kind === "draft" ? "global\u0000agent:main" : "agent:main:main\u0000agent:main"]: {
              ...(kind === "draft"
                ? { draft: preview }
                : {
                    queue: [
                      {
                        id: "queued-input",
                        text: preview,
                        createdAt: 1,
                        sendRunId: "pending-delivery",
                        sessionId: host.currentSessionId,
                      },
                    ],
                  }),
              draftRevision: 1,
              updatedAt: 1,
            },
          },
    }),
  );
  const restored = vi.fn();
  const props = { state: host, identity: "current-owner", onRestored: restored };
  let view = mountSolid(PaneOutboxRecovery, props);
  document.body.append(view.container);
  await waitForSolid(() =>
    expect(view.container.querySelector(".chat-outbox-recovery__preview")?.textContent).toBe(
      preview,
    ),
  );
  await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalled());
  const button = (action: "restore" | "discard") => {
    const label = t(
      action === "restore" ? "chat.outboxRecoveryRestore" : "chat.outboxRecoveryDelete",
    );
    const found = [...view.container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    if (!found) {
      throw new Error(`Missing recovery action: ${action}`);
    }
    return found;
  };
  return {
    host,
    button,
    restored,
    request,
    get element() {
      return view.container;
    },
    remount() {
      view.dispose();
      view = mountSolid(PaneOutboxRecovery, props);
      document.body.append(view.container);
    },
  };
}

it("retires durable delivery receipts from the run owner without bridge prop refreshes", async () => {
  const { host, element } = await mountRecovery("queue");
  const owner = chatRunPresentation(host);
  const initialReads = recoveryIo.prepare.mock.calls.length;
  owner.publish();
  await Promise.resolve();
  flush();
  expect(recoveryIo.prepare).toHaveBeenCalledTimes(initialReads);

  host.chatMessages = [
    { role: "user", __openclaw: { id: null, seq: null, idempotencyKey: "pending-delivery" } },
  ];
  await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalledTimes(initialReads + 1));
  expect(readChatOutboxRecovery(host).entries).toHaveLength(1);

  host.chatMessages = [
    { role: "user", __openclaw: { id: "delivered", idempotencyKey: "pending-delivery" } },
  ];
  await waitForSolid(() => expect(element.querySelector(".chat-outbox-recovery-row")).toBeNull());
  expect(readChatOutboxRecovery(host).entries).toEqual([]);
});

it("reports capacity without hiding recoverable copies or deleting legacy input", async () => {
  const { host, element, button, request } = await mountRecovery();
  const target = storageTargetForGateway(host.settings.gatewayUrl);
  const legacy = JSON.stringify({
    version: 3,
    gatewayOwner: target.gatewayOwner,
    sessions: Object.fromEntries(
      Array.from({ length: 81 }, (_, index) => [
        String(index),
        { draft: "Retained legacy input", updatedAt: index + 1 },
      ]),
    ),
  });
  sessionStorage.setItem(target.blobKey, legacy);
  notifyStoredChatOutboxChanges();

  await waitForSolid(() =>
    expect(element.querySelector('[role="alert"]')?.textContent).toBe(
      "Some messages are still saved but aren’t shown.",
    ),
  );
  expect(button("restore").disabled).toBe(false);
  expect(button("discard").disabled).toBe(false);
  expect(sessionStorage.getItem(target.blobKey)).toBe(legacy);
  expect(request).not.toHaveBeenCalled();
});

it("keeps a storage error visible until a background refresh succeeds", async () => {
  recoveryIo.prepare.mockResolvedValue({ status: "storage-failed" });
  const { element } = await mountRecovery();
  await waitForSolid(() => expect(element.querySelector('[role="alert"]')).not.toBeNull());
  const alert = element.querySelector('[role="alert"]');

  for (const status of ["storage-failed", "ready"] as const) {
    const refresh = createDeferred<Awaited<ReturnType<typeof recoveryIo.prepare>>>();
    recoveryIo.prepare.mockReturnValue(refresh.promise);
    const reads = recoveryIo.prepare.mock.calls.length;
    notifyStoredChatOutboxChanges();
    await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalledTimes(reads + 1));
    expect(element.querySelector('[role="alert"]')).toBe(alert);
    refresh.resolve(status === "ready" ? { status, entries: [] } : { status });
    await waitForSolid(() =>
      expect(element.querySelector('[role="alert"]')).toBe(status === "ready" ? null : alert),
    );
  }
});

it.each([false, true])("retries Matrix cleanup (cleared: %s)", async (cleared) => {
  const { host, element } = await mountRecovery();
  const target = storageTargetForComposer(host);
  const key = "agent:main:main:thread:$ab\u0000agent:main";
  const caption = "Updated caption";
  const tabText = "Old caption";
  const queue = [{ id: "prior", text: "Submitted", createdAt: 1 }];
  const state = readStoredOutboxStore(sessionStorage, target);
  state.sessions[key] = {
    draft: tabText,
    draftRevision: 1,
    draftAttachmentVersion: "file",
    updatedAt: 1,
    queue,
  };
  state.sessions["agent:main:main:thread:$cd\u0000agent:main"] = {
    draft: "Independent edit",
    draftRevision: 3,
    draftAttachmentVersion: "other",
    updatedAt: 3,
  };
  sessionStorage.setItem(target.key, JSON.stringify(state));
  const draft = {
    owner: { gatewayOwner: target.gatewayOwner, recoveryScope: target.recoveryScope! },
    scopeKey: `chat:v3:${key}`,
    revision: 2,
    writeId: "saved",
    updatedAt: 1,
    text: caption,
    attachmentNames: ["image.png"],
  };
  recoveryIo.prepare.mockResolvedValue({
    status: "ready",
    entries: cleared ? [] : [draft],
    mirrored: new Set([draft.scopeKey]),
  });
  const before = sessionStorage.getItem(target.key);
  vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("quota");
  });
  notifyStoredChatOutboxChanges();
  await waitForSolid(() => expect(element.querySelector('[role="alert"]')).not.toBeNull());
  expect(recoveryIo.prepare.mock.calls.at(-1)?.[1]?.folded.get(key)).toMatchObject({
    draft: tabText,
    draftRevision: 1,
    draftAttachmentVersion: "file",
  });
  expect(sessionStorage.getItem(target.key)).toBe(before);
  expect(element.textContent).not.toContain(caption);
  expect(element.textContent).not.toContain(tabText);

  notifyStoredChatOutboxChanges();
  await waitForSolid(() => expect(element.querySelector('[role="alert"]')).toBeNull());
  const previews = [...element.querySelectorAll(".chat-outbox-recovery__preview")];
  expect(previews.filter((row) => row.textContent === caption)).toHaveLength(cleared ? 0 : 1);
  expect(element.textContent).not.toContain("Old caption");
  expect(element.textContent).toContain("Independent edit");
  expect(readStoredOutboxStore(sessionStorage, target).sessions[key]?.queue).toMatchObject(queue);
});

it("keeps recovered draft rows mounted while refreshing their storage", async () => {
  const entry = {
    owner: { gatewayOwner: "ws://recovery-owner.test", recoveryScope: "owner" },
    scopeKey: "global\u0000agent:main",
    revision: 1,
    writeId: "saved-draft",
    updatedAt: 1,
    text: "Retained durable draft",
    attachmentNames: [],
  };
  recoveryIo.prepare.mockResolvedValue({ status: "ready", entries: [entry] });
  const { element } = await mountRecovery();
  await waitForSolid(() => expect(element.textContent).toContain(entry.text));
  const row = element.querySelectorAll(".chat-outbox-recovery-row")[1];
  const refresh = createDeferred<Awaited<ReturnType<typeof recoveryIo.prepare>>>();
  recoveryIo.prepare.mockReturnValue(refresh.promise);
  const reads = recoveryIo.prepare.mock.calls.length;
  notifyStoredChatOutboxChanges();
  await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalledTimes(reads + 1));
  expect(element.querySelectorAll(".chat-outbox-recovery-row")[1]).toBe(row);
  refresh.resolve({ status: "ready", entries: [{ ...entry }] });
  await refresh.promise;
  await Promise.resolve();
  flush();
  expect(element.querySelectorAll(".chat-outbox-recovery-row")[1]).toBe(row);
});

it("clears a failed restore on retry and admits one review before Solid flushes", async () => {
  const dialogs = createModalDialogTestFixture();
  const cancellation = new AbortController();
  onTestFinished(async () => {
    cancellation.abort();
    await dialogs.cleanup();
  });
  const { showConfirmDialog } = await vi.importActual<
    typeof import("../../components/confirm-dialog.ts")
  >("../../components/confirm-dialog.ts");
  await import("../../components/modal-dialog.tsx");
  recoveryIo.confirm.mockImplementation((options) =>
    dialogs.track(showConfirmDialog({ ...options, signal: cancellation.signal })),
  );
  const fixture = await mountRecovery();
  const host = Object.assign(fixture.host, { selectedChatSessionIncognito: false });
  const draftSource = createComposerDraftSource(() => ({
    draft: host.chatMessage,
    mentions: [],
    attachments: host.chatAttachments,
    pendingAttachmentReads: 0,
  }));
  const persistence = new ChatComposerPersistence(() => host, draftSource.publish);
  fixture.restored.mockImplementation(() => {
    persistence.restore();
    persistence.persistChangedState();
  });
  const composer = createComposerContainer();
  document.body.append(composer);
  renderComposerInto(
    composer,
    createComposerProps({
      sessionKey: host.sessionKey,
      getDraft: () => host.chatMessage,
      draftSource,
    }),
  );
  await waitForSolid(() => expect(composer.querySelector("textarea")?.value).toBe(""));
  recoveryIo.readDraft.mockResolvedValueOnce({ status: "storage-failed" });
  fixture.button("restore").click();
  await waitForSolid(() => {
    expect(fixture.element.querySelector(".chat-outbox-recovery__error")?.textContent).toBe(
      t("chat.outboxRecoveryStorageFailed"),
    );
    expect(fixture.button("restore").disabled).toBe(false);
  });
  fixture.button("restore").click();
  fixture.button("restore").click();
  await waitForSolid(() => {
    expect(recoveryIo.confirm).toHaveBeenCalledOnce();
    expect(fixture.button("restore").disabled).toBe(true);
    expect(fixture.button("discard").disabled).toBe(true);
    expect(fixture.element.querySelector(".chat-outbox-recovery__error")).toBeNull();
  });
  expect(readChatOutboxRecovery(fixture.host).entries).toHaveLength(1);
  const confirmation = await waitForConfirmDialogActions();

  const refresh = createDeferred<Awaited<ReturnType<typeof recoveryIo.prepare>>>();
  recoveryIo.prepare.mockReturnValue(refresh.promise);
  try {
    answerConfirmDialog(confirmation, "confirm");
    await waitForSolid(() => expect(fixture.restored).toHaveBeenCalledOnce());
    expect(host.chatMessage, "restored owner draft").toBe("Saved input for explicit review");
    await waitForSolid(() =>
      expect(composer.querySelector("textarea")?.value, "visible restored draft").toBe(
        "Saved input for explicit review",
      ),
    );
  } finally {
    refresh.resolve({ status: "ready", entries: [] });
  }
  await waitForSolid(() => {
    expect(fixture.restored).toHaveBeenCalledOnce();
    expect(fixture.element.querySelector(".chat-outbox-recovery-row")).toBeNull();
  });
  const stored = readStoredOutboxStore(sessionStorage, storageTargetForComposer(fixture.host));
  expect(stored.sessions["agent:main:main\u0000agent:main"]?.draft).toBe(
    "Saved input for explicit review",
  );
  expect(readChatOutboxRecovery(fixture.host).entries).toEqual([]);
  expect(fixture.request).not.toHaveBeenCalled();
});

it.each(["restore", "discard"] as const)(
  "retires a pending %s review when its Solid owner remounts",
  async (action) => {
    const confirmation = createDeferred<boolean>();
    recoveryIo.confirm.mockReturnValue(confirmation.promise);
    const fixture = await mountRecovery();
    fixture.button(action).click();
    await waitForSolid(() => expect(recoveryIo.confirm).toHaveBeenCalledOnce());

    fixture.remount();
    await waitForSolid(() => expect(fixture.button(action).disabled).toBe(false));
    confirmation.resolve(true);
    await confirmation.promise;
    await Promise.resolve();
    flush();

    expect(readChatOutboxRecovery(fixture.host).entries).toHaveLength(1);
    expect(
      readStoredOutboxStore(sessionStorage, storageTargetForComposer(fixture.host)).sessions,
    ).toEqual({});
    expect(fixture.element.querySelector(".chat-outbox-recovery__preview")?.textContent).toBe(
      "Saved input for explicit review",
    );
    expect(fixture.restored).not.toHaveBeenCalled();
    expect(fixture.request).not.toHaveBeenCalled();
  },
);

it.each(["none", "account", "draft", "queue"])(
  "reviews a draft beside a submitted message (change: %s)",
  async (change) => {
    const { host, restored, button, request } = await mountRecovery(
      "draft",
      "agent:main:main:thread:$Ab",
    );
    const item = { id: "submitted", text: "Pending", createdAt: 1 };
    host.chatQueue = [item];
    const source = readChatOutboxRecovery(host).entries;
    const confirmation = createDeferred<boolean>();
    recoveryIo.confirm.mockReturnValue(confirmation.promise);
    button("restore").click();
    await waitForSolid(() => expect(recoveryIo.confirm).toHaveBeenCalledOnce());
    if (change === "account") {
      Object.defineProperty(host.client, "recoveryScope", { value: "other" });
    } else if (change === "draft") {
      host.chatMessage = "New input";
    } else if (change === "queue") {
      host.chatQueue = [];
    }
    confirmation.resolve(true);
    if (change === "none") {
      await waitForSolid(() => expect(restored).toHaveBeenCalledOnce());
      expect(host.chatQueue).toEqual([item]);
      expect(readChatOutboxRecovery(host).entries).toEqual([]);
    } else {
      await waitForSolid(() => expect(button("restore").disabled).toBe(false));
      expect(restored).not.toHaveBeenCalled();
      expect(readChatOutboxRecovery(host).entries.map((entry) => entry.session)).toEqual(
        source.map((entry) => entry.session),
      );
    }
    expect(request).not.toHaveBeenCalled();
  },
);

it("uses the original bare address for rendered recovery draft reads and commits", async () => {
  const sessionKey = "MAIN:THREAD:$Ab";
  const storedKey = `${sessionKey}\u0000agent:main`;
  recoveryIo.confirm.mockResolvedValue(true);
  const { host, button, restored } = await mountRecovery("draft", sessionKey);
  button("restore").click();
  await waitForSolid(() => expect(restored).toHaveBeenCalledOnce());
  expect(recoveryIo.readDraft.mock.calls.map(([scope]) => scope.scopeKey)).toEqual([
    `chat:v3:${storedKey}`,
    `chat:v3:${storedKey}`,
  ]);
  const stored = readStoredOutboxStore(sessionStorage, storageTargetForComposer(host));
  expect(stored.sessions[storedKey]?.draft).toBe("Saved input for explicit review");
  expect(stored.sessions["main:thread:$Ab\u0000agent:main"]).toBeUndefined();
  expect(readChatOutboxRecovery(host).entries).toEqual([]);
});

it("blocks rendered bare-address recovery on its original durable draft", async () => {
  const sessionKey = "MAIN:THREAD:$Ab";
  const storedKey = `${sessionKey}\u0000agent:main`;
  const durableKey = `chat:v3:${storedKey}`;
  recoveryIo.confirm.mockResolvedValue(true);
  recoveryIo.readDraft.mockImplementation(async (scope) =>
    scope.scopeKey === durableKey
      ? {
          status: "found",
          draft: {
            text: "Existing durable draft",
            revision: 1,
            writeId: "occupied-original",
            attachments: [],
          },
        }
      : { status: "not-found", revision: 0 },
  );
  const { host, button, restored, element } = await mountRecovery("draft", sessionKey);
  const before = readChatOutboxRecovery(host);
  button("restore").click();
  await waitForSolid(() =>
    expect(element.querySelector(".chat-outbox-recovery__error")?.textContent).toBe(
      t("chat.outboxRecoveryConflict"),
    ),
  );
  expect(recoveryIo.readDraft).toHaveBeenCalledWith(
    expect.objectContaining({ scopeKey: durableKey }),
  );
  expect(recoveryIo.confirm).not.toHaveBeenCalled();
  expect(restored).not.toHaveBeenCalled();
  expect(readChatOutboxRecovery(host)).toEqual(before);
  expect(
    readStoredOutboxStore(sessionStorage, storageTargetForComposer(host)).sessions[storedKey],
  ).toBeUndefined();
});

it.each([
  {
    label: "requires its original destination",
    known: true,
    message:
      "This saved action belongs to another session or agent. Open its original destination to restore it. Your saved copy is unchanged.",
  },
  {
    label: "has an unverifiable destination",
    known: false,
    message:
      "This saved action’s original destination cannot be verified. Review its contents and recreate it in the intended session. Your saved copy is unchanged.",
  },
])("explains that a saved action $label", async ({ known, message }) => {
  recoveryIo.confirm.mockResolvedValue(true);
  const source = "agent:main:original";
  const fixture = await mountRecovery("queue", "agent:main:review", {
    sourceVersion: 4,
    sourceScopeKey: known ? `${source}\u0000agent:main` : "unverifiable",
    session: {
      updatedAt: 1,
      queue: [
        {
          id: "restricted",
          text: "Retained saved action",
          createdAt: 1,
          agentId: "main",
          ...(known ? { sessionKey: source } : {}),
          localCommandName: "compact",
        },
      ],
    },
  });
  const before = readChatOutboxRecovery(fixture.host);
  fixture.button("restore").click();
  await waitForSolid(() =>
    expect(fixture.element.querySelector(".chat-outbox-recovery__error")?.textContent).toBe(
      message,
    ),
  );
  expect(readChatOutboxRecovery(fixture.host)).toEqual(before);
  expect(
    readStoredOutboxStore(sessionStorage, storageTargetForComposer(fixture.host)).sessions,
  ).toEqual({});
  expect(fixture.request).not.toHaveBeenCalled();
  expect(fixture.restored).not.toHaveBeenCalled();
});
