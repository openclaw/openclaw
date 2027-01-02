import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { hydratePromptMediaMessages } from "../embedded-agent-runner/run/images.js";
import { prepareEmbeddedAttemptPromptExecution } from "../embedded-agent-runner/run/prompt-image-preparation.js";
import { prepareCronStreamExecPolicy } from "../tools/cron-tool-write.js";
import { checkSynchronousLoginShell, observeWorkspaceWriter } from "../workspace-write-scope.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { registerSandboxBackend } from "./backend.js";
import type { CreateSandboxBackendParams } from "./backend.types.js";
import { isSandboxContainerInUse } from "./container-usage.js";
import { createConfig } from "./context-custody.test-support.js";
import { resolveSandboxFileMutationQueueKey } from "./file-mutation-identity.js";
import { createSandboxFsBridge, resolveSandboxReferencePath } from "./fs-bridge.js";
import { isSandboxProvisioningError } from "./provisioning-error.js";
import { createStartingSandboxContext, getSandboxStart } from "./starting-context.js";
import type { SandboxContext } from "./types.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const createBackend = vi.hoisted(() =>
  vi.fn<(params: CreateSandboxBackendParams) => Promise<SandboxBackendHandle>>(),
);

// mock-isolation: The test decides when the container has started.
vi.mock("./docker-backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-backend.js")>()),
  createPodmanSandboxBackend: createBackend,
}));

const {
  ensureSandboxWorkspaceForSession,
  resolveSandboxContext,
  resolveSandboxContextBeforeStart,
} = await import("./context.js");
let start = Promise.withResolvers<SandboxBackendHandle>();
let requested = Promise.withResolvers<void>();
const openSandboxes: SandboxContext[] = [];
beforeEach(() => {
  start = Promise.withResolvers();
  requested = Promise.withResolvers();
  createBackend.mockReset().mockImplementation(() => {
    requested.resolve();
    return start.promise;
  });
});

afterEach(async () => {
  start.resolve(startedBackend());
  for (const sandbox of openSandboxes.splice(0)) {
    sandbox[Symbol.dispose]?.();
  }
  await nextTurn();
});

function startedBackend(overrides: Partial<SandboxBackendHandle> = {}): SandboxBackendHandle {
  const backend: SandboxBackendHandle = {
    id: "podman",
    runtimeId: "started",
    runtimeLabel: "started",
    workdir: "/workspace",
    capabilities: { readOnlyResourceMounts: true },
    buildExecSpec: async ({ command }) => ({
      argv: ["podman", command],
      env: {},
      stdinMode: "pipe-closed",
    }),
    runShellCommand: vi.fn(async () => ({
      stdout: Buffer.from("ran"),
      stderr: Buffer.alloc(0),
      code: 0,
    })),
    prepareProcessCleanup: (env) => ({
      env: { ...env, MARK: "1" },
      terminate: async () => undefined,
      interrupt: async () => true,
    }),
    createFsBridge: ({ sandbox }) =>
      createSandboxFsBridge({
        sandbox: { ...sandbox, backend },
        containerOnlyMounts: ["/workspace/masked"],
      }),
    ...overrides,
  };
  return backend;
}

async function open(
  startInBackground = true,
  assertCurrent?: () => void,
  docker?: { setupCommand: string },
) {
  const workspaceDir = await fs.realpath(tempDirs.make("openclaw-background-start-"));
  const sandbox = await (
    startInBackground ? resolveSandboxContextBeforeStart : resolveSandboxContext
  )({
    config: createConfig({
      backend: "podman",
      scope: "session",
      workspaceAccess: "rw",
      docker,
    }),
    sessionKey: "agent:main:main",
    workspaceDir,
    ...(assertCurrent ? { assertCurrent } : {}),
  });
  if (!sandbox?.backend || !sandbox.fsBridge) {
    throw new Error("Expected a sandbox");
  }
  openSandboxes.push(sandbox);
  return { sandbox, backend: sandbox.backend, bridge: sandbox.fsBridge, workspaceDir };
}

const pending = async (work: Promise<unknown>) =>
  (await Promise.race([work.then(() => "done"), nextTurn("waiting")])) === "waiting";

