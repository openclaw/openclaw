import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { sessionWorkspaceFileKey } from "../../../lib/sessions/workspace.ts";
import { gatewayRequestError } from "../../../test-helpers/gateway-errors.test-support.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { createGatewayBrowserClientFixture } from "../chat-application-context.test-support.ts";
import { createSessionCapabilityFixture } from "../chat-session-capability.test-support.ts";
import {
  projectWorkspaceCatalog,
  workspaceCatalogChildren,
  workspaceCatalogFilters,
  workspaceCatalogSearch,
  splitWorkspaceFilename,
} from "./chat-session-workspace-catalog.ts";
import { workspaceBrowserFilePath } from "./chat-session-workspace-file-content.ts";
import { createSessionWorkspaceProps } from "./chat-session-workspace-panel.ts";
import {
  getSessionWorkspace,
  loadSessionWorkspace,
  loadSessionWorkspaceArtifacts,
  loadSessionWorkspaceDirectory,
  retainSessionWorkspaceArtifacts,
  refreshSessionWorkspaceState,
  sessionWorkspaceForHost,
} from "./chat-session-workspace-state.ts";
import { textFile } from "./chat-session-workspace.test-support.ts";
import {
  openSessionWorkspaceFile,
  refreshSessionWorkspace,
  resolveSessionDiffSidebarContent,
  type SessionWorkspaceHost,
} from "./chat-session-workspace.ts";

type WorkspaceFile = SessionWorkspaceListResult["files"][number];
type ArtifactResult = { artifacts: NonNullable<SessionWorkspaceListResult["artifacts"]> };
const artifact = (id: string, title = id) => ({
  id,
  title,
  type: "file",
  download: { mode: "bytes" as const },
});
function workspaceFile(
  path: string,
  kind: WorkspaceFile["kind"],
  overrides: Partial<WorkspaceFile> = {},
): WorkspaceFile {
  return { path, name: path.split("/").at(-1)!, kind, missing: false, ...overrides };
}
function catalogListing(
  files: WorkspaceFile[],
  extra: Partial<SessionWorkspaceListResult> = {},
): SessionWorkspaceListResult {
  return { sessionKey: "agent:main:catalog", root: "/workspace", files, ...extra };
}

async function fixture({ loadInitialListing = true } = {}) {
  const { promise: pending, resolve, reject } = createDeferred<SessionWorkspaceListResult>();
  const listing: SessionWorkspaceListResult = {
    sessionKey: "agent:main:current",
    files: [],
    browser: { path: "", entries: [] },
  };
  const listFiles = vi
    .fn()
    .mockResolvedValueOnce(listing)
    .mockReturnValueOnce(pending)
    .mockResolvedValue(listing);
  const state: SessionWorkspaceHost = {
    client: createGatewayBrowserClientFixture({ request: () => ({ artifacts: [] }) }),
    connected: true,
    connectionEpoch: 1,
    sessionKey: listing.sessionKey,
    hello: null,
    agentsList: { defaultId: "main", mainKey: "main", scope: "global", agents: [] },
    sidebarContent: null,
    handleOpenSidebar: () => {},
    sessions: createSessionCapabilityFixture({
      listFiles,
      getFile: async () => ({
        sessionKey: listing.sessionKey,
        file: textFile("reports/inventory.csv", "item,count\nnotebooks,3"),
      }),
    }),
  };
  const props = () => createSessionWorkspaceProps(state);
  const settled = () => vi.waitFor(() => expect(props().loading).toBe(false));
  const reload = () => loadSessionWorkspace(state, getSessionWorkspace(state), true);
  const openFile = async () => {
    await openSessionWorkspaceFile(state, { path: "reports/inventory.csv" });
    await vi.waitFor(() =>
      expect(state.sessionWorkspaceState?.previews[0]?.content.kind).toBe("file"),
    );
  };
  if (loadInitialListing) {
    createSessionWorkspaceProps(state, { expanded: true });
    await settled();
  }
  const finish = (outcome: "success" | "failure") =>
    outcome === "success" ? resolve(listing) : reject(new Error("old listing unavailable"));
  return { state, listing, listFiles, resolve, finish, props, settled, reload, openFile };
}

afterEach(() => vi.useRealTimers());

