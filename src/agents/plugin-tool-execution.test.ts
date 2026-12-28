import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeSkillsWatchers, prepareSandboxFsContext } from "../skills/runtime/refresh.js";
import type { SkillSnapshot } from "../skills/types.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { resolveSandboxSkillRuntimeInputs } from "./embedded-agent-runner/sandbox-skills.js";
import { preparePluginToolExecutionCapabilities } from "./plugin-tool-execution.js";
import { resolveSandboxConfigForAgent } from "./sandbox/config.js";
import { createSandboxFsBridge } from "./sandbox/fs-bridge.js";
import { attestInstalledSkills } from "./sandbox/installed-skills.js";
import { bindLocalSandboxWorkspace } from "./sandbox/local-workspace.js";
import { createRemoteShellSandboxBackend } from "./sandbox/remote-shell-backend.js";
import { createAgentToolsSandboxContext } from "./test-helpers/agent-tools-sandbox-context.js";

const run = vi.hoisted(() => vi.fn());
// mock-isolation: Keep host processes outside this command-lifecycle fixture.
vi.mock("../process/exec.js", () => ({ runCommandWithTimeout: run }));
const roots = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  run.mockReset();
});
afterEach(() => closeSkillsWatchers(true));
const protectedRoots = { autoreview: "/guest/repo/skills/autoreview" };
const preferred = { model: "fixture/preferred", explicit: false };

function sandboxFixture(source = "openclaw-managed") {
  const root = roots.make("openclaw-plugin-sandbox-");
  const skillDir = path.join(root, "skills", "autoreview");
  fs.mkdirSync(skillDir, { recursive: true });
  const sourceFile = "/managed/autoreview/SKILL.md";
  const sandbox = createAgentToolsSandboxContext({
    workspaceDir: root,
    containerWorkdir: "/guest/repo",
    workspaceAccess: "none",
  });
  sandbox.skillUsagePaths = [
    {
      readPath: path.join(skillDir, "SKILL.md"),
      skillFile: sourceFile,
      skillName: "autoreview",
      skillSource: "workspace",
    },
  ];
  const finalize = vi.fn();
  const terminate = vi.fn();
  const build = vi.fn(async () => ({
    argv: ["fixed-sandbox-transport"],
    env: {},
    stdinMode: "pipe-closed" as const,
  }));
  sandbox.backend = {
    id: "fixture",
    runtimeId: "caller-sandbox",
    runtimeLabel: "Caller sandbox",
    capabilities: { readOnlyResourceMounts: true },
    workdir: "/guest/repo",
    buildExecSpec: build,
    runShellCommand: vi.fn(),
    finalizeExec: finalize,
    prepareProcessCleanup: (env) => ({ env, terminate, interrupt: async () => false }),
  };
  const selectedSource = { filePath: sourceFile, fileHost: "gateway" as const };
  const snapshot: SkillSnapshot = {
    prompt: "",
    skills: [{ name: "autoreview", source: selectedSource }],
    resolvedSkills: [
      {
        name: "autoreview",
        description: "Review",
        baseDir: "/managed/autoreview",
        filePath: sourceFile,
        source,
        fileHost: "gateway",
        sourceInfo: { path: sourceFile, source, scope: "user", origin: "top-level" },
        disableModelInvocation: false,
      },
    ],
  };
  const capabilities = (skillsSnapshot = snapshot) =>
    preparePluginToolExecutionCapabilities({ sandbox, skillsSnapshot })(() => {});
  const installedRoots = (skillsSnapshot = snapshot) =>
    capabilities(skillsSnapshot).sandbox?.installedSkillRoots;
  return { sandbox, snapshot, build, terminate, finalize, capabilities, installedRoots };
}

