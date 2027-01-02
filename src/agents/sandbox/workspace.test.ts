import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { useWorkspaceFilesystemBlock } from "../../../test/helpers/workspace-filesystem-block.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
import { WorkspaceBootstrapSeedConflictError } from "../workspace-bootstrap-publish.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../workspace-bootstrap-read.js";
import * as workspaceFilesystem from "../workspace-filesystem.js";
import { holdWorkspacePreparationSnapshot } from "../workspace-preparation-queue.test-support.js";
import { WorkspaceAliasRepointedError } from "../workspace-state-identity.js";
import * as workspaceOwner from "../workspace.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_SOUL_FILENAME,
  ensureSandboxWorkspace,
} from "../workspace.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import * as engine from "./container-engine.js";
import * as sourceNamespace from "./docker-mount-source.js";
import { assertSharedSandboxMountPlan, prepareSandboxMountPlan } from "./mount-plan.js";
import * as podman from "./podman-runtime.js";
import { updateBrowserRegistry, updateRegistry } from "./registry.js";
import { acquireSandboxGatewayOwner } from "./registry.test-support.js";
import { resolvePreparedSandboxRuntimeStatus } from "./runtime-status.js";
import { resolveSandboxWorkspaceDir, resolveSandboxWorkspaceLayoutPaths } from "./shared.js";
import { captureSandboxStateOwner } from "./state-owner.js";
import {
  ensureSandboxWorkspaceLayout,
  resolveSandboxWorkspaceRefusal,
} from "./workspace-layout.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);
const filesystemBlock = useWorkspaceFilesystemBlock();

async function workspaceFixture(files: Record<string, string> = {}, rootMode?: number) {
  const root = tempDirs.make("openclaw-sandbox-workspace-");
  if (rootMode !== undefined) {
    await fs.chmod(root, rootMode);
  }
  const seed = path.join(root, "seed");
  const sandbox = path.join(root, "sandbox");
  await fs.mkdir(seed);
  await Promise.all(
    Object.entries(files).map(([name, text]) => fs.writeFile(path.join(seed, name), text)),
  );
  const read = (name = DEFAULT_AGENTS_FILENAME) => fs.readFile(path.join(sandbox, name), "utf8");
  return {
    root,
    seed,
    sandbox,
    read,
    agentsPath: path.join(sandbox, DEFAULT_AGENTS_FILENAME),
    prepare: () => ensureSandboxWorkspace(sandbox, seed, true),
    expectMissing: () => expect(read()).rejects.toThrow("no such file"),
  };
}

it.skipIf(process.platform === "win32").each([0o700, 0o755, 0o1770, 0o2775])(
  "preserves shared workspace ownership and mode %i only on first creation",
  async (mode) => {
    const { root, sandbox: dir } = await workspaceFixture({}, mode);
    const parent = await fs.stat(root);
    const prepare = () => ensureSandboxWorkspace(dir, undefined, true, undefined, undefined, {});
    await prepare();
    expect(await fs.stat(dir)).toMatchObject({
      uid: parent.uid,
      gid: parent.gid,
      mode: parent.mode,
    });
    await fs.chmod(dir, 0o700);
    const custom = await fs.stat(dir);
    await prepare();
    expect(await fs.stat(dir)).toMatchObject({ mode: custom.mode, ino: custom.ino });
    expect((await fs.stat(root)).mode).toBe(parent.mode);
  },
);

it.skipIf(
  process.platform !== "darwin" &&
    (process.platform !== "linux" || !fsSync.existsSync("/usr/bin/setfacl")),
)("uses an owner-prepared folder when the parent has an access control list", async () => {
  const { root, sandbox: dir } = await workspaceFixture({}, 0o770);
  if (process.platform === "darwin") {
    execFileSync("/bin/chmod", ["+a", "everyone allow readattr", root]);
  } else {
    execFileSync("/usr/bin/setfacl", ["-m", "d:g::r-x", root]);
  }
  const prepare = () => ensureSandboxWorkspace(dir, undefined, true, undefined, undefined, {});
  await expect(prepare()).rejects.toThrow("prepare the shared folder");
  expect(await fs.readdir(root)).toEqual(["seed"]);
  await fs.mkdir(dir, { mode: 0o700 });
  const prepared = await fs.stat(dir);
  await prepare();
  expect(await fs.stat(dir)).toMatchObject({ ino: prepared.ino, mode: prepared.mode });
});

