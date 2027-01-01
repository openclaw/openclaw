import {
  buildOutgoingVariantUrl,
  parseManagedOutgoingArtifactId,
} from "../../../../../src/gateway/managed-outgoing-artifact-id.ts";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import { SESSION_FILES_DISPLAY_DEFAULTS } from "../../../app/settings-contract.ts";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerFilePreviewEnglish } from "../../../i18n/locales/en-file-preview.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { showToast } from "../../../lib/toast.ts";
import { isManagedOutgoingMediaSource } from "./chat-message-attachment-availability.ts";
import type { WorkspaceFileSearchTarget } from "./chat-message-media-actions.ts";
import { resolveSessionWorkspaceDiff } from "./chat-session-workspace-diff.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import { openWorkspaceItem } from "./chat-session-workspace-preview.ts";
import {
  captureSessionWorkspaceNavigation,
  clearWorkspaceTimer,
  getSessionWorkspace,
  isCurrentSessionWorkspace,
  loadSessionWorkspace,
  loadSessionWorkspaceArtifacts,
  refreshSessionWorkspaceState,
  selectSessionWorkspacePreview,
  sessionWorkspaceForHost,
} from "./chat-session-workspace-state.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";
import type {
  SidebarSelection,
  TranscriptAttachments,
  WorkspaceFileLinkTarget,
} from "./chat-sidebar-content-types.ts";

registerChatSessionEnglish();

registerFilePreviewEnglish();

export { retireSessionWorkspaceCheckout } from "./chat-session-workspace-state.ts";
export type { SessionWorkspaceHost } from "./chat-session-workspace-types.ts";

export function refreshSessionWorkspace(state: SessionWorkspaceHost, refreshFiles: boolean) {
  const retired = refreshSessionWorkspaceState(state, refreshFiles);
  if (retired) {
    const next = resolveSessionDiffSidebarContent(state);
    if (next?.kind === "session-diff" && next.owner === retired.owner) {
      next.uncommitted = retired.uncommitted;
    }
    if (state.sidebarContent === retired) {
      state.sidebarContent = next;
    }
  }
  sessionWorkspaceForHost(state).publish();
}

async function readWorkspaceModule<Module, T>(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  load: () => Promise<Module>,
  read: (runtime: Module) => Promise<T>,
): Promise<T | null> {
  const client = state.client;
  const runtime = await retryControlUiImport(load);
  return state.connected && state.client === client && isCurrentSessionWorkspace(state, workspace)
    ? read(runtime)
    : null;
}

export function readWorkspaceContent<T>(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  read: (runtime: typeof import("./chat-session-workspace-content.runtime.ts")) => Promise<T>,
) {
  return readWorkspaceModule(
    state,
    workspace,
    () => import("./chat-session-workspace-content.runtime.ts"),
    read,
  );
}

function openFile(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  path: string,
  opts: {
    line?: number | null;
    requestPath?: string;
    sessionKey?: string;
    agentId?: string;
    disposition?: "pinned" | "preview";
    intent?: "navigate";
    messageEntryId?: string;
    relativeTo?: WorkspaceFileLinkTarget["relativeTo"];
    searchBareName?: boolean;
  } = {},
) {
  const requestPath = opts.requestPath ?? path;
  const sessionKey = opts.sessionKey ?? workspace.sessionKey;
  const agentId =
    opts.agentId ??
    (opts.sessionKey ? parseAgentSessionKey(opts.sessionKey)?.agentId : workspace.agentId);
  const viewingSession = sessionKey === workspace.sessionKey;
  const lookup = opts.searchBareName ? "file-search" : "file";
  const draftScope = state.sessionWorkspaceDraftScope;
  const draftContext = state.sessionWorkspaceDraftContext;
  const gatewayUrl = state.settings?.gatewayUrl ?? "";
  return openWorkspaceItem(
    state,
    workspace,
    viewingSession && !opts.messageEntryId
      ? `${lookup}:${requestPath}`
      : JSON.stringify([lookup, sessionKey, requestPath, opts.messageEntryId]),
    () =>
      readWorkspaceContent(state, workspace, (runtime) =>
        runtime.loadSessionWorkspaceFileContent(
          state,
          workspace,
          {
            requestPath,
            sessionKey,
            agentId,
            messageEntryId: opts.messageEntryId,
            line: opts.line,
            draftScope,
            draftContext,
            gatewayUrl,
            relativeTo: opts.relativeTo,
            searchBareName: opts.searchBareName,
          },
          () => refreshSessionWorkspace(state, true),
        ),
      ),
    `Couldn’t load ${path}. Check that the file still exists.`,
    {
      line: opts.line,
      disposition: opts.disposition,
      intent: opts.intent,
      label: pathDisplayName(path),
      revalidate: true,
      revalidateBeforeSelect: Boolean(opts.relativeTo),
      resolveError: (error) =>
        error instanceof GatewayRequestError &&
        typeof error.details === "object" &&
        error.details !== null &&
        "reason" in error.details &&
        error.details.reason === "outside_session_boundary"
          ? t("chat.detailPanel.outsideSessionBoundary", {
              session:
                (viewingSession ? draftContext?.sessionTitle : undefined) ??
                resolveSessionDisplayName(sessionKey),
            })
          : undefined,
    },
  );
}