it.skipIf(process.platform === "win32")(
  "checks the active writer before and after the mount transition",
  async () => {
    const { bridge, workspaceDir } = await open();
    const controller = new AbortController();
    const check = (file: string) => checkSynchronousLoginShell(path.join(workspaceDir, file), []);
    await fs.mkdir(path.join(workspaceDir, "masked"));
    for (const file of ["sh", "masked/sh"]) {
      await fs.writeFile(path.join(workspaceDir, file), "fixture", { mode: 0o700 });
    }
    const writer = { bridge, root: workspaceDir, signal: controller.signal, workspaceOnly: true };
    observeWorkspaceWriter(writer, bridge);
    try {
      expect(() => check("sh")).toThrow(/file tool/);
      expect(() => check("masked/sh")).toThrow(/file tool/);
      start.resolve(startedBackend());
      await getSandboxStart(bridge)!();
      expect(() => check("sh")).toThrow(/file tool/);
      check("masked/sh");
    } finally {
      controller.abort();
    }
    check("sh");
  },
);

it("returns before the container runs, and commands wait for it", async () => {
  const { sandbox, backend, bridge, workspaceDir } = await open();
  expect(createBackend).toHaveBeenCalledOnce();
  expect(sandbox.containerWorkdir).toBe("/workspace");
  expect(sandbox.runtimeId).toMatch(/^openclaw-/u);
  expect(bridge.resolvePath({ filePath: "notes.md" })).toMatchObject({
    hostPath: path.join(workspaceDir, "notes.md"),
  });
  expect(() => backend.prepareProcessCleanup!({})).toThrow("not finished starting");

  const command = backend.runShellCommand({ script: "true" });
  const spec = backend.buildExecSpec({ command: "ls", env: {}, usePty: false });
  expect(await pending(Promise.race([command, spec]))).toBe(true);

  start.resolve(startedBackend());
  expect((await command).stdout.toString()).toBe("ran");
  expect((await spec).argv).toEqual(["podman", "ls"]);
  await getSandboxStart(backend)!();
  expect(backend.prepareProcessCleanup!({}).env).toEqual({ MARK: "1" });
  expect(() => bridge.resolvePath({ filePath: "masked/a" })).toThrow("container-only");
});

it("keeps an empty prompt bound while a previously used sandbox starts in the background", async () => {
  const root = await fs.realpath(tempDirs.make("sandbox-empty-selection-"));
  const params = {
    config: createConfig({
      backend: "podman",
      scope: "session",
      workspaceAccess: "ro",
      workspaceRoot: path.join(root, "sandboxes"),
    }),
    sessionKey: "agent:main:empty",
    workspaceDir: root,
    skillsSnapshot: { prompt: "", skills: [], skillFilter: [] },
  };
  const info = await ensureSandboxWorkspaceForSession(params);
  if (!info?.skillsWorkspaceDir) {
    throw new Error("Missing sandbox skills directory");
  }
  const manifest = path.join(info.skillsWorkspaceDir, "skills", ".openclaw-sync.json");
  await fs.writeFile(
    manifest,
    JSON.stringify({
      ...JSON.parse(await fs.readFile(manifest, "utf8")),
      runtime: {
        generations: [],
        selections: [
          {
            contextKey: "a".repeat(64),
            identity: '["demo","demo"]',
            skillName: "demo",
            destination: null,
          },
        ],
      },
    }),
  );
  const opened = resolveSandboxContextBeforeStart(params);
  await requested.promise;
  expect(await pending(opened)).toBe(false);
  const sandbox = await opened;
  if (!sandbox?.backend) {
    throw new Error("Expected a starting sandbox");
  }
  openSandboxes.push(sandbox);
  expect(sandbox.skillsSelectionBound).toBe(true);
  expect(sandbox.skillUsagePaths).toEqual([]);
  expect(sandbox.skillsPending).toBeUndefined();
  const command = sandbox.backend.runShellCommand({ script: "true" });
  expect(await pending(command)).toBe(true);
  start.resolve(startedBackend());
  expect((await command).code).toBe(0);
});