function modelExecution(
  models: string[],
  options: {
    allow?: string[];
  } = {},
) {
  const caller = {
    model: "fixture/default",
    ...(options.allow ? { modelPolicy: { allow: options.allow } } : {}),
  };
  return preparePluginToolExecutionCapabilities({
    agentId: "caller",
    config: { agents: { entries: { caller } } },
    authority: createTestOperatorAuthority({
      profileId: "caller",
      scopes: [],
      modelPolicy: {
        models: models.map((model) => ({ provider: "fixture", model })),
        allows: (ref) => ref.provider === "fixture" && models.includes(ref.model),
      },
    }),
  })(() => {}).modelExecution!;
}

it("retains selected installation identity after sandbox prompt remapping and budgeting without synchronous filesystem work", async () => {
  const { sandbox, snapshot, installedRoots, capabilities } = sandboxFixture();
  sandbox.fsPreparation = await prepareSandboxFsContext(sandbox);
  expect(capabilities().sandbox?.workspaceDir).toBe("/guest/repo");
  snapshot.discoverySkills = snapshot.resolvedSkills;
  snapshot.resolvedSkills = [];
  const prepared = resolveSandboxSkillRuntimeInputs({
    sandbox,
    skillsAnchorWorkspace: sandbox.workspaceDir,
    skillsSnapshot: snapshot,
  });
  expect(prepared.skillsSnapshot?.discoverySkills?.[0]?.filePath).toBe(
    "/guest/repo/skills/autoreview/SKILL.md",
  );
  const nativeRealpath = vi.spyOn(fs.realpathSync, "native");
  const probes = (
    [
      "accessSync",
      "existsSync",
      "statSync",
      "lstatSync",
      "realpathSync",
      "readdirSync",
      "openSync",
      "readFileSync",
    ] as const
  ).map((name) => vi.spyOn(fs, name));
  try {
    sandbox.fsBridge = createSandboxFsBridge({
      sandbox: { ...sandbox, backend: sandbox.backend! },
    });
    expect(installedRoots(prepared.skillsSnapshot)).toEqual(protectedRoots);
    for (const probe of [...probes, nativeRealpath]) {
      expect(probe).not.toHaveBeenCalled();
    }
  } finally {
    for (const probe of probes) {
      probe.mockRestore();
    }
    nativeRealpath.mockRestore();
  }
  snapshot.skills[0]!.source!.fileHost = "workspace";
  expect(installedRoots(prepared.skillsSnapshot)).toEqual({});
});

it("checks a native attestation before launching a command for the selected source", async () => {
  const { sandbox, snapshot, installedRoots, finalize, terminate } = sandboxFixture();
  const sourceRoot = { realPath: "/managed/autoreview", dev: "1", ino: "2" };
  snapshot.resolvedSkills![0]!.resourceRootIdentity = sourceRoot;
  const changed = new Error("Installation changed");
  const attestation = {
    changed,
    async assertCommand() {
      throw this.changed;
    },
  };
  const assertCommand = vi.spyOn(attestation, "assertCommand");
  terminate.mockRejectedValue(new Error("No launched process"));
  const attest = vi.fn(async () => attestation);
  sandbox.backend!.capabilities = {};
  sandbox.backend!.attestInstalledSkill = attest;
  sandbox.attestedSkills = await attestInstalledSkills(sandbox, snapshot);
  expect(attest).toHaveBeenCalledExactlyOnceWith({
    sourceFile: snapshot.skills[0]!.source!.filePath,
    sourceRoot,
    synchronizedSourceFile: sandbox.skillUsagePaths![0]!.skillFile,
    materializedFile: sandbox.skillUsagePaths![0]!.readPath,
  });
  const bind = preparePluginToolExecutionCapabilities({ sandbox, skillsSnapshot: snapshot });
  const consumer = bind(() => {}).sandbox!;
  const unrelated = bind(() => {}).sandbox!;
  expect(consumer.installedSkillRoots.autoreview).toBe(
    path.dirname(sandbox.skillUsagePaths![0]!.readPath),
  );
  expect(Object.keys(unrelated.installedSkillRoots)).toEqual(["autoreview"]);
  run.mockResolvedValue({ termination: "exit", code: 0, stdout: "ordinary", stderr: "" });
  await expect(unrelated.run({ argv: ["ordinary"] })).resolves.toMatchObject({
    stdout: "ordinary",
  });
  expect(assertCommand).not.toHaveBeenCalled();
  await expect(consumer.run({ argv: ["installed-helper"] })).rejects.toBe(changed);
  expect(terminate).not.toHaveBeenCalled();
  expect(assertCommand).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledOnce();
  expect(finalize).toHaveBeenCalledTimes(2);
  snapshot.skills[0]!.source!.fileHost = "workspace";
  expect(installedRoots()).toEqual({});
  expect(await attestInstalledSkills(sandbox, snapshot)).toEqual([]);
  expect(attest).toHaveBeenCalledOnce();
});

