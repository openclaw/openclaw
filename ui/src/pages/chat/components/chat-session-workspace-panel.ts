import {
  SESSION_FILES_DISPLAY_DEFAULTS,
  type SessionFilesDisplay,
} from "../../../app/settings-contract.ts";
import { patchSettings } from "../../../app/settings.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import {
  clearWorkspaceTimer,
  loadSessionWorkspace,
  loadSessionWorkspaceDirectory,
  sessionWorkspaceForHost,
} from "./chat-session-workspace-state.ts";
import type { SessionWorkspaceHost } from "./chat-session-workspace-types.ts";
import { prepareSessionWorkspace, readWorkspaceContent } from "./chat-session-workspace.ts";
import type {
  SessionWorkspaceFilter,
  SessionWorkspaceMobileNavigation,
} from "./chat-sidebar-content-types.ts";

/** Bind catalog controls to the same checkout and snapshot prepared by the pane. */
export function createSessionWorkspaceProps(
  state: SessionWorkspaceHost,
  options?:
    | Parameters<typeof prepareSessionWorkspace>[1]
    | ReturnType<typeof prepareSessionWorkspace>,
) {
  const source =
    options && "readState" in options ? options : prepareSessionWorkspace(state, options);
  const workspace = source.readState;
  const mobile = source.presentation === "mobile" ? workspace.mobileNavigation : undefined;
  const publish = () => sessionWorkspaceForHost(state).publish();
  const closeSearch = () => {
    clearWorkspaceTimer(workspace);
    workspace.browserSearch = "";
    workspace.tree!.searchOpen = false;
    loadSessionWorkspace(state, workspace);
    publish();
  };
  return {
    ...source,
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
      if (source.presentation === undefined && filter !== "all") {
        workspace.tree!.sessionExpanded = true;
      }
      if (mobile && filter !== "all") {
        mobile.expandedGroups[filter] = true;
      }
      if (source.presentation === "desktop" && (filter === "changed" || filter === "read")) {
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
      if (source.presentation === "desktop" && filter === "all") {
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
  };
}
