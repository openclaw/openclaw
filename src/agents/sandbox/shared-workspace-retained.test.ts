import { beforeEach, expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE, PODMAN_SANDBOX_ENGINE, execContainer } from "./container-engine.js";
import type { SharedWorkspaceMigration } from "./shared-workspace-migration.types.js";
import {
  assertRetainedSharedWorkspaceRuntimeStopped,
  retainSharedWorkspaceRuntime,
} from "./shared-workspace-retained.js";

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

const id = "a".repeat(64);
let name: string;
let running: boolean;
let paused: boolean;
let autoRemove: boolean;
let restart: string;
let restartUpdateError: Error | undefined;
let restartUpdateApplies: boolean;
const result = (stdout = "") => ({ stdout, stderr: "", code: 0 });
const migration = (): SharedWorkspaceMigration => ({
  key: "test-retention",
  phase: "pending",
  rootDir: "/workspaces",
  kind: "container",
  containerName: "legacy-shared",
  createdAtMs: 1,
  id,
  engineId: "docker",
  recoveryDirectory: "/recovery",
  files: [],
  runtime: {
    kind: "container",
    entry: {
      containerName: "legacy-shared",
      sessionKey: "shared",
      createdAtMs: 1,
      lastUsedAtMs: 1,
      image: "sandbox",
    },
  },
});
const callbacks = () => ({
  assertCurrent: vi.fn(),
  recovered: vi.fn(async (_migration: SharedWorkspaceMigration) => {}),
  remove: vi.fn(async () => {}),
  resume: vi.fn(async () => {}),
  cleanupHelper: vi.fn(async () => {}),
});

beforeEach(() => {
  name = "legacy-shared";
  running = true;
  paused = false;
  autoRemove = false;
  restart = "always";
  restartUpdateError = undefined;
  restartUpdateApplies = true;
  vi.mocked(execContainer)
    .mockReset()
    .mockImplementation(async (_engine, args) => {
      if (args[0] === "inspect") {
        const format = args[2];
        if (format?.includes("RestartPolicy")) {
          return result(
            JSON.stringify({
              Name: "/" + name,
              AutoRemove: autoRemove,
              RestartPolicy: { Name: restart },
            }),
          );
        }
        const State = { Running: running, Paused: paused, Pid: running ? 42 : 0 };
        return result(
          JSON.stringify(
            format === "{{json .State}}"
              ? State
              : {
                  Id: id,
                  State,
                  Labels: {},
                  Mounts: [
                    { Type: "bind", Source: "/workspaces", Destination: "/workspace", RW: true },
                    { Type: "bind", Source: "/custom", Destination: "/custom", RW: false },
                    { Type: "volume", Source: "/volume", Destination: "/volume", RW: true },
                  ],
                },
          ),
        );
      }
      if (args[0] === "update") {
        expect(args).toEqual(["update", "--restart=no", id]);
        if (restartUpdateError) {
          throw restartUpdateError;
        }
        if (restartUpdateApplies) {
          restart = "no";
        }
      } else if (args[0] === "stop") {
        expect(args).toEqual(["stop", "--time", "10", id]);
        running = false;
      } else if (args[0] === "unpause") {
        paused = false;
      } else if (args[0] === "rename") {
        expect(args[1]).toBe(id);
        name = args[2]!;
      } else {
        throw new Error(`Unexpected engine operation ${args[0]}`);
      }
      return result();
    });
});

it.each([DOCKER_SANDBOX_ENGINE, PODMAN_SANDBOX_ENGINE])(
  "retains the stopped $id generation without exporting or deleting it",
  async (engine) => {
    const hooks = callbacks();
    await retainSharedWorkspaceRuntime({
      ...hooks,
      engine,
      migration: { ...migration(), engineId: engine.id },
    });
    expect(running).toBe(false);
    expect(restart).toBe("no");
    expect(name.length).toBeLessThanOrEqual(63);
    expect(hooks.recovered).toHaveBeenCalledWith(
      expect.objectContaining({
        id,
        phase: "recovered",
        retainedName: name,
        retainedAtMs: expect.any(Number),
        mountSources: ["/workspaces", "/custom"],
      }),
    );
    expect(hooks.remove).not.toHaveBeenCalled();
    expect(vi.mocked(execContainer).mock.calls.map(([, args]) => args[0])).not.toContain("export");
  },
);