export function openSessionWorkspaceFile(
  state: SessionWorkspaceHost,
  target: WorkspaceFileLinkTarget,
  disposition?: "pinned" | "preview",
  reference: "chat" | "exact" = "chat",
) {
  const document = target.relativeTo;
  const source = document?.sessionFileSource;
  const documentPath = document?.absolutePath ?? document?.path;
  const path =
    document?.root &&
    !document.root.startsWith("/") &&
    documentPath &&
    /^(?:[a-z]:[\\/]|\\\\)/i.test(documentPath)
      ? documentPath.replaceAll("\\", "/")
      : documentPath;
  const folder = path ? path.slice(0, path.lastIndexOf("/") + 1) : "";
  let requestPath = folder + target.path;
  if (document && !document.root) {
    const parts: string[] = [];
    for (const part of [...folder.split("/"), ...target.path.replaceAll("\\", "/").split("/")]) {
      if (!part || part === ".") {
        continue;
      }
      if (part === ".." && parts.length && parts.at(-1) !== "..") {
        parts.pop();
      } else {
        parts.push(part);
      }
    }
    requestPath = `./${parts.join("/") || "."}`;
  }
  return openFile(state, getSessionWorkspace(state), target.path, {
    requestPath,
    line: target.line,
    sessionKey: source?.sessionKey ?? target.sessionKey,
    agentId: source?.agentId,
    disposition,
    messageEntryId: source?.messageEntryId ?? target.messageEntryId,
    relativeTo: document,
    searchBareName: reference === "chat" && !document,
  });
}

function checkSessionWorkspaceFileLinks(
  state: SessionWorkspaceHost,
  links: HTMLElement[],
  scope: string,
) {
  const workspace = getSessionWorkspace(state);
  readWorkspaceModule(
    state,
    workspace,
    () => import("./chat-file-link-availability.ts"),
    ({ checkFileLinkAvailability }) => checkFileLinkAvailability(state, workspace, links, scope),
  ).catch(() => {});
}

function openSessionWorkspaceManagedArtifact(state: SessionWorkspaceHost, href: string) {
  if (!isManagedOutgoingMediaSource(href)) {
    return false;
  }
  if (!state.connected || !state.client) {
    showToast({ message: t("chat.detailPanel.attachmentOffline"), severity: "error" });
    return true;
  }
  const pathname = new URL(href, window.location.origin).pathname;
  const workspace = getSessionWorkspace(state);
  const client = state.client;
  void openWorkspaceItem(
    state,
    workspace,
    `managed-reference:${pathname}`,
    async (signal) => {
      await loadSessionWorkspaceArtifacts(state);
      if (
        signal.aborted ||
        !state.connected ||
        state.client !== client ||
        !isCurrentSessionWorkspace(state, workspace)
      ) {
        return null;
      }
      if (workspace.artifacts?.error) {
        throw new Error(workspace.artifacts.error);
      }
      const artifact = workspace.artifacts?.loaded
        ? workspace.artifacts.items.find((item) => {
            const managed = parseManagedOutgoingArtifactId(item.id);
            return (
              managed &&
              buildOutgoingVariantUrl(workspace.sessionKey, managed.attachmentId, "full") ===
                pathname
            );
          })
        : undefined;
      return artifact
        ? readWorkspaceContent(state, workspace, (runtime) =>
            runtime.loadSessionWorkspaceArtifactContent(state, workspace, artifact.id, signal),
          )
        : null;
    },
    t("chat.detailPanel.attachmentUnavailable"),
    {
      label: t("chat.workspaceFiles.artifacts"),
      revalidate: true,
    },
  );
  return true;
}

