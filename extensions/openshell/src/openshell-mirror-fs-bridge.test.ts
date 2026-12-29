import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { beforeEach, expect, it, vi } from "vitest";
import { OpenShellFsBridge } from "./fs-bridge.js";
import { listMirrorAdmittedDirectory } from "./mirror.js";
import {
  createMirrorBackendMock,
  createOpenShellTestWorkspace as tempWorkspace,
  expectPathMissing,
} from "./openshell-fs.test-support.js";

const mutationMethods = ["mkdirpRemotePath", "removeRemotePath", "renameRemotePath"] as const;
const strictRemove = { recursive: false, signal: undefined, ignoreMissing: false };
const boundaryError = "Sandbox boundary checks failed";

let workspaceDir: string;
const agentDir = () => path.join(workspaceDir, "..", "agent");
const outsideDir = () => path.join(workspaceDir, "..", "outside");
let backend: ReturnType<typeof createMirrorBackendMock>;
let bridge: OpenShellFsBridge;
const local = (filePath: string) => path.join(workspaceDir, filePath);
const readLocal = (filePath: string) => fs.readFile(local(filePath), "utf8");
const write = (filePath: string, data = "owned", mkdir?: boolean) =>
  bridge.writeFile({ filePath, data, mkdir });
const create = (filePath: string, data = "owned") => bridge.createFileExclusive({ filePath, data });
const rename = (from: string, to: string) => bridge.rename({ from, to });
async function outsideFile(name = "target.txt") {
  const target = path.join(outsideDir(), name);
  await fs.writeFile(target, "outside");
  return { dir: outsideDir(), target };
}
const expectRead = (filePath: string, text: string, maxBytes?: number) =>
  expect(bridge.readFile({ filePath, maxBytes })).resolves.toEqual(Buffer.from(text));
async function expectDirectory(filePath: string, entries: Record<string, boolean>, cwd?: string) {
  const expected = Object.entries(entries).map(([name, isDirectory]) => ({ name, isDirectory }));
  await expect(bridge.readDirectory({ filePath, cwd })).resolves.toEqual(expected);
}
async function seedLocal(filePath: string, data = "payload") {
  await fs.mkdir(path.dirname(local(filePath)), { recursive: true });
  await fs.writeFile(local(filePath), data);
}
async function rejectMutation(method: (typeof mutationMethods)[number], swapParent = false) {
  const mkdir = method === "mkdirpRemotePath";
  const remove = method === "removeRemotePath";
  const relative = mkdir ? "escaped" : remove ? "target.txt" : "parent/moved.txt";
  const target = swapParent ? `slot/${relative}` : "nested/target.txt";
  await seedLocal("source.txt");
  if (swapParent) {
    await seedLocal("slot/target.txt", "inside");
    if (remove) {
      await fs.writeFile(path.join(outsideDir(), relative), "outside");
    }
    backend[method].mockImplementation(async () => {
      await fs.rm(local("slot"), { recursive: true, force: true });
      await fs.symlink(outsideDir(), local("slot"));
    });
  } else {
    backend[method].mockRejectedValue(new Error("remote rejected"));
  }
  const mutation = mkdir
    ? bridge.mkdirp({ filePath: target })
    : remove
      ? bridge.remove({ filePath: swapParent ? target : "source.txt", force: true })
      : rename("source.txt", target);
  await expect(mutation).rejects.toThrow(swapParent ? undefined : "remote rejected");
  if (swapParent && remove) {
    await expect(fs.readFile(path.join(outsideDir(), relative), "utf8")).resolves.toBe("outside");
  } else if (swapParent) {
    await expectPathMissing(path.join(outsideDir(), relative));
  } else if (!remove) {
    await expectPathMissing(local(mkdir ? "nested" : target));
  }
  expect(await readLocal("source.txt")).toBe("payload");
}
function createBridge(overrides: Partial<ReturnType<typeof createSandboxTestContext>> = {}) {
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "openshell",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: "/sandbox",
      ...overrides,
    },
  });
  return new OpenShellFsBridge(sandbox, backend);
}
beforeEach(async ({ onTestFinished }) => {
  const workspace = await tempWorkspace("fs");
  onTestFinished(() => workspace[Symbol.asyncDispose]());
  workspaceDir = path.join(workspace.dir, "workspace");
  await Promise.all([workspaceDir, agentDir(), outsideDir()].map((dir) => fs.mkdir(dir)));
  backend = createMirrorBackendMock();
  bridge = createBridge();
});

it.each([
  ["none", "write"],
  ["ro", "write"],
  ["rw", "remove"],
  ["rw", "rename"],
] as const)("%s access guards %s", async (workspaceAccess, mutation) => {
  bridge = createBridge({ workspaceAccess });
  if (workspaceAccess === "ro") {
    await expect(write("file.txt", "blocked")).rejects.toThrow("read-only");
    expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
    return;
  }
  await write("nested/file.txt", "hello", true);
  expect(await readLocal("nested/file.txt")).toBe("hello");
  expect(backend.syncLocalPathToRemote).toHaveBeenCalledWith(
    local("nested/file.txt"),
    "/sandbox/nested/file.txt",
    { localRoot: path.resolve(workspaceDir), depthOffset: 0 },
  );
  const skill = mutation === "write" ? "skills/demo/SKILL.md" : ".agents/skills/demo/SKILL.md";
  await seedLocal(skill, "managed instructions");
  const mutate =
    mutation === "write"
      ? write(skill, "changed")
      : mutation === "remove"
        ? bridge.remove({ filePath: ".agents", recursive: true })
        : rename(".agents", "moved-instructions");
  await expect(mutate).rejects.toThrow("read-only");
  await expect(readLocal(skill)).resolves.toBe("managed instructions");
});

it("creates mirror files exclusively before syncing them", async () => {
  const filePath = "nested/file.txt";
  await expect(create(filePath, "first")).resolves.toBe("created");
  await expect(create(filePath, "replacement")).resolves.toBe("exists");
  expect(await readLocal(filePath)).toBe("first");
  expect(backend.syncLocalPathToRemote).toHaveBeenCalledTimes(1);
});

it("keeps the canonical local exclusive create when mirror sync fails", async () => {
  backend.syncLocalPathToRemote.mockRejectedValue(new Error("remote rejected"));
  await expect(create("file.txt", "canonical")).rejects.toThrow("remote rejected");
  await expect(readLocal("file.txt")).resolves.toBe("canonical");
});

it("rejects cross-root mirror renames before remote commit", async () => {
  await seedLocal("source.txt");
  bridge = createBridge({ agentWorkspaceDir: agentDir() });
  await expect(rename("source.txt", "/agent/source.txt")).rejects.toThrow(
    "OpenShell cross-root mirror renames require pinned fs-safe support",
  );
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
  expect(await readLocal("source.txt")).toBe("payload");
  await expect(fs.readdir(agentDir())).resolves.toStrictEqual([]);
});

it.runIf(process.platform !== "win32").each([
  ["symlink", "Sandbox symlink rename sources are not supported"],
  ["link", "Sandbox hardlinked rename sources are not supported"],
] as const)("rejects %s renames before remote commit", async (kind, error) => {
  await seedLocal("source.txt");
  await fs[kind](kind === "symlink" ? "source.txt" : local("source.txt"), local("link.txt"));
  await expect(rename("link.txt", "moved.txt")).rejects.toThrow(error);
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
  expect(await readLocal("link.txt")).toBe("payload");
  if (kind === "symlink") {
    await expect(fs.readlink(local("link.txt"))).resolves.toBe("source.txt");
  }
  await expectPathMissing(local("moved.txt"));
});

it.runIf(process.platform !== "win32").each([false, true])(
  "removes symlinks safely (recursive=%s)",
  async (recursive) => {
    const outside = await outsideFile();
    const filePath = recursive ? "nested" : "link.txt";
    if (recursive) {
      await fs.mkdir(local("nested"));
      await fs.symlink(outside.dir, local("nested/directory-link"));
      await fs.symlink("missing", local("nested/dangling-link"));
    }
    await fs.symlink(outside.target, local(recursive ? "nested/link.txt" : filePath));
    await bridge.remove({ filePath, recursive, force: recursive });
    await expectPathMissing(local(filePath));
    await expect(fs.readFile(outside.target, "utf8")).resolves.toBe("outside");
    if (!recursive) {
      expect(backend.removeRemotePath).toHaveBeenCalledWith("/sandbox/link.txt", strictRemove);
    }
  },
);