it.each([
  ["directory", "success"],
  ["directory", "failure"],
  ["search", "success"],
  ["search", "failure"],
] as const)("ignores an old %s %s without bypassing query scheduling", async (query, outcome) => {
  const { state, listFiles, finish, props, reload } = await fixture();
  vi.useFakeTimers();
  const searching = query === "search";
  reload();
  props()[searching ? "onSearch" : "onBrowsePath"](searching ? "inventory" : "reports");
  finish(outcome);
  await vi.advanceTimersByTimeAsync(0);
  expect(props()).toMatchObject({ loading: false, error: null, list: null });
  createSessionWorkspaceProps(state, { expanded: true });
  if (searching) {
    expect(listFiles).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(159);
    expect(listFiles).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(listFiles).toHaveBeenCalledTimes(3);
  expect(listFiles).toHaveBeenLastCalledWith(state.sessionKey, {
    path: searching ? "" : "reports",
    search: searching ? "inventory" : "",
    agentId: "main",
  });
});

it.each([
  "file",
  "refresh",
  "missing",
  "unknown",
  "wrong-path",
  "repository",
  "retained",
  "deleted",
  "oversized",
  "unavailable",
  "directory",
] as const)("reveals only an existing off-page file (%s)", async (status) => {
  const { state, resolve, props, settled, reload, listFiles, listing } = await fixture();
  const workspace = getSessionWorkspace(state);
  const retained = status === "retained" || status === "deleted";
  const folder = status === "repository" || retained ? "" : "./@team";
  const target = folder ? `${folder}/last.md` : retained ? "@report.md" : "./@report.md";
  workspace.browserPath = folder ? "@team" : "";
  workspace.pendingReveal = target.replace(/^\.\//, "");
  const remote = status === "unknown" || status === "wrong-path";
  const refreshFails = status === "refresh";
  const rooted = status === "file" || refreshFails || status === "missing" || remote;
  const page: SessionWorkspaceListResult = {
    ...listing,
    root: rooted ? "/workspace" : undefined,
    browser: { path: folder, entries: [], truncated: true },
  };
  if (retained) {
    page.gitCheckout = true;
    page.files = [
      workspaceFile(target, "modified", { workspacePath: target, missing: status === "deleted" }),
    ];
  }
  if (status === "directory") {
    page.browser = {
      path: folder,
      entries: [{ name: "last.md", path: target, kind: "directory" }],
    };
  }
  const path = `/workspace/${target}`;
  const statFiles = vi.fn().mockResolvedValue({
    files: [{ path, status: remote ? "unknown" : refreshFails ? "file" : status }],
  });
  const getFile = vi.fn().mockResolvedValue({
    file: textFile(workspace.pendingReveal, "last", {
      workspacePath: status === "wrong-path" ? "other.md" : target,
    }),
  });
  if (status === "oversized" || status === "unavailable") {
    getFile.mockRejectedValue(
      gatewayRequestError("INVALID_REQUEST", status, {
        details: {
          type: status === "oversized" ? "session_file_too_large" : "session_file_not_found",
          path: target.slice(2),
        },
      }),
    );
  }
  state.sessions = createSessionCapabilityFixture({ listFiles, statFiles, getFile });
  const interrupted = status === "unknown" || status === "repository";
  if (interrupted) {
    let published = props();
    const unsubscribe = sessionWorkspaceForHost(state).subscribe(() => {
      published = props();
    });
    const lookup = rooted ? statFiles : getFile;
    lookup.mockImplementationOnce(async () => {
      unsubscribe();
      expect(published.list?.browser).toEqual(page.browser);
      expect(published.loading).toBe(false);
      expect(published.activeId).toBeNull();
      throw new Error("Reconnect the device and try again.");
    });
    listFiles.mockResolvedValue(page);
  }
  if (status === "file" || refreshFails) {
    statFiles.mockImplementationOnce(async () => {
      if (refreshFails) {
        listFiles.mockRejectedValueOnce(new Error("Folder refresh failed"));
      }
      refreshSessionWorkspaceState(state, true);
      return { files: [{ path, status: "missing" }] };
    });
    listFiles.mockResolvedValue(page);
  }
  reload();
  resolve(page);
  await workspace.readResult;
  if (refreshFails) {
    await workspace.readResult;
    expect(props().error).toContain("Folder refresh failed");
    listFiles.mockResolvedValueOnce({
      ...page,
      browser: {
        path: folder,
        truncated: true,
        entries: [{ name: "new.md", path: `${folder}/new.md`, kind: "file" }],
      },
    });
    props().onRetry();
    await workspace.readResult;
  }
  if (interrupted) {
    expect(props().error).toContain("Reconnect the device");
    expect(props().list?.browser).toEqual(page.browser);
    expect(props().activeId).toBeNull();
    const listings = listFiles.mock.calls.length;
    props().onRetry();
    await workspace.readResult;
    expect(listFiles).toHaveBeenCalledTimes(listings);
  }
  createSessionWorkspaceProps(state, { expanded: true });
  await settled();
  expect(props().error).toBeNull();
  if (status === "directory" || status === "deleted") {
    expect(props().list?.browser).toEqual(page.browser);
    expect(props().activeId).toBeNull();
    expect(props().list?.revealPath).toBeUndefined();
    expect(getFile).not.toHaveBeenCalled();
    return;
  }
  const absent = status === "missing" || status === "unavailable" || status === "wrong-path";
  expect(props().list?.browser?.entries.map((entry) => entry.path)).toEqual(
    absent ? [] : refreshFails ? [`${folder}/new.md`, target] : [target],
  );
  expect(props().activeId).toBe(
    absent ? null : sessionWorkspaceFileKey(state.sessionKey, page.root, target),
  );
  expect(props().browserPath).toBe(folder);
  if (rooted) {
    expect(statFiles).toHaveBeenCalledWith(state.sessionKey, [{ path }], { agentId: "main" });
  }
  if (!rooted || remote) {
    expect(getFile).toHaveBeenCalledWith(state.sessionKey, rooted ? path : target, {
      agentId: "main",
    });
  } else {
    expect(getFile).not.toHaveBeenCalled();
  }
});

it("shows name matches first and adds text matches from the current search only", async () => {
  const { state, listing, listFiles } = await fixture();
  const props = () => createSessionWorkspaceProps(state, { presentation: "desktop" });
  const named = { kind: "file" as const, name: "inventory.csv", path: "reports/inventory.csv" };
  const inside = {
    kind: "file" as const,
    name: "notes.md",
    path: "notes.md",
    match: { line: 3, text: "recount the inventory" },
  };
  const searchListing = (search: string, entries: (typeof named | typeof inside)[]) => ({
    ...listing,
    root: "/workspace",
    browser: { path: "", search, entries },
  });
  const contents = new Map<string, ReturnType<typeof createDeferred<SessionWorkspaceListResult>>>();
  listFiles
    .mockReset()
    .mockImplementation(async (_key: string, options: { search: string; contents?: boolean }) => {
      if (!options.contents) {
        const search = options.search.trim();
        return searchListing(search, search === "inventory" ? [named] : []);
      }
      const deferred = createDeferred<SessionWorkspaceListResult>();
      contents.set(options.search.trim(), deferred);
      return deferred.promise;
    });
  vi.useFakeTimers();
  props().onSearch(" inventory ");
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(contents.has("inventory")).toBe(true));
  expect(props().searchingContents).toBe(true);
  expect(props().list?.browser?.entries).toEqual([named]);

  const partial = searchListing("inventory", [inside]);
  contents.get("inventory")!.resolve({
    ...partial,
    browser: { ...partial.browser, truncated: true },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(props().searchingContents).toBe(false);
  expect(props().list?.browser?.entries).toEqual([named, inside]);

  const accepted = contents.get("inventory");
  refreshSessionWorkspaceState(state, true);
  await vi.waitFor(() => expect(contents.get("inventory")).not.toBe(accepted));
  expect(props().list?.browser?.entries).toEqual([named, inside]);
  contents.get("inventory")!.resolve(searchListing("inventory", []));
  await vi.advanceTimersByTimeAsync(0);
  expect(props().list?.browser?.truncated).not.toBe(true);
  expect(props().list?.browser?.entries).toEqual([named]);

  props().onSearch("recount");
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(contents.has("recount")).toBe(true));
  props().onSearch("count");
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(contents.has("count")).toBe(true));
  contents.get("recount")!.resolve(searchListing("recount", [inside]));
  await vi.advanceTimersByTimeAsync(0);
  expect(props()).toMatchObject({ searchingContents: true });
  expect(props().list?.browser).toMatchObject({ search: "count", entries: [] });

  contents.get("count")!.reject(new Error("text search unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect(props()).toMatchObject({ searchingContents: false });
  expect(props().list?.browser).toMatchObject({ search: "count", entries: [], truncated: true });

  const resolved = contents.get("recount");
  props().onSearch("recount");
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(contents.get("recount")).not.toBe(resolved));
  const earlier = contents.get("recount")!;
  props().onSearch("inventory");
  props().onSearch("recount");
  earlier.reject(new Error("text search unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect(props().list?.browser?.truncated).not.toBe(true);
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(contents.get("recount")).not.toBe(earlier));
  expect(props()).toMatchObject({ searchingContents: true });
  contents.get("recount")!.resolve(searchListing("recount", [inside]));
  await vi.advanceTimersByTimeAsync(0);
  expect(props()).toMatchObject({ searchingContents: false });
  expect(props().list?.browser).toMatchObject({ search: "recount", entries: [inside] });
  expect(props().list?.browser?.truncated).not.toBe(true);
});

it("keeps mobile Files search to names", async () => {
  const { state, listing, listFiles } = await fixture();
  const props = () => createSessionWorkspaceProps(state, { presentation: "mobile" });
  listFiles.mockReset().mockResolvedValue({
    ...listing,
    root: "/workspace",
    browser: { path: "", search: "inventory", entries: [] },
  });
  vi.useFakeTimers();
  props().onSearch("inventory");
  await vi.advanceTimersByTimeAsync(160);
  await vi.waitFor(() => expect(props().loading).toBe(false));
  expect(listFiles.mock.calls.map(([, options]) => options)).toEqual([
    { path: "", search: "inventory", agentId: "main" },
  ]);
});

it.each([false, true])("retains selection across absent rows (reopen=%s)", async (reopen) => {
  const { listing, listFiles, resolve, props, settled, reload, openFile } = await fixture();
  if (reopen) {
    await openFile();
  }
  reload();
  await openFile();
  const selected = props().activeId;
  expect(selected).toBeTruthy();
  resolve(listing);
  await settled();
  expect(props().activeId).toBe(selected);

  reload();
  await settled();
  expect(props().activeId).toBe(selected);
  listFiles.mockResolvedValue({
    ...listing,
    browser: {
      path: "reports",
      entries: [{ kind: "file", name: "inventory.csv", path: "reports/inventory.csv" }],
    },
  });
  props().onBrowsePath("reports");
  await settled();
  expect(props().activeId).toBe(selected);
  expect(props().list?.browser?.entries[0]?.path).toBe("reports/inventory.csv");
});

describe("workspace catalog demand", () => {
  it.each(["refresh", "force"] as const)(
    "does not reuse an old directory request after %s invalidation",
    async (invalidation) => {
      const { state, listing } = await fixture({ loadInitialListing: false });
      const oldResponse = createDeferred<SessionWorkspaceListResult>();
      const freshResponse = createDeferred<SessionWorkspaceListResult>();
      const listFiles = vi
        .fn()
        .mockReturnValueOnce(oldResponse.promise)
        .mockReturnValueOnce(freshResponse.promise);
      state.sessions = createSessionCapabilityFixture({ listFiles });
      const oldLoad = loadSessionWorkspaceDirectory(state, "");
      if (invalidation === "refresh") {
        refreshSessionWorkspaceState(state, false);
      } else {
        loadSessionWorkspace(state, getSessionWorkspace(state), true);
      }
      const freshLoad = loadSessionWorkspaceDirectory(state, "");
      expect(listFiles).toHaveBeenCalledTimes(2);
      freshResponse.resolve({
        ...listing,
        browser: { path: "", entries: [{ kind: "file", path: "new.md", name: "new.md" }] },
      });
      await freshLoad;
      oldResponse.resolve({
        ...listing,
        browser: { path: "", entries: [{ kind: "file", path: "old.md", name: "old.md" }] },
      });
      await oldLoad;
      expect(
        getSessionWorkspace(state).directories?.[""]?.browser?.entries.map((entry) => entry.path),
      ).toEqual(["new.md"]);
    },
  );

  it("reloads invalidated in-flight artifacts for Files without retained demand", async () => {
    const { state } = await fixture({ loadInitialListing: false });
    const oldResponse = createDeferred<ArtifactResult>();
    const freshResponse = createDeferred<ArtifactResult>();
    const request = vi
      .fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockReturnValueOnce(freshResponse.promise);
    state.client = createGatewayBrowserClientFixture({ request });
    createSessionWorkspaceProps(state, { expanded: true });
    const oldLoad = loadSessionWorkspaceArtifacts(state);
    refreshSessionWorkspaceState(state, true);
    oldResponse.resolve({
      artifacts: [artifact("old", "old.txt")],
    });
    await oldLoad;
    expect(request).toHaveBeenCalledTimes(2);
    expect(getSessionWorkspace(state).artifacts?.loaded).toBe(false);
    expect(getSessionWorkspace(state).artifacts?.items).toEqual([]);
    const freshLoad = loadSessionWorkspaceArtifacts(state);
    freshResponse.resolve({
      artifacts: [artifact("fresh", "fresh.txt")],
    });
    await freshLoad;
    expect(getSessionWorkspace(state).artifacts?.items.map((item) => item.id)).toEqual(["fresh"]);
    expect(getSessionWorkspace(state).artifacts?.loaded).toBe(true);
  });

  it.each(["before", "after"] as const)(
    "refreshes invalidated Outputs only when Details reopens %s the stale read settles",
    async (reopen) => {
      const { state, listFiles } = await fixture({ loadInitialListing: false });
      const pending = createDeferred<ArtifactResult>();
      const request = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ artifacts: [artifact("fresh")] });
      state.client = createGatewayBrowserClientFixture({ request });

      const release = retainSessionWorkspaceArtifacts(state, "assistant");
      const reading = loadSessionWorkspaceArtifacts(state, false, "assistant");
      refreshSessionWorkspaceState(state, false);
      release();
      const workspace = getSessionWorkspace(state);
      let close =
        reopen === "before" ? retainSessionWorkspaceArtifacts(state, "assistant") : undefined;
      expect(request).toHaveBeenCalledTimes(1);
      pending.resolve({ artifacts: [artifact("stale")] });
      await reading;

      if (!close) {
        expect(request).toHaveBeenCalledTimes(1);
        expect(workspace.assistantArtifacts).toMatchObject({
          items: [],
          loaded: false,
          loading: false,
        });
        close = retainSessionWorkspaceArtifacts(state, "assistant");
      }
      await workspace.assistantArtifacts?.readResult;
      close();
      expect(request).toHaveBeenCalledTimes(2);
      expect(workspace.assistantArtifacts?.items).toEqual([artifact("fresh")]);
      expect(listFiles).not.toHaveBeenCalled();
    },
  );

  it("keeps assistant Outputs separate from Files and retains resolved data during refresh errors", async () => {
    const { state, listFiles } = await fixture({ loadInitialListing: false });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ artifacts: [artifact("delivered")] })
      .mockResolvedValueOnce({ artifacts: [artifact("upload"), artifact("delivered")] });
    state.client = createGatewayBrowserClientFixture({ request });
    const release = retainSessionWorkspaceArtifacts(state, "assistant");
    await loadSessionWorkspaceArtifacts(state, false, "assistant");
    await loadSessionWorkspaceArtifacts(state);
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { sessionKey: state.sessionKey, agentId: "main", messageRole: "assistant" },
      { sessionKey: state.sessionKey, agentId: "main" },
    ]);
    const workspace = getSessionWorkspace(state);
    expect(
      [workspace.assistantArtifacts, workspace.artifacts].map((list) =>
        list?.items.map((item) => item.id),
      ),
    ).toEqual([["delivered"], ["upload", "delivered"]]);
    expect(listFiles).not.toHaveBeenCalled();
    request.mockRejectedValueOnce(new Error("refresh unavailable"));
    refreshSessionWorkspaceState(state, false);
    await loadSessionWorkspaceArtifacts(state, false, "assistant");
    expect(getSessionWorkspace(state).assistantArtifacts).toMatchObject({
      resolved: true,
      loaded: false,
      loading: false,
      error: "refresh unavailable",
      items: [artifact("delivered")],
    });
    release();
  });

  it("fills filter-expanded ancestors on All without loading unexpanded descendants", async () => {
    const { state, listing } = await fixture({ loadInitialListing: false });
    const listFiles = vi.fn(async (_key: string, options?: { path?: string }) => ({
      ...listing,
      files: [
        workspaceFile("src/nested/changed.ts", "modified", {
          workspacePath: "src/nested/changed.ts",
        }),
      ],
      browser: {
        path: options?.path ?? "",
        entries: [{ path: "src/nested/unopened", name: "unopened", kind: "directory" as const }],
      },
    }));
    state.sessions = createSessionCapabilityFixture({ listFiles });
    createSessionWorkspaceProps(state, { expanded: true, presentation: "desktop" });
    await vi.waitFor(() => expect(getSessionWorkspace(state).loading).toBe(false));
    const props = createSessionWorkspaceProps(state, { presentation: "desktop" });
    props.onSetFilter("changed");
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(getSessionWorkspace(state).tree?.expandedPaths).toEqual(["", "src", "src/nested"]);
    props.onSetFilter("all");
    expect(listFiles.mock.calls.map(([, options]) => options?.path)).toEqual([
      "",
      "src",
      "src/nested",
    ]);
    await Promise.all([
      loadSessionWorkspaceDirectory(state, "src"),
      loadSessionWorkspaceDirectory(state, "src/nested"),
    ]);
    props.onSetFilter("all");
    expect(listFiles).toHaveBeenCalledTimes(3);
  });

  it("shares Outputs and Files artifact demand without loading a tree for Outputs", async () => {
    const { state, listFiles } = await fixture({ loadInitialListing: false });
    const response = createDeferred<ArtifactResult>();
    const request = vi.fn(() => response.promise);
    state.client = createGatewayBrowserClientFixture({ request });
    const release = retainSessionWorkspaceArtifacts(state);
    const joined = loadSessionWorkspaceArtifacts(state);
    expect(listFiles).not.toHaveBeenCalled();
    createSessionWorkspaceProps(state, { expanded: true });
    expect(request).toHaveBeenCalledTimes(1);
    response.resolve({
      artifacts: [artifact("assistant-result", "report.md")],
    });
    await joined;
    await vi.waitFor(() => expect(getSessionWorkspace(state).loading).toBe(false));
    expect(getSessionWorkspace(state).artifacts?.items[0]?.id).toBe("assistant-result");
    expect(getSessionWorkspace(state).list?.artifacts?.[0]?.id).toBe("assistant-result");
    refreshSessionWorkspaceState(state, false);
    await loadSessionWorkspaceArtifacts(state);
    expect(request).toHaveBeenCalledTimes(2);
    expect(listFiles).toHaveBeenCalledTimes(1);
    release();
  });

  it("keeps artifact results scoped when the session changes during a request", async () => {
    const { state } = await fixture({ loadInitialListing: false });
    const oldResponse = createDeferred<ArtifactResult>();
    const request = vi
      .fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockResolvedValue({ artifacts: [] });
    state.client = createGatewayBrowserClientFixture({ request });
    const old = loadSessionWorkspaceArtifacts(state);
    state.sessionKey = "agent:main:other";
    await loadSessionWorkspaceArtifacts(state);
    oldResponse.resolve({
      artifacts: [artifact("old-file", "private.md")],
    });
    await old;
    expect(getSessionWorkspace(state).artifacts?.items).toEqual([]);
    expect(getSessionWorkspace(state).sessionKey).toBe("agent:main:other");
  });

  it("loads only expanded directories and shares concurrent demand for the same directory", async () => {
    const { state } = await fixture({ loadInitialListing: false });
    const response = createDeferred<SessionWorkspaceListResult>();
    const listFiles = vi.fn(() => response.promise);
    state.sessions = createSessionCapabilityFixture({ listFiles });
    const first = loadSessionWorkspaceDirectory(state, "docs");
    const second = loadSessionWorkspaceDirectory(state, "docs");
    expect(listFiles).toHaveBeenCalledTimes(1);
    response.resolve({
      sessionKey: state.sessionKey,
      files: [],
      browser: {
        path: "docs",
        entries: [
          { path: "docs/guides", name: "guides", kind: "directory" },
          { path: "docs/readme.md", name: "readme.md", kind: "file" },
        ],
      },
    });
    await Promise.all([first, second]);
    await loadSessionWorkspaceDirectory(state, "docs");
    expect(listFiles).toHaveBeenCalledTimes(1);
    expect(Object.keys(getSessionWorkspace(state).directories ?? {})).toEqual(["docs"]);
    expect(
      getSessionWorkspace(state).directories?.docs?.browser?.entries.map((entry) => entry.path),
    ).toEqual(["docs/guides", "docs/readme.md"]);
  });
});

