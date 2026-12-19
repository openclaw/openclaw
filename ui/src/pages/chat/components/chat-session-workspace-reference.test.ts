import { describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../../api/gateway-connect-errors.ts";
import type { SessionWorkspaceListResult } from "../../../api/types.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { createSessionCapabilityFixture } from "../chat-session-capability.test-support.ts";
import { readFileDraft, setFileDraft } from "./chat-file-drafts.ts";
import { createSessionWorkspaceHost } from "./chat-session-workspace-host.test-support.ts";
import { createSessionWorkspaceProps } from "./chat-session-workspace-panel.ts";
import {
  createSidebarContentRecorder,
  loadedSidebarContent,
  textFile,
  workspaceFile,
} from "./chat-session-workspace.test-support.ts";
import { openSessionWorkspaceFile, type SessionWorkspaceHost } from "./chat-session-workspace.ts";

const downloadSessionFile = vi.hoisted(() =>
  vi.fn(async () => ({ url: "/download/report", filename: "REPORT.md" })),
);

vi.mock("../../../api/session-file-download.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/session-file-download.ts")>();
  return { ...actual, downloadSessionFile };
});

function createReferenceState(
  sessions: SessionWorkspaceHost["sessions"],
  methods: string[] = ["sessions.files.list", "sessions.files.set"],
): SessionWorkspaceHost {
  return createSessionWorkspaceHost({
    handleOpenSidebar: createSidebarContentRecorder(),
    hello: gatewayHelloForMethods(methods),
    sessionKey: "agent:main:current",
    sessions,
  });
}

function missingFileError() {
  return new GatewayRequestError({
    code: "INVALID_REQUEST",
    message: "session file not found",
    details: { type: "session_file_not_found" },
  });
}

type SearchEntries = Pick<
  NonNullable<SessionWorkspaceListResult["browser"]>,
  "entries" | "truncated"
>;
function searchListing(search: string, browser: SearchEntries) {
  return {
    sessionKey: "agent:main:current",
    root: "/workspace",
    files: [],
    browser: { path: "", search, ...browser },
  };
}

