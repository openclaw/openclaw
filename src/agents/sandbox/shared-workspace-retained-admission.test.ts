import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { resolveSandboxConfigForAgent } from "./config.js";
import { DOCKER_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import {
  readRegistry,
  readSharedWorkspaceMigrations,
  updateRegistry,
  writeSharedWorkspaceMigration,
} from "./registry.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import {
  assertLegacySharedWorkspaceRetired,
  createSharedWorkspaceMigrationInventory,
} from "./shared-workspace-migration.js";
import type { SharedWorkspaceRuntime } from "./shared-workspace-migration.types.js";
import { createSharedWorkspaceMigration } from "./shared-workspace-retirement.js";

const receiptReads = vi.hoisted(() => ({ enabled: false, current: 0, target: 0 }));

vi.mock("./registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./registry.js")>();
  return {
    ...actual,
    readSharedWorkspaceMigrations: async (
      ...args: Parameters<typeof actual.readSharedWorkspaceMigrations>
    ) => {
      const entries = await actual.readSharedWorkspaceMigrations(...args);
      if (!receiptReads.enabled || !args[2]?.current) {
        return entries;
      }
      receiptReads.current++;
      for (const entry of entries) {
        const engineTarget = entry.engineTarget;
        Object.defineProperty(entry, "engineTarget", {
          configurable: true,
          enumerable: true,
          get() {
            receiptReads.target++;
            return engineTarget;
          },
        });
      }
      return entries;
    },
  };
});

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));
vi.mock("./docker-mount-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-mount-source.js")>()),
  resolveDockerSourceNamespace: vi.fn(async () => undefined),
}));

const state = useSandboxRegistryState("shared-retained-admission-");
const target = {
  key: "docker:retained-admission-daemon",
  globalArgs: ["--host", "unix:///tmp/openclaw-retained-admission.sock"],
};
const runtimes = new Map<
  string,
  {
    name: string;
    endpoint: string;
    mountSources: string[];
    running?: boolean;
    unavailable?: boolean;
    sessionKey?: string;
  }
>();

beforeEach(() => {
  receiptReads.enabled = false;
  receiptReads.current = 0;
  receiptReads.target = 0;
  runtimes.clear();
  vi.stubEnv("DOCKER_HOST", target.globalArgs[1]);
  vi.stubEnv("DOCKER_CONTEXT", "");
  vi.mocked(resolveDockerSourceNamespace).mockReset().mockResolvedValue(undefined);
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (_engine, args) => {
      if (args[0] === "info") {
        if (_engine.globalArgs?.includes("unix:///tmp/unavailable-retained.sock")) {
          throw new Error("original daemon unavailable");
        }
        return { stdout: "retained-admission-daemon", stderr: "", code: 0 };
      }
      if (args[0] === "ps") {
        return {
          stdout: [...runtimes]
            .filter(([, runtime]) => _engine.globalArgs?.includes(runtime.endpoint))
            .map(([id, runtime]) => `${id}\t${runtime.name}`)
            .join("\n"),
          stderr: "",
          code: 0,
        };
      }
      const id = args.at(-1)!;
      const runtime = runtimes.get(id);
      if (args[0] !== "inspect" || !runtime) {
        throw new Error(`Unexpected container operation: ${args.join(" ")}`);
      }
      if (runtime.unavailable) {
        return { stdout: "", stderr: "retained inspection unavailable", code: 1 };
      }
      const State = { Running: runtime.running ?? false, Paused: false, Pid: 0 };
      const format = args[2];
      const value = format?.includes("RestartPolicy")
        ? { Name: runtime.name, AutoRemove: false, RestartPolicy: { Name: "no" } }
        : format === "{{json .State}}"
          ? State
          : {
              Id: id,
              State,
              Labels: runtime.sessionKey ? { "openclaw.sessionKey": runtime.sessionKey } : {},
              Mounts: runtime.mountSources.map((Source, index) => ({
                Type: "bind",
                Source,
                Destination: `/mount-${index}`,
                RW: true,
              })),
            };
      return { stdout: JSON.stringify(value), stderr: "", code: 0 };
    });
});