it("keeps unresolved, project, external and artifact homonyms distinct", () => {
  const listing = catalogListing(
    [
      workspaceFile("docs/report.md", "modified", { missing: true }),
      workspaceFile("../docs/report.md", "read", { workspacePath: "docs/report.md" }),
      workspaceFile("/outside/report.md", "modified", { workspacePath: "/outside/report.md" }),
    ],
    {
      artifacts: [artifact("opaque-id", "report.md")],
      browser: {
        path: "docs",
        entries: [{ path: "docs/report.md", name: "report.md", kind: "file" }],
      },
    },
  );
  const catalog = projectWorkspaceCatalog(listing);
  expect(catalog.session).toMatchObject([
    { key: "file:docs/report.md", path: "docs/report.md", origin: "session", activity: "modified" },
    { path: "/outside/report.md" },
    { artifactId: "opaque-id" },
  ]);
  expect(catalog.session.map((entry) => entry.artifactId ?? entry.path)).toEqual([
    "docs/report.md",
    "/outside/report.md",
    "opaque-id",
  ]);
  expect(catalog.project.get("docs/report.md")?.activity).toBe("read");
  expect(catalog.session[0]?.key).not.toBe(catalog.project.get("docs/report.md")?.key);
  expect([...workspaceCatalogChildren(catalog, "changed").values()].flat()).toEqual([]);
  const children = workspaceCatalogChildren(catalog, "read");
  expect(children.get("")?.map((entry) => entry.name)).toEqual(["docs"]);
  expect(children.get("docs")?.map((entry) => entry.name)).toEqual(["report.md"]);
  const results = workspaceCatalogSearch(listing, "report");
  expect(results).toHaveLength(4);
  expect(new Set(results.map((entry) => entry.key)).size).toBe(4);
  expect(workspaceCatalogSearch(listing, "opaque-id")).toEqual([]);
  expect(workspaceCatalogSearch(listing, "")).toEqual([]);
});