it("preserves missing local mirror path handling", async () => {
  await expect(
    bridge.remove({ filePath: "missing", recursive: false, force: false }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(bridge.remove({ filePath: "missing", recursive: false })).resolves.toBeUndefined();
});

it.each(mutationMethods)("keeps local state when %s is rejected", (method) =>
  rejectMutation(method),
);
it.runIf(process.platform !== "win32").each(mutationMethods)(
  "rejects a parent swap after %s",
  (method) => rejectMutation(method, true),
);

it("rejects symlink-parent writes instead of escaping the local mount root", async () => {
  await fs.symlink(outsideDir(), local("alias"));
  await expect(write("alias/escape.txt", "owned", true)).rejects.toThrow();
  await expect(fs.readdir(outsideDir())).resolves.toStrictEqual([]);
  expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
});

it.runIf(process.platform !== "win32")(
  "rejects paths through a symlink ancestor without inspecting host-only target metadata",
  async () => {
    await seedLocal("../outside/hooks/host.txt", "host");
    await fs.symlink(outsideDir(), local("alias"));
    await expect(bridge.readFile({ filePath: "alias/hooks/host.txt" })).rejects.toThrow(
      boundaryError,
    );
    await expect(bridge.readDirectory({ filePath: "alias/hooks" })).rejects.toThrow(boundaryError);
  },
);

it.runIf(process.platform !== "win32")(
  "applies mirror exclusions when the admitted workspace root is a symlink",
  async () => {
    const realWorkspace = local("real-workspace");
    await seedLocal("real-workspace/hooks/host.txt", "host");
    await seedLocal("real-workspace/allowed.txt", "allowed");
    const linkedWorkspace = local("linked-workspace");
    await fs.symlink(realWorkspace, linkedWorkspace);
    const linkedBridge = createBridge({
      workspaceDir: linkedWorkspace,
      agentWorkspaceDir: linkedWorkspace,
    });
    await expect(linkedBridge.readFile({ filePath: "hooks/host.txt" })).rejects.toThrow(
      /host-only/,
    );
    await expect(linkedBridge.readFile({ filePath: "allowed.txt" })).resolves.toEqual(
      Buffer.from("allowed"),
    );
  },
);

it("rejects writes and creates whose final target is a symlink inside the local mount root", async () => {
  await seedLocal("existing.txt", "keep");
  await fs.symlink("existing.txt", local("link.txt"));
  await expect(write("link.txt", "owned", true)).rejects.toThrow();
  await expect(create("link.txt")).rejects.toThrow();
  await expect(fs.readlink(local("link.txt"))).resolves.toBe("existing.txt");
  expect(await readLocal("existing.txt")).toBe("keep");
  expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
});

it.each(["parent", "symlink", "link"] as const)("rejects %s reads", async (kind) => {
  const outside = await outsideFile("secret.txt");
  if (kind === "parent") {
    await fs.symlink(outside.dir, local("subdir"));
  } else {
    await fs.mkdir(local("subdir"));
    await fs[kind](outside.target, local("subdir/secret.txt"));
  }
  await expect(bridge.readFile({ filePath: "subdir/secret.txt" })).rejects.toThrow(boundaryError);
  if (kind === "parent") {
    await expect(bridge.readDirectory({ filePath: "subdir" })).rejects.toThrow();
  }
});

it("reads literal relative paths and directories through the safe fs root", async () => {
  await fs.mkdir(local(" subdir/nested"), { recursive: true });
  await seedLocal(" subdir/secret.txt", "inside");
  await expectDirectory(".", { " subdir": true });
  await expectDirectory(".", { nested: true, "secret.txt": false }, "/sandbox/ subdir");
  await expectRead(" subdir/secret.txt", "inside", 6);
  await expect(bridge.readFile({ filePath: " subdir/secret.txt", maxBytes: 5 })).rejects.toThrow(
    boundaryError,
  );
  await fs.symlink(
    local(" subdir"),
    local("alias"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await expect(bridge.readDirectory({ filePath: "alias" })).rejects.toThrow();
});

it("keeps literal tilde directories inside the mirror workspace", async () => {
  await seedLocal("~/file.txt", "literal");
  await expectRead("./~/file.txt", "literal");
  await expectDirectory("./~", { "file.txt": false });
  await write("./~/file.txt", "updated");
  expect(await readLocal("~/file.txt")).toBe("updated");
  await expect(create("./~/created.txt", "created")).resolves.toBe("created");
  await bridge.mkdirp({ filePath: "./~/nested" });
  expect((await fs.stat(local("~/nested"))).isDirectory()).toBe(true);
  expect(backend.mkdirpRemotePath).toHaveBeenCalledWith("/sandbox/~/nested", undefined);
  await rename("./~/created.txt", "./~/nested/target/moved.txt");
  expect(backend.renameRemotePath).toHaveBeenCalledWith(
    "/sandbox/~/created.txt",
    "/sandbox/~/nested/target/moved.txt",
    undefined,
  );
  expect(await readLocal("~/nested/target/moved.txt")).toBe("created");
  await bridge.remove({ filePath: "./~/file.txt", force: false });
  expect(backend.removeRemotePath).toHaveBeenCalledWith("/sandbox/~/file.txt", strictRemove);
  await expectPathMissing(local("~/file.txt"));
  await bridge.remove({ filePath: ".", recursive: true });
  await expect(fs.readdir(workspaceDir)).resolves.toEqual([]);
});

it("reads materialized skills through protected mounts instead of workspace shadows", async () => {
  const skillsWorkspaceDir = local("materialized");
  const skill = "materialized/skills/demo/SKILL.md";
  const virtual = ".openclaw/sandbox-skills/skills/demo/SKILL.md";
  const mounted = `/sandbox/${virtual}`;
  const text = "# Demo\nmaterialized\n";
  await seedLocal(skill, text);
  await seedLocal("materialized/skills/demo/examples.md", "examples");
  await seedLocal("materialized/skills/skills", "trap");
  await seedLocal("skills/skills", "trap");
  await seedLocal("skills/hooks/allowed.txt", "allowed");
  await seedLocal(virtual, "# Demo\nworkspace shadow\n");
  bridge = createBridge({ skillsWorkspaceDir });
  await expectDirectory(path.posix.dirname(mounted), { "SKILL.md": false, "examples.md": false });
  await expectRead(mounted, text);
  await expectRead(virtual, text);
  await expectDirectory("/sandbox/skills/hooks", { "allowed.txt": false });
  await expectRead("/sandbox/skills/hooks/allowed.txt", "allowed");
  for (const filePath of [virtual, local(virtual), local(skill)]) {
    await expect(write(filePath)).rejects.toThrow(/read-only/);
  }
  await expect(readLocal(skill)).resolves.toContain("materialized");
  expect(await readLocal(virtual)).toContain("workspace shadow");
  expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
});

it("reads admitted read-only resource mounts outside the workspace root", async () => {
  const resourceDir = path.join(outsideDir(), "attachments");
  await fs.mkdir(resourceDir, { recursive: true });
  await fs.writeFile(path.join(resourceDir, "note.txt"), "attachment");
  bridge = createBridge({
    readOnlyResourceMounts: [{ hostPath: resourceDir, containerPath: "/openclaw/attachments" }],
  });
  await expectDirectory("/openclaw/attachments", { "note.txt": false });
  await expectRead("/openclaw/attachments/note.txt", "attachment");
});

it.each([
  ["/sandbox", "/native-agent-root", "/native-agent-root/note.txt", "agent"],
  ["/sandbox/agent/project", "/sandbox/agent", "/sandbox/agent/project/note.txt", "workspace"],
  ["/sandbox", "/sandbox/nested/agent", "nested/agent/note.txt", "agent"],
  ["/sandbox", "/sandbox", "note.txt", "workspace"],
] as const)("routes %s / %s path %s to %s", async (workspace, agent, target, owner) => {
  backend.remoteAgentWorkspaceDir = agent;
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    workspaceAccess: "ro",
    containerWorkdir: workspace,
  });
  expect(bridge.resolvePath({ filePath: target }).hostPath).toBe(
    path.join(owner === "agent" ? agentDir() : workspaceDir, "note.txt"),
  );
  if (agent === "/native-agent-root") {
    await fs.writeFile(path.join(agentDir(), "note.txt"), "agent");
    expect(bridge.pathMappings).toContainEqual({
      hostRoot: path.resolve(agentDir()),
      containerRoot: agent,
    });
    await expectRead(target, "agent");
    await expectDirectory(agent, { "note.txt": false });
  }
});

it("resolves mirror copy source policy paths and admitted listings", async () => {
  await seedLocal("dir/child.txt", "ok");
  await seedLocal("dir/sub/grand.txt", "ok");
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: "dir/child.txt" }),
  ).resolves.toEqual(["/sandbox/dir/child.txt"]);
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: "dir/missing.txt" }),
  ).resolves.toEqual(["/sandbox/dir/missing.txt"]);
  await expect(
    bridge.readFile({ filePath: "dir/child.txt", expectedPolicyPath: "/sandbox/dir/child.txt" }),
  ).resolves.toEqual(Buffer.from("ok"));
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "dir",
      expectedPolicyPath: "/sandbox/dir",
    }),
  ).resolves.toEqual([
    { name: "child.txt", isDirectory: false, isFile: true },
    { name: "sub", isDirectory: true, isFile: false },
  ]);
  await expect(
    bridge.readFile({ filePath: "dir/child.txt", expectedPolicyPath: "/sandbox/other.txt" }),
  ).rejects.toThrow("changed after authorization");
});

it("filters host-only mirror entries from admitted directory listings", async () => {
  await seedLocal(".git/config", "host-only");
  await seedLocal("hooks/post-checkout", "host-only");
  await seedLocal("git-hooks/pre-commit", "host-only");
  await seedLocal("dir/.git/config", "host-only");
  await seedLocal("dir/hooks/keep.txt", "nested-hooks-visible");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: "dir", isDirectory: true, isFile: false }]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/dir",
      expectedPolicyPath: "/sandbox/dir",
    }),
  ).resolves.toEqual([{ name: "hooks", isDirectory: true, isFile: false }]);
});