it("resumes after rename succeeded but receipt publication was interrupted", async () => {
  const hooks = callbacks();
  hooks.recovered.mockRejectedValueOnce(new Error("interrupted"));
  await expect(
    retainSharedWorkspaceRuntime({
      ...hooks,
      engine: DOCKER_SANDBOX_ENGINE,
      migration: migration(),
    }),
  ).rejects.toThrow("interrupted");
  vi.mocked(execContainer).mockClear();
  await retainSharedWorkspaceRuntime({
    ...hooks,
    engine: DOCKER_SANDBOX_ENGINE,
    migration: migration(),
  });
  expect(vi.mocked(execContainer).mock.calls.every(([, args]) => args[0] === "inspect")).toBe(true);
  expect(hooks.recovered).toHaveBeenLastCalledWith(expect.objectContaining({ retainedName: name }));
});

it("preserves an automatic-removal container for explicit recovery", async () => {
  autoRemove = true;
  await expect(
    retainSharedWorkspaceRuntime({
      ...callbacks(),
      engine: DOCKER_SANDBOX_ENGINE,
      migration: migration(),
    }),
  ).rejects.toThrow("sandbox recreate --runtime legacy-shared");
  expect(running).toBe(true);
  expect(vi.mocked(execContainer).mock.calls.every(([, args]) => args[0] === "inspect")).toBe(true);
});

it.each(["rejected", "ignored"])(
  "preserves the original Podman generation when restart update is %s",
  async (failure) => {
    const hooks = callbacks();
    if (failure === "rejected") {
      restartUpdateError = new Error("Error: unknown flag: --restart");
    } else {
      restartUpdateApplies = false;
    }
    await expect(
      retainSharedWorkspaceRuntime({
        ...hooks,
        engine: PODMAN_SANDBOX_ENGINE,
        migration: { ...migration(), engineId: "podman" },
      }),
    ).rejects.toThrow("sandbox recreate --runtime legacy-shared");
    expect({ name, running, paused, restart }).toEqual({
      name: "legacy-shared",
      running: true,
      paused: false,
      restart: "always",
    });
    expect(
      vi
        .mocked(execContainer)
        .mock.calls.map(([, args]) => args)
        .filter((args) => args[0] !== "inspect"),
    ).toEqual([["update", "--restart=no", id]]);
    expect(hooks.recovered).not.toHaveBeenCalled();
    expect(hooks.remove).not.toHaveBeenCalled();
  },
);

it.each(["", "no"])("accepts Podman's disabled restart policy %j", async (policy) => {
  restart = policy;
  await retainSharedWorkspaceRuntime({
    ...callbacks(),
    engine: PODMAN_SANDBOX_ENGINE,
    migration: { ...migration(), engineId: "podman" },
  });
  expect(running).toBe(false);
  expect(vi.mocked(execContainer).mock.calls.some(([, args]) => args[0] === "update")).toBe(false);
});

it("does not admit a retained generation that was restarted", async () => {
  const hooks = callbacks();
  await retainSharedWorkspaceRuntime({
    ...hooks,
    engine: DOCKER_SANDBOX_ENGINE,
    migration: migration(),
  });
  const receipt = hooks.recovered.mock.calls[0]![0];
  running = true;
  await expect(
    assertRetainedSharedWorkspaceRuntimeStopped({
      engine: DOCKER_SANDBOX_ENGINE,
      migration: receipt,
    }),
  ).rejects.toThrow("not safely stopped");
});