async function sharedCreationFixture(mode: number, existing = false) {
  const { executeWorkspaceFilesystemOperation } = await import("../workspace-filesystem.worker.js");
  const { captureWorkspaceFilesystemEvidence } = await import("../workspace-state-guard.js");
  const { root, sandbox: dir } = await workspaceFixture({}, mode);
  if (existing) {
    await fs.mkdir(dir);
    await fs.chmod(dir, mode);
  }
  const filesystem = [await captureWorkspaceFilesystemEvidence(dir)];
  const prepare = (user?: string) =>
    executeWorkspaceFilesystemOperation(
      {
        type: "workspace",
        nativeMode: "auto",
        operation: { kind: "copy", dir, sharedNative: { user } },
        filesystem,
        decision: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      },
      () => {},
    );
  return { root, dir, prepare };
}

function denyOwnershipTransfer(handle: fs.FileHandle) {
  vi.spyOn(handle, "chown").mockRejectedValueOnce(
    Object.assign(new Error("denied"), { code: "EPERM" }),
  );
  return handle;
}

it.skipIf(process.platform === "win32").each([
  { mode: 0o2775, allowed: true },
  { mode: 0o3775, allowed: false },
  { mode: 0o2755, allowed: false },
])(
  "preserves shared group access when ownership cannot change under mode $mode",
  async ({ mode, allowed }) => {
    const { root, dir, prepare } = await sharedCreationFixture(mode);
    const parent = await fs.stat(root);
    const member = `${parent.uid + 2}:${parent.gid}`;
    const open = fs.open.bind(fs);
    using opening = vi.spyOn(fs, "open");
    opening.mockImplementationOnce(async (...args) => denyOwnershipTransfer(await open(...args)));
    using stat = vi.spyOn(fs, "stat");
    stat.mockResolvedValueOnce(Object.assign(parent, { uid: parent.uid + 1 }));
    const result = await prepare(member);
    if (allowed) {
      expect(result.type).toBe("workspace");
      expect(await fs.stat(dir)).toMatchObject({ gid: parent.gid, mode: parent.mode });
    } else {
      expect(result.type).toBe("workspace-failed");
      expect(await fs.readdir(root)).toEqual(["seed"]);
    }
  },
);

it.skipIf(process.platform === "win32").each([false, true])(
  "keeps directory ownership separate from group write access (existing %s)",
  async (existing) => {
    const { root, dir, prepare } = await sharedCreationFixture(0o2775, existing);
    const parent = await fs.stat(root);
    const gateway = parent.uid;
    const owner = gateway + 1;
    const otherGroup = parent.gid + 1;
    const open = fs.open.bind(fs);
    using opening = vi.spyOn(fs, "open");
    using stat = vi.spyOn(fs, "stat");
    const run = (user?: string) => {
      if (!existing) {
        opening.mockImplementationOnce(async (...args) =>
          denyOwnershipTransfer(await open(...args)),
        );
      }
      stat.mockResolvedValueOnce(Object.assign(parent, { uid: owner }));
      return prepare(user);
    };
    for (const user of [
      `${gateway}:${parent.gid}`,
      `${owner}:${parent.gid}`,
      `${gateway}:${otherGroup}`,
      `${owner}:${otherGroup}`,
      "team",
      undefined,
    ]) {
      expect(await run(user)).toMatchObject({
        type: "workspace-failed",
        error: { message: expect.stringContaining("prepare the shared folder") },
      });
      expect((await fs.readdir(root)).toSorted()).toEqual(
        existing ? ["sandbox", "seed"] : ["seed"],
      );
    }
    expect((await run(`${owner + 1}:${parent.gid}`)).type).toBe("workspace");
    expect(await fs.stat(dir)).toMatchObject({ uid: gateway, gid: parent.gid, mode: parent.mode });
  },
);