it("stops registering selected installations when the turn is cancelled", async () => {
  const { sandbox, snapshot } = sandboxFixture();
  const first = snapshot.resolvedSkills![0]!;
  first.resourceRootIdentity = { realPath: first.baseDir, dev: "1", ino: "2" };
  const second = { ...first, name: "other", filePath: "/managed/other/SKILL.md" };
  snapshot.resolvedSkills!.push(second);
  snapshot.skills.push({
    name: second.name,
    source: { filePath: second.filePath, fileHost: "gateway" },
  });
  sandbox.skillUsagePaths!.push({
    ...sandbox.skillUsagePaths![0]!,
    skillName: second.name,
    skillFile: second.filePath,
  });
  const controller = new AbortController();
  const reason = new Error("Turn stopped");
  const firstInspection = Promise.withResolvers<null>();
  const attest = vi.fn(() => firstInspection.promise);
  sandbox.backend!.attestInstalledSkill = attest;
  const pending = attestInstalledSkills(sandbox, snapshot, () =>
    controller.signal.throwIfAborted(),
  );
  expect(attest).toHaveBeenCalledOnce();
  controller.abort(reason);
  firstInspection.resolve(null);
  await expect(pending).rejects.toBe(reason);
  await expect(
    attestInstalledSkills(sandbox, snapshot, () => controller.signal.throwIfAborted()),
  ).rejects.toBe(reason);
  expect(attest).toHaveBeenCalledOnce();
});

it("checks only the installations a live command consumes", async () => {
  const { sandbox, snapshot, capabilities, finalize, terminate } = sandboxFixture();
  const first = snapshot.resolvedSkills![0]!;
  const second = { ...first, name: "other", filePath: "/managed/other/SKILL.md" };
  snapshot.resolvedSkills!.push(second);
  snapshot.skills.push({
    name: second.name,
    source: { filePath: second.filePath, fileHost: "gateway" },
  });
  const checkSelected = vi.fn().mockResolvedValue(undefined);
  const checkOther = vi.fn().mockRejectedValue(new Error("Installation changed"));
  sandbox.backend!.capabilities = {};
  sandbox.attestedSkills = [first, second].map((skill) => ({
    name: skill.name,
    sourceFile: skill.filePath,
    containerRoot: path.dirname(skill.filePath),
    assertCommand: skill === first ? checkSelected : checkOther,
  }));
  const commands = capabilities().sandbox!;
  run.mockResolvedValue({ termination: "exit", code: 0, stdout: "selected", stderr: "" });
  await expect(
    commands.run({ argv: [path.join(commands.installedSkillRoots[first.name]!, "helper")] }),
  ).resolves.toMatchObject({ stdout: "selected" });
  expect(checkSelected).toHaveBeenCalledOnce();
  expect(checkOther).not.toHaveBeenCalled();

  const controller = new AbortController();
  const stopped = new Error("Invocation stopped");
  checkSelected.mockImplementationOnce(async () => controller.abort(stopped));
  await expect(
    commands.run({
      argv: [
        path.join(commands.installedSkillRoots[first.name]!, "helper"),
        commands.installedSkillRoots[second.name]!,
      ],
      signal: controller.signal,
    }),
  ).rejects.toBe(stopped);
  expect(checkSelected).toHaveBeenCalledTimes(2);
  expect(checkOther).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
  expect(terminate).not.toHaveBeenCalled();
  expect(finalize).toHaveBeenLastCalledWith(expect.objectContaining({ status: "failed" }));
});