export function prepareSessionWorkspace(
  state: SessionWorkspaceHost,
  options?: {
    presentation?: "desktop" | "mobile";
    openIntent?: "navigate";
    transcriptAttachments?: TranscriptAttachments;
    draftScope?: string;
    draftContext?: SessionWorkspaceHost["sessionWorkspaceDraftContext"];
    expanded?: boolean;
    presented?: boolean;
  },
) {
  state.sessionWorkspaceDraftScope = options?.draftScope;
  state.sessionWorkspaceDraftContext = options?.draftContext;
  const workspace = getSessionWorkspace(state);
  if (
    (options?.expanded === false || options?.presented === false) &&
    workspace.browserSearchTimer
  ) {
    clearWorkspaceTimer(workspace);
    workspace.pendingReload = true;
  }
  workspace.searchContents = options?.presentation === "desktop";
  if (
    options?.presented !== false &&
    options?.expanded === true &&
    state.connected &&
    state.agentsList &&
    !workspace.loading &&
    !workspace.browserSearchTimer &&
    (!workspace.error || workspace.pendingReload) &&
    (workspace.pendingReload || workspace.list?.sessionKey !== state.sessionKey)
  ) {
    loadSessionWorkspace(state, workspace);
  }
  const diffContent = resolveSessionDiffSidebarContent(state);
  const navigation = captureSessionWorkspaceNavigation(workspace);
  const mobile =
    options?.presentation === "mobile"
      ? (workspace.mobileNavigation ??= {
          expandedGroups: { changed: true, read: false, artifacts: false, workspace: true },
          scrollTop: 0,
          locations: Object.create(null),
        })
      : undefined;
  const client = state.client;
  const publish = () => sessionWorkspaceForHost(state).publish();
  const searchFiles = (search: string) => {
    if (search !== workspace.browserSearch) {
      delete workspace.contentSearch;
      workspace.pendingReveal = undefined;
    }
    if (mobile && search !== workspace.browserSearch) {
      mobile.scrollTop = 0;
      if (!workspace.browserPath && search.trim()) {
        mobile.expandedGroups = { changed: true, read: true, artifacts: true, workspace: true };
      }
    }
    workspace.browserSearch = search;
    workspace.tree!.searchOpen = true;
    clearWorkspaceTimer(workspace);
    workspace.browserSearchTimer = globalThis.setTimeout(() => {
      workspace.browserSearchTimer = null;
      if (state.client === client && isCurrentSessionWorkspace(state, workspace)) {
        loadSessionWorkspace(state, workspace);
      }
    }, 160);
    publish();
  };
  return {
    presentation: options?.presentation,
    folderView:
      options?.presentation === "desktop" &&
      workspace.previews.some(
        (preview) => preview.id === workspace.activePreviewId && preview.catalogVisible === true,
      ),
    mobileNavigation: mobile
      ? { expandedGroups: { ...mobile.expandedGroups }, scrollTop: mobile.scrollTop }
      : undefined,
    directories: workspace.directories,
    sessionFilesDisplay: state.settings?.sessionFilesDisplay ?? SESSION_FILES_DISPLAY_DEFAULTS,
    readResult: workspace.list && workspace.pendingReveal ? undefined : workspace.readResult,
    list: workspace.list?.sessionKey === state.sessionKey ? workspace.list : null,
    loading: workspace.loading,
    error: workspace.error ?? workspace.artifacts?.error ?? null,
    activeId: workspace.activeId,
    filter: workspace.filter,
    browserPath: workspace.browserPath,
    browserSearch: workspace.browserSearch,
    searchingContents: workspace.contentSearch?.search === workspace.browserSearch,
    connectionEpoch: state.connectionEpoch,
    transcriptAttachments: options?.transcriptAttachments,
    connected: state.connected,
    navigation,
    sessionKey: state.sessionKey,
    readState: workspace,
    onOpenFile: (
      path: string,
      origin: "session" | "workspace",
      disposition?: "pinned" | "preview",
      line?: number,
    ) => {
      const opts =
        origin === "workspace"
          ? { requestPath: workspaceBrowserFilePath(workspace.list?.root, path) }
          : {};
      void openFile(state, workspace, path, {
        ...opts,
        line,
        intent: options?.openIntent,
        disposition: options?.presentation === "desktop" ? (disposition ?? "preview") : undefined,
      });
    },
    onSearch: searchFiles,
    onFindWorkspaceFile: (target: WorkspaceFileSearchTarget): boolean => {
      const search = target.name.trim();
      if (
        !search ||
        !client ||
        !state.connected ||
        state.client !== client ||
        !isCurrentSessionWorkspace(state, workspace) ||
        (target.sessionKey !== undefined && target.sessionKey !== workspace.sessionKey) ||
        (target.agentId !== undefined && target.agentId !== workspace.agentId)
      ) {
        return false;
      }
      workspace.catalogNavigation = undefined;
      selectSessionWorkspacePreview(state, null);
      workspace.browserPath = "";
      workspace.filter = "all";
      workspace.tree!.treeVisible = true;
      workspace.catalogNavigation = {
        ...captureSessionWorkspaceNavigation(workspace),
        browserSearch: search,
        searchOpen: true,
      };
      searchFiles(search);
      return true;
    },
    onOpenArtifact: (artifactId: string, disposition?: "pinned" | "preview") => {
      const artifactDisposition =
        options?.presentation === "desktop" ? (disposition ?? "preview") : undefined;
      const openIntent = options?.openIntent;
      void openWorkspaceItem(
        state,
        workspace,
        `artifact:${artifactId}`,
        (signal) =>
          readWorkspaceContent(state, workspace, (runtime) =>
            runtime.loadSessionWorkspaceArtifactContent(state, workspace, artifactId, signal),
          ),
        `Couldn’t load artifact ${artifactId}. Check that the artifact is still available.`,
        {
          disposition: artifactDisposition,
          intent: openIntent,
          label:
            workspace.list?.artifacts?.find((artifact) => artifact.id === artifactId)?.title ||
            t("chat.workspaceFiles.artifacts"),
        },
      );
    },
    onOpenDiff: diffContent
      ? () =>
          state.handleOpenSidebar(
            state.sessionWorktreeRemoved ? null : resolveSessionDiffSidebarContent(state),
          )
      : undefined,
  };
}

