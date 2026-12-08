/* @vitest-environment jsdom */

import { createRoot, createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { canReloadControlUiDocument } from "../../app/document-reload-guard.ts";
import * as confirmDialog from "../../components/confirm-dialog.ts";
import * as inputDialog from "../../components/input-dialog.tsx";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { showToast } from "../../lib/toast.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import {
  activePlacementSession,
  createTestChatPane,
  runPaneHeaderAction,
} from "./chat-pane.test-support.ts";
import {
  readFileDraft,
  reviewRetainedFileDrafts,
  setFileDraft,
} from "./components/chat-file-drafts.ts";
import { createSessionWorkspaceHost } from "./components/chat-session-workspace-host.test-support.ts";
import {
  requestCloseSessionWorkspacePreview,
  setSessionWorkspacePreviewDraft,
} from "./components/chat-session-workspace-reader.ts";
import {
  getSessionWorkspace,
  openSessionWorkspacePreview,
} from "./components/chat-session-workspace-state.ts";
import type { SessionWorkspaceHost } from "./components/chat-session-workspace-types.ts";
import type { FileSidebarContent } from "./components/chat-sidebar-content-types.ts";
import { ChatSubagentMobileHeader } from "./components/chat-subagent-mobile-header.tsx";
import * as draftDialog from "./components/file-draft-recovery-dialog-loading.tsx";
import * as stopDialog from "./components/session-worker-stop-dialog.tsx";

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/toast.ts")>()),
  showToast: vi.fn(),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function paneFor(row: GatewaySessionRow) {
  const request = vi.fn(async () => ({}));
  const fixture = createTestChatPane({ client: createGatewayBrowserClientFixture({ request }) });
  fixture.pane.presented = true;
  fixture.state.sessionKey = row.key;
  fixture.state.currentSessionId = row.sessionId ?? null;
  fixture.state.sessionsResult = sessionsResult([row]);
  return { ...fixture, request };
}

function mobileHeader(target = () => "sample-run") {
  const onConfirm = vi.fn();
  const view = mountSolid(() => (
    <ChatSubagentMobileHeader
      sessionKey="agent:main:subagent:sample"
      title="Sample worker"
      backLabel="Back"
      onBack={() => {}}
      stop={{
        target: target(),
        label: "Stop",
        accessibleLabel: "Stop sample worker",
        disabled: false,
        pending: false,
        confirmation: {
          title: "Stop",
          message: "Stop sample worker?",
          confirmLabel: "Stop",
          cancelLabel: "Cancel",
        },
        onConfirm,
      }}
    />
  ));
  const button = () =>
    view.container.querySelector<HTMLButtonElement>(".chat-subagents-mobile__stop");
  const alert = () => view.container.querySelector('[role="alert"]');
  return { onConfirm, button: button()!, currentButton: button, alert };
}

it("reports a worker-stop dialog preparation failure without admitting a stop", async () => {
  const row = activePlacementSession();
  const { pane, state, request } = paneFor(row);
  vi.spyOn(stopDialog, "showSessionWorkerStopDialog").mockRejectedValueOnce(
    new Error("Worker confirmation unavailable"),
  );
  await pane.changeHeaderPlacement(row, "reclaim");
  expect(state.chatError).toBe("Worker confirmation unavailable");
  expect(request).not.toHaveBeenCalled();
  expect(pane.headerPresentation.placementReclaimingKey).toBeNull();
});

it.each([false, true])("scopes a new-group preparation failure (retired=%s)", async (retired) => {
  const row: GatewaySessionRow = {
    key: "agent:main:group",
    sessionId: "group-session",
    kind: "direct",
  };
  const { pane, state } = paneFor(row);
  const preparation = createDeferred<string | null>();
  const dialog = vi.spyOn(inputDialog, "showInputDialog").mockReturnValueOnce(preparation.promise);
  const operation = runPaneHeaderAction(pane, { kind: "new-group" }, row);
  await waitForSolid(() => expect(dialog).toHaveBeenCalledOnce());
  if (retired) {
    pane.presented = false;
  }
  preparation.reject(new Error("Group dialog unavailable"));
  await operation;
  expect(state.chatError).toBe(retired ? null : "Group dialog unavailable");
});