it("omits owned recovery stages and host-only entries from admitted listings", async () => {
  await seedLocal("recovery/.openclaw-mirror-owner/.git", "");
  await seedLocal("recovery/saved.txt", "host-preimage");
  await seedLocal("real.txt", "ok");
  await fs.symlink("real.txt", local("link.txt"));
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: "real.txt", isDirectory: false, isFile: true }]);
});

it("includes and traverses publication-created nested mirror directories", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox/nested/agent";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await seedLocal("readme.txt", "host-tree");
  await fs.mkdir(agentDir(), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "agent.txt"), "agent-tree");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([
    { name: "nested", isDirectory: true, isFile: false },
    { name: "readme.txt", isDirectory: false, isFile: true },
  ]);
  await expect(bridge.statCopySource({ filePath: "/sandbox/nested" })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/nested",
      expectedPolicyPath: "/sandbox/nested",
    }),
  ).resolves.toEqual([{ name: "agent", isDirectory: true, isFile: false }]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/nested/agent",
      expectedPolicyPath: "/sandbox/nested/agent",
    }),
  ).resolves.toEqual([{ name: "agent.txt", isDirectory: false, isFile: true }]);
});

it.runIf(process.platform !== "win32")(
  "copies files and directories through an aliased mirror workspace but not child links",
  async () => {
    await seedLocal("notes/today.txt", "today");
    const alias = path.join(path.dirname(workspaceDir), "workspace-alias");
    await fs.symlink(workspaceDir, alias);
    await fs.symlink("today.txt", local("notes/link.txt"));
    bridge = createBridge({ workspaceDir: alias, agentWorkspaceDir: alias, workspaceAccess: "rw" });
    const admit = async (filePath: string, recursive: boolean) => {
      const paths = await bridge.copySourceAdmission.resolvePolicyPaths({ filePath, recursive });
      return { filePath, expectedPolicyPath: paths[0], expectedPolicyPaths: paths };
    };
    const root = await admit("/sandbox", true);
    await expect(bridge.statCopySource({ filePath: root.filePath })).resolves.toMatchObject({
      type: "directory",
    });
    await expect(bridge.copySourceAdmission.readDirectory(root)).resolves.toContainEqual({
      name: "notes",
      isDirectory: true,
      isFile: false,
    });
    const copy = async (source: string, dest: string) => {
      const request = await admit(source, false);
      await expect(bridge.statCopySource({ filePath: source })).resolves.toMatchObject({
        type: "file",
      });
      await bridge.writeFile({ filePath: dest, data: await bridge.readFile(request), mkdir: true });
    };
    await copy("/sandbox/notes/today.txt", "/sandbox/direct.txt");
    const dir = await admit("/sandbox/notes", true);
    const entries = await bridge.copySourceAdmission.readDirectory(dir);
    expect(entries).toEqual([{ name: "today.txt", isDirectory: false, isFile: true }]);
    for (const entry of entries) {
      await copy(dir.filePath + "/" + entry.name, "/sandbox/backup/" + entry.name);
    }
    await expect(fs.readFile(local("direct.txt"), "utf8")).resolves.toBe("today");
    await expect(fs.readFile(local("backup/today.txt"), "utf8")).resolves.toBe("today");
    await expect(
      bridge.statCopySource({ filePath: "/sandbox/notes/link.txt" }),
    ).resolves.toBeNull();
  },
);

it("keeps guest membership for separately published skills under equal workspace roots", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox";
  const skillsWorkspaceDir = local("materialized");
  await seedLocal("materialized/demo/SKILL.md", "visible");
  await seedLocal("materialized/demo/extra.txt", "host only");
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    skillsWorkspaceDir,
    workspaceAccess: "rw",
  });
  const filePath = "/sandbox/.openclaw/sandbox-skills/demo";
  expect(bridge.usesPublishedDirectory("/sandbox")).toBe(false);
  expect(bridge.usesPublishedDirectory(filePath)).toBe(true);
  const paths = await bridge.copySourceAdmission.resolvePolicyPaths({ filePath, recursive: true });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath,
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
      publishedNames: new Set(["SKILL.md"]),
    }),
  ).resolves.toEqual([{ name: "SKILL.md", isFile: true, isDirectory: false }]);
});

it("uses the primary host owner for equal-root mirror copies", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await seedLocal(".git/config", "host-only");
  const hidden = "/sandbox/.git/config";
  await expect(bridge.statCopySource({ filePath: hidden })).resolves.toBeNull();
  await expect(bridge.readFile({ filePath: hidden, expectedPolicyPath: hidden })).rejects.toThrow(
    "boundary checks failed",
  );
  await seedLocal("primary-only.txt", "primary");
  await seedLocal("shared.txt", "primary-shared");
  await fs.writeFile(path.join(agentDir(), "agent-only.txt"), "agent");
  await fs.writeFile(path.join(agentDir(), "shared.txt"), "agent-shared");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([
    { name: "primary-only.txt", isDirectory: false, isFile: true },
    { name: "shared.txt", isDirectory: false, isFile: true },
  ]);
  await expect(bridge.stat({ filePath: "/sandbox/agent-only.txt" })).resolves.toBeNull();
  await expect(bridge.statCopySource({ filePath: "/sandbox/agent-only.txt" })).resolves.toBeNull();
  await expect(
    bridge.readFile({
      filePath: "/sandbox/agent-only.txt",
      expectedPolicyPath: "/sandbox/agent-only.txt",
    }),
  ).rejects.toThrow();
  const filePath = "/sandbox/shared.txt";
  const paths = await bridge.copySourceAdmission.resolvePolicyPaths({ filePath });
  expect(paths).toEqual([filePath]);
  await expect(bridge.statCopySource({ filePath })).resolves.toMatchObject({
    type: "file",
    size: Buffer.byteLength("primary-shared"),
  });
  await expect(
    bridge.readFile({
      filePath: "/sandbox/shared.txt",
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
    }),
  ).resolves.toEqual(Buffer.from("primary-shared"));
  await expect(bridge.readFile({ filePath: "/sandbox/shared.txt" })).resolves.toEqual(
    Buffer.from("primary-shared"),
  );
});

it("gives a published nested directory precedence over a blocking host file", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox/nested/agent";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await seedLocal("nested", "blocking-host-file");
  await fs.mkdir(agentDir(), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "agent.txt"), "agent-tree");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: "nested", isDirectory: true, isFile: false }]);
  await expect(bridge.statCopySource({ filePath: "/sandbox/nested" })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/nested",
      expectedPolicyPath: "/sandbox/nested",
    }),
  ).resolves.toEqual([{ name: "agent", isDirectory: true, isFile: false }]);
});

it("keeps host filesystem paths out of mirror listing errors", async () => {
  await seedLocal("unreadable/child.txt", "secret");
  const readdirSpy = vi.spyOn(fs, "readdir").mockRejectedValue(
    Object.assign(new Error("EACCES: permission denied, scandir '/gateway/host/unreadable'"), {
      code: "EACCES",
    }),
  );
  try {
    let error: Error | undefined;
    try {
      await bridge.copySourceAdmission.readDirectory({
        filePath: "/sandbox/unreadable",
        expectedPolicyPath: "/sandbox/unreadable",
      });
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }
    expect(error?.message).toContain("permission denied");
    expect(error?.message).toContain("/sandbox/unreadable");
    expect(error?.message).not.toContain("/gateway/host/unreadable");
  } finally {
    readdirSpy.mockRestore();
  }
});

it("omits workspace shadow paths from mirror copy sources and listings", async () => {
  await seedLocal(".openclaw/sandbox-skills/host-only.txt", "hidden");
  await seedLocal(".openclaw/visible.txt", "visible");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: ".openclaw", isDirectory: true, isFile: false }]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([{ name: "visible.txt", isDirectory: false, isFile: true }]);
  await expect(
    bridge.statCopySource({ filePath: "/sandbox/.openclaw/sandbox-skills/host-only.txt" }),
  ).resolves.toBeNull();
  await expect(
    bridge.statCopySource({ filePath: "/sandbox/.openclaw/visible.txt" }),
  ).resolves.toMatchObject({ type: "file" });
  await expect(
    bridge.readFile({
      filePath: "/sandbox/.openclaw/sandbox-skills/host-only.txt",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills/host-only.txt",
    }),
  ).rejects.toThrow("boundary checks failed");
});

it("preserves a planned agent root through excluded guest membership", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox/hooks/agent";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await seedLocal("readme.txt");
  await fs.mkdir(agentDir(), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "agent.txt"), "agent");
  for (const [filePath, names, expected] of [
    ["/sandbox", ["hooks", "git-hooks", "readme.txt"], ["hooks", "readme.txt"]],
    ["/sandbox/hooks", ["agent"], ["agent"]],
    ["/sandbox/hooks/agent", ["agent.txt", "hooks"], ["agent.txt"]],
  ] as const) {
    const eligible = await bridge.eligiblePublishedEntries(
      filePath,
      names.map((name) => ({ name })),
    );
    expect(eligible.map((e) => e.name)).toEqual(expected);
    const paths = await bridge.copySourceAdmission.resolvePolicyPaths({
      filePath,
      recursive: true,
    });
    const listed = await bridge.copySourceAdmission.readDirectory({
      filePath,
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
      publishedNames: new Set(eligible.map((e) => e.name)),
    });
    expect(listed.map((e) => e.name)).toEqual(expected);
  }
});

