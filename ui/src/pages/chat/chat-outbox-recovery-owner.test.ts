// @vitest-environment jsdom
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import { createComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { loadDurableComposerStore } from "../../lib/chat/composer-draft-store.ts";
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
import { PaneOutboxRecovery } from "./chat-outbox-recovery-loader.tsx";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatComposerPersistenceState } from "./composer-persistence-state.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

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
  companion?: StoredComposerRecovery,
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
    recovery?.session.draft ??
    recovery?.session.queue?.[0]?.text ??
    (kind === "draft" ? "Saved input for explicit review" : "Saved queued input");
  const target = recovery
    ? storageTargetForComposer(host)
    : storageTargetForGateway(host.settings.gatewayUrl);
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: host.settings.gatewayUrl,
      recovery: recovery ? { fixture: recovery, companion } : {},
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

const archiveScenarios = [
  "restore",
  "receipt",
  "changed version",
  "other empty chat",
  "attachment-only",
  "late image",
  "stale snapshot",
  "opening drafts",
] as const;

it.each(archiveScenarios)(
  "recovers a split v4 archive without duplicate sends (%s)",
  async (operation) => {
    const ordinary = {
      id: "ordinary",
      text: "Saved queued input",
      createdAt: 1,
      sessionKey: "agent:main:main",
      agentId: "main",
      routingSessionKey: "agent:main:main",
      storageScope: JSON.stringify(["ws://recovery-owner.test", "test-recovery-scope"]),
      sendState: "failed" as const,
      sendAttempts: 0,
    };
    const interrupt = {
      ...ordinary,
      id: "interrupt",
      text: "Captured input",
      createdAt: 2,
      queueMode: "interrupt" as const,
      offlineTarget: "captured" as const,
      sendState: "held" as const,
      sendAttempts: 2,
      sendRunId: "captured-delivery",
      sessionId: "current-session",
      expectedLeafEntryId: "original-leaf",
    };
    const sourceScopeKey = "agent:main:main\u0000agent:main";
    if (operation === "other empty chat") {
      const { host, button, element, restored, request } = await mountRecovery(
        "draft",
        "agent:main:empty",
        {
          sourceVersion: 4,
          sourceScopeKey,
          session: { updatedAt: 3, draft: "Saved draft", queue: [interrupt] },
        },
      );
      expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(2);
      recoveryIo.confirm.mockResolvedValue(true);
      button("restore").click();
      await waitForSolid(() => expect(restored).toHaveBeenCalledOnce());
      expect(recoveryIo.confirm.mock.calls[0]?.[0].details).toBe("Saved draft");
      const saved = readStoredOutboxStore(sessionStorage, storageTargetForComposer(host));
      expect(saved.sessions["agent:main:empty\u0000agent:main"]?.draft).toBe("Saved draft");
      expect(readChatOutboxRecovery(host).entries).toMatchObject([
        {
          session: {
            queue: [
              {
                id: interrupt.id,
                routingSessionKey: interrupt.routingSessionKey,
                sendRunId: interrupt.sendRunId,
                sendState: "held",
              },
            ],
          },
        },
      ]);
      expect(request).not.toHaveBeenCalled();
      return;
    }
    if (operation === "opening drafts") {
      const opening = createDeferred<Awaited<ReturnType<typeof recoveryIo.prepare>>>();
      recoveryIo.prepare.mockReturnValue(opening.promise);
      const ready = { status: "ready" as const, entries: [] };
      try {
        const { element, request } = await mountRecovery(
          "draft",
          ordinary.sessionKey,
          {
            sourceVersion: 4,
            sourceScopeKey,
            session: { updatedAt: 4, draft: "Independent draft" },
          },
          {
            sourceVersion: 4,
            sourceScopeKey,
            session: { updatedAt: 3, queue: [ordinary, interrupt] },
          },
        );
        expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(1);
        expect(element.textContent).not.toContain(ordinary.text);
        opening.resolve(ready);
        await waitForSolid(() => expect(element.textContent).toContain(ordinary.text));
        expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(2);
        expect(request).not.toHaveBeenCalled();
      } finally {
        opening.resolve(ready);
      }
      return;
    }
    if (
      operation === "attachment-only" ||
      operation === "late image" ||
      operation === "stale snapshot"
    ) {
      installOutboxBrowserStorage();
      const store = await vi.importActual<DraftStore>(
        "../../lib/chat/composer-draft-store.runtime.ts",
      );
      recoveryIo.prepare.mockImplementation(store.prepareDurableComposerRecovery);
      recoveryIo.readDraft.mockImplementation(store.readDurableComposerDraft);
      const scope = {
        gatewayOwner: "ws://recovery-owner.test",
        recoveryScope: "test-recovery-scope",
        scopeKey: `chat:v3:${sourceScopeKey}`,
      };
      const saveImage = async () => {
        const attachments = [{ blob: new Blob(["image"]), mimeType: "image/png" }];
        expect(
          await store.writeDurableComposerDraft(
            scope,
            { revision: 1, text: "", attachments },
            { expectedRevision: 0, writeId: "photo" },
          ),
        ).toMatchObject({ status: "persisted" });
      };
      const empty = "agent:main:empty";
      const late = operation !== "attachment-only";
      if (operation === "late image") {
        await loadDurableComposerStore();
      } else {
        if (operation === "stale snapshot") {
          recoveryIo.prepare.mockResolvedValueOnce(
            await store.prepareDurableComposerRecovery(scope),
          );
        }
        await saveImage();
      }
      const { host, button, element, restored, request } = await mountRecovery(
        "draft",
        late ? ordinary.sessionKey : empty,
        {
          sourceVersion: 4,
          sourceScopeKey,
          session: { updatedAt: 3, draft: "Saved draft", queue: [interrupt] },
        },
      );
      if (late) {
        expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(1);
        if (operation === "late image") {
          await saveImage();
        } else {
          button("restore").click();
          await waitForSolid(() =>
            expect(element.querySelector('[role="alert"]')?.textContent).toBe(
              t("chat.outboxRecoveryConflict"),
            ),
          );
        }
        await waitForSolid(() => {
          expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(2);
          expect(button("restore").disabled).toBe(false);
        });
        expect(recoveryIo.confirm).not.toHaveBeenCalled();
        expect(restored).not.toHaveBeenCalled();
        host.sessionKey = empty;
      }
      recoveryIo.confirm.mockResolvedValue(true);
      button("restore").click();
      await waitForSolid(() => expect(recoveryIo.confirm).toHaveBeenCalledOnce());
      expect(recoveryIo.confirm.mock.calls[0]?.[0].details).toBe("Saved draft");
      await waitForSolid(() => expect(restored).toHaveBeenCalledOnce());
      const saved = readStoredOutboxStore(sessionStorage, storageTargetForComposer(host));
      expect(saved.sessions["agent:main:empty\u0000agent:main"]?.draft).toBe("Saved draft");
      expect(readChatOutboxRecovery(host).entries).toMatchObject([
        { session: { queue: [{ sendRunId: interrupt.sendRunId, sendState: "held" }] } },
      ]);
      expect(await store.readDurableComposerDraft(scope)).toMatchObject({
        status: "found",
        draft: { text: "", attachments: [{ mimeType: "image/png" }] },
      });
      expect(request).not.toHaveBeenCalled();
      return;
    }
    const { host, element, button, restored, request } = await mountRecovery(
      "queue",
      "agent:main:main",
      {
        sourceVersion: 4,
        sourceScopeKey,
        session: { updatedAt: 3, queue: [ordinary, interrupt] },
      },
    );
    const target = storageTargetForComposer(host);
    expect(element.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(1);
    expect(Object.values(readStoredOutboxStore(sessionStorage, target).recovery)).toHaveLength(2);
    if (operation === "changed version") {
      const confirmation = createDeferred<boolean>();
      recoveryIo.confirm.mockReturnValue(confirmation.promise);
      button("restore").click();
      await waitForSolid(() => expect(recoveryIo.confirm).toHaveBeenCalledTimes(1));
      const stored = readStoredOutboxStore(sessionStorage, target);
      const part = Object.values(stored.recovery).find((entry) =>
        entry.session.queue?.some((item) => item.id === "interrupt"),
      )!;
      part.sourceVersion = 3;
      const changed = JSON.stringify(stored);
      sessionStorage.setItem(target.key, changed);
      confirmation.resolve(true);
      await waitForSolid(() =>
        expect(element.querySelector(".chat-outbox-recovery__error")?.textContent).toBe(
          t("chat.outboxRecoveryConflict"),
        ),
      );
      expect(sessionStorage.getItem(target.key)).toBe(changed);
      expect(restored).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      return;
    }
    if (operation === "receipt") {
      const owner = chatRunPresentation(host);
      owner.publish();
      const reads = recoveryIo.prepare.mock.calls.length;
      host.chatMessages = [
        { role: "user", __openclaw: { id: null, seq: null, idempotencyKey: "captured-delivery" } },
      ];
      owner.publish();
      await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalledTimes(reads + 1));
      expect(readChatOutboxRecovery(host).entries[0]?.session.queue).toHaveLength(2);
      host.chatMessages = [
        { role: "user", __openclaw: { id: "receipt", idempotencyKey: "captured-delivery" } },
      ];
      owner.publish();
      await waitForSolid(() =>
        expect(readChatOutboxRecovery(host).entries[0]?.session.queue).toEqual([ordinary]),
      );
      expect(Object.values(readStoredOutboxStore(sessionStorage, target).recovery)).toHaveLength(1);
      expect(restored).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      return;
    }
    recoveryIo.confirm.mockResolvedValue(true);
    button("restore").click();
    await waitForSolid(() => expect(restored).toHaveBeenCalledTimes(1));
    expect(recoveryIo.confirm).toHaveBeenCalledTimes(1);
    expect(readChatOutboxRecovery(host).entries).toEqual([]);
    expect(
      readStoredOutboxStore(sessionStorage, target).sessions[sourceScopeKey]?.queue,
    ).toMatchObject([
      ordinary,
      {
        ...interrupt,
        storageScope: JSON.stringify([
          "ws://recovery-owner.test",
          "test-recovery-scope",
          "interrupt",
        ]),
      },
    ]);
    expect(request).not.toHaveBeenCalled();
  },
);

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
