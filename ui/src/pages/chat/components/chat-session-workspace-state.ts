import type { ArtifactsListResult } from "../../../../../packages/gateway-protocol/src/schema/artifacts.js";
import { createChangeListeners } from "../../../../../src/shared/listeners.js";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { sessionWorkspaceFileKey } from "../../../lib/sessions/workspace.ts";
import { readFileDraft } from "./chat-file-drafts.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import { createSessionWorkspaceState, resolvePaneAgent } from "./chat-session-workspace-model.ts";
import type {
  SessionWorkspaceArtifacts,
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";
import type {
  SessionWorkspaceDirectory,
  SessionWorkspaceNavigation,
  SidebarSelection,
} from "./chat-sidebar-content-types.ts";

type SessionWorkspaceOwner = {
  readonly state: SessionWorkspaceState | undefined;
  subscribe(listener: () => void): () => void;
  publish(): void;
};

type SessionWorkspaceSource = Pick<SessionWorkspaceHost, "sessionWorkspaceState">;
const workspaceOwners = new WeakMap<SessionWorkspaceSource, SessionWorkspaceOwner>();

export function sessionWorkspaceForHost(host: SessionWorkspaceSource): SessionWorkspaceOwner {
  let owner = workspaceOwners.get(host);
  if (!owner) {
    const listeners = createChangeListeners();
    owner = {
      get state() {
        return host.sessionWorkspaceState;
      },
      subscribe: listeners.subscribe,
      publish: listeners.publish,
    };
    workspaceOwners.set(host, owner);
  }
  return owner;
}

export function clearWorkspaceTimer(workspace: SessionWorkspaceState | undefined) {
  if (workspace?.browserSearchTimer) {
    globalThis.clearTimeout(workspace.browserSearchTimer);
    workspace.browserSearchTimer = null;
  }
}

export function retireSessionWorkspaceFileLinks(workspace: SessionWorkspaceState | undefined) {
  if (!workspace) {
    return;
  }
  workspace.fileLinksRetired = true;
  workspace.retireFileLinks?.();
}

const checkoutSidebarContents = new WeakSet<object>();

export function trackSessionCheckoutSidebar(content: SidebarSelection) {
  checkoutSidebarContents.add(content);
}

function clearSessionCheckoutSidebar(state: SessionWorkspaceHost) {
  if (state.sidebarContent && checkoutSidebarContents.has(state.sidebarContent)) {
    state.sidebarContent = null;
  }
}

export function isCurrentSessionWorkspace(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
) {
  return (
    state.sessionWorkspaceState === workspace &&
    workspace.sessionKey === state.sessionKey &&
    workspace.agentId === resolvePaneAgent(state) &&
    workspace.connectionEpoch === state.connectionEpoch
  );
}

export function getSessionWorkspace(state: SessionWorkspaceHost): SessionWorkspaceState {
  const current = state.sessionWorkspaceState;
  if (current && isCurrentSessionWorkspace(state, current)) {
    return current;
  }
  clearSessionCheckoutSidebar(state);
  clearWorkspaceTimer(current);
  retireSessionWorkspaceFileLinks(current);
  const next = createSessionWorkspaceState(state);
  state.sessionWorkspaceState = next;
  return next;
}

export function setSessionWorkspaceError(
  workspace: SessionWorkspaceState,
  message: string | null,
  owner?: object,
) {
  workspace.error = message;
  workspace.errorOwner = owner;
}

export function clearSessionWorkspaceError(workspace: SessionWorkspaceState, owner: object) {
  if (workspace.errorOwner === owner) {
    setSessionWorkspaceError(workspace, null);
  }
}

type ArtifactRole = "all" | "assistant";
const artifactLoads = new WeakMap<SessionWorkspaceArtifacts, Promise<void>>();
const artifactDemands = new WeakMap<SessionWorkspaceHost, Map<ArtifactRole, number>>();
type FileListing = Awaited<ReturnType<SessionWorkspaceHost["sessions"]["listFiles"]>>;
const fileLoads = new WeakMap<SessionWorkspaceState, Map<string, Promise<FileListing>>>();
const artifactRefreshPending = new WeakSet<SessionWorkspaceArtifacts>();

function requestWorkspaceFiles(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  path: string,
  search = "",
  contents = false,
) {
  let requests = fileLoads.get(workspace);
  if (!requests) {
    requests = new Map();
    fileLoads.set(workspace, requests);
  }
  const key = JSON.stringify([path, search]);
  const pending = contents ? undefined : requests.get(key);
  if (pending) {
    return pending;
  }
  const request = state.sessions.listFiles(workspace.sessionKey, {
    path,
    search,
    ...(contents ? { contents } : {}),
    agentId: workspace.agentId,
  });
  if (!contents) {
    requests.set(key, request);
    void request.finally(() => requests.delete(key)).catch(() => {});
  }
  return request;
}

export function loadSessionWorkspaceArtifacts(
  state: SessionWorkspaceHost,
  force = false,
  messageRole?: "assistant",
): Promise<void> {
  const workspace = getSessionWorkspace(state);
  const key = messageRole === "assistant" ? "assistantArtifacts" : "artifacts";
  const artifacts = (workspace[key] ??= {
    items: [],
    resolved: false,
    loaded: false,
    loading: false,
    error: null,
  });
  const pending = artifactLoads.get(artifacts);
  if (pending) {
    if (force) {
      artifactRefreshPending.add(artifacts);
    }
    return pending;
  }
  if (!state.client || !state.connected || (artifacts.loaded && !force)) {
    return Promise.resolve();
  }
  artifacts.loading = true;
  artifacts.error = null;
  const client = state.client;
  const request = (async () => {
    try {
      const atRequest = new WeakSet(
        !messageRole
          ? state.chatMessages?.filter((m): m is object => m !== null && typeof m === "object")
          : undefined,
      );
      const result = await client.request<ArtifactsListResult | null>("artifacts.list", {
        sessionKey: workspace.sessionKey,
        agentId: workspace.agentId,
        ...(messageRole ? { messageRole } : {}),
      });
      if (!isCurrentSessionWorkspace(state, workspace) || artifactRefreshPending.has(artifacts)) {
        return;
      }
      artifacts.items = result?.artifacts ?? [];
      artifacts.attachments = result?.attachments
        ? { ...result.attachments, atRequest }
        : undefined;
      artifacts.loaded = true;
      artifacts.resolved = true;
      if (!messageRole && workspace.list) {
        workspace.list = { ...workspace.list, artifacts: artifacts.items };
      }
    } catch (error) {
      if (isCurrentSessionWorkspace(state, workspace) && !artifactRefreshPending.has(artifacts)) {
        artifacts.error = formatUiError(error);
      }
    } finally {
      artifacts.loading = false;
      artifactLoads.delete(artifacts);
      if (isCurrentSessionWorkspace(state, workspace)) {
        // Files can request a refresh directly. Only an open Details view needs assistant Outputs.
        if (
          artifactRefreshPending.delete(artifacts) &&
          (!messageRole || (artifactDemands.get(state)?.get(messageRole) ?? 0) > 0)
        ) {
          void loadSessionWorkspaceArtifacts(state, true, messageRole);
        } else {
          sessionWorkspaceForHost(state).publish();
        }
      }
    }
  })();
  artifacts.readResult = request;
  artifactLoads.set(artifacts, request);
  sessionWorkspaceForHost(state).publish();
  return request;
}

export function retainSessionWorkspaceArtifacts(
  state: SessionWorkspaceHost,
  messageRole?: "assistant",
): () => void {
  let demands = artifactDemands.get(state);
  if (!demands) {
    demands = new Map();
    artifactDemands.set(state, demands);
  }
  const role = messageRole ?? "all";
  demands.set(role, (demands.get(role) ?? 0) + 1);
  void loadSessionWorkspaceArtifacts(state, false, messageRole);
  return () => demands.set(role, Math.max(0, (demands.get(role) ?? 1) - 1));
}

export function loadSessionWorkspaceDirectory(
  state: SessionWorkspaceHost,
  path: string,
): Promise<void> {
  const workspace = getSessionWorkspace(state);
  const directories = (workspace.directories ??= Object.create(null));
  const existing = directories[path];
  if (existing?.loading && existing.readResult) {
    return existing.readResult;
  }
  if (!state.connected || !state.client || (existing?.browser && !existing.stale)) {
    return Promise.resolve();
  }
  const directory = (directories[path] ??= { loading: false, error: null });
  directory.stale = false;
  directory.loading = true;
  directory.error = null;
  const request = (async () => {
    try {
      const result = await requestWorkspaceFiles(state, workspace, path);
      if (!isCurrentSessionWorkspace(state, workspace) || workspace.directories !== directories) {
        return;
      }
      directory.browser = result?.browser;
      if (!result?.browser) {
        directory.error = "";
      }
    } catch (error) {
      if (isCurrentSessionWorkspace(state, workspace)) {
        directory.browser = undefined;
        directory.error = formatUiError(error);
      }
    } finally {
      directory.loading = false;
      if (isCurrentSessionWorkspace(state, workspace)) {
        sessionWorkspaceForHost(state).publish();
      }
    }
  })();
  directory.readResult = request;
  sessionWorkspaceForHost(state).publish();
  return request;
}

export function captureSessionWorkspaceNavigation(
  workspace: SessionWorkspaceState,
): SessionWorkspaceNavigation {
  const tree = (workspace.tree ??= {
    expandedPaths: [""],
    searchOpen: false,
    sessionExpanded: true,
    treeVisible: true,
    treeScroll: 0,
    sessionScroll: 0,
  });
  return {
    ...tree,
    expandedPaths: [...tree.expandedPaths],
    browserPath: workspace.browserPath,
    browserSearch: workspace.browserSearch,
    filter: workspace.filter,
  };
}

function applySessionWorkspaceNavigation(
  workspace: SessionWorkspaceState,
  navigation: SessionWorkspaceNavigation,
) {
  clearWorkspaceTimer(workspace);
  workspace.pendingReveal = undefined;
  const { browserPath, browserSearch, filter, ...tree } = navigation;
  workspace.browserPath = browserPath;
  workspace.browserSearch = browserSearch;
  workspace.filter = filter;
  workspace.tree = { ...tree, expandedPaths: [...tree.expandedPaths] };
}

export function restoreSessionWorkspaceNavigation(
  state: SessionWorkspaceHost,
  navigation: SessionWorkspaceNavigation,
) {
  const workspace = getSessionWorkspace(state);
  applySessionWorkspaceNavigation(workspace, navigation);
  loadSessionWorkspace(state, workspace);
  for (const path of navigation.expandedPaths) {
    void loadSessionWorkspaceDirectory(state, path);
  }
  sessionWorkspaceForHost(state).publish();
}

async function confirmWorkspaceFile(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  root: string | undefined,
  relativePath: string,
) {
  const { sessionKey, agentId } = workspace;
  const path = workspaceBrowserFilePath(root, relativePath);
  if (root) {
    const result = await state.sessions.statFiles(sessionKey, [{ path }], { agentId });
    const file = result?.files[0];
    if (file?.path !== path) {
      return false;
    }
    if (file.status !== "unknown") {
      return file.status === "file";
    }
    if (
      !isCurrentSessionWorkspace(state, workspace) ||
      workspace.pendingReload ||
      workspace.activeId !== null
    ) {
      return false;
    }
  }
  const matches = (value: unknown) =>
    value === path ||
    (typeof value === "string" && value.replace(/^\.\//, "") === relativePath.replace(/^\.\//, ""));
  try {
    const result = await state.sessions.getFile(sessionKey, path, { agentId });
    const file = result?.file;
    return Boolean(file && !file.missing && matches(file.workspacePath ?? file.path));
  } catch (error) {
    const details = error instanceof GatewayRequestError ? error.details : null;
    if (details && typeof details === "object" && "type" in details) {
      if (details.type === "session_file_not_found") {
        return false;
      }
      if (details.type === "session_file_too_large" && "path" in details && matches(details.path)) {
        return true;
      }
    }
    throw error;
  }
}

export function loadSessionWorkspace(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  force: boolean | "retry" = false,
) {
  if (!state.client || !state.connected) {
    return;
  }
  if (workspace.loading) {
    workspace.pendingReload = true;
    return;
  }
  const retryPage =
    force === "retry" &&
    workspace.pendingReveal &&
    !workspace.pendingReload &&
    workspace.list?.browser?.path === workspace.browserPath &&
    workspace.errorOwner === workspace.list.browser &&
    !workspace.browserSearch
      ? workspace.list
      : null;
  workspace.loading = true;
  setSessionWorkspaceError(workspace, null);
  workspace.pendingReload = false;
  const { sessionKey, browserSearch, pendingReveal } = workspace;
  let browserPath = workspace.browserPath;
  if (force && !retryPage) {
    workspace.list = null;
    workspace.directories = Object.create(null);
    fileLoads.delete(workspace);
  }
  let directories = (workspace.directories ??= Object.create(null));
  let lookup: SessionWorkspaceDirectory | undefined;
  const isCurrentListing = () =>
    isCurrentSessionWorkspace(state, workspace) &&
    workspace.directories === directories &&
    workspace.browserPath === browserPath &&
    workspace.browserSearch === browserSearch &&
    (!lookup || (!workspace.loading && directories[browserPath] === lookup));
  workspace.readResult = (async () => {
    try {
      const [files] = retryPage
        ? [retryPage]
        : await Promise.all([
            requestWorkspaceFiles(
              state,
              workspace,
              browserSearch ? "" : browserPath,
              browserSearch,
            ),
            loadSessionWorkspaceArtifacts(state, Boolean(force)),
          ]);
      if (!isCurrentListing()) {
        return;
      }
      const browser = files?.browser;
      const reveal =
        pendingReveal &&
        !browserSearch &&
        browser &&
        (browser.path === browserPath || browser.path === `./${browserPath}`) &&
        pendingReveal.slice(0, pendingReveal.lastIndexOf("/") + 1) ===
          (browserPath ? `${browserPath.replace(/^\.\//, "")}/` : "") &&
        workspace.activeId === null &&
        workspace.activePreviewId === null
          ? pendingReveal
          : undefined;
      if (reveal && browser) {
        browserPath = browser.path;
        workspace.browserPath = browserPath;
        if (!workspace.tree!.expandedPaths.includes(browserPath)) {
          workspace.tree!.expandedPaths.push(browserPath);
        }
        workspace.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
      }
      if (workspace.list && workspace.list.root !== files?.root) {
        directories = Object.create(null);
        workspace.directories = directories;
        fileLoads.delete(workspace);
      }
      const previousSearch = workspace.list?.browser;
      const previousRoot = workspace.list?.root;
      workspace.list = {
        ...files,
        sessionKey,
        files: files?.files ?? [],
        artifacts: workspace.artifacts?.items ?? [],
      };
      if (browserSearch && browser?.search && workspace.searchContents) {
        if (previousSearch?.search === browser.search && previousRoot === files?.root) {
          workspace.list.browser = withContentMatches(browser, previousSearch, browser.truncated);
        }
        searchSessionWorkspaceContents(state, workspace, browserSearch, isCurrentListing);
      }
      if (browser && !browserSearch) {
        const directory = { browser, loading: false, error: null };
        directories[browserPath] = directory;
        for (const path of workspace.tree?.expandedPaths ?? []) {
          if (path !== browserPath && !retryPage) {
            void loadSessionWorkspaceDirectory(state, path);
          }
        }
        if (reveal) {
          const entry = browser.entries.find(
            (item) => item.path === reveal || item.path === `./${reveal}`,
          );
          const name = reveal.slice(reveal.lastIndexOf("/") + 1);
          const literal =
            browser.path.startsWith("./") ||
            (!browser.path &&
              (name.startsWith("@") || /^~(?:$|[\\/])/.test(name)) &&
              !files?.files.some((file) => file.workspacePath === name));
          const target = entry?.path ?? (literal ? `./${reveal}` : reveal);
          const deleted =
            !files?.root &&
            files?.gitCheckout &&
            files.files.some((file) => file.missing && file.workspacePath === target);
          let confirmed = entry?.kind === "file";
          if (!entry && browser.truncated && !deleted) {
            lookup = directory;
            workspace.loading = false;
            sessionWorkspaceForHost(state).publish();
            confirmed = await confirmWorkspaceFile(state, workspace, files?.root, target);
          }
          if (
            !isCurrentListing() ||
            workspace.pendingReload ||
            workspace.pendingReveal !== reveal
          ) {
            return;
          }
          if (confirmed && workspace.activeId === null && workspace.activePreviewId === null) {
            workspace.activeId = sessionWorkspaceFileKey(sessionKey, files?.root, target);
            if (!entry) {
              directory.browser = {
                ...browser,
                entries: [...browser.entries, { path: target, name, kind: "file" }],
              };
            }
            workspace.list = { ...workspace.list, browser: directory.browser, revealPath: target };
          }
        }
      }
      if (!workspace.pendingReload && workspace.pendingReveal === pendingReveal) {
        workspace.pendingReveal = undefined;
      }
    } catch (error) {
      if (
        isCurrentListing() &&
        (!lookup ||
          (workspace.pendingReveal === pendingReveal &&
            !workspace.pendingReload &&
            workspace.activeId === null &&
            workspace.activePreviewId === null))
      ) {
        setSessionWorkspaceError(workspace, formatUiError(error), lookup?.browser);
      }
    } finally {
      if (lookup ? isCurrentListing() : isCurrentSessionWorkspace(state, workspace)) {
        workspace.loading = false;
        if (workspace.browserPath !== browserPath || workspace.browserSearch !== browserSearch) {
          workspace.list = null;
        }
        sessionWorkspaceForHost(state).publish();
      }
    }
  })();
  sessionWorkspaceForHost(state).publish();
}

type WorkspaceBrowser = NonNullable<SessionWorkspaceListResult["browser"]>;

function withContentMatches(
  names: WorkspaceBrowser,
  contents: WorkspaceBrowser,
  truncated = names.truncated || contents.truncated,
): WorkspaceBrowser {
  const named = names.entries.filter((entry) => !entry.match);
  const listed = new Set(named.map((entry) => entry.path));
  return {
    ...names,
    entries: [
      ...named,
      ...contents.entries.filter((entry) => entry.match && !listed.has(entry.path)),
    ],
    ...(truncated ? { truncated } : {}),
  };
}

function searchSessionWorkspaceContents(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  search: string,
  isCurrentListing: () => boolean,
) {
  const request = requestWorkspaceFiles(state, workspace, "", search, true);
  const contentSearch = { search, request };
  workspace.contentSearch = contentSearch;
  const settle = () => {
    if (workspace.contentSearch === contentSearch) {
      delete workspace.contentSearch;
    }
    sessionWorkspaceForHost(state).publish();
  };
  const merge = (contents: WorkspaceBrowser | undefined, root: string | undefined) => {
    const list = workspace.list;
    if (isCurrentListing() && list?.browser && list.root === root) {
      workspace.list = {
        ...list,
        browser: contents
          ? withContentMatches(list.browser, contents)
          : { ...list.browser, truncated: true },
      };
    }
    settle();
  };
  request.then(
    (files) => (files?.browser ? merge(files.browser, files.root) : settle()),
    () => merge(undefined, workspace.list?.root),
  );
}

export function refreshSessionWorkspaceState(
  state: SessionWorkspaceHost,
  refreshFiles: boolean,
): SessionWorkspaceState["diffContent"] {
  const workspace = state.sessionWorkspaceState;
  if (!workspace || !isCurrentSessionWorkspace(state, workspace)) {
    return undefined;
  }
  const retiredDiff = workspace.diffContent;
  delete workspace.diffContent;
  for (const role of ["all", "assistant"] as const) {
    const artifacts = role === "all" ? workspace.artifacts : workspace.assistantArtifacts;
    if (artifacts) {
      artifacts.loaded = false;
      if (artifactLoads.has(artifacts)) {
        artifactRefreshPending.add(artifacts);
      }
    }
    if ((artifactDemands.get(state)?.get(role) ?? 0) > 0) {
      void loadSessionWorkspaceArtifacts(state, true, role === "assistant" ? role : undefined);
    }
  }
  workspace.fileLinksRevision = (workspace.fileLinksRevision ?? 0) + 1;
  const directories: NonNullable<SessionWorkspaceState["directories"]> = Object.create(null);
  for (const path of workspace.tree?.expandedPaths ?? []) {
    const browser = workspace.directories?.[path]?.browser;
    if (browser) {
      directories[path] = { browser, stale: true, loading: false, error: null };
    }
  }
  workspace.directories = directories;
  fileLoads.delete(workspace);
  if (!refreshFiles || workspace.loading) {
    workspace.pendingReload = true;
  } else {
    loadSessionWorkspace(state, workspace);
  }
  return retiredDiff;
}

export function retireSessionWorkspaceCheckout(state: SessionWorkspaceHost) {
  const current = state.sessionWorkspaceState;
  if (!current || current.sessionKey !== state.sessionKey) {
    return;
  }
  clearSessionCheckoutSidebar(state);
  clearWorkspaceTimer(current);
  retireSessionWorkspaceFileLinks(current);
  state.sessionWorkspaceState = createSessionWorkspaceState(state);
  for (const [role, count] of artifactDemands.get(state) ?? []) {
    if (count > 0) {
      void loadSessionWorkspaceArtifacts(state, false, role === "assistant" ? role : undefined);
    }
  }
  sessionWorkspaceForHost(state).publish();
}

export function openSessionWorkspacePreview(
  state: SessionWorkspaceHost,
  id: string,
  label: string,
  content: SidebarSelection,
  disposition: "pinned" | "preview" = content.fileTab?.disposition ?? "pinned",
  context?: {
    canonicalKey?: string;
    navigation?: SessionWorkspaceNavigation;
    replaceTemporary?: boolean;
  },
) {
  const workspace = getSessionWorkspace(state);
  if (context?.navigation) {
    const previous = workspace.previews.find((entry) => entry.id === workspace.activePreviewId);
    if (previous) {
      previous.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
    } else {
      workspace.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
    }
  }
  if (
    workspace.activePreviewId === null &&
    (content.kind !== "mcp-app" || workspace.catalogNavigation)
  ) {
    workspace.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
    if (content.kind !== "mcp-app") {
      workspace.tree!.treeVisible = false;
    }
  }
  let preview = workspace.previews.find(
    (entry) =>
      entry.id === id ||
      entry.canonicalKey === id ||
      entry.requestIds?.includes(id) ||
      (context?.canonicalKey !== undefined && entry.canonicalKey === context.canonicalKey),
  );
  if (!preview) {
    const temporary =
      disposition === "preview" || context?.replaceTemporary
        ? workspace.previews.find((entry) => entry.pinned === false)
        : undefined;
    if (temporary?.content.kind === "file" && readFileDraft(temporary.content)) {
      temporary.pinned = true;
    }
    const created = { id, label, content, pinned: disposition === "pinned" };
    preview = created;
    workspace.previews =
      temporary?.pinned === false
        ? workspace.previews.map((entry) => (entry === temporary ? created : entry))
        : [...workspace.previews, created];
  } else if (disposition === "pinned" && preview.pinned === false) {
    preview.pinned = true;
    workspace.previews = [...workspace.previews];
  }
  if (context?.navigation) {
    preview.catalogNavigation = context.navigation;
    preview.catalogVisible = false;
  } else if (content.kind !== "mcp-app") {
    preview.catalogNavigation ??= captureSessionWorkspaceNavigation(workspace);
  }
  if (context?.canonicalKey) {
    preview.canonicalKey = context.canonicalKey;
  }
  if (id !== preview.id) {
    preview.requestIds = [...new Set([...(preview.requestIds ?? []), id])];
  }
  workspace.activePreviewId = preview.id;
  sessionWorkspaceForHost(state).publish();
  return preview;
}

export function selectSessionWorkspacePreview(
  state: SessionWorkspaceHost,
  id: string | null,
  options?: { restoreNavigation?: boolean },
) {
  const workspace = getSessionWorkspace(state);
  if (id === null || workspace.previews.some((entry) => entry.id === id)) {
    workspace.pendingPreview = undefined;
    if (workspace.activePreviewId !== id) {
      const previous = workspace.previews.find((entry) => entry.id === workspace.activePreviewId);
      if (previous?.catalogNavigation) {
        previous.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
      } else if (workspace.activePreviewId === null && workspace.catalogNavigation) {
        workspace.catalogNavigation = captureSessionWorkspaceNavigation(workspace);
      }
      const next = workspace.previews.find((entry) => entry.id === id);
      workspace.activePreviewId = id;
      workspace.activeId = next?.canonicalKey ?? next?.id ?? null;
      const navigation =
        next?.catalogNavigation ?? (id === null ? workspace.catalogNavigation : undefined);
      if (navigation && options?.restoreNavigation !== false) {
        restoreSessionWorkspaceNavigation(state, navigation);
      }
    }
    sessionWorkspaceForHost(state).publish();
  }
}

export function clearSessionWorkspacePreviews(state: SessionWorkspaceHost) {
  const workspace = state.sessionWorkspaceState;
  if (workspace) {
    if (workspace.activePreviewId !== null) {
      workspace.activeId = null;
      if (workspace.catalogNavigation) {
        applySessionWorkspaceNavigation(workspace, workspace.catalogNavigation);
        workspace.pendingReload = true;
      }
    }
    workspace.pendingPreview = undefined;
    workspace.previews = [];
    workspace.activePreviewId = null;
    sessionWorkspaceForHost(state).publish();
  }
}
