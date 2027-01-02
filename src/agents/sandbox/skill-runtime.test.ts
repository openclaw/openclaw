import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveExecutablePath } from "../../infra/executable-path.js";
import { LINUX_NODE_RUNTIME_TARGETS } from "../../shared/node-runtime-release.js";
import {
  SANDBOX_NODE_REPAIR_REQUIRED,
  sandboxNodeGeneration,
} from "../../shared/sandbox-node-runtime.js";
import { shellEscape } from "../../shared/shell-quote.js";
import { projectSandboxSkillFiles } from "../../skills/loading/workspace-skill-runtime-generation.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import * as engine from "./container-engine.js";
import * as mounts from "./mount-plan.js";
import {
  admitSandboxSkillRuntime,
  bindSandboxSkillRuntimeOwner,
  canRunReleasedSkill,
} from "./skill-runtime.js";

afterEach(() => vi.restoreAllMocks());
afterEach(() => vi.unstubAllEnvs());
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
    runShellCommand: vi.fn(async () => {
      throw new Error("Runtime checks must use the exec environment");
    }),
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
    runRuntimeProbe: run,
    assertCurrent: vi.fn(),
  };
  bindSandboxSkillRuntimeOwner(backend, owner);
  const verified = {
    executable: `.openclaw-runtime/${sandboxNodeGeneration("x64")}/bin/node`,
    stamp: "original",
  };
  const stage = vi.fn(async () => verified);
  const input = {
    backend,
    guestSkillsDir: "/workspace/skills",
    rootIdentity: randomUUID(),
    stage,
    verifyExisting: vi.fn<
      NonNullable<Parameters<typeof admitSandboxSkillRuntime>[0]["verifyExisting"]>
    >(async () => verified),
  };
  return { input, owner, run, exec, compare, stage };
}

it.each([
  [undefined, 30_000],
  [0, 30_000],
  [3_000, 3_000],
  [240_000, 240_000],
] as const)(
  "shares the admission budget of %s ms across each staging or reuse check",
  async (configured, timeoutMs) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "sandbox.skill-runtime-admission": configured }),
    );
    using timer = vi.spyOn(AbortSignal, "timeout");
    const f = setup();
    expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled", arch: "x64" });
    expect(timer).toHaveBeenCalledWith(timeoutMs);
    const signal = f.run.mock.calls[0]![0].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(f.stage).toHaveBeenCalledExactlyOnceWith("x64", { signal, timeoutMs });
    const nativeCalls = f.exec.mock.calls.length;
    expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled", arch: "x64" });
    expect(f.run).toHaveBeenCalledTimes(3);
    expect(f.run.mock.calls[2]![0].signal).toBe(f.input.verifyExisting.mock.calls[0]![1].signal);
    expect(f.exec).toHaveBeenCalledTimes(nativeCalls);
    expect(f.stage).toHaveBeenCalledTimes(1);
    expect(f.input.verifyExisting).toHaveBeenCalledExactlyOnceWith(
      "x64",
      { signal: expect.any(AbortSignal), timeoutMs },
      "original",
    );
  },
);

it("accepts only a live released interpreter in the same running guest", async () => {
  const { input, run, exec } = setup();
  expect(await canRunReleasedSkill(input.backend)).toBe(false);
  run.mockResolvedValue({ code: 0, stdout: Buffer.from("unexpected"), stderr: Buffer.alloc(0) });
  expect(await canRunReleasedSkill(input.backend)).toBe(false);
  run.mockResolvedValue({ code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) });
  expect(await canRunReleasedSkill(input.backend)).toBe(true);
  exec.mockResolvedValueOnce({ code: 0, stdout: "b".repeat(64) + " true false", stderr: "" });
  expect(await canRunReleasedSkill(input.backend)).toBe(false);
  const stop = new AbortController();
  const error = new Error("cancelled fallback");
  run.mockImplementationOnce(async () => {
    stop.abort(error);
    return { code: 0, stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) };
  });
  await expect(canRunReleasedSkill(input.backend, stop.signal)).rejects.toBe(error);
});