it.skipIf(process.platform === "win32")(
  "does not replace a shared folder restored during creation or publish partial permissions",
  async () => {
    const { root, dir, prepare } = await sharedCreationFixture(0o755);
    const open = fs.open.bind(fs);
    const restore = path.join(root, "restore");
    await fs.mkdir(restore, { mode: 0o700 });
    const restored = await fs.stat(restore);
    using opening = vi.spyOn(fs, "open");
    opening.mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const info = await handle.stat();
      vi.spyOn(handle, "stat").mockResolvedValueOnce(Object.assign(info, { gid: info.gid + 1 }));
      return denyOwnershipTransfer(handle);
    });
    expect((await prepare()).type).toBe("workspace-failed");
    expect((await fs.readdir(root)).toSorted()).toEqual(["restore", "seed"]);
    opening.mockImplementationOnce(async (...args) => {
      await fs.rename(restore, dir);
      return open(...args);
    });
    expect((await prepare()).type).toBe("workspace-failed");
    expect(await fs.stat(dir)).toMatchObject({
      ino: restored.ino,
      mode: restored.mode,
      gid: restored.gid,
    });
    expect((await fs.readdir(root)).toSorted()).toEqual(["sandbox", "seed"]);
  },
);

function waitForGate(
  gate: Promise<void>,
  task: Promise<unknown>,
  message: string,
  signal: AbortSignal,
) {
  return withinTest(awaitGateBeforeSettlement(gate, task, message), signal);
}

