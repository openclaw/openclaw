import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { sessionWorkspaceForHost } from "./chat-session-workspace-state.ts";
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
  const contentSearch: ContentSearch = { search, request };
  workspace.contentSearch = contentSearch;
  const incomplete: WorkspaceBrowser = { path: "", entries: [], truncated: true };
  const finish = (browser: WorkspaceBrowser) => {
    if (workspace.contentSearch !== contentSearch) {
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