it("offers duplex only to an admitted executing tool on a supporting backend with a selected attestation", () => {
  const { sandbox, snapshot } = sandboxFixture();
  const authority = createTestOperatorAuthority({ profileId: "caller", scopes: [] });
  const get = (admitted: boolean, executing: boolean, version2 = true) =>
    preparePluginToolExecutionCapabilities({
      sandbox,
      skillsSnapshot: snapshot,
      authority: admitted ? authority : undefined,
    })(() => {}, undefined, {
      contextVersion: version2 ? 2 : undefined,
      workspaceAccess: executing ? "execute" : true,
    }).sandbox?.runInstalledSkillExchange;
  sandbox.backend!.capabilities = { installedSkillExchange: true };
  expect(get(true, true)).toBeUndefined();
  const skill = snapshot.resolvedSkills![0]!;
  sandbox.attestedSkills = [
    {
      name: skill.name,
      sourceFile: skill.filePath,
      containerRoot: "C:\\protected\\autoreview",
      assertCommand: vi.fn(),
    },
  ];
  expect(get(false, true)).toBeUndefined();
  expect(get(true, false)).toBeUndefined();
  expect(get(true, true, false)).toBeUndefined();
  expect(get(true, true)).toBeTypeOf("function");
  sandbox.backend!.capabilities = {};
  expect(get(true, true)).toBeUndefined();
});

it("withholds protected installations on the SSH backend's mutable upload view", async () => {
  const fixture = sandboxFixture();
  const cfg = resolveSandboxConfigForAgent();
  cfg.backend = "ssh";
  cfg.ssh.target = "unused";
  cfg.ssh.workspaceRoot = "/remote";
  fixture.sandbox.backend = await createRemoteShellSandboxBackend(
    {
      sessionKey: "review-fixture",
      scopeKey: "review-fixture",
      workspaceDir: fixture.sandbox.workspaceDir,
      agentWorkspaceDir: fixture.sandbox.agentWorkspaceDir,
      cfg,
    },
    {
      createSession: async () => {
        throw new Error("No transport should run");
      },
      preprovisionedWorkdir: { runtimeId: "review-fixture", remoteWorkspaceDir: "/guest/repo" },
    },
  );
  expect(fixture.installedRoots()).toEqual({});
});

it.each([
  ["tmpfs", "/guest/repo/skills:rw"],
  ["tmpfs", "/guest/repo/skills/autoreview/scripts:rw"],
  ["binds", "/untrusted:/guest/repo/skills/autoreview/scripts:rw"],
] as const)("withholds a protected installation hidden by %s at %s", async (kind, overlay) => {
  const fixture = sandboxFixture();
  fixture.sandbox.docker[kind] = [overlay];
  fixture.sandbox.fsPreparation = await prepareSandboxFsContext(fixture.sandbox);
  expect(fixture.installedRoots()).toEqual({});
});

it.each([
  { kind: "retired", error: "retired" },
  { kind: "cancelled", error: "signal" },
  { kind: "stdin", error: "does not support piped" },
])("finalizes owned command resources after $kind rejection", async ({ kind, error }) => {
  const fixture = sandboxFixture();
  const prepared = createDeferred();
  let active = true;
  if (kind === "retired") {
    const build = fixture.build.getMockImplementation()!;
    fixture.build.mockImplementation(async () => {
      await prepared.promise;
      return build();
    });
  }
  if (kind === "cancelled") {
    run.mockResolvedValue({ termination: "signal", code: null, stdout: "", stderr: "" });
  }
  const capability = preparePluginToolExecutionCapabilities({ sandbox: fixture.sandbox })(() => {
    if (!active) {
      throw new Error("retired");
    }
  });
  const pending = capability.sandbox!.run({
    argv: ["trusted-helper", "literal; argument"],
    ...(kind === "stdin" ? { input: "complete response" } : {}),
  });
  if (kind === "retired") {
    active = false;
    prepared.resolve();
  }
  await expect(pending).rejects.toThrow(error);
  if (kind !== "cancelled") {
    expect(run).not.toHaveBeenCalled();
  }
  expect(fixture.terminate).toHaveBeenCalledTimes(kind === "cancelled" ? 1 : 0);
  expect(fixture.finalize).toHaveBeenCalledOnce();
});