describe("sandbox workspace preparation", () => {
  async function setup(podmanUser?: string) {
    const { root, sandbox, seed } = await workspaceFixture();
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const config = {
      agents: {
        defaults: {
          skipBootstrap: true,
          sandbox: {
            mode: "all",
            workspaceRoot: sandbox,
            ...(podmanUser
              ? { scope: "shared" as const, backend: "podman", docker: { user: podmanUser } }
              : {}),
          },
        },
      },
    } as const;
    const cfg = resolveSandboxConfigForAgent(config, "main");
    const rawSessionKey = "agent:main:main";
    const runtime = resolvePreparedSandboxRuntimeStatus({
      cfg: config,
      sessionKey: rawSessionKey,
      preparedSessionEntry: null,
    });
    const layout = resolveSandboxWorkspaceLayoutPaths({ cfg, rawSessionKey, workspaceDir: seed });
    return {
      sandbox,
      dir: layout.workspaceDir,
      prepare: () =>
        ensureSandboxWorkspaceLayout(
          { config, workspaceDir: seed },
          { cfg, rawSessionKey, runtime },
        ),
    };
  }

  afterEach(() => vi.unstubAllEnvs());

  it.skipIf(process.platform === "win32")(
    "uses the Podman bind owner when a shared folder is reopened with keep-id",
    async () => {
      const uid = expectDefined(process.geteuid?.(), "host user");
      const user = `${uid + 2}:1000`;
      const { prepare } = await setup(user);
      using discovery = vi
        .spyOn(await import("./shared-workspace-transition.js"), "findSharedParent")
        .mockResolvedValue(undefined);
      using runtime = vi.spyOn(podman, "resolvePodmanSandboxRuntimeInfo");
      using filesystem = vi.spyOn(workspaceFilesystem, "runWorkspaceFilesystemOperation");
      const open = async (rootless: boolean, key = "local") => {
        runtime.mockResolvedValue({
          rootless,
          version: "6.2.1",
          machine: false,
          target: { key, globalArgs: [] },
        });
        filesystem.mockClear();
        await prepare();
        const copy = filesystem.mock.calls
          .map(([operation]) => operation)
          .find((op) => op.kind === "copy");
        return expectDefined(copy?.sharedNative, "shared workspace preparation").user;
      };
      expect(await open(false)).toBe(user);
      expect(discovery.mock.calls[0]?.[0]).toBe("podman");
      expect(await open(true)).toBe(String(uid));
      expect(await open(true, "socket:other")).toBeUndefined();
    },
  );

  it("keeps configured and default checkouts out of an existing team directory", async () => {
    const { sandbox } = await setup();
    const team = path.join(sandbox, "shared");
    const checkout = path.join(team, "checkout");
    const alias = path.join(path.dirname(sandbox), "other");
    await fs.mkdir(checkout, { recursive: true });
    await fs.symlink(checkout, alias, "junction");
    const refusal = (workspace: string) =>
      resolveSandboxWorkspaceRefusal(team, "shared", {
        config: { agents: { entries: { other: { workspace } } } },
      });
    await expect(refusal(checkout)).resolves.toMatch(/agent workspace/i);
    await expect(refusal(alias)).resolves.toMatch(/agent workspace/i);
    await expect(refusal(path.join(sandbox, "neighbor"))).resolves.toBeUndefined();
    vi.stubEnv("OPENCLAW_WORKSPACE_DIR", checkout);
    await expect(resolveSandboxWorkspaceRefusal(team, "shared", { config: {} })).resolves.toMatch(
      /agent workspace/i,
    );
  });

  it.each(["configured", "recorded"] as const)(
    "protects a different %s private root at shared allocation",
    async (source) => {
      const { sandbox, dir } = await setup();
      const team = path.join(path.dirname(sandbox), "team");
      const priv = path.join(team, "private");
      const child = path.join(sandbox, "shared");
      await fs.mkdir(child, { recursive: true });
      await fs.mkdir(team);
      const cfg = resolveSandboxConfigForAgent(
        {
          agents: {
            defaults: {
              sandbox: {
                mode: "all",
                workspaceRoot: sandbox,
                scope: "shared",
                workspaceAccess: "ro",
              },
            },
            entries:
              source === "configured"
                ? { other: { sandbox: { scope: "agent", workspaceRoot: priv } } }
                : {},
          },
        },
        "main",
      );
      if (source === "recorded") {
        await updateRegistry({
          sessionKey: "agent:other",
          containerName: "separate",
          image: "test",
          createdAtMs: 1,
          lastUsedAtMs: 1,
          workspaceDir: path.join(priv, path.basename(dir)),
        });
      }
      const docker = engine.DOCKER_SANDBOX_ENGINE;
      const plan = await prepareSandboxMountPlan({
        engine: docker,
        workspaceDir: child,
        agentWorkspaceDir: team,
        workdir: "/workspace",
        workspaceAccess: "ro",
      });
      const params = { scopeKey: "shared", workspaceDir: child, cfg };
      await expect(assertSharedSandboxMountPlan(params, docker, plan)).rejects.toThrow(
        /workspaceRoot/i,
      );
      const assets = path.join(team, "assets");
      await fs.mkdir(assets);
      const allowed = await prepareSandboxMountPlan({
        engine: docker,
        workspaceDir: child,
        agentWorkspaceDir: assets,
        workdir: "/workspace",
        workspaceAccess: "ro",
      });
      await expect(assertSharedSandboxMountPlan(params, docker, allowed)).resolves.toBeUndefined();
      await expect(
        assertSharedSandboxMountPlan(params, docker, allowed, [
          { type: "bind", source: team, destination: "/old", writable: false },
        ]),
      ).rejects.toThrow(/workspaceRoot/i);
    },
  );

  it.each([engine.DOCKER_SANDBOX_ENGINE, engine.PODMAN_SANDBOX_ENGINE])(
    "checks native $id aliases in planned and retained mounts",
    async (backend) => {
      const { sandbox } = await setup();
      const child = path.join(sandbox, "shared");
      const team = path.join(path.dirname(sandbox), "team");
      await fs.mkdir(child, { recursive: true });
      await fs.mkdir(team);
      const params = {
        scopeKey: "shared",
        workspaceDir: child,
        cfg: { workspaceAccess: "ro" as const },
      };
      using namespace = vi
        .spyOn(sourceNamespace, "resolveDockerSourceNamespace")
        .mockResolvedValue(undefined);
      const plan = await prepareSandboxMountPlan({
        engine: backend,
        workspaceDir: child,
        agentWorkspaceDir: team,
        workdir: "/workspace",
        workspaceAccess: "ro",
      });
      const root = await fs.realpath(sandbox);
      const assets = path.join(await fs.realpath(team), "assets");
      const read = fsSync.readFileSync;
      await withMockedPlatform("linux", async () => {
        let source = "/separate";
        using mounts = vi
          .spyOn(fsSync, "readFileSync")
          .mockImplementation((file, options) =>
            file === "/proc/self/mountinfo"
              ? [
                  "1 1 0:1 / / rw - overlay overlay rw",
                  "2 1 0:2 /private " + root + " rw - ext4 device rw",
                  "3 1 0:2 " + source + " " + assets + " rw - ext4 device rw",
                ].join("\n")
              : read(file, options),
          );
        await expect(assertSharedSandboxMountPlan(params, backend, plan)).resolves.toBeUndefined();
        source = "/private";
        await expect(assertSharedSandboxMountPlan(params, backend, plan)).rejects.toThrow(
          /workspaceRoot/,
        );
        await expect(
          assertSharedSandboxMountPlan(params, backend, { ...plan, binds: [] }, [
            { type: "bind", source: team, destination: "/agent", writable: false },
          ]),
        ).rejects.toThrow(/workspaceRoot/);
        expect(mounts).toHaveBeenCalled();
      });
      expect(namespace).toHaveBeenCalled();
    },
  );

  it.each(["container", "browser"])(
    "does not infer historical shared %s absence on the current daemon",
    async (kind) => {
      const { prepare } = await setup();
      const record = kind === "container" ? updateRegistry : updateBrowserRegistry;
      await record({
        sessionKey: "shared",
        containerName: "previous-shared",
        image: "test",
        createdAtMs: 1,
        lastUsedAtMs: 1,
        cdpPort: 9222,
      });
      using inspect = vi
        .spyOn(engine, "execContainer")
        .mockResolvedValue({ stdout: "", stderr: "No such container: previous-shared", code: 1 });
      await expect(prepare()).rejects.toThrow(/verify.*previous-shared/i);
      expect(inspect).not.toHaveBeenCalled();
    },
  );

  it.each(["container", "browser"])("waits for a shared %s to release the parent", async (kind) => {
    const { sandbox, dir, prepare } = await setup();
    await fs.mkdir(sandbox);
    const entry = {
      sessionKey: "shared",
      containerName: "previous-shared",
      image: "test",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    };
    if (kind === "browser") {
      await updateBrowserRegistry({
        ...entry,
        cdpPort: 9222,
        backendTarget: {
          key: "docker:original",
          globalArgs: ["--host", "unix:///tmp/fixture.sock"],
        },
      });
    } else {
      await updateRegistry({
        ...entry,
        backendTarget: {
          key: "docker:original",
          globalArgs: ["--host", "unix:///tmp/fixture.sock"],
        },
      });
    }
    using daemon = vi
      .spyOn(await import("./docker-persistent-target.js"), "assertDockerPersistentTargetCurrent")
      .mockResolvedValue(engine.DOCKER_SANDBOX_ENGINE);
    const alias = path.join(path.dirname(sandbox), "alias");
    await fs.symlink(sandbox, alias, "junction");
    using namespace = vi
      .spyOn(sourceNamespace, "resolveDockerSourceNamespace")
      .mockResolvedValue(undefined);
    using inspect = vi.spyOn(engine, "execContainer");
    const mounted = (id: string, source: string) => ({
      stdout: JSON.stringify({
        Id: id.repeat(64),
        State: { Running: false, Paused: false },
        Mounts: [{ Type: "bind", Source: source, Destination: "/workspace", RW: true }],
      }),
      stderr: "",
      code: 0,
    });
    inspect.mockResolvedValue(mounted("a", path.join(sandbox, "other")));
    await expect(resolveSandboxWorkspaceRefusal(dir)).resolves.toBeUndefined();
    if (kind === "browser") {
      expect(daemon).toHaveBeenCalled();
      expect(inspect.mock.calls[0]?.[0].globalArgs).toEqual(["--host", "unix:///tmp/fixture.sock"]);
    }
    inspect.mockResolvedValue(mounted("b", alias));
    await expect(prepare()).rejects.toThrow(/previous-shared.*recreate.*shared.*--runtime/i);
    expect(inspect).toHaveBeenCalledTimes(2);
    const host = path.join(path.dirname(sandbox), "host");
    namespace.mockResolvedValueOnce([
      { type: "bind", source: host, destination: await fs.realpath(sandbox), writable: true },
    ]);
    inspect.mockResolvedValue(mounted("c", host));
    await expect(prepare()).rejects.toThrow(/previous-shared.*recreate/i);
    const assets = path.join(host, "assets");
    inspect.mockResolvedValue(mounted("d", path.join(dir, "assets")));
    await expect(prepare()).rejects.toThrow(/previous-shared.*recreate/i);
    const root = await fs.realpath(sandbox);
    namespace.mockResolvedValueOnce([
      { type: "bind", source: host, destination: root, writable: true },
      {
        type: "bind",
        source: assets,
        destination: path.join(root, path.basename(dir), "assets"),
        writable: true,
      },
    ]);
    inspect.mockResolvedValue(mounted("e", assets));
    await expect(prepare()).rejects.toThrow(/previous-shared.*recreate/i);
    inspect.mockResolvedValue({ stdout: "", stderr: "permission denied", code: 1 });
    await expect(prepare()).rejects.toThrow(/verify.*previous-shared/i);
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    inspect.mockResolvedValue({
      stdout: "",
      stderr: "No such container: previous-shared",
      code: 1,
    });
    if (kind === "container") {
      using custody = vi
        .spyOn(await import("./persistent-exec.js"), "hasSandboxPersistentExecCustody")
        .mockResolvedValue(true);
      await expect(prepare()).rejects.toThrow(/previous-shared.*recreate/i);
      expect(custody).toHaveBeenCalledWith({ containerName: "previous-shared" });
    }
    using discovery = vi
      .spyOn(await import("./shared-workspace-transition.js"), "findSharedParent")
      .mockResolvedValue(undefined);
    await expect(prepare()).resolves.toMatchObject({ workspaceDir: dir });
    expect(discovery.mock.calls[0]?.[0]).toBe("docker");
  });

  it("cancels a stalled shared inspection and bounds requests without a caller signal", async () => {
    const { dir } = await setup();
    await updateRegistry({
      sessionKey: "shared",
      containerName: "stalled",
      backendTarget: { key: "docker:original", globalArgs: ["--host", "unix:///tmp/fixture.sock"] },
      image: "test",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    });
    using daemon = vi
      .spyOn(await import("./docker-persistent-target.js"), "assertDockerPersistentTargetCurrent")
      .mockResolvedValue(engine.DOCKER_SANDBOX_ENGINE);
    const stop = new AbortController();
    using inspect = vi
      .spyOn(engine, "execContainer")
      .mockImplementation(async (_engine, _args, options) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error("Missing deadline");
        }
        if (inspect.mock.calls.length === 1) {
          stop.abort(new Error("cancelled by caller"));
        }
        signal.throwIfAborted();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("inspection aborted")), {
            once: true,
          });
        });
      });
    await expect(
      resolveSandboxWorkspaceRefusal(dir, undefined, { abortSignal: stop.signal }),
    ).rejects.toThrow("cancelled by caller");
    await expect(
      resolveSandboxWorkspaceRefusal(dir, undefined, {
        config: { agents: { defaults: { timeoutSeconds: 1 } } },
      }),
    ).resolves.toMatch(/verify.*stalled/);
    expect(daemon.mock.calls[0]?.[1]).toBe(inspect.mock.calls[0]?.[2]?.signal);
    expect(daemon.mock.calls[1]?.[1]).toBe(inspect.mock.calls[1]?.[2]?.signal);
    expect(inspect.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
    inspect.mockResolvedValue({ stdout: "", stderr: "No such container: stalled", code: 1 });
    using timeout = vi.spyOn(AbortSignal, "timeout");
    for (const [seconds, ms] of [
      [undefined, 5000],
      [0, MAX_TIMER_TIMEOUT_MS],
      [-1, 5000],
      [120, 120000],
    ] as const) {
      timeout.mockClear();
      await expect(
        resolveSandboxWorkspaceRefusal(dir, undefined, {
          config: { agents: { defaults: { timeoutSeconds: seconds } } },
        }),
      ).resolves.toBeUndefined();
      expect(timeout).toHaveBeenCalledWith(ms);
      expect(daemon.mock.calls.at(-1)?.[1]).toBe(inspect.mock.calls.at(-1)?.[2]?.signal);
    }
  });

  it("reopens a private workspace on another disk and refuses a redirect into the team folder", async () => {
    const { sandbox, dir, prepare } = await setup();
    using discovery = vi
      .spyOn(await import("./shared-workspace-transition.js"), "findSharedParent")
      .mockResolvedValue(undefined);
    const disk = path.join(path.dirname(sandbox), "private-disk");
    await fs.mkdir(sandbox);
    await fs.mkdir(disk);
    await fs.writeFile(path.join(disk, "note"), "old");
    await fs.symlink(disk, dir, "junction");
    expect(await fs.readFile(path.join((await prepare()).workspaceDir, "note"), "utf8")).toBe(
      "old",
    );
    await fs.writeFile(path.join(dir, "reply"), "new");
    expect(await fs.realpath((await prepare()).workspaceDir)).toBe(await fs.realpath(disk));
    expect(discovery.mock.calls.map(([backend]) => backend)).toEqual(["docker", "docker"]);
    expect(await fs.readFile(path.join(disk, "reply"), "utf8")).toBe("new");
    await fs.unlink(dir);
    const team = resolveSandboxWorkspaceDir(sandbox, "shared");
    await fs.mkdir(team);
    await fs.symlink(team, dir, "junction");
    await expect(prepare()).rejects.toThrow(/symbolic link/i);
    expect(await fs.readdir(team)).toEqual([]);
  });

  it("leaves a redirected workspace and its target alone", async () => {
    const { sandbox, dir, prepare } = await setup();
    const target = path.join(sandbox, "other");
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, dir, "junction");
    await expect(prepare()).rejects.toThrow(/symbolic link/i);
    expect(await fs.readdir(target)).toEqual([]);
  });
});

