import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createSandboxedReadTool, createSandboxedWriteTool } from "../agent-tools.read.js";
import { createCoreCodingTools } from "../core-coding-tools.js";
import { resolveSandboxFileMutationQueueKey } from "./file-mutation-identity.js";
import { createSandbox } from "./fs-bridge.test-helpers.js";
import {
  createRemoteShellSandboxFsBridge,
  type RemoteShellSandboxHandle,
} from "./remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "./remote-fs-bridge.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function expectFile(filePath: string, content: string) {
  await expect(fs.readFile(filePath, "utf8")).resolves.toBe(content);
}

function shellResult(stdout: string) {
  return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), code: 0 };
}

function createStatRuntime(
  workspaceDir: string,
  outputs: { hardlinks: (script: string) => string; stat: (script: string) => string },
): RemoteShellSandboxHandle {
  return {
    remoteWorkspaceDir: workspaceDir,
    remoteAgentWorkspaceDir: workspaceDir,
    runRemoteShellScript: async (command) => {
      if (command.script.includes('if [ -e "$1" ] || [ -L "$1" ]')) {
        return shellResult("1\n");
      }
      if (command.script.includes('readlink -n -f -- "$cursor"')) {
        return shellResult(`${workspaceDir}/note.txt\0${workspaceDir}\0`);
      }
      if (command.script.includes('"%F|%h"')) {
        return shellResult(`${outputs.hardlinks(command.script)}\n`);
      }
      if (command.script.includes('"%F|%s|%y"')) {
        return shellResult(`${outputs.stat(command.script)}\n`);
      }
      throw new Error(`unexpected remote script: ${command.script}`);
    },
  };
}

function createLocalRemoteRuntime(
  params: string | { remoteWorkspaceDir: string; remoteAgentWorkspaceDir: string },
) {
  const calls: Array<Parameters<RemoteShellSandboxHandle["runRemoteShellScript"]>[0]> = [];
  const roots =
    typeof params === "string"
      ? { remoteWorkspaceDir: params, remoteAgentWorkspaceDir: params }
      : params;
  const runtime: RemoteShellSandboxHandle = {
    ...roots,
    runRemoteShellScript: createLocalRemoteShellScriptRunner({
      onCommand: (command) => calls.push(command),
    }),
  };
  return { calls, runtime };
}

function createWorkspaceBridge(
  workspaceDir: string,
  runtime = createLocalRemoteRuntime(workspaceDir).runtime,
  overrides?: Parameters<typeof createSandbox>[0],
) {
  return createRemoteShellSandboxFsBridge({
    sandbox: createSandbox({
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      ...overrides,
    }),
    runtime,
  });
}

async function createFixture(remote = false, overrides?: Parameters<typeof createSandbox>[0]) {
  const root = tempDirs.make("remote-fs-");
  const workspaceDir = path.join(root, "host");
  const remoteDir = remote ? path.join(root, "remote 'workspace'") : workspaceDir;
  for (const dir of new Set([workspaceDir, remoteDir])) {
    await fs.mkdir(dir);
  }
  const { runtime, calls } = createLocalRemoteRuntime(remoteDir);
  const at = (name: string) => path.join(remoteDir, name);
  const put = async (name: string, data: string | Buffer) => {
    await fs.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.writeFile(at(name), data);
  };
  const contents = (name: string, data: string) => expectFile(at(name), data);
  return {
    root,
    workspaceDir,
    remoteDir,
    runtime,
    calls,
    at,
    put,
    contents,
    bridge: createWorkspaceBridge(workspaceDir, runtime, overrides),
  };
}

describe("remote pinned read sources", () => {
  it.runIf(process.platform !== "win32")(
    "protects OpenClaw ID keys through remote directory aliases",
    async () => {
      const { bridge, at, put, contents } = await createFixture(true);
      await put("openclaw-id/gateway-v2.key", "fixture");
      await put("openclaw-id/status.json", "ok");
      await fs.symlink("openclaw-id", at("alias"));
      const filePath = "alias/gateway-v2.key";
      await expect(bridge.readFile({ filePath })).rejects.toThrow(/OpenClaw ID identity key/);
      await expect(bridge.writeFile({ filePath, data: "changed" })).rejects.toThrow(
        /OpenClaw ID identity key/,
      );
      await expect(bridge.readDirectory!({ filePath: "alias" })).resolves.toEqual([
        { name: "status.json", isDirectory: false },
      ]);
      await expect(
        bridge.copySourceAdmission!.readDirectory({
          filePath: "openclaw-id",
          expectedPolicyPath: (
            await bridge.copySourceAdmission!.resolvePolicyPaths({
              filePath: "openclaw-id",
            })
          )[0],
        }),
      ).rejects.toThrow("protected entries are omitted");
      await contents("openclaw-id/gateway-v2.key", "fixture");
    },
  );
  it.runIf(process.platform !== "win32")(
    "keeps protected aliases outside workspace provenance",
    async () => {
      const workspaceDir = await fs.realpath(tempDirs.make("remote-protected-read-"));
      const protectedDir = path.join(workspaceDir, "protected");
      await fs.mkdir(protectedDir);
      await fs.writeFile(path.join(protectedDir, "USER.md"), "protected file");
      await fs.symlink(protectedDir, path.join(workspaceDir, "alias"), "dir");
      const { runtime } = createLocalRemoteRuntime(workspaceDir);
      const bridge = createWorkspaceBridge(workspaceDir, runtime, {
        readOnlyResourceMounts: [{ hostPath: protectedDir, containerPath: protectedDir }],
      });
      await expect(bridge.readFileWithSource!({ filePath: "alias/USER.md" })).resolves.toEqual({
        data: Buffer.from("protected file"),
        canonicalPath: path.join(protectedDir, "USER.md"),
      });
    },
  );

  it.runIf(process.platform !== "win32").each(["alias", "canonical-parent"] as const)(
    "pins read provenance across a swapped %s",
    async (swap) => {
      const { workspaceDir, at, put } = await createFixture();
      const original = at("original");
      const replacement = at("replacement");
      const alias = at("alias");
      await put("original/MEMORY.md", "original bytes");
      await put("replacement/MEMORY.md", "replacement bytes");
      await fs.symlink(original, alias, "dir");
      const runRemoteShellScript = createLocalRemoteShellScriptRunner();
      let swapped = false;
      const bridge = createWorkspaceBridge(workspaceDir, {
        remoteWorkspaceDir: workspaceDir,
        remoteAgentWorkspaceDir: workspaceDir,
        async runRemoteShellScript(command) {
          if (command.args?.[0] === "read" && !swapped) {
            swapped = true;
            if (swap === "alias") {
              await fs.unlink(alias);
              await fs.symlink(replacement, alias, "dir");
            } else {
              await fs.rename(original, path.join(workspaceDir, "moved-original"));
              await fs.symlink(replacement, original, "dir");
            }
          }
          return runRemoteShellScript(command);
        },
      });
      if (!bridge.readFileWithSource) {
        throw new Error("The remote bridge must preserve read provenance.");
      }
      const read = bridge.readFileWithSource({ filePath: "alias/MEMORY.md", maxBytes: 100 });
      if (swap === "alias") {
        await expect(read).resolves.toEqual({
          data: Buffer.from("original bytes"),
          canonicalPath: path.join(original, "MEMORY.md"),
          workspaceRelativePath: "original/MEMORY.md",
        });
      } else {
        await expect(read).rejects.toThrow(/not a directory|symbolic links|too many levels|ELOOP/i);
      }
      expect(swapped).toBe(true);
    },
  );
});

