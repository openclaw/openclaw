import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createRemoteShellSandboxFsBridge,
  type SandboxBackendCommandParams,
  type SandboxBackendCommandResult,
} from "openclaw/plugin-sdk/sandbox";
import { afterEach, expect, it } from "vitest";
import { sandboxExecServerRegistry } from "./sandbox-exec-server-registry.js";
import {
  codexFsSandboxContext,
  createSandboxContext,
  openSandboxSocket,
  rpc,
  specialPath,
} from "./sandbox-exec-server.test-helpers.js";
import { useAutoCleanupTempDirTracker } from "./test-support.js";

const SANDBOX_MOUNT = "/workspace";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function rewritePortableStatScript(script: string): string {
  if (process.platform !== "darwin") {
    return script;
  }
  return script
    .replace(
      'LC_ALL=C stat -c "%F|%s|%y" -- "$1"',
      String.raw`kind=$(LC_ALL=C stat -f "%HT" -- "$1" | tr "[:upper:]" "[:lower:]")
size=$(LC_ALL=C stat -f "%z" -- "$1")
mtime=$(LC_ALL=C stat -f "%m" -- "$1")
printf "%s|%s|%s\n" "$kind" "$size" "$mtime"`,
    )
    .replace(
      'stats=$(LC_ALL=C stat -c "%F|%h" -- "$1")',
      String.raw`kind=$(LC_ALL=C stat -f "%HT" -- "$1" | tr "[:upper:]" "[:lower:]")
links=$(LC_ALL=C stat -f "%l" -- "$1")
stats="$kind|$links"`,
    )
    .replace(
      'LC_ALL=C stat -Lc "%d:%i" -- "$path" 2>&1',
      'LC_ALL=C stat -Lf "%d:%i" -- "$path" 2>&1',
    );
}

function rewriteMountArgs(args: string[] | undefined, mountDir: string): string[] {
  return (args ?? []).map((arg) =>
    arg === SANDBOX_MOUNT || arg.startsWith(`${SANDBOX_MOUNT}/`)
      ? `${mountDir}${arg.slice(SANDBOX_MOUNT.length)}`
      : arg,
  );
}

function translateFixtureRootOutput(output: Buffer, mountDir: string): Buffer {
  const text = output.toString("utf8");
  if (!text.includes(mountDir)) {
    return output;
  }
  return Buffer.from(text.split(mountDir).join(SANDBOX_MOUNT), "utf8");
}

async function runLocalShellScript(
  command: SandboxBackendCommandParams,
  mountDir: string,
): Promise<SandboxBackendCommandResult> {
  const child = spawn(
    "sh",
    [
      "-c",
      rewritePortableStatScript(command.script),
      "composition-shell",
      ...rewriteMountArgs(command.args, mountDir),
    ],
    { stdio: "pipe" },
  );
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout?.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
  const closed = once(child, "close");
  child.stdin?.end(command.stdin);
  const [code] = await closed;
  return {
    stdout: translateFixtureRootOutput(Buffer.concat(stdout), mountDir),
    stderr: translateFixtureRootOutput(Buffer.concat(stderr), mountDir),
    code: typeof code === "number" ? code : 0,
  };
}

afterEach(async () => {
  await sandboxExecServerRegistry.closeAll();
});