it.each(["local", "backend"] as const)(
  "reaps an attempted %s launch that rejects before returning a process",
  async (route) => {
    const fixture = sandboxFixture();
    const error = new Error("Launch did not return a process");
    const launch = vi.fn().mockRejectedValue(error);
    if (route === "backend") {
      fixture.sandbox.backend!.buildExecSpec = async () => ({
        argv: [],
        env: {},
        stdinMode: "pipe-closed",
        launch,
      });
    } else {
      run.mockRejectedValue(error);
    }
    const command = fixture.capabilities().sandbox!;
    await expect(command.run({ argv: ["helper"] })).rejects.toBe(error);
    expect(route === "backend" ? launch : run).toHaveBeenCalledOnce();
    expect(fixture.terminate).toHaveBeenCalledOnce();
    expect(fixture.finalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  },
);

it("releases managed workspace admission while the helper waits for exchange commands", async () => {
  const fixture = sandboxFixture();
  const output = { termination: "exit", code: 0, stdout: "complete", stderr: "" } as const;
  const helper = createDeferred<typeof output>();
  const entered = createDeferred();
  run
    .mockImplementationOnce(async () => {
      entered.resolve();
      return await helper.promise;
    })
    .mockResolvedValue(output);
  let admitted = false;
  let retained = 0;
  fixture.sandbox.fsBridge = createSandboxFsBridge({
    sandbox: { ...fixture.sandbox, backend: fixture.sandbox.backend! },
  });
  bindLocalSandboxWorkspace(fixture.sandbox, {
    workspaceDir: fixture.sandbox.workspaceDir,
    workspaceCwd: fixture.sandbox.workspaceDir,
    assertCurrent() {},
    retain() {
      retained++;
      return () => {
        retained--;
      };
    },
    async provision(action) {
      if (admitted) {
        throw new Error("workspace reconciliation is already held");
      }
      admitted = true;
      try {
        return await action();
      } finally {
        admitted = false;
      }
    },
    async terminate(action) {
      await action();
    },
    async checkpoint() {},
    [Symbol.dispose]() {},
  });
  const capability = preparePluginToolExecutionCapabilities({ sandbox: fixture.sandbox })(() => {});
  const pending = capability.sandbox!.run({ argv: ["helper"] });
  try {
    await awaitGateBeforeSettlement(entered.promise, pending, "helper did not launch");
    expect(admitted).toBe(false);
    expect(retained).toBe(1);
    await expect(capability.sandbox!.run({ argv: ["exchange-command"] })).resolves.toMatchObject({
      code: 0,
    });
  } finally {
    helper.resolve(output);
    await pending;
  }
  expect(retained).toBe(0);
});

function streamingRemoteProcess(
  script: (emit: (stream: "stdout" | "stderr", chunk: string) => void) => void,
) {
  const listeners = {
    stdout: [] as ((chunk: string) => void)[],
    stderr: [] as ((chunk: string) => void)[],
  };
  let finish: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void = () => {};
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    finish = resolve;
  });
  const written: string[] = [];
  const kill = vi.fn((signal?: NodeJS.Signals) => finish({ code: null, signal: signal ?? null }));
  const dispose = vi.fn();
  const adapter = {
    supportsRawOutput: false,
    stdin: {
      write: (data: string | Buffer, cb?: (error?: Error | null) => void) => {
        written.push(data.toString());
        cb?.();
      },
      end: () => {
        script((stream, chunk) => {
          for (const listener of listeners[stream]) {
            listener(chunk);
          }
        });
      },
    },
    onStdout: (listener: (chunk: string) => void) => {
      listeners.stdout.push(listener);
    },
    onStderr: (listener: (chunk: string) => void) => {
      listeners.stderr.push(listener);
    },
    wait: () => exit,
    kill,
    dispose,
  };
  return {
    adapter,
    written,
    kill,
    dispose,
    finish: (code: number) => finish({ code, signal: null }),
  };
}