describe.runIf(process.platform !== "win32")("remote helper failures", () => {
  async function createVanishingRootFixture(operation: "read" | "mkdirp") {
    const fixture = await createFixture();
    await fixture.put("note.txt", "content");
    const bridge = createWorkspaceBridge(fixture.workspaceDir, {
      ...fixture.runtime,
      async runRemoteShellScript(command) {
        if (command.args?.[0] === operation) {
          await fs.rm(fixture.remoteDir, { recursive: true });
        }
        return fixture.runtime.runRemoteShellScript(command);
      },
    });
    return { ...fixture, bridge };
  }

  it("reports not found when the mount root disappears before a read", async () => {
    const { bridge, at } = await createVanishingRootFixture("read");
    await expect(bridge.readFile({ filePath: "note.txt" })).rejects.toMatchObject({
      code: "ENOENT",
      message: `Sandbox file not found: ${at("note.txt")}`,
    });
  });

  it("reports a failed read without the helper traceback", async () => {
    const { bridge, put, at } = await createFixture();
    await put("note.txt", "content");
    await fs.link(at("note.txt"), at("linked.txt"));
    await expect(bridge.readFile({ filePath: "note.txt" })).rejects.toMatchObject({
      message:
        "Sandbox read failed (1): PermissionError: [Errno 1] hardlinked file is not allowed: 'note.txt'",
    });
  });

  it("bounds oversized errors while keeping both ends", async () => {
    const { workspaceDir, runtime, put } = await createFixture();
    await put("note.txt", "content");
    const bridge = createWorkspaceBridge(workspaceDir, {
      ...runtime,
      async runRemoteShellScript(command) {
        return command.args?.[0] === "read"
          ? {
              stdout: Buffer.alloc(0),
              stderr: Buffer.from(`first reason\n${"x".repeat(5_000)}\nconnection lost\n`),
              code: 255,
            }
          : runtime.runRemoteShellScript(command);
      },
    });
    const error = await bridge
      .readFile({ filePath: "note.txt" })
      .catch((caught: unknown) => caught);
    const prefix = "Error: Sandbox read failed (255): ";
    const message = String(error);
    expect(message.startsWith(`${prefix}first reason\n`)).toBe(true);
    expect(message.endsWith("\nconnection lost")).toBe(true);
    expect(message.slice(prefix.length)).toHaveLength(2_000);
  });

  it("reports a failed mutation without the helper traceback", async () => {
    const { bridge, remoteDir } = await createVanishingRootFixture("mkdirp");
    await expect(bridge.mkdirp({ filePath: "nested" })).rejects.toMatchObject({
      message: `mkdirp failed (1): FileNotFoundError: [Errno 2] No such file or directory: '${remoteDir}'`,
    });
  });
});

