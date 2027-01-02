import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectMemoryFlushWriteTool } from "../agent-tools.memory-flush.test-support.js";
import { createSandboxedWriteTool } from "../agent-tools.read.js";
import { applyPatch } from "../apply-patch.test-support.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { createSandboxFsBridge } from "./fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "./remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "./test-fixtures.js";

let stateDir: string;
let workspaceDir: string;
let commandCount: number;
beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fsbridge-e2e-"));
  const workspacePath = path.join(stateDir, "workspace");
  await fs.mkdir(workspacePath);
  workspaceDir = await fs.realpath(workspacePath);
  commandCount = 0;
});
afterEach(async () => {
  await fs.rm(stateDir, { recursive: true, force: true });
});

function createBridge(workspaceAccess: "rw" | "ro" | "none" = "rw") {
  const backend: SandboxBackendHandle = {
    id: "local-test",
    runtimeId: "local-backend-fsbridge",
    runtimeLabel: "local-backend-fsbridge",
    workdir: workspaceDir,
    buildExecSpec: async ({ command, env }) => ({
      argv: ["sh", "-c", command],
      env,
      stdinMode: "pipe-closed",
    }),
    runShellCommand: createLocalRemoteShellScriptRunner({
      onCommand: () => commandCount++,
    }),
  };
  const sandbox = createSandboxTestContext({
    overrides: {
      workspaceDir,
      agentWorkspaceDir: workspaceAccess === "none" ? path.join(stateDir, "agent") : workspaceDir,
      workspaceAccess,
      containerName: backend.runtimeId,
      containerWorkdir: workspaceDir,
      backend,
    },
  });
  return createSandboxFsBridge({ sandbox: { ...sandbox, backend } });
}

async function expectContents(relativePath: string, contents: string) {
  await expect(fs.readFile(path.join(workspaceDir, relativePath), "utf8")).resolves.toBe(contents);
}
async function expectMissing(relativePath: string) {
  await expect(fs.stat(path.join(workspaceDir, relativePath))).rejects.toMatchObject({
    code: "ENOENT",
  });
}

