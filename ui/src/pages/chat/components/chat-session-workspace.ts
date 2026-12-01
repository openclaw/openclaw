import {
  buildOutgoingVariantUrl,
  parseManagedOutgoingArtifactId,
} from "../../../../../src/gateway/managed-outgoing-artifact-id.ts";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import {
  SESSION_FILES_DISPLAY_DEFAULTS,
  type SessionFilesDisplay,
} from "../../../app/settings-contract.ts";
import { patchSettings } from "../../../app/settings.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerFilePreviewEnglish } from "../../../i18n/locales/en-file-preview.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { sessionWorkspaceFileKey } from "../../../lib/sessions/workspace.ts";
import { showToast } from "../../../lib/toast.ts";
import { isManagedOutgoingMediaSource } from "./chat-message-attachment-availability.ts";
import type { WorkspaceFileSearchTarget } from "./chat-message-media-actions.ts";
import { resolveSessionWorkspaceDiff } from "./chat-session-workspace-diff.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import { openWorkspaceItem } from "./chat-session-workspace-preview.ts";
import {
  captureSessionWorkspaceNavigation,
  loadSessionWorkspaceDirectory,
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
  FileReaderView,
  SessionWorkspaceFilter,
  SessionWorkspaceMobileNavigation,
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
    // The same workspace keeps its accepted totals until the replacement read lands.
    if (next?.kind === "session-diff" && next.owner === retired.owner) {
      next.uncommitted = retired.uncommitted;
    }
    if (state.sidebarContent === retired) {
      state.sidebarContent = next;
    }
  }
  sessionWorkspaceForHost(state).publish();
}

async function readWorkspaceContent<T>(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  read: (runtime: typeof import("./chat-session-workspace-content.runtime.ts")) => Promise<T>,
): Promise<T | null> {
  const client = state.client;
  const {
    checkFileLinkAvailability,
    downloadSessionFile,
    loadSessionWorkspaceArtifactContent,
    loadSessionWorkspaceFileContent,
  } = await import("./chat-session-workspace-content.runtime.ts");
  // Loading code cannot transfer an admitted preview to a replacement connection or checkout.
  return state.connected && state.client === client && isCurrentSessionWorkspace(state, workspace)
    ? read({
        checkFileLinkAvailability,
        downloadSessionFile,
        loadSessionWorkspaceArtifactContent,
        loadSessionWorkspaceFileContent,
      })
    : null;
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
  } = {},
) {
  const requestPath = opts.requestPath ?? path;
  const sessionKey = opts.sessionKey ?? workspace.sessionKey;
  const agentId =
    opts.agentId ??
    (opts.sessionKey ? parseAgentSessionKey(opts.sessionKey)?.agentId : workspace.agentId);
  const viewingSession = sessionKey === workspace.sessionKey;
  const draftScope = state.sessionWorkspaceDraftScope;
  const draftContext = state.sessionWorkspaceDraftContext;
  const gatewayUrl = state.settings?.gatewayUrl ?? "";
  return openWorkspaceItem(
    state,
    workspace,
    viewingSession && !opts.messageEntryId
      ? `file:${requestPath}`
      : JSON.stringify(["file", sessionKey, requestPath, opts.messageEntryId]),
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
          },
          () => refreshSessionWorkspace(state, true),
        ),
      ),
    (result) => result.content,
    `Couldn’t load ${path}. Check that the file still exists.`,
    {
      line: opts.line,
      disposition: opts.disposition,
      intent: opts.intent,
      label: pathDisplayName(path),
      revalidate: true,
      revalidateBeforeSelect: Boolean(opts.relativeTo),
      resolveLabel: ({ result }) => result.file?.name,
      resolveKey: ({ result }) => {
        const canonicalPath = result.file?.workspacePath || result.file?.path;
        return canonicalPath
          ? sessionWorkspaceFileKey(result.sessionKey, result.root, canonicalPath)
          : undefined;
      },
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
) {
  const document = target.relativeTo;
  const source = document?.sessionFileSource;
  const path = (document?.absolutePath ?? document?.path)?.replaceAll("\\", "/");
  let requestPath = path ? path.slice(0, path.lastIndexOf("/") + 1) + target.path : target.path;
  if (document && !document.root) {
    // Repository readers accept root-relative paths, not host paths or in-root dot segments.
    // Keep leading .. segments intact so the native reader still rejects an escape.
    const parts: string[] = [];
    for (const part of requestPath.replaceAll("\\", "/").split("/")) {
      if (!part || part === ".") {
        continue;
      }
      if (part === ".." && parts.length && parts.at(-1) !== "..") {
        parts.pop();
      } else {
        parts.push(part);
      }
    }
    // An explicit relative path must not fall back to a workspace-wide basename search.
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
  });
}

/** Turns settled transcript file links that `openSessionWorkspaceFile` cannot open into text. */
function checkSessionWorkspaceFileLinks(
  state: SessionWorkspaceHost,
  links: HTMLElement[],
  scope: string,
) {
  const workspace = getSessionWorkspace(state);
  readWorkspaceContent(state, workspace, (runtime) =>
    runtime.checkFileLinkAvailability(state, workspace, links, scope),
  ).catch(() => {
    // Links stay usable when the check cannot load. main.ts owns lazy-chunk fetch
    // recovery through the Vite preload-error listener.
  });
}

