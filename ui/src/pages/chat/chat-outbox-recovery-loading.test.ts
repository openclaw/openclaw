// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import * as draftDatabase from "../../lib/chat/control-ui-database.runtime.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import {
  notifyStoredChatOutboxChanges,
  storageTargetForGateway,
} from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { PaneOutboxRecovery as RecoveryLoader } from "./chat-outbox-recovery-loader.tsx";
import { PaneOutboxRecovery } from "./chat-outbox-recovery.tsx";
import { chatRunPresentation } from "./chat-run-presentation.ts";

type DraftStore = typeof import("../../lib/chat/composer-draft-store.runtime.ts");
const recoveryIo = vi.hoisted(() => ({
  loadRows: vi.fn<() => Promise<void>>(),
  loadMutations: vi.fn<() => Promise<void>>(),
  confirm: vi.fn<(typeof import("../../components/confirm-dialog.ts"))["showConfirmDialog"]>(),
  prepare: vi.fn<DraftStore["prepareDurableComposerRecovery"]>(),
}));
// mock-isolation: Hold only optional recovery presentation; the storage owner stays real.
vi.mock("./chat-outbox-recovery-content.tsx", async (importOriginal) => {
  await recoveryIo.loadRows();
  return importOriginal<typeof import("./chat-outbox-recovery-content.tsx")>();
});
// mock-isolation: Delay the real mutation owner to exercise connection and pane retirement.
vi.mock("../../lib/chat/outbox-recovery-mutations.runtime.ts", async (importOriginal) => {
  await recoveryIo.loadMutations();
  return importOriginal<typeof import("../../lib/chat/outbox-recovery-mutations.runtime.ts")>();
});
// mock-isolation: Keep the existing confirmation contract while observing exact admission.
vi.mock("../../components/confirm-dialog.ts", () => ({ showConfirmDialog: recoveryIo.confirm }));
// mock-isolation: This test exercises real session-storage recovery independently of IDB.
vi.mock("../../lib/chat/composer-draft-store.runtime.ts", () => ({
  prepareDurableComposerRecovery: recoveryIo.prepare,
}));

function createHost(name: string) {
  const request = vi.fn(async () => ({}));
  const host: Parameters<typeof PaneOutboxRecovery>[0]["state"] = {
    settings: { gatewayUrl: `ws://${name}.test` },
    connected: true,
    client: createTestGatewayClient(request),
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
    sessionKey: "agent:main:main",
    currentSessionId: "current-session",
    connectionEpoch: 1,
    chatMessage: "",
    chatAttachments: [],
    chatQueue: [],
    chatMessages: [],
  };
  return { host, request };
}
function seedRecovery(host: ReturnType<typeof createHost>["host"], text: string, queued = false) {
  const target = storageTargetForGateway(host.settings.gatewayUrl);
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      recovery: {},
      sessions: {
        [queued ? "agent:main:main\u0000agent:main" : "global\u0000agent:main"]: {
          ...(queued
            ? {
                queue: [
                  {
                    id: "queued-input",
                    text,
                    createdAt: 1,
                    sendRunId: "pending-delivery",
                    sessionId: host.currentSessionId,
                  },
                ],
              }
            : { draft: text }),
          draftRevision: 1,
          updatedAt: 1,
        },
      },
    }),
  );
}
function mountRecovery(host: ReturnType<typeof createHost>["host"]) {
  const restored = vi.fn();
  const view = mountSolid(PaneOutboxRecovery, {
    state: host,
    identity: host.settings.gatewayUrl,
    onRestored: restored,
  });
  document.body.append(view.container);
  return { view, restored };
}