describe("remote sandbox fs bridge", () => {
  it.runIf(process.platform === "linux")(
    "streams file copies with the pinned mutation helper",
    async () => {
      const fixture = await createFixture();
      await fixture.put("source.txt", "streamed");
      const copyFile = fixture.bridge.copyFile?.bind(fixture.bridge);
      expect(copyFile).toBeTypeOf("function");
      await copyFile!({
        sourcePath: "source.txt",
        destinationPath: "nested/copy.txt",
      });
      await fixture.contents("nested/copy.txt", "streamed");
      expect(fixture.calls.some((call) => call.args?.[0] === "copy")).toBe(true);
    },
  );

  it.runIf(process.platform === "linux")(
    "rejects copyFile sources that changed after authorization",
    async () => {
      const fixture = await createFixture();
      await fixture.put("real/from.txt", "admitted");
      await fixture.put("other.txt", "other");
      await fs.symlink("real", fixture.at("aliasdir"));
      await fs.symlink("real/from.txt", fixture.at("alias-leaf.txt"));
      const admitted = path.join(fixture.workspaceDir, "real/from.txt");
      const copyFile = fixture.bridge.copyFile?.bind(fixture.bridge);
      expect(copyFile).toBeTypeOf("function");
      await expect(
        copyFile!({
          sourcePath: "aliasdir/from.txt",
          destinationPath: "copy.txt",
          expectedPolicyPath: path.join(fixture.workspaceDir, "other.txt"),
        }),
      ).rejects.toThrow("changed after authorization");
      await expect(
        copyFile!({
          sourcePath: "alias-leaf.txt",
          destinationPath: "leaf-copy.txt",
          expectedPolicyPath: path.join(fixture.workspaceDir, "alias-leaf.txt"),
        }),
      ).rejects.toThrow();
      fixture.calls.splice(0);
      await expect(
        copyFile!({
          sourcePath: "aliasdir/from.txt",
          destinationPath: "copy.txt",
          expectedPolicyPath: admitted,
        }),
      ).resolves.toBeUndefined();
      await fixture.contents("copy.txt", "admitted");
      const copyCall = fixture.calls.find((call) => call.args?.[0] === "copy");
      expect(copyCall?.args?.[1]).toBe(await fs.realpath(fixture.workspaceDir));
      expect(copyCall?.args?.[2]).toBe("real");
      expect(copyCall?.args?.[3]).toBe("from.txt");
      await expect(
        fixture.bridge.readFile({
          filePath: "real/from.txt",
          expectedPolicyPath: path.join(fixture.workspaceDir, "other.txt"),
        }),
      ).rejects.toThrow("changed after authorization");
      await expect(
        fixture.bridge.readFile({ filePath: "real/from.txt", expectedPolicyPath: admitted }),
      ).resolves.toEqual(Buffer.from("admitted"));
      await expect(
        fixture.bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "." }),
      ).resolves.toEqual([fixture.workspaceDir]);
      await expect(
        fixture.bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "aliasdir" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "real")]);
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: `${fixture.workspaceDir}/`,
          expectedPolicyPath: fixture.workspaceDir,
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "real", isDirectory: true, isFile: false }),
        ]),
      );
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: "real",
          expectedPolicyPath: path.join(fixture.workspaceDir, "other"),
        }),
      ).rejects.toThrow("changed after authorization");
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: "real",
          expectedPolicyPath: path.join(fixture.workspaceDir, "real"),
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "from.txt", isDirectory: false, isFile: true }),
        ]),
      );
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: "aliasdir",
          expectedPolicyPath: path.join(fixture.workspaceDir, "real"),
        }),
      ).resolves.toEqual([]);
      const trailingAliasPath = `${fixture.workspaceDir}/aliasdir/`;
      await expect(
        fixture.bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: trailingAliasPath }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "real")]);
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: trailingAliasPath,
          expectedPolicyPath: path.join(fixture.workspaceDir, "real"),
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "from.txt", isDirectory: false, isFile: true }),
        ]),
      );
      await fixture.put("a/b/notes.txt", "normalized");
      await expect(
        fixture.bridge.copySourceAdmission!.readDirectory({
          filePath: `${fixture.workspaceDir}/a\\b`,
          expectedPolicyPath: path.join(fixture.workspaceDir, "a/b"),
        }),
      ).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "notes.txt", isDirectory: false, isFile: true }),
        ]),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "rejects a directory listing whose parent changed after authorization",
    async () => {
      const fixture = await createFixture();
      await fixture.put("realA/sub/a.txt", "A");
      await fixture.put("realB/sub/b.txt", "B");
      const alias = fixture.at("aliasparent");
      await fs.symlink("realA", alias);
      const original = fixture.runtime.runRemoteShellScript.bind(fixture.runtime);
      let swapped = false;
      const runtime = {
        ...fixture.runtime,
        async runRemoteShellScript(command: Parameters<typeof original>[0]) {
          const result = await original(command);
          if (!swapped && command.script.includes('readlink -n -f -- "$cursor"')) {
            swapped = true;
            await fs.unlink(alias);
            await fs.symlink("realB", alias);
          }
          return result;
        },
      };
      const bridge = createWorkspaceBridge(fixture.workspaceDir, runtime);
      await expect(
        bridge.copySourceAdmission!.readDirectory({
          filePath: "aliasparent/sub",
          expectedPolicyPath: path.join(fixture.workspaceDir, "realA/sub"),
        }),
      ).rejects.toThrow("changed after authorization");
    },
  );

  it.runIf(process.platform === "linux")(
    "lists an admitted directory through a search-only ancestor",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const team = fixture.at("team");
      await fs.chmod(team, 0o111);
      try {
        const [expectedPolicyPath] = await fixture.bridge.copySourceAdmission!.resolvePolicyPaths({
          filePath: "team/inbox",
        });
        await expect(
          fixture.bridge.copySourceAdmission!.readDirectory({
            filePath: "team/inbox",
            expectedPolicyPath,
          }),
        ).resolves.toEqual([{ name: "note.txt", isDirectory: false, isFile: true }]);
      } finally {
        await fs.chmod(team, 0o755);
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "includes the physical directory behind a symlinked workspace ancestor",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const link = path.join(fixture.root, "linked-parent");
      await fs.symlink(path.dirname(fixture.workspaceDir), link);
      const configured = path.join(link, path.basename(fixture.workspaceDir));
      const runtime = createLocalRemoteRuntime({
        remoteWorkspaceDir: configured,
        remoteAgentWorkspaceDir: configured,
      }).runtime;
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: fixture.workspaceDir,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      const listing = await bridge.prepareDirectoryListing!({ filePath: "team/inbox" });
      expect(listing.policyPaths[0]).toBe(path.join(configured, "team/inbox"));
      expect(listing.policyPaths).toContain(await fs.realpath(fixture.at("team/inbox")));
    },
  );

  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
    "separates the permission reason from misleading directory names",
    async () => {
      const fixture = await createFixture();
      const parent = fixture.at("not found");
      await fs.mkdir(path.join(parent, "child"), { recursive: true });
      await fs.chmod(parent, 0);
      try {
        await expect(
          createWorkspaceBridge(fixture.workspaceDir).prepareDirectoryListing!({
            filePath: "not found/child",
          }),
        ).rejects.toMatchObject({ code: "EACCES", message: "EACCES" });
      } finally {
        await fs.chmod(parent, 0o755);
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "lists across exposed remote mounts without widening copy admission",
    async () => {
      const fixture = await createFixture();
      const other = path.join(fixture.root, "other");
      await fs.mkdir(path.join(other, "reports"), { recursive: true });
      await fs.writeFile(path.join(other, "reports", "note"), "ok");
      await fs.symlink(other, fixture.at("shared"));
      const { runtime } = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: other,
      });
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: other,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      const filePath = fixture.at("shared/reports");
      const listing = await bridge.prepareDirectoryListing!({ filePath });
      expect(listing.policyPaths[0]).toBe(path.join(other, "reports"));
      await expect(listing.readEntries()).resolves.toEqual([
        { name: "note", isDirectory: false, isFile: true },
      ]);
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath, recursive: true }),
      ).rejects.toThrow("escapes allowed mounts");
      await fs.symlink(fixture.root, fixture.at("outside"));
      await expect(
        bridge.prepareDirectoryListing!({ filePath: fixture.at("outside") }),
      ).rejects.toThrow();
    },
  );

  it.runIf(process.platform === "linux")(
    "returns policy paths for overlapping remote mounts",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const runtime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentRoot,
      }).runtime;
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await fixture.put("team/openclaw-id/note.txt", "ok");
      await fs.symlink("team", path.join(fixture.workspaceDir, "alias-team"));
      const listing = await bridge.prepareDirectoryListing!({
        filePath: path.join(agentRoot, "alias-team/openclaw-id"),
      });

      expect(listing.policyPaths).toEqual([
        path.join(agentRoot, "team/openclaw-id"),
        path.join(fixture.workspaceDir, "team/openclaw-id"),
      ]);
      await fixture.put("team/openclaw-id/gateway.key", "protected");
      await expect(listing.readEntries()).resolves.toEqual([
        { name: "note.txt", isFile: true, isDirectory: false },
      ]);
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "team/inbox" }),
      ).resolves.toEqual(
        expect.arrayContaining([
          path.join(fixture.workspaceDir, "team/inbox"),
          path.join(agentRoot, "team/inbox"),
        ]),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "fails closed when a remote mount root cannot be resolved",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const original = fixture.runtime.runRemoteShellScript.bind(fixture.runtime);
      const runtime = {
        ...fixture.runtime,
        remoteAgentWorkspaceDir: agentRoot,
        async runRemoteShellScript(command: Parameters<typeof original>[0]) {
          if (command.args?.includes(agentRoot)) {
            throw new Error("remote mount lookup failed");
          }
          return await original(command);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "team/inbox" }),
      ).rejects.toThrow("remote mount lookup failed");
    },
  );

  it.runIf(process.platform === "linux")(
    "finds bind-mounted aliases with distinct canonical paths",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const fakeBin = path.join(fixture.root, "fake-bin");
      await fs.mkdir(fakeBin);
      const fakeReadlink = path.join(fakeBin, "readlink");
      await fs.writeFile(
        fakeReadlink,
        [
          "#!/bin/sh",
          `prefix=${JSON.stringify(fixture.workspaceDir)}`,
          `replacement=${JSON.stringify(agentRoot)}`,
          'out=$(/usr/bin/readlink "$@") || exit $?',
          'case "$out" in',
          '  "$prefix"*) printf "%s" "$replacement"; printf "%s" "${out#"$prefix"}";;',
          '  *) printf "%s" "$out";;',
          "esac",
        ].join("\n"),
      );
      await fs.chmod(fakeReadlink, 0o755);
      const originalRuntime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentRoot,
      }).runtime;
      const originalRun = originalRuntime.runRemoteShellScript.bind(originalRuntime);
      const runtime = {
        ...originalRuntime,
        async runRemoteShellScript(command: Parameters<typeof originalRun>[0]) {
          const nextCommand = command.script.includes("openclaw-remote-copy-admission")
            ? {
                ...command,
                script: `PATH=${JSON.stringify(fakeBin)}:$PATH\n${command.script}`,
              }
            : command;
          return await originalRun(nextCommand);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "team/inbox" }),
      ).resolves.toEqual(
        expect.arrayContaining([
          path.join(fixture.workspaceDir, "team/inbox"),
          path.join(agentRoot, "team/inbox"),
        ]),
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "rejects remote copy paths that are not representable as UTF-8",
    async () => {
      const fixture = await createFixture();
      const badDirName = Buffer.concat([Buffer.from("bad-dir-"), Buffer.from([0xff])]);
      const badDirPath = Buffer.concat([Buffer.from(`${fixture.workspaceDir}/`), badDirName]);
      await fs.mkdir(badDirPath, { recursive: true });
      await fs.writeFile(Buffer.concat([badDirPath, Buffer.from("/child.txt")]), "x");
      await fs.symlink(badDirName, path.join(fixture.workspaceDir, "linkdir"));
      await expect(async () => {
        const paths = fixture.bridge.copySourceAdmission?.resolvePolicyPaths({
          filePath: "linkdir/child.txt",
        });
        if (!paths) {
          throw new Error("remote bridge must provide copySourceAdmission.resolvePolicyPaths");
        }
        await paths;
      }).rejects.toThrow("not valid UTF-8");
      await expect(async () => {
        const copy = fixture.bridge.copyFile?.({
          sourcePath: "linkdir/child.txt",
          destinationPath: "destination.txt",
          mkdir: true,
          expectedPolicyPath: path.join(fixture.workspaceDir, "linkdir/child.txt"),
        });
        if (!copy) {
          throw new Error("remote bridge must provide copyFile");
        }
        await copy;
      }).rejects.toThrow("Sandbox path canonicalization failed");
    },
  );

  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
    "skips excluded guest directories before marker lookup while keeping eligible errors",
    async () => {
      const fixture = await createFixture();
      await fixture.put("listing/readme.txt", "ok");
      const dir = fixture.at("listing");
      const hooks = fixture.at("listing/hooks");
      await fs.mkdir(hooks, { mode: 0 });
      const list = (preserveNames: string[]) =>
        createRemoteShellSandboxFsBridge({
          sandbox: createSandbox({
            workspaceDir: fixture.workspaceDir,
            agentWorkspaceDir: fixture.workspaceDir,
          }),
          runtime: fixture.runtime,
          mirrorListing: { excludedNames: ["hooks"], trimNames: true, preserveNames },
        }).copySourceAdmission!.readDirectory({ filePath: "listing", expectedPolicyPath: dir });
      try {
        await expect(list([])).resolves.toEqual([
          { name: "readme.txt", isDirectory: false, isFile: true },
        ]);
        await expect(list(["hooks"])).rejects.toThrow("not readable");
      } finally {
        await fs.chmod(hooks, 0o700);
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "preserves literal sibling paths in pinned mirror listings",
    async () => {
      const fixture = await createFixture();
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: fixture.workspaceDir,
        }),
        runtime: fixture.runtime,
        mirrorListing: true,
      });
      const siblings = ["reports", "reports ", " reports", "archive\\2026", "archive/2026"];
      for (const [index, dir] of siblings.entries()) {
        await fixture.put(dir + "/" + index + ".txt", "published");
      }
      for (const [index, dir] of siblings.entries()) {
        const filePath = fixture.at(dir);
        await expect(
          bridge.copySourceAdmission!.readDirectory({ filePath, expectedPolicyPath: filePath }),
        ).resolves.toEqual([{ name: index + ".txt", isFile: true, isDirectory: false }]);
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "uses publisher whitespace in pinned mirror listings",
    async () => {
      const fixture = await createFixture();
      await fixture.put("listing/\u0085hooks", "published");
      await fixture.put("listing/\uFEFFhooks", "excluded");
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: fixture.workspaceDir,
        }),
        runtime: fixture.runtime,
        mirrorListing: { excludedNames: ["hooks"], trimNames: true, preserveNames: [] },
      });
      await expect(
        bridge.copySourceAdmission!.readDirectory({
          filePath: "listing",
          expectedPolicyPath: fixture.at("listing"),
        }),
      ).resolves.toEqual([{ name: "\u0085hooks", isDirectory: false, isFile: true }]);
    },
  );

  it.runIf(process.platform === "linux")(
    "checks mirror entry eligibility before decoding pinned guest names",
    async () => {
      const fixture = await createFixture();
      const dir = fixture.at("listing");
      await fixture.put("listing/good.txt", "ok");
      const invalid = (name: string) =>
        Buffer.concat([Buffer.from(path.join(dir, name)), Buffer.from([0xff])]);
      await fs.symlink("good.txt", invalid("link-"));
      const stage = invalid("stage-");
      await fs.mkdir(Buffer.concat([stage, Buffer.from("/.openclaw-mirror-owner")]), {
        recursive: true,
      });
      await fs.writeFile(Buffer.concat([stage, Buffer.from("/.openclaw-mirror-owner/.git")]), "");
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: fixture.workspaceDir,
        }),
        runtime: fixture.runtime,
        mirrorListing: true,
      });
      const list = () =>
        bridge.copySourceAdmission!.readDirectory({ filePath: "listing", expectedPolicyPath: dir });
      await expect(list()).resolves.toEqual([
        { name: "good.txt", isFile: true, isDirectory: false },
      ]);
      await fs.writeFile(invalid("regular-"), "x");
      await expect(list()).rejects.toThrow("cannot be represented losslessly as UTF-8");
    },
  );

  it.runIf(process.platform === "linux")(
    "rejects admitted listings that contain names not round-trippable as UTF-8",
    async () => {
      const fixture = await createFixture();
      const listingDir = path.join(fixture.workspaceDir, "listing");
      await fs.mkdir(listingDir, { recursive: true });
      await fs.writeFile(
        Buffer.concat([Buffer.from(`${listingDir}/bad-`), Buffer.from([0xff])]),
        "x",
      );
      await fs.writeFile(path.join(listingDir, "good.txt"), "ok");
      const admission = fixture.bridge.copySourceAdmission;
      if (!admission) {
        throw new Error("remote bridge must provide copySourceAdmission");
      }
      const ordinaryEntries = await fixture.bridge.readDirectory!({ filePath: "listing" });
      expect(ordinaryEntries).toHaveLength(2);
      expect(ordinaryEntries).toEqual(
        expect.arrayContaining([{ name: "good.txt", isDirectory: false }]),
      );
      expect(ordinaryEntries.some((entry) => entry.name.startsWith("bad-"))).toBe(true);
      await expect(
        admission.readDirectory({
          filePath: "listing",
          expectedPolicyPath: path.join(fixture.workspaceDir, "listing"),
        }),
      ).rejects.toThrow(
        /^Cannot copy sandbox directory listing: entry name cannot be represented losslessly as UTF-8\. Choose another source or ask the operator to rename the entry\.$/,
      );
    },
  );

  it.runIf(process.platform === "linux")(
    "preserves the missing policy path for a trailing-slash remote source",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const missingPath = `${path.join(fixture.workspaceDir, "reports", "missing")}/`;
      await expect(
        fixture.bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: missingPath }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports", "missing")]);
    },
  );

  it.runIf(process.platform === "linux")(
    "preserves policy paths for missing remote copy ancestors",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const runtime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentHost,
      }).runtime;
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/missing/leaf.txt" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports/missing/leaf.txt")]);
    },
  );

  it.runIf(process.platform === "linux")(
    "resolves remote copy admission in one backend call",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      await expect(
        fixture.bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/note.txt" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports", "note.txt")]);
      expect(fixture.calls).toHaveLength(1);
    },
  );

  it.runIf(process.platform === "linux")(
    "skips confirmed-absent alternate remote mount roots",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(path.join(agentHost, ".agents", "skills", "demo"), { recursive: true });
      await fs.writeFile(path.join(agentHost, ".agents", "skills", "demo", "SKILL.md"), "skill");
      const runtime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentHost,
      }).runtime;
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/note.txt" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports/note.txt")]);
    },
  );

  it
    .runIf(process.platform === "linux")
    .each(["separate", "overlap", "symlink", "guest-alias"] as const)(
    "checks inaccessible %s agent roots during listing",
    async (layout) => {
      const fixture = await createFixture();
      await fixture.put("reports/note", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      if (layout === "symlink") {
        await fs.symlink(fixture.workspaceDir, agentHost);
      } else {
        await fs.mkdir(agentHost);
      }
      const agent = layout === "overlap" ? fixture.root : path.join(fixture.root, "agent-remote");
      if (layout === "guest-alias") {
        await fs.symlink(fixture.workspaceDir, agent);
      }
      if (layout === "separate") {
        await fs.mkdir(agent);
      }
      const { runtime } = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agent,
      });
      const original = runtime.runRemoteShellScript;
      runtime.runRemoteShellScript = async (command) =>
        original({
          ...command,
          script: `stat() { if [ "$4" = "${agent}" ]; then echo "Permission denied" >&2; return 1; fi; command stat "$@"; }\n${command.script}`,
        });
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      const listing = bridge.prepareDirectoryListing!({ filePath: "reports" });
      if (layout === "separate") {
        await expect((await listing).readEntries()).resolves.toEqual([
          { name: "note", isFile: true, isDirectory: false },
        ]);
      } else {
        await expect(listing).rejects.toThrow("could not verify");
      }
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports", recursive: true }),
      ).rejects.toThrow("could not verify");
    },
  );

  it.runIf(process.platform === "linux")(
    "ignores inaccessible unrelated remote mount roots",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(path.join(agentHost, ".agents", "skills", "demo"), { recursive: true });
      await fs.writeFile(path.join(agentHost, ".agents", "skills", "demo", "SKILL.md"), "skill");
      const fakeBin = path.join(fixture.root, "fake-bin");
      await fs.mkdir(fakeBin);
      const fakeStat = path.join(fakeBin, "stat");
      await fs.writeFile(
        fakeStat,
        [
          "#!/bin/sh",
          'case "$4" in',
          '  *"/.agents/skills") printf "stat: cannot statx %s: Permission denied\\n" "$4" >&2; exit 1 ;;',
          "esac",
          'exec /usr/bin/stat "$@"',
        ].join("\n"),
      );
      await fs.chmod(fakeStat, 0o755);
      const runtimeBase = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentHost,
      }).runtime;
      const originalRun = runtimeBase.runRemoteShellScript.bind(runtimeBase);
      const runtime = {
        ...runtimeBase,
        async runRemoteShellScript(command: Parameters<typeof originalRun>[0]) {
          const nextCommand = command.script.includes("openclaw-remote-copy-admission")
            ? {
                ...command,
                script: `PATH=${JSON.stringify(fakeBin)}:$PATH\n${command.script}`,
              }
            : command;
          return await originalRun(nextCommand);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/note.txt" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports", "note.txt")]);
    },
  );

  it.runIf(process.platform === "linux")(
    "applies effective mount precedence to the complete remote copy path",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const unrelated = path.join(fixture.root, "unrelated");
      await fs.mkdir(unrelated);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const shadowContainerPath = path.join(agentRoot, "reports", "note.txt");
      const originalRuntime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentRoot,
      }).runtime;
      const originalRun = originalRuntime.runRemoteShellScript.bind(originalRuntime);
      const unrelatedStat = await fs.stat(unrelated, { bigint: true });
      const unrelatedIdentity = `${unrelatedStat.dev}:${unrelatedStat.ino}`;
      const fakeBin = path.join(fixture.root, "fake-bin");
      await fs.mkdir(fakeBin);
      const fakeStat = path.join(fakeBin, "stat");
      await fs.writeFile(
        fakeStat,
        [
          "#!/bin/sh",
          'if [ "$4" = ' +
            JSON.stringify(shadowContainerPath) +
            ' ]; then printf "' +
            unrelatedIdentity +
            '\\n"; exit 0; fi',
          'exec /usr/bin/stat "$@"',
        ].join("\n"),
      );
      await fs.chmod(fakeStat, 0o755);
      const runtime = {
        ...originalRuntime,
        async runRemoteShellScript(command: Parameters<typeof originalRun>[0]) {
          const nextCommand = command.script.includes("openclaw-remote-copy-admission")
            ? { ...command, script: `PATH=${JSON.stringify(fakeBin)}:$PATH\n${command.script}` }
            : command;
          return await originalRun(nextCommand);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
          readOnlyResourceMounts: [{ hostPath: unrelated, containerPath: shadowContainerPath }],
        }),
        runtime,
      });
      await expect(
        bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/note.txt" }),
      ).resolves.toEqual([path.join(fixture.workspaceDir, "reports/note.txt")]);
    },
  );

  it.runIf(process.platform === "linux")(
    "fails closed when an alternate remote path probe is indeterminate",
    async () => {
      const fixture = await createFixture();
      await fixture.put("reports/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const candidatePath = path.join(agentRoot, "reports", "note.txt");
      const fakeBin = path.join(fixture.root, "fake-bin");
      await fs.mkdir(fakeBin);
      const fakeStat = path.join(fakeBin, "stat");
      await fs.writeFile(
        fakeStat,
        [
          "#!/bin/sh",
          'if [ "$4" = ' +
            JSON.stringify(candidatePath) +
            ' ]; then printf "stat: cannot statx %s: Permission denied\\n" "$4" >&2; exit 1; fi',
          'exec /usr/bin/stat "$@"',
        ].join("\n"),
      );
      await fs.chmod(fakeStat, 0o755);
      const runtimeBase = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentRoot,
      }).runtime;
      const originalRun = runtimeBase.runRemoteShellScript.bind(runtimeBase);
      const runtime = {
        ...runtimeBase,
        async runRemoteShellScript(command: Parameters<typeof originalRun>[0]) {
          const nextCommand = command.script.includes("openclaw-remote-copy-admission")
            ? {
                ...command,
                script: `PATH=${JSON.stringify(fakeBin)}:$PATH\n${command.script}`,
              }
            : command;
          return await originalRun(nextCommand);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      let error: Error | undefined;
      try {
        await bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "reports/note.txt" });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }
      expect(error?.message).toContain("could not verify source access");
      expect(error?.message).toContain("reports/note.txt");
      expect(error?.message).not.toContain("Permission denied");
    },
  );

  it.runIf(process.platform === "linux")(
    "fails closed when a remote mount identity probe fails",
    async () => {
      const fixture = await createFixture();
      await fixture.put("team/inbox/note.txt", "ok");
      const agentHost = path.join(fixture.root, "agent-host");
      await fs.mkdir(agentHost);
      const agentRoot = path.join(fixture.root, "agent-root");
      await fs.symlink(fixture.workspaceDir, agentRoot);
      const fakeBin = path.join(fixture.root, "fake-bin");
      await fs.mkdir(fakeBin);
      const fakeStat = path.join(fakeBin, "stat");
      await fs.writeFile(
        fakeStat,
        [
          "#!/bin/sh",
          'printf "stat: cannot statx %s: Permission denied\\n" "$4" >&2',
          "exit 1",
        ].join("\n"),
      );
      await fs.chmod(fakeStat, 0o755);
      const originalRuntime = createLocalRemoteRuntime({
        remoteWorkspaceDir: fixture.workspaceDir,
        remoteAgentWorkspaceDir: agentRoot,
      }).runtime;
      const originalRun = originalRuntime.runRemoteShellScript.bind(originalRuntime);
      const runtime = {
        ...originalRuntime,
        async runRemoteShellScript(command: Parameters<typeof originalRun>[0]) {
          const nextCommand = command.script.includes("openclaw-remote-copy-admission")
            ? {
                ...command,
                script: `PATH=${JSON.stringify(fakeBin)}:$PATH\n${command.script}`,
              }
            : command;
          return await originalRun(nextCommand);
        },
      };
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandbox({
          workspaceDir: fixture.workspaceDir,
          agentWorkspaceDir: agentHost,
          workspaceAccess: "rw",
        }),
        runtime,
      });
      let error: Error | undefined;
      try {
        await bridge.copySourceAdmission!.resolvePolicyPaths({ filePath: "team/inbox" });
      } catch (caught) {
        error = caught instanceof Error ? caught : new Error(String(caught));
      }
      expect(error?.message).toContain("could not verify source access");
      expect(error?.message).toContain("team/inbox");
      expect(error?.message).not.toContain("Permission denied");
    },
  );

  it.runIf(process.platform === "linux")(
    "sanitizes admitted directory listing failures",
    async () => {
      const fixture = await createFixture();
      await fixture.put("real/file.txt", "ok");
      const original = fixture.runtime.runRemoteShellScript.bind(fixture.runtime);
      const runtime = {
        ...fixture.runtime,
        async runRemoteShellScript(command: Parameters<typeof original>[0]) {
          if (command.script.includes("openclaw-admitted-directory-listing")) {
            return {
              stdout: Buffer.alloc(0),
              stderr: Buffer.from("Traceback (most recent call last): PermissionError"),
              code: 127,
            };
          }
          return await original(command);
        },
      };
      const bridge = createWorkspaceBridge(fixture.workspaceDir, runtime);
      let error: Error | undefined;
      try {
        await bridge.copySourceAdmission!.readDirectory({
          filePath: "real",
          expectedPolicyPath: path.join(fixture.workspaceDir, "real"),
        });
      } catch (caught) {
        error = caught as Error;
      }
      expect(error?.message).toContain("Cannot copy sandbox directory");
      expect(error?.message).toContain("interpreter is missing");
      expect(error?.message).not.toContain("Traceback");
    },
  );

  it.each([false, true])("resolves equal-root ownership (protected=%s)", (protectedRoot) => {
    const workspaceDir = path.resolve("mapping-workspace");
    const agentWorkspaceDir = path.resolve("mapping-agent");
    const resourceRoot = path.resolve("mapping-resource");
    const bridge = createRemoteShellSandboxFsBridge({
      sandbox: createSandbox({
        workspaceDir,
        agentWorkspaceDir,
        workspaceAccess: "ro",
        readOnlyResourceMounts: protectedRoot
          ? [{ hostPath: resourceRoot, containerPath: "/runtime" }]
          : [],
      }),
      runtime: {
        remoteWorkspaceDir: "/runtime",
        remoteAgentWorkspaceDir: "/runtime",
        runRemoteShellScript: async () => {
          throw new Error("Path projection must not execute transport");
        },
      },
    });
    expect(bridge.pathMappings?.filter((mount) => mount.containerRoot === "/runtime")).toEqual([
      { hostRoot: protectedRoot ? resourceRoot : agentWorkspaceDir, containerRoot: "/runtime" },
    ]);
    expect(bridge.resolvePath({ filePath: "/runtime/note.txt" })).toEqual({
      containerPath: "/runtime/note.txt",
      relativePath: protectedRoot ? "note.txt" : "/runtime/note.txt",
    });
  });

  it.runIf(process.platform === "linux")(
    "reads a remote-only agent root but denies ls",
    async () => {
      const {
        root,
        workspaceDir,
        remoteDir: remoteWorkspaceDir,
        runtime,
        calls,
      } = await createFixture(true);
      const agentWorkspaceDir = path.join(root, "local-agent");
      const remoteAgentWorkspaceDir = path.join(root, "remote-agent");
      await fs.mkdir(remoteAgentWorkspaceDir);
      await fs.writeFile(path.join(remoteAgentWorkspaceDir, "note.txt"), "REMOTE_AGENT_MARKER");
      runtime.remoteAgentWorkspaceDir = remoteAgentWorkspaceDir;
      const sandbox = createSandbox({
        workspaceDir,
        agentWorkspaceDir,
        workspaceAccess: "ro",
        containerWorkdir: remoteWorkspaceDir,
      });
      const bridge = createRemoteShellSandboxFsBridge({ sandbox, runtime });
      sandbox.fsBridge = bridge;
      const tools = createCoreCodingTools({
        codingRoot: workspaceDir,
        containmentRoot: workspaceDir,
        includeBaseCodingTools: true,
        shellTools: "disabled",
        workspaceOnly: true,
        readOnly: false,
        sandbox,
        applyPatchEnabled: false,
        applyPatchWorkspaceOnly: true,
        execDefaults: {},
        processDefaults: {},
      });
      const target = path.join(remoteAgentWorkspaceDir, "note.txt");
      expect(bridge.resolvePath({ filePath: target }).hostPath).toBeUndefined();
      const read = tools.find((tool) => tool.name === "read")!;
      expect(
        JSON.stringify((await read.execute("read-agent", { path: target })).content),
      ).toContain("REMOTE_AGENT_MARKER");
      const before = calls.length;
      await expect(
        tools
          .find((tool) => tool.name === "ls")!
          .execute("deny-agent", { path: remoteAgentWorkspaceDir }),
      ).rejects.toThrow("Path escapes sandbox root");
      expect(calls).toHaveLength(before);
      expect(await fs.readFile(target, "utf8")).toBe("REMOTE_AGENT_MARKER");
    },
  );

  it.runIf(process.platform !== "win32")(
    "runs read, write and edit with the guest's own stat",
    async () => {
      const { workspaceDir, remoteDir, runtime, put, at, contents } = await createFixture(true);
      await put("a.txt", "hello\n");
      const sandbox = createSandbox({
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        containerWorkdir: remoteDir,
      });
      const bridge = createRemoteShellSandboxFsBridge({ sandbox, runtime });
      sandbox.fsBridge = bridge;
      const tools = createCoreCodingTools({
        codingRoot: workspaceDir,
        containmentRoot: workspaceDir,
        includeBaseCodingTools: true,
        shellTools: "disabled",
        workspaceOnly: true,
        readOnly: false,
        sandbox,
        applyPatchEnabled: false,
        applyPatchWorkspaceOnly: true,
        execDefaults: {},
        processDefaults: {},
      });
      const run = (name: string, args: Record<string, unknown>) =>
        tools.find((tool) => tool.name === name)!.execute(name, args);

      expect(JSON.stringify((await run("read", { path: "a.txt" })).content)).toContain("hello");
      await run("write", { path: "b.txt", content: "two" });
      await run("edit", { path: "a.txt", edits: [{ oldText: "hello", newText: "bye" }] });
      await contents("b.txt", "two");
      await contents("a.txt", "bye\n");
      await fs.utimes(at("a.txt"), 1_700_000_000, 1_700_000_000.125);
      await expect(bridge.stat({ filePath: "a.txt" })).resolves.toEqual({
        type: "file",
        size: 4,
        mtimeMs: 1_700_000_000_125,
      });

      await fs.link(at("b.txt"), at("b-link.txt"));
      await expect(bridge.stat({ filePath: "b.txt" })).rejects.toThrow(/Hardlinked path/);
    },
  );

  it.runIf(process.platform !== "win32").each([
    { workspaceAccess: "rw", mutation: "write" },
    { workspaceAccess: "ro", mutation: "write" },
    { workspaceAccess: "rw", mutation: "remove" },
    { workspaceAccess: "none", mutation: "rename" },
  ] as const)(
    "guards $workspaceAccess workspace and skill $mutation",
    async ({ workspaceAccess, mutation }) => {
      const {
        workspaceDir,
        remoteDir: remoteWorkspaceDir,
        bridge,
      } = await createFixture(true, { workspaceAccess });
      const filePath = "quoted ' \" $() `literal`.bin";
      const payload = Buffer.from([0, 255, 128, 10, 13, 39, 34, 36, 96]);
      const createFileExclusive = bridge.createFileExclusive!.bind(bridge);
      if (!bridge.readDirectory) {
        throw new Error("The remote bridge must support directory discovery.");
      }
      await expect(bridge.readDirectory({ filePath: "." })).resolves.toEqual([]);
      await expect(bridge.readDirectory({ filePath: "../" })).rejects.toThrow();
      if (workspaceAccess === "ro") {
        await expect(createFileExclusive({ filePath, data: payload })).rejects.toThrow("read-only");
        await expect(fs.readdir(remoteWorkspaceDir)).resolves.toEqual([]);
        return;
      }
      await expect(createFileExclusive({ filePath, data: payload })).resolves.toBe("created");
      await expect(bridge.readFile({ filePath })).resolves.toEqual(payload);
      await expect(bridge.readDirectory({ filePath: "." })).resolves.toEqual([
        { name: filePath, isDirectory: false },
      ]);
      await expect(createFileExclusive({ filePath, data: Buffer.alloc(1_048_576) })).resolves.toBe(
        "exists",
      );
      await expect(fs.readFile(path.join(remoteWorkspaceDir, filePath))).resolves.toEqual(payload);

      await bridge.writeFile({ filePath: "empty.txt", data: Buffer.alloc(0) });
      await expect(fs.readFile(path.join(remoteWorkspaceDir, "empty.txt"))).resolves.toEqual(
        Buffer.alloc(0),
      );
      await expect(bridge.readFile({ filePath: "empty.txt", maxBytes: 0 })).resolves.toEqual(
        Buffer.alloc(0),
      );
      await expect(fs.readdir(workspaceDir)).resolves.toEqual([]);
      const skillRelativePath =
        mutation === "write" ? "skills/demo/SKILL.md" : ".agents/skills/demo/SKILL.md";
      const skillPath = path.join(remoteWorkspaceDir, skillRelativePath);
      await fs.mkdir(path.dirname(skillPath), { recursive: true });
      await fs.writeFile(skillPath, "managed instructions");
      const mutate =
        mutation === "write"
          ? bridge.writeFile({ filePath: skillRelativePath, data: "changed" })
          : mutation === "remove"
            ? bridge.remove({ filePath: ".agents", recursive: true })
            : bridge.rename({ from: ".agents", to: "moved-instructions" });
      await expect(mutate).rejects.toThrow("read-only");
      await expectFile(skillPath, "managed instructions");
    },
  );

  it.each([
    [
      "1",
      "9007199254740992",
      "8640000000001",
      { type: "file", size: Number.MAX_SAFE_INTEGER, mtimeMs: 0 },
    ],
    ["1", "12", "-1.875000000", { type: "file", size: 12, mtimeMs: -125 }],
    ["0x2", "12", "2026-05-29 12:00:00.000000000 +0000", { type: "file", size: 12 }],
    ["2", "12", "2026-05-29 12:00:00.000000000 +0000", null],
  ] as const)(
    "parses C-locale stat output with link count %s",
    async (links, size, mtime, expected) => {
      const workspaceDir = tempDirs.make("remote-stat-");
      const kind = (script: string) =>
        script.includes('LC_ALL=C stat "${1}c" "$2" -- "$4"') ? "regular file" : "reguläre Datei";
      const bridge = createWorkspaceBridge(
        workspaceDir,
        createStatRuntime(workspaceDir, {
          hardlinks: (script) => `${kind(script)}|${links}`,
          stat: (script) => `${kind(script)}|${size}|${mtime}`,
        }),
      );
      const result = bridge.stat({ filePath: "note.txt" });
      if (!expected) {
        await expect(result).rejects.toThrow(/Hardlinked path/);
      } else if (links === "1") {
        await expect(result).resolves.toEqual(expected);
      } else {
        await expect(result).resolves.toMatchObject(expected);
      }
    },
  );
});