it("files literal ./ names under the root, not a separate dot folder", () => {
  const catalog = projectWorkspaceCatalog(
    catalogListing([workspaceFile("~/report.txt", "read", { workspacePath: "./~/report.txt" })], {
      browser: {
        path: "",
        entries: [
          { path: "./~", name: "~", kind: "directory" },
          { path: "./@team", name: "@team", kind: "directory" },
          { path: "report.txt", name: "report.txt", kind: "file" },
        ],
      },
    }),
  );
  const children = workspaceCatalogChildren(catalog, "all");
  expect(
    children
      .get("")
      ?.map((entry) => entry.path)
      .toSorted(),
  ).toEqual(["./@team", "./~", "report.txt"]);
  expect(children.get("./~")?.map((entry) => entry.workspacePath)).toEqual(["./~/report.txt"]);
  expect(catalog.project.has(".")).toBe(false);
});

it("joins Files entries with the root's own separators", () => {
  expect(workspaceBrowserFilePath("/work/", "docs\\archive/report.md")).toBe(
    "/work/docs\\archive/report.md",
  );
  expect(workspaceBrowserFilePath("C:\\work", "docs/archive/report.md")).toBe(
    "C:\\work\\docs\\archive\\report.md",
  );
  expect(workspaceBrowserFilePath("C:/work", "docs\\archive/report.md")).toBe(
    "C:/work/docs/archive/report.md",
  );
});

