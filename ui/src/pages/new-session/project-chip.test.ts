import { describe, expect, it } from "vitest";
import { pathDisplayName } from "../../lib/path-display.ts";
import { projectCloneInput, resolveProjectChip } from "./project-chip.ts";

const project = {
  id: "openclaw",
  displayName: "OpenClaw",
  repositoryIdentity: "acme-labs/console",
  repoRoot: "/workspace/openclaw",
  source: "registered" as const,
};

describe("What chip state", () => {
  it.each([
    {
      name: "hides recent places and an unmatched workspace during a project query",
      query: "site",
      expectedRecents: 0,
      showWorkspace: false,
    },
  ])("$name", ({ query, expectedRecents, showWorkspace }) => {
    const state = resolveProjectChip({
      folder: "",
      workspace: "/workspace",
      selectedRemoteProject: null,
      recents: [],
      projectQuery: query,
    });
    expect(state.recentItems()).toHaveLength(expectedRecents);
    expect(
      state.recentItems().some((row) => row.kind === "folder" && row.folder === "/workspace"),
    ).toBe(showWorkspace);
  });

  it.each([
    ["/workspace/Cafe\u0301", "Caf\u00e9"],
    ["/workspace/J\u030c", "\u01f0"],
  ])("matches canonically equivalent Unicode in workspace %s", (workspace, projectQuery) => {
    expect(pathDisplayName(workspace)).not.toBe(projectQuery);
    const state = resolveProjectChip({
      folder: "",
      workspace,
      selectedRemoteProject: null,
      recents: [],
      projectQuery,
    });
    expect(state.recentItems()).toMatchObject([{ kind: "folder", folder: workspace }]);
  });

  it("keeps one workspace in its recent position across equivalent paths", () => {
    const workspace = "C:\\Work\\Console";
    const folder = { kind: "folder" as const, folder: "C:/work/app", displayName: "app" };
    const alias = "c:/work/console/";
    const params = {
      folder: workspace,
      workspace,
      selectedRemoteProject: null,
      recents: [folder, { ...folder, folder: alias, displayName: "console" }],
    };
    const row = { kind: "folder", folder: workspace, displayName: "Console" };
    expect(resolveProjectChip({ ...params, projectQuery: "work" }).recentItems()).toEqual([
      folder,
      row,
    ]);
    expect(resolveProjectChip({ ...params, projectQuery: alias }).recentItems()).toEqual([row]);
  });

  it("omits project recents already shown in the project list", () => {
    const folderRecent = {
      kind: "folder" as const,
      folder: "/workspace/scratch",
      displayName: "scratch",
    };
    const repositoryRecent = {
      kind: "repository" as const,
      url: "https://github.com/octocat/hello-world.git",
      displayName: "hello-world",
    };
    const state = resolveProjectChip({
      folder: "",
      workspace: "/workspace",
      selectedProject: project,
      selectedRemoteProject: null,
      recents: [
        { kind: "project", projectId: "openclaw", displayName: "OpenClaw" },
        folderRecent,
        repositoryRecent,
      ],
      projectQuery: "",
    });

    expect(state.recentItems()).toEqual([
      { kind: "folder", folder: "/workspace", displayName: "workspace" },
      folderRecent,
      repositoryRecent,
    ]);
    expect(state.label).toBe("acme-labs/console");
  });

  it.each([
    { name: "beside the workspace row", workspace: "/workspace", expected: [0, 1, 2, 3] },
    { name: "without a workspace row", workspace: "", expected: [0, 1, 2, 3, 4] },
    {
      name: "with a workspace already second in Recent",
      workspace: "/work/folder-1",
      expected: [0, 1, 2, 3, 4],
    },
    {
      name: "with the workspace outside the preview",
      workspace: "/work/folder-6",
      expected: [0, 1, 2, 3, 6],
    },
  ])("keeps Recent to five rows $name", ({ workspace, expected }) => {
    const recents = Array.from({ length: 8 }, (_, index) => ({
      kind: "folder" as const,
      folder: `/work/folder-${index}`,
      displayName: `folder-${index}`,
    }));
    const params = { folder: "", workspace, selectedRemoteProject: null, recents };
    const state = resolveProjectChip({ ...params, projectQuery: "" });
    const expectedRows = expected.map((index) => recents[index]);
    if (workspace === "/workspace") {
      expectedRows.unshift({ kind: "folder", folder: workspace, displayName: "workspace" });
    }
    expect(state.recentItems()).toEqual(expectedRows);
    const filtered = resolveProjectChip({ ...params, projectQuery: "FOLDER-7" });
    expect(filtered.recentItems()).toEqual([recents[7]]);
  });

  it.each([
    ["https://github.com/openclaw/openclaw.git", true],
    ["git@github.com:openclaw/openclaw.git", true],
    ["file:///tmp/openclaw.git", false],
    ["--upload-pack=touch-pwned", false],
    ["https://github.com/openclaw/openclaw.git --config=evil", false],
  ])("recognizes safe clone input %s", (value, expected) => {
    expect(projectCloneInput(value) !== null).toBe(expected);
  });
});