describe.runIf(process.platform !== "win32")("sandbox fs bridge local backend e2e", () => {
  it("preflights a later hardlink deletion without requiring read access to the link", async () => {
    const bridge = createBridge();
    const options = {
      cwd: workspaceDir,
      sandbox: {
        root: workspaceDir,
        bridge,
        workspaceMounts: [{ hostRoot: workspaceDir, containerRoot: workspaceDir }],
      },
    };
    const patch = [
      "*** Begin Patch",
      "*** Delete File: first.txt",
      "*** Delete File: alias.txt",
      "*** End Patch",
    ].join("\n");
    await fs.writeFile(path.join(workspaceDir, "first.txt"), "first");
    await fs.writeFile(path.join(workspaceDir, "file.txt"), "original");
    await expect(applyPatch(patch, options)).rejects.toThrow(/not found/i);
    await expectContents("first.txt", "first");

    await fs.link(path.join(workspaceDir, "file.txt"), path.join(workspaceDir, "alias.txt"));
    await expect(bridge.readFile({ filePath: "alias.txt" })).rejects.toThrow(/hardlink/i);
    await expect(bridge.writeFile({ filePath: "alias.txt", data: "blocked" })).rejects.toThrow(
      /hardlink/i,
    );
    await expect(bridge.rename({ from: "alias.txt", to: "moved.txt" })).rejects.toThrow(
      /hardlink/i,
    );
    await expect(bridge.remove({ filePath: "alias.txt", recursive: true })).rejects.toThrow(
      /hardlink/i,
    );

    await applyPatch(patch, options);
    await expectMissing("first.txt");
    await expectMissing("alias.txt");
    await expectContents("file.txt", "original");
  });

  it("preserves concurrent memory-flush appends from separate tools", async () => {
    const relativePath = "memory/2026-10-31.md";
    await fs.mkdir(path.join(workspaceDir, "memory"));
    await fs.writeFile(path.join(workspaceDir, relativePath), "seed\n");
    const notes = ["note-A\n", "note-B\n", "note-C\n", "note-D\n"];
    await Promise.all(
      notes.map(async (content) => {
        const bridge = createBridge();
        const tool = projectMemoryFlushWriteTool(
          createSandboxedWriteTool({ root: workspaceDir, bridge }),
          { root: workspaceDir, relativePath, sandbox: { root: workspaceDir, bridge } },
        );
        const result = await tool.execute(content, { path: relativePath, content });
        expect(result.details).toEqual({ changed: true });
      }),
    );
    const saved = await fs.readFile(path.join(workspaceDir, relativePath), "utf8");
    expect(saved.trimEnd().split("\n").toSorted()).toEqual([
      "note-A",
      "note-B",
      "note-C",
      "note-D",
      "seed",
    ]);
  });

  it.each([
    { workspaceAccess: "rw", mutation: "write" },
    { workspaceAccess: "none", mutation: "write" },
    { workspaceAccess: "ro", mutation: "write" },
    { workspaceAccess: "rw", mutation: "remove" },
    { workspaceAccess: "rw", mutation: "rename" },
  ] as const)(
    "enforces $workspaceAccess workspace writes and protects skills from $mutation",
    async ({ workspaceAccess, mutation }) => {
      const skillRelativePath =
        mutation === "write" ? "skills/demo/SKILL.md" : ".agents/skills/demo/SKILL.md";
      const skillPath = path.join(workspaceDir, skillRelativePath);
      await fs.mkdir(path.dirname(skillPath), { recursive: true });
      await fs.writeFile(skillPath, "managed instructions");
      const bridge = createBridge(workspaceAccess);
      await expect(bridge.readDirectory!({ filePath: "." })).resolves.toEqual([
        { name: mutation === "write" ? "skills" : ".agents", isDirectory: true },
      ]);
      await expect(bridge.readDirectory!({ filePath: "../" })).rejects.toThrow();
      await fs.symlink(path.dirname(skillPath), path.join(workspaceDir, "alias"));
      await expect(bridge.readDirectory!({ filePath: "alias" })).resolves.toEqual([
        { name: "SKILL.md", isDirectory: false },
      ]);
      await fs.symlink(stateDir, path.join(workspaceDir, "outside"));
      await expect(bridge.readDirectory!({ filePath: "outside" })).rejects.toThrow();
      const commandsBeforeMutation = commandCount;
      if (workspaceAccess === "ro") {
        await expect(
          bridge.writeFile({ filePath: "nested/hello.txt", data: "blocked" }),
        ).rejects.toThrow("read-only");
        expect(commandCount).toBe(commandsBeforeMutation);
        return;
      }
      await bridge.writeFile({ filePath: "nested/hello.txt", data: "from-backend" });

      await expectContents("nested/hello.txt", "from-backend");
      await bridge.rename({ from: "nested", to: "renamed" });
      await expectContents("renamed/hello.txt", "from-backend");
      await bridge.remove({ filePath: "renamed", recursive: true });
      await expectMissing("renamed");
      const mutate =
        mutation === "write"
          ? bridge.writeFile({ filePath: skillRelativePath, data: "changed" })
          : mutation === "remove"
            ? bridge.remove({ filePath: ".agents", recursive: true })
            : bridge.rename({ from: ".agents", to: "moved-instructions" });
      await expect(mutate).rejects.toThrow("read-only");
      await expect(fs.readFile(skillPath, "utf8")).resolves.toBe("managed instructions");
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves execute-only ancestor traversal in admitted mounted listings",
    async () => {
      const team = path.join(workspaceDir, "team");
      await fs.mkdir(path.join(team, "inbox"), { recursive: true });
      await fs.writeFile(path.join(team, "inbox/note.txt"), "ok");
      await fs.chmod(team, 0o111);
      try {
        const bridge = createBridge();
        const expectedPolicyPath = await bridge.resolveReadPolicyPath!({
          filePath: "team/inbox",
        });
        await expect(
          bridge.copySourceAdmission!.readDirectory({
            filePath: "team/inbox",
            expectedPolicyPath,
          }),
        ).resolves.toEqual([{ name: "note.txt", isDirectory: false, isFile: true }]);
      } finally {
        await fs.chmod(team, 0o755);
      }
    },
  );

  it("streams a large file through pinned copy", async () => {
    const destinationPath = path.join(workspaceDir, "real/nested/large-copy.bin");
    const largeFileBytes = 64 * 1024 * 1024 + 17;
    {
      await using source = await fs.open(path.join(workspaceDir, "large-source.bin"), "w");
      await source.truncate(largeFileBytes);
      await source.write(Buffer.from("head"), 0, 4, 0);
      await source.write(Buffer.from("tail"), 0, 4, largeFileBytes - 4);
    }
    const bridge = createBridge();
    await fs.mkdir(path.join(workspaceDir, "real"));
    await fs.symlink(path.join(workspaceDir, "real"), path.join(workspaceDir, "alias"));
    const target = await bridge.resolvePinnedMutationTarget!({
      filePath: "alias/nested/large-copy.bin",
      action: "copy-destination",
    });
    await bridge.copyFile!({
      sourcePath: "large-source.bin",
      destinationPath: "alias/nested/large-copy.bin",
      pinnedPath: target.pinnedPath,
    });
    await using copied = await fs.open(destinationPath, "r");
    const head = Buffer.alloc(4);
    const tail = Buffer.alloc(4);
    await copied.read(head, 0, 4, 0);
    await copied.read(tail, 0, 4, largeFileBytes - 4);
    expect([head.toString(), tail.toString()]).toEqual(["head", "tail"]);
    await expect(fs.stat(destinationPath)).resolves.toMatchObject({ size: largeFileBytes });
  });

  it("pins alias mutations to their authorized destinations", async () => {
    const bridge = createBridge();
    const realDir = path.join(workspaceDir, "real");
    const decoyDir = path.join(workspaceDir, "decoy");
    await fs.mkdir(realDir);
    await fs.mkdir(decoyDir);
    await fs.symlink(realDir, path.join(workspaceDir, "alias"));
    const pin = async (filePath: string, action: "write" | "mkdir" | "remove") => ({
      filePath,
      ...(await bridge.resolvePinnedMutationTarget!({ filePath, action })),
    });
    const writeTarget = await bridge.resolvePinnedMutationTarget!({
      filePath: "alias/note.txt",
      action: "write",
    });
    expect(writeTarget).toEqual({
      pinnedPath: path.join(realDir, "note.txt"),
      policyPath: path.join(realDir, "note.txt"),
    });
    await expect(
      bridge.createFileExclusive!({
        filePath: "alias/note.txt",
        data: "pinned-write",
        pinnedPath: writeTarget.pinnedPath,
      }),
    ).resolves.toBe("created");
    await expectContents("real/note.txt", "pinned-write");

    await fs.unlink(path.join(workspaceDir, "alias"));
    await fs.symlink(decoyDir, path.join(workspaceDir, "alias"));
    await bridge.writeFile({
      filePath: "alias/note.txt",
      data: "after-swap",
      pinnedPath: writeTarget.pinnedPath,
    });
    await expectContents("real/note.txt", "after-swap");
    await expectMissing("decoy/note.txt");
    await fs.unlink(path.join(workspaceDir, "alias"));
    await fs.symlink(realDir, path.join(workspaceDir, "alias"));
    const mkdirTarget = await pin("alias/newdir", "mkdir");
    expect(mkdirTarget.pinnedPath).toBe(path.join(realDir, "newdir"));
    await bridge.mkdirp(mkdirTarget);
    expect((await fs.stat(path.join(realDir, "newdir"))).isDirectory()).toBe(true);
    await fs.writeFile(path.join(realDir, "gone.txt"), "remove-me");
    await fs.writeFile(path.join(realDir, "keep.txt"), "keep-me");
    await bridge.remove({ ...(await pin("alias/gone.txt", "remove")), force: true });
    await expectMissing("real/gone.txt");
    await expectContents("real/keep.txt", "keep-me");
    await bridge.mkdirp(await pin(".", "mkdir"));
  });
});
