import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { LINUX_NODE_RUNTIME_TARGETS } from "../../shared/node-runtime-release.js";
import { sandboxNodeGeneration } from "../../shared/sandbox-node-runtime.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import * as engine from "./container-engine.js";
import * as mounts from "./mount-plan.js";
import { admitSandboxSkillRuntime, bindContainerSkillRuntimeOwner } from "./skill-runtime.js";

afterEach(() => vi.restoreAllMocks());
const temps = useAutoCleanupTempDirTracker(afterEach);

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
    f.run.mockReset().mockResolvedValue({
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

it.each(["node", "bun"] as const)(
  "qualifies the exact retained %s invocation without PATH discovery",
  async (family) => {
    const f = setup();
    const requiredRuntime = {
      kind: "installed" as const,
      family,
      executable: `/opt/retained runtime/bin/${family}`,
    };
    f.run.mockReset().mockResolvedValue({
      code: 0,
      stderr: Buffer.alloc(0),
      stdout: Buffer.from(
        JSON.stringify({ platform: "linux", supported: true, ...requiredRuntime }),
      ),
    });
    expect(await admitSandboxSkillRuntime({ ...f.input, requiredRuntime })).toMatchObject({
      kind: "installed",
      ...requiredRuntime,
    });
    expect(f.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ args: [requiredRuntime.executable] }),
    );
    expect(f.run.mock.calls[0]![0].script).not.toContain("command -v");
    expect(f.run.mock.calls[0]![0].script.includes("--no-install")).toBe(family === "bun");
    expect(f.stage).not.toHaveBeenCalled();
  },
);

it.each(["unavailable", "other-path", "other-family"] as const)(
  "keeps a retained invocation pending when %s",
  async (mode) => {
    const f = setup();
    const requiredRuntime = {
      kind: "installed" as const,
      family: "bun" as const,
      executable: "/opt/prior/bin/bun",
    };
    f.run.mockReset().mockResolvedValue({
      code: mode === "unavailable" ? 127 : 0,
      stderr: Buffer.alloc(0),
      stdout: Buffer.from(
        JSON.stringify({
          platform: "linux",
          supported: true,
          family: mode === "other-family" ? "node" : "bun",
          executable: mode === "other-path" ? "/usr/bin/bun" : requiredRuntime.executable,
        }),
      ),
    });
    expect(await admitSandboxSkillRuntime({ ...f.input, requiredRuntime })).toMatchObject({
      kind: "pending",
    });
    expect(f.stage).not.toHaveBeenCalled();
  },
);

it("does not stage a runtime without a verified source's staging authority", async () => {
  const f = setup();
  expect(await admitSandboxSkillRuntime({ ...f.input, stage: undefined })).toMatchObject({
    kind: "pending",
  });
  expect(f.stage).not.toHaveBeenCalled();
});

it.each([
  "valid",
  "missing",
  "digest",
  "arch",
  "version",
  "writable",
  "path",
  "host-missing",
  "host-digest",
] as const)("rechecks a cold retained packaged runtime: %s", async (mode) => {
  const f = setup();
  const requiredRuntime = {
    kind: "bundled" as const,
    family: "node" as const,
    executable: `/workspace/skills/.openclaw-runtime/${sandboxNodeGeneration("x64")}/bin/node`,
  };
  if (mode === "path") {
    requiredRuntime.executable = "/other/bin/node";
  }
  if (mode === "writable") {
    f.owner.mountPlan.binds = ["/owned/skills:/workspace/skills:rw"];
  }
  f.run.mockReset().mockResolvedValue({
    code: mode === "missing" ? 127 : 0,
    stderr: Buffer.alloc(0),
    stdout: Buffer.from(
      JSON.stringify({
        platform: "linux",
        arch: mode === "arch" ? "arm64" : "x64",
        version: mode === "version" ? "22.0.0" : "24.24.0",
        sha256:
          mode === "digest" ? "0".repeat(64) : LINUX_NODE_RUNTIME_TARGETS.x64.executableSha256,
      }),
    ),
  });
  const verifyExisting = vi.fn(async () => {
    if (mode === "host-missing" || mode === "host-digest") {
      throw new Error("Retained bytes unavailable");
    }
    return `.openclaw-runtime/${sandboxNodeGeneration("x64")}/bin/node`;
  });
  const result = await admitSandboxSkillRuntime({
    ...f.input,
    stage: undefined,
    verifyExisting,
    requiredRuntime,
  }).catch((error: unknown) => error);
  if (mode === "valid") {
    expect(result).toMatchObject({ kind: "bundled", executable: requiredRuntime.executable });
    expect(f.compare).toHaveBeenCalledTimes(2);
    expect(verifyExisting).toHaveBeenCalledExactlyOnceWith("x64");
  } else if (mode === "path" || mode === "missing") {
    expect(result).toMatchObject({ kind: "pending" });
  } else {
    expect(result).toBeInstanceOf(Error);
  }
  expect(f.stage).not.toHaveBeenCalled();
  if (mode === "host-missing" || mode === "host-digest") {
    expect(f.run).not.toHaveBeenCalled();
  }
  expect(f.run.mock.calls.every(([request]) => !request.script.includes("command -v"))).toBe(true);
});

it.skipIf(process.platform !== "linux")(
  "publishes and requalifies the invoked wrapper with its required environment",
  async () => {
    const f = setup();
    const root = temps.make("sandbox-runtime-wrapper-");
    const bin = path.join(root, "runtime with spaces");
    await fs.mkdir(bin);
    const wrapper = path.join(bin, "node");
    const family = process.versions.bun ? "bun" : "node";
    await fs.writeFile(
      wrapper,
      `#!/bin/sh\nexport OPENCLAW_WRAPPER_CONTROL=qualified\nexec '${process.execPath.replaceAll("'", "'\"'\"'")}' "$@"\n`,
      { mode: 0o700 },
    );
    const execute = promisify(execFile);
    let shadowCommand = false;
    f.run.mockReset().mockImplementation(async (request) => {
      const result = await execute(
        "/bin/sh",
        [
          "-c",
          `${shadowCommand ? "node() { :; }; " : ""}${request.script}`,
          "fixture",
          ...(request.args ?? []),
        ],
        {
          env: { PATH: bin },
          encoding: "buffer",
          signal: request.signal,
        },
      );
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    });
    const input = { ...f.input, implicitDefault: false };
    const admission = await admitSandboxSkillRuntime(input);
    expect(admission).toMatchObject({ kind: "installed", family, executable: wrapper });
    const requiredRuntime = {
      kind: "installed" as const,
      family,
      executable: wrapper,
    };
    expect(await admitSandboxSkillRuntime({ ...input, requiredRuntime })).toMatchObject(
      requiredRuntime,
    );
    const helper = 'process.exitCode=process.env.OPENCLAW_WRAPPER_CONTROL==="qualified"?0:9';
    await expect(
      execute(wrapper, [...(family === "bun" ? ["--no-install"] : []), "-e", helper], {
        env: { PATH: bin },
      }),
    ).resolves.toBeDefined();
    await expect(
      execute(process.execPath, ["-e", helper], { env: { PATH: bin } }),
    ).rejects.toMatchObject({ code: 9 });
    shadowCommand = true;
    await expect(admitSandboxSkillRuntime(input)).rejects.toMatchObject({ code: 3 });
    expect(f.stage).not.toHaveBeenCalled();
  },
);