describe("session workspace file reference resolution", () => {
  it.each(["application/pdf", "application/octet-stream"])(
    "previews only detected PDFs and retains message-qualified downloads (%s)",
    async (mimeType) => {
      const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async (sessionKey) => ({
        sessionKey,
        root: "/original-workspace",
        file: workspaceFile("report.pdf", {
          workspacePath: "reports/report.pdf",
          previewKind: "unsupported",
          mimeType,
          size: 300_000,
        }),
      }));
      const state = createReferenceState(createSessionCapabilityFixture({ getFile }));
      const target = {
        path: "report.pdf",
        sessionKey: "agent:other:original",
        messageEntryId: "original-message",
      };
      await openSessionWorkspaceFile(state, target);
      const content = await loadedSidebarContent(state);
      expect(content.kind).toBe(mimeType === "application/pdf" ? "attachment" : "markdown");
      if (content.kind !== "attachment" && content.kind !== "markdown") {
        throw new Error("Expected a PDF preview or unsupported-file fallback");
      }
      expect(content.file).toMatchObject({
        path: "reports/report.pdf",
        absolutePath: "/original-workspace/reports/report.pdf",
        root: "/original-workspace",
      });
      await content.file!.download(new AbortController().signal);
      expect(downloadSessionFile).toHaveBeenLastCalledWith(
        state,
        {
          sessionKey: target.sessionKey,
          agentId: "other",
          path: "/original-workspace/reports/report.pdf",
          messageEntryId: target.messageEntryId,
        },
        expect.any(AbortSignal),
      );
    },
  );

  it("preserves a null file-capability result as an unavailable preview", async () => {
    const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async () => null);
    const listFiles = vi.fn();
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }), []);

    void openSessionWorkspaceFile(state, { path: "REPORT.md" });

    await vi.waitFor(() =>
      expect(state.sessionWorkspaceState?.previews.at(-1)?.content).toEqual({
        kind: "unavailable",
        message: "Couldn’t load REPORT.md. Check that the file still exists.",
      }),
    );
    expect(getFile).toHaveBeenCalledExactlyOnceWith("agent:main:current", "REPORT.md", {
      agentId: "main",
    });
    expect(listFiles).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "resolves a bare filename to the nested workspace file that search finds once",
      inputPath: "ORGANIZATION_REPORT.md",
      returnedPath: "labs/file-organizer/output/sorted-copy-001/ORGANIZATION_REPORT.md",
      search: true,
      content: "# Sorted",
    },
    {
      label:
        "keeps the successful root path for actions when the Gateway responds with a cwd-relative path",
      inputPath: "/workspace/src/readme.md",
      returnedPath: "src/readme.md",
      search: false,
      content: "# Readme",
    },
    {
      label:
        "uses the returned workspace file for actions after opening a sandbox-absolute reference",
      inputPath: "/sandbox/src/readme.md",
      returnedPath: "src/readme.md",
      search: false,
      content: "# Readme",
    },
  ])("$label", async ({ inputPath, returnedPath, search, content }) => {
    const requestPath = `/workspace/${returnedPath}`;
    const name = returnedPath.split("/").at(-1)!;
    const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async (sessionKey, path) => {
      if (path !== requestPath && (search || path !== inputPath)) {
        throw missingFileError();
      }
      return {
        sessionKey,
        root: "/workspace",
        file: textFile(returnedPath, content, { workspacePath: returnedPath, hash: "hash" }),
      };
    });
    const listFiles = vi
      .fn()
      .mockResolvedValue(
        searchListing(name, { entries: [{ path: returnedPath, name, kind: "file" }] }),
      );
    const setFile = vi.fn<SessionWorkspaceHost["sessions"]["setFile"]>(
      async (sessionKey, path) => ({
        sessionKey,
        file: workspaceFile(path, { workspacePath: path, kind: "modified", hash: "saved-hash" }),
      }),
    );
    const state = createReferenceState(
      createSessionCapabilityFixture({ getFile, listFiles, setFile }),
    );

    void openSessionWorkspaceFile(state, { path: inputPath });

    const sidebarContent = await loadedSidebarContent(state);
    if (search) {
      expect(listFiles).toHaveBeenCalledExactlyOnceWith("agent:main:current", {
        agentId: "main",
        path: "",
        search: name,
      });
    } else {
      expect(listFiles).not.toHaveBeenCalled();
    }
    expect(getFile).toHaveBeenLastCalledWith(
      "agent:main:current",
      search ? requestPath : inputPath,
      {
        agentId: "main",
      },
    );
    if (sidebarContent.kind !== "file" || !sidebarContent.edit) {
      throw new Error("expected editable resolved file content");
    }
    expect(sidebarContent.path).toBe(returnedPath);
    await sidebarContent.edit.save({ content: "# Updated", expectedHash: "hash" });
    expect(setFile).toHaveBeenLastCalledWith("agent:main:current", requestPath, "# Updated", {
      agentId: "main",
      expectedHash: "hash",
    });
    expect(sidebarContent.sessionFileSource).toEqual({
      sessionKey: "agent:main:current",
      agentId: "main",
      path: requestPath,
    });
    await sidebarContent.download?.(new AbortController().signal);
    expect(downloadSessionFile).toHaveBeenLastCalledWith(
      state,
      { sessionKey: "agent:main:current", agentId: "main", path: requestPath },
      expect.any(AbortSignal),
    );
    await sidebarContent.edit.fetchLatest();
    expect(getFile).toHaveBeenLastCalledWith("agent:main:current", requestPath, {
      agentId: "main",
    });
  });

  it("opens the unique nested match of a bare filename in a rootless device folder", async () => {
    const files: Record<string, string> = { "docs/report.md": "# Device report" };
    const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async (sessionKey, path) => {
      const content = files[path];
      if (content === undefined) {
        throw missingFileError();
      }
      return { sessionKey, file: textFile(path, content, { workspacePath: path }) };
    });
    const listFiles = vi.fn().mockResolvedValue({
      sessionKey: "agent:main:current",
      files: [],
      browser: {
        path: "",
        search: "report.md",
        entries: [{ path: "docs/report.md", name: "report.md", kind: "file" }],
      },
    });
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));

    void openSessionWorkspaceFile(state, { path: "report.md" });

    expect(await loadedSidebarContent(state)).toMatchObject({ rawText: "# Device report" });
    expect(getFile).toHaveBeenLastCalledWith("agent:main:current", "docs/report.md", {
      agentId: "main",
    });
  });

  it("uses the resolved nested path for oversized-file metadata", async () => {
    const nestedPath = "labs/output/REPORT.md";
    const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async (sessionKey, path) => {
      if (path === `/workspace/${nestedPath}`) {
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "session file too large",
          details: { type: "session_file_too_large", size: 4096 },
        });
      }
      throw missingFileError();
    });
    const listFiles = vi.fn().mockResolvedValue(
      searchListing("REPORT.md", {
        entries: [{ path: nestedPath, name: "REPORT.md", kind: "file" }],
      }),
    );
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));

    void openSessionWorkspaceFile(state, { path: "REPORT.md" });

    const sidebarContent = await loadedSidebarContent(state);
    if (sidebarContent.kind !== "markdown") {
      throw new Error("expected Markdown preview for REPORT.md");
    }
    expect(sidebarContent.fileDownload?.path).toBe(`/workspace/${nestedPath}`);
    expect(sidebarContent.rawText).toContain(`/workspace/${nestedPath}`);
  });

  it.each([
    { label: "managed", root: "/workspace", replaced: false },
    { label: "rootless repository", root: undefined, replaced: false },
    { label: "replaced managed", root: "/workspace", replaced: true },
    { label: "replaced rootless repository", root: undefined, replaced: true },
  ])(
    "keeps contextual oversized-file navigation in its $label source",
    async ({ root, replaced }) => {
      const source = { workspaceId: "workspace-a", root: root ?? null, fileRoot: root ?? null };
      const requestPath = root ? "/workspace/docs/run.log" : "./docs/run.log";
      const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(
        async (sessionKey, path) => {
          if (path === "docs/README.md") {
            return {
              sessionKey,
              root,
              source,
              file: textFile("docs/README.md", "[Log](run.log)", {
                workspacePath: "docs/README.md",
              }),
            };
          }
          if (path === requestPath) {
            throw new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "session file is too large to preview",
              details: {
                type: "session_file_too_large",
                path: "docs/run.log",
                size: 300 * 1024,
                maxPreviewBytes: 256 * 1024,
                ...(root ? { root } : {}),
                source: { ...source, workspaceId: replaced ? "workspace-b" : "workspace-a" },
              },
            });
          }
          throw missingFileError();
        },
      );
      const state = createReferenceState(createSessionCapabilityFixture({ getFile }));
      await openSessionWorkspaceFile(state, { path: "docs/README.md" });
      const document = await loadedSidebarContent(state);
      if (document.kind !== "file") {
        throw new Error("expected the source Markdown document");
      }
      const documentPreviewId = state.sessionWorkspaceState?.activePreviewId;

      await openSessionWorkspaceFile(state, { path: "run.log", relativeTo: document });

      if (replaced) {
        expect(state.sessionWorkspaceState?.error).toContain("The document’s workspace changed");
        expect(state.sessionWorkspaceState?.activePreviewId).toBe(documentPreviewId);
        expect(await loadedSidebarContent(state)).toBe(document);
        expect(state.sessionWorkspaceState?.previews).toHaveLength(1);
        return;
      }
      expect(state.sessionWorkspaceState?.error).toBeNull();
      const content = await loadedSidebarContent(state);
      expect(content.kind).toBe("markdown");
      if (content.kind !== "markdown" || !content.fileDownload) {
        throw new Error("expected oversized-file metadata with a download action");
      }
      expect(content.rawText).toContain(
        "This file can’t be previewed here. Choose Download file to save a copy.",
      );
      expect(content.rawText).toContain("307,200 bytes");
      expect(content.fileDownload).toMatchObject({ path: requestPath, name: "run.log" });
      await content.fileDownload.download(new AbortController().signal);
      expect(downloadSessionFile).toHaveBeenLastCalledWith(
        state,
        { sessionKey: "agent:main:current", agentId: "main", path: requestPath },
        expect.any(AbortSignal),
      );
    },
  );

  it.each([
    {
      label: "rootless",
      root: undefined,
      document: "./docs\\archive/index.md",
      expected: "./docs\\archive/report.md",
      sibling: "./docs/archive/report.md",
    },
    {
      label: "rootless UNC-like",
      root: undefined,
      document: "\\\\archive/index.md",
      expected: "./\\\\archive/report.md",
      sibling: "./archive/report.md",
    },
    {
      label: "POSIX-rooted UNC-like",
      root: "/work",
      document: "/work/\\\\archive/index.md",
      expected: "/work/\\\\archive/report.md",
      sibling: "/work/archive/report.md",
    },
    {
      label: "POSIX-rooted",
      root: "/work",
      document: "/work/docs\\archive/index.md",
      expected: "/work/docs\\archive/report.md",
      sibling: "/work/docs/archive/report.md",
    },
  ])(
    "follows a relative link inside a literal backslash folder of a $label document",
    async ({ root, document: documentPath, expected, sibling }) => {
      const source = { workspaceId: "device-folder", root: root ?? null, fileRoot: root ?? null };
      const files: Record<string, string> = {
        [documentPath]: "[Report](report.md)",
        [expected]: "# Literal folder report",
        [sibling]: "# Nested folder report",
      };
      const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(
        async (sessionKey, path) => {
          const content = files[path];
          if (content === undefined) {
            throw missingFileError();
          }
          const relative = root ? path.slice(root.length + 1) : path;
          return {
            sessionKey,
            root,
            source,
            file: textFile(relative.replace(/^\.\//, ""), content, { workspacePath: relative }),
          };
        },
      );
      const state = createReferenceState(createSessionCapabilityFixture({ getFile }));
      await openSessionWorkspaceFile(state, { path: documentPath });
      const document = await loadedSidebarContent(state);
      if (document.kind !== "file") {
        throw new Error("expected the source Markdown document");
      }

      await openSessionWorkspaceFile(state, { path: "report.md", relativeTo: document });

      expect(getFile).toHaveBeenLastCalledWith("agent:main:current", expected, expect.anything());
      expect(await loadedSidebarContent(state)).toMatchObject({
        rawText: "# Literal folder report",
      });
    },
  );

  it.each<{ label: string; browser: SearchEntries }>([
    {
      label: "several files share the name",
      browser: {
        entries: [
          { path: "a/REPORT.md", name: "REPORT.md", kind: "file" },
          { path: "b/REPORT.md", name: "REPORT.md", kind: "file" },
        ],
      },
    },
    {
      label: "the search listing was truncated",
      browser: {
        truncated: true,
        entries: [{ path: "a/REPORT.md", name: "REPORT.md", kind: "file" }],
      },
    },
    {
      label: "the match is a directory",
      browser: {
        entries: [{ path: "a/REPORT.md", name: "REPORT.md", kind: "directory" }],
      },
    },
  ])("keeps the missing-file failure when $label", async ({ browser }) => {
    const missing = missingFileError();
    const getFile = vi.fn().mockRejectedValue(missing);
    const listFiles = vi.fn().mockResolvedValue(searchListing("REPORT.md", browser));
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));

    void openSessionWorkspaceFile(state, { path: "REPORT.md" });

    await vi.waitFor(() =>
      expect(state.sessionWorkspaceState?.previews.at(-1)?.content?.kind).toBe("unavailable"),
    );
    expect(listFiles).toHaveBeenCalledOnce();
    expect(getFile).toHaveBeenCalledExactlyOnceWith("agent:main:current", "REPORT.md", {
      agentId: "main",
    });
  });

  it("never searches for a reference that already carries a path", async () => {
    const getFile = vi.fn().mockRejectedValue(missingFileError());
    const listFiles = vi.fn();
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));

    void openSessionWorkspaceFile(state, { path: "labs/output/REPORT.md" });

    await vi.waitFor(() =>
      expect(state.sessionWorkspaceState?.previews.at(-1)?.content?.kind).toBe("unavailable"),
    );
    expect(listFiles).not.toHaveBeenCalled();
  });
  it.each(["workspace", "session"] as const)(
    "reports a vanished root-less %s Files selection instead of opening a same-name file",
    async (origin) => {
      const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(
        async (sessionKey, path) => {
          if (path !== "archive/report.md") {
            throw missingFileError();
          }
          return {
            sessionKey,
            file: textFile(path, "# Archive", { workspacePath: path, hash: "hash" }),
          };
        },
      );
      const listFiles = vi.fn().mockResolvedValue({
        ...searchListing("report.md", {
          entries: [{ path: "archive/report.md", name: "report.md", kind: "file" }],
        }),
        root: undefined,
      });
      const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));

      createSessionWorkspaceProps(state).onOpenFile("report.md", origin);

      await vi.waitFor(() =>
        expect(state.sessionWorkspaceState?.previews.at(-1)?.content).toEqual({
          kind: "unavailable",
          message: "session file not found",
        }),
      );
      expect(getFile.mock.calls.map(([, path]) => path)).toEqual(["report.md"]);
      expect(listFiles).not.toHaveBeenCalledWith(
        "agent:main:current",
        expect.objectContaining({ search: "report.md" }),
      );
    },
  );
  function rootlessReport(root: { current: boolean }) {
    const getFile = vi.fn<SessionWorkspaceHost["sessions"]["getFile"]>(async (sessionKey, path) => {
      if (path === "report.md" && root.current) {
        return {
          sessionKey,
          file: textFile(path, "# Root", { workspacePath: path, hash: "root" }),
        };
      }
      if (path !== "archive/report.md") {
        throw missingFileError();
      }
      return {
        sessionKey,
        file: textFile(path, "# Archive", { workspacePath: path, hash: "archive" }),
      };
    });
    const listFiles = vi.fn().mockResolvedValue({
      ...searchListing("report.md", {
        entries: [{ path: "archive/report.md", name: "report.md", kind: "file" }],
      }),
      root: undefined,
    });
    return { getFile, listFiles };
  }

  function activeText(state: SessionWorkspaceHost) {
    return vi.waitFor(() => {
      const content = state.sessionWorkspaceState?.previews.find(
        (entry) => entry.id === state.sessionWorkspaceState?.activePreviewId,
      )?.content;
      if (content?.kind !== "file") {
        throw new Error("Sidebar file is not loaded");
      }
      return content;
    });
  }

  it("keeps a dirty searched draft when Files selects a new root file of the same name", async () => {
    const root = { current: false };
    const { getFile, listFiles } = rootlessReport(root);
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));
    await openSessionWorkspaceFile(state, { path: "report.md" });
    const nested = await activeText(state);
    expect(nested.rawText).toBe("# Archive");
    setFileDraft(nested, { content: "# Archive draft", expectedHash: "archive" });
    try {
      root.current = true;
      createSessionWorkspaceProps(state).onOpenFile("report.md", "workspace");
      await vi.waitFor(async () => expect((await activeText(state)).rawText).toBe("# Root"));
      expect(getFile.mock.calls.map(([, path]) => path).at(-1)).toBe("report.md");
      expect(readFileDraft(nested)).toEqual({
        content: "# Archive draft",
        expectedHash: "archive",
      });
      expect(
        state.sessionWorkspaceState?.previews.map((entry) =>
          entry.content.kind === "file" ? entry.content.rawText : entry.content.kind,
        ),
      ).toEqual(expect.arrayContaining(["# Archive", "# Root"]));
    } finally {
      setFileDraft(nested, null);
    }
  });

  it("keeps a pending chat search and an exact Files selection as separate requests", async () => {
    const root = { current: false };
    const { getFile, listFiles } = rootlessReport(root);
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    listFiles.mockImplementationOnce(async (...args: unknown[]) => {
      await searchGate;
      return rootlessReport(root).listFiles(...args);
    });
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));
    void openSessionWorkspaceFile(state, { path: "report.md" });
    await vi.waitFor(() => expect(listFiles).toHaveBeenCalledOnce());
    root.current = true;
    createSessionWorkspaceProps(state).onOpenFile("report.md", "workspace");
    await vi.waitFor(async () => expect((await activeText(state)).rawText).toBe("# Root"));
    releaseSearch();
    await vi.waitFor(() =>
      expect(
        state.sessionWorkspaceState?.previews.map((entry) =>
          entry.content.kind === "file" ? entry.content.rawText : entry.content.kind,
        ),
      ).toEqual(expect.arrayContaining(["# Root"])),
    );
    expect(getFile.mock.calls.filter(([, path]) => path === "report.md")).toHaveLength(2);
  });

  it("converges a chat reference and a Files selection that resolve to the same file", async () => {
    const { getFile, listFiles } = rootlessReport({ current: true });
    const state = createReferenceState(createSessionCapabilityFixture({ getFile, listFiles }));
    await openSessionWorkspaceFile(state, { path: "report.md" });
    expect((await activeText(state)).rawText).toBe("# Root");
    createSessionWorkspaceProps(state).onOpenFile("report.md", "workspace");
    await vi.waitFor(() => expect(getFile).toHaveBeenCalledTimes(2));
    expect((await activeText(state)).rawText).toBe("# Root");
    expect(
      state.sessionWorkspaceState?.previews.filter((entry) => entry.content.kind === "file"),
    ).toHaveLength(1);
    expect(listFiles).not.toHaveBeenCalled();
  });
});
