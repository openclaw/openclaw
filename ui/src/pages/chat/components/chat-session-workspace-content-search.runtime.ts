import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import {
  isCurrentSessionWorkspace,
  sessionWorkspaceForHost,
} from "./chat-session-workspace-state.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type WorkspaceBrowser = NonNullable<SessionWorkspaceListResult["browser"]>;
type ContentSearch = NonNullable<SessionWorkspaceState["contentSearch"]>;

const withContentMatches = (
  names: WorkspaceBrowser,
  contents: WorkspaceBrowser,
  truncated = names.truncated || contents.truncated,
): WorkspaceBrowser => {
  const named = names.entries.filter((entry) => !entry.match);
  const listed = new Set(named.map((entry) => entry.path));
  return {
    ...names,
    truncated,
    entries: [...named, ...contents.entries.filter((e) => e.match && !listed.has(e.path))],
  };
};

export function searchSessionWorkspaceContents(
  state: SessionWorkspaceHost,
  workspace: SessionWorkspaceState,
  isCurrentListing: () => boolean,
  pending: ContentSearch,
  previous: SessionWorkspaceState["list"],
) {
  if (workspace.contentSearch !== pending || !isCurrentListing()) {
    return;
  }
  const { search } = pending;
  const current = workspace.list;
  const carried =
    previous?.browser?.search === search && previous.root === current?.root
      ? previous.browser
      : undefined;
  if (carried && current?.browser) {
    workspace.list = {
      ...current,
      browser: withContentMatches(current.browser, carried, current.browser.truncated),
    };
  }
  const request = state.sessions.listFiles(workspace.sessionKey, {
    path: "",
    search,
    contents: true,
    agentId: workspace.agentId,
  });
  const incomplete: WorkspaceBrowser = { path: "", entries: [], truncated: true };
  const finish = (browser: WorkspaceBrowser) => {
    if (workspace.contentSearch !== pending) {
      return;
    }
    delete workspace.contentSearch;
    const list = workspace.list;
    if (isCurrentListing() && list?.browser) {
      workspace.list = { ...list, browser: withContentMatches(list.browser, browser) };
    }
    sessionWorkspaceForHost(state).publish();
  };
  request.then(
    (files) =>
      finish(
        files && files.root === workspace.list?.root && files.browser ? files.browser : incomplete,
      ),
    () => finish(incomplete),
  );
  if (carried) {
    sessionWorkspaceForHost(state).publish();
  }
}

export async function confirmWorkspaceFile(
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