it("lists only published children beneath an excluded mirror parent", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox/hooks/agent";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await seedLocal("hooks/hostonly.txt", "secret");
  await seedLocal("readme.txt", "ok");
  await fs.mkdir(agentDir(), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "agent.txt"), "agent");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([
    { name: "hooks", isDirectory: true, isFile: false },
    { name: "readme.txt", isDirectory: false, isFile: true },
  ]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/hooks",
      expectedPolicyPath: "/sandbox/hooks",
    }),
  ).resolves.toEqual([{ name: "agent", isDirectory: true, isFile: false }]);
});

it("removes host entries that block workspace shadow ancestors", async () => {
  await seedLocal(".openclaw", "blocking-host-file");
  await seedLocal("visible.txt", "visible");
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: "visible.txt", isDirectory: false, isFile: true }]);
  await expect(bridge.statCopySource({ filePath: "/sandbox/.openclaw" })).resolves.toBeNull();
  await expect(
    bridge.readFile({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).rejects.toThrow("boundary checks failed");
});

it("rejects unpublished mirror copy sources", async () => {
  await seedLocal(".git/config", "secret");
  await seedLocal("hooks/post-checkout", "secret");
  await seedLocal("real.txt", "ok");
  await fs.symlink("real.txt", local("link.txt"));
  await expect(bridge.statCopySource({ filePath: "/sandbox/.git/config" })).resolves.toBeNull();
  await expect(
    bridge.statCopySource({ filePath: "/sandbox/hooks/post-checkout" }),
  ).resolves.toBeNull();
  await expect(bridge.statCopySource({ filePath: "/sandbox/link.txt" })).resolves.toBeNull();
  await expect(bridge.statCopySource({ filePath: "/sandbox/real.txt" })).resolves.toMatchObject({
    type: "file",
  });
  await expect(
    bridge.readFile({
      filePath: "/sandbox/.git/config",
      expectedPolicyPath: "/sandbox/.git/config",
    }),
  ).rejects.toThrow("boundary checks failed");
});

it("sanitizes mirror directory probe errors", async () => {
  await seedLocal("probe-denied/child.txt", "secret");
  const lstatSpy = vi.spyOn(fs, "lstat").mockRejectedValue(
    Object.assign(new Error("EACCES: permission denied, lstat '/gateway/host/probe-denied'"), {
      code: "EACCES",
    }),
  );
  try {
    let error: Error | undefined;
    try {
      await bridge.copySourceAdmission.readDirectory({
        filePath: "/sandbox/probe-denied",
        expectedPolicyPath: "/sandbox/probe-denied",
      });
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }
    expect(error?.message).toContain("permission denied");
    expect(error?.message).toContain("/sandbox/probe-denied");
    expect(error?.message).not.toContain("/gateway/host/probe-denied");
  } finally {
    lstatSpy.mockRestore();
  }
});

it("projects equal-root policy names from the nested published host root", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox";
  const nestedAgent = path.join(workspaceDir, "agent");
  bridge = createBridge({
    agentWorkspaceDir: nestedAgent,
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await fs.mkdir(nestedAgent, { recursive: true });
  await fs.writeFile(path.join(nestedAgent, "published.txt"), "agent");
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: "/sandbox/published.txt" }),
  ).resolves.toEqual(["/sandbox/published.txt"]);
});

it.each(["absent", "empty", "incomplete"] as const)(
  "keeps host ancestor policy names when the nested skills publication is %s",
  async (state) => {
    await seedLocal(".openclaw/settings.json", "{}");
    backend.remoteAgentWorkspaceDir = "/agent";
    Object.assign(backend, { skillsWorkspacePublication: () => state });
    bridge = createBridge({
      agentWorkspaceDir: local(".openclaw"),
      skillsWorkspaceDir: agentDir(),
      workspaceAccess: "rw",
    });
    const request = { filePath: "/sandbox/.openclaw", recursive: true, copyScope: {} };
    const paths = await bridge.copySourceAdmission.resolvePolicyPaths(request);
    expect(paths[0]).toBe(request.filePath);
    expect(paths).toContain("/agent");
    await expect(bridge.copySourceAdmission.resolvePolicyPaths(request)).resolves.toEqual(paths);
  },
);

it("includes enclosing mirror roots in copy policy names", async () => {
  const nestedAgent = path.join(workspaceDir, "agent");
  backend.remoteAgentWorkspaceDir = "/agent";
  bridge = createBridge({
    agentWorkspaceDir: nestedAgent,
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await fs.mkdir(nestedAgent, { recursive: true });
  await fs.writeFile(path.join(nestedAgent, "file.txt"), "agent");
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: "/agent/file.txt" }),
  ).resolves.toEqual(expect.arrayContaining(["/agent/file.txt", "/sandbox/agent/file.txt"]));
});

it("classifies and traverses synthetic directories above a host symlink ancestor", async () => {
  backend.remoteAgentWorkspaceDir = "/sandbox/nested/deep/agent";
  bridge = createBridge({
    agentWorkspaceDir: agentDir(),
    containerWorkdir: "/sandbox",
    workspaceAccess: "rw",
  });
  await fs.mkdir(local("real/deep"), { recursive: true });
  await fs.writeFile(local("real/deep/hostonly.txt"), "must-not-be-visible");
  await fs.symlink("real", local("nested"));
  await fs.mkdir(agentDir(), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "agent.txt"), "agent-tree");
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: "/sandbox/nested" }),
  ).resolves.toEqual(["/sandbox/nested"]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/nested",
      expectedPolicyPath: "/sandbox/nested",
    }),
  ).resolves.toEqual([{ name: "deep", isDirectory: true, isFile: false }]);
  await expect(bridge.statCopySource({ filePath: "/sandbox/nested/deep" })).resolves.toMatchObject({
    type: "directory",
  });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/nested/deep",
      expectedPolicyPath: "/sandbox/nested/deep",
    }),
  ).resolves.toEqual([{ name: "agent", isDirectory: true, isFile: false }]);
});

it("filters mirror shadow children using the stored parent entry name", async () => {
  await seedLocal("actual/secret.txt", "hidden");
  await seedLocal("actual/visible.txt", "visible");
  const originalLstat = fs.lstat.bind(fs);
  const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
    filePath: Parameters<typeof fs.lstat>[0],
    options?: Parameters<typeof fs.lstat>[1],
  ) => {
    const target = String(filePath) === local("ACTUAL") ? local("actual") : filePath;
    return options === undefined
      ? await originalLstat(target)
      : await originalLstat(target, options);
  }) as typeof fs.lstat);
  try {
    await expect(
      listMirrorAdmittedDirectory({
        hostRoot: workspaceDir,
        relativeDir: "ACTUAL",
        rootDirectory: false,
        directoryPath: local("actual"),
        directoryRemotePath: "/sandbox/ACTUAL",
        publishedRoots: ["/sandbox"],
        shadowPaths: ["actual/secret.txt"],
      }),
    ).resolves.toEqual([{ name: "visible.txt", isDirectory: false, isFile: true }]);
  } finally {
    lstatSpy.mockRestore();
  }
});

it("does not probe host backing for synthetic mirror directories", async () => {
  const lstatSpy = vi.spyOn(fs, "lstat").mockRejectedValue(
    Object.assign(new Error("EACCES: permission denied, lstat '/gateway/host/blocked'"), {
      code: "EACCES",
    }),
  );
  try {
    await expect(
      listMirrorAdmittedDirectory({
        hostRoot: workspaceDir,
        relativeDir: "blocked",
        rootDirectory: false,
        directoryPath: local("blocked"),
        directoryRemotePath: "/sandbox/blocked",
        publishedRoots: ["/sandbox/blocked/agent"],
        hostDirectoryMissing: true,
      }),
    ).resolves.toEqual([{ name: "agent", isDirectory: true, isFile: false }]);
  } finally {
    lstatSpy.mockRestore();
  }
});

it("applies publisher exclusions to guest membership at each publication depth", async () => {
  await seedLocal("ordinary.txt");
  await seedLocal("nested/hooks/notes.txt");
  bridge = createBridge({ workspaceAccess: "rw" });
  const names = ["hooks", " Git-Hooks ", ".Git", ".git ", "ordinary.txt", "missing.txt"].map(
    (name) => ({ name }),
  );
  expect((await bridge.eligiblePublishedEntries("/sandbox", names)).map((e) => e.name)).toEqual([
    "ordinary.txt",
    "missing.txt",
  ]);
  expect(
    (await bridge.eligiblePublishedEntries("/sandbox/nested", names)).map((e) => e.name),
  ).toEqual(["hooks", " Git-Hooks ", ".git ", "ordinary.txt", "missing.txt"]);
});