it.skipIf(process.platform === "win32")(
  "checks both documented Python names only on the command PATH",
  async () => {
    const { input, run } = setup();
    const bin = temps.make("released-skill-env-");
    const install = (name: string, body: string) =>
      fs.writeFile(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    run.mockReset().mockImplementation(async ({ script }) => {
      const { status, stdout, stderr } = spawnSync("/bin/sh", ["-c", script], {
        env: { PATH: bin },
      });
      return { code: status ?? -1, stdout, stderr };
    });
    expect(await canRunReleasedSkill(input.backend)).toBe(false);
    const compatible = '[ "$1" = -I ] && [ "$2" = -B ] && [ "$3" = -c ] && echo 1';
    await install("python3", compatible);
    expect(await canRunReleasedSkill(input.backend)).toBe(true);
    await install("python3", "echo 0");
    expect(await canRunReleasedSkill(input.backend)).toBe(false);
    await install("python", compatible);
    expect(await canRunReleasedSkill(input.backend)).toBe(true);
    await fs.unlink(path.join(bin, "python3"));
    expect(await canRunReleasedSkill(input.backend)).toBe(true);
    await install("python", "echo 0");
    expect(await canRunReleasedSkill(input.backend)).toBe(false);
  },
);

it("rechecks guest limits on warm admission and recovers without staging or hashing again", async () => {
  const f = setup();
  const initial = await admitSandboxSkillRuntime(f.input);
  if (initial.kind !== "bundled") {
    throw new Error("Expected a bundled runtime");
  }
  const calls = f.exec.mock.calls.length;
  const requiredRuntime = {
    kind: "bundled",
    family: "node",
    executable: initial.executable,
  } as const;
  for (const input of [f.input, { ...f.input, requiredRuntime }]) {
    f.run.mockResolvedValueOnce({ code: 137, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    if (input === f.input) {
      f.run.mockResolvedValueOnce({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    }
    expect(await admitSandboxSkillRuntime(input)).toMatchObject({
      kind: "pending",
      reason: expect.stringContaining("could not run"),
    });
  }
  const controller = new AbortController();
  const stopped = new Error("warm check cancelled");
  f.run.mockImplementationOnce(async () => {
    controller.abort(stopped);
    return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  });
  await expect(admitSandboxSkillRuntime({ ...f.input, signal: controller.signal })).rejects.toBe(
    stopped,
  );
  f.run.mockResolvedValueOnce({
    code: 0,
    stdout: Buffer.from('{"platform":"linux","arch":"arm64","version":"24.24.0"}'),
    stderr: Buffer.alloc(0),
  });
  await expect(admitSandboxSkillRuntime(f.input)).rejects.toThrow("executable identity");
  expect(await admitSandboxSkillRuntime(f.input)).toEqual(initial);
  expect(f.stage).toHaveBeenCalledOnce();
  expect(f.exec).toHaveBeenCalledTimes(calls + 1);
  expect(f.run).toHaveBeenCalledTimes(8);
  expect(f.run.mock.calls[1]![0].script).toContain("createHash");
  expect(f.run.mock.calls[3]![0].script).toContain("for name in node bun");
  for (const [index, [probe]] of f.run.mock.calls.entries()) {
    if (index > 1 && index !== 3) {
      expect(probe.script).not.toContain("createHash");
      expect(probe.args).toEqual([initial.executable]);
    }
  }
});

it("requires fresh guest execution before retiring a predecessor even when the host stamp matches", async () => {
  const f = setup();
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled" });
  f.run.mockResolvedValue({
    code: 126,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from("Permission denied"),
  });
  expect(await admitSandboxSkillRuntime({ ...f.input, requireFresh: true })).toMatchObject({
    kind: "pending",
  });
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "pending" });
  expect(f.input.verifyExisting).not.toHaveBeenCalled();
});

it.each(["missing", "replaced", "retained", "refused"])(
  "rechecks a cached sandbox runtime when its files are %s",
  async (state) => {
    const f = setup();
    const initial = await admitSandboxSkillRuntime(f.input);
    if (initial.kind !== "bundled") {
      throw new Error("Expected a bundled runtime");
    }
    const verify = f.input.verifyExisting;
    const failure = new Error("Verification refused");
    if (state === "replaced") {
      verify.mockResolvedValueOnce({
        executable: path.posix.relative(f.input.guestSkillsDir, initial.executable),
        stamp: "replacement",
      });
    } else {
      verify.mockRejectedValueOnce(
        state === "refused" ? failure : Object.assign(new Error("missing"), { code: "not-found" }),
      );
    }
    const result = admitSandboxSkillRuntime({
      ...f.input,
      requiredRuntime:
        state === "retained"
          ? { kind: "bundled", family: "node", executable: initial.executable }
          : undefined,
    });
    if (state === "refused") {
      await expect(result).rejects.toBe(failure);
    } else if (state === "retained") {
      await expect(result).resolves.toMatchObject({ kind: "pending" });
    } else {
      await expect(result).resolves.toEqual(initial);
    }
    const requalified = state === "missing" || state === "replaced";
    expect(f.stage).toHaveBeenCalledTimes(requalified ? 2 : 1);
    expect(f.run).toHaveBeenCalledTimes(requalified ? 4 : 2);
  },
);

it.each(["wrong-platform", "writable", "covered", "unavailable"] as const)(
  "does not publish an unqualified %s runtime",
  async (mode) => {
    const f = setup();
    if (mode === "wrong-platform") {
      f.exec
        .mockResolvedValueOnce({ stdout: `${"a".repeat(64)} true false`, stderr: "", code: 0 })
        .mockResolvedValueOnce({ stdout: "linux s390x", stderr: "", code: 0 });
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
    if (mode === "wrong-platform") {
      expect(f.stage).not.toHaveBeenCalled();
    }
  },
);

it.each(["native", "released"] as const)(
  "starts the %s deadline before acquiring the workspace",
  async (kind) => {
    const f = setup();
    const deadline = new AbortController();
    const expired = new Error("workspace wait timed out");
    using timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const prepare = vi.fn(async (signal?: AbortSignal) => {
      expect(timer).toHaveBeenCalledOnce();
      expect(signal).toBe(deadline.signal);
      deadline.abort(expired);
    });
    const runCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>();
    const backend = {
      ...f.input.backend,
      id: "openshell",
      skillRuntimeTransport: { prepare, runCommand },
    };
    const result =
      kind === "native"
        ? admitSandboxSkillRuntime({ ...f.input, backend })
        : canRunReleasedSkill(backend);
    await expect(result).rejects.toBe(expired);
    expect(prepare).toHaveBeenCalledOnce();
    expect(runCommand).not.toHaveBeenCalled();
    expect(f.stage).not.toHaveBeenCalled();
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

function repairFailure() {
  return Object.assign(new Error("Packaged Node changed. Repair the runtime."), {
    code: SANDBOX_NODE_REPAIR_REQUIRED,
  });
}

it.each(["exact", "unavailable", "cancelled"] as const)(
  "preserves the %s outcome when a cached runtime needs repair",
  async (mode) => {
    const f = setup();
    const initial = await admitSandboxSkillRuntime(f.input);
    if (initial.kind !== "bundled") {
      throw new Error("Expected a bundled runtime");
    }
    const failure = repairFailure();
    const controller = new AbortController();
    const stopped = new Error("Verification cancelled");
    f.run
      .mockReset()
      .mockResolvedValue({ code: 3, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    f.exec.mockClear();
    f.input.verifyExisting.mockImplementationOnce(async () => {
      if (mode === "cancelled") {
        controller.abort(stopped);
      }
      throw failure;
    });
    await expect(
      admitSandboxSkillRuntime({
        ...f.input,
        signal: controller.signal,
        requiredRuntime:
          mode === "exact"
            ? {
                kind: "bundled",
                family: "node",
                executable: initial.executable,
              }
            : undefined,
      }),
    ).rejects.toBe(mode === "cancelled" ? stopped : failure);
    expect(f.exec).toHaveBeenCalledTimes(mode === "unavailable" ? 1 : 0);
    expect(f.run).toHaveBeenCalledTimes(mode === "unavailable" ? 1 : 0);
    expect(f.stage).toHaveBeenCalledOnce();
  },
);

it.each([
  ["node", "cold"],
  ["bun", "cold"],
  ["node", "launch"],
  ["bun", "launch"],
  ["node", "repair"],
  ["bun", "repair"],
] as const)("uses an installed %s without staging on %s admission", async (family, state) => {
  const f = setup();
  if (state !== "cold") {
    expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "bundled" });
  }
  f.run.mockReset();
  f.exec.mockClear();
  f.stage.mockClear();
  if (state === "repair") {
    f.input.verifyExisting.mockRejectedValueOnce(repairFailure());
  } else if (state === "launch") {
    f.run.mockResolvedValueOnce({ code: 137, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  }
  f.run.mockResolvedValue({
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
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({
    kind: "installed",
    family,
    executable: `/usr/bin/${family}`,
  });
  expect(f.stage).not.toHaveBeenCalled();
  expect(f.exec).toHaveBeenCalledTimes(2);
  expect(f.run).toHaveBeenCalledTimes(state === "launch" ? 2 : 1);
  expect(f.run.mock.calls[0]![0].signal).toBe(f.run.mock.calls.at(-1)![0].signal);
  if (state === "repair") {
    expect(f.input.verifyExisting.mock.calls[0]![1].signal).toBe(f.run.mock.calls[0]![0].signal);
    expect(f.run.mock.calls[0]![0].script).toContain("for name in node bun");
    expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({ kind: "installed", family });
    expect(f.input.verifyExisting).toHaveBeenCalledOnce();
  }
});

it("leaves an incompatible guest pending after testing the packaged interpreter", async () => {
  const f = setup();
  f.run
    .mockReset()
    .mockResolvedValue({ code: 3, stderr: Buffer.alloc(0), stdout: Buffer.alloc(0) });
  expect(await admitSandboxSkillRuntime(f.input)).toMatchObject({
    kind: "pending",
    reason: expect.stringContaining("Packaged Node could not run"),
  });
  expect(f.stage).toHaveBeenCalledOnce();
  expect(f.run).toHaveBeenCalledTimes(2);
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
    expect(await admitSandboxSkillRuntime({ ...f.input, requiredRuntime })).toMatchObject(
      requiredRuntime,
    );
    expect(f.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ args: [requiredRuntime.executable, family] }),
    );
    expect(f.run.mock.calls[0]![0].script).not.toContain("command -v");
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
    return {
      executable: `.openclaw-runtime/${sandboxNodeGeneration("x64")}/bin/node`,
      stamp: "retained",
    };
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
    expect(verifyExisting).toHaveBeenCalledExactlyOnceWith("x64", {
      signal: f.run.mock.calls[0]![0].signal,
      timeoutMs: 30_000,
    });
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

it.skipIf(process.platform !== "linux").for([
  ["node", "node"],
  ["bun", "bun"],
  ["node", "bun"],
] as const)(
  "publishes and requalifies the %s wrapper for %s with the caller's environment",
  async ([name, family], ctx) => {
    const executable = resolveExecutablePath(family);
    if (!executable) {
      ctx.skip(`${family} unavailable`);
      return;
    }
    const f = setup();
    const root = temps.make("sandbox-runtime-wrapper-");
    const bin = path.join(root, "runtime with spaces");
    await fs.mkdir(bin);
    const wrapper = path.join(bin, name);
    const attempts = path.join(root, "profiles");
    await fs.writeFile(attempts, "");
    await fs.writeFile(
      path.join(root, "observe.cjs"),
      `require("node:fs").appendFileSync(${JSON.stringify(attempts)}, (process.env.OPENCLAW_TEST_PROFILE ?? "absent") + "\\n");`,
    );
    await fs.writeFile(path.join(root, ".env"), "OPENCLAW_TEST_PROFILE=workspace\n");

    await fs.writeFile(
      wrapper,
      `#!/bin/sh\nexport OPENCLAW_WRAPPER_CONTROL=qualified\nexec ${shellEscape(executable)} --require ./observe.cjs "$@"\n`,
      { mode: 0o700 },
    );
    const execute = promisify(execFile);
    let shadowCommand = false;
    const imageEnv = { NODE_OPTIONS: "--require=./missing-preload.cjs", NODE_PATH: "/missing" };
    const env: NodeJS.ProcessEnv = { PATH: path.relative(root, bin), ...imageEnv };
    f.run.mockReset().mockImplementation(async (request) => {
      const result = spawnSync(
        "/bin/sh",
        [
          "-c",
          `${shadowCommand ? `${name}() { :; }; ` : ""}${request.script}`,
          "fixture",
          ...(request.args ?? []),
        ],
        {
          env,
          cwd: root,
          encoding: "buffer",
        },
      );
      if (result.status === null) {
        throw result.error ?? new Error(`Guest fixture exited on ${result.signal}`);
      }
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    });
    const input = { ...f.input, stage: undefined };
    await fs.writeFile(
      path.join(root, "bunfig.toml"),
      'preload = ["./missing-workspace-preload.mjs"]\n',
    );
    const admission = await admitSandboxSkillRuntime(input);
    const requiredRuntime = {
      kind: "installed" as const,
      family,
      executable: wrapper,
    };
    if (family === "bun") {
      const control = spawnSync(
        executable,
        [
          "--config=/dev/null",
          "--no-env-file",
          "--no-install",
          "-e",
          "console.log(process.env.OPENCLAW_TEST_PROFILE)",
        ],
        { cwd: root, env: { PATH: bin }, encoding: "utf8" },
      );
      if (control.status !== 0 || control.stdout.trim() === "workspace") {
        expect(admission.kind).toBe("pending");
        expect((await admitSandboxSkillRuntime({ ...input, requiredRuntime })).kind).toBe(
          "pending",
        );
        expect(await fs.readFile(attempts, "utf8")).toBe("");
        return;
      }
    }
    expect(admission).toMatchObject(requiredRuntime);
    expect(await admitSandboxSkillRuntime({ ...input, requiredRuntime })).toMatchObject(
      requiredRuntime,
    );
    expect(await fs.readFile(attempts, "utf8")).toBe("absent\nabsent\n");
    if (family === "bun") {
      expect(
        (
          await admitSandboxSkillRuntime({
            ...input,
            requiredRuntime: { ...requiredRuntime, family: "node" },
          })
        ).kind,
      ).toBe("pending");
      expect(await fs.readFile(attempts, "utf8")).toBe("absent\nabsent\n");
    }
    env.OPENCLAW_TEST_PROFILE = "caller";
    expect(await admitSandboxSkillRuntime(input)).toMatchObject(requiredRuntime);
    expect(await fs.readFile(attempts, "utf8")).toBe("absent\nabsent\ncaller\n");
    const [document] = projectSandboxSkillFiles(
      [{ path: "SKILL.md", content: "", encoding: "utf8" }],
      requiredRuntime,
    );
    const invocation = /run JavaScript helpers with `([^`]+)`/.exec(document!.content)![1];
    const helper =
      'if(process.env.OPENCLAW_WRAPPER_CONTROL!=="qualified"||process.env.NODE_OPTIONS!==undefined||process.env.NODE_PATH!==undefined||process.argv[2]!=="quoted argument")process.exit(9);console.log(process.env.OPENCLAW_TEST_PROFILE??"absent")';
    await fs.writeFile(path.join(root, "helper.mjs"), helper);
    for (const profile of [undefined, "caller"]) {
      const { stdout } = await execute(
        "/bin/sh",
        ["-c", `${invocation} ./helper.mjs "quoted argument"`],
        {
          cwd: root,
          env: { PATH: bin, ...imageEnv, OPENCLAW_TEST_PROFILE: profile },
        },
      );
      expect(stdout.trim()).toBe(profile ?? "absent");
    }
    await expect(
      execute(process.execPath, ["-e", helper], { env: { PATH: bin } }),
    ).rejects.toMatchObject({ code: 9 });
    if (name === "node" && family === "bun") {
      await fs.unlink(wrapper);
      await fs.symlink(executable, wrapper);
      expect(await admitSandboxSkillRuntime(input)).toMatchObject(requiredRuntime);
      expect(await admitSandboxSkillRuntime({ ...input, requiredRuntime })).toMatchObject(
        requiredRuntime,
      );
      await fs.writeFile(
        path.join(root, "helper.mjs"),
        'console.log(process.env.OPENCLAW_TEST_PROFILE ?? "absent")',
      );
      const { stdout } = await execute("/bin/sh", ["-c", `${invocation} ./helper.mjs`], {
        cwd: root,
        env: { PATH: bin },
      });
      expect(stdout.trim()).toBe("absent");
    }
    if (family === "node") {
      for (const [version, kind] of [
        ["26.15.0", "pending"],
        ["26.15.1", "installed"],
        ["27.0.0-alpha.0.3.0", "pending"],
        ["27.0.0-alpha.0.4.0", "installed"],
      ]) {
        await fs.writeFile(
          path.join(root, "observe.cjs"),
          `Object.defineProperty(process.versions, "node", { value: "${version}" });`,
        );
        expect((await admitSandboxSkillRuntime({ ...input, requiredRuntime })).kind).toBe(kind);
      }
    }
    shadowCommand = true;
    expect((await admitSandboxSkillRuntime(input)).kind).toBe("pending");
    expect(f.stage).not.toHaveBeenCalled();
  },
);
