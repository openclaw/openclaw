import type { SandboxBackendHandle, SandboxFsBridge } from "openclaw/plugin-sdk/sandbox";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { sandboxExecServerRegistry } from "./sandbox-exec-server-registry.js";
import { ensureCodexSandboxExecServerEnvironment } from "./sandbox-exec-server.js";
import {
  codexFsSandboxContext,
  createClient,
  createSandboxContext,
  execServerUrlFromClient,
  globPath,
  openSocket,
  openSandboxSocket,
  rpc,
  specialPath,
  registerSandboxPublicGuidance,
  waitForSocketClose,
} from "./sandbox-exec-server.test-helpers.js";

afterEach(async () => {
  await sandboxExecServerRegistry.closeAll();
});

const connect = (overrides: Parameters<typeof createSandboxContext>[0]) =>
  openSandboxSocket(createSandboxContext(overrides));

type Socket = Awaited<ReturnType<typeof openSocket>>;
type LegacyTarget = { filePath: string; cwd?: string; signal?: AbortSignal };
const fileStat = (size: number) => ({ type: "file" as const, size, mtimeMs: 1 });
const uri = (name: string) => `file:///workspace${name ? `/${name}` : ""}`;
function pendingIo<T>() {
  const releases = new Map<string, (value: T) => void>();
  const run = vi.fn(
    (params: LegacyTarget & { maxBytes?: number }) =>
      new Promise<T>((resolve) => {
        releases.set(params.filePath, resolve);
      }),
  );
  return { run, releases };
}
const fileRpc = (socket: Socket, method: string, name: string, params = {}) =>
  rpc(socket, `fs/${method}`, { path: uri(name), ...params });
const copy = (socket: Socket, source: string, destination: string, params = {}) =>
  rpc(socket, "fs/copy", { sourcePath: uri(source), destinationPath: uri(destination), ...params });
const openFile = (socket: Socket, handleId: string, path = uri(`${handleId}.txt`)) =>
  rpc(socket, "fs/open", { handleId, path });
const readBlock = (socket: Socket, handleId: string, offset: number, len: number) =>
  rpc(socket, "fs/readBlock", { handleId, offset, len });
const expectError = (request: Promise<unknown>, code: number, message?: string) =>
  expect(request).rejects.toMatchObject(message ? { code, message } : { code });
const write = (socket: Socket, path: string, text: string, sandbox?: unknown) =>
  rpc(socket, "fs/writeFile", {
    path,
    dataBase64: Buffer.from(text).toString("base64"),
    ...(sandbox ? { sandbox } : {}),
  });
const block = (text: string, eof: boolean) => ({
  chunk: Buffer.from(text).toString("base64"),
  eof,
});
function sendOpen(socket: Socket, id: number, handleId: string, path: string) {
  socket.send(JSON.stringify({ id, method: "fs/open", params: { handleId, path } }));
}
function makeWorkspacePolicy(path: unknown, access: "read" | "deny" = "deny") {
  return codexFsSandboxContext({
    entries: [
      { path: specialPath("root"), access: "read" },
      { path: specialPath("project_roots"), access: "write" },
      { path, access },
    ],
  });
}