it("searches local Files candidates with sigma equivalence and literal separators", () => {
  const file = "ΕΛΕΓΧΟΣ/A  B.md";
  const listing = catalogListing([workspaceFile(file, "modified")], {
    artifacts: [artifact("report", "ΕΛΕΓΧΟΣ")],
    browser: {
      path: "",
      search: "unrelated",
      entries: [{ path: "stale.md", name: "stale.md", kind: "file" }],
    },
  });
  for (const query of ["Σ", "σ", "ς", "  Σ  "]) {
    expect(workspaceCatalogSearch(listing, query).map((entry) => entry.path)).toEqual([
      file,
      "ΕΛΕΓΧΟΣ",
    ]);
  }
  expect(workspaceCatalogSearch(listing, "A  B.md")).toHaveLength(1);
  expect(workspaceCatalogSearch(listing, "A B.md")).toEqual([]);
  expect(workspaceCatalogSearch(listing, "A--B.md")).toEqual([]);
});

it.each([
  ["types.d.ts", "types", ".d.ts"],
  ["backup.tar.gz", "backup", ".tar.gz"],
  [".gitignore", ".gitignore", ""],
])("keeps the complete suffix of %s", (name, stem, extension) => {
  expect(splitWorkspaceFilename(name)).toEqual({ stem, extension });
});

