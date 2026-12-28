import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { LINUX_NODE_RUNTIME_TARGETS } from "../../shared/node-runtime-release.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import * as engine from "./container-engine.js";
import * as mounts from "./mount-plan.js";
import { admitSandboxSkillRuntime, bindContainerSkillRuntimeOwner } from "./skill-runtime.js";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const image = "a".repeat(64);
  const exec = vi.spyOn(engine, "execContainer").mockImplementation(async (_engine, args) => ({
    stdout: args[0] === "image" ? "linux amd64" : `${image} true false`,
    stderr: "",
    code: 0,
  }));
  const compare = vi.spyOn(mounts, "compareSandboxMountPlan").mockResolvedValue("match");
  const run = vi
    .fn<SandboxBackendHandle["runShellCommand"]>()
    .mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
    .mockResolvedValue({
      code: 0,
      stderr: Buffer.alloc(0),
      stdout: Buffer.from(
        JSON.stringify({
          platform: "linux",
          arch: "x64",
          version: "24.24.0",
          sha256: LINUX_NODE_RUNTIME_TARGETS.x64.executableSha256,
        }),
      ),
    });
  const backend: SandboxBackendHandle = {
    id: "docker",
    runtimeId: randomUUID(),
    runtimeLabel: "fixture",
    workdir: "/workspace",
    buildExecSpec: vi.fn(),
    runShellCommand: run,
  };
  const owner = {
    engine: engine.DOCKER_SANDBOX_ENGINE,
    containerId: backend.runtimeId,
    targetKey: "fixture-target",
    mountPlan: {
      binds: ["/owned/skills:/workspace/skills:ro"],
      protectedTargets: ["/workspace/skills"],
      skippedBinds: [],
      readOnlyWorkspaceSkillMounts: [],
      tmpfs: [],
    },
    containerOnlyMounts: ["/", "/proc"],
    assertCurrent: vi.fn(),
  };
  bindContainerSkillRuntimeOwner(backend, owner);
  const stage = vi.fn(async () => ".openclaw-runtime/qualified/bin/node");
  const input = {
    backend,
    guestSkillsDir: "/workspace/skills",
    implicitDefault: true,
    rootIdentity: randomUUID(),
    stage,
  };
  return { input, owner, run, exec, compare, stage };
}

it("qualifies the actual guest architecture once per protected container and root identity", async () => {
  const f = setup();
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled", arch: "x64" });
  expect(f.stage).toHaveBeenCalledExactlyOnceWith("x64");
  const nativeCalls = f.exec.mock.calls.length;
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled", arch: "x64" });
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(f.exec).toHaveBeenCalledTimes(nativeCalls);
  expect(f.stage).toHaveBeenCalledTimes(1);
});

it.each(["custom", "writable", "covered", "unavailable"] as const)(
  "does not publish an unqualified %s runtime",
  async (mode) => {
    const f = setup();
    if (mode === "custom") {
      f.input.implicitDefault = false;
    }
    if (mode === "writable") {
      f.owner.mountPlan.binds = ["/owned/skills:/workspace/skills:rw"];
    }
    if (mode === "covered") {
      f.owner.containerOnlyMounts.push("/workspace/skills");
    }
    if (mode === "unavailable") {
      f.run.mockResolvedValue({ code: 126, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    }
    const result = await admitSandboxSkillRuntime(f.input).catch((error: unknown) => error);
    if (mode === "writable" || mode === "covered") {
      expect(result).toBeInstanceOf(Error);
      expect(f.stage).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ kind: "pending" });
    }
    if (mode === "custom") {
      expect(f.stage).not.toHaveBeenCalled();
    }
  },
);

it("joins cancellation to the in-flight guest probe", async () => {
  const f = setup();
  const controller = new AbortController();
  const failure = new Error("Turn canceled");
  f.run.mockReset().mockImplementation(async ({ signal }) => {
    const result = new Promise<never>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(failure), { once: true });
    });
    controller.abort(failure);
    return result;
  });
  await expect(admitSandboxSkillRuntime({ ...f.input, signal: controller.signal })).rejects.toBe(
    failure,
  );
  expect(f.stage).not.toHaveBeenCalled();
});

it.each(["node", "bun"] as const)(
  "preserves a capable installed %s without staging",
  async (family) => {
    const f = setup();
    f.run
      .mockReset()
      .mockResolvedValue({
        code: 0,
        stderr: Buffer.alloc(0),
        stdout: Buffer.from(
          JSON.stringify({
            platform: "linux",
            supported: true,
            family,
            executable: `/usr/bin/${family}`,
          }),
        ),
      });
    expect(await admitSandboxSkillRuntime({ ...f.input, implicitDefault: false })).toMatchObject({
      kind: "installed",
      family,
      executable: `/usr/bin/${family}`,
    });
    expect(f.stage).not.toHaveBeenCalled();
  },
);

it("leaves an incapable custom runtime pending", async () => {
  const f = setup();
  f.run
    .mockReset()
    .mockResolvedValue({ code: 3, stderr: Buffer.alloc(0), stdout: Buffer.alloc(0) });
  expect(await admitSandboxSkillRuntime({ ...f.input, implicitDefault: false })).toMatchObject({
    kind: "pending",
  });
  expect(f.stage).not.toHaveBeenCalled();
});