async function retain(params: {
  index: number;
  rootDir: string;
  recordedWorkspaceDir?: string;
  mountSources: string[];
  running?: boolean;
  unavailable?: boolean;
  target?: typeof target;
}) {
  const id = params.index.toString(16).padStart(2, "0").repeat(32);
  const name = `openclaw-recovery-${id.slice(0, 40)}`;
  const selectedTarget = params.target ?? target;
  const runtime: SharedWorkspaceRuntime = {
    kind: "container",
    entry: {
      containerName: `old-${params.index}`,
      sessionKey: "shared",
      backendId: "docker",
      backendTarget: selectedTarget,
      createdAtMs: params.index,
      lastUsedAtMs: params.index,
      image: "sandbox",
      workspaceDir: params.recordedWorkspaceDir ?? params.rootDir,
    },
  };
  await updateRegistry(runtime.entry);
  const registered = (await readRegistry()).entries.find(
    (entry) => entry.containerName === runtime.entry.containerName,
  );
  expect(registered).toBeDefined();
  runtime.entry = registered!;
  await writeSharedWorkspaceMigration(runtime, {
    ...createSharedWorkspaceMigration({
      runtime,
      engine: DOCKER_SANDBOX_ENGINE,
      target: selectedTarget,
      id,
      rootDir: params.rootDir,
    }),
    phase: "retained",
    retainedName: name,
    retainedAtMs: 1,
  });
  runtimes.set(id, { ...params, name, endpoint: selectedTarget.globalArgs[1]! });
  return id;
}

function admit(
  rootDir: string,
  assertCurrent: () => void,
  inventory = createSharedWorkspaceMigrationInventory(),
) {
  const config = {
    agents: {
      defaults: {
        sandbox: { mode: "all" as const, scope: "shared" as const, workspaceRoot: rootDir },
      },
    },
  };
  return assertLegacySharedWorkspaceRetired(
    {
      config,
      cfg: resolveSandboxConfigForAgent(config),
      rootDir,
      workspaceDir: path.join(rootDir, "shared-a4d26868"),
      scopeKey: "shared",
      assertCurrent,
    },
    inventory,
  );
}

it.each(["retained", "retained-original-name", "renamed", "replacement", "unrelated"])(
  "reconciles a %s runtime published after the admission snapshot",
  async (phase) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const requestedRoot = path.join(state.root, "sandboxes");
    const rootDir = phase === "unrelated" ? path.join(state.root, "unrelated") : requestedRoot;
    const id = "f".repeat(64);
    const retainedName = `openclaw-recovery-${id.slice(0, 40)}`;
    const runtime: SharedWorkspaceRuntime = {
      kind: "container",
      entry: {
        containerName: "concurrent-legacy",
        sessionKey: "shared",
        backendId: "docker",
        backendTarget: target,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        image: "sandbox",
        workspaceDir: rootDir,
      },
    };
    await updateRegistry(runtime.entry);
    runtime.entry = (await readRegistry()).entries[0]!;
    const receipt = createSharedWorkspaceMigration({
      runtime,
      engine: DOCKER_SANDBOX_ENGINE,
      target,
      id,
      rootDir,
    });
    const replacement = {
      ...runtime.entry,
      createdAtMs: 2,
      lastUsedAtMs: 2,
      workspaceLayoutVersion: 1 as const,
    };
    const inspect = vi.mocked(execContainer).getMockImplementation()!;
    let listings = 0;
    vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
      if (args[0] === "ps") {
        listings++;
        await writeSharedWorkspaceMigration(runtime, receipt);
        runtimes.set(id, {
          name: retainedName,
          endpoint: target.globalArgs[1]!,
          mountSources: [rootDir],
          sessionKey: "shared",
          unavailable: phase === "retained-original-name",
        });
        if (phase !== "renamed" && phase !== "unrelated") {
          await writeSharedWorkspaceMigration(runtime, {
            ...receipt,
            phase: "retained",
            retainedName,
            retainedAtMs: 1,
          });
        }
        if (phase === "replacement") {
          await updateRegistry(replacement);
        }
        return {
          stdout:
            `${id}\t${phase === "retained-original-name" ? runtime.entry.containerName : retainedName}` +
            (phase === "replacement" ? `\n${"e".repeat(64)}\t${replacement.containerName}\t1` : ""),
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "inspect" && args.at(-1) === runtime.entry.containerName) {
        return { stdout: "", stderr: "No such container", code: 1 };
      }
      return inspect(engine, args, options);
    });
    await admit(requestedRoot, owner.assertCurrent);
    expect(listings).toBe(1);
    if (phase === "unrelated") {
      expect((await readSharedWorkspaceMigrations())[0]).toEqual(receipt);
      expect((await readRegistry()).entries).toEqual([runtime.entry]);
      expect(
        vi
          .mocked(execContainer)
          .mock.calls.some(([, args]) => ["rm", "rename", "stop", "update"].includes(args[0]!)),
      ).toBe(false);
      return;
    }
    expect((await readSharedWorkspaceMigrations(undefined, true))[0]).toMatchObject({
      id,
      phase: "retained",
      retainedName,
    });
    expect((await readRegistry()).entries).toEqual(
      phase === "replacement" ? [expect.objectContaining(replacement)] : [],
    );
    expect(runtimes.get(id)?.name).toBe(retainedName);
    if (phase === "retained-original-name") {
      expect(
        vi
          .mocked(execContainer)
          .mock.calls.some(([, args]) => args[0] === "inspect" && args.includes(id)),
      ).toBe(false);
    }
    expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "rm")).toBe(false);
  },
);