it("holds project folder readers until the earlier changes are checked", async () => {
  const { sandbox, backend, bridge } = await open();
  const checked = Promise.withResolvers<boolean>();
  const starting = createStartingSandboxContext(
    { ...sandbox, backend, fsBridge: bridge },
    new Promise(() => {}),
    () => checked.promise,
  );
  const reader = starting.workspaceSync!.settle();
  expect(await pending(reader)).toBe(true);
  checked.resolve(false);
  await reader;

  const settle = vi.fn(async () => {});
  const container = Promise.withResolvers<Parameters<typeof createStartingSandboxContext>[0]>();
  const planned = { ...sandbox, backend, fsBridge: bridge };
  const blocked = createStartingSandboxContext(
    planned,
    container.promise,
    async () => true,
  ).workspaceSync!.settle();
  expect(await pending(blocked)).toBe(true);
  container.resolve({
    ...planned,
    workspaceSync: { defer: () => {}, settle, finish: async () => {} },
  });
  await blocked;
  expect(settle).toHaveBeenCalledOnce();
});

it("checks file operations against the mounts of the started container", async () => {
  const { bridge } = await open();
  const read = bridge.readFile({ filePath: "masked/secret" });
  expect(await pending(read.catch(() => undefined))).toBe(true);
  start.resolve(startedBackend());
  await expect(read).rejects.toThrow("container-only");
});

it("resolves prompt references from the configuration while the container starts", async () => {
  const { bridge, workspaceDir } = await open();
  await expect(resolveSandboxReferencePath(bridge, { filePath: "docs" })).resolves.toMatchObject({
    hostPath: path.join(workspaceDir, "docs"),
  });
});

it("waits for the container before it identifies a file to change", async () => {
  const { bridge, workspaceDir } = await open();
  const identity = resolveSandboxFileMutationQueueKey({
    bridge,
    root: workspaceDir,
    filePath: "a.txt",
    cwd: workspaceDir,
  });
  expect(await pending(identity.catch(() => undefined))).toBe(true);
  const runShellCommand = vi.fn<SandboxBackendHandle["runShellCommand"]>(async () => ({
    stdout: Buffer.from("/workspace/a.txt\n"),
    stderr: Buffer.alloc(0),
    code: 0,
  }));
  start.resolve(startedBackend({ runShellCommand }));
  await identity;
  expect(runShellCommand).toHaveBeenCalled();
});

it("reports a failed start to every operation that needed the container", async () => {
  const { sandbox, backend, bridge } = await open();
  const command = backend.runShellCommand({ script: "true" }).catch((error: unknown) => error);
  start.reject(new Error("no space left on device"));
  const error = await command;
  expect(isSandboxProvisioningError(error)).toBe(true);
  expect(error).toMatchObject({ message: "no space left on device" });
  await expect(bridge.readFile({ filePath: "a" })).rejects.toThrow("no space left on device");
  sandbox[Symbol.dispose]?.();
});

it.each([
  { name: "./fourth.png", reason: "no space left on device" },
  { name: "/uploads/fourth.png", reason: "no space left on device" },
  { name: "./fourth.png", reason: "stopped" },
])("ends a turn that names $name while the container starts: $reason", async ({ name, reason }) => {
  const { sandbox, workspaceDir } = await open();
  const controller = new AbortController();
  const images = prepareEmbeddedAttemptPromptExecution({
    attempt: { model: { input: ["text", "image"] }, workspaceDir },
    mediaOwnerAgentId: "main",
    effectiveFsWorkspaceOnly: false,
    effectiveWorkspace: workspaceDir,
    prompt: `describe ${name}`,
    sandbox,
    skipPromptSubmission: false,
    signal: controller.signal,
  });
  if (reason === "stopped") {
    controller.abort(new Error(reason));
  } else {
    start.reject(new Error(reason));
  }
  await expect(images).rejects.toThrow(reason);
});

