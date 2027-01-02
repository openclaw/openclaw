import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import {
  createSandbox,
  createSandboxFsBridge,
  dockerExecResult,
  findCallByDockerArg,
  getDockerArg,
  getDockerScript,
  installFsBridgeTestHarness,
  mockContainerCanonicalPaths,
  mockedExecDockerRaw,
  mockedOpenRootFile,
} from "./fs-bridge.test-helpers.js";

function mockStat(stat: (script: string) => ReturnType<typeof dockerExecResult>) {
  mockedExecDockerRaw.mockImplementation(async (args) => {
    const script = getDockerScript(args);
    if (script.includes('readlink -n -f -- "$cursor"')) {
      return dockerExecResult(`${getDockerArg(args, 1)}\n`);
    }
    return script.includes('stat -c "%F|%s|%y"') ? stat(script) : dockerExecResult("");
  });
}

describe("sandbox fs bridge anchored ops", () => {
  const dirs = useAutoCleanupTempDirTracker(afterEach);
  let workspaceDir: string;
  let bridge: ReturnType<typeof createSandboxFsBridge>;
  let readGate: ((fd: number) => Promise<void>) | undefined;
  installFsBridgeTestHarness({
    beforeAsyncRead: async (fd) => {
      await readGate?.(fd);
    },
  });
  beforeEach(async () => {
    workspaceDir = path.join(dirs.make("openclaw-fs-bridge-anchored-"), "workspace");
    await fs.mkdir(path.join(workspaceDir, "nested"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "from.txt"), "hello");
    bridge = createSandboxFsBridge({
      sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
    });
  });

  it("protects OpenClaw ID keys under a mapped workspace", async () => {
    const filePath = "openclaw-id/gateway-v2.key";
    await fs.mkdir(path.join(workspaceDir, "openclaw-id"));
    await fs.writeFile(path.join(workspaceDir, filePath), "fixture");
    await expect(bridge.readFile({ filePath })).rejects.toThrow(/OpenClaw ID identity key/);
    await expect(bridge.writeFile({ filePath, data: "changed" })).rejects.toThrow(
      /OpenClaw ID identity key/,
    );
    await expect(bridge.remove({ filePath })).rejects.toThrow(/OpenClaw ID identity key/);
  });

  it.each([
    { name: "uncapped", contents: "hello", maxBytes: undefined },
    { name: "chunked", contents: "x".repeat(64 * 1024 + 1), maxBytes: 64 * 1024 + 1 },
  ])("yields during $name reads without losing the pinned file", async ({ contents, maxBytes }) => {
    await fs.writeFile(path.join(workspaceDir, "from.txt"), contents);
    const openRootFile = mockedOpenRootFile.getMockImplementation()!;
    const events: string[] = [];
    let heartbeat: Promise<void> | undefined;
    let openedFd: number | undefined;
    mockedOpenRootFile.mockImplementationOnce(async (params) => {
      const opened = await openRootFile(params);
      if (opened.ok) {
        openedFd = opened.fd;
        await fs.rename(path.join(workspaceDir, "from.txt"), path.join(workspaceDir, "pinned.txt"));
        await fs.writeFile(path.join(workspaceDir, "from.txt"), "replacement");
        heartbeat = new Promise<void>((resolve) => {
          setImmediate(() => {
            events.push("event-loop");
            resolve();
          });
        });
      }
      return opened;
    });
    readGate = async (fd) => {
      expect(fd).toBe(openedFd);
      await heartbeat;
      expect(fsSync.fstatSync(fd).isFile()).toBe(true);
    };

    let actual: Buffer;
    try {
      actual = await bridge.readFile({ filePath: "from.txt", maxBytes });
      events.push("read-complete");
    } finally {
      await heartbeat;
      readGate = undefined;
    }
    expect(actual).toEqual(Buffer.from(contents));
    expect(events).toEqual(["event-loop", "read-complete"]);
    expect(() => fsSync.fstatSync(openedFd!)).toThrow(expect.objectContaining({ code: "EBADF" }));
  });

  it.runIf(process.platform !== "win32")(
    "reads and checks files without links on the host",
    async () => {
      await fs.writeFile(path.join(workspaceDir, "nested", "child.txt"), "child");
      const filePath = "nested/child.txt";
      await expect(bridge.stat({ filePath })).resolves.toMatchObject({ type: "file", size: 5 });
      await expect(bridge.readFile({ filePath })).resolves.toEqual(Buffer.from("child"));
      await expect(bridge.resolveReadPolicyPath!({ filePath })).resolves.toBe(
        "/workspace/nested/child.txt",
      );
      await expect(bridge.stat({ filePath: "nested" })).resolves.toMatchObject({
        type: "directory",
      });
      await expect(bridge.stat({ filePath: "nested/absent.txt" })).resolves.toBeNull();
      expect(mockedExecDockerRaw).not.toHaveBeenCalled();
    },
  );

  it("asks the container when a parent directory is a link", async () => {
    await fs.writeFile(path.join(workspaceDir, "nested", "child.txt"), "child");
    await fs.symlink("nested", path.join(workspaceDir, "linked"));
    mockContainerCanonicalPaths({ "/workspace/linked/child.txt": "/workspace/nested/child.txt" });
    await expect(bridge.readFile({ filePath: "linked/child.txt" })).resolves.toEqual(
      Buffer.from("child"),
    );
    expect(mockedExecDockerRaw).toHaveBeenCalled();
  });

  it("refuses a host read after the sandbox owner has ended", async () => {
    let ended = false;
    bridge = createSandboxFsBridge({
      sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
      assertCurrent: () => {
        if (ended) {
          throw new Error("owner ended");
        }
      },
    });
    await expect(bridge.readFile({ filePath: "from.txt" })).resolves.toEqual(Buffer.from("hello"));
    ended = true;
    if (process.platform !== "win32") {
      await expect(bridge.readFile({ filePath: "from.txt" })).rejects.toThrow("owner ended");
      await expect(bridge.stat({ filePath: "from.txt" })).rejects.toThrow("owner ended");
    }
  });

  it("asks the container when the backend has no ownership check", async () => {
    bridge = createSandboxFsBridge({
      sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
      assertCurrent: undefined,
    });
    await bridge.readFile({ filePath: "from.txt" });
    expect(mockedExecDockerRaw).toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")(
    "refuses a path below a container-only mount inside the workspace",
    async () => {
      await fs.writeFile(path.join(workspaceDir, "nested", "child.txt"), "hidden host bytes");
      bridge = createSandboxFsBridge({
        sandbox: createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir }),
        containerOnlyMounts: ["/", "/workspace/nested"],
      });
      await expect(bridge.readFile({ filePath: "from.txt" })).resolves.toEqual(
        Buffer.from("hello"),
      );
      expect(mockedExecDockerRaw).not.toHaveBeenCalled();
      await expect(bridge.readFile({ filePath: "nested/child.txt" })).rejects.toThrow(
        "container-only",
      );
    },
  );

  it("rejects negative limits without an unbounded read", async () => {
    await expect(bridge.readFile({ filePath: "from.txt", maxBytes: -1 })).rejects.toThrow(
      /non-negative safe integer/,
    );
  });

  it("rejects copyFile sources that changed after authorization", async () => {
    await fs.symlink(".", path.join(workspaceDir, "alias"));
    mockContainerCanonicalPaths({ "/workspace/alias/from.txt": "/workspace/from.txt" });
    const expectedPolicyPath = await bridge.resolveReadPolicyPath!({ filePath: "alias/from.txt" });
    expect(expectedPolicyPath).toBe("/workspace/from.txt");
    await expect(
      bridge.copyFile!({
        sourcePath: "alias/from.txt",
        destinationPath: "to.txt",
        expectedPolicyPath: "/workspace/other.txt",
      }),
    ).rejects.toThrow("changed after authorization");
    mockedExecDockerRaw.mockClear();
    await expect(
      bridge.copyFile!({
        sourcePath: "alias/from.txt",
        destinationPath: "to.txt",
        expectedPolicyPath,
      }),
    ).resolves.toBeUndefined();
    const copyCall = findCallByDockerArg(1, "copy");
    expect(copyCall).toBeDefined();
    expect(getDockerArg(copyCall![0], 2)).toBe("/workspace");
    expect(getDockerArg(copyCall![0], 3)).toBe("");
    expect(getDockerArg(copyCall![0], 4)).toBe("from.txt");
  });

  it("rejects readDirectory paths that changed after authorization", async () => {
    const expectedPolicyPath = await bridge.resolveReadPolicyPath!({ filePath: "nested" });
    expect(expectedPolicyPath).toBe("/workspace/nested");
    await expect(
      bridge.copySourceAdmission!.readDirectory({
        filePath: "nested",
        expectedPolicyPath: "/workspace/other",
      }),
    ).rejects.toThrow("changed after authorization");
    const run = mockedExecDockerRaw.getMockImplementation()!;
    mockedExecDockerRaw.mockImplementation(async (args, options) =>
      getDockerScript(args).includes("openclaw-admitted-directory-listing")
        ? dockerExecResult(JSON.stringify([{ name: "child.txt", isDirectory: false }]))
        : run(args, options),
    );
    await expect(
      bridge.copySourceAdmission!.readDirectory({ filePath: "nested", expectedPolicyPath }),
    ).resolves.toEqual([{ name: "child.txt", isDirectory: false, isFile: true }]);
  });

  it("refuses incomplete listings when copy requires a complete directory", async () => {
    await fs.mkdir(path.join(workspaceDir, "openclaw-id"), { recursive: true });
    const run = mockedExecDockerRaw.getMockImplementation()!;
    mockedExecDockerRaw.mockImplementation(async (args, options) =>
      getDockerArg(args, 1) === "readdir" ||
      getDockerScript(args).includes("openclaw-admitted-directory-listing")
        ? dockerExecResult(
            JSON.stringify([
              { name: "gateway-v2.key", isDirectory: false, isFile: true },
              { name: "status.json", isDirectory: false, isFile: true },
            ]),
          )
        : run(args, options),
    );
    await expect(bridge.readDirectory!({ filePath: "openclaw-id" })).resolves.toEqual([
      { name: "status.json", isDirectory: false },
    ]);
    await expect(
      bridge.copySourceAdmission!.readDirectory({
        filePath: "openclaw-id",
        expectedPolicyPath: "/workspace/openclaw-id",
      }),
    ).rejects.toThrow("protected entries are omitted");
  });

  it.each([
    { code: 127, reason: "interpreter is missing" },
    { code: 41, reason: "directory changed after authorization" },
    { code: 42, reason: "directory is not readable" },
    { code: 43, reason: "no longer exists or changed" },
    { code: 1, reason: "directory listing failed" },
  ])("sanitizes admitted directory listing failure $code", async ({ code, reason }) => {
    await fs.mkdir(path.join(workspaceDir, "nested"), { recursive: true });
    const run = mockedExecDockerRaw.getMockImplementation()!;
    mockedExecDockerRaw.mockImplementation(async (args, options) =>
      getDockerScript(args).includes("openclaw-admitted-directory-listing")
        ? {
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("Traceback (most recent call last): PermissionError"),
            code,
          }
        : run(args, options),
    );
    let error: Error | undefined;
    try {
      await bridge.copySourceAdmission!.readDirectory({
        filePath: "nested",
        expectedPolicyPath: "/workspace/nested",
      });
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.message).toContain("Cannot copy sandbox directory nested");
    expect(error?.message).toContain(reason);
    expect(error?.message).not.toContain("Traceback");
  });

  it("rejects final file symlink copy sources when the expected policy path is supplied", async () => {
    await fs.symlink("from.txt", path.join(workspaceDir, "alias-leaf.txt"));
    mockContainerCanonicalPaths({ "/workspace/alias-leaf.txt": "/workspace/from.txt" });
    const expectedPolicyPath = await bridge.resolveReadPolicyPath!({ filePath: "alias-leaf.txt" });
    expect(expectedPolicyPath).toBe("/workspace/from.txt");
    const statSpy = vi.spyOn(bridge, "stat").mockResolvedValue({
      type: "other",
      size: 1,
      mtimeMs: 1,
    });
    await expect(
      bridge.copyFile!({
        sourcePath: "alias-leaf.txt",
        destinationPath: "leaf-copy.txt",
        expectedPolicyPath,
      }),
    ).rejects.toThrow("unsupported filesystem entry");
    statSpy.mockRestore();
  });

  it("keeps an authorized final file link on the bounded read path", async () => {
    await fs.writeFile(path.join(workspaceDir, "from.txt"), "allowed bytes");
    await fs.symlink("from.txt", path.join(workspaceDir, "alias-leaf.txt"));
    mockContainerCanonicalPaths({ "/workspace/alias-leaf.txt": "/workspace/from.txt" });
    const filePath = "alias-leaf.txt";
    const expectedPolicyPath = await bridge.resolveReadPolicyPath!({ filePath });
    const stat = vi
      .spyOn(bridge, "stat")
      .mockResolvedValueOnce({ type: "other", size: 1, mtimeMs: 1 });
    try {
      await expect(bridge.statCopySource!({ filePath, expectedPolicyPath })).resolves.toMatchObject(
        { type: "other", size: 13 },
      );
      await expect(
        bridge.readFile({ filePath, expectedPolicyPath, maxBytes: 13 }),
      ).resolves.toEqual(Buffer.from("allowed bytes"));
    } finally {
      stat.mockRestore();
    }
  });

  it("rejects an unsupported mounted entry at copy-source classification before buffered reads", async () => {
    const stat = vi.spyOn(bridge, "stat").mockResolvedValue({ type: "other", size: 1, mtimeMs: 1 });
    try {
      await expect(
        bridge.statCopySource!({
          filePath: "alias-leaf.txt",
          expectedPolicyPath: "/workspace/from.txt",
        }),
      ).rejects.toThrow("unsupported filesystem entry");
      expect(stat.mock.calls[0]?.[0].expectedPolicyPath).toBeUndefined();
    } finally {
      stat.mockRestore();
    }
  });

  it("rejects growth after opening the descriptor", async () => {
    const openRootFile = mockedOpenRootFile.getMockImplementation()!;
    mockedOpenRootFile.mockImplementationOnce(async (params) => {
      const opened = await openRootFile(params);
      if (opened.ok) {
        await fs.appendFile(path.join(workspaceDir, "from.txt"), "!");
      }
      return opened;
    });

    await expect(bridge.readFile({ filePath: "from.txt", maxBytes: 5 })).rejects.toThrow(
      /exceeds 5 bytes/,
    );
  });

  it("allows dot-dot names without treating them as traversal", async () => {
    expect(bridge.resolvePath({ filePath: "..cache" })).toMatchObject({
      relativePath: "..cache",
      containerPath: "/workspace/..cache",
    });
    await bridge.mkdirp({ filePath: "..cache" });

    const mkdirCall = findCallByDockerArg(1, "mkdirp");
    expect(mkdirCall).toBeDefined();
    expect(mkdirCall![0].slice(8, 10)).toEqual(["/workspace", "..cache"]);
  });

  it("does not synchronously probe or close an authorized directory", async () => {
    const directory = await fs.realpath(path.join(workspaceDir, "nested"));
    using stat = vi.spyOn(fsSync, "statSync");
    using realpath = vi.spyOn(fsSync.realpathSync, "native");
    using close = vi.spyOn(fsSync, "closeSync");
    const expectedPolicyPath = await bridge.resolveReadPolicyPath!({ filePath: "nested" });
    expect(expectedPolicyPath).toBe("/workspace/nested");
    const openRootFile = mockedOpenRootFile.getMockImplementation()!;
    let fd: number | undefined;
    mockedOpenRootFile.mockImplementationOnce(async (params) => {
      const opened = await openRootFile(params);
      if (opened.ok) {
        fd = opened.fd;
      }
      return opened;
    });
    await expect(bridge.stat({ filePath: "nested", expectedPolicyPath })).resolves.toMatchObject({
      type: "directory",
    });
    expect(stat.mock.calls.filter(([target]) => target === directory)).toEqual([]);
    expect(realpath.mock.calls.filter(([target]) => target === directory)).toEqual([]);
    expect(fd).toBeDefined();
    expect(close.mock.calls.some(([descriptor]) => descriptor === fd)).toBe(false);
  });

  it("rejects a mismatched pinned basename", async () => {
    await expect(
      bridge.writeFile({
        filePath: "notes/todo.txt",
        data: "updated",
        pinnedPath: "/workspace/notes/other.txt",
      }),
    ).rejects.toThrow("Pinned sandbox destination does not match the requested path");
  });

  it("uses C-locale stat errors to recognize missing files", async () => {
    await fs.symlink("absent.txt", path.join(workspaceDir, "note.txt"));
    mockStat((script) => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(
        script.includes('LC_ALL=C stat -c "%F|%s|%y"')
          ? "stat: cannot stat 'note.txt': No such file or directory\n"
          : "stat: der Aufruf von statx für 'note.txt' ist nicht möglich: Datei oder Verzeichnis nicht gefunden\n",
      ),
      code: 1,
    }));

    await expect(bridge.stat({ filePath: "note.txt" })).resolves.toBeNull();
    await expect(
      bridge.stat({ filePath: "note.txt", expectedPolicyPath: "/workspace/note.txt" }),
    ).resolves.toBeNull();
  });

  it("recognizes a missing parent directory where /bin/sh is dash", async () => {
    // Debian and Ubuntu images ship dash as /bin/sh, which reports a failed `cd`
    // as "can't cd to <dir>" rather than bash's "No such file or directory".
    // The script marks that case on stdout so the outcome does not depend on
    // the shell's wording.
    mockStat((script) => ({
      stdout: Buffer.from(script.includes('elif [ ! -d "$1" ]') ? "openclaw-missing-parent" : ""),
      stderr: Buffer.from("sh: 1: cd: can't cd to /workspace/missing\n"),
      code: 0,
    }));

    await expect(bridge.stat({ filePath: "missing/note.txt" })).resolves.toBeNull();
    await expect(
      bridge.stat({
        filePath: "missing/note.txt",
        expectedPolicyPath: "/workspace/missing/note.txt",
      }),
    ).resolves.toBeNull();
  });

  it("keeps a non-missing cd failure as an error", async () => {
    mockStat(() => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("sh: 1: cd: can't cd to /workspace/locked\n"),
      code: 1,
    }));

    await expect(bridge.stat({ filePath: "locked/note.txt" })).rejects.toThrow("stat failed for");
  });

  it("keeps non-missing stat failures as errors", async () => {
    await fs.symlink("from.txt", path.join(workspaceDir, "note.txt"));
    mockStat(() => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("stat: cannot stat 'note.txt': Permission denied\n"),
      code: 1,
    }));

    await expect(bridge.stat({ filePath: "note.txt" })).rejects.toThrow("Permission denied");

    const failure = new FsSafeError("path-mismatch", "descriptor identity changed", {
      cause: Object.assign(new Error("missing during final admission"), { code: "ENOENT" }),
    });
    mockedOpenRootFile.mockResolvedValueOnce({
      ok: false,
      reason: "validation",
      error: failure,
    });
    await expect(
      bridge.stat({ filePath: "note.txt", expectedPolicyPath: "/workspace/note.txt" }),
    ).rejects.toBe(failure);
  });
});