it("keeps recovery discovery, errors and receipt retirement live while its rows load", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  recoveryIo.prepare.mockResolvedValue({ status: "ready", entries: [] });
  const loading = createDeferred();
  const mutationsLoading = createDeferred();
  recoveryIo.loadMutations.mockReturnValue(mutationsLoading.promise);
  recoveryIo.loadRows.mockReturnValue(loading.promise);
  const views: ReturnType<typeof mountRecovery>[] = [];
  recoveryIo.confirm.mockResolvedValue(true);
  onTestFinished(async () => {
    loading.resolve();
    mutationsLoading.resolve();
    await vi.dynamicImportSettled();
    for (const fixture of views) {
      fixture.view.dispose();
    }
    vi.unstubAllGlobals();
  });

  const empty = createHost("recovery-empty");
  const emptyView = mountRecovery(empty.host);
  views.push(emptyView);
  await waitForSolid(() => expect(recoveryIo.prepare).toHaveBeenCalled());
  expect(emptyView.view.container.querySelector(".chat-outbox-recovery")).toBeNull();
  expect(recoveryIo.loadRows).not.toHaveBeenCalled();
  expect(recoveryIo.loadMutations).not.toHaveBeenCalled();
  emptyView.view.dispose();

  recoveryIo.prepare.mockResolvedValue({ status: "storage-failed" });
  const errorOnly = mountRecovery(createHost("recovery-error").host);
  views.push(errorOnly);
  await waitForSolid(() =>
    expect(
      errorOnly.view.container.querySelector(".chat-outbox-recovery__error")?.textContent,
    ).toBe(t("chat.outboxRecoveryStorageFailed")),
  );
  expect(recoveryIo.loadRows).not.toHaveBeenCalled();
  expect(recoveryIo.loadMutations).not.toHaveBeenCalled();
  errorOnly.view.dispose();
  recoveryIo.prepare.mockResolvedValue({ status: "ready", entries: [] });

  const retired = createHost("recovery-retired");
  seedRecovery(retired.host, "Retired owner input");
  const retiredView = mountRecovery(retired.host);
  views.push(retiredView);
  await waitForSolid(() => expect(recoveryIo.loadRows).toHaveBeenCalledOnce());
  const retiredRecord = JSON.stringify(readChatOutboxRecovery(retired.host));
  const successor = createHost("recovery-successor");
  successor.host.chatMessage = "New owner draft";
  retiredView.view.update({
    state: successor.host,
    identity: "new-owner",
    onRestored: retiredView.restored,
  });

  const retiredReceipts: Array<{
    host: ReturnType<typeof createHost>["host"];
    record: string;
    view: ReturnType<typeof mountRecovery>;
  }> = [];
  for (const reason of ["removed", "reconnect"] as const) {
    const expired = createHost(`recovery-expired-${reason}`);
    seedRecovery(expired.host, "Retain this receipt", true);
    expired.host.chatMessages = [
      { role: "user", __openclaw: { id: "delivered", idempotencyKey: "pending-delivery" } },
    ];
    const expiredView = mountRecovery(expired.host);
    views.push(expiredView);
    await waitForSolid(() => expect(recoveryIo.loadMutations).toHaveBeenCalledOnce());
    await waitForSolid(() =>
      expect(expiredView.view.container.querySelector(".chat-outbox-recovery")).not.toBeNull(),
    );
    await waitForSolid(() =>
      expect(recoveryIo.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayOwner: expired.host.settings.gatewayUrl }),
      ),
    );
    retiredReceipts.push({
      host: expired.host,
      view: expiredView,
      record: JSON.stringify(readChatOutboxRecovery(expired.host)),
    });
    if (reason === "removed") {
      expiredView.view.dispose();
    } else {
      expired.host.connectionEpoch! += 1;
    }
  }
  mutationsLoading.resolve();
  await import("../../lib/chat/outbox-recovery-mutations.runtime.ts");
  for (const { host, record, view } of retiredReceipts) {
    expect(JSON.stringify(readChatOutboxRecovery(host))).toBe(record);
    view.view.dispose();
  }
  const delivered = createHost("recovery-delivered");
  seedRecovery(delivered.host, "Already delivered input", true);
  const deliveredView = mountRecovery(delivered.host);
  views.push(deliveredView);
  await waitForSolid(() =>
    expect(recoveryIo.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayOwner: delivered.host.settings.gatewayUrl }),
    ),
  );
  expect(readChatOutboxRecovery(delivered.host).entries).toHaveLength(1);
  delivered.host.chatMessages = [
    { role: "user", __openclaw: { id: "delivered", idempotencyKey: "pending-delivery" } },
  ];
  chatRunPresentation(delivered.host).publish();
  await waitForSolid(() => expect(readChatOutboxRecovery(delivered.host).entries).toEqual([]));

  const current = createHost("recovery-current");
  current.host.chatMessage = "Keep this composer draft";
  seedRecovery(current.host, "Recovery requiring explicit review");
  const currentView = mountRecovery(current.host);
  views.push(currentView);
  await waitForSolid(() =>
    expect(recoveryIo.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ gatewayOwner: current.host.settings.gatewayUrl }),
    ),
  );
  expect(readChatOutboxRecovery(current.host).entries).toHaveLength(1);
  expect(recoveryIo.loadRows).toHaveBeenCalledOnce();
  expect(recoveryIo.confirm).not.toHaveBeenCalled();
  const currentRecord = JSON.stringify(readChatOutboxRecovery(current.host));
  loading.resolve();
  await waitForSolid(() =>
    expect(
      currentView.view.container.querySelector(".chat-outbox-recovery__preview")?.textContent,
    ).toBe("Recovery requiring explicit review"),
  );
  expect(recoveryIo.loadRows).toHaveBeenCalledOnce();
  expect(current.host.chatMessage).toBe("Keep this composer draft");
  expect(JSON.stringify(readChatOutboxRecovery(current.host))).toBe(currentRecord);
  expect(retiredView.view.container.querySelector(".chat-outbox-recovery")).toBeNull();
  expect(deliveredView.view.container.querySelector(".chat-outbox-recovery")).toBeNull();
  expect(retiredView.restored).not.toHaveBeenCalled();
  expect(JSON.stringify(readChatOutboxRecovery(retired.host))).toBe(retiredRecord);
  const discard = [...currentView.view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === t("chat.outboxRecoveryDelete"),
  );
  expectDefined(discard, "recovery discard action").click();
  await waitForSolid(() => expect(readChatOutboxRecovery(current.host).entries).toEqual([]));
  expect(recoveryIo.confirm).toHaveBeenCalledOnce();
  expect(currentView.restored).not.toHaveBeenCalled();
  expect(current.host.chatMessage).toBe("Keep this composer draft");
  expect(retiredView.view.container.querySelector(".chat-outbox-recovery")).toBeNull();
  expect(deliveredView.view.container.querySelector(".chat-outbox-recovery")).toBeNull();
  expect(current.request).not.toHaveBeenCalled();
  expect(retired.request).not.toHaveBeenCalled();
  expect(delivered.request).not.toHaveBeenCalled();
});

it("publishes new tab recovery while the empty pane waits for draft storage", async () => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const { host, request } = createHost("recovery-opening");
  const checking = createDeferred<boolean>();
  const presence = vi
    .spyOn(draftDatabase, "hasStoredComposerDrafts")
    .mockReturnValueOnce(checking.promise);
  const restored = vi.fn();
  const view = mountSolid(RecoveryLoader, {
    state: host,
    identity: host.settings.gatewayUrl,
    onRestored: restored,
  });
  document.body.append(view.container);
  try {
    await waitForSolid(() => expect(presence).toHaveBeenCalled());
    expect(view.container.querySelector(".chat-outbox-recovery-row")).toBeNull();
    seedRecovery(host, "Independent tab input");
    notifyStoredChatOutboxChanges();
    await waitForSolid(() => expect(view.container.textContent).toContain("Independent tab input"));
    checking.resolve(false);
    await checking.promise;
    await vi.dynamicImportSettled();
    expect(view.container.querySelectorAll(".chat-outbox-recovery-row")).toHaveLength(1);
    expect(restored).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  } finally {
    checking.resolve(false);
    view.dispose();
    presence.mockRestore();
    vi.unstubAllGlobals();
  }
});