it("lets a stopped turn leave the wait for an earlier image", async () => {
  const { sandbox, bridge, workspaceDir } = await open();
  const controller = new AbortController();
  const message = {
    role: "user" as const,
    content: "what is this",
    timestamp: 1,
    __openclaw: { media: [{ path: "media/inbound/a.png", contentType: "image/png" }] },
  };
  const hydrated = hydratePromptMediaMessages([message], {
    model: { input: ["text", "image"] },
    workspaceDir,
    sandbox: { root: sandbox.workspaceDir, bridge },
    signal: controller.signal,
  });
  expect(await pending(hydrated.catch(() => undefined))).toBe(true);
  controller.abort(new Error("stopped"));
  await expect(hydrated).rejects.toThrow("stopped");
});

it("saves a stream that runs on the Gateway without waiting for the container", async () => {
  const { sandbox } = await open();
  const prepare = (host: "gateway" | "sandbox") =>
    prepareCronStreamExecPolicy({
      opts: {
        agentId: "main",
        agentSessionKey: "agent:main:main",
        config: {
          agents: { defaults: { sandbox: { mode: "all" } } },
          tools: { exec: { host, security: "full", ask: "off" } },
        },
        sandboxed: true,
        sandboxContext: sandbox,
      },
      creatorTools: [{ name: "exec", execOrigin: "openclaw" }],
      assertConfigCurrent: () => undefined,
    });
  expect((await prepare("gateway")).sandboxContext).toBeUndefined();
  const inSandbox = prepare("sandbox");
  start.reject(new Error("no space left on device"));
  await expect(inSandbox).rejects.toThrow("no space left on device");
});

it("lets a cancelled command stop waiting while the container still starts", async () => {
  const { backend } = await open();
  const controller = new AbortController();
  const command = backend.runShellCommand({ script: "true", signal: controller.signal });
  controller.abort(new Error("stopped"));
  await expect(command).rejects.toThrow("stopped");
  await expect(getSandboxStart(backend)!(controller.signal)).rejects.toThrow("stopped");
  start.resolve(startedBackend());
  await getSandboxStart(backend)!();
});

it("drops a start whose turn lost its access", async () => {
  let current = true;
  const { backend } = await open(true, () => {
    if (!current) {
      throw new Error("access ended");
    }
  });
  current = false;
  const run = vi.fn<SandboxBackendHandle["runShellCommand"]>();
  start.resolve(startedBackend({ runShellCommand: run }));
  await expect(backend.runShellCommand({ script: "true" })).rejects.toThrow("access ended");
  expect(run).not.toHaveBeenCalled();
});

it("keeps the turn's container in use after its start failed", async () => {
  const { sandbox, backend } = await open();
  const scopeKey = createBackend.mock.calls[0]![0].scopeKey;
  start.reject(new Error("no space left on device"));
  await expect(getSandboxStart(backend)!()).rejects.toThrow("no space left on device");
  await nextTurn();
  expect(isSandboxContainerInUse(scopeKey)).toBe(true);
  sandbox[Symbol.dispose]?.();
  await nextTurn();
  expect(isSandboxContainerInUse(scopeKey)).toBe(false);
});

it("keeps an ended turn's container in use until its start settles", async () => {
  const { sandbox, backend } = await open();
  const scopeKey = createBackend.mock.calls[0]![0].scopeKey;
  sandbox[Symbol.dispose]?.();
  expect(isSandboxContainerInUse(scopeKey)).toBe(true);
  start.resolve(startedBackend());
  await getSandboxStart(backend)!();
  await nextTurn();
  expect(isSandboxContainerInUse(scopeKey)).toBe(false);
});

it("still waits when a plugin replaced the container backend", async () => {
  const unregister = registerSandboxBackend("podman", createBackend);
  onTestFinished(unregister);
  const opened = open();
  await requested.promise;
  expect(await pending(opened)).toBe(true);
  start.resolve(startedBackend());
  expect((await opened).sandbox.runtimeId).toBe("started");
});

it.each([
  { label: "a caller does not opt in", background: false, docker: undefined },
  { label: "a setup command runs", background: true, docker: { setupCommand: "make" } },
] as const)("still waits for the container when $label", async ({ background, docker }) => {
  const opened = open(background, undefined, docker);
  await requested.promise;
  expect(await pending(opened)).toBe(true);
  start.resolve(startedBackend());
  expect((await opened).sandbox.runtimeId).toBe("started");
});