/** Resolve a chat reference without moving the original attachment's history ownership. */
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
      // The locator omits the media family. Current metadata supplies the exact ID;
      // neither a filename nor a guessed image/media prefix can select saved bytes.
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
    (result) => result.content,
    t("chat.detailPanel.attachmentUnavailable"),
    {
      label: t("chat.workspaceFiles.artifacts"),
      revalidate: true,
      resolveLabel: (result) => result.artifact?.title,
      resolveKey: (result) => `artifact:${result.artifact.id}`,
    },
  );
  return true;
}

/** Deliver a mode only to the exact retained preview settled by this native open. */
export async function openSessionWorkspaceFileView(
  state: SessionWorkspaceHost,
  path: string,
  view: FileReaderView,
) {
  const workspace = getSessionWorkspace(state);
  const client = state.client;
  const epoch = state.connectionEpoch;
  const order = (workspace.navigationOrder = (workspace.navigationOrder ?? 0) + 1);
  const preview = await openFile(state, workspace, path);
  if (
    !preview ||
    !state.connected ||
    state.client !== client ||
    state.connectionEpoch !== epoch ||
    !isCurrentSessionWorkspace(state, workspace) ||
    workspace.navigationOrder !== order ||
    workspace.activePreviewId !== preview.id ||
    !workspace.previews.includes(preview) ||
    preview.content.kind !== "file"
  ) {
    return;
  }
  const file = preview.content;
  const navigation = { view: { file, view } };
  preview.navigation = navigation;
  preview.navigationOrder = order;
  file.navigation = navigation;
  workspace.previews = [...workspace.previews];
  sessionWorkspaceForHost(state).publish();
}

export function revealSessionWorkspaceFile(state: SessionWorkspaceHost, path: string) {
  const workspace = getSessionWorkspace(state);
  clearWorkspaceTimer(workspace);
  const normalizedPath = path.replaceAll("\\", "/");
  const separator = normalizedPath.lastIndexOf("/");
  workspace.browserPath = separator > 0 ? normalizedPath.slice(0, separator) : "";
  workspace.browserSearch = "";
  workspace.filter = "all";
  workspace.tree!.treeVisible = true;
  workspace.tree!.searchOpen = false;
  // Selecting Files must restore the explicit reveal, not the previous catalog filter.
  workspace.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
  selectSessionWorkspacePreview(state, null);
  workspace.activeId = `file:${path}`;
  loadSessionWorkspace(state, workspace, true);
  sessionWorkspaceForHost(state).publish();
}