it("shows a mobile confirmation failure, then lets the same Stop control retry", async () => {
  const confirmation = createDeferred<boolean>();
  const dialog = vi
    .spyOn(confirmDialog, "showConfirmDialog")
    .mockReturnValueOnce(confirmation.promise)
    .mockResolvedValueOnce(true);
  const { onConfirm, button, currentButton, alert } = mobileHeader();
  button.click();
  await waitForSolid(() => expect(dialog).toHaveBeenCalledOnce());
  expect(button.disabled).toBe(false);
  confirmation.reject(new Error("Confirmation unavailable"));
  await waitForSolid(() => expect(alert()?.textContent).toBe("Confirmation unavailable"));
  expect(onConfirm).not.toHaveBeenCalled();
  button.click();
  await waitForSolid(() => expect(onConfirm).toHaveBeenCalledOnce());
  await waitForSolid(() => expect(alert()).toBeNull());
  expect(currentButton()).toBe(button);
});

it("drops a mobile preparation failure when the retained header changes runs", async () => {
  const confirmation = createDeferred<boolean>();
  vi.spyOn(confirmDialog, "showConfirmDialog").mockReturnValueOnce(confirmation.promise);
  const [target, setTarget] = createRoot((dispose) => {
    onTestFinished(dispose);
    return createSignal("first-run");
  });
  const { onConfirm, button, currentButton, alert } = mobileHeader(target);
  button.click();
  setTarget("replacement-run");
  confirmation.reject(new Error("Retired confirmation unavailable"));
  await expect(confirmation.promise).rejects.toThrow("Retired confirmation unavailable");
  await waitForSolid(() => expect(alert()).toBeNull());
  expect(currentButton()).toBe(button);
  expect(onConfirm).not.toHaveBeenCalled();
});

function dirtyPreview(editable: boolean) {
  const state: SessionWorkspaceHost = createSessionWorkspaceHost();
  const file: FileSidebarContent = {
    kind: "file",
    path: "notes.md",
    name: "notes.md",
    content: "Original",
    ...(editable ? { edit: { hash: "original", save: vi.fn(), fetchLatest: vi.fn() } } : {}),
  };
  const preview = openSessionWorkspacePreview(state, "file:notes.md", "notes.md", file);
  setFileDraft(file, { content: "Unsaved notes", expectedHash: "original" });
  onTestFinished(() => setFileDraft(file, null));
  const save = vi.fn();
  const discard = vi.fn();
  setSessionWorkspacePreviewDraft(state, preview.id, {
    file,
    editing: editable,
    dirty: true,
    saving: false,
    save,
    discard,
  });
  return { state, file, preview, save, discard };
}

it("retains dirty workspace content when the close confirmation cannot open", async () => {
  const message = "Close dialog unavailable";
  const { state, file, preview, save, discard } = dirtyPreview(true);
  vi.spyOn(confirmDialog, "showConfirmChoiceDialog").mockRejectedValueOnce(new Error(message));
  expect(await requestCloseSessionWorkspacePreview(state, preview.id)).toBe(false);
  expect(getSessionWorkspace(state).previews).toContain(preview);
  expect(readFileDraft(file)?.content).toBe("Unsaved notes");
  expect(save).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenCalledWith({ severity: "error", message });
});

it("keeps reload blocked and retries retained-draft review after preparation failure", async () => {
  const message = "Draft review unavailable";
  const { file } = dirtyPreview(false);
  const review = vi
    .spyOn(draftDialog, "reviewFileDrafts")
    .mockRejectedValueOnce(new Error(message))
    .mockResolvedValueOnce(undefined);
  expect(canReloadControlUiDocument(true)).toBe(false);
  const toast = vi.mocked(showToast).mock.calls.at(-1)?.[0];
  expect(toast?.onAction).toBeDefined();
  toast!.onAction!();
  await waitForSolid(() => expect(showToast).toHaveBeenCalledWith({ severity: "error", message }));
  expect(readFileDraft(file)?.content).toBe("Unsaved notes");
  expect(canReloadControlUiDocument()).toBe(false);
  await reviewRetainedFileDrafts();
  expect(review).toHaveBeenCalledTimes(2);
});
