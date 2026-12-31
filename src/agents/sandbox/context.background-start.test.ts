import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { hydratePromptMediaMessages } from "../embedded-agent-runner/run/images.js";
import { prepareEmbeddedAttemptPromptExecution } from "../embedded-agent-runner/run/prompt-image-preparation.js";
import { prepareCronStreamExecPolicy } from "../tools/cron-tool-write.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { registerSandboxBackend } from "./backend.js";
import type { CreateSandboxBackendParams } from "./backend.types.js";
import { execEmptySandboxContainerInventory } from "./container-engine.inventory.test-support.js";
import { execContainer } from "./container-engine.js";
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
vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: vi.fn(),
}));

const { resolveSandboxContext, resolveSandboxContextBeforeStart } = await import("./context.js");
let start = Promise.withResolvers<SandboxBackendHandle>();
let requested = Promise.withResolvers<void>();
const openSandboxes: SandboxContext[] = [];
beforeEach(() => {
  start = Promise.withResolvers();
  requested = Promise.withResolvers();
  vi.mocked(execContainer).mockImplementation(execEmptySandboxContainerInventory);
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
  scope: "session" | "shared" = "session",
) {
  const workspaceDir = await fs.realpath(tempDirs.make("openclaw-background-start-"));
  const sandbox = await (
    startInBackground ? resolveSandboxContextBeforeStart : resolveSandboxContext
  )({
    config: createConfig({
      backend: "podman",
      scope,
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

it("waits for workspace admission before returning the new shared container name", async () => {
  const root = tempDirs.make("openclaw-background-admission-");
  await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
    const inventory = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(execContainer).mockImplementation(async (engine, args) => {
      if (args[0] === "ps") {
        inventory.resolve();
        await release.promise;
      }
      return execEmptySandboxContainerInventory(engine, args);
    });
    const opened = open(true, undefined, undefined, "shared");
    try {
      await awaitGateBeforeSettlement(inventory.promise, opened, "Workspace admission was skipped");
      expect(await pending(opened)).toBe(true);
      expect(createBackend).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    const { sandbox, backend } = await opened;
    expect(sandbox.runtimeId).toBe("openclaw-sbx-podman-shared-a4d26868");
    start.resolve(startedBackend({ runtimeId: sandbox.runtimeId }));
    await getSandboxStart(backend)!();
    sandbox[Symbol.dispose]?.();
  });
});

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
