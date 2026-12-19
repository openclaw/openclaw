import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { readRegistryEntry, readSharedWorkspaceMigrations, updateRegistry } from "./registry.js";
import { acquireSandboxGatewayOwner } from "./registry.test-support.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";

const { spawnCommand } = vi.hoisted(() => ({ spawnCommand: vi.fn() }));
vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  spawnCommand,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const commandResult = (stdout = "", stderr = "") => ({
  failed: Boolean(stderr),
  isCanceled: false,
  exitCode: stderr ? 125 : 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});
afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { machine: false, recovery: "automatic", version: "5.1.0" },
  { machine: true, recovery: "automatic", version: "5.1.0" },
  { machine: false, recovery: "unsupported-restart", version: "5.0.0" },
  { machine: true, recovery: "unsupported-restart", version: "5.0.0" },
])(
  "recovers a HOST-pinned sandbox ($recovery, Machine: $machine)",
  async ({ machine, recovery, version }) => {
    vi.resetModules();
    const { ensureSandboxContainer, PODMAN_SANDBOX_ENGINE } = await import("./docker.js");
    const root = dirs.make("openclaw-podman-upgrade-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.spyOn(os, "homedir").mockReturnValue(root);
    const workspaceDir = path.join(root, "workspace");
    await fs.mkdir(workspaceDir);
    const sentinelPath = path.join(workspaceDir, "keep.txt");
    await fs.writeFile(sentinelPath, "Preserve workspace data across Podman recovery.\n");
    const snapshotWorkspace = async () => ({
      files: (await fs.readdir(workspaceDir)).toSorted(),
      sentinel: await fs.readFile(sentinelPath, "utf8"),
    });
    const originalWorkspace = await snapshotWorkspace();
    const sandbox = {
      mode: "all",
      backend: "podman",
      scope: "session",
      workspaceAccess: "rw",
      docker: { image: "openclaw-sandbox:test", containerPrefix: "upgrade-" },
    } as const;
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: path.join(root, "agent-workspace"), sandbox } },
    };
    setRuntimeConfigSnapshot(config);
    const cfg = resolveSandboxConfigForAgent(config);
    const scopeKey = "agent:main:upgrade";
    const containerName = buildSandboxContainerName("upgrade-podman-", slugifySessionKey(scopeKey));
    const oldUri = machine ? "ssh://core@127.0.0.1:61001/run/podman.sock" : "unix:///tmp/old.sock";
    const newUri = machine ? "ssh://core@127.0.0.1:61002/run/podman.sock" : "unix:///tmp/new.sock";
    const oldIdentity = machine ? "/tmp/old-machine-key" : "";
    const newIdentity = machine ? "/tmp/new-machine-key" : "";
    const target = (uri: string, identity: string) => ({
      key: `${machine ? "machine" : "socket"}:${createHash("sha256")
        .update(machine ? [uri, identity].join("\0") : uri)
        .digest("hex")
        .slice(0, 32)}`,
      globalArgs: ["--url", uri, ...(identity ? ["--identity", identity] : [])],
    });
    const oldTarget = target(oldUri, oldIdentity);
    const newTarget = target(newUri, newIdentity);
    vi.stubEnv("CONTAINER_HOST", oldUri);
    vi.stubEnv("CONTAINER_SSHKEY", oldIdentity);
    vi.stubEnv("CONTAINER_CONNECTION", "new-machine");
    const oldId = "a".repeat(64);
    const newId = "b".repeat(64);
    const unrelatedId = "c".repeat(64);
    const physical = new Map([
      [oldUri, new Map([[containerName, oldId]])],
      [newUri, new Map([["unrelated-runtime", unrelatedId]])],
    ]);
    const writablePath = "/var/lib/upgrade/keep.txt";
    const writableData = "Recover this stopped container's writable layer.\n";
    const states = new Map([
      [oldId, { running: true, restart: "always", files: new Map([[writablePath, writableData]]) }],
      [unrelatedId, { running: true, restart: "", files: new Map<string, string>() }],
    ]);
    const storeIdentity = (uri: string) =>
      createHash("sha256")
        .update(JSON.stringify([uri + "/storage", uri + "/run", "overlay"]))
        .digest("hex");
    const calls: string[][] = [];
    const commands = (action: string) => calls.filter((args) => args.includes(action));
    const metadata: Record<string, string> = {
      "--version": `podman version ${version}\n`,
      system: JSON.stringify([
        { Name: "old-machine", URI: oldUri, Identity: oldIdentity },
        { Name: "new-machine", URI: newUri, Identity: newIdentity, Default: true },
      ]),
      machine: JSON.stringify(
        [61001, 61002].map((port, index) => ({
          Name: index === 0 ? "old-machine" : "new-machine",
          Running: true,
          Port: port,
          RemoteUsername: "core",
          IdentityPath: index === 0 ? oldIdentity : newIdentity,
        })),
      ),
    };
    let oldUnreachable = false;
    spawnCommand.mockImplementation(async ([command, ...originalArgs]: string[]) => {
      expect(command).toBe("podman");
      calls.push(originalArgs);
      const pinned = originalArgs[0] === "--url";
      const uri = pinned
        ? expectDefined(originalArgs[1], "Podman --url value")
        : process.env.CONTAINER_CONNECTION
          ? newUri
          : oldUri;
      const args = originalArgs.slice(pinned ? (originalArgs[2] === "--identity" ? 4 : 2) : 0);
      const containers = expectDefined(physical.get(uri), "selected Podman store");
      if (Object.hasOwn(metadata, args[0]!)) {
        return commandResult(metadata[args[0]!]);
      }
      if (uri === oldUri && oldUnreachable) {
        return commandResult("", "connection refused");
      }
      if (args[0] === "info") {
        if (args.includes("{{json .Store}}")) {
          return commandResult(
            JSON.stringify({
              graphRoot: uri + "/storage",
              runRoot: uri + "/run",
              graphDriverName: "overlay",
            }),
          );
        }
        return commandResult(`true\ttrue\t\t${version}\n`);
      }
      if (args[0] === "ps") {
        expect(args).toContain("label=openclaw.sandbox=1");
        return commandResult([...containers].map(([name, id]) => `${id}\t${name}\t`).join("\n"));
      }
      if (args[0] === "inspect") {
        const selected = args.at(-1)!;
        const id =
          containers.get(selected) ?? [...containers.values()].find((value) => value === selected);
        if (!id) {
          return commandResult("", `no container with name or id ${args.at(-1)} found`);
        }
        const state = expectDefined(states.get(id), "Podman container state");
        const containerState = {
          Running: state.running,
          Paused: false,
          Pid: state.running ? 123 : 0,
        };
        if (args[2]?.includes("RestartPolicy")) {
          return commandResult(
            JSON.stringify({
              Name: [...containers].find(([, value]) => value === id)![0],
              AutoRemove: false,
              RestartPolicy: { Name: state.restart },
            }),
          );
        }
        if (args[2]?.includes('"State":{{json .State}}')) {
          return commandResult(
            JSON.stringify({
              Id: id,
              State: containerState,
              ReadonlyRootfs: false,
              Labels: {
                "openclaw.sessionKey": id === unrelatedId ? "agent:other:unrelated" : scopeKey,
              },
              Mounts:
                id === oldId
                  ? [
                      {
                        Type: "bind",
                        Source: workspaceDir,
                        Destination: cfg.docker.workdir,
                        RW: true,
                      },
                    ]
                  : [],
            }),
          );
        }
        const fields: Record<string, string> = {
          "{{.State.Running}}": String(state.running),
          "{{json .State}}": JSON.stringify(containerState),
          "{{.Id}}": id,
          "{{.ImageName}}\t{{.Image}}": `${cfg.docker.image}\tsha256:fixture`,
        };
        return commandResult(
          expectDefined(fields[args[2]!], `Unexpected inspection: ${args.join(" ")}`),
        );
      } else if (args[0] === "image") {
        return commandResult("sha256:fixture");
      } else if (args[0] === "update") {
        expect(args).toEqual(["update", "--restart=no", oldId]);
        if (version === "5.0.0") {
          return commandResult("", "Error: unknown flag: --restart");
        }
        states.get(oldId)!.restart = "no";
      } else if (args[0] === "stop") {
        expect(args).toEqual(["stop", "--time", "10", oldId]);
        states.get(oldId)!.running = false;
      } else if (args[0] === "rename") {
        const [, id, name] = args;
        expect(id).toBe(oldId);
        expect(containers.get(containerName)).toBe(id);
        expect(containers.has(name!)).toBe(false);
        containers.delete(containerName);
        containers.set(name!, id!);
      } else if (args[0] === "cp") {
        const [, source, destination] = args;
        expect(source).toBe(`${oldId}:${writablePath}`);
        expect([...containers.values()]).toContain(oldId);
        expect(states.get(oldId)!.running).toBe(false);
        await fs.writeFile(destination!, states.get(oldId)!.files.get(writablePath)!);
      } else if (args[0] === "rm") {
        const selected = args.at(-1)!;
        const removedName = [...containers].find(
          ([name, id]) => name === selected || id === selected,
        )?.[0];
        expect(removedName && containers.delete(removedName)).toBe(true);
        states.delete(selected);
      } else if (args[0] === "create") {
        expect(args).toContain("--name");
        const name = expectDefined(args[args.indexOf("--name") + 1], "Podman container name");
        expect(containers.has(name)).toBe(false);
        containers.set(name, newId);
        states.set(newId, { running: false, restart: "", files: new Map<string, string>() });
        return commandResult(newId);
      } else if (args[0] === "start") {
        const id = expectDefined(args[1], "Podman start identity");
        expect([...containers.values()]).toContain(id);
        states.get(id)!.running = true;
      } else {
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      }
      return commandResult();
    });
    const releasedEntry = {
      containerName,
      backendId: "podman",
      backendTarget: oldTarget,
      runtimeLabel: containerName,
      configLabelKind: "Image" as const,
      sessionKey: scopeKey,
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: cfg.docker.image,
      workspaceDir,
    };
    await updateRegistry(releasedEntry);
    const unrelatedEntry = {
      ...releasedEntry,
      containerName: "unrelated-runtime",
      runtimeLabel: "unrelated-runtime",
      sessionKey: "agent:other:unrelated",
      backendTarget: newTarget,
      workspaceDir: path.join(root, "unrelated-workspace"),
    };
    await updateRegistry(unrelatedEntry);
    const ensure = () =>
      ensureSandboxContainer({
        scopeKey,
        workspaceDir,
        agentWorkspaceDir: workspaceDir,
        cfg,
        engine: PODMAN_SANDBOX_ENGINE,
      });
    const runtime = {
      log: vi.fn(),
      error: vi.fn(),
      exit: (code: number): never => {
        throw new Error(`Unexpected CLI exit: ${code}`);
      },
    };
    const recreateOptions = { runtime: containerName, all: false, browser: false, force: true };
    const recreate = async () => {
      vi.resetModules();
      (await import("../../config/config.js")).setRuntimeConfigSnapshot(config);
      const { sandboxRecreateCommand } = await import("../../commands/sandbox.js");
      return sandboxRecreateCommand(recreateOptions, runtime);
    };
    const expectUntouched = async () => {
      expect(await snapshotWorkspace()).toEqual(originalWorkspace);
      expect(await readRegistryEntry("unrelated-runtime")).toEqual(unrelatedEntry);
      expect(physical.get(newUri)?.get("unrelated-runtime")).toBe(unrelatedId);
    };
    const expectRefusal = async () => {
      expect(await readRegistryEntry(containerName)).toEqual(releasedEntry);
      expect([...physical.get(oldUri)!]).toEqual([[containerName, oldId]]);
      expect(physical.get(newUri)?.size).toBe(1);
      expect(
        calls.some((args) =>
          ["rm", "create", "start", "exec", "update", "stop", "rename"].some((arg) =>
            args.includes(arg),
          ),
        ),
      ).toBe(false);
      await expectUntouched();
    };
    await expect(ensure()).rejects.toThrow("active Podman connection changed");
    await expectRefusal();
    await expect(recreate()).rejects.toThrow("active Podman connection changed");
    await expectRefusal();
    oldUnreachable = true;
    await expect(ensure()).rejects.toThrow("connection refused");
    await expectRefusal();
    vi.stubEnv("CONTAINER_CONNECTION", undefined);
    await expect(recreate()).rejects.toThrow("connection refused");
    await expectRefusal();

    oldUnreachable = false;
    if (recovery === "unsupported-restart") {
      using owner = acquireSandboxGatewayOwner(root);
      const { assertLegacySharedWorkspaceRetired } =
        await import("./shared-workspace-migration.js");
      await expect(
        assertLegacySharedWorkspaceRetired({
          cfg,
          config,
          rootDir: workspaceDir,
          workspaceDir: path.join(workspaceDir, "private"),
          scopeKey: "agent:main:next",
          assertCurrent: owner.assertCurrent,
        }),
      ).rejects.toThrow(`sandbox recreate --runtime ${containerName}`);
      expect(await readRegistryEntry(containerName)).toMatchObject(releasedEntry);
      expect(await readSharedWorkspaceMigrations()).toEqual([
        expect.objectContaining({
          id: oldId,
          phase: "pending",
          engineTarget: oldTarget,
          engineStore: storeIdentity(oldUri),
        }),
      ]);
      expect(await readSharedWorkspaceMigrations(undefined, true)).toEqual([]);
      expect([...physical.get(oldUri)!]).toEqual([[containerName, oldId]]);
      expect(states.get(oldId)).toMatchObject({ running: true, restart: "always" });
      expect(states.get(oldId)!.files.get(writablePath)).toBe(writableData);
      expect(commands("update")).toEqual([
        [...oldTarget.globalArgs, "update", "--restart=no", oldId],
      ]);
      expect(commands("stop")).toEqual([]);
      expect(commands("rename")).toEqual([]);
      expect(commands("rm")).toEqual([]);
      expect(commands("create")).toEqual([]);
      await expectUntouched();
    }
    if (recovery === "automatic") {
      using owner = acquireSandboxGatewayOwner(root);
      const { assertLegacySharedWorkspaceRetired } =
        await import("./shared-workspace-migration.js");
      await assertLegacySharedWorkspaceRetired({
        cfg,
        config,
        rootDir: workspaceDir,
        workspaceDir: path.join(workspaceDir, "private"),
        scopeKey: "agent:main:next",
        assertCurrent: owner.assertCurrent,
      });
      const retainedName = `openclaw-recovery-${oldId.slice(0, 40)}`;
      expect(await readRegistryEntry(containerName)).toBeNull();
      expect(await readSharedWorkspaceMigrations()).toEqual([]);
      expect(await readSharedWorkspaceMigrations(undefined, true)).toEqual([
        expect.objectContaining({
          id: oldId,
          containerName,
          createdAtMs: releasedEntry.createdAtMs,
          phase: "retained",
          retainedName,
          engineId: "podman",
          engineTarget: oldTarget,
          engineStore: storeIdentity(oldUri),
          runtime: { kind: "container", entry: releasedEntry },
        }),
      ]);
      expect(commands("update")).toEqual([
        [...oldTarget.globalArgs, "update", "--restart=no", oldId],
      ]);
      expect(commands("stop")).toEqual([[...oldTarget.globalArgs, "stop", "--time", "10", oldId]]);
      expect(commands("rename")).toEqual([
        [...oldTarget.globalArgs, "rename", oldId, retainedName],
      ]);
      expect(states.get(oldId)).toMatchObject({ running: false, restart: "no" });
      expect(physical.get(oldUri)?.get(retainedName)).toBe(oldId);
      expect(physical.get(oldUri)?.has(containerName)).toBe(false);
      const { execContainer } = await import("./container-engine.js");
      const { bindPodmanSandboxEngine } = await import("./podman-runtime.js");
      const recoveredPath = path.join(root, "retained-writable.txt");
      await execContainer(bindPodmanSandboxEngine(oldTarget), [
        "cp",
        `${oldId}:${writablePath}`,
        recoveredPath,
      ]);
      expect(await fs.readFile(recoveredPath, "utf8")).toBe(writableData);
      vi.stubEnv("CONTAINER_CONNECTION", "new-machine");
      await ensure();
      expect(await readRegistryEntry(containerName)).toMatchObject({
        backendTarget: newTarget,
        workspaceLayoutVersion: 1,
      });
      expect(physical.get(newUri)?.get(containerName)).toBe(newId);
      expect([...physical.get(oldUri)!]).toEqual([[retainedName, oldId]]);
      expect(physical.get(newUri)?.size).toBe(2);
      expect(commands("create")[0]!.slice(0, newTarget.globalArgs.length + 1)).toEqual([
        ...newTarget.globalArgs,
        "create",
      ]);
      expect(commands("start")).toEqual([[...newTarget.globalArgs, "start", newId]]);
      expect(commands("rm")).toEqual([]);
      await expectUntouched();
      return;
    }
    await expect(recreate()).rejects.toThrow(`remove that exact container`);
    expect(states.get(oldId)).toMatchObject({ running: true, restart: "always" });
    expect(commands("rm")).toEqual([]);
    const { execContainer } = await import("./container-engine.js");
    const { bindPodmanSandboxEngine } = await import("./podman-runtime.js");
    const originalEngine = bindPodmanSandboxEngine(oldTarget);
    states.get(oldId)!.running = false;
    const recoveredPath = path.join(root, "operator-recovered.txt");
    await execContainer(originalEngine, ["cp", `${oldId}:${writablePath}`, recoveredPath]);
    expect(await fs.readFile(recoveredPath, "utf8")).toBe(writableData);
    await execContainer(originalEngine, ["rm", "-f", oldId]);
    await recreate();
    expect(await readRegistryEntry(containerName)).toBeNull();
    expect(await readSharedWorkspaceMigrations()).toEqual([]);
    expect(commands("rm")).toEqual([[...oldTarget.globalArgs, "rm", "-f", oldId]]);
    expect(physical.get(oldUri)?.size).toBe(0);
    expect(physical.get(newUri)?.size).toBe(1);
    await expectUntouched();

    vi.stubEnv("CONTAINER_CONNECTION", "new-machine");
    await ensure();
    expect(await readRegistryEntry(containerName)).toMatchObject({ backendTarget: newTarget });
    const createPrefix = commands("create")[0]!.slice(0, newTarget.globalArgs.length + 1);
    expect(createPrefix).toEqual([...newTarget.globalArgs, "create"]);
    expect(commands("start")).toEqual([[...newTarget.globalArgs, "start", newId]]);
    expect(physical.get(newUri)?.get(containerName)).toBe(newId);
    expect(physical.get(newUri)?.size).toBe(2);
    await expectUntouched();
    expect(commands("rm")).toHaveLength(1);
  },
);
