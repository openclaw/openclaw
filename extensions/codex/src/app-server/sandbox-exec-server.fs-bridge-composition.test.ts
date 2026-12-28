import { spawn, spawnSync } from "node:child_process";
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
import { SANDBOX_ADMITTED_DIRECTORY_SCRIPT } from "./sandbox-exec-server/session.js";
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
    );
}

function rewriteMountArgs(args: string[] | undefined, mountDir: string): string[] {
  return (args ?? []).map((arg) =>
    arg === SANDBOX_MOUNT || arg.startsWith(`${SANDBOX_MOUNT}/`)
      ? `${mountDir}${arg.slice(SANDBOX_MOUNT.length)}`
      : arg,
  );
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
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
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
    let enumerations = 0;
    const runShell = (command: SandboxBackendCommandParams) => {
      if (command.script === SANDBOX_ADMITTED_DIRECTORY_SCRIPT) {
        enumerations += 1;
      }
      return runLocalShellScript(command, mountDir);
    };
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
    // Exercise the shipped exec-server WebSocket method with synthetic entries.
    await mkdir("fixture/child");
    await writeLocal("fixture/child/note.txt", "fixture");
    await link("fixture", "fixture-alias");
    const listFixture = (sandbox: unknown) =>
      rpc(socket, "fs/readDirectory", {
        path: "file:///workspace/fixture-alias/child",
        sandbox,
      });
    await expect(listFixture(workspacePolicy)).resolves.toEqual({
      entries: [{ fileName: "note.txt", isFile: true, isDirectory: false }],
    });
    expect(enumerations).toBe(1);
    const deniedPolicy = codexFsSandboxContext({
      entries: [
        { path: specialPath("root"), access: "read" },
        { path: { type: "path", path: "file:///workspace/fixture/child" }, access: "deny" },
      ],
    });
    await expect(listFixture(deniedPolicy)).rejects.toMatchObject({
      code: -32603,
      message: expect.stringContaining("Codex fs sandbox denied read access"),
    });
    expect(enumerations).toBe(1);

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

    if (process.platform === "linux") {
      const raw = Buffer.concat([Buffer.from(mountDir + "/"), Buffer.from([255])]);
      const child = Buffer.concat([raw, Buffer.from("/child")]);
      await fs.mkdir(child, { recursive: true });
      await fs.writeFile(Buffer.concat([child, Buffer.from("/raw-only")]), "raw-only");
      await fs.symlink(raw, local("byte-alias"));
      await expect(
        rpc(socket, "fs/readDirectory", {
          path: "file:///workspace/byte-alias/child",
          sandbox: workspacePolicy,
        }),
      ).rejects.toThrow(
        /^Invalid UTF-8 directory identity: \/workspace\/byte-alias\/child\. Choose a directory with a valid UTF-8 name\.$/,
      );
      await fs.mkdir(local("\uFFFD/child"), { recursive: true });
      await fs.writeFile(local("\uFFFD/child/ok"), "ok");
      await link("\uFFFD", "unicode-alias");
      await expect(
        rpc(socket, "fs/readDirectory", {
          path: "file:///workspace/unicode-alias/child",
          sandbox: workspacePolicy,
        }),
      ).resolves.toEqual({ entries: [{ fileName: "ok", isFile: true, isDirectory: false }] });
    }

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
    const symlinkName = "zlink";
    const symlinkDirName = "zdir-link";
    await link(`names-source/${fileName}`, `names-source/${symlinkName}`);
    await link(`names-source/${directoryName}`, `names-source/${symlinkDirName}`);

    const listing = (await rpc(socket, "fs/readDirectory", {
      path: "file:///workspace/names-source",
      sandbox: workspacePolicy,
    })) as { entries: Array<{ fileName: string; isDirectory: boolean; isFile: boolean }> };
    expect.soft(listing.entries.toSorted((a, b) => a.fileName.localeCompare(b.fileName))).toEqual([
      { fileName: directoryName, isDirectory: true, isFile: false },
      { fileName, isDirectory: false, isFile: true },
      { fileName: symlinkDirName, isDirectory: false, isFile: false },
      { fileName: symlinkName, isDirectory: false, isFile: false },
    ]);
    await expect(
      rpc(socket, "fs/readDirectory", {
        path: "file:///workspace/names-source/zdir-link",
        sandbox: workspacePolicy,
      }),
    ).resolves.toEqual({ entries: [] });
    await expect(copy("names-copy-link", "names-source")).rejects.toThrow(
      "Cannot copy unsupported filesystem entry",
    );
    await fs.unlink(local("names-source", symlinkName));
    await fs.unlink(local("names-source", symlinkDirName));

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

it.runIf(process.platform === "linux")(
  "preserves trailing newlines in the cwd-anchored directory listing script",
  async () => {
    const root = tempDirs.make("openclaw-codex-listing-newline-");
    const dir = path.join(root, "trail\n");
    await fs.mkdir(dir, { recursive: true });
    const realDir = await fs.realpath(dir);
    await fs.writeFile(path.join(dir, "inner.txt"), "ok");
    const result = spawnSync(
      "sh",
      ["-c", SANDBOX_ADMITTED_DIRECTORY_SCRIPT, "sh", realDir, realDir],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("finner.txt\0");
  },
);

it.runIf(process.platform !== "win32")(
  "lists only the admitted directory and never opens a pipe",
  async () => {
    const root = tempDirs.make("openclaw-codex-listing-kind-");
    const pipe = path.join(root, "pipe");
    expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
    const list = (target: string, expected: string) =>
      spawnSync("sh", ["-c", SANDBOX_ADMITTED_DIRECTORY_SCRIPT, "sh", target, expected], {
        encoding: "utf8",
        timeout: 3000,
      });
    expect(list(pipe, pipe)).toMatchObject({ status: 0, stdout: "" });
    expect(list(root, pipe)).toMatchObject({ status: 1, stdout: "" });
  },
);
