import { showConfirmChoiceDialog } from "../../../components/confirm-dialog.ts";
import { t } from "../../../i18n/index.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { showToast } from "../../../lib/toast.ts";
import { readFileDraft, reviewRetainedFileDrafts } from "./chat-file-drafts.ts";
import {
  captureSessionWorkspaceNavigation,
  getSessionWorkspace,
  isCurrentSessionWorkspace,
  restoreSessionWorkspaceNavigation,
  selectSessionWorkspacePreview,
  sessionWorkspaceForHost,
} from "./chat-session-workspace-state.ts";
import type { SessionWorkspaceHost } from "./chat-session-workspace-types.ts";
import type { FileReaderDraftState } from "./chat-sidebar-content-types.ts";

/** Reader interaction fixes the existing tab without replacing its content or DOM key. */
export function pinSessionWorkspacePreview(state: SessionWorkspaceHost, id: string): boolean {
  const workspace = state.sessionWorkspaceState;
  const preview = workspace?.previews.find((entry) => entry.id === id);
  if (!workspace || !preview || !isCurrentSessionWorkspace(state, workspace)) {
    return false;
  }
  if (preview.pinned === false) {
    preview.pinned = true;
    workspace.previews = [...workspace.previews];
    sessionWorkspaceForHost(state).publish();
  }
  return true;
}

function closeSessionWorkspacePreview(state: SessionWorkspaceHost, id: string) {
  const workspace = getSessionWorkspace(state);
  const index = workspace.previews.findIndex((entry) => entry.id === id);
  if (index < 0) {
    return;
  }
  workspace.pendingPreview = undefined;
  workspace.previews = workspace.previews.filter((entry) => entry.id !== id);
  if (workspace.activePreviewId === id) {
    selectSessionWorkspacePreview(
      state,
      workspace.previews[Math.min(index, workspace.previews.length - 1)]?.id ?? null,
    );
  }
  sessionWorkspaceForHost(state).publish();
}

/** Reader facts are references to the native editor's operations, never another draft store. */
export function setSessionWorkspacePreviewDraft(
  state: SessionWorkspaceHost,
  id: string,
  draft: FileReaderDraftState | null,
) {
  const workspace = state.sessionWorkspaceState;
  const preview = workspace?.previews.find((entry) => entry.id === id);
  if (!workspace || !preview || !isCurrentSessionWorkspace(state, workspace)) {
    return;
  }
  if (draft && draft.file !== preview.content) {
    return;
  }
  preview.readerDraft = draft ?? undefined;
  if (draft?.dirty) {
    pinSessionWorkspacePreview(state, id);
  }
}

/** UI close path; session teardown keeps the raw close/clear operations and retained draft guard. */
export async function requestCloseSessionWorkspacePreview(
  state: SessionWorkspaceHost,
  id: string,
): Promise<boolean> {
  const workspace = state.sessionWorkspaceState;
  const preview = workspace?.previews.find((entry) => entry.id === id);
  if (!workspace || !preview) {
    return true;
  }
  if (!isCurrentSessionWorkspace(state, workspace)) {
    return false;
  }
  const file = preview.content;
  const current = () =>
    isCurrentSessionWorkspace(state, workspace) &&
    workspace.previews.includes(preview) &&
    preview.content === file;
  const reveal = () => {
    if (!current()) {
      return;
    }
    showSessionWorkspacePreviewReader(state, id);
    state.handleOpenSidebar({
      ...file,
      fileTab: {
        id,
        label: preview.label,
        disposition: preview.pinned === false ? "preview" : "pinned",
      },
    });
  };
  if (file.kind === "file" && (readFileDraft(file) || preview.readerDraft?.saving)) {
    const draft = preview.readerDraft;
    if (draft?.saving) {
      return false;
    }
    if (!file.edit || !draft || draft.file !== file || !draft.editing) {
      // Read-only readers do not restore retained edits. Their no-op Discard
      // cannot settle them; the draft owner exposes the recoverable bytes.
      await reviewRetainedFileDrafts({ file, isCurrent: current });
      if (!current() || readFileDraft(file)) {
        return false;
      }
    } else {
      try {
        const choice = await showConfirmChoiceDialog({
          title: t("chat.sidePanel.closeFileChanges", { file: preview.label }),
          message: t("chat.detailPanel.discardBody"),
          confirmLabel: t("common.save"),
          alternativeLabel: t("chat.detailPanel.discard"),
          cancelLabel: t("common.cancel"),
        });
        if (!choice || !current()) {
          return false;
        }
        const settled = choice === "confirm" ? await draft.save() : draft.discard();
        if (!current()) {
          return false;
        }
        if (!settled || readFileDraft(file)) {
          reveal();
          return false;
        }
      } catch (error) {
        if (current()) {
          reveal();
          showToast({ severity: "error", message: formatUiError(error) });
        }
        return false;
      }
    }
  }
  if (!current()) {
    return false;
  }
  const opener = preview.transcriptAttachmentOpen?.opener;
  if (opener?.isConnected && workspace.activePreviewId === id && workspace.previews.length === 1) {
    const active = opener.ownerDocument.activeElement;
    const pane = opener.closest("openclaw-chat-pane");
    if (
      pane &&
      active?.closest("openclaw-chat-pane") === pane &&
      active.closest(".tabstrip-tab__close, .chat-files-panel__reader")
    ) {
      opener.focus({ preventScroll: true });
    }
  }
  closeSessionWorkspacePreview(state, id);
  return !workspace.previews.includes(preview);
}

/** Breadcrumb navigation changes the same tab's view; the keyed reader stays retained. */
export function browseSessionWorkspacePreviewPath(
  state: SessionWorkspaceHost,
  id: string,
  path: string,
): boolean {
  const workspace = state.sessionWorkspaceState;
  const preview = workspace?.previews.find((entry) => entry.id === id);
  if (
    !workspace ||
    !preview ||
    workspace.activePreviewId !== id ||
    !isCurrentSessionWorkspace(state, workspace)
  ) {
    return false;
  }
  const navigation = captureSessionWorkspaceNavigation(workspace);
  preview.catalogNavigation = {
    ...navigation,
    browserPath: path,
    browserSearch: "",
    searchOpen: false,
    filter: "all",
    treeVisible: true,
    treeScroll: 0,
    expandedPaths: [...new Set([...navigation.expandedPaths, path])],
  };
  preview.catalogVisible = true;
  restoreSessionWorkspaceNavigation(state, preview.catalogNavigation);
  return true;
}

function showSessionWorkspacePreviewReader(state: SessionWorkspaceHost, id: string): boolean {
  const workspace = state.sessionWorkspaceState;
  const preview = workspace?.previews.find((entry) => entry.id === id);
  if (!workspace || !preview || !isCurrentSessionWorkspace(state, workspace)) {
    return false;
  }
  preview.catalogVisible = false;
  selectSessionWorkspacePreview(state, id);
  return true;
}