it.runIf(process.platform !== "win32")(
  "rejects protected canonical destinations before filesystem effects and lands allowed writes exactly",
  async () => {
    const stateDir = tempDirs.make("openclaw-codex-fs-composition-");
    const mountDir = path.join(await fs.realpath(stateDir), "workspace");
    const local = (...parts: string[]) => path.join(mountDir, ...parts);
    const expectFile = (filePath: string, content: string) =>
      expect(fs.readFile(local(filePath), "utf8")).resolves.toBe(content);
    const mkdir = (filePath: string) => fs.mkdir(local(filePath), { recursive: true });
    const link = (target: string, alias: string) => fs.symlink(local(target), local(alias));
    const writeLocal = (filePath: string, data: string) => fs.writeFile(local(filePath), data);
    await mkdir(".git");
    await mkdir("real");
    await link(".git", "alias");
    await link("real", "alias-real");

    let mutationCalls = 0;
    const runtime = {
      remoteWorkspaceDir: SANDBOX_MOUNT,
      remoteAgentWorkspaceDir: SANDBOX_MOUNT,
      runRemoteShellScript: async (command: SandboxBackendCommandParams) => {
        if (command.script.includes("operation = sys.argv[1]")) {
          mutationCalls += 1;
        }
        return await runLocalShellScript(command, mountDir);
      },
    };
    const runShell = (command: SandboxBackendCommandParams) =>
      runLocalShellScript(command, mountDir);
    const fsBridge = createRemoteShellSandboxFsBridge({
      sandbox: {
        workspaceDir: mountDir,
        agentWorkspaceDir: mountDir,
        workspaceAccess: "rw",
      } as never,
      runtime: runtime as never,
    });
    const socket = await openSandboxSocket({
      ...createSandboxContext({ runShellCommand: runShell }),
      fsBridge,
    });
    const workspacePolicy = codexFsSandboxContext({
      entries: [
        { path: specialPath("root"), access: "read" },
        { path: specialPath("project_roots"), access: "write" },
        { path: specialPath("project_roots", ".git"), access: "read" },
      ],
    });
    const write = (filePath: string, data: string) =>
      rpc(socket, "fs/writeFile", {
        path: `file:///workspace/${filePath}`,
        dataBase64: Buffer.from(data).toString("base64"),
        sandbox: workspacePolicy,
      });
    const copy = (destination: string, source = "nested/src-dir") =>
      rpc(socket, "fs/copy", {
        sourcePath: `file:///workspace/${source}`,
        destinationPath: destination ? `file:///workspace/${destination}` : "file:///workspace",
        recursive: true,
        sandbox: workspacePolicy,
      });

    await expect(write("alias/config", "blocked")).rejects.toThrow(
      "Codex fs sandbox denied write access",
    );
    await expect(fs.stat(local(".git/config"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(mutationCalls).toBe(0);

    await write("real-note.txt", "allowed");
    await expectFile("real-note.txt", "allowed");
    expect(mutationCalls).toBeGreaterThan(0);

    await write("alias-real/config", "aliased");
    await expectFile("real/config", "aliased");

    await mkdir("nested/src-dir");
    await writeLocal("nested/src-dir/child.txt", "dir-copy");
    await copy("");
    await expectFile("child.txt", "dir-copy");

    await mkdir("nested/src-dir/subdir");
    await link("nested/src-dir/subdir", "source-subdir-alias");
    const mutationsBeforeRejectedCopy = mutationCalls;
    await expect(copy("source-subdir-alias")).rejects.toThrow(
      "Cannot recursively copy a directory into itself",
    );
    expect(mutationCalls).toBe(mutationsBeforeRejectedCopy);
    await expect(fs.stat(local("nested/src-dir/subdir/child.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    await mkdir("dir-target");
    await link("dir-target", "alias-dir");
    await copy("alias-dir");
    await expectFile("dir-target/child.txt", "dir-copy");
    const fileName = "tab\tand\nnewline.txt";
    const directoryName = "sub\tline\nfolder";
    const nestedName = "nested\tline\nfile.txt";
    await mkdir(`names-source/${directoryName}`);
    await writeLocal(`names-source/${fileName}`, "top-level bytes");
    await writeLocal(`names-source/${directoryName}/${nestedName}`, "nested bytes");

    const listing = (await rpc(socket, "fs/readDirectory", {
      path: "file:///workspace/names-source",
      sandbox: workspacePolicy,
    })) as { entries: Array<{ fileName: string; isDirectory: boolean; isFile: boolean }> };
    expect.soft(listing.entries.toSorted((a, b) => a.fileName.localeCompare(b.fileName))).toEqual([
      { fileName: directoryName, isDirectory: true, isFile: false },
      { fileName, isDirectory: false, isFile: true },
    ]);

    await expect(copy("names-copy", "names-source")).resolves.toEqual({});
    expect((await fs.readdir(local("names-copy"))).toSorted()).toEqual(
      [directoryName, fileName].toSorted(),
    );
    await expectFile(`names-copy/${fileName}`, "top-level bytes");
    expect(await fs.readdir(local("names-copy", directoryName))).toEqual([nestedName]);
    await expectFile(`names-copy/${directoryName}/${nestedName}`, "nested bytes");
    socket.close();
  },
);

it.runIf(process.platform !== "win32")(
  "denies restricted remote copies of an alias whose canonical source is read-denied",
  async () => {
    const stateDir = tempDirs.make("openclaw-codex-remote-copy-");
    const mountDir = path.join(await fs.realpath(stateDir), "workspace");
    const local = (...parts: string[]) => path.join(mountDir, ...parts);
    await fs.mkdir(local("public"), { recursive: true });
    await fs.mkdir(local("private"), { recursive: true });
    await fs.writeFile(local("private/secret.txt"), "denied");
    await fs.writeFile(local("public/ok.txt"), "allowed");
    await fs.symlink(local("private"), local("public/aliasdir"));

    const runtime = {
      remoteWorkspaceDir: SANDBOX_MOUNT,
      remoteAgentWorkspaceDir: SANDBOX_MOUNT,
      runRemoteShellScript: async (command: SandboxBackendCommandParams) =>
        await runLocalShellScript(command, mountDir),
    };
    const runShell = (command: SandboxBackendCommandParams) =>
      runLocalShellScript(command, mountDir);
    const sandboxContext = createSandboxContext({
      workspaceDir: mountDir,
      agentWorkspaceDir: mountDir,
      workspaceAccess: "rw",
      runShellCommand: runShell,
    });
    const fsBridge = createRemoteShellSandboxFsBridge({
      sandbox: sandboxContext,
      runtime,
    });
    const socket = await openSandboxSocket({
      ...sandboxContext,
      fsBridge,
    });
    const policy = codexFsSandboxContext({
      entries: [
        { path: specialPath("root"), access: "read" },
        { path: specialPath("project_roots"), access: "write" },
        { path: { type: "path", path: "file:///workspace/private" }, access: "deny" },
      ],
    });
    const copy = (source: string, destination: string) =>
      rpc(socket, "fs/copy", {
        sourcePath: `file:///workspace/${source}`,
        destinationPath: `file:///workspace/${destination}`,
        sandbox: policy,
      });

    await expect(
      rpc(socket, "fs/readDirectory", { path: "file:///workspace/public", sandbox: policy }),
    ).resolves.toMatchObject({
      entries: expect.arrayContaining([{ fileName: "ok.txt", isDirectory: false, isFile: true }]),
    });
    await fs.mkdir(local("private/nested"));
    await fs.writeFile(local("private/nested/secret.txt"), "denied");
    await expect(
      rpc(socket, "fs/readDirectory", {
        path: "file:///workspace/public/aliasdir/nested",
        sandbox: policy,
      }),
    ).rejects.toThrow(
      /^Codex fs sandbox denied read access to \/workspace\/public\/aliasdir\/nested$/,
    );

    await expect(copy("public/ok.txt", "public/copied.txt")).resolves.toEqual({});
    await expect(fs.readFile(local("public/copied.txt"), "utf8")).resolves.toBe("allowed");

    let error: Error | undefined;
    try {
      await copy("public/aliasdir/secret.txt", "public/exfil.txt");
    } catch (caught) {
      error = caught as Error;
    }
    expect(error).toBeDefined();
    expect(error!.message).toContain("Codex fs sandbox denied read access");
    expect(error!.message).toContain("/workspace/public/aliasdir/secret.txt");
    expect(error!.message).not.toContain("/workspace/private");
    await expect(fs.stat(local("public/exfil.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    socket.close();
  },
);

it.runIf(process.platform !== "win32")(
  "preserves restricted recursive copies through a search-only ancestor",
  async () => {
    const stateDir = tempDirs.make("openclaw-codex-searchable-copy-");
    const mountDir = path.join(await fs.realpath(stateDir), "workspace");
    const local = (...parts: string[]) => path.join(mountDir, ...parts);
    await fs.mkdir(local("team/inbox"), { recursive: true });
    await fs.chmod(local("team"), 0o111);
    try {
      const runtime = {
        remoteWorkspaceDir: SANDBOX_MOUNT,
        remoteAgentWorkspaceDir: SANDBOX_MOUNT,
        runRemoteShellScript: async (command: SandboxBackendCommandParams) =>
          await runLocalShellScript(command, mountDir),
      };
      const runShell = (command: SandboxBackendCommandParams) =>
        runLocalShellScript(command, mountDir);
      const sandboxContext = createSandboxContext({
        workspaceDir: mountDir,
        agentWorkspaceDir: mountDir,
        workspaceAccess: "rw",
        runShellCommand: runShell,
      });
      const fsBridge = createRemoteShellSandboxFsBridge({
        sandbox: sandboxContext,
        runtime,
      });
      const socket = await openSandboxSocket({
        ...sandboxContext,
        fsBridge,
      });
      const policy = codexFsSandboxContext({
        entries: [
          { path: specialPath("root"), access: "read" },
          { path: specialPath("project_roots"), access: "write" },
        ],
      });
      await expect(
        rpc(socket, "fs/copy", {
          sourcePath: "file:///workspace/team/inbox",
          destinationPath: "file:///workspace/inbox-copy",
          recursive: true,
          sandbox: policy,
        }),
      ).resolves.toEqual({});
      await expect(fs.readdir(local("inbox-copy"))).resolves.toEqual([]);
      socket.close();
    } finally {
      await fs.chmod(local("team"), 0o755);
    }
  },
);

it.each([
  [
    "private.example: Host key verification failed.",
    "SSH host key verification failed. Verify the host fingerprint with the operator before updating known_hosts.",
  ],
  [
    'Load key "/private/key": invalid format\nPermission denied (publickey)',
    "SSH could not load the private key. Check the configured identity file and key format.",
  ],
  [
    "private.example: Permission denied (publickey)",
    "SSH authentication failed. Check the sandbox SSH identity and authorized keys.",
  ],
])("classifies SSH listing failures at the bridge: %s", async (message, help) => {
  const sandbox = createSandboxContext({});
  const fsBridge = createRemoteShellSandboxFsBridge({
    sandbox,
    runtime: {
      remoteWorkspaceDir: SANDBOX_MOUNT,
      remoteAgentWorkspaceDir: SANDBOX_MOUNT,
      runRemoteShellScript: async () => {
        throw new Error(message);
      },
    },
  });
  const socket = await openSandboxSocket({ ...sandbox, fsBridge });
  await expect(
    rpc(socket, "fs/readDirectory", {
      path: "file:///workspace/reports",
      sandbox: codexFsSandboxContext({ entries: [{ path: specialPath("root"), access: "read" }] }),
    }),
  ).rejects.toMatchObject({
    message: "Cannot list sandbox directory: /workspace/reports. " + help,
  });
  socket.close();
});

it("distinguishes a missing find utility from a missing directory through the bridge", async () => {
  const sandbox = createSandboxContext({});
  const fsBridge = createRemoteShellSandboxFsBridge({
    sandbox,
    runtime: {
      remoteWorkspaceDir: SANDBOX_MOUNT,
      remoteAgentWorkspaceDir: SANDBOX_MOUNT,
      runRemoteShellScript: async ({ script }) =>
        script.includes("openclaw-remote-directory-admission")
          ? {
              code: 0,
              stdout: Buffer.from("/workspace/reports\0/workspace/reports\0"),
              stderr: Buffer.alloc(0),
            }
          : { code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from("find: not found") },
    },
  });
  const socket = await openSandboxSocket({ ...sandbox, fsBridge });
  await expect(
    rpc(socket, "fs/readDirectory", {
      path: "file:///workspace/reports",
      sandbox: codexFsSandboxContext({ entries: [{ path: specialPath("root"), access: "read" }] }),
    }),
  ).rejects.toMatchObject({
    message:
      "Cannot list sandbox directory: /workspace/reports. The find utility is unavailable. Ask the operator to restore find in the sandbox image.",
  });
  socket.close();
});