it("excludes read-only skill mounts from published workspace listings", async () => {
  await fs.mkdir(path.join(agentDir(), "skills", "hooks"), { recursive: true });
  await fs.writeFile(path.join(agentDir(), "skills", "SKILL.md"), "agent skill");
  await fs.writeFile(path.join(agentDir(), "skills", "hooks", "check.txt"), "agent hook");
  await seedLocal("readme.txt", "ok");
  bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    }),
  ).resolves.toEqual([{ name: "readme.txt", isDirectory: false, isFile: true }]);
  const toolPath = "/sandbox/skills/SKILL.md";
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: toolPath }),
  ).resolves.toContain(toolPath);
  await expect(bridge.statCopySource({ filePath: toolPath })).resolves.toMatchObject({
    type: "file",
  });
  await expect(
    bridge.readFile({ filePath: toolPath, expectedPolicyPath: toolPath }),
  ).resolves.toEqual(Buffer.from("agent skill"));
  const hookPath = "/sandbox/skills/hooks/check.txt";
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: hookPath }),
  ).resolves.toContain(hookPath);
  await expect(bridge.statCopySource({ filePath: hookPath })).resolves.toMatchObject({
    type: "file",
  });
  await expect(
    bridge.readFile({ filePath: hookPath, expectedPolicyPath: hookPath }),
  ).resolves.toEqual(Buffer.from("agent hook"));
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/skills",
      expectedPolicyPath: "/sandbox/skills",
    }),
  ).resolves.toEqual(
    expect.arrayContaining([
      { name: "SKILL.md", isDirectory: false, isFile: true },
      { name: "hooks", isDirectory: true, isFile: false },
    ]),
  );
});

it.runIf(process.platform === "linux")(
  "ignores unpublished invalid host names without confusing a published replacement character",
  async () => {
    const dir = path.join(agentDir(), "skills");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "ok.txt"), "ok");
    await fs.writeFile(path.join(dir, "bad-\uFFFD"), "published");
    await fs.writeFile(
      Buffer.concat([Buffer.from(dir + "/bad-"), Buffer.from([0xff])]),
      "host only",
    );
    bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
    const filePath = "/sandbox/skills";
    const paths = await bridge.copySourceAdmission.resolvePolicyPaths({
      filePath,
      recursive: true,
    });
    const entries = await bridge.copySourceAdmission.readDirectory({
      filePath,
      expectedPolicyPath: paths[0],
      expectedPolicyPaths: paths,
      publishedNames: new Set(["ok.txt", "bad-\uFFFD"]),
    });
    expect(entries.map((entry) => entry.name).toSorted()).toEqual(["bad-\uFFFD", "ok.txt"]);
  },
);

it.runIf(process.platform === "linux")(
  "rejects admitted mirror listings that contain non-UTF-8 filenames",
  async () => {
    await fs.mkdir(path.join(agentDir(), "skills"), { recursive: true });
    await fs.writeFile(path.join(agentDir(), "skills", "good.txt"), "ok");
    const invalidName = Buffer.concat([Buffer.from("bad-"), Buffer.from([0xff])]);
    await fs.writeFile(
      Buffer.concat([Buffer.from(`${path.join(agentDir(), "skills")}/`), invalidName]),
      "bad",
    );
    bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
    await expect(
      bridge.copySourceAdmission.readDirectory({
        filePath: "/sandbox/skills",
        expectedPolicyPath: "/sandbox/skills",
      }),
    ).rejects.toThrow(/invalid UTF-8 name.*cannot list \/sandbox\/skills/);
  },
);

it.runIf(process.platform === "linux")(
  "omits ineligible non-UTF-8 symlinks in admitted mirror listings",
  async () => {
    await fs.mkdir(path.join(agentDir(), "skills"), { recursive: true });
    await fs.writeFile(path.join(agentDir(), "skills", "good.txt"), "ok");
    const invalidName = Buffer.concat([Buffer.from("bad-"), Buffer.from([0xff])]);
    await fs.symlink(
      "good.txt",
      Buffer.concat([Buffer.from(`${path.join(agentDir(), "skills")}/`), invalidName]),
    );
    bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
    await expect(
      bridge.copySourceAdmission.readDirectory({
        filePath: "/sandbox/skills",
        expectedPolicyPath: "/sandbox/skills",
      }),
    ).resolves.toEqual([{ name: "good.txt", isDirectory: false, isFile: true }]);
  },
);

it.runIf(process.platform === "linux")(
  "omits non-UTF-8 owned recovery stages in admitted mirror listings",
  async () => {
    await fs.mkdir(path.join(agentDir(), "skills"), { recursive: true });
    await fs.writeFile(path.join(agentDir(), "skills", "good.txt"), "ok");
    const invalidDirName = Buffer.concat([Buffer.from("stage-"), Buffer.from([0xff])]);
    const invalidDirPath = Buffer.concat([
      Buffer.from(`${path.join(agentDir(), "skills")}/`),
      invalidDirName,
    ]);
    await fs.mkdir(invalidDirPath, { recursive: true });
    await fs.mkdir(Buffer.concat([invalidDirPath, Buffer.from("/.openclaw-mirror-owner")]), {
      recursive: true,
    });
    await fs.writeFile(
      Buffer.concat([invalidDirPath, Buffer.from("/.openclaw-mirror-owner/.git")]),
      "",
    );
    bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
    await expect(
      bridge.copySourceAdmission.readDirectory({
        filePath: "/sandbox/skills",
        expectedPolicyPath: "/sandbox/skills",
      }),
    ).resolves.toEqual([{ name: "good.txt", isDirectory: false, isFile: true }]);
  },
);

it("includes published materialized skills in mirror copy listings over workspace shadows", async () => {
  const skillsWorkspaceDir = local("materialized");
  await seedLocal("materialized/skills/demo/SKILL.md", "# published skills");
  await seedLocal(".openclaw/sandbox-skills/skills/demo/SKILL.md", "# shadow skills");
  bridge = createBridge({ skillsWorkspaceDir, workspaceAccess: "rw" });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([{ name: "sandbox-skills", isDirectory: true, isFile: false }]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw/sandbox-skills",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills",
    }),
  ).resolves.toEqual([{ name: "skills", isDirectory: true, isFile: false }]);
  const filePath = "/sandbox/.openclaw/sandbox-skills/skills/demo/SKILL.md";
  await expect(bridge.copySourceAdmission.resolvePolicyPaths({ filePath })).resolves.toContain(
    filePath,
  );
  await expect(bridge.statCopySource({ filePath })).resolves.toMatchObject({ type: "file" });
  await expect(bridge.readFile({ filePath, expectedPolicyPath: filePath })).resolves.toEqual(
    Buffer.from("# published skills"),
  );
});

it("keeps publisher exclusions for materialized skills tool mounts inside the published root", async () => {
  const skillsWorkspaceDir = local("materialized");
  await seedLocal("materialized/skills/hooks/check.txt", "# nested hooks");
  await seedLocal("materialized/skills/demo/SKILL.md", "# demo");
  bridge = createBridge({ skillsWorkspaceDir, workspaceAccess: "rw" });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw/sandbox-skills/skills",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills/skills",
    }),
  ).resolves.toEqual([
    { name: "demo", isDirectory: true, isFile: false },
    { name: "hooks", isDirectory: true, isFile: false },
  ]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw/sandbox-skills/skills/hooks",
      expectedPolicyPath: "/sandbox/.openclaw/sandbox-skills/skills/hooks",
    }),
  ).resolves.toEqual([{ name: "check.txt", isDirectory: false, isFile: true }]);
});

it("treats an absent materialized skills source as an empty published mirror root", async () => {
  const skillsWorkspaceDir = local("missing-materialized");
  await seedLocal(".openclaw/sandbox-skills/skills/demo/SKILL.md", "# shadow skills");
  bridge = createBridge({ skillsWorkspaceDir, workspaceAccess: "rw" });
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox/.openclaw",
      expectedPolicyPath: "/sandbox/.openclaw",
    }),
  ).resolves.toEqual([{ name: "sandbox-skills", isDirectory: true, isFile: false }]);
  const rootPath = "/sandbox/.openclaw/sandbox-skills";
  await expect(
    bridge.copySourceAdmission.resolvePolicyPaths({ filePath: rootPath }),
  ).resolves.toEqual([rootPath]);
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: rootPath,
      expectedPolicyPath: rootPath,
    }),
  ).resolves.toEqual([]);
  await expect(bridge.statCopySource({ filePath: rootPath })).resolves.toMatchObject({
    type: "directory",
  });
  const shadowChild = `${rootPath}/skills/demo/SKILL.md`;
  await expect(bridge.statCopySource({ filePath: shadowChild })).resolves.toBeNull();
  await expect(
    bridge.copySourceAdmission.readDirectory({
      filePath: shadowChild,
      expectedPolicyPath: shadowChild,
    }),
  ).rejects.toThrow("file not found");
  await expect(
    bridge.readFile({ filePath: shadowChild, expectedPolicyPath: shadowChild }),
  ).rejects.toThrow("boundary checks failed");
});

it.runIf(process.platform !== "win32")(
  "reads direct mirror copy sources through search-only parents",
  async () => {
    await seedLocal("search-only/note.txt", "searchable");
    const dir = local("search-only");
    await fs.chmod(dir, 0o111);
    try {
      const filePath = "/sandbox/search-only/note.txt";
      await expect(bridge.copySourceAdmission.resolvePolicyPaths({ filePath })).resolves.toContain(
        filePath,
      );
      await expect(bridge.statCopySource({ filePath })).resolves.toMatchObject({ type: "file" });
      await expect(bridge.readFile({ filePath, expectedPolicyPath: filePath })).resolves.toEqual(
        Buffer.from("searchable"),
      );
    } finally {
      await fs.chmod(dir, 0o755);
    }
  },
);

