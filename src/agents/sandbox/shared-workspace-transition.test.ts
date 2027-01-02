import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import * as commands from "./container-engine.js";
import * as sources from "./docker-mount-source.js";
import * as target from "./docker-persistent-target.js";
import * as persistent from "./persistent-exec.js";
import * as engines from "./podman-runtime.js";
import { acquireSandboxRuntimeUse } from "./registry-lifecycle.js";
import { readSharedSandboxMounts, updateBrowserRegistry, updateRegistry } from "./registry.js";
import { useSandboxRegistryState } from "./registry.test-support.js";
import { resolvePreparedSandboxRuntimeStatus } from "./runtime-status.js";
import { resolveSandboxWorkspaceDir } from "./shared.js";
import {
  ensureSandboxWorkspaceLayout,
  resolveSandboxWorkspaceRefusal,
} from "./workspace-layout.js";

const state = useSandboxRegistryState("openclaw-shared-upgrade-");

async function original(
  kind: "docker" | "browser" | "podman",
  savedRoot = "sandboxes",
  workspaceAccess: "none" | "ro" = "none",
  registered = true,
  scope: "agent" | "session" | "shared" | null = "shared",
) {
  const root = await fs.realpath(state.root);
  const workspaceRoot = path.join(root, "sandboxes");
  const workspaceDir = path.join(root, "agent");
  await fs.mkdir(workspaceDir);
  await fs.mkdir(workspaceRoot);
  const file = path.join(workspaceRoot, "owner.txt");
  await fs.writeFile(file, "owner");
  const config = {
    agents: {
      defaults: {
        skipBootstrap: true,
        sandbox: {
          mode: "all",
          scope: scope ?? undefined,
          backend: kind === "podman" ? "podman" : "docker",
          workspaceAccess,
          workspaceRoot,
        },
      },
    },
  } as const;
  const rawSessionKey = "agent:main:main";
  const cfg = resolveSandboxConfigForAgent(config, "main");
  const runtime = resolvePreparedSandboxRuntimeStatus({
    cfg: config,
    sessionKey: rawSessionKey,
    preparedSessionEntry: null,
  });
  const team = resolveSandboxWorkspaceDir(workspaceRoot, "shared");
  const id = "a".repeat(64);
  const entry = {
    sessionKey: "shared",
    containerName: "original-shared",
    image: "fixture",
    configHash: "original",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    workspaceDir: path.join(root, savedRoot),
    backendTarget:
      kind === "podman"
        ? { key: "local", globalArgs: [] }
        : { key: "docker:original", globalArgs: ["--host", "unix:///tmp/fixture.sock"] },
  };
  if (registered && kind === "browser") {
    await updateBrowserRegistry({ ...entry, cdpPort: 9222 });
  } else if (registered) {
    await updateRegistry({ ...entry, backendId: kind });
  }
  vi.spyOn(sources, "resolveDockerSourceNamespace").mockResolvedValue(undefined);
  vi.spyOn(engines, "validateSandboxContainerEngineTarget").mockResolvedValue();
  vi.spyOn(target, "assertDockerPersistentTargetCurrent").mockResolvedValue(
    commands.DOCKER_SANDBOX_ENGINE,
  );
  vi.spyOn(engines, "resolvePodmanSandboxRuntimeInfo").mockResolvedValue({
    target: { key: "local", globalArgs: [] },
    version: "6.2.1",
    rootless: false,
    machine: false,
  });
  vi.spyOn(target, "bindSelectedDockerDaemon").mockResolvedValue({
    engine: commands.DOCKER_SANDBOX_ENGINE,
    dockerDaemonId: "original",
  });
  const custody = vi.spyOn(persistent, "hasSandboxPersistentExecCustody").mockResolvedValue(false);
  const live = {
    Id: id,
    Name: kind === "podman" ? entry.containerName : "/" + entry.containerName,
    ExecIDs: [] as string[],
    State: { Running: true, Paused: false, Pid: 12, Restarting: false },
    AutoRemove: false,
    RestartPolicy: { Name: "no" },
    Mounts: [
      {
        Type: "bind",
        Source: workspaceRoot,
        Destination: "/workspace",
        RW: workspaceAccess !== "ro",
      },
    ],
    Labels: {
      "openclaw.sandbox": "1",
      "openclaw.sessionKey": "shared",
      "openclaw.configHash": "original",
      "openclaw.sandboxBrowser": kind === "browser" ? "1" : "0",
    },
  };
  const effects: string[][] = [];
  const inspect = vi.fn();
  const afterStop = vi.fn();
  const afterRename = vi.fn();
  const recovery = "openclaw-recovery-" + id;
  const occupied = vi.fn(() => false);
  vi.spyOn(commands, "execContainer").mockImplementation(async (_engine, args, options) => {
    if (args[0] === "info") {
      return { code: 0, stdout: "original", stderr: "" };
    }
    if (args[0] === "ps") {
      expect(args).toContain("label=openclaw.sessionKey=shared");
      return { code: 0, stdout: live.Id + " " + live.Name.replace(/^\//, ""), stderr: "" };
    }
    if (args[0] === "inspect") {
      inspect();
      const name = args.at(-1);
      if (name === recovery && occupied()) {
        return {
          code: 0,
          stdout: JSON.stringify({ ...live, Id: "c".repeat(64), Name: recovery }),
          stderr: "",
        };
      }
      if (name !== live.Id && name !== live.Name.replace(/^\//, "")) {
        return { code: 1, stdout: "", stderr: "No such container" };
      }
      return { code: 0, stdout: JSON.stringify(live), stderr: "" };
    }
    effects.push(args);
    if (args[0] === "rename" && args[1] === id && args[2] === recovery && !live.State.Running) {
      options?.assertCurrent?.();
      live.Name = kind === "podman" ? recovery : "/" + recovery;
      afterRename();
      return { code: 0, stdout: id, stderr: "" };
    }
    if (args[0] !== "stop" || args.at(-1) !== id) {
      throw new Error("Unexpected runtime mutation");
    }
    options?.assertCurrent?.();
    live.State.Running = false;
    live.State.Pid = 0;
    afterStop();
    return { code: 0, stdout: id, stderr: "" };
  });
  const prepare = async (abortSignal?: AbortSignal, workspaceRootOverride?: string) => {
    using lifetime = new DisposableStack();
    return await ensureSandboxWorkspaceLayout(
      { config, workspaceDir, abortSignal },
      {
        cfg: workspaceRootOverride ? { ...cfg, workspaceRoot: workspaceRootOverride } : cfg,
        rawSessionKey,
        runtime,
      },
      undefined,
      lifetime,
    );
  };
  return {
    id,
    live,
    inspect,
    afterStop,
    afterRename,
    occupied,
    recovery,
    transition: [
      ["stop", id],
      ["rename", id, recovery],
    ],
    custody,
    effects,
    team,
    config,
    prepare,
    read: () => resolveSandboxWorkspaceRefusal(team, "shared", { config }),
    file,
  };
}

it.each([
  ["docker", "agent"],
  ["podman", "session"],
  ["docker", null],
] as const)(
  "checks the selected %s engine after leaving shared scope for %s",
  async (kind, scope) => {
    const { prepare, effects, live, team } = await original(
      kind,
      "sandboxes",
      "none",
      false,
      scope,
    );
    await expect(prepare()).rejects.toThrow(/unregistered/i);
    expect(await fs.readdir(path.dirname(team))).toEqual(["owner.txt"]);
    expect(await readSharedSandboxMounts()).toEqual([]);
    live.State.Running = false;
    live.State.Pid = 0;
    const { workspaceDir } = await prepare();
    expect(workspaceDir).not.toBe(team);
    expect((await fs.stat(workspaceDir)).isDirectory()).toBe(true);
    expect(effects).toEqual([]);
  },
);

it.each(["docker", "browser", "podman"] as const)(
  "keeps overlapping work out of an unregistered %s parent without taking ownership",
  async (kind) => {
    const { config, live, effects, prepare, team, custody } = await original(
      kind,
      "sandboxes",
      "none",
      false,
    );
    const alias = path.join(state.root, "alias");
    await fs.symlink(path.dirname(team), alias, "junction");
    const guest = resolveSandboxWorkspaceDir(alias, "agent:private");
    const files = () => resolveSandboxWorkspaceRefusal(guest, "agent:private", { config });
    await expect(files()).resolves.toMatch(/unregistered/i);
    await expect(prepare()).rejects.toThrow(/unregistered/i);
    expect(await fs.readdir(alias)).toEqual(["owner.txt"]);
    expect(await readSharedSandboxMounts()).toEqual([]);
    await expect(
      resolveSandboxWorkspaceRefusal(path.join(state.root, "other"), "agent:private", { config }),
    ).resolves.toBeUndefined();
    live.State.Running = false;
    live.State.Pid = 0;
    live.RestartPolicy.Name = "always";
    await expect(files()).resolves.toMatch(/unregistered/i);
    live.RestartPolicy.Name = "no";
    custody.mockResolvedValueOnce(true);
    await expect(files()).resolves.toMatch(/unregistered/i);
    await expect(files()).resolves.toBeUndefined();
    expect((await prepare()).workspaceDir).toBe(team);
    expect(effects).toEqual([]);
  },
);

it.each([
  ["docker", "none"],
  ["browser", "none"],
  ["podman", "none"],
  ["docker", "ro"],
  ["browser", "ro"],
  ["podman", "ro"],
] as const)(
  "retains the original %s with %s access and opens Files only after a verified stop",
  async (kind, access) => {
    const fixture = await original(kind, "sandboxes", access);
    const { effects, id, live, team } = fixture;
    expect(await fixture.read()).toBeTruthy();
    expect(effects).toEqual([]);
    expect((await fixture.prepare()).workspaceDir).toBe(team);
    expect(await fixture.read()).toBeUndefined();
    expect((await fixture.prepare()).workspaceDir).toBe(team);
    expect(effects).toEqual(fixture.transition);
    expect(live.Mounts[0]?.RW).toBe(access !== "ro");
    expect((await readSharedSandboxMounts())[0]?.entry).toMatchObject({
      containerName: fixture.recovery,
      retainedFrom: "original-shared",
      instanceId: id,
      workspaceDir: path.dirname(team),
    });
    expect(await fs.readFile(fixture.file, "utf8")).toBe("owner");
    await expect(fs.access(path.join(team, "owner.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    live.State.Running = true;
    live.State.Pid = 15;
    expect(await fixture.read()).toBeTruthy();
    live.Id = "b".repeat(64);
    await expect(fixture.prepare()).rejects.toThrow(/openclaw-recovery/);
    expect(effects).toHaveLength(2);
  },
);

it.each(["docker", "browser"] as const)(
  "keeps the original %s out of older cleanup even if stop is interrupted",
  async (kind) => {
    const fixture = await original(kind);
    const prior = expectDefined((await readSharedSandboxMounts())[0], "original registration");
    const { db } = openOpenClawStateDatabase();
    const cleanupTargets = () =>
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<DB>(db)
          .selectFrom("sandbox_registry_entries")
          .select("container_name")
          .where("registry_kind", "in", ["container", "browser"]),
      ).rows;
    expect(cleanupTargets()).toEqual([{ container_name: "original-shared" }]);
    fixture.afterStop.mockImplementationOnce(() => {
      throw new Error("stop interrupted");
    });
    await expect(fixture.prepare()).rejects.toThrow(/original-shared/);
    expect(cleanupTargets()).toEqual([]);
    await expect(
      prior.kind === "browser" ? updateBrowserRegistry(prior.entry) : updateRegistry(prior.entry),
    ).rejects.toThrow(/retained for recovery/);
    expect((await fixture.prepare()).workspaceDir).toBe(fixture.team);
    expect((await readSharedSandboxMounts())[0]?.entry).toMatchObject({
      instanceId: fixture.id,
      retainedParent: true,
      lastUsedAtMs: 1,
    });
    expect(cleanupTargets()).toEqual([]);
  },
);

it.each(["docker", "browser", "podman"] as const)(
  "keeps the original %s recoverable across a name collision and interrupted rename",
  async (kind) => {
    const fixture = await original(kind);
    fixture.occupied.mockReturnValue(true);
    await expect(fixture.prepare()).rejects.toThrow(/original-shared/);
    expect(fixture.effects).toEqual([]);
    fixture.occupied.mockReturnValue(false);
    fixture.afterRename.mockImplementationOnce(() => {
      throw new Error("lost rename receipt");
    });
    await expect(fixture.prepare()).rejects.toThrow(/original-shared/);
    expect(fixture.effects).toEqual(fixture.transition);
    expect(await fixture.read()).toBeTruthy();
    await fixture.prepare();
    const [runtime] = await readSharedSandboxMounts();
    expect(runtime?.entry).toMatchObject({
      containerName: fixture.recovery,
      instanceId: fixture.id,
      retainedFrom: "original-shared",
    });
    await fixture.prepare();
    expect(fixture.effects).toEqual(fixture.transition);
  },
);

it("preserves the original on first shared use after a root change", async () => {
  const fixture = await original("docker");
  const next = path.join(state.root, "changed");
  expect((await fixture.prepare(undefined, next)).workspaceDir).toBe(
    resolveSandboxWorkspaceDir(next, "shared"),
  );
  expect(fixture.effects).toEqual(fixture.transition);
  expect(await fs.readFile(fixture.file, "utf8")).toBe("owner");
});

it.each([
  ["C:/Users/Example/project", "C:/users/example/project", true],
  ["C:/Users/Example/project", "C:/Users/Example/other", false],
  ["/Users/Example/project", "/users/example/project", false],
] as const)("checks translated legacy source %s against %s", async (source, inspected, matches) => {
  const fixture = await original("docker");
  vi.mocked(sources.resolveDockerSourceNamespace).mockResolvedValue([
    { type: "bind", source, destination: path.dirname(fixture.team), writable: true },
  ]);
  expectDefined(fixture.live.Mounts[0], "original bind").Source = inspected;
  if (matches) {
    expect((await fixture.prepare()).workspaceDir).toBe(fixture.team);
  } else {
    await expect(fixture.prepare()).rejects.toThrow(/Cannot verify the shared container/);
    expect(
      await resolveSandboxWorkspaceRefusal(
        path.join(path.dirname(fixture.team), "private"),
        "session",
      ),
    ).toBeUndefined();
  }
  expect(fixture.effects).toEqual(matches ? fixture.transition : []);
});

it("retains a shared parent recorded through an alias", async () => {
  const fixture = await original("docker", "alias");
  await fs.symlink(path.dirname(fixture.team), path.join(state.root, "alias"), "junction");
  expect((await fixture.prepare()).workspaceDir).toBe(fixture.team);
  expect(fixture.effects).toEqual(fixture.transition);
  expect(await fixture.read()).toBeUndefined();
  expect(await fs.readFile(fixture.file, "utf8")).toBe("owner");
});

it("does not stop an overlapping mount registered for a different parent", async () => {
  const fixture = await original("docker", "other");
  await fs.mkdir(path.join(state.root, "other"));
  await expect(fixture.prepare()).rejects.toThrow(/still mounts a private workspace/);
  expect(fixture.effects).toEqual([]);
});

it("recreates only the retained Podman generation by ID", async () => {
  const fixture = await original("podman");
  await fixture.prepare();
  setRuntimeConfigSnapshot({});
  const { sandboxRecreateCommand } = await import("../../commands/sandbox.js");
  const retained = await readSharedSandboxMounts();
  const name = fixture.live.Name;
  const runtime = {
    log: vi.fn(),
    error: vi.fn(),
    exit: (code: number): never => {
      throw new Error("exit " + code);
    },
  };
  const recreate = () =>
    sandboxRecreateCommand(
      { session: "shared", runtime: name, all: false, browser: false, force: true },
      runtime,
    );
  const removals: string[][] = [];
  let removed = false;
  vi.mocked(commands.execContainer).mockImplementation(async (_engine, args) => {
    if (args[0] === "rm") {
      removals.push(args);
      removed = true;
      return { code: 0, stdout: fixture.id, stderr: "" };
    }
    return removed
      ? { code: 1, stdout: "", stderr: "no such container" }
      : { code: 0, stdout: JSON.stringify(fixture.live), stderr: "" };
  });
  fixture.live.Id = "b".repeat(64);
  await expect(recreate()).rejects.toThrow("exit 1");
  expect(removals).toEqual([]);
  expect(await readSharedSandboxMounts()).toEqual(retained);
  fixture.live.Id = fixture.id;
  await recreate();
  expect(removals).toEqual([["rm", "-f", fixture.id]]);
  expect(await readSharedSandboxMounts()).toEqual([]);
  expect(await fs.readFile(fixture.file, "utf8")).toBe("owner");
});

it.each(["inspect", "info"])(
  "retains the shared browser if post-removal %s exceeds the inspection deadline",
  async (stall) => {
    const { live, id } = await original("browser");
    const { removeSharedSandboxBrowser } = await import("./manage.js");
    const runtime = (await readSharedSandboxMounts())[0];
    if (runtime?.kind !== "browser") {
      throw new Error("Expected shared browser");
    }
    let removed = false;
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    using budget = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (removed && ms === 3210 ? deadline.signal : timeout(ms)));
    vi.mocked(commands.execContainer).mockImplementation(async (_engine, args, options) => {
      if (removed && args[0] === stall) {
        deadline.abort(new Error("confirmation expired"));
        options?.signal?.throwIfAborted();
      }
      if (args[0] === "info") {
        return { code: 0, stdout: "original", stderr: "" };
      }
      if (args[0] === "inspect") {
        return removed
          ? { code: 1, stdout: "", stderr: "No such container" }
          : { code: 0, stdout: JSON.stringify(live), stderr: "" };
      }
      expect(args).toEqual(["rm", "-f", id]);
      removed = true;
      return { code: 0, stdout: id, stderr: "" };
    });
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "sandbox.inspect": 3210 }));
    try {
      await expect(removeSharedSandboxBrowser(runtime.entry, () => {})).rejects.toThrow(
        "confirmation expired",
      );
      expect(budget).toHaveBeenCalledWith(3210);
      expect(await readSharedSandboxMounts()).toEqual([runtime]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("leaves the parent untouched while held, under command custody or unsafe to stop", async () => {
  const { live, prepare, effects, custody, team } = await original("docker");
  {
    using active = new DisposableStack();
    active.use(await acquireSandboxRuntimeUse({ scopeKey: "shared" }));
    await expect(prepare()).rejects.toThrow(/original-shared/);
  }
  custody.mockResolvedValue(true);
  await expect(prepare()).rejects.toThrow(/original-shared/);
  custody.mockResolvedValue(false);
  live.ExecIDs.push("active");
  await expect(prepare()).rejects.toThrow(/original-shared/);
  live.ExecIDs = [];
  live.State.Paused = true;
  await expect(prepare()).rejects.toThrow(/original-shared/);
  live.State.Paused = false;
  live.AutoRemove = true;
  await expect(prepare()).rejects.toThrow(/original-shared/);
  live.AutoRemove = false;
  live.RestartPolicy.Name = "always";
  await expect(prepare()).rejects.toThrow(/original-shared/);
  expect(effects).toEqual([]);
  await expect(fs.access(team)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rechecks cancellation and the original identity before stopping", async () => {
  const { live, inspect, prepare, effects } = await original("docker");
  const cancel = new AbortController();
  inspect.mockImplementationOnce(() => cancel.abort(new Error("turn ended")));
  await expect(prepare(cancel.signal)).rejects.toThrow("turn ended");
  inspect
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      live.Id = "b".repeat(64);
    });
  await expect(prepare()).rejects.toThrow(/original-shared/);
  expect(effects).toEqual([]);
});

it("keeps a retained parent blocked when the daemon still reports a live process", async () => {
  const fixture = await original("browser");
  fixture.afterStop.mockImplementation(() => {
    fixture.live.State.Pid = 22;
  });
  await expect(fixture.prepare()).rejects.toThrow(/original-shared/);
  expect(await fixture.read()).toBeTruthy();
  expect(fixture.effects).toEqual([["stop", fixture.id]]);
  await expect(fs.access(fixture.team)).rejects.toMatchObject({ code: "ENOENT" });
});