export function createSessionWorkspaceProps(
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
  const closeSearch = () => {
    clearWorkspaceTimer(workspace);
    workspace.browserSearch = "";
    workspace.tree!.searchOpen = false;
    loadSessionWorkspace(state, workspace);
    publish();
  };
  return {
    presentation: options?.presentation,
    folderView:
      options?.presentation === "desktop" &&
      workspace.previews.some(
        (preview) => preview.id === workspace.activePreviewId && preview.catalogVisible === true,
      ),
    transcriptAttachments: options?.transcriptAttachments,
    connected: state.connected,
    navigation,
    mobileNavigation: mobile
      ? { expandedGroups: { ...mobile.expandedGroups }, scrollTop: mobile.scrollTop }
      : undefined,
    onToggleMobileGroup: (kind: keyof SessionWorkspaceMobileNavigation["expandedGroups"]) => {
      if (!mobile) {
        return;
      }
      mobile.expandedGroups[kind] = !mobile.expandedGroups[kind];
      publish();
    },
    onMobileScroll: (top: number) => {
      if (mobile) {
        mobile.scrollTop = top;
      }
    },
    directories: workspace.directories,
    onToggleDirectory: (path: string) => {
      const tree = workspace.tree!;
      const expanded = tree.expandedPaths.includes(path);
      tree.expandedPaths = expanded
        ? tree.expandedPaths.filter((entry) => entry !== path)
        : [...tree.expandedPaths, path];
      if (!expanded) {
        void loadSessionWorkspaceDirectory(state, path);
      }
      publish();
    },
    onSearchOpenChange: (open: boolean) => {
      if (!open) {
        closeSearch();
        return;
      }
      workspace.tree!.searchOpen = true;
      workspace.tree!.treeVisible = true;
      publish();
    },
    onTreeVisibleChange: (visible: boolean) => {
      workspace.tree!.treeVisible = visible;
      if (!visible) {
        closeSearch();
      } else {
        publish();
      }
    },
    onSessionExpandedChange: (expanded: boolean) => {
      workspace.tree!.sessionExpanded = expanded;
      publish();
    },
    sessionFilesDisplay: state.settings?.sessionFilesDisplay ?? SESSION_FILES_DISPLAY_DEFAULTS,
    onSessionFilesDisplayChange: (display: Partial<SessionFilesDisplay>) => {
      // A browser-wide preference, like the dashboards gallery: every Files panel follows it.
      state.settings = patchSettings({
        sessionFilesDisplay: {
          ...(state.settings?.sessionFilesDisplay ?? SESSION_FILES_DISPLAY_DEFAULTS),
          ...display,
        },
      });
      publish();
    },
    onNavigationScroll: (area: "tree" | "session", top: number) => {
      if (area === "tree") {
        workspace.tree!.treeScroll = top;
      } else {
        workspace.tree!.sessionScroll = top;
      }
    },
    sessionKey: state.sessionKey,
    readState: workspace,
    readResult: workspace.readResult,
    list: workspace.list?.sessionKey === state.sessionKey ? workspace.list : null,
    loading: workspace.loading,
    error: workspace.error ?? workspace.artifacts?.error ?? null,
    activeId: workspace.activeId,
    filter: workspace.filter,
    browserPath: workspace.browserPath,
    browserSearch: workspace.browserSearch,
    connectionEpoch: state.connectionEpoch,
    onDownloadFile: (path: string, origin: "session" | "workspace", signal: AbortSignal) =>
      readWorkspaceContent(state, workspace, (runtime) =>
        runtime.downloadSessionFile(
          state,
          {
            sessionKey: workspace.sessionKey,
            agentId: workspace.agentId,
            path:
              origin === "workspace" ? workspaceBrowserFilePath(workspace.list?.root, path) : path,
          },
          signal,
        ),
      ),
    onSetFilter: (filter: SessionWorkspaceFilter) => {
      workspace.filter = filter;
      // Activity reveals default results; refresh and All preserve manual disclosure.
      if (options?.presentation === undefined && filter !== "all") {
        workspace.tree!.sessionExpanded = true;
      }
      if (mobile && filter !== "all") {
        mobile.expandedGroups[filter] = true;
      }
      if (options?.presentation === "desktop" && (filter === "changed" || filter === "read")) {
        const paths = new Set(workspace.tree!.expandedPaths);
        for (const file of workspace.list?.files ?? []) {
          if (file.kind !== (filter === "changed" ? "modified" : "read")) {
            continue;
          }
          const path = file.workspacePath;
          if (!path || path.startsWith("/") || /^[a-z]:/i.test(path)) {
            continue;
          }
          const parts = path.split("/").slice(0, -1);
          parts.forEach((_, index) => paths.add(parts.slice(0, index + 1).join("/")));
        }
        workspace.tree!.expandedPaths = [...paths];
        workspace.tree!.sessionExpanded = true;
      }
      if (options?.presentation === "desktop" && filter === "all") {
        // Activity reveals ancestors without listing siblings. All fills only expanded paths.
        for (const path of workspace.tree!.expandedPaths) {
          void loadSessionWorkspaceDirectory(state, path);
        }
      }
      sessionWorkspaceForHost(state).publish();
    },
    onRetry: () => {
      clearWorkspaceTimer(workspace);
      loadSessionWorkspace(state, workspace, true);
    },
    onBrowsePath: (path: string) => {
      clearWorkspaceTimer(workspace);
      if (mobile) {
        mobile.locations[workspace.browserPath] = {
          search: workspace.browserSearch,
          filter: workspace.filter,
          scrollTop: mobile.scrollTop,
        };
      }
      const destination = mobile?.locations[path];
      workspace.browserPath = path;
      workspace.browserSearch = destination?.search ?? "";
      workspace.tree!.searchOpen = Boolean(workspace.browserSearch);
      workspace.filter = destination?.filter ?? "all";
      if (mobile) {
        mobile.scrollTop = destination?.scrollTop ?? 0;
      }
      workspace.tree!.treeScroll = 0;
      if (!mobile && !workspace.tree!.expandedPaths.includes(path)) {
        workspace.tree!.expandedPaths.push(path);
      }
      loadSessionWorkspace(state, workspace);
      publish();
    },
    onOpenFile: (
      path: string,
      origin: "session" | "workspace",
      disposition?: "pinned" | "preview",
    ) => {
      // Session paths are cwd-relative; browser rows are workspace-root-relative.
      // Keep the origin explicit so a nested cwd cannot shadow the selected browser file.
      const opts =
        origin === "workspace"
          ? { requestPath: workspaceBrowserFilePath(workspace.list?.root, path) }
          : {};
      void openFile(state, workspace, path, {
        ...opts,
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
      // This new catalog destination replaces its old query without reading that query first.
      // Selecting the catalog retains open readers and their unsaved drafts.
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
        (result) => result.content,
        `Couldn’t load artifact ${artifactId}. Check that the artifact is still available.`,
        {
          disposition: artifactDisposition,
          intent: openIntent,
          label:
            workspace.list?.artifacts?.find((artifact) => artifact.id === artifactId)?.title ||
            t("chat.workspaceFiles.artifacts"),
          resolveLabel: (result) => result.artifact?.title,
          resolveKey: (result) => `artifact:${result.artifact.id}`,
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
        // Inspect the actual reader capability without selecting a tab or touching its draft.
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
        // Reading actions remain available; the ordinary open owns errors and revalidation.
        return false;
      }
    },
  );
}

/** One permission scope drives both retained Markdown restoration and availability answers. */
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