it("reuses validated mirror directory inventories across copy checks", async () => {
  const fileNames = Array.from({ length: 10 }, (_, index) => `file-${index}.txt`);
  for (const fileName of fileNames) {
    await seedLocal(fileName, "payload");
  }
  const readdirSpy = vi.spyOn(fs, "readdir");
  try {
    for (const fileName of fileNames) {
      const filePath = `/sandbox/${fileName}`;
      await bridge.statCopySource({ filePath });
      await bridge.readFile({ filePath, expectedPolicyPath: filePath });
    }
    const workspaceListingCalls = readdirSpy.mock.calls.filter(
      ([directory]) => String(directory) === workspaceDir,
    );
    expect(workspaceListingCalls.length).toBeLessThanOrEqual(1);
  } finally {
    readdirSpy.mockRestore();
  }
});

const hostOnlyPaths = [
  ".git/config",
  "nested-repo/.git/config",
  "hooks/pre-commit",
  "git-hooks/pre-commit",
] as const;

it.each(hostOnlyPaths)("rejects file-tool reads of host-only mirror path %s", async (filePath) => {
  await seedLocal(filePath, "host-only");
  await expect(bridge.readFile({ filePath })).rejects.toThrow(/host-only/);
  await expect(bridge.stat({ filePath })).rejects.toThrow(/host-only/);
  await expect(bridge.readDirectory({ filePath: path.posix.dirname(filePath) })).rejects.toThrow(
    /host-only/,
  );
});

it.each(hostOnlyPaths)(
  "rejects file-tool mutations of host-only mirror path %s without syncing",
  async (filePath) => {
    await seedLocal(filePath, "host-only");
    await expect(write(filePath, "changed")).rejects.toThrow(/host-only/);
    await expect(create(filePath, "new")).rejects.toThrow(/host-only/);
    await expect(bridge.mkdirp({ filePath: path.posix.dirname(filePath) })).rejects.toThrow(
      /host-only/,
    );
    await expect(rename(filePath, "moved")).rejects.toThrow(/host-only/);
    await expect(bridge.remove({ filePath })).rejects.toThrow(/host-only/);
    expect(await readLocal(filePath)).toBe("host-only");
    expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
    expect(backend.mkdirpRemotePath).not.toHaveBeenCalled();
    expect(backend.renameRemotePath).not.toHaveBeenCalled();
    expect(backend.removeRemotePath).not.toHaveBeenCalled();
  },
);

it("returns host-only refusals for protected paths through non-directory parents", async () => {
  await seedLocal("hooks", "host-file");
  const operations = [
    () => bridge.readFile({ filePath: "hooks/child.txt" }),
    () => bridge.stat({ filePath: "hooks/child.txt" }),
    () => bridge.readDirectory({ filePath: "hooks" }),
    () => write("hooks/child.txt", "x"),
    () => bridge.mkdirp({ filePath: "hooks/child" }),
    () => bridge.remove({ filePath: "hooks/child.txt", force: true }),
    () => rename("hooks/child.txt", "moved.txt"),
    () => rename("source.txt", "hooks/child.txt"),
  ];
  for (const operation of operations) {
    await expect(operation()).rejects.toThrow(/host-only/);
  }
});

it("returns host-only refusals for descendants of a marked recovery directory", async () => {
  await seedLocal("recovered/.openclaw-mirror-owner/.git", "");
  await seedLocal("recovered/not-a-directory", "file");
  await expect(
    bridge.readFile({ filePath: "recovered/not-a-directory/child.txt" }),
  ).rejects.toThrow(/host-only/);
  await expect(bridge.stat({ filePath: "recovered/not-a-directory/child.txt" })).rejects.toThrow(
    /host-only/,
  );
  await expect(rename("recovered/not-a-directory/child.txt", "moved.txt")).rejects.toThrow(
    /host-only/,
  );
  await expect(rename("source.txt", "recovered/not-a-directory/child.txt")).rejects.toThrow(
    /host-only/,
  );
});

it.runIf(process.platform !== "win32")(
  "returns host-only refusals for an alias-protected directory before confinement",
  async () => {
    await seedLocal("HOOKS/blocked", "file");
    const canonicalWorkspace = await fs.realpath(workspaceDir);
    const originalLstat = fs.lstat.bind(fs);
    using lstat = vi.spyOn(fs, "lstat");
    lstat.mockImplementation(async (file, options) => {
      const requested = String(file);
      if (
        requested === path.join(canonicalWorkspace, "hookſ") ||
        requested === path.join(canonicalWorkspace, "hooks")
      ) {
        return originalLstat(path.join(canonicalWorkspace, "HOOKS"), options);
      }
      return originalLstat(file, options);
    });
    await expect(bridge.readFile({ filePath: "hookſ/blocked/child.txt" })).rejects.toThrow(
      /host-only/,
    );
    await expect(bridge.stat({ filePath: "hookſ/blocked/child.txt" })).rejects.toThrow(/host-only/);
    await expect(rename("hookſ/blocked/child.txt", "moved.txt")).rejects.toThrow(/host-only/);
    await expect(rename("source.txt", "hookſ/blocked/child.txt")).rejects.toThrow(/host-only/);
  },
);

it("does not create host-only paths or upload them", async () => {
  await expect(write(".git/config", "evil", true)).rejects.toThrow(/host-only/);
  await expect(write("hooks/pre-commit", "evil", true)).rejects.toThrow(/host-only/);
  await expectPathMissing(local(".git/config"));
  await expectPathMissing(local("hooks/pre-commit"));
  expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
});

it("omits host-only entries from listings but keeps nested hooks and ordinary files", async () => {
  await seedLocal(".git/config", "host");
  await seedLocal("hooks/pre-commit", "host");
  await seedLocal("git-hooks/pre-commit", "host");
  await seedLocal("nested-repo/.git/config", "host");
  await seedLocal("nested/hooks/allowed.txt", "allowed");
  await seedLocal("allowed.txt", "allowed");
  await expectDirectory(".", { "allowed.txt": false, nested: true, "nested-repo": true });
  await expectDirectory("nested", { hooks: true });
  await expectDirectory("nested/hooks", { "allowed.txt": false });
  await expectRead("nested/hooks/allowed.txt", "allowed");
});

it("rejects recursive removal of a directory that contains host-only metadata", async () => {
  await seedLocal("repo/.git/config", "host");
  await seedLocal("repo/keep.txt", "keep");
  await expect(bridge.remove({ filePath: "repo", recursive: true })).rejects.toThrow(/host-only/);
  expect(await readLocal("repo/.git/config")).toBe("host");
  expect(await readLocal("repo/keep.txt")).toBe("keep");
  expect(backend.removeRemotePath).not.toHaveBeenCalled();
});

it("rejects renaming a directory that contains host-only metadata", async () => {
  await seedLocal("repo/.git/config", "host");
  await seedLocal("repo/keep.txt", "keep");
  await expect(rename("repo", "moved")).rejects.toThrow(/host-only/);
  expect(await readLocal("repo/.git/config")).toBe("host");
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
});

it("rejects renaming onto a directory that contains host-only metadata", async () => {
  await seedLocal("source.txt", "source");
  await seedLocal("dest/.git/config", "host");
  await expect(rename("source.txt", "dest")).rejects.toThrow(/host-only/);
  expect(await readLocal("dest/.git/config")).toBe("host");
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
});

it.runIf(process.platform !== "win32")(
  "keeps literal backslash file names visible and readable",
  async () => {
    await seedLocal("hooks\\notes.txt", "literal");
    await expectDirectory(".", { "hooks\\notes.txt": false });
    await expectRead("hooks\\notes.txt", "literal");
  },
);

it("hides and rejects marked mirror recovery directories but keeps similar names visible", async () => {
  await seedLocal("recovered/.openclaw-mirror-owner/.git", "");
  await seedLocal("recovered/payload.txt", "only-copy");
  await seedLocal("ordinary-recovery-copy/notes.txt", "visible");
  await seedLocal("visible.txt", "visible");
  await expectDirectory(".", { "ordinary-recovery-copy": true, "visible.txt": false });
  await expect(bridge.readFile({ filePath: "recovered/payload.txt" })).rejects.toThrow(/host-only/);
  await expect(bridge.stat({ filePath: "recovered" })).rejects.toThrow(/host-only/);
  await expect(bridge.remove({ filePath: "recovered", recursive: true })).rejects.toThrow(
    /host-only/,
  );
});

it("rejects recursive removal of a directory containing a marked recovery directory", async () => {
  await seedLocal("parent/recovered/.openclaw-mirror-owner/.git", "");
  await seedLocal("parent/recovered/payload.txt", "only-copy");
  await expect(bridge.remove({ filePath: "parent", recursive: true })).rejects.toThrow(/host-only/);
  expect(await readLocal("parent/recovered/payload.txt")).toBe("only-copy");
  expect(backend.removeRemotePath).not.toHaveBeenCalled();
});