it("streams plugin commands through the backend process on a backend without a local process", async () => {
  const fixture = sandboxFixture();
  const backend = fixture.sandbox.backend!;
  const remote = streamingRemoteProcess((emit) => {
    emit("stdout", "remote-out");
    emit("stderr", "remote-err");
    remote.finish(4);
  });
  const buildExecSpec = vi.fn<typeof backend.buildExecSpec>(async () => ({
    argv: [],
    env: {},
    stdinMode: "pipe-open",
    launch: async () => remote.adapter,
  }));
  backend.buildExecSpec = buildExecSpec;
  const runShell = vi.fn<typeof backend.runShellCommand>();
  backend.runShellCommand = runShell;
  const capability = preparePluginToolExecutionCapabilities({ sandbox: fixture.sandbox })(() => {});

  await expect(
    capability.sandbox!.run({ argv: ["helper", "literal; argument"], input: "request" }),
  ).resolves.toEqual({ stdout: "remote-out", stderr: "remote-err", code: 4 });
  expect(buildExecSpec).toHaveBeenCalledWith(
    expect.objectContaining({
      command: "'helper' 'literal; argument'",
      argv: ["helper", "literal; argument"],
      stdin: true,
    }),
  );
  expect(remote.written).toEqual(["request"]);
  expect(remote.dispose).toHaveBeenCalledOnce();
  expect(runShell).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(fixture.terminate).not.toHaveBeenCalled();
  expect(fixture.finalize).toHaveBeenCalledWith(
    expect.objectContaining({ status: "completed", exitCode: 4 }),
  );
});

it("stops a backend process as soon as its output crosses the plugin limit", async () => {
  const fixture = sandboxFixture();
  const backend = fixture.sandbox.backend!;
  const remote = streamingRemoteProcess((emit) => {
    emit("stdout", "12345");
    emit("stdout", "678901");
  });
  backend.buildExecSpec = async () => ({
    argv: [],
    env: {},
    stdinMode: "pipe-open",
    launch: async () => remote.adapter,
  });
  const capability = preparePluginToolExecutionCapabilities({ sandbox: fixture.sandbox })(() => {});

  await expect(capability.sandbox!.run({ argv: ["noisy"], maxOutputBytes: 10 })).rejects.toThrow(
    "Sandbox command did not complete (output-limit).",
  );
  expect(remote.kill).toHaveBeenCalledWith("SIGKILL");
  expect(fixture.terminate).toHaveBeenCalledOnce();
  expect(fixture.finalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
});

it("selects the permitted default before execution", async () => {
  const execution = modelExecution(["default"]);
  expect(execution.cliEntryPath).toBe(path.resolve(import.meta.dirname, "../../openclaw.mjs"));
  const action = vi.fn(async ({ model, agentId }: { model: string; agentId: string }) => ({
    model,
    agentId,
  }));
  await expect(execution.run({ ...preferred, explicit: true }, action)).rejects.toThrow(
    "cannot use this model",
  );
  expect(action).not.toHaveBeenCalled();
  await expect(execution.run(preferred, action)).resolves.toEqual({
    model: "fixture/default",
    agentId: "caller",
  });
});

it("keeps an allowed canonical model and refuses an empty permitted selection", async () => {
  await expect(
    modelExecution(["preferred"]).run(preferred, async ({ model }) => model),
  ).resolves.toBe("fixture/preferred");
  await expect(
    modelExecution(["preferred", "default"], { allow: ["fixture/default"] }).run(
      preferred,
      async ({ model }) => model,
    ),
  ).resolves.toBe("fixture/default");
  const action = vi.fn(async () => "must not execute");
  await expect(modelExecution([]).run(preferred, action)).rejects.toThrow(
    "No permitted reviewer model",
  );
  expect(action).not.toHaveBeenCalled();
});