it.each([false, true])(
  "unions activity for canonical aliases regardless of order (reverse: %s)",
  (reverse) => {
    const files: SessionWorkspaceListResult["files"] = [
      workspaceFile("report.md", "modified", { workspacePath: "docs/report.md" }),
      workspaceFile("../docs/report.md", "read", { workspacePath: "docs/report.md" }),
    ];
    const listing = catalogListing(reverse ? files.toReversed() : files);
    const catalog = projectWorkspaceCatalog(listing);
    expect(catalog.project.get("docs/report.md")?.activity).toBe("mixed");
    expect(catalog.filters).toEqual(["all", "changed", "read"]);
    for (const filter of ["changed", "read"] as const) {
      expect(
        [...workspaceCatalogChildren(catalog, filter).values()]
          .flat()
          .filter((row) => !row.directory),
      ).toHaveLength(1);
    }
    expect(workspaceCatalogSearch(listing, "report")).toMatchObject([
      { activity: "mixed", workspacePath: "docs/report.md" },
    ]);
  },
);

it("offers folder filters only for project files inside that path boundary", () => {
  const catalog = projectWorkspaceCatalog(
    catalogListing(
      [
        workspaceFile("ui/change.ts", "modified", { workspacePath: "ui/change.ts" }),
        workspaceFile("ui-other/read.md", "read", { workspacePath: "ui-other/read.md" }),
        workspaceFile("/outside/notes.md", "read"),
      ],
      {
        artifacts: [artifact("report", "report.md")],
      },
    ),
  );
  expect(catalog.filters).toEqual(["all", "changed", "read", "artifacts"]);
  expect(workspaceCatalogFilters(catalog, "")).toEqual(["all", "changed", "read"]);
  expect(workspaceCatalogFilters(catalog, "ui")).toEqual(["all", "changed"]);
  expect(workspaceCatalogFilters(catalog, "ui-other")).toEqual(["all", "read"]);
  expect(workspaceCatalogFilters(catalog, "empty")).toEqual(["all"]);
});