describe("OpenClaw Codex sandbox exec-server filesystem", () => {
  it("keeps listing internals off the sandbox SDK while allowing legacy bridges", () => {
    type SDK = typeof import("openclaw/plugin-sdk/sandbox");
    type CommandKeys =
      | keyof import("openclaw/plugin-sdk/sandbox").SandboxBackendCommandParams
      | keyof import("openclaw/plugin-sdk/sandbox").SandboxBackendCommandResult
      | keyof Parameters<SDK["runSshSandboxCommand"]>[0];
    expectTypeOf<
      Extract<CommandKeys, "diagnoseTransport" | "sshFailure" | "sshConnectionReason">
    >().toEqualTypeOf<never>();
    type RunnerKeys =
      | keyof import("openclaw/plugin-sdk/run-command").PluginCommandRunOptions
      | keyof import("openclaw/plugin-sdk/run-command").PluginCommandRunResult;
    expectTypeOf<
      Extract<RunnerKeys, "signal" | "launchErrorCode" | "timedOut">
    >().toEqualTypeOf<never>();
    type Exports = keyof typeof import("openclaw/plugin-sdk/sandbox");
    expectTypeOf<
      Extract<
        Exports,
        "registerSandboxPublicGuidance" | "readSandboxPublicGuidance" | "sshFailureGuidance"
      >
    >().toEqualTypeOf<never>();
    expectTypeOf<
      Extract<keyof SandboxBackendHandle, "withDirectoryListing">
    >().toEqualTypeOf<never>();
    expectTypeOf<Pick<SandboxFsBridge, "resolveDirectoryReadPolicyPath">>().toEqualTypeOf<
      Partial<Pick<SandboxFsBridge, "resolveDirectoryReadPolicyPath">>
    >();
  });
  it("keeps listing internals off the sandbox SDK while allowing legacy bridges", () => {
    type Exports = keyof typeof import("openclaw/plugin-sdk/sandbox");
    expectTypeOf<
      Extract<
        Exports,
        "registerSandboxPublicGuidance" | "readSandboxPublicGuidance" | "sshFailureGuidance"
      >
    >().toEqualTypeOf<never>();
    expectTypeOf<
      Extract<keyof SandboxBackendHandle, "withDirectoryListing">
    >().toEqualTypeOf<never>();
    expectTypeOf<Pick<SandboxFsBridge, "resolveDirectoryReadPolicyPath">>().toEqualTypeOf<
      Partial<Pick<SandboxFsBridge, "resolveDirectoryReadPolicyPath">>
    >();
  });
  it("returns the required Codex file size in sandbox metadata", async () => {
    const socket = await connect({
      stat: async () => ({ type: "file", size: 1234, mtimeMs: 5678 }),
    });
    await expect(fileRpc(socket, "getMetadata", "attachment.txt")).resolves.toEqual({
      isDirectory: false,
      isFile: true,
      isSymlink: false,
      size: 1234,
      createdAtMs: 0,
      modifiedAtMs: 5678,
    });
  });

  it("keeps pre-upgrade sandbox fs bridges source- and runtime-compatible", async () => {
    const writeFile = vi.fn(
      async (
        _params: Pick<LegacyTarget, "filePath" | "signal"> & {
          data: Buffer | string;
          encoding?: BufferEncoding;
          mkdir?: boolean;
        },
      ) => undefined,
    );
    const copyFile = vi.fn(
      async (
        _params: Omit<LegacyTarget, "filePath"> & {
          sourcePath: string;
          destinationPath: string;
          mkdir?: boolean;
        },
      ) => undefined,
    );
    const mkdirp = vi.fn(async (_params: LegacyTarget) => undefined);
    const remove = vi.fn(
      async (_params: LegacyTarget & { recursive?: boolean; force?: boolean }) => undefined,
    );
    const legacyBridge = {
      resolvePath: ({ filePath }: LegacyTarget) => ({
        relativePath: filePath,
        containerPath: filePath,
      }),
      readFile: async () => Buffer.alloc(0),
      rename: async () => undefined,
      stat: async ({ filePath }: LegacyTarget) => ({
        ...fileStat(1),
        type: /\.[^/]+$/u.test(filePath) ? ("file" as const) : ("directory" as const),
      }),
      copyFile,
      writeFile,
      mkdirp,
      remove,
    } satisfies SandboxFsBridge;
    const sandbox = { ...createSandboxContext({}), fsBridge: legacyBridge };
    const socket = await openSandboxSocket(sandbox);
    await expect(write(socket, uri("legacy.txt"), "compatible")).resolves.toEqual({});
    expect(writeFile).toHaveBeenCalledWith({
      filePath: "/workspace/legacy.txt",
      data: Buffer.from("compatible"),
      mkdir: false,
    });
    await expect(
      fileRpc(socket, "createDirectory", "legacy-dir", { recursive: true }),
    ).resolves.toEqual({});
    expect(mkdirp).toHaveBeenCalledWith({ filePath: "/workspace/legacy-dir" });
    await expect(copy(socket, "source.txt", "copied.txt")).resolves.toEqual({});
    expect(copyFile).toHaveBeenCalledWith({
      sourcePath: "/workspace/source.txt",
      destinationPath: "/workspace/copied.txt",
      mkdir: true,
    });
    await expect(
      fileRpc(socket, "remove", "legacy.txt", { recursive: false, force: false }),
    ).resolves.toEqual({});
    expect(remove).toHaveBeenCalledWith({
      filePath: "/workspace/legacy.txt",
      recursive: false,
      force: false,
    });
  });

  it.each(["writeFile", "createDirectory"] as const)(
    "requires an existing parent for %s",
    async (method) => {
      const mutate = vi.fn(async () => undefined);
      const directory = method === "createDirectory";
      const socket = await connect({
        stat: async ({ filePath }) =>
          filePath === (directory ? "/workspace/existing" : "/workspace")
            ? { type: "directory", size: 1, mtimeMs: 1 }
            : null,
        ...(directory ? { mkdirp: mutate } : { writeFile: mutate }),
      });
      const operation = directory
        ? fileRpc(socket, method, "missing/child", { recursive: false })
        : write(socket, uri("missing/note.txt"), "hello");
      await expect(operation).rejects.toThrow("parent directory not found");
      expect(mutate).not.toHaveBeenCalled();
      if (directory) {
        await fileRpc(socket, method, "existing/child", { recursive: false });
        expect(mutate).toHaveBeenCalledWith({ filePath: "/workspace/existing/child" });
      }
    },
  );

  it("denies copies whose canonical destination is policy-protected", async () => {
    const copyFile = vi.fn(async () => undefined);
    const socket = await connect({
      copyFile,
      resolvePinnedMutationTarget: async ({ filePath }) =>
        filePath === "/workspace/alias/config"
          ? { policyPath: "/workspace/.git/config", pinnedPath: "/workspace/.git/config" }
          : { policyPath: filePath, pinnedPath: filePath },
    });
    await expect(
      copy(socket, "source.txt", "alias/config", {
        sandbox: makeWorkspacePolicy(specialPath("project_roots", ".git"), "read"),
      }),
    ).rejects.toThrow("Codex fs sandbox denied write access");
    expect(copyFile).not.toHaveBeenCalled();
  });

  it("honors Codex fs sandbox protected metadata carveouts", async () => {
    const remove = vi.fn(async () => undefined);
    const writeFile = vi.fn(async () => undefined);
    const socket = await connect({ remove, writeFile });
    const workspacePolicy = makeWorkspacePolicy(specialPath("project_roots", ".git"), "read");
    await expect(write(socket, uri(".git/config"), "blocked", workspacePolicy)).rejects.toThrow(
      "Codex fs sandbox denied write access",
    );
    await expect(
      fileRpc(socket, "remove", "", {
        recursive: true,
        force: true,
        sandbox: workspacePolicy,
      }),
    ).rejects.toThrow("because /workspace/.git is not writable");
    expect(writeFile).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("enforces Codex fs sandbox glob deny entries", async () => {
    const remove = vi.fn(async () => undefined);
    const readFile = vi.fn(async () => Buffer.from("ok"));
    const writeFile = vi.fn(async () => undefined);
    const socket = await connect({ readFile, remove, writeFile });
    const policy = makeWorkspacePolicy(globPath("private/*.txt"));
    for (const [name, sandbox] of [
      ["private/secret.txt", policy],
      ["key.pem", makeWorkspacePolicy(globPath("**/*.pem"))],
      ["KEY.PEM", makeWorkspacePolicy(globPath("**/*.[Pp][Ee][Mm]"))],
    ] as const) {
      await expect(rpc(socket, "fs/readFile", { path: uri(name), sandbox })).rejects.toThrow(
        "Codex fs sandbox denied read access",
      );
    }
    await write(socket, uri("private/nested/allowed.txt"), "ok", policy);
    await expect(
      fileRpc(socket, "remove", "private", {
        recursive: true,
        force: true,
        sandbox: policy,
      }),
    ).rejects.toThrow("because /workspace/private/*.txt is not writable");
    expect(readFile).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it("passes the admitted file identity to content and metadata operations", async () => {
    const readFile = vi.fn(async () => Buffer.from("ok"));
    const stat = vi.fn(async () => fileStat(2));
    const expectedPolicyPath = "/workspace/physical.txt";
    const socket = await connect({
      readFile,
      stat,
      resolveReadPolicyPath: async () => expectedPolicyPath,
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    for (const [method, params] of [
      ["open", { handleId: "read" }],
      ["readFile", {}],
      ["getMetadata", {}],
    ] as const) {
      readFile.mockClear();
      stat.mockClear();
      await fileRpc(socket, method, "allowed.txt", { ...params, sandbox });
      const binding = expect.objectContaining({ expectedPolicyPath });
      if (method !== "getMetadata") {
        expect(readFile).toHaveBeenCalledWith(binding);
      }
      if (method !== "readFile") {
        expect(stat).toHaveBeenCalledWith(binding);
      }
    }
  });

  it.each([
    [
      { code: "GATEWAY_STATE_OWNER_REQUIRED" },
      "Retry through the owning Gateway or ask the operator to resolve Gateway state ownership first.",
    ],
    [
      { code: "ENOSPC", sshFailure: "SANDBOX_SSH_TEMP_STORAGE" },
      "SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    ],
    [
      { code: "EACCES", sshFailure: "SANDBOX_SSH_TEMP_ACCESS" },
      "SSH setup cannot write temporary files. Ask the operator to check the Gateway service account’s write access to its temporary directory.",
    ],
  ])("redacts listing startup failures %j", async (fields, message) => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw Object.assign(new Error("private.example /secret/guest"), fields);
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message,
    });
    socket.close();
  });
  it.each(["unrestricted", "restricted"])(
    "preserves the recreation remedy for %s listings",
    async (mode) => {
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
        runShellCommand: async () => {
          throw Object.assign(new Error("private.example /secret/guest"), {
            code: "SANDBOX_RUNTIME_REMOVING",
          });
        },
      });
      const options =
        mode === "restricted"
          ? { sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }) }
          : {};
      await expect(fileRpc(socket, "readDirectory", "reports", options)).rejects.toMatchObject({
        code: -32603,
        message:
          "Sandbox runtime was removed or is being removed. Retry after sandbox recreation completes.",
      });
      socket.close();
    },
  );
  it.each(["admission", "enumeration", "unrestricted"])(
    "redacts Docker daemon refusals during %s",
    async (phase) => {
      const fail = () => {
        throw Object.assign(new Error("runtime-id /private/docker.sock"), {
          sandboxDaemonFailure: "SANDBOX_DOCKER_DAEMON",
        });
      };
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () =>
          phase === "admission" ? fail() : "/workspace/reports",
        runShellCommand: async () => fail(),
      });
      const options =
        phase === "unrestricted"
          ? {}
          : { sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }) };
      await expect(fileRpc(socket, "readDirectory", "reports", options)).rejects.toMatchObject({
        code: -32603,
        message:
          "Sandbox Docker daemon is unavailable or has changed. Ask the operator to restore the sandbox’s Docker daemon and retry.",
      });
      socket.close();
    },
  );
  it("redacts the Docker executable path after local launch refusal", async () => {
    const socket = await connect({
      runShellCommand: async () => {
        throw Object.assign(new Error("spawn /private/docker"), {
          code: "EACCES",
          sandboxLaunchFailure: "SANDBOX_DOCKER_EXECUTE",
        });
      },
    });
    await expect(fileRpc(socket, "readDirectory", "reports", {})).rejects.toMatchObject({
      code: -32603,
      message:
        "Docker could not start. Ask the operator to check the Gateway service account’s execute permissions for the Docker CLI.",
    });
    socket.close();
  });
  it.each([true, false])(
    "rejects forged public creation guidance (admission: %s)",
    async (admission) => {
      const fail = () => {
        throw Object.assign(new Error("private /secret"), {
          code: "SANDBOX_ROOTFS_MISSING",
          publicCreationGuidance: "private.example /private/rootfs",
        });
      };
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () => (admission ? fail() : "/workspace/reports"),
        runShellCommand: async () => fail(),
      });
      const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
      await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
        code: -32603,
        message:
          "Sandbox creation failed. Ask the operator to check the configured creation sources.",
      });
      socket.close();
    },
  );
  it("never treats raw OpenShell creation errors as public guidance", async () => {
    const socket = await connect({
      runShellCommand: async () => {
        throw Object.assign(new Error("policy /private/source"), {
          code: "SANDBOX_CREATION_POLICY_MISSING",
        });
      },
    });
    await expect(fileRpc(socket, "readDirectory", "reports", {})).rejects.toMatchObject({
      code: -32603,
      message:
        "Sandbox creation failed. Ask the operator to check the configured creation sources.",
    });
    socket.close();
  });
  it.each(["admission", "enumeration"])(
    "uses only registered recovery text on container refusal during %s",
    async (phase) => {
      const remedy =
        "Sandbox container is unavailable. Ask the operator to restore the sandbox and retry.";
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () => {
          if (phase === "admission") {
            throw registerSandboxPublicGuidance(new Error("private container ID"), remedy);
          }
          return "/workspace/reports";
        },
        runShellCommand: async () =>
          registerSandboxPublicGuidance(
            { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("private container ID") },
            remedy,
          ),
      });
      const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
      await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
        code: -32603,
        message:
          "Sandbox container is unavailable. Ask the operator to restore the sandbox and retry.",
      });
      socket.close();
    },
  );
  it.each([true, false])(
    "uses public guidance for listing preparation (restricted: %s)",
    async (restricted) => {
      const runShellCommand = vi.fn();
      const socket = await connect({
        runShellCommand,
        withDirectoryListing: async () => {
          throw registerSandboxPublicGuidance(
            new Error("provider private.example /secret"),
            "Retry after restoring the sandbox.",
          );
        },
      });
      const options = restricted
        ? { sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }) }
        : {};
      await expect(fileRpc(socket, "readDirectory", "reports", options)).rejects.toMatchObject({
        code: -32603,
        message: "Retry after restoring the sandbox.",
      });
      expect(runShellCommand).not.toHaveBeenCalled();
      socket.close();
    },
  );
  it.each([true, false])(
    "redacts bridge resolution failure (restricted: %s)",
    async (restricted) => {
      const runShellCommand = vi.fn();
      const socket = await connect({
        runShellCommand,
        resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
        resolvePath: () => {
          throw registerSandboxPublicGuidance(
            new Error("host /private/location"),
            "Restore the workspace mount.",
          );
        },
      });
      const options = restricted
        ? { sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }) }
        : {};
      await expect(fileRpc(socket, "readDirectory", "reports", options)).rejects.toMatchObject({
        code: -32603,
        message: "Restore the workspace mount.",
      });
      expect(runShellCommand).not.toHaveBeenCalled();
      socket.close();
    },
  );
  it("reports missing find after admission without guest paths", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
      runShellCommand: async () => ({
        code: 127,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("/private/bin/sh: find: not found"),
      }),
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message:
        "Directory listing utility unavailable. Ask the operator to restore find in the sandbox image.",
    });
    socket.close();
  });
  it("redacts temporary SSH config write failures", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw Object.assign(new Error("EACCES /private/config"), {
          code: "EACCES",
          sandboxSetupFailure: "SANDBOX_TEMP_ACCESS",
        });
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message:
        "OpenShell SSH setup cannot write temporary files. Ask the operator to check the Gateway service account’s write access to its temporary directory.",
    });
    socket.close();
  });
  it.each([
    [
      "SANDBOX_OUTSIDE_ROOT",
      "Path is outside the sandbox mounts. Choose a path under the sandbox root.",
    ],
    [
      "SANDBOX_SETUP_STORAGE",
      "OpenShell SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    ],
    [
      "SANDBOX_BACKEND_SETUP",
      "Sandbox backend setup failed. Retry or ask the operator to check the sandbox and SSH configuration.",
    ],
  ])("redacts directory admission diagnostics for %s", async (code, message) => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw Object.assign(new Error("Permission denied: private.example /secret/guest"), {
          code,
        });
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message,
    });
    socket.close();
  });

  it.each([
    [
      "SANDBOX_SSH_CONFIG_PROVIDER",
      "OpenShell SSH configuration lookup failed. Ask the operator to check provider access and availability, then retry.",
    ],
    [
      "SANDBOX_SSH_CONFIG",
      "Failed to parse SSH config output. Ask the operator to check the sandbox SSH Host entry.",
    ],
    [
      "SANDBOX_SETUP_STORAGE",
      "OpenShell SSH setup ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    ],
    [
      "SANDBOX_BACKEND_SETUP",
      "Sandbox backend setup failed. Retry or ask the operator to check the sandbox and SSH configuration.",
    ],
    [
      "SANDBOX_LEGACY_RUNTIME_UNAVAILABLE",
      "Registered legacy OpenShell sandbox is unavailable. Ask the operator to preserve remote work and run openclaw sandbox recreate --session <scope> to migrate this session.",
    ],
    [
      "SANDBOX_CREATION_SOURCE_FILE",
      "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.",
    ],
    [
      "SANDBOX_CREATION_SOURCE_PARENT",
      "OpenShell creation source has an unsafe parent directory. Check parent ownership and remove group and other write access or choose a trusted directory.",
    ],
    [
      "SANDBOX_LOCAL_IMAGE_UNSUPPORTED",
      "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.",
    ],
    [
      "SANDBOX_CREATION_SOURCE_UNREADABLE",
      "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.",
    ],
    [
      "SANDBOX_SSH_IDENTITY",
      "Sandbox SSH identity could not be loaded. Ask the operator to check the configured key format.",
    ],
    [
      "SANDBOX_SSH_AUTH",
      "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.",
    ],
    [
      "SANDBOX_SSH_HOST_KEY",
      "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.",
    ],
    [
      "SANDBOX_SSH_CONNECTION",
      "Sandbox connection failed. Retry or ask the operator to check connectivity.",
    ],
    [
      "SANDBOX_OPENSHELL_TIMEOUT",
      "OpenShell command timed out. Retry or ask the operator to check provider availability and the configured timeout.",
    ],
    [
      "SANDBOX_OPENSHELL_WORKDIR",
      "OpenShell working directory unavailable. Ask the operator to restore the Gateway workspace and check directory access.",
    ],
    [
      "SANDBOX_OPENSHELL_LAUNCH",
      "OpenShell CLI could not start. Ask the operator to check the Gateway command path and execution permissions.",
    ],
    [
      "SANDBOX_SSH_LAUNCH",
      "Local SSH client could not start. Ask the operator to check the Gateway SSH client and command path.",
    ],
    [
      "SANDBOX_POLICY_STORAGE",
      "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    ],
    [
      "SANDBOX_OPENSHELL_CLI_MISSING",
      "OpenShell CLI not found. Ask the operator to install it or correct the Gateway command path.",
    ],
    [
      "SANDBOX_PROVIDER_LOOKUP",
      "OpenShell sandbox lookup failed. Ask the operator to check provider availability and access, then retry.",
    ],
    [
      "SANDBOX_PROVIDER_CREATE",
      "OpenShell sandbox creation failed. Ask the operator to check the configured image and provider access, then retry.",
    ],
    [
      "SANDBOX_ROOTFS_MISSING",
      "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.",
    ],
    [
      "SANDBOX_CREATION_POLICY_MISSING",
      "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.",
    ],
    [
      "SANDBOX_UNTRUSTED_CREATION_SOURCE",
      "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.",
    ],
    [
      "SANDBOX_UNVERIFIED_RUNTIME",
      "OpenShell sandbox creation source could not be verified. Files were preserved. Ask the operator to export and verify a backup of remote work, stop the OpenClaw Gateway, wait for state ownership to release, then run openclaw sandbox recreate --session <scope> offline with the original OpenShell gateway and workspace selected.",
    ],
    [
      "SANDBOX_WORKSPACE_ROOT_SYMLINK",
      "The workspace root is a symlink. Ask the operator to check the workspace mount.",
    ],
    [
      "SANDBOX_WORKSPACE_COMPONENT",
      "A non-directory blocks the materialized skills directory. Ask the operator to check the skills mount.",
    ],
    [
      "SANDBOX_WORKSPACE_SYMLINK",
      "A symlink blocks the materialized skills directory. Ask the operator to check the workspace mounts.",
    ],
    [
      "SANDBOX_WORKSPACE_PREPARATION",
      "Sandbox workspace preparation failed. Retry or ask the operator to check workspace publication.",
    ],
    [
      "SANDBOX_GUEST_COMMAND",
      "Sandbox guest command failed. Retry or ask the operator to check the sandbox runtime.",
    ],
  ])("sanitizes %s during admission and enumeration", async (code, message) => {
    for (const admission of [true, false]) {
      const fail = () => {
        const failure = Object.assign(new Error("Permission denied: private.example /secret"), {
          code,
        });
        const remedy = fixtureCreationGuidance(code) ?? fixtureSshGuidance(code, undefined);
        if (remedy) {
          throw registerSandboxPublicGuidance(failure, remedy);
        }
        throw failure;
      };
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () => (admission ? fail() : "/workspace/reports"),
        runShellCommand: async () => fail(),
      });
      const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
      await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
        code: -32603,
        message,
      });
      socket.close();
    }
  });

  it("redacts the workspace upload path on temporary storage failure", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw Object.assign(new Error("ENOSPC /private/upload"), {
          code: "ENOSPC",
          sandboxSetupFailure: "SANDBOX_UPLOAD_STORAGE",
        });
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message:
        "OpenShell workspace staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.",
    });
    socket.close();
  });
  it.each(["docker", "podman"])(
    "names missing %s without disclosing the executable path",
    async (engineId) => {
      const socket = await connect({
        runShellCommand: async () => {
          throw Object.assign(new Error("/private/engine"), { code: "INVALID_CONFIG", engineId });
        },
      });
      await expect(fileRpc(socket, "readDirectory", "reports", {})).rejects.toMatchObject({
        code: -32603,
        message: `Sandbox container engine not found. Ask the operator to install ${engineId} and make it available on the Gateway PATH.`,
      });
      socket.close();
    },
  );
  it.each([
    [
      "Sandbox connection failed",
      "Sandbox connection failed. Retry or ask the operator to check connectivity.",
    ],
    [
      "Input/output error",
      "Input/output error while resolving the directory. Retry or ask the operator to check sandbox storage.",
    ],
    ["File name too long", "File name too long. Shorten the requested directory path."],
  ])("gives safe guidance for %s", async (reason, message) => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error(reason);
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message,
    });
    socket.close();
  });

  it.each([
    "No such file or directory",
    "Permission denied",
    "Not a directory",
    "Too many levels of symbolic links",
  ])("reports %s without exposing guest paths", async (reason) => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error(reason + ": /secret/guest");
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "missing", { sandbox })).rejects.toMatchObject({
      code: -32603,
      message: reason + "; cannot list directories: /workspace/missing",
    });
  });

  it("does not let a deeper path allow override a Codex fs sandbox glob deny", async () => {
    const readFile = vi.fn(async () => Buffer.from("secret"));
    const writeFile = vi.fn(async () => undefined);
    const socket = await connect({ readFile, writeFile });
    const policy = codexFsSandboxContext({
      entries: [
        { path: specialPath("project_roots"), access: "write" },
        { path: globPath("/workspace/**/*.pem"), access: "deny" },
        { path: { type: "path", path: "file:///workspace/src" }, access: "write" },
      ],
    });
    await expect(fileRpc(socket, "readFile", "src/key.pem", { sandbox: policy })).rejects.toThrow(
      "Codex fs sandbox denied read access",
    );
    await expect(write(socket, uri("src/nested/prod.pem"), "overwrite", policy)).rejects.toThrow(
      "Codex fs sandbox denied write access",
    );
    await write(socket, uri("src/notes.txt"), "ok", policy);
    expect(readFile).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledTimes(1);
    socket.close();
  });

  it("denies a bridge-resolved read path before content or metadata leaves", async () => {
    const readFile = vi.fn(async () => Buffer.from("blocked"));
    const stat = vi.fn(async () => ({ type: "file" as const, size: 7, mtimeMs: 1 }));
    const socket = await connect({
      readFile,
      resolveReadPolicyPath: async () => "/workspace/private/secret.txt",
      stat,
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    for (const [method, params] of [
      ["open", { handleId: "read" }],
      ["readFile", {}],
      ["getMetadata", {}],
    ] as const) {
      await expect(
        fileRpc(socket, method, "allowed.txt", { ...params, sandbox: policy }),
      ).rejects.toThrow("Codex fs sandbox denied read access");
    }
    expect(stat).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("never synthesizes a slash grant for a bridge without directory admission", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({ runShellCommand, resolveDirectoryReadPolicyPath: undefined });
    const sandbox = codexFsSandboxContext({
      entries: [{ path: globPath("/workspace/reports/*/"), access: "read" }],
    });
    await expect(fileRpc(socket, "readDirectory", "reports/week", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it("allows the parent but keeps descendant glob denials decisive", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async ({ filePath }) => filePath,
    });
    const sandbox = codexFsSandboxContext({
      entries: [
        { path: specialPath("project_roots"), access: "read" },
        { path: globPath("/workspace/reports/**"), access: "deny" },
        { path: { type: "path", path: uri("reports/week") }, access: "read" },
      ],
    });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).resolves.toEqual({
      entries: [],
    });
    for (const name of ["reports/", "reports/week"]) {
      await expect(fileRpc(socket, "readDirectory", name, { sandbox })).rejects.toThrow(
        "denied read access",
      );
    }
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps mount verification guidance on the requested directory", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error("Cannot verify directory identity");
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toMatchObject({
      message:
        "Cannot verify directory identity: /workspace/public. Choose another directory or ask the operator to check the mounts.",
    });
  });

  it("keeps a path-free identity-key refusal", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error("File tools cannot access an OpenClaw ID identity key.");
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toMatchObject({
      message: "File tools cannot access an OpenClaw ID identity key. Choose a different path.",
    });
  });

  it("preserves a normalized slash grant only for the same resolved directory", async () => {
    let resolved = "/workspace/reports";
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => resolved,
    });
    const sandbox = codexFsSandboxContext({
      entries: [
        { path: globPath("/workspace/reports/**"), access: "read" },
        { path: globPath("/workspace/other/**"), access: "read" },
      ],
    });
    const list = () => fileRpc(socket, "readDirectory", "/reports/", { sandbox });
    await expect(list()).resolves.toEqual({ entries: [] });
    resolved = "/workspace/other";
    await expect(list()).rejects.toThrow("denied read access");
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("honors an explicitly supplied slash without granting its unslashed parent", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
    });
    const grant = { path: globPath("/workspace/reports/**"), access: "read" } as const;
    const sandbox = codexFsSandboxContext({ entries: [grant] });
    await expect(fileRpc(socket, "readDirectory", "reports/", { sandbox })).resolves.toEqual({
      entries: [],
    });
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    const denied = codexFsSandboxContext({ entries: [grant, { ...grant, access: "deny" }] });
    await expect(fileRpc(socket, "readDirectory", "reports/", { sandbox: denied })).rejects.toThrow(
      "denied read access",
    );
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("reports container-only canonical endpoints using only the requested path", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw Object.assign(
          new Error("Sandbox path escapes allowed mounts; cannot authorize directory reads"),
          { code: "SANDBOX_CONTAINER_ONLY" },
        );
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toMatchObject({
      message:
        "Sandbox path is container-only: /workspace/public. Use exec to access this mount; file tools require a host-backed bind mount.",
    });
  });

  it("keeps container-only advice without exposing a guest path", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error("Sandbox path is container-only: /secret/guest");
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toMatchObject({
      message:
        "Sandbox path is container-only: /workspace/public. Use exec to access this mount; file tools require a host-backed bind mount.",
    });
  });

  it("allows a scoped directory grant unless an alternate name is explicitly denied", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => ({
        policyPath: "/workspace/public",
        pinnedPath: "/guest/docs",
        additionalPolicyPaths: ["/workspace/private/docs"],
      }),
    });
    const grant = {
      path: { type: "path", path: "file:///workspace/public" },
      access: "read",
    } as const;
    await expect(
      fileRpc(socket, "readDirectory", "public", {
        sandbox: codexFsSandboxContext({ entries: [grant] }),
      }),
    ).resolves.toEqual({ entries: [] });
    const sandbox = codexFsSandboxContext({
      entries: [grant, { path: globPath("/workspace/private/*"), access: "deny" }],
    });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps a slash-terminated directory grant and denies either spelling", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
    });
    const grant = {
      path: { type: "path", path: "file:///workspace/reports/" },
      access: "read",
    } as const;
    const list = (sandbox: ReturnType<typeof codexFsSandboxContext>) =>
      fileRpc(socket, "readDirectory", "reports/", { sandbox });
    await expect(list(codexFsSandboxContext({ entries: [grant] }))).resolves.toEqual({
      entries: [],
    });
    for (const name of ["reports", "reports/"]) {
      await expect(
        list(
          codexFsSandboxContext({
            entries: [grant, { path: { type: "path", path: uri(name) }, access: "deny" }],
          }),
        ),
      ).rejects.toThrow("denied read access");
    }
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("preserves directory glob grants for either spelling without granting the parent", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => "/workspace/reports/weekly",
    });
    const grant = { path: globPath("/workspace/reports/*/"), access: "read" } as const;
    const sandbox = codexFsSandboxContext({ entries: [grant] });
    for (const name of ["reports/weekly", "reports/weekly/"]) {
      await expect(fileRpc(socket, "readDirectory", name, { sandbox })).resolves.toEqual({
        entries: [],
      });
    }
    await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    const denied = codexFsSandboxContext({
      entries: [grant, { path: globPath("/workspace/reports/week*/"), access: "deny" }],
    });
    await expect(
      fileRpc(socket, "readDirectory", "reports/weekly", { sandbox: denied }),
    ).rejects.toThrow("denied read access");
    expect(runShellCommand).toHaveBeenCalledTimes(2);
  });

  it("requires a grant for a distinct exposed single-mount physical path before enumeration", async () => {
    const runShellCommand = vi.fn();
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => ({
        policyPath: "/workspace/real",
        pinnedPath: "/workspace/host-alias",
        additionalPolicyPaths: ["/workspace/host-alias"],
      }),
    });
    const sandbox = codexFsSandboxContext({
      entries: ["requested", "real"].map((name) => ({
        path: { type: "path" as const, path: uri(name) },
        access: "read" as const,
      })),
    });
    await expect(fileRpc(socket, "readDirectory", "requested", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    expect(runShellCommand).not.toHaveBeenCalled();
    socket.close();
  });
  it("does not publish a recursive copy after disconnect during listing disposal", async () => {
    const disposal = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    const mkdirp = vi.fn();
    const socket = await connect({
      mkdirp,
      stat: async () => ({ type: "directory" as const, size: 0, mtimeMs: 0 }),
      runShellCommand: async (params) => {
        signal = params.signal;
        await disposal.promise;
        return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
    socket.send(
      JSON.stringify({
        id: 1,
        method: "fs/copy",
        params: { sourcePath: uri("reports"), destinationPath: uri("dest"), recursive: true },
      }),
    );
    await vi.waitFor(() => expect(signal?.aborted).toBe(false));
    const closed = waitForSocketClose(socket);
    socket.close();
    await closed;
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    disposal.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(mkdirp).not.toHaveBeenCalled();
  });
  it("requires the exposed physical spelling rather than a nested alias", async () => {
    const socket = await connect({
      runShellCommand: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
      resolveDirectoryReadPolicyPath: async () => ({
        policyPath: "/agent/docs",
        pinnedPath: "/workspace/public",
        additionalPolicyPaths: ["/workspace/public"],
      }),
    });
    const sandbox = codexFsSandboxContext({
      entries: [{ path: specialPath("project_roots"), access: "read" }],
    });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).resolves.toEqual({
      entries: [],
    });
  });

  it("honors a physical guest denial without disclosing the pinned path", async () => {
    const runShellCommand = vi.fn();
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => ({
        policyPath: "/workspace/public",
        pinnedPath: "/guest/docs",
      }),
    });
    const sandbox = codexFsSandboxContext({
      entries: [
        { path: specialPath("project_roots"), access: "read" },
        { path: globPath("/guest/*"), access: "deny" },
      ],
    });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toMatchObject({
      message: "Codex fs sandbox denied read access to /workspace/public",
    });
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it("checks every logical mount spelling before guest enumeration", async () => {
    const runShellCommand = vi.fn(async () => ({
      code: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => ({
        policyPath: "/workspace/public",
        pinnedPath: "/guest/docs",
        additionalPolicyPaths: ["/workspace/private/docs"],
      }),
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "public", { sandbox })).rejects.toThrow(
      "denied read access",
    );
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it("denies a bridge-resolved directory listing without exposing the canonical path", async () => {
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.from("fsecret.txt\0"),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => "/workspace/private",
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    let denial: unknown;
    try {
      await fileRpc(socket, "readDirectory", "allowed.txt", { sandbox: policy });
    } catch (error) {
      denial = error;
    }
    expect(denial).toBeInstanceOf(Error);
    expect((denial as Error).message).toBe(
      "Codex fs sandbox denied read access to /workspace/allowed.txt",
    );
    expect((denial as Error).message).not.toContain("/workspace/private");
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it("lists entries through the canonical read path using the guest backend", async () => {
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.from("fvisible.txt\0dsub\0"),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async ({ filePath }) =>
        filePath === "/workspace/alias/sub" ? "/workspace/public/canonical/sub" : filePath,
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/public" }, "read");
    await expect(
      fileRpc(socket, "readDirectory", "alias/sub", { sandbox: policy }),
    ).resolves.toEqual({
      entries: [
        { fileName: "visible.txt", isDirectory: false, isFile: true },
        { fileName: "sub", isDirectory: true, isFile: false },
      ],
    });
    expect(runShellCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["/workspace/alias/sub", "/workspace/public/canonical/sub"],
      }),
    );
  });

  it("lists a mount root with the canonical policy path", async () => {
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.from("fvisible.txt\0"),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async () => "/workspace",
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace" }, "read");
    await expect(fileRpc(socket, "readDirectory", "", { sandbox: policy })).resolves.toEqual({
      entries: [{ fileName: "visible.txt", isDirectory: false, isFile: true }],
    });
    expect(runShellCommand).toHaveBeenCalledWith(
      expect.objectContaining({ args: ["/workspace", "/workspace"] }),
    );
  });

  it("sanitizes directory resolver errors to the requested path", async () => {
    const socket = await connect({
      resolveDirectoryReadPolicyPath: async () => {
        throw new Error("Sandbox path escapes allowed mounts; canonical /secret/hidden");
      },
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/public" }, "read");
    let error: unknown;
    try {
      await fileRpc(socket, "readDirectory", "allowed.txt", { sandbox: policy });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Sandbox path escapes allowed mounts; cannot list directories: /workspace/allowed.txt",
    );
    expect((error as Error).message).not.toContain("/secret/hidden");
  });

  it("keeps guest shell listing when the bridge has no directory policy resolver", async () => {
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.from("fguest.txt\0"),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({ runShellCommand });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(fileRpc(socket, "readDirectory", "", { sandbox: policy })).resolves.toEqual({
      entries: [{ fileName: "guest.txt", isDirectory: false, isFile: true }],
    });
    expect(runShellCommand).toHaveBeenCalledWith(expect.objectContaining({ args: ["/workspace"] }));
  });

  it("denies recursive copy source admission before creating the destination", async () => {
    const mkdirp = vi.fn(async () => undefined);
    const runShellCommand = vi.fn(async () => ({
      stdout: Buffer.from("fsecret.txt\0"),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({
      mkdirp,
      runShellCommand,
      resolveDirectoryReadPolicyPath: async ({ filePath }) =>
        filePath === "/workspace/alias-dir" ? "/workspace/private" : filePath,
    });
    const policy = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    await expect(
      copy(socket, "alias-dir", "dest", { recursive: true, sandbox: policy }),
    ).rejects.toThrow("Codex fs sandbox denied read access");
    expect(mkdirp).not.toHaveBeenCalled();
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["dns", "Sandbox SSH could not resolve the hostname. Check the configured host and DNS."],
    ["refused", "Sandbox SSH connection refused. Check the SSH service and configured port."],
    ["timeout", "Sandbox SSH connection timed out. Check host availability and firewall rules."],
    ["routing", "Sandbox SSH destination unreachable. Check network connectivity and routing."],
  ] as const)(
    "redacts SSH %s during bootstrap and enumeration",
    async (sshConnectionReason, message) => {
      for (const bootstrap of [true, false]) {
        const failure = {
          code: 255,
          sshFailure: "SANDBOX_SSH_CONNECTION" as const,
          sshConnectionReason,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("private.example /secret"),
        };
        const socket = await connect({
          resolveDirectoryReadPolicyPath: async () => {
            if (bootstrap) {
              throw registerSandboxPublicGuidance(
                Object.assign(new Error("private.example /secret"), failure),
                fixtureSshGuidance(failure.sshFailure, sshConnectionReason)!,
              );
            }
            return "/workspace/reports";
          },
          runShellCommand: async () =>
            registerSandboxPublicGuidance(
              failure,
              fixtureSshGuidance(failure.sshFailure, sshConnectionReason)!,
            ),
        });
        const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
        await expect(
          fileRpc(socket, "readDirectory", "reports", { sandbox }),
        ).rejects.toMatchObject({ code: -32603, message });
        socket.close();
      }
    },
  );
  it.each([
    [
      "Could not resolve hostname private.example: Name or service not known",
      "SANDBOX_SSH_CONNECTION",
      "Sandbox connection failed. Retry or ask the operator to check connectivity.",
    ],
    [
      "Connection refused",
      "SANDBOX_SSH_CONNECTION",
      "Sandbox connection failed. Retry or ask the operator to check connectivity.",
    ],
    [
      'Load key "/private/identity": error in libcrypto\nPermission denied (publickey)',
      "SANDBOX_SSH_IDENTITY",
      "Sandbox SSH identity could not be loaded. Ask the operator to check the configured key format.",
    ],
    [
      "Permission denied (publickey)",
      "SANDBOX_SSH_AUTH",
      "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.",
    ],
    [
      "Host key verification failed",
      "SANDBOX_SSH_HOST_KEY",
      "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.",
    ],
    [
      "find: /private/storage: Input/output error",
      undefined,
      "Input/output error while listing /workspace/reports. Retry or ask the operator to check sandbox storage.",
    ],
    ["Not a directory", undefined, "Not a directory; cannot list directories: /workspace/reports"],
  ] as const)(
    "redacts enumeration failure after admission without inferring SSH from status: %s",
    async (diagnostic, sshFailure, message) => {
      const socket = await connect({
        resolveDirectoryReadPolicyPath: async () => "/workspace/reports",
        runShellCommand: async () => {
          const failure = {
            code: 255,
            sshFailure,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from("private.example: " + diagnostic),
          };
          const remedy = fixtureSshGuidance(sshFailure, undefined);
          return remedy ? registerSandboxPublicGuidance(failure, remedy) : failure;
        },
      });
      const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
      await expect(fileRpc(socket, "readDirectory", "reports", { sandbox })).rejects.toMatchObject({
        code: -32603,
        message,
      });
      socket.close();
    },
  );

  it("reports a guest non-directory without assuming the host directory is a link", async () => {
    const mkdirp = vi.fn(async () => undefined);
    const socket = await connect({
      mkdirp,
      stat: async () => ({ type: "directory", size: 0, mtimeMs: 0 }),
      resolveDirectoryReadPolicyPath: async () => null,
    });
    await expect(
      copy(socket, "alias-dir", "dest", {
        recursive: true,
        sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }),
      }),
    ).rejects.toThrow(
      "Copy source is unavailable as a directory in the sandbox. Choose a directory",
    );
    expect(mkdirp).not.toHaveBeenCalled();
    socket.close();
  });

  it("does not create a directory for a no-follow copy source", async () => {
    const mkdirp = vi.fn(async () => undefined);
    const socket = await connect({ mkdirp, resolveDirectoryReadPolicyPath: async () => null });
    await expect(
      copy(socket, "alias-dir", "dest", {
        recursive: true,
        sandbox: makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" }),
      }),
    ).rejects.toThrow("symbolic link");
    expect(mkdirp).not.toHaveBeenCalled();
  });

  it("ignores non-granting Codex fs sandbox special entries", async () => {
    const writeFile = vi.fn(async () => undefined);
    const socket = await connect({ writeFile });
    await write(
      socket,
      uri("allowed.txt"),
      "ok",
      codexFsSandboxContext({
        entries: [
          { path: specialPath("minimal"), access: "read" },
          { path: specialPath("unknown"), access: "read" },
          { path: specialPath("current_working_directory"), access: "write" },
        ],
      }),
    );
    expect(writeFile).toHaveBeenCalledWith({
      filePath: "/workspace/allowed.txt",
      data: Buffer.from("ok"),
      mkdir: false,
    });
  });

  it("fails closed for unsupported Codex fs sandbox glob classes", async () => {
    const readFile = vi.fn(async () => Buffer.from("ok"));
    const socket = await connect({ readFile });
    await expect(
      fileRpc(socket, "readFile", "key.pem", {
        sandbox: makeWorkspacePolicy(globPath("**/*.[Pp")),
      }),
    ).rejects.toThrow("fs sandbox glob character class must be closed");
    expect(readFile).not.toHaveBeenCalled();
  });

  it("fails closed for recursive removes below protected glob prefixes", async () => {
    const remove = vi.fn(async () => undefined);
    const socket = await connect({ remove });
    const policy = makeWorkspacePolicy(globPath("**/*.pem"));
    await expect(
      fileRpc(socket, "remove", "src", {
        recursive: true,
        force: true,
        sandbox: policy,
      }),
    ).rejects.toThrow("because /workspace/**/*.pem is not writable");
    expect(remove).not.toHaveBeenCalled();
  });

  it("routes recursive copies through the sandbox filesystem bridge", async () => {
    const copyFile = vi.fn(async () => undefined);
    const mkdirp = vi.fn(async () => undefined);
    const runShellCommand = vi.fn(async (params?: { args?: string[] }) => ({
      stdout: Buffer.from(
        params?.args?.[0] === "/workspace/source-dir/subdir"
          ? "fnested.txt\0"
          : "ffile.txt\0dsubdir\0",
      ),
      stderr: Buffer.alloc(0),
      code: 0,
    }));
    const socket = await connect({
      copyFile,
      mkdirp,
      runShellCommand,
      stat: async ({ filePath }) => ({
        type: filePath.endsWith("source-dir") || filePath.endsWith("subdir") ? "directory" : "file",
        size: 1,
        mtimeMs: 1,
      }),
    });
    await rpc(socket, "fs/copy", {
      sourcePath: "file:///workspace/source-dir",
      destinationPath: "file:///workspace/destination-dir",
      recursive: true,
    });
    for (const suffix of ["", "/subdir"]) {
      expect(mkdirp).toHaveBeenCalledWith({ filePath: `/workspace/destination-dir${suffix}` });
      expect(runShellCommand).toHaveBeenCalledWith(
        expect.objectContaining({ args: [`/workspace/source-dir${suffix}`] }),
      );
    }
    for (const file of ["file.txt", "subdir/nested.txt"]) {
      expect(copyFile).toHaveBeenCalledWith({
        sourcePath: `/workspace/source-dir/${file}`,
        destinationPath: `/workspace/destination-dir/${file}`,
        mkdir: true,
      });
    }
  });

  it("bounds buffered file copies when a sandbox bridge cannot stream them", async () => {
    const data = Buffer.from("copy me");
    const readFile = vi.fn(async () => data);
    const writeFile = vi.fn(async () => undefined);
    const sandbox = createSandboxContext({
      readFile,
      stat: async () => fileStat(data.byteLength),
      writeFile,
    });
    if (sandbox.fsBridge) {
      sandbox.fsBridge.copyFile = undefined;
    }
    const socket = await openSandboxSocket(sandbox);
    await copy(socket, "source.txt", "destination.txt");
    expect(readFile).toHaveBeenCalledWith({
      filePath: "/workspace/source.txt",
      maxBytes: 512 * 1024 * 1024,
    });
    expect(writeFile).toHaveBeenCalledWith({
      filePath: "/workspace/destination.txt",
      data,
      mkdir: true,
    });
  });

  it("bounds legacy whole-file reads within the sandbox filesystem bridge", async () => {
    const data = Buffer.from("bounded legacy read");
    const readFile = vi.fn(async () => data);
    const socket = await connect({
      readFile,
      stat: async () => fileStat(data.byteLength),
    });
    await expect(fileRpc(socket, "readFile", "note.txt")).resolves.toEqual({
      dataBase64: data.toString("base64"),
    });
    expect(readFile).toHaveBeenCalledWith({
      filePath: "/workspace/note.txt",
      maxBytes: 512 * 1024 * 1024,
    });
  });

  it("rejects oversized file reads before buffering through the fs bridge", async () => {
    const readFile = vi.fn(async () => Buffer.from("too-large"));
    const socket = await connect({
      readFile,
      stat: async () => fileStat(512 * 1024 * 1024 + 1),
    });
    await expect(fileRpc(socket, "readFile", "huge.bin")).rejects.toThrow(
      "file is too large to read through Codex sandbox exec-server",
    );
    expect(readFile).not.toHaveBeenCalled();
  });
});

describe("OpenClaw Codex sandbox exec-server filesystem streaming", () => {
  it("streams sandbox files through connection-owned Codex file handles", async () => {
    const data = Buffer.from("0123456789");
    const readFile = vi.fn(async () => data);
    const socket = await connect({
      readFile,
      stat: async () => fileStat(data.byteLength),
    });
    await expect(openFile(socket, "stream-1", uri("attachment.txt"))).resolves.toEqual({
      handleId: "stream-1",
    });
    for (const [offset, len, expected, eof] of [
      [6, 3, "678", false],
      [1, 2, "12", false],
      [8, 4, "89", true],
      [8, 2, "89", true],
      [0, 2, "01", false],
      [0, 10, "0123456789", true],
      [10, 2, "", true],
    ] as const) {
      await expect(readBlock(socket, "stream-1", offset, len)).resolves.toEqual(
        block(expected, eof),
      );
    }
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledWith({
      filePath: "/workspace/attachment.txt",
      maxBytes: data.byteLength,
      signal: expect.any(AbortSignal),
    });
    await expect(rpc(socket, "fs/close", { handleId: "stream-1" })).resolves.toEqual({});
    await expect(rpc(socket, "fs/close", { handleId: "stream-1" })).resolves.toEqual({});
    await expectError(readBlock(socket, "stream-1", 0, 1), -32004);
  });

  it("isolates file handles between authenticated exec-server connections", async () => {
    const readFile = vi.fn(async ({ filePath }: { filePath: string }) =>
      Buffer.from(filePath.endsWith("first.txt") ? "first" : "second"),
    );
    const sandbox = createSandboxContext({
      readFile,
      stat: async ({ filePath }) => ({
        type: "file",
        size: filePath.endsWith("first.txt") ? 5 : 6,
        mtimeMs: 1,
      }),
    });
    const client = createClient();
    await ensureCodexSandboxExecServerEnvironment({ client: client as never, sandbox });
    const first = await openSocket(execServerUrlFromClient(client));
    const second = await openSocket(execServerUrlFromClient(client));
    for (const socket of [first, second]) {
      await rpc(socket, "initialize", { clientName: "test" });
      socket.send(JSON.stringify({ method: "initialized" }));
    }
    await openFile(first, "shared-id", uri("first.txt"));
    await openFile(second, "shared-id", uri("second.txt"));
    await expect(readBlock(first, "shared-id", 0, 6)).resolves.toEqual(block("first", true));
    await expect(readBlock(second, "shared-id", 0, 7)).resolves.toEqual(block("second", true));
    await rpc(first, "fs/close", { handleId: "shared-id" });
    await expect(readBlock(second, "shared-id", 1, 2)).resolves.toEqual(block("ec", false));
    first.close();
    second.close();
  });

  it("enforces sandbox read policy before opening a streamed file", async () => {
    const readFile = vi.fn(async () => Buffer.from("secret"));
    const sandbox = createSandboxContext({ readFile });
    const socket = await openSandboxSocket(sandbox);

    await expect(
      rpc(socket, "fs/open", {
        handleId: "denied",
        path: "file:///workspace/private/secret.txt",
        sandbox: codexFsSandboxContext({
          entries: [
            { path: specialPath("root"), access: "read" },
            { path: globPath("private/*.txt"), access: "deny" },
          ],
        }),
      }),
    ).rejects.toThrow("Codex fs sandbox denied read access");
    expect(readFile).not.toHaveBeenCalled();
    socket.close();
  });

  it("rejects duplicate, oversized, and invalid sandbox file read handles", async () => {
    const data = Buffer.from("bounded");
    const socket = await connect({
      readFile: async () => data,
      stat: async () => fileStat(data.byteLength),
    });
    const path = "file:///workspace/bounded.txt";
    await rpc(socket, "fs/open", { handleId: "bounded", path });
    await expectError(rpc(socket, "fs/open", { handleId: "bounded", path }), -32600);
    await expectError(rpc(socket, "fs/open", { handleId: "x".repeat(33), path }), -32600);
    for (const params of [
      { handleId: "bounded", offset: -1, len: 1 },
      { handleId: "bounded", offset: 0, len: 0 },
      { handleId: "bounded", offset: 0, len: 1024 * 1024 + 1 },
    ]) {
      await expectError(rpc(socket, "fs/readBlock", params), -32600);
    }
    await expectError(readBlock(socket, "missing", 0, 1), -32004);
  });

  it("bounds grown sandbox files to their pre-reserved size and releases failed handles", async () => {
    const readFile = vi
      .fn(async (_params: { filePath: string; maxBytes?: number }) => Buffer.from("small"))
      .mockResolvedValueOnce(Buffer.from("grown!"));
    const socket = await connect({
      readFile,
      stat: async () => fileStat(5),
    });
    const params = { handleId: "growing", path: "file:///workspace/growing.txt" };
    await expectError(
      rpc(socket, "fs/open", params),
      -32600,
      "sandbox file read exceeds the per-connection buffered file limit",
    );
    expect(readFile).toHaveBeenNthCalledWith(1, {
      filePath: "/workspace/growing.txt",
      maxBytes: 5,
      signal: expect.any(AbortSignal),
    });
    await expect(rpc(socket, "fs/open", params)).resolves.toEqual({ handleId: "growing" });
    await expect(readBlock(socket, "growing", 0, 5)).resolves.toEqual(block("small", true));
  });

  it("caps pending sandbox stats and retains their slots until cancellation settles", async () => {
    const { run: stat, releases: releaseStats } = pendingIo<ReturnType<typeof fileStat>>();
    const signals = () => stat.mock.calls.flatMap(([{ signal }]) => (signal ? [signal] : []));
    const readFile = vi.fn(async () => Buffer.from("never read"));
    const socket = await connect({ readFile, stat });

    const responses = new Map<number, { error?: { code: number } }>();
    socket.on("message", (data) => {
      const response = JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as {
        id?: number;
        error?: { code: number };
      };
      if (typeof response.id === "number") {
        responses.set(response.id, response);
      }
    });
    for (let index = 0; index < 128; index += 1) {
      sendOpen(socket, 20_000 + index, `stat-${index}`, uri(`stat-${index}.bin`));
    }
    await vi.waitFor(() => expect(stat).toHaveBeenCalledTimes(128));
    expect(signals()).toHaveLength(128);
    expect(readFile).not.toHaveBeenCalled();
    await expect(rpc(socket, "fs/close", { handleId: "stat-0" })).resolves.toEqual({});
    expect(signals()[0]?.aborted).toBe(true);
    await expectError(openFile(socket, "stat-0", uri("reused.bin")), -32600);
    await expectError(
      openFile(socket, "stat-overflow", uri("overflow.bin")),
      -32600,
      "at most 128 file reads may be open per connection",
    );
    expect(stat).toHaveBeenCalledTimes(128);
    expect(readFile).not.toHaveBeenCalled();
    releaseStats.get("/workspace/stat-0.bin")?.(fileStat(1));
    await vi.waitFor(() => expect(responses.get(20_000)?.error?.code).toBe(-32004));
    sendOpen(socket, 30_000, "stat-0", "file:///workspace/recovered.bin");
    await vi.waitFor(() => expect(stat).toHaveBeenCalledTimes(129));
    expect(readFile).not.toHaveBeenCalled();
    const disconnected = waitForSocketClose(socket);
    socket.close();
    await disconnected;
    await vi.waitFor(() => {
      expect(signals()).toHaveLength(129);
      expect(signals().every((signal) => signal.aborted)).toBe(true);
    });
    for (const releaseStat of releaseStats.values()) {
      releaseStat(fileStat(1));
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("retains closed in-flight reservations until their sandbox reads settle", async () => {
    const halfBudget = 32 * 1024 * 1024;
    const { run: readFile, releases: releaseReads } = pendingIo<Buffer>();
    const socket = await connect({
      readFile,
      stat: async () => fileStat(halfBudget),
    });
    const first = openFile(socket, "first");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    const firstSignal = readFile.mock.calls[0]?.[0].signal;
    await expect(rpc(socket, "fs/close", { handleId: "first" })).resolves.toEqual({});
    expect(firstSignal?.aborted).toBe(true);
    await expectError(readBlock(socket, "first", 0, 1), -32004);
    await expectError(openFile(socket, "first"), -32600);
    const second = openFile(socket, "second");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    await expect(rpc(socket, "fs/close", { handleId: "second" })).resolves.toEqual({});
    expect(readFile.mock.calls[1]?.[0].signal?.aborted).toBe(true);
    await expectError(
      openFile(socket, "overflow"),
      -32600,
      "sandbox file read exceeds the per-connection buffered file limit",
    );
    expect(readFile).toHaveBeenCalledTimes(2);
    const firstSettled = expect(first).rejects.toMatchObject({ code: -32004 });
    releaseReads.get("/workspace/first.txt")?.(Buffer.from("first"));
    await firstSettled;
    const secondSettled = expect(second).rejects.toMatchObject({ code: -32004 });
    releaseReads.get("/workspace/second.txt")?.(Buffer.from("second"));
    await secondSettled;
    const recovered = openFile(socket, "first");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    releaseReads.get("/workspace/first.txt")?.(Buffer.from("first"));
    await expect(recovered).resolves.toEqual({ handleId: "first" });
  });

  it.each(["admission", "enumeration"])("aborts directory %s on disconnect", async (phase) => {
    const pending = Promise.withResolvers<void>();
    let active: AbortSignal | undefined;
    const runShellCommand = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      active = signal;
      await pending.promise;
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    const socket = await connect({
      runShellCommand,
      resolveDirectoryReadPolicyPath: async ({ signal }) => {
        if (phase === "admission") {
          active = signal;
          await pending.promise;
        }
        return "/workspace/reports";
      },
    });
    const sandbox = makeWorkspacePolicy({ type: "path", path: "file:///workspace/private" });
    socket.send(
      JSON.stringify({
        id: 1,
        method: "fs/readDirectory",
        params: { path: uri("reports"), sandbox },
      }),
    );
    await vi.waitFor(() => expect(active?.aborted).toBe(false));
    const closed = waitForSocketClose(socket);
    socket.close();
    await closed;
    await vi.waitFor(() => expect(active?.aborted).toBe(true));
    pending.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(runShellCommand).toHaveBeenCalledTimes(phase === "admission" ? 0 : 1);
  });
  it("aborts pending reads and never starts new sandbox reads after socket disconnect", async () => {
    const { run: readFile, releases: reads } = pendingIo<Buffer>();
    const { run: pendingStat, releases: stats } = pendingIo<ReturnType<typeof fileStat>>();
    const stat = vi.fn(({ filePath }: { filePath: string }) => {
      if (filePath.endsWith("stat-pending.txt")) {
        return pendingStat({ filePath });
      }
      return Promise.resolve({ type: "file" as const, size: 5, mtimeMs: 1 });
    });
    const socket = await connect({ readFile, stat });

    sendOpen(socket, 1, "pending", "file:///workspace/pending.txt");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    const signal = readFile.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);

    sendOpen(socket, 2, "stat-pending", "file:///workspace/stat-pending.txt");
    await vi.waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
    const disconnected = waitForSocketClose(socket);
    socket.close();
    await disconnected;
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    stats.get("/workspace/stat-pending.txt")?.(fileStat(5));
    reads.get("/workspace/pending.txt")?.(Buffer.from("small"));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});

// Independent simulated backend inputs; never copy the expected RPC output into a failure.
function fixtureCreationGuidance(code: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_UNTRUSTED_CREATION_SOURCE":
      return "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.";
    case "SANDBOX_CREATION_SOURCE_FILE":
      return "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.";
    case "SANDBOX_CREATION_SOURCE_PARENT":
      return "OpenShell creation source has an unsafe parent directory. Check parent ownership and remove group and other write access or choose a trusted directory.";
    case "SANDBOX_CREATION_SOURCE_UNREADABLE":
      return "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.";
    case "SANDBOX_ROOTFS_MISSING":
      return "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.";
    case "SANDBOX_CREATION_POLICY_MISSING":
      return "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.";
    case "SANDBOX_LOCAL_IMAGE_UNSUPPORTED":
      return "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.";
    case "SANDBOX_POLICY_STORAGE":
      return "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.";
    default:
      return undefined;
  }
}

const connectionGuidance = {
  dns: "Sandbox SSH could not resolve the hostname. Check the configured host and DNS.",
  refused: "Sandbox SSH connection refused. Check the SSH service and configured port.",
  timeout: "Sandbox SSH connection timed out. Check host availability and firewall rules.",
  routing: "Sandbox SSH destination unreachable. Check network connectivity and routing.",
};

/** Static public remedies for diagnosed SSH failures, including legacy code-only results. */
function fixtureSshGuidance(code: unknown, reason: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_SSH_HOST_KEY":
      return "Sandbox SSH host verification failed. Ask the operator to verify the host fingerprint and trusted host keys.";
    case "SANDBOX_SSH_AUTH":
      return "Sandbox SSH authentication failed. Ask the operator to check the SSH user and authorized key.";
    case "SANDBOX_SSH_IDENTITY":
      return "Sandbox SSH identity could not be loaded. Ask the operator to check the configured key format.";
    case "SANDBOX_SSH_CONNECTION":
      switch (reason) {
        case "dns":
        case "refused":
        case "timeout":
        case "routing":
          return connectionGuidance[reason];
        default:
          return "Sandbox connection failed. Retry or ask the operator to check connectivity.";
      }
    default:
      return undefined;
  }
}