export function resolveSessionDiffSidebarContent(
  state: SessionWorkspaceHost,
): SidebarSelection | null {
  const workspace = getSessionWorkspace(state);
  return resolveSessionWorkspaceDiff(
    state,
    (path) => openFile(state, getSessionWorkspace(state), path),
    async (path) => {
      const client = state.client;
      if (!client || !state.connected || !isCurrentSessionWorkspace(state, workspace)) {
        return false;
      }
      try {
        const loaded = await readWorkspaceContent(state, workspace, (runtime) =>
          runtime.loadSessionWorkspaceFileContent(
            state,
            workspace,
            {
              requestPath: path,
              sessionKey: workspace.sessionKey,
              agentId: workspace.agentId,
              gatewayUrl: state.settings?.gatewayUrl ?? "",
            },
            () => refreshSessionWorkspace(state, true),
          ),
        );
        return (
          state.connected &&
          state.client === client &&
          isCurrentSessionWorkspace(state, workspace) &&
          loaded?.content?.kind === "file" &&
          Boolean(loaded.content.edit)
        );
      } catch {
        return false;
      }
    },
  );
}

export function sessionWorkspaceFileLinkProps(
  state: SessionWorkspaceHost,
  session: { permissionMode?: string | null } | null | undefined,
  picker: { defaultMode?: string | null } | undefined,
) {
  const scope = JSON.stringify([
    session?.permissionMode,
    picker?.defaultMode,
    state.sessionWorkspaceState?.fileLinksRevision ?? 0,
  ]);
  return {
    workspaceFileLinkScope: scope,
    onWorkspaceFileLinks: (links: HTMLElement[]) =>
      checkSessionWorkspaceFileLinks(state, links, scope),
    onOpenWorkspaceFile: (target: WorkspaceFileLinkTarget) =>
      void openSessionWorkspaceFile(state, target),
    onOpenManagedArtifact: (href: string) => openSessionWorkspaceManagedArtifact(state, href),
  };
}