it("keeps flat catalog request identities, metadata and artifact search scope", () => {
  const listing = catalogListing(
    [
      workspaceFile("nested/report.md", "modified", {
        workspacePath: "docs/report.md",
        size: 2048,
        missing: true,
      }),
      workspaceFile("read.md", "read"),
    ],
    {
      artifacts: [
        { ...artifact("opaque-id", "Portrait"), mimeType: "image/jpeg", sizeBytes: 4096 },
      ],
      browser: {
        path: "docs",
        entries: [{ path: "docs/report.md", name: "report.md", kind: "file", size: 8192 }],
      },
    },
  );
  const flat = projectWorkspaceCatalog(listing, [], "session");
  expect(flat.session[0]).toMatchObject({
    key: "file:nested/report.md",
    path: "nested/report.md",
    workspacePath: "docs/report.md",
    origin: "session",
    size: 2048,
    missing: true,
  });
  expect(flat.session[2]).toMatchObject({ artifactId: "opaque-id", size: 4096 });
  expect([...flat.project.keys()]).toEqual(["docs/report.md"]);
  expect(workspaceCatalogChildren(flat, "all", "docs").get("docs")).toMatchObject([
    { path: "docs/report.md", origin: "workspace", size: 8192 },
  ]);
  expect(workspaceCatalogSearch(listing, "report", "session").map((entry) => entry.origin)).toEqual(
    ["session", "workspace"],
  );
  for (const query of ["opaque-id", "IMAGE/JPEG"]) {
    expect(workspaceCatalogSearch(listing, query, "session")).toMatchObject([
      { artifactId: "opaque-id" },
    ]);
    expect(workspaceCatalogSearch(listing, query)).toEqual([]);
  }
  listing.browser!.search = "old-query";
  expect(workspaceCatalogSearch(listing, "report", "session").map((entry) => entry.origin)).toEqual(
    ["session"],
  );
});