it("keeps a concurrently retained disjoint workspace outside admission", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "requested");
  const otherRoot = path.join(state.root, "unrelated");
  const inspect = vi.mocked(execContainer).getMockImplementation()!;
  let retainedId: string | undefined;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps" && retainedId === undefined) {
      retainedId = await retain({
        index: 91,
        rootDir: otherRoot,
        mountSources: [otherRoot],
        unavailable: true,
      });
    }
    return inspect(engine, args, options);
  });
  await admit(rootDir, owner.assertCurrent);
  expect(retainedId).toBeDefined();
  expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args.at(-1) === retainedId)).toBe(
    false,
  );
});

it("indexes concurrently retained runtimes in one bounded receipt pass", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "requested");
  const otherRoot = path.join(state.root, "unrelated");
  const count = 16;
  const inspect = vi.mocked(execContainer).getMockImplementation()!;
  let listed = false;
  vi.mocked(execContainer).mockImplementation(async (engine, args, options) => {
    if (args[0] === "ps" && !listed) {
      listed = true;
      for (let index = 0; index < count; index++) {
        await retain({
          index: 100 + index,
          rootDir: otherRoot,
          mountSources: [otherRoot],
          unavailable: true,
        });
      }
    }
    return inspect(engine, args, options);
  });
  receiptReads.enabled = true;
  await admit(rootDir, owner.assertCurrent);
  expect(receiptReads.current).toBe(2);
  expect(receiptReads.target).toBeLessThanOrEqual(count * 2);
  expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
    1,
  );
});

function inspections(id?: string) {
  return vi
    .mocked(execContainer)
    .mock.calls.filter(
      ([, args]) => args[0] === "inspect" && (id === undefined || args.at(-1) === id),
    );
}

it.each(["configured", "unavailable"])(
  "uses completed retirement receipts without inspecting the %s engine again",
  async (backend) => {
    using owner = acquireSandboxGatewayOwner(state.root);
    const rootDir = path.join(state.root, "requested");
    const selectedTarget =
      backend === "configured"
        ? target
        : {
            key: "docker:unavailable-retained-daemon",
            globalArgs: ["--host", "unix:///tmp/unavailable-retained.sock"],
          };
    for (let index = 1; index <= 16; index++) {
      await retain({
        index,
        rootDir,
        mountSources: [rootDir],
        target: selectedTarget,
        unavailable: true,
      });
    }
    const inventory = createSharedWorkspaceMigrationInventory();
    await admit(rootDir, owner.assertCurrent, inventory);
    expect(inspections()).toEqual([]);
    expect((await readRegistry()).entries).toEqual([]);
    expect(await readSharedWorkspaceMigrations(undefined, true)).toHaveLength(16);
    expect(inventory.retainedRoots()).toEqual([rootDir]);
    expect(vi.mocked(execContainer).mock.calls.filter(([, args]) => args[0] === "ps")).toHaveLength(
      1,
    );
    if (backend === "unavailable") {
      expect(
        vi
          .mocked(execContainer)
          .mock.calls.some(([engine]) =>
            engine.globalArgs?.includes(selectedTarget.globalArgs[1]!),
          ),
      ).toBe(false);
    }
  },
);

it("does not apply another daemon's retirement receipt to a configured runtime", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const rootDir = path.join(state.root, "requested");
  const id = await retain({
    index: 1,
    rootDir,
    mountSources: [rootDir],
    target: {
      key: "docker:other-retained-daemon",
      globalArgs: ["--host", "unix:///tmp/other-retained.sock"],
    },
  });
  runtimes.get(id)!.endpoint = target.globalArgs[1]!;
  await expect(admit(rootDir, owner.assertCurrent)).rejects.toThrow(
    "belongs to another or unfinished state owner",
  );
  expect(inspections(id)).toHaveLength(1);
});

it("schedules settlement when the recorded shared parent is prepared after private-first retirement", async () => {
  using owner = acquireSandboxGatewayOwner(state.root);
  const parent = path.join(state.root, "managed");
  const descendant = path.join(parent, "private-agent");
  await retain({
    index: 1,
    rootDir: descendant,
    recordedWorkspaceDir: parent,
    mountSources: [parent],
  });
  const inventory = createSharedWorkspaceMigrationInventory();
  await admit(parent, owner.assertCurrent, inventory);
  expect(inventory.retainedRoots()).toEqual([parent]);
});