it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
  "lists readable entries when a child directory cannot be inspected",
  async () => {
    await seedLocal("README.md", "visible");
    const blocked = local("blocked");
    await fs.mkdir(blocked, { mode: 0o000 });
    try {
      await expectDirectory(".", { "README.md": false });
      let statError: unknown;
      try {
        await bridge.stat({ filePath: "blocked" });
      } catch (err) {
        statError = err;
      }
      expect(statError).toBeInstanceOf(Error);
      expect((statError as Error).message).toContain(
        "Sandbox boundary checks failed; cannot inspect files: /sandbox/blocked (EACCES)",
      );
      const guidance =
        "OpenShell lacks permission to inspect or access this path. Choose an accessible mirrored path or ask the workspace owner to check access.";
      expect((statError as Error).message).toContain(guidance);
      expect((statError as Error).message).not.toContain(workspaceDir);
      const statCause = (statError as { cause?: Error }).cause;
      expect(statCause?.message).toContain("/sandbox/blocked");
      expect(statCause?.message).not.toContain(workspaceDir);
      await expect(bridge.readFile({ filePath: "blocked/secret.txt" })).rejects.toThrow(guidance);
    } finally {
      await fs.chmod(blocked, 0o700);
    }
  },
);

it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
  "explains write and create permission failures without exposing host paths",
  async () => {
    const dir = local("readable");
    await fs.mkdir(dir, { mode: 0o555 });
    try {
      for (const operation of [write, create]) {
        const failure = await operation("readable/file.txt").catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        if (!(failure instanceof Error)) {
          throw new Error("Expected a permission refusal");
        }
        expect(failure.message).toContain("/sandbox/readable/file.txt");
        expect(failure.message).toContain("Choose an accessible mirrored path");
        expect(failure.message).not.toContain(workspaceDir);
        expect(failure.cause).toMatchObject({ message: expect.not.stringContaining(workspaceDir) });
      }
      expect(backend.syncLocalPathToRemote).not.toHaveBeenCalled();
    } finally {
      await fs.chmod(dir, 0o700);
    }
  },
);

it("keeps nested hooks in an agent-owned protected skill mount readable", async () => {
  const agentSkillRoot = path.join(agentDir(), "skills");
  await fs.mkdir(path.join(agentSkillRoot, "hooks"), { recursive: true });
  await fs.writeFile(path.join(agentSkillRoot, "hooks", "allowed.txt"), "allowed");
  bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
  await expectDirectory("/agent/skills/hooks", { "allowed.txt": false });
  await expectRead("/agent/skills/hooks/allowed.txt", "allowed");
});

it("preserves fs-safe not-file cause when reading a directory", async () => {
  await fs.mkdir(local("dir"));
  let error: unknown;
  try {
    await bridge.readFile({ filePath: "dir" });
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as { cause?: unknown }).cause).toMatchObject({ code: "not-file" });
});

it("treats a path through a regular file as absent during stat", async () => {
  await seedLocal("README.md", "readme");
  await expect(bridge.stat({ filePath: "README.md/child" })).resolves.toBeNull();
});

it("keeps optional read classification for a path through a regular file", async () => {
  await seedLocal("README.md", "readme");
  let error: unknown;
  try {
    await bridge.readFile({ filePath: "README.md/child" });
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as { cause?: unknown }).cause).toMatchObject({ code: "not-found" });
});

it("returns host-only refusals for literal protected suffixes through a regular file", async () => {
  await seedLocal("README.md", "readme");
  await expect(bridge.stat({ filePath: "README.md/.git" })).rejects.toThrow(/host-only/);
  await expect(bridge.readFile({ filePath: "README.md/.git" })).rejects.toThrow(/host-only/);
});

it("sanitizes invalid-path mirror inspection errors without host workspace paths", async () => {
  const invalidName = "bad\0name";
  const hostRoot = await fs.realpath(workspaceDir);
  for (const operation of [
    () => write(invalidName),
    () => bridge.readFile({ filePath: invalidName }),
  ]) {
    let error: unknown;
    try {
      await operation();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`/sandbox/${invalidName}`);
    expect((error as Error).message).not.toContain(workspaceDir);
    expect((error as Error).message).not.toContain(hostRoot);
    const causeMessage = (error as { cause?: Error }).cause?.message ?? "";
    expect(causeMessage).toContain(`/sandbox/${invalidName}`);
    expect(causeMessage).not.toContain(workspaceDir);
    expect(causeMessage).not.toContain(hostRoot);
  }
});

it.runIf(process.platform !== "win32")(
  "maps read admission errors to sandbox paths without host prefixes",
  async () => {
    await fs.symlink(outsideDir(), local("subdir"));
    let error: unknown;
    try {
      await bridge.readFile({ filePath: "subdir/secret.txt" });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "Sandbox boundary checks failed; cannot read files: /sandbox/subdir/secret.txt",
    );
    expect((error as Error).message).not.toContain(workspaceDir);
    const readCause = (error as { cause?: Error }).cause;
    expect(readCause?.message).toContain("/sandbox/subdir/secret.txt");
    expect(readCause?.message).not.toContain(workspaceDir);
  },
);

it.runIf(process.platform !== "win32")(
  "maps write admission errors to sandbox paths without host prefixes",
  async () => {
    await fs.symlink(outsideDir(), local("alias"));
    let error: unknown;
    try {
      await write("alias/escape.txt", "owned", true);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      "Sandbox boundary checks failed; cannot write files: /sandbox/alias/escape.txt (path-alias: path alias escape blocked)",
    );
    expect((error as Error).message).not.toContain(workspaceDir);
    expect((error as { code?: unknown }).code).toBe("path-alias");
    const writeCause = (error as { cause?: Error }).cause;
    expect(writeCause?.message).not.toContain(workspaceDir);
  },
);

it("rejects a missing rename source in a host-only subtree before support checks", async () => {
  await seedLocal("hooks/host.txt", "host");
  let error: unknown;
  try {
    await rename("hooks/missing.txt", "moved.txt");
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "Sandbox path is host-only in OpenShell mirror mode; cannot rename files: /sandbox/hooks/missing.txt. Choose a mirrored workspace path. For Git inside the sandbox, use a checkout in remote mode.",
  );
  expect((error as Error).message).not.toContain(workspaceDir);
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
});

it("sanitizes missing rename support errors with sandbox paths", async () => {
  let error: unknown;
  try {
    await rename("missing.txt", "moved.txt");
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "Sandbox boundary checks failed; cannot rename files: /sandbox/missing.txt (ENOENT). The rename source does not exist. Choose an existing mirrored path.",
  );
  expect((error as Error).message).not.toContain(workspaceDir);
  const causeMessage = (error as { cause?: Error }).cause?.message ?? "";
  expect(causeMessage).toContain("/sandbox/missing.txt");
  expect(causeMessage).not.toContain(workspaceDir);
});

it("stops mirror listing at cancellation and preserves the caller's reason", async () => {
  await seedLocal("listing/a.txt", "a");
  await seedLocal("listing/b.txt", "b");
  const controller = new AbortController();
  const reason = new Error("listing cancelled");
  const original = fs.lstat.bind(fs);
  const visited = new Set<string>();
  using lookup = vi.spyOn(fs, "lstat");
  lookup.mockImplementation(async (file, options) => {
    const name = path.basename(String(file));
    if (name === "a.txt" || name === "b.txt") {
      visited.add(name);
      controller.abort(reason);
    }
    return original(file, options);
  });
  await expect(
    bridge.readDirectory({ filePath: "listing", signal: controller.signal }),
  ).rejects.toBe(reason);
  expect([...visited]).toEqual(["a.txt"]);
});

it.each(["rename", "remove"])("stops recursive %s admission on cancellation", async (operation) => {
  await seedLocal("tree/nested/one.txt", "one");
  await seedLocal("tree/nested/two.txt", "two");
  const controller = new AbortController();
  const { signal } = controller;
  const visited = new Set<string>();
  const original = fs.lstat.bind(fs);
  using lookup = vi.spyOn(fs, "lstat");
  lookup.mockImplementation(async (file, options) => {
    const name = path.basename(String(file));
    if (name === "one.txt" || name === "two.txt") {
      visited.add(name);
      controller.abort();
    }
    return original(file, options);
  });
  const request =
    operation === "rename"
      ? bridge.rename({ from: "tree", to: "moved", signal })
      : bridge.remove({ filePath: "tree", recursive: true, signal });
  await expect(request).rejects.toMatchObject({ name: "AbortError" });
  expect(visited.size).toBe(1);
  expect(backend.renameRemotePath).not.toHaveBeenCalled();
  expect(backend.removeRemotePath).not.toHaveBeenCalled();
  await expect(readLocal("tree/nested/one.txt")).resolves.toBe("one");
});

it("sanitizes non-directory rename destination parents with sandbox paths", async () => {
  await seedLocal("source.txt", "source");
  await seedLocal("destination-file", "file");
  let error: unknown;
  try {
    await rename("source.txt", "destination-file/child.txt");
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "Sandbox boundary checks failed; cannot rename files: /sandbox/destination-file/child.txt (not-file). The rename destination parent must be a directory. Choose another destination.",
  );
  expect((error as Error).message).not.toContain(workspaceDir);
});