it("keeps accepted Changes totals through a same-workspace refresh, never across sessions", async () => {
  const { state } = await fixture({ loadInitialListing: false });
  const totals = (additions: number): SessionsDiffResult => ({
    sessionKey: state.sessionKey,
    files: [],
    additions,
    deletions: 84,
  });
  const stale = createDeferred<SessionsDiffResult>();
  const request = vi
    .fn()
    .mockResolvedValueOnce(totals(4656))
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(totals(4700));
  Object.assign(state, {
    client: createGatewayBrowserClientFixture({ request }),
    hello: gatewayHelloForMethods(["sessions.diff"], ["operator.read"]),
    sessionWorkspaceReadDisabledReason: null,
  });
  const diff = () => {
    const content = resolveSessionDiffSidebarContent(state);
    return content?.kind === "session-diff" ? content : undefined;
  };
  const summary = { scope: "uncommitted" } as const;
  await diff()?.load(summary, { summaryOnly: true });
  const staleLoad = diff()?.load(summary, { summaryOnly: true, refresh: true });
  refreshSessionWorkspace(state, false);
  expect(diff()?.uncommitted?.additions).toBe(4656);
  await diff()?.load(summary, { summaryOnly: true });
  stale.resolve(totals(1));
  await staleLoad;
  expect(diff()?.uncommitted?.additions).toBe(4700);
  state.sessionKey = "agent:main:other";
  expect(diff()?.uncommitted).toBeUndefined();
});