describe("ensureSandboxWorkspace", () => {
  it("rejects released hosted custody while queued or during worker filesystem observation", async ({
    signal,
  }) => {
    for (const phase of ["queued", "worker-observation"] as const) {
      const { root, seed, sandbox } = await workspaceFixture({
        [DEFAULT_AGENTS_FILENAME]: "seeded-agents",
      });
      await fs.mkdir(sandbox);
      await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
        const owner = acquireSandboxGatewayOwner(root);
        const { assertCurrent: assertHost, stateOwnerPath } = await captureSandboxStateOwner();
        const guard = { assertHost, stateOwnerPath };
        const replacementGuard = vi.fn();
        const entered = createDeferred();
        let held: ReturnType<typeof holdWorkspacePreparationSnapshot> | undefined;
        let leader: ReturnType<typeof workspaceOwner.ensureAgentWorkspace> | undefined;
        let preparation: Promise<void> | undefined;
        try {
          if (phase === "queued") {
            held = holdWorkspacePreparationSnapshot(sandbox);
            leader = held.run(() => workspaceOwner.ensureAgentWorkspace({ dir: sandbox }));
            await held.ready(leader, signal);
          } else {
            void filesystemBlock.arm(sandbox, 1).then(() => entered.resolve());
          }
          preparation = ensureSandboxWorkspace(sandbox, seed, true, undefined, guard);
          void preparation.catch(() => undefined);
          if (phase === "queued") {
            guard.assertHost = replacementGuard;
          } else {
            await waitForGate(
              entered.promise,
              preparation,
              "Bootstrap skipped worker observation",
              signal,
            );
          }
          owner.release();
          filesystemBlock.release();
          held?.release();
          if (leader) {
            await expect(leader).resolves.toMatchObject({ dir: sandbox });
          }
          const result = await preparation.catch((error: unknown) => error);
          expect(await fs.readdir(sandbox)).toEqual([]);
          expect(result).toMatchObject({ code: "GATEWAY_STATE_OWNER_REQUIRED" });
          if (phase === "queued") {
            expect(replacementGuard).not.toHaveBeenCalled();
          }
        } finally {
          filesystemBlock.release();
          if (held) {
            await held.dispose([preparation]);
          } else {
            await preparation?.catch(() => {});
          }
          owner.release();
        }
      });
    }
  });

  it("keeps sandbox copying and scaffolding ahead of a later custom-purpose caller", async ({
    signal,
  }) => {
    const soul = "Synthetic sandbox persona.\n";
    const { seed, sandbox, read } = await workspaceFixture({ [DEFAULT_SOUL_FILENAME]: soul });
    const purpose = "Late custom owner";
    const copied = createDeferred();
    const release = createDeferred();
    const publish = workspaceFilesystem.runWorkspaceFilesystemOperation;
    let held = false;
    const copy = vi
      .spyOn(workspaceFilesystem, "runWorkspaceFilesystemOperation")
      .mockImplementation(async (...args) => {
        const result = await publish(...args);
        if (!held && args[0].kind === "copy" && args[0].dir === sandbox) {
          held = true;
          copied.resolve();
          await release.promise;
        }
        return result;
      });
    const preparing = ensureSandboxWorkspace(sandbox, seed);
    void preparing.catch(() => undefined);
    let follower: ReturnType<typeof workspaceOwner.ensureAgentWorkspace> | undefined;
    try {
      await waitForGate(copied.promise, preparing, "Sandbox seed was not copied", signal);
      follower = workspaceOwner.ensureAgentWorkspace({ dir: sandbox, purpose });
      void follower.catch(() => undefined);
      release.resolve();
      await expect(preparing).resolves.toBeUndefined();
      await expect(follower).rejects.toBeInstanceOf(WorkspaceBootstrapSeedConflictError);
      await expect(follower).rejects.toThrow("Existing AGENTS.md was preserved");
      expect(await read()).not.toContain(purpose);
      expect(await read(DEFAULT_SOUL_FILENAME)).toBe(soul);
    } finally {
      release.resolve();
      await Promise.allSettled([preparing, follower]);
      copy.mockRestore();
    }
  });

  it("keeps the copied workspace identity through ordinary preparation", async () => {
    const content = "Synthetic seed instructions.\n";
    const { root, seed } = await workspaceFixture({ [DEFAULT_AGENTS_FILENAME]: content });
    const original = path.join(root, "original");
    const replacement = path.join(root, "replacement");
    const alias = path.join(root, "workspace");
    await Promise.all([original, replacement].map((dir) => fs.mkdir(dir)));
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(original, alias, linkType);
    const copy = workspaceFilesystem.runWorkspaceFilesystemOperation;
    using _ = vi
      .spyOn(workspaceFilesystem, "runWorkspaceFilesystemOperation")
      .mockImplementationOnce(async (...args) => {
        const result = await copy(...args);
        await fs.unlink(alias);
        await fs.symlink(replacement, alias, linkType);
        return result;
      });

    await expect(ensureSandboxWorkspace(alias, seed, true)).rejects.toBeInstanceOf(
      WorkspaceAliasRepointedError,
    );
    expect(await fs.readFile(path.join(original, DEFAULT_AGENTS_FILENAME), "utf8")).toBe(content);
    expect(await fs.readdir(replacement)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("skips symlinked bootstrap seed files", async () => {
    const { root, seed, prepare, expectMissing } = await workspaceFixture();
    const outside = path.join(root, "outside-secret.txt");
    await fs.writeFile(outside, "secret", "utf-8");
    await fs.symlink(outside, path.join(seed, DEFAULT_AGENTS_FILENAME));

    await prepare();
    await expectMissing();
  });

  it.runIf(process.platform !== "win32")("skips hardlinked bootstrap seed files", async () => {
    const { root, seed, prepare, expectMissing } = await workspaceFixture();
    const outside = path.join(root, "outside-agents.txt");
    const linkedSeed = path.join(seed, DEFAULT_AGENTS_FILENAME);
    await fs.writeFile(outside, "outside", "utf-8");
    try {
      await fs.link(outside, linkedSeed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        return;
      }
      throw error;
    }

    await prepare();
    await expectMissing();
  });

  it("skips an oversized seed file but still seeds the others", async () => {
    const { prepare, read, expectMissing } = await workspaceFixture({
      [DEFAULT_AGENTS_FILENAME]: `## Startup\n\n` + "x".repeat(MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES),
      [DEFAULT_SOUL_FILENAME]: "seeded-soul",
    });
    await prepare();
    await expectMissing();
    await expect(read(DEFAULT_SOUL_FILENAME)).resolves.toBe("seeded-soul");
  });

  it("seeds a bootstrap file at the byte read limit", async () => {
    const content = "## Startup\n\nDo startup things.\n";
    const padding = "x".repeat(MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES - content.length);
    const { prepare, read } = await workspaceFixture({
      [DEFAULT_AGENTS_FILENAME]: content + padding,
    });
    await prepare();
    expect(await read()).toContain("Do startup things");
  });
});