it.runIf(process.platform !== "win32")(
  "keeps hardlinked ordinary files visible and statable",
  async () => {
    await seedLocal("hooks", "host");
    await fs.link(local("hooks"), local("report.txt"));
    await expectDirectory(".", { "report.txt": false });
    await expect(bridge.stat({ filePath: "report.txt" })).resolves.toMatchObject({ type: "file" });
  },
);

it.runIf(process.platform !== "win32").each([
  ["report.txt", "REPORT.TXT"],
  ["reportſ.txt", "reports.txt"],
])("stats a separately listed hardlink %s through lookup %s", async (listedName, lookupName) => {
  await seedLocal("hooks", "host");
  await fs.link(local("hooks"), local(listedName));
  const root = await fs.realpath(workspaceDir);
  const original = fs.lstat.bind(fs);
  using lookup = vi.spyOn(fs, "lstat");
  lookup.mockImplementation(async (file, options) => {
    const requested = String(file);
    return original(
      requested === path.join(root, lookupName) || requested === local(lookupName)
        ? local(listedName)
        : file,
      options,
    );
  });
  await expect(bridge.stat({ filePath: lookupName })).resolves.toMatchObject({ type: "file" });
  await expect(bridge.stat({ filePath: "HOOKS" })).rejects.toThrow(/host-only/);
});

it.runIf(process.platform === "linux").each(["distinct", "hardlink"] as const)(
  "checks identity for a %s Unicode fold sibling before admitting a case variant",
  async (sibling) => {
    await seedLocal("hooks", "host");
    await fs.link(local("hooks"), local("file.txt"));
    if (sibling === "hardlink") {
      await fs.link(local("hooks"), local("fıle.txt"));
    } else {
      await seedLocal("fıle.txt", "different");
    }
    const root = await fs.realpath(workspaceDir);
    const original = fs.lstat.bind(fs);
    using lookup = vi.spyOn(fs, "lstat");
    lookup.mockImplementation(async (file, options) => {
      const requested = String(file);
      return original(
        requested === path.join(root, "FILE.TXT") || requested === local("FILE.TXT")
          ? local("file.txt")
          : file,
        options,
      );
    });
    const result = bridge.stat({ filePath: "FILE.TXT" });
    if (sibling === "hardlink") {
      await expect(result).rejects.toThrow(/host-only/);
    } else {
      await expect(result).resolves.toMatchObject({ type: "file", size: 4 });
    }
    await expect(bridge.stat({ filePath: "hooks" })).rejects.toThrow(/host-only/);
  },
);

it("keeps the actionable explanation for ambiguous creation aliases", async () => {
  let error: unknown;
  try {
    await write("hookſ/file.txt", "x", true);
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "Sandbox boundary checks failed; cannot write files: /sandbox/hookſ/file.txt (ambiguous: OpenShell mirror creation alias lookup was inconclusive; choose a different destination name or use remote mode)",
  );
  const causeMessage = (error as { cause?: Error }).cause?.message ?? "";
  expect(causeMessage).toContain("creation alias lookup was inconclusive");
  expect(causeMessage).not.toContain(workspaceDir);
});

it("preserves fs-safe size-limit details in read error causes", async () => {
  await seedLocal("large.txt", "123456789012");
  let error: unknown;
  try {
    await bridge.readFile({ filePath: "large.txt", maxBytes: 8 });
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  const cause = (error as { cause?: Error }).cause;
  expect(cause).toBeInstanceOf(Error);
  expect(cause?.message).toContain("file exceeds limit of 8 bytes (got 12)");
  expect(cause?.message).not.toContain(workspaceDir);
});

it("creates under missing ordinary parents without alias failures", async () => {
  await write("new-project/notes.txt", "ok", true);
  expect(await readLocal("new-project/notes.txt")).toBe("ok");
  await write("new-project/．git/notes.txt", "dot", true);
  expect(await readLocal("new-project/．git/notes.txt")).toBe("dot");
});

it.runIf(process.platform === "linux")(
  "refuses an alias-like create under a missing parent without destination-local evidence",
  async () => {
    await seedLocal("visible.txt", "visible");
    await expect(write("new-project/.g\u200cit/notes.txt", "dot", true)).rejects.toThrow(
      /creation alias lookup was inconclusive/u,
    );
    await expectPathMissing(local("new-project"));
  },
);

it("keeps ordinary and admitted copy reads aligned on mirror exclusions", async () => {
  await seedLocal(".git/config", "private");
  await seedLocal("visible.txt", "public");
  const hidden = "/sandbox/.git/config";
  const visible = "/sandbox/visible.txt";
  await expect(bridge.readFile({ filePath: hidden })).rejects.toThrow("host-only");
  await expect(bridge.readFile({ filePath: hidden, expectedPolicyPath: hidden })).rejects.toThrow(
    "boundary checks failed",
  );
  await expect(bridge.readFile({ filePath: visible })).resolves.toEqual(Buffer.from("public"));
  await expect(
    bridge.readFile({ filePath: visible, expectedPolicyPath: visible }),
  ).resolves.toEqual(Buffer.from("public"));
  await expect(bridge.readFile({ filePath: visible, expectedPolicyPath: hidden })).rejects.toThrow(
    "changed after authorization",
  );
});

it.skipIf(process.platform === "win32").each(["rename", "remove"])(
  "refuses recursive %s before mutation on an undecodable entry",
  async (operation) => {
    await seedLocal("tree/nested/ordinary.txt", "ok");
    const raw = Buffer.concat([Buffer.from(local("tree/nested") + "/"), Buffer.from([0xff])]);
    await fs.mkdir(raw);
    const request =
      operation === "rename"
        ? bridge.rename({ from: "tree", to: "moved" })
        : bridge.remove({ filePath: "tree", recursive: true });
    await expect(request).rejects.toThrow("invalid UTF-8 name");
    expect(backend.renameRemotePath).not.toHaveBeenCalled();
    expect(backend.removeRemotePath).not.toHaveBeenCalled();
    expect((await fs.lstat(raw)).isDirectory()).toBe(true);
    await expectPathMissing(local("moved"));
  },
);

it.skipIf(process.platform === "win32")(
  "keeps equal-root Unicode hardlink admission read-only",
  async () => {
    backend.remoteAgentWorkspaceDir = "/sandbox";
    bridge = createBridge({
      agentWorkspaceDir: agentDir(),
      containerWorkdir: "/sandbox",
      workspaceAccess: "rw",
    });
    await seedLocal("hooks", "shared");
    await fs.link(local("hooks"), local("résumé.txt"));
    using mkdir = vi.spyOn(fsSync, "mkdirSync");
    const entries = await bridge.copySourceAdmission.readDirectory({
      filePath: "/sandbox",
      expectedPolicyPath: "/sandbox",
    });
    expect(entries.map((entry) => entry.name)).toEqual(["résumé.txt"]);
    await expect(bridge.statCopySource({ filePath: "/sandbox/résumé.txt" })).resolves.toMatchObject(
      { type: "file" },
    );
    expect(mkdir).not.toHaveBeenCalled();
  },
);

it("confines direct copy stat and filters direct inventories at mount depth", async () => {
  const skills = path.join(agentDir(), "skills");
  await fs.mkdir(path.join(skills, ".git"), { recursive: true });
  await fs.mkdir(path.join(skills, "hooks"), { recursive: true });
  await fs.writeFile(path.join(skills, ".git", "config"), "private");
  await fs.writeFile(path.join(skills, "hooks", "allowed.txt"), "ok");
  bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
  const filePath = "/sandbox/skills";
  const entries = await bridge.copySourceAdmission.readDirectory({
    filePath,
    expectedPolicyPath: filePath,
  });
  expect(entries.map((entry) => entry.name)).toEqual(["hooks"]);
  await expect(bridge.statCopySource({ filePath: filePath + "/.git/config" })).resolves.toBeNull();
  await expect(
    bridge.statCopySource({ filePath: filePath + "/hooks/allowed.txt" }),
  ).resolves.toMatchObject({ type: "file" });
  await fs.symlink(path.join(skills, "hooks"), path.join(skills, "linked"), "dir");
  await expect(
    bridge.statCopySource({ filePath: filePath + "/linked/allowed.txt" }),
  ).rejects.toThrow(/symlink|boundary/i);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "redacts direct copy stat recovery inspection failures and explains permissions",
  async () => {
    const blocked = path.join(agentDir(), "skills", "restricted");
    await fs.mkdir(blocked, { recursive: true });
    bridge = createBridge({ agentWorkspaceDir: agentDir(), workspaceAccess: "rw" });
    const filePath = "/sandbox/skills/restricted";
    await fs.chmod(blocked, 0o000);
    try {
      const failure = await bridge.statCopySource({ filePath }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error) || !(failure.cause instanceof Error)) {
        throw new Error("Expected a sanitized copy inspection error and cause");
      }
      expect(failure.message).toContain("OpenShell lacks permission");
      expect(failure.message).toContain("accessible mirrored path");
      for (const message of [failure.message, failure.cause.message]) {
        expect(message).toContain(filePath);
        expect(message).toContain("EACCES");
        expect(message).not.toContain(agentDir());
        expect(message).not.toContain(".openclaw-mirror-owner");
      }
    } finally {
      await fs.chmod(blocked, 0o700);
    }
  },
);
