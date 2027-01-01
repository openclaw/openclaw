import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { requestWorkspaceFiles, sessionWorkspaceForHost } from "./chat-session-workspace-state.ts";
import type {
  SessionWorkspaceHost,
  SessionWorkspaceState,
} from "./chat-session-workspace-types.ts";

type WorkspaceBrowser = NonNullable<SessionWorkspaceListResult["browser"]>;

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
  carried?: WorkspaceBrowser,
) {
  const search = workspace.contentSearch?.search;
  if (search === undefined || !isCurrentListing()) {
    return;
  }
  const current = workspace.list;
  if (carried && current?.browser) {
    workspace.list = {
      ...current,
      browser: withContentMatches(current.browser, carried, current.browser.truncated),
    };
  }
  const contentSearch = {
    search,
    request: requestWorkspaceFiles(state, workspace, "", search, true),
  };
  workspace.contentSearch = contentSearch;
  const incomplete: WorkspaceBrowser = { path: "", entries: [], truncated: true };
  const finish = (browser?: WorkspaceBrowser) => {
    const list = workspace.list;
    if (browser && isCurrentListing() && list?.browser) {
      workspace.list = { ...list, browser: withContentMatches(list.browser, browser) };
    }
    if (workspace.contentSearch === contentSearch) {
      delete workspace.contentSearch;
    }
    sessionWorkspaceForHost(state).publish();
  };
  contentSearch.request.then(
    (files) =>
      finish(
        files && files.root === workspace.list?.root
          ? files.browser
          : workspace.contentSearch === contentSearch
            ? incomplete
            : undefined,
      ),
    () => finish(incomplete),
  );
  if (carried) {
    sessionWorkspaceForHost(state).publish();
  }
}