describe.runIf(process.platform === "linux")("remote sandbox fs bridge (GNU shell)", () => {
  it("reports failed forced removals and accepts an already missing file", async () => {
    const { bridge, contents, put } = await createFixture(true);
    await put("group/child.txt", "keep");

    await expect(bridge.remove({ filePath: "group", force: true })).rejects.toThrow();
    await contents("group/child.txt", "keep");

    await bridge.remove({ filePath: "group/child.txt" });
    await bridge.remove({ filePath: "group/child.txt", force: true });
    await expect(bridge.remove({ filePath: "group/child.txt", force: false })).rejects.toThrow(
      "Sandbox path not found",
    );
  });

  it("orders sandbox tools through one remote alias identity", async () => {
    const {
      workspaceDir,
      remoteDir: remoteWorkspaceDir,
      bridge,
      runtime,
    } = await createFixture(true);
    const remotePath = path.join(remoteWorkspaceDir, "race-target.txt");
    const hostPath = path.join(workspaceDir, "race-target.txt");
    const aliasIdentity = await resolveSandboxFileMutationQueueKey({
      bridge,
      root: workspaceDir,
      filePath: remotePath,
      cwd: workspaceDir,
    });
    await expect(
      resolveSandboxFileMutationQueueKey({
        bridge,
        root: workspaceDir,
        filePath: hostPath,
        cwd: workspaceDir,
      }),
    ).resolves.toBe(aliasIdentity);
    const writeIdentityStarted = createDeferred();
    const releaseWriteIdentity = createDeferred();
    const readIdentityResolved = createDeferred();
    const runRemoteShellScript = runtime.runRemoteShellScript.bind(runtime);
    let identityCallCount = 0;
    runtime.runRemoteShellScript = async (command) => {
      const isTargetIdentity =
        command.script.includes('target="$1"') && command.args?.[0] === remotePath;
      if (!isTargetIdentity) {
        return await runRemoteShellScript(command);
      }
      const identityCall = ++identityCallCount;
      if (identityCall === 1) {
        writeIdentityStarted.resolve();
        await releaseWriteIdentity.promise;
      }
      const result = await runRemoteShellScript(command);
      if (identityCall === 2) {
        readIdentityResolved.resolve();
      }
      return result;
    };
    const statSpy = vi.spyOn(bridge, "stat");
    const writeTool = createSandboxedWriteTool({ root: workspaceDir, bridge });
    const readTool = createSandboxedReadTool({ root: workspaceDir, bridge });
    const writeResult = writeTool.execute("write", {
      path: remotePath,
      content: "remote snapshot",
    });
    await writeIdentityStarted.promise;
    const readResult = readTool.execute("read", { path: hostPath });
    void readResult.catch(() => {});
    await readIdentityResolved.promise;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(statSpy).not.toHaveBeenCalled();

    releaseWriteIdentity.resolve();
    const [, result] = await Promise.all([writeResult, readResult]);
    expect(statSpy).toHaveBeenCalled();
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "remote snapshot" })]),
    );
  });

  it("settles concurrent exclusive creates with one winner", async () => {
    const { workspaceDir, bridge } = await createFixture();
    const createFileExclusive = bridge.createFileExclusive?.bind(bridge);
    const outcomes = await Promise.all([
      createFileExclusive!({ filePath: "nested/race.txt", data: "one" }),
      createFileExclusive!({ filePath: "nested/race.txt", data: "two" }),
    ]);
    expect(outcomes.toSorted()).toEqual(["created", "exists"]);
    await expect(fs.readFile(path.join(workspaceDir, "nested/race.txt"), "utf8")).resolves.toMatch(
      /^(one|two)$/u,
    );
  });

  it("preserves symlink targets on exclusive creation", async () => {
    const { at, put, contents, bridge } = await createFixture();
    await put("target.txt", "keep");
    await fs.symlink("target.txt", at("link.txt"));
    const createFileExclusive = bridge.createFileExclusive?.bind(bridge);
    expect(createFileExclusive).toBeTypeOf("function");
    await expect(
      createFileExclusive!({ filePath: "link.txt", data: Buffer.alloc(1_048_576) }),
    ).resolves.toBe("exists");
    await contents("target.txt", "keep");
  });

  it("forwards and enforces bounded pinned file reads", async () => {
    const { workspaceDir, bridge, put, calls } = await createFixture();
    await put("..note.txt", "hello");
    await expect(bridge.readFile({ filePath: "." })).rejects.toThrow(
      /Invalid sandbox entry target/,
    );
    expect(calls).toHaveLength(0);
    expect(bridge.resolvePath({ filePath: "..note.txt" })).toMatchObject({
      relativePath: "..note.txt",
      containerPath: `${workspaceDir}/..note.txt`,
    });
    await expect(bridge.readFile({ filePath: "..note.txt", maxBytes: 5 })).resolves.toEqual(
      Buffer.from("hello"),
    );
    await expect(bridge.readFile({ filePath: "..note.txt", maxBytes: 4 })).rejects.toMatchObject({
      code: "too-large",
      message: expect.stringContaining("bounded read limit"),
    });
    await expect(bridge.readFile({ filePath: "..note.txt", maxBytes: -1 })).rejects.toThrow(
      /non-negative safe integer/i,
    );
  });

  it("rejects symlink escapes while reading", async () => {
    const stateDir = tempDirs.make("openclaw-remote-fs-bridge-");
    const workspaceDir = path.join(stateDir, "workspace");
    const outsideDir = path.join(stateDir, "outside");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "classified", "utf8");
    await fs.symlink(path.join(outsideDir, "secret.txt"), path.join(workspaceDir, "link.txt"));
    const bridge = createWorkspaceBridge(workspaceDir);
    await expect(bridge.readFile({ filePath: "link.txt" })).rejects.toThrow(
      /symbolic links|too many levels|ELOOP/i,
    );
  });

  it("pins mutations through a symlinked workspace root", async () => {
    const root = tempDirs.make("remote-fs-pinned-");
    const host = path.join(root, "host");
    const physical = path.join(root, "physical");
    const logical = path.join(root, "logical");
    const real = path.join(physical, "real");
    const decoy = path.join(physical, "decoy");
    await fs.mkdir(host);
    await fs.mkdir(real, { recursive: true });
    await fs.mkdir(decoy);
    await fs.symlink(physical, logical);
    const bridge = createWorkspaceBridge(host, createLocalRemoteRuntime(logical).runtime);
    const alias = path.join(logical, "alias");
    await fs.symlink(real, alias);
    const pin = async (
      filePath: string,
      action: "write" | "remove" | "mkdir",
      policyPath: string,
      pinnedPath: string,
    ) => {
      const target = await bridge.resolvePinnedMutationTarget!({ filePath, action });
      expect(target).toEqual({ policyPath, pinnedPath });
      return { filePath, pinnedPath: target.pinnedPath };
    };
    await pin("note.txt", "write", path.join(logical, "note.txt"), path.join(physical, "note.txt"));
    const target = await pin(
      "alias/note.txt",
      "write",
      path.join(logical, "real/note.txt"),
      path.join(real, "note.txt"),
    );
    await fs.unlink(alias);
    await fs.symlink(decoy, alias);
    await bridge.writeFile({ ...target, data: "after-swap" });
    await expectFile(path.join(real, "note.txt"), "after-swap");
    await expect(fs.stat(path.join(decoy, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await fs.unlink(alias);
    await fs.symlink(real, alias);
    await fs.writeFile(path.join(real, "gone.txt"), "remove-me");
    await fs.writeFile(path.join(real, "keep.txt"), "keep-me");
    await bridge.remove({
      ...(await pin(
        "alias/gone.txt",
        "remove",
        path.join(logical, "real/gone.txt"),
        path.join(real, "gone.txt"),
      )),
      force: true,
    });
    await expect(fs.stat(path.join(real, "gone.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expectFile(path.join(real, "keep.txt"), "keep-me");
    await bridge.mkdirp(
      await pin(
        "alias/newdir",
        "mkdir",
        path.join(logical, "real/newdir"),
        path.join(real, "newdir"),
      ),
    );
    expect((await fs.stat(path.join(real, "newdir"))).isDirectory()).toBe(true);
    await bridge.mkdirp(await pin(".", "mkdir", logical, physical));
  });
});

it.runIf(process.platform === "linux").each(["remove", "rename"] as const)(
  "%s pins parent aliases without following final symlinks",
  async (operation) => {
    const stateDir = await fs.realpath(tempDirs.make("remote-parent-alias-"));
    const workspaceDir = path.join(stateDir, "workspace");
    const realDir = path.join(workspaceDir, "real");
    const outsideDir = path.join(stateDir, "outside");
    await fs.mkdir(realDir, { recursive: true });
    await fs.mkdir(outsideDir);
    await fs.symlink(realDir, path.join(workspaceDir, "alias"), "dir");
    await fs.symlink(outsideDir, path.join(workspaceDir, "escape"), "dir");
    const bridge = createWorkspaceBridge(workspaceDir);
    const mutate = (from: string, to: string) =>
      operation === "remove"
        ? bridge.remove({ filePath: from, force: false })
        : bridge.rename({ from, to });
    await fs.writeFile(path.join(workspaceDir, "note.txt"), "root sentinel");
    await fs.writeFile(path.join(realDir, "note.txt"), "requested bytes");
    await mutate("alias/note.txt", "moved.txt");
    await expectFile(path.join(workspaceDir, "note.txt"), "root sentinel");
    await expect(fs.lstat(path.join(realDir, "note.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (operation === "rename") {
      await expectFile(path.join(workspaceDir, "moved.txt"), "requested bytes");
    }
    const linkTarget = path.join(outsideDir, "target.txt");
    await fs.writeFile(linkTarget, "outside target");
    await fs.writeFile(path.join(workspaceDir, "link.txt"), "root link sentinel");
    await fs.symlink(linkTarget, path.join(realDir, "link.txt"));
    await mutate("alias/link.txt", "moved-link.txt");
    await expectFile(path.join(workspaceDir, "link.txt"), "root link sentinel");
    await expect(fs.lstat(path.join(realDir, "link.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expectFile(linkTarget, "outside target");
    if (operation === "rename") {
      await expect(fs.readlink(path.join(workspaceDir, "moved-link.txt"))).resolves.toBe(
        linkTarget,
      );
    }
    await fs.writeFile(path.join(workspaceDir, "escape-target.txt"), "root escape sentinel");
    await fs.writeFile(path.join(outsideDir, "escape-target.txt"), "outside sentinel");
    await expect(mutate("escape/escape-target.txt", "escaped.txt")).rejects.toThrow(
      "escapes allowed mounts",
    );
    await expectFile(path.join(workspaceDir, "escape-target.txt"), "root escape sentinel");
    await expectFile(path.join(outsideDir, "escape-target.txt"), "outside sentinel");
  },
);

it.runIf(process.platform !== "win32")(
  "preserves newline bytes in roots and parent paths",
  async () => {
    const workspaceDir = path.join(
      await fs.realpath(tempDirs.make("remote-path-bytes-")),
      "root\n",
    );
    await fs.mkdir(path.join(workspaceDir, "existing\n"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "existing\n", "note.txt"), "original");
    const bridge = createWorkspaceBridge(workspaceDir);
    const absentPath = path.join(workspaceDir, "absent");
    for (const filePath of [absentPath, `${absentPath}/`]) {
      await expect(
        resolveSandboxFileMutationQueueKey({ bridge, root: workspaceDir, filePath }),
      ).resolves.toBe(`${workspaceDir}\0${absentPath}`);
    }
    await expect(bridge.readFileWithSource!({ filePath: "existing\n/note.txt" })).resolves.toEqual({
      data: Buffer.from("original"),
      canonicalPath: path.join(workspaceDir, "existing\n", "note.txt"),
      workspaceRelativePath: "existing\n/note.txt",
    });
    const destination = await bridge.resolvePinnedMutationTarget!({
      filePath: "new\n/note.txt",
      action: "write",
    });
    expect(destination).toEqual({
      policyPath: path.join(workspaceDir, "new\n", "note.txt"),
      pinnedPath: path.join(workspaceDir, "new\n", "note.txt"),
    });
    await bridge.writeFile({
      filePath: "new\n/note.txt",
      data: "created",
      pinnedPath: destination.pinnedPath,
    });
    await expectFile(path.join(workspaceDir, "new\n", "note.txt"), "created");
  },
);
