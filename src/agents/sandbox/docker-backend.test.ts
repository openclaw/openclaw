import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { installAgentGitShim } from "../../infra/agent-git-shim-install.js";
import { resolveGatewayServiceCgroupDirectory } from "../../process/linux-exec-cgroup.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { managedGitHubIdentityEnvironment } from "../github-tool-identity-env.js";
import type { CreateSandboxBackendParams, SandboxBackendHandle } from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import type { SandboxContainerEngineTarget } from "./container-engine.js";
import { writeFakeSystemdScope } from "./container-engine.scope.test-support.js";
import { containerState } from "./container-inspect.js";
import { admitSandboxSkillRuntime, canRunReleasedSkill } from "./skill-runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

vi.mock("../../process/linux-exec-cgroup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/linux-exec-cgroup.js")>()),
  resolveGatewayServiceCgroupDirectory: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  containerState: vi.fn(),
  ensureSandboxContainer: vi.fn(),
  execContainer: vi.fn(),
  execContainerRaw: vi.fn(),
  validateSandboxContainerEngineTarget: vi.fn(),
}));

vi.mock("./docker.js", async () => {
  const actual = await vi.importActual<typeof import("./docker.js")>("./docker.js");
  return { ...actual, ...mocks };
});

vi.mock("./container-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./container-engine.js")>()),
  execContainer: mocks.execContainer,
}));

// mock-isolation: Ordinary-engine fixtures must not discover or bind a real persistent Docker transport.
vi.mock("./docker-persistent-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-persistent-target.js")>()),
  captureDockerPersistentTarget: async () => undefined,
  bindDockerPersistentTarget: vi.fn(),
  readDockerPersistentContainer: vi.fn(),
}));

const {
  createDockerSandboxBackend,
  createPodmanSandboxBackend,
  dockerSandboxBackendManager,
  podmanSandboxBackendManager,
} = await import("./docker-backend.js");

const containerId = "a".repeat(64);
const scopeKey = `agent:coder:workspace:${"a".repeat(32)}`;
const readOnlyResourceMounts = [
  { hostPath: "/host/attachments", containerPath: "/openclaw/attachments" },
];
const completed = { status: "completed", exitCode: 0, timedOut: false } as const;
const localTarget: SandboxContainerEngineTarget = { key: "local", globalArgs: [] };

function createConfig(backend?: "docker" | "podman", browserEnabled = true): OpenClawConfig {
  const sandbox = {
    mode: "all",
    scope: "session",
    workspaceAccess: "none",
    backend,
    docker: { image: "openclaw-sandbox:trixie-slim" },
    browser: { enabled: browserEnabled, image: "openclaw-sandbox-browser:trixie-slim" },
  } satisfies NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["sandbox"];
  return { agents: { defaults: { sandbox }, entries: {} } };
}

function backendParams(
  overrides: Partial<CreateSandboxBackendParams> = {},
): CreateSandboxBackendParams {
  return {
    sessionKey: "agent:coder:main",
    scopeKey: "agent:coder:main",
    workspaceDir: "/workspace",
    agentWorkspaceDir: "/workspace",
    cfg: resolveSandboxConfigForAgent(createConfig()),
    ...overrides,
  };
}

async function createDockerExecBackend() {
  provision();
  return createDockerSandboxBackend(backendParams({ scopeKey, readOnlyResourceMounts }));
}

it.skipIf(process.platform !== "linux").each([
  ["docker", "profile"],
  ["docker", "configured prefix"],
  ["docker", "image"],
  ["docker", "shadowed image"],
  ["podman", "profile"],
  ["podman", "configured prefix"],
  ["podman", "image"],
] as const)(
  "qualifies %s Node in the exec workdir using the %s and no profile chatter",
  async (engine, origin) => {
    const cfg = resolveSandboxConfigForAgent(createConfig(engine, false));
    const workdir = fs.realpathSync(tempDirs.make("sandbox-node-workdir-"));
    const prefix = tempDirs.make("sandbox-node-prefix-");
    fs.symlinkSync("/bin/mkdir", path.join(prefix, "mkdir"));
    cfg.docker.workdir = workdir;
    cfg.docker.env = { PATH: prefix, PROBE_ENV: "configured" };
    provision("sandbox-probe", engine === "podman" ? localTarget : undefined);
    const create = engine === "docker" ? createDockerSandboxBackend : createPodmanSandboxBackend;
    const backend = await create(backendParams({ cfg }));
    mocks.execContainer.mockResolvedValue(engineResult(`${"a".repeat(64)} true false`));
    const directory = tempDirs.make("sandbox-node-bin-");
    const node = path.join(directory, "node");
    fs.symlinkSync(resolveTestNodeExecPath(), path.join(directory, "runtime"));
    fs.writeFileSync(
      node,
      [
        "#!/bin/sh",
        '[ "$HOME" = "$PWD" ] && [ "$PROBE_ENV" = configured ] || exit 7',
        '[ "$TMPDIR" = "$PWD/.openclaw/tmp" ] && [ -d "$TMPDIR" ] || exit 8',
        'exec "${0%/*}/runtime" "$@"',
      ].join("\n"),
      { mode: 0o755 },
    );
    const profile = origin === "profile" ? directory : tempDirs.make("sandbox-login-bin-");
    if (origin === "shadowed image") {
      fs.writeFileSync(path.join(profile, "node"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    }
    const configured = origin === "configured prefix";
    const image = origin === "profile" || configured ? "/unavailable" : directory;
    let reject = false;
    const staged: string[] = [];
    mocks.execContainerRaw.mockImplementation(async (_engine, argv: string[]) => {
      expect(argv.slice(0, 5)).toEqual(["exec", "-i", "-w", workdir, "--env-file"]);
      const file = argv[5]!;
      staged.push(file);
      const env = Object.fromEntries(
        fs
          .readFileSync(file, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => line.split("=")),
      );
      const shell = argv.slice(7);
      expect(shell.slice(0, 2)).toEqual(["sh", "-c"]);
      expect(shell[2]).toContain('exec /bin/sh -lc "$probe"');
      const result = spawnSync(
        "/bin/sh",
        [
          "-c",
          shell[2]!.replace("/bin/sh -lc", "/bin/sh -c"),
          shell[3]!,
          (reject ? "exit 5; " : 'echo "profile greeting"; PATH="$TEST_LOGIN_PATH"; ') + shell[4],
          ...shell.slice(5),
        ],
        {
          cwd: argv[3],
          env: {
            ...env,
            PATH: image,
            TEST_LOGIN_PATH: profile,
            NODE_OPTIONS: "--require=/missing-preload.cjs",
            NODE_PATH: "/missing",
          },
        },
      );
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    });
    const input = {
      backend,
      guestSkillsDir: "/workspace/skills",
      rootIdentity: "fixture",
      pathPrepend: configured ? [directory] : undefined,
    };
    if (configured) {
      fs.writeFileSync(
        path.join(directory, "python3"),
        '#!/bin/sh\n[ "$1 $2 $3" = "-I -B -c" ] && printf 1\n',
        { mode: 0o755 },
      );
      expect(await canRunReleasedSkill(backend, undefined, input.pathPrepend)).toBe(true);
      expect(await canRunReleasedSkill(backend)).toBe(false);
      expect(cfg.docker.env.PATH).toBe(prefix);
    }
    const requiredRuntime = {
      kind: "installed",
      family: "node",
      executable: node,
    } as const;
    expect(await admitSandboxSkillRuntime(input)).toMatchObject(requiredRuntime);
    expect(await admitSandboxSkillRuntime({ ...input, requiredRuntime })).toMatchObject(
      requiredRuntime,
    );
    reject = true;
    expect(await admitSandboxSkillRuntime({ ...input, requiredRuntime })).toMatchObject({
      kind: "pending",
    });
    expect(staged).toHaveLength(configured ? 5 : 3);
    for (const file of staged) {
      expect(fs.existsSync(file)).toBe(false);
    }
    for (const call of mocks.execContainerRaw.mock.calls) {
      const options = call[2];
      expect(options.signal).toBeInstanceOf(AbortSignal);
      if (engine === "docker") {
        expect(mocks.validateSandboxContainerEngineTarget).toHaveBeenCalledWith(
          expect.anything(),
          undefined,
          options.signal,
        );
      }
    }
  },
);

const finalize = (backend: SandboxBackendHandle, token: unknown) =>
  backend.finalizeExec?.({ ...completed, token });
const envFile = (spec: { argv: string[] }) => spec.argv[spec.argv.indexOf("--env-file") + 1]!;

function assertStaged(staged: string, expected: Record<string, string>) {
  for (const [key, value] of Object.entries(expected)) {
    expect(staged).toContain(`${key}=${value}\n`);
  }
}

const mount = (type: string, source: string, destination: string, writable = true) => ({
  Type: type,
  Source: source,
  Destination: destination,
  RW: writable,
});

type Bridge = { resolvePath: (input: { filePath: string }) => unknown };
function assertMasked(bridge: Bridge, paths: string[]) {
  for (const filePath of paths) {
    expect(() => bridge.resolvePath({ filePath })).toThrow("container-only");
  }
}

function provision(containerName = "sandbox-container", podmanTarget?: typeof localTarget) {
  mocks.ensureSandboxContainer.mockImplementationOnce(async (_params, prepare) =>
    prepare({ containerName, containerId, podmanTarget }),
  );
}

const bind = (source: string, target: string, writable: boolean) => ({ source, target, writable });
const engineResult = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const rawResult = (code = 0, stderr = "") => ({
  code,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
});

function launch(spec: { argv: string[]; env?: NodeJS.ProcessEnv }, cwd: string) {
  const {
    status: code,
    stdout,
    stderr,
    error,
  } = spawnSync(spec.argv[0]!, spec.argv.slice(1), {
    cwd,
    env: { ...spec.env, PATH: `${cwd}${path.delimiter}${process.env.PATH}` },
    encoding: "utf8",
  });
  if (error) {
    throw error;
  }
  return { code, stdout, stderr };
}

async function mountedBridge(
  binds: ReturnType<typeof bind>[],
  tmpfs: Partial<Record<string, string>>,
  table: string,
  extraMounts: { Type: string; Source: string; Destination: string; RW: boolean }[] = [],
) {
  const inspected = {
    Mounts: [
      mount("bind", "/host/project", "/workspace"),
      ...extraMounts,
      ...binds.map(({ source, target, writable }) => mount("bind", source, target, writable)),
    ],
    Tmpfs: tmpfs,
  };
  const baseMounts =
    "1 1 0:1 / / rw - overlay overlay rw\n2 1 8:1 /project /workspace rw - ext4 /dev/root rw\n";
  mocks.execContainer
    .mockResolvedValueOnce(engineResult(JSON.stringify(inspected)))
    .mockResolvedValueOnce(engineResult(baseMounts + table));
  const backend = await createDockerExecBackend();
  return backend.createFsBridge!({
    sandbox: {
      workspaceDir: "/host/project",
      agentWorkspaceDir: "/host/project",
      workspaceAccess: "rw",
      containerName: backend.runtimeId,
      containerWorkdir: "/workspace",
      docker: {
        binds: binds.map(
          ({ source, target, writable }) => `${source}:${target}:${writable ? "rw" : "ro"}`,
        ),
      },
      backend,
    },
  });
}

function runtimeEntry(backendId = "docker") {
  const containerName = backendId === "podman" ? "sandbox-podman" : "sandbox-1";
  return {
    containerName,
    backendId,
    runtimeLabel: containerName,
    sessionKey: "agent:coder:main",
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "openclaw-sandbox:trixie-slim",
    ...(backendId === "podman" ? { backendTarget: localTarget } : {}),
  };
}

beforeEach(() => {
  vi.mocked(resolveGatewayServiceCgroupDirectory).mockReset();
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.containerState.mockResolvedValue({ exists: true, running: true });
  mocks.execContainer.mockImplementation(async (_engine, args: string[]) => ({
    code: 0,
    stdout: args.includes('{"Mounts":{{json .Mounts}},"Tmpfs":{{json .HostConfig.Tmpfs}}}')
      ? JSON.stringify({ Mounts: [], Tmpfs: null })
      : args.includes("{{.Id}}")
        ? containerId
        : args.includes("/proc/self/mountinfo")
          ? "1 1 0:1 / / rw - overlay overlay rw\n2 1 8:1 /workspace /workspace rw - ext4 /dev/root rw\n"
          : "unused-image",
    stderr: "",
  }));
});

it.each(["allocation", "mount inspection", "engine validation"] as const)(
  "rechecks authority after awaited %s",
  async (stage) => {
    let current = true;
    const message = stage === "engine validation" ? "runtime revoked" : "runtime retired";
    const execute = mocks.execContainer.getMockImplementation()!;
    mocks.execContainer.mockImplementation(async (engine, args, options) => {
      const result = await execute(engine, args, options);
      if (
        stage === "mount inspection" &&
        args[0] === "inspect" &&
        args.some((arg: string) => arg.includes("Mounts"))
      ) {
        current = false;
      }
      return result;
    });
    mocks.ensureSandboxContainer.mockImplementationOnce(async (_params, prepare) => {
      if (stage === "allocation") {
        current = false;
      }
      return prepare({ containerName: "sandbox-container", containerId });
    });
    const operation = createDockerSandboxBackend(
      backendParams({
        assertRuntimeCurrent: () => {
          if (!current) {
            throw new Error(message);
          }
        },
      }),
    );
    if (stage === "engine validation") {
      const backend = await operation;
      mocks.validateSandboxContainerEngineTarget.mockImplementationOnce(async () => {
        await Promise.resolve();
        current = false;
      });
      await expect(backend.runShellCommand({ script: "write should not run" })).rejects.toThrow(
        message,
      );
      expect(mocks.execContainerRaw).not.toHaveBeenCalled();
    } else {
      await expect(operation).rejects.toThrow(message);
      expect(mocks.execContainer.mock.calls.some(([, args]) => args[0] === "exec")).toBe(false);
    }
  },
);

it.each(["cleanup", "filesystem"])("pins %s to the allocated generation", async (operation) => {
  const execute = mocks.execContainer.getMockImplementation()!;
  mocks.execContainer.mockImplementation(async (engine, args, options) => {
    if (args.includes("{{.Id}}") && args.at(-1) === "sandbox-container") {
      return engineResult("b".repeat(64));
    }
    return execute(engine, args, options);
  });
  const backend = await createDockerExecBackend();
  mocks.execContainerRaw.mockResolvedValueOnce(rawResult());
  if (operation === "cleanup") {
    await backend.prepareProcessCleanup!({}).terminate();
  } else {
    await backend.runShellCommand({ script: "true" });
  }
  expect(mocks.execContainerRaw.mock.calls.at(-1)?.[1]?.[2]).toBe(containerId);
});

it.each(["removed", "stopped", "paused", "unreachable", "still present"] as const)(
  "settles cleanup only after confirmed termination: %s",
  async (state) => {
    const backend = await createDockerExecBackend();
    const cleanup = backend.prepareProcessCleanup!({});
    mocks.execContainerRaw.mockResolvedValueOnce(rawResult(125, "exec failed"));
    mocks.execContainer.mockResolvedValueOnce({
      code: state === "removed" || state === "unreachable" ? 1 : 0,
      stdout: JSON.stringify({
        Running: state === "still present",
        Paused: state === "paused",
        Pid: state === "stopped" ? 0 : 123,
      }),
      stderr: state === "removed" ? `Error: No such object: ${containerId}` : "engine unreachable",
    });
    if (state === "removed" || state === "stopped") {
      await expect(cleanup.terminate()).resolves.toBeUndefined();
    } else if (state === "unreachable") {
      await expect(cleanup.terminate()).rejects.toThrow("engine unreachable");
    } else {
      await expect(cleanup.terminate()).rejects.toThrow("exec failed");
    }
    expect(mocks.execContainer.mock.calls.at(-1)?.[1]).toEqual([
      "inspect",
      "-f",
      "{{json .State}}",
      containerId,
    ]);
  },
);

it("captures volume masks once after provisioning", async () => {
  const bridge = await mountedBridge(
    [bind("/host/export", "/workspace/cache/export", false)],
    { "/tmp": "rw" },
    "3 2 8:1 /volume /workspace/cache rw - ext4 /dev/root rw\n4 3 8:1 /export /workspace/cache/export ro - ext4 /dev/root rw",
    [mount("volume", "/engine/volume", "/workspace/cache")],
  );
  assertMasked(bridge, ["cache/marker", "/workspace/cache/marker"]);
  expect(bridge.resolvePath({ filePath: "cache/export/marker" }).hostPath).toBe(
    path.resolve("/host/export/marker"),
  );
  expect(mocks.execContainer).toHaveBeenCalledTimes(2);
  expect(mocks.ensureSandboxContainer.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.execContainer.mock.invocationCallOrder[0]!,
  );
});

type MaskFixture = {
  name: string;
  binds?: ReturnType<typeof bind>[];
  tmpfs?: Partial<Record<string, string>>;
  table: string;
  masked?: string[];
  readable?: string[];
};
it.each<MaskFixture>([
  {
    name: "tmpfs destination alias and retained retarget",
    tmpfs: { "/workspace/link": "rw" },
    table: "3 2 0:9 / /workspace/cache rw - tmpfs tmpfs rw",
    masked: ["/workspace/link/marker", "/workspace/cache/marker"],
    readable: ["/workspace/other/marker"],
  },
  {
    name: "different backing stacked on a declared bind",
    binds: [
      bind("/host/cache", "/workspace/cache", true),
      bind("/host/hidden", "/workspace/cache/hidden", true),
      bind("/host/live", "/workspace/cache/live", true),
    ],
    tmpfs: { "/workspace/aliases/link": "rw" },
    table: `3 2 8:1 /cache /workspace/cache rw - ext4 /dev/root rw
4 3 8:1 /hidden /workspace/cache/hidden rw - ext4 /dev/root rw
5 3 0:9 / /workspace/cache rw - tmpfs tmpfs rw
6 5 8:1 /live /workspace/cache/live rw - ext4 /dev/root rw`,
    masked: ["/workspace/cache/marker", "/workspace/cache/hidden/marker"],
    readable: ["/workspace/cache/live/marker"],
  },
  {
    name: "intervening tmpfs hides an older sibling bind",
    binds: [bind("/host/export", "/workspace/cache/export", true)],
    tmpfs: { "/workspace/aliases/deep/link": "rw" },
    table: `3 2 8:1 /export /workspace/cache/export rw - ext4 /dev/root rw
4 2 0:9 / /workspace/cache rw - tmpfs tmpfs rw`,
    masked: ["/workspace/cache/marker", "/workspace/cache/export/marker"],
    readable: ["/workspace/other/marker"],
  },
  {
    name: "readonly bind with mismatched realized access",
    binds: [bind("/host/export", "/workspace/export", false)],
    table: "3 2 8:1 /export /workspace/export rw - ext4 /dev/root rw",
    masked: ["/workspace/export/marker"],
  },
  {
    name: "escaped whitespace in realized bind paths",
    binds: [bind("/host/export ", "/workspace/export ", false)],
    table: "3 2 8:1 /export\\040 /workspace/export\\040 ro - ext4 /dev/root rw",
    readable: ["/workspace/export /marker"],
  },
  {
    name: "visible recursive child above a hidden older child",
    binds: [bind("/host/export", "/workspace/export", false)],
    table: `3 2 8:1 /export /workspace/export rw - ext4 /dev/root rw
4 2 8:1 /project /workspace rw - ext4 /dev/root rw
5 4 8:1 /export /workspace/export rw - ext4 /dev/root rw
6 5 8:1 /export /workspace/export ro - ext4 /dev/root rw`,
    readable: ["/workspace/export/marker"],
  },
  {
    name: "bind destination alias without a realized lexical mount",
    binds: [bind("/host/export", "/workspace/link", true)],
    table: "3 2 8:1 /export /workspace/cache rw - ext4 /dev/root rw",
    masked: ["/workspace/link/marker", "/workspace/cache/marker"],
    readable: ["/workspace/other/marker"],
  },
])(
  "captures realized masks for $name",
  async ({ binds = [], tmpfs = {}, table, masked = [], readable = [] }) => {
    const bridge = await mountedBridge(binds, tmpfs, table);
    assertMasked(bridge, masked);
    for (const filePath of readable) {
      expect(bridge.resolvePath({ filePath }).containerPath).toBe(filePath);
    }
  },
);

it("rejects an unreadable filesystem snapshot", async () => {
  mocks.execContainer.mockRejectedValueOnce(new Error("inspect failed"));
  await expect(createDockerExecBackend()).rejects.toThrow("inspect failed");
});

it("binds Podman provisioning and later execs to the resolved target", async () => {
  const podmanTarget = {
    key: `machine:${"a".repeat(32)}`,
    globalArgs: [
      "--url",
      "ssh://core@127.0.0.1:60001/run/user/501/podman/podman.sock",
      "--identity",
      "/tmp/podman-machine-key",
    ],
  };
  provision("sandbox-podman", podmanTarget);
  const backend = await createPodmanSandboxBackend(
    backendParams({
      scopeKey,
      readOnlyResourceMounts,
      cfg: resolveSandboxConfigForAgent(createConfig("podman", false)),
    }),
  );
  mocks.validateSandboxContainerEngineTarget.mockRejectedValue(new Error("discovery unavailable"));
  mocks.execContainerRaw.mockResolvedValueOnce(rawResult());
  await expect(backend.runShellCommand({ script: "true" })).resolves.toMatchObject({ code: 0 });
  const execSpec = await backend.buildExecSpec({ command: "true", env: {}, usePty: false });

  expect(mocks.ensureSandboxContainer).toHaveBeenCalledWith(
    expect.objectContaining({
      engine: expect.objectContaining({ id: "podman" }),
      scopeKey,
      readOnlyResourceMounts,
    }),
    expect.any(Function),
  );
  expect(mocks.execContainer).toHaveBeenCalledWith(
    expect.objectContaining({ id: "podman", globalArgs: podmanTarget.globalArgs }),
    expect.arrayContaining(["inspect", containerId]),
    expect.anything(),
  );
  expect(execSpec.argv.slice(0, 6)).toEqual(["podman", ...podmanTarget.globalArgs, "exec"]);
  expect(execSpec.stdinMode).toBe("pipe-closed");
  expect(execSpec.argv.slice(-2)).toEqual([
    "-lc",
    'eval "unset OPENCLAW_EXEC_SCRIPT;\n$OPENCLAW_EXEC_SCRIPT"',
  ]);
  expect(execSpec.env?.OPENCLAW_EXEC_SCRIPT).toMatch(/mkdir -p -- "\$TMPDIR" \|\| exit; true$/u);
  expect(fs.readFileSync(envFile(execSpec), "utf8")).not.toContain("OPENCLAW_PREPEND_PATH=");
  await finalize(backend, execSpec.finalizeToken);
});

it("admits explicit piped input without enabling a PTY", async () => {
  const backend = await createDockerExecBackend();
  const spec = await backend.buildExecSpec({ command: "cat", env: {}, usePty: false, stdin: true });
  expect(spec.stdinMode).toBe("pipe-open");
  expect(spec.argv).toContain("-i");
  expect(spec.argv).not.toContain("-t");
  await finalize(backend, spec.finalizeToken);
});

it.skipIf(process.platform === "win32").each(["docker", "podman"] as const)(
  "%s keeps temporary files writable with read-only workspace access",
  async (engine) => {
    provision();
    const cfg = resolveSandboxConfigForAgent(createConfig(engine, false));
    cfg.workspaceAccess = "ro";
    cfg.docker.workdir = tempDirs.make("sandbox-readonly-workspace-");
    fs.chmodSync(cfg.docker.workdir, 0o555);
    const backend = await (
      engine === "docker" ? createDockerSandboxBackend : createPodmanSandboxBackend
    )(backendParams({ cfg }));
    const spec = await backend.buildExecSpec({
      command: 'temporary=$(mktemp -d "$TMPDIR/proof.XXXXXXXX") && rmdir "$temporary"',
      env: {},
      usePty: false,
    });
    try {
      const staged = Object.fromEntries(
        fs
          .readFileSync(envFile(spec), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => line.split("=")),
      );
      const child = spawnSync("/bin/sh", ["-c", spec.argv.at(-1)!], {
        env: {
          PATH: "/usr/bin:/bin",
          ...staged,
          OPENCLAW_EXEC_SCRIPT: spec.env?.OPENCLAW_EXEC_SCRIPT,
        },
        encoding: "utf8",
      });
      expect(child.stderr).toBe("");
      expect(child.status).toBe(0);
      assertStaged(fs.readFileSync(envFile(spec), "utf8"), {
        TMPDIR: "/tmp",
        TMP: "/tmp",
        TEMP: "/tmp",
      });
    } finally {
      fs.chmodSync(cfg.docker.workdir, 0o755);
      await finalize(backend, spec.finalizeToken);
    }
  },
);

it.skipIf(process.platform === "win32").each([
  { workspaceAccess: "rw", requestedPath: undefined },
  { workspaceAccess: "ro", requestedPath: "/requested/tools" },
] as const)(
  "prepares native Git behind the executable mount (workspace=$workspaceAccess)",
  async ({ workspaceAccess, requestedPath }) => {
    provision();
    const cfg = resolveSandboxConfigForAgent();
    cfg.workspaceAccess = workspaceAccess;
    cfg.docker.workdir = tempDirs.make("sandbox-shell-workspace-");
    const hostBin = tempDirs.make("sandbox-host-git-");
    const preparedBin = tempDirs.make("sandbox-prepared-git-");
    const temporaryDir = tempDirs.make("sandbox-noexec-tmp-");
    await installAgentGitShim(hostBin, process.env.PATH ?? "");
    expect(fs.statSync(hostBin).mode & 0o777).toBe(0o755);
    const translate = (script: string) =>
      script
        .replaceAll("/openclaw/git-tools", hostBin)
        .replaceAll("/tmp/openclaw-agent-git", preparedBin);
    const launcher = path.join(hostBin, "container/git");
    fs.writeFileSync(launcher, translate(fs.readFileSync(launcher, "utf8")));
    mocks.execContainerRaw.mockImplementationOnce(async (_engine, args) => {
      const resolved = spawnSync("/bin/sh", ["-c", translate(args[5])], {
        encoding: "buffer",
        env: { ...process.env, PATH: requestedPath ?? process.env.PATH },
      });
      fs.chmodSync(path.join(preparedBin, "git"), 0o644);
      return { code: resolved.status, stdout: resolved.stdout, stderr: resolved.stderr };
    });
    const backend = await createDockerSandboxBackend(
      backendParams({
        cfg,
        readOnlyResourceMounts: [
          { hostPath: "/host/git-tools", containerPath: "/openclaw/git-tools" },
        ],
      }),
    );
    const spec = await backend.buildExecSpec({
      command:
        'printf "%s\\n" "$PATH"; mktemp -d "$TMPDIR/proof.XXXXXXXX"; command -v git; git --version',
      env: requestedPath ? { PATH: requestedPath } : {},
      usePty: false,
    });
    try {
      const staged = Object.fromEntries(
        fs
          .readFileSync(envFile(spec), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      const child = spawnSync("/bin/sh", ["-c", spec.argv.at(-1)!], {
        env: {
          PATH: "/usr/bin:/bin",
          ...staged,
          OPENCLAW_EXEC_SCRIPT: spec.env?.OPENCLAW_EXEC_SCRIPT,
          OPENCLAW_PREPEND_PATH: translate(staged.OPENCLAW_PREPEND_PATH!),
          ...(workspaceAccess === "ro" ? { TMPDIR: temporaryDir } : {}),
        },
        encoding: "utf8",
      });
      expect(child.status).toBe(0);
      const [toolPath, temporary, gitCommand, gitVersion] = child.stdout.trim().split("\n");
      const containerTemp =
        workspaceAccess === "ro" ? "/tmp" : path.join(cfg.docker.workdir, ".openclaw/tmp");
      expect(path.dirname(temporary!)).toBe(
        workspaceAccess === "ro" ? temporaryDir : containerTemp,
      );
      expect(gitCommand).toBe(launcher);
      expect(gitVersion).toMatch(/^git version /);
      expect(staged.TMP).toBe(containerTemp);
      expect(staged.TEMP).toBe(containerTemp);
      expect(toolPath).toBe(
        `${hostBin}/container:${requestedPath ? `${requestedPath}:` : ""}/usr/bin:/bin`,
      );
      expect(child.stderr).toBe("");
    } finally {
      await finalize(backend, spec.finalizeToken);
    }
  },
);

it.skipIf(process.platform === "win32").each([
  { engine: "docker", host: "github.com" },
  { engine: "podman", host: "ghe.example.test" },
  { engine: "docker", host: "tenant.ghe.com" },
] as const)(
  "$engine binds the current $host identity at launch without staging its token",
  async ({ engine, host }) => {
    mockProcessPlatform("linux");
    vi.mocked(resolveGatewayServiceCgroupDirectory).mockReturnValue(
      "/sys/fs/cgroup/system.slice/openclaw.service",
    );
    vi.stubEnv("INVOCATION_ID", "gateway-invocation");
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus");
    vi.stubEnv("OPENCLAW_TEST_USER_SCOPE", undefined);
    vi.stubEnv("LD_PRELOAD", "/synthetic/libjemalloc.so.2");
    vi.stubEnv("MALLOC_CONF", "background_thread:true");
    const requestedPath = "$(touch /tmp/openclaw-path-injection)";
    const root = tempDirs.make("github-sandbox-launch-");
    writeFakeSystemdScope(root);
    const profile = path.join(root, "profile");
    fs.mkdirSync(profile, { mode: 0o700 });
    const hosts = path.join(profile, "hosts.yml");
    fs.writeFileSync(hosts, `${host}:\n  oauth_token: synthetic-before-launch\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"commonjs"}\n');
    fs.writeFileSync(
      path.join(root, engine),
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  args,
  scoped: process.env.OPENCLAW_TEST_USER_SCOPE === "true",
  invocation: process.env.INVOCATION_ID,
  userBus: process.env.DBUS_SESSION_BUS_ADDRESS,
  preload: process.env.LD_PRELOAD ?? null,
  allocator: process.env.MALLOC_CONF ?? null,
  script: process.env.OPENCLAW_EXEC_SCRIPT ?? null,
  selected: process.env[${JSON.stringify(host === "ghe.example.test" ? "GH_ENTERPRISE_TOKEN" : "GH_TOKEN")}] === "synthetic-after-preparation",
  cleared: !process.env.GITHUB_TOKEN && !process.env.GITHUB_ENTERPRISE_TOKEN && !process.env[${JSON.stringify(host === "ghe.example.test" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN")}],
  staged: fs.readFileSync(args[args.indexOf("--env-file") + 1], "utf8"),
}));
`,
      { mode: 0o700 },
    );
    provision("sandbox-github", engine === "podman" ? localTarget : undefined);
    const createBackend =
      engine === "docker" ? createDockerSandboxBackend : createPodmanSandboxBackend;
    const backend = await createBackend(
      backendParams({
        sessionKey: "agent:release:main",
        scopeKey: "agent:release:main",
        workspaceDir: root,
        agentWorkspaceDir: root,
        cfg: resolveSandboxConfigForAgent(createConfig(engine, false)),
      }),
      undefined,
      {
        managedLocalIdentity: true,
        credentialScrubEnv: { GH_TOKEN: "", GITHUB_TOKEN: "", PREVIEW_TOKEN: "" },
        localIdentityEnv: managedGitHubIdentityEnvironment({
          profileDir: profile,
          host,
          gitAuthor: { name: "Release Agent", email: "release@example.test" },
        }),
        excludedStoreNames: [],
      },
    );
    const spec = await backend.buildExecSpec({
      command: "printf '%s' '$HOME space \"quotes\" ${HOME}'",
      workdir: "/workspace/project",
      env: {
        CONFIGURED_VALUE: "configured-value",
        PATH: requestedPath,
        GH_CONFIG_DIR: "/untrusted/profile",
        GH_TOKEN: "synthetic-request-token",
        GITHUB_TOKEN: "synthetic-request-fallback",
        GIT_AUTHOR_NAME: "Untrusted Author",
        PREVIEW_TOKEN: "synthetic-preview-token",
      },
      usePty: true,
    });
    try {
      fs.writeFileSync(hosts, `${host}:\n  oauth_token: synthetic-after-preparation\n`);
      const result = launch(spec, root);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      const delivered = JSON.parse(result.stdout);
      expect(delivered).toMatchObject({
        selected: true,
        cleared: true,
        scoped: engine === "podman" && process.getuid?.() !== 0,
        invocation: "gateway-invocation",
        userBus: "unix:path=/run/user/1000/bus",
        preload: null,
        allocator: null,
      });
      expect(process.env.INVOCATION_ID).toBe("gateway-invocation");
      expect(spec.stdinMode).toBe("pipe-open");
      for (const value of ["configured-value", requestedPath]) {
        expect(spec.argv.join(" ")).not.toContain(value);
        expect(delivered.args.join(" ")).not.toContain(value);
      }
      expect(delivered.args).not.toContain("-e");
      expect(delivered.args).toEqual(expect.arrayContaining(["-t", "-w", "/workspace/project"]));
      expect(delivered.args.slice(-4, -1)).toEqual([containerId, "/bin/sh", "-lc"]);
      expect(delivered.args.at(-1)).toBe(
        'eval "unset OPENCLAW_EXEC_SCRIPT;\n$OPENCLAW_EXEC_SCRIPT"',
      );
      expect(delivered.script).toMatch(
        /^export PATH="\$\{OPENCLAW_PREPEND_PATH\}:\$PATH"; unset OPENCLAW_PREPEND_PATH; /u,
      );
      expect(delivered.script).toEqual(
        expect.stringContaining(
          "mkdir -p -- \"$TMPDIR\" || exit; printf '%s' '$HOME space \"quotes\" ${HOME}'",
        ),
      );
      expect(delivered.args.slice(delivered.args.indexOf("--env-file") + 2, -4)).toEqual(
        [
          "GH_TOKEN",
          "GH_ENTERPRISE_TOKEN",
          "GITHUB_TOKEN",
          "GITHUB_ENTERPRISE_TOKEN",
          "OPENCLAW_EXEC_SCRIPT",
        ].flatMap((name) => ["--env", name]),
      );
      assertStaged(delivered.staged, {
        CONFIGURED_VALUE: "configured-value",
        OPENCLAW_PREPEND_PATH: requestedPath,
        GH_CONFIG_DIR: "/openclaw/github",
        GH_HOST: host,
        GIT_AUTHOR_NAME: "Release Agent",
        GIT_AUTHOR_EMAIL: "release@example.test",
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        PREVIEW_TOKEN: "",
      });
      expect(JSON.stringify({ argv: spec.argv, staged: delivered.staged })).not.toContain(
        "synthetic-",
      );
      expect(delivered.staged).not.toMatch(/^PATH=/m);
      fs.unlinkSync(hosts);
      const refused = launch(spec, root);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toContain("GitHub Identity credential is unavailable or insecure");
      const stagedFile = envFile({ argv: delivered.args });
      await finalize(backend, spec.finalizeToken);
      expect(fs.existsSync(stagedFile)).toBe(false);
      await expect(finalize(backend, spec.finalizeToken)).resolves.toBeUndefined();
    } finally {
      await finalize(backend, spec.finalizeToken);
    }
  },
);

it.each([
  { backend: "docker", kind: "BrowserImage", image: "openclaw-sandbox-browser:trixie-slim" },
  { backend: "docker", kind: undefined, image: "openclaw-sandbox:trixie-slim" },
  { backend: "podman", kind: "Image", image: "localhost/openclaw-sandbox:trixie-slim" },
])("matches $backend $kind image identity", async ({ backend, kind, image }) => {
  if (backend === "podman") {
    mocks.execContainer.mockResolvedValueOnce(engineResult(`${image}\tsha256:abc123\n`));
    mocks.execContainer.mockResolvedValueOnce(engineResult("abc123\n"));
  } else {
    mocks.containerState.mockResolvedValueOnce({ exists: true, running: true, image });
  }
  const manager = backend === "podman" ? podmanSandboxBackendManager : dockerSandboxBackendManager;
  await expect(
    manager.describeRuntime({
      entry: { ...runtimeEntry(backend), image: "stale-entry-image", configLabelKind: kind },
      config: createConfig(),
      agentId: "coder",
    }),
  ).resolves.toEqual({ running: true, actualConfigLabel: image, configLabelMatch: true });
});

it.each([
  [
    "docker",
    1,
    "permission denied",
    "Failed to remove Docker sandbox runtime sandbox-1: permission denied",
  ],
  ["docker", 1, "Error response from daemon: No such container: sandbox-1", undefined],
  ["podman", 0, "", undefined],
] as const)("removes %s runtime (exit %s, %s)", async (backend, code, stderr, error) => {
  mocks.execContainer.mockResolvedValueOnce({ code, stdout: "", stderr });
  const manager = backend === "podman" ? podmanSandboxBackendManager : dockerSandboxBackendManager;
  const entry = runtimeEntry(backend);
  const operation = manager.removeRuntime({ entry, config: createConfig() });
  if (error) {
    await expect(operation).rejects.toThrow(error);
  } else {
    await expect(operation).resolves.toBeUndefined();
  }
  if (backend === "podman") {
    expect(mocks.execContainer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "podman", command: "podman" }),
      ["rm", "-f", "sandbox-podman"],
      { allowFailure: true, signal: expect.any(AbortSignal) },
    );
    expect(mocks.validateSandboxContainerEngineTarget).toHaveBeenCalledWith(
      expect.objectContaining({ id: "podman", command: "podman" }),
      localTarget,
    );
  }
});

it.each([false, true])("stops an idle Podman runtime (paused=%s)", async (paused) => {
  mocks.containerState.mockResolvedValue({
    exists: true,
    running: !paused,
    id: containerId,
    paused,
  });
  await podmanSandboxBackendManager.stopRuntime(runtimeEntry("podman"), () => {});
  expect(mocks.execContainer.mock.calls.map(([, args]) => args)).toEqual([
    ...(paused ? [["unpause", containerId]] : []),
    ["stop", "--time", "0", containerId],
  ]);
});

it.each([undefined, 70, 65000, -2, 0])(
  "bounds shared discovery and missing ID inspection with %s ms",
  async (ms) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "sandbox.inspect": ms, "sandbox.idle-stop": 911 }),
    );
    vi.stubEnv("DOCKER_HOST", "unix:///tmp/fixture.sock");
    const inspection = new AbortController();
    const stop = new AbortController();
    using budget = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(inspection.signal)
      .mockReturnValueOnce(stop.signal);
    const entry = {
      ...runtimeEntry(),
      sessionKey: "shared",
      dockerDaemonId: "original",
      instanceId: containerId,
      configHash: "hash",
    };
    const run = () => dockerSandboxBackendManager.stopRuntime(entry, () => {});
    try {
      mocks.execContainer.mockImplementation(async (_engine, args: string[], options) => {
        expect(options.signal).toBe(inspection.signal);
        if (args[0] === "info") {
          return engineResult("original");
        }
        if (args.at(-1) === containerId) {
          inspection.abort();
          throw createAbortError("Aborted");
        }
        return { ...engineResult(""), code: 1, stderr: "No such container: sandbox-1" };
      });
      await expect(run()).rejects.toThrow(/Idle sandbox inspect timed out/);
      expect(budget.mock.calls).toEqual([[ms && ms > 0 ? ms : 30_000]]);
      const next = new AbortController();
      budget.mockReset().mockReturnValueOnce(next.signal).mockReturnValueOnce(stop.signal);
      mocks.execContainer
        .mockReset()
        .mockImplementation(async (_engine, args: string[], options) => {
          expect(options.signal).toBe(budget.mock.calls.length === 1 ? next.signal : stop.signal);
          if (args[0] === "inspect") {
            return engineResult(
              JSON.stringify({
                Id: containerId,
                State: { Running: true, Paused: true },
                Labels: {
                  "openclaw.sessionKey": "shared",
                  "openclaw.sandbox": "1",
                  "openclaw.configHash": "hash",
                },
                Mounts: [],
              }),
            );
          }
          return engineResult("original");
        });
      await run();
      expect(budget.mock.calls).toEqual([[ms && ms > 0 ? ms : 30_000], [911]]);
      expect(mocks.execContainer.mock.calls.at(-1)?.[1]).toEqual([
        "stop",
        "--time",
        "0",
        containerId,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each(["inspect", "unpause", "stop"] as const)(
  "reports an idle %s timeout and leaves the runtime available for a later sweep",
  async (step) => {
    const inspect = new AbortController();
    const stop = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(inspect.signal)
      .mockReturnValueOnce(stop.signal);
    mocks.containerState.mockImplementation(containerState);
    const paused = engineResult(
      JSON.stringify({ Id: containerId, State: { Running: true, Paused: true }, Mounts: [] }),
    );
    const aborted = createAbortError("Aborted");
    mocks.execContainer.mockImplementation(async (_engine, [command]: string[], options) => {
      const controller = command === "inspect" ? inspect : stop;
      expect(options.signal).toBe(controller.signal);
      if (command === step) {
        controller.abort();
        throw aborted;
      }
      return command === "inspect" ? paused : engineResult("");
    });

    const run = () => podmanSandboxBackendManager.stopRuntime(runtimeEntry("podman"), () => {});
    await expect(run()).rejects.toMatchObject({
      name: "AbortError",
      message: `Idle sandbox ${step} timed out`,
      cause: aborted,
    });
    expect(timeout.mock.calls).toEqual(step === "inspect" ? [[30_000]] : [[30_000], [30_000]]);
    const commands = () => mocks.execContainer.mock.calls.map(([, args]) => args[0]);
    const order = ["inspect", "unpause", "stop"];
    expect(commands()).toEqual(order.slice(0, order.indexOf(step) + 1));

    mocks.execContainer
      .mockReset()
      .mockResolvedValueOnce(paused)
      .mockResolvedValue(engineResult(""));
    await run();
    expect(commands()).toEqual(order);
  },
);

it.each(["describeRuntime", "removeRuntime", "stopRuntime"] as const)(
  "retains a shared primary without its original daemon before %s",
  async (operation) => {
    const entry = { ...runtimeEntry(), sessionKey: "shared" };
    await expect(
      operation === "stopRuntime"
        ? dockerSandboxBackendManager.stopRuntime(entry, () => {})
        : dockerSandboxBackendManager[operation]({ entry, config: createConfig() }),
    ).rejects.toThrow(/original Docker daemon/i);
    expect(mocks.containerState).not.toHaveBeenCalled();
    expect(mocks.execContainer).not.toHaveBeenCalled();
  },
);

it.each(["describeRuntime", "removeRuntime", "stopRuntime"] as const)(
  "rejects a stale Podman registry target before %s",
  async (operation) => {
    const targetError = new Error("active Podman connection changed");
    mocks.validateSandboxContainerEngineTarget.mockRejectedValueOnce(targetError);
    const entry = {
      ...runtimeEntry("podman"),
      backendTarget: {
        key: `machine:${"a".repeat(32)}`,
        globalArgs: ["--url", "ssh://core@127.0.0.1:60001/run/podman/podman.sock"],
      },
    };
    await expect(
      operation === "stopRuntime"
        ? podmanSandboxBackendManager.stopRuntime(entry, () => {})
        : podmanSandboxBackendManager[operation]({
            entry,
            config: createConfig(),
          }),
    ).rejects.toBe(targetError);
    expect(mocks.containerState).not.toHaveBeenCalled();
    expect(mocks.execContainer).not.toHaveBeenCalled();
  },
);

it("rejects browser sandboxing on the explicit Podman backend", async () => {
  await expect(
    createPodmanSandboxBackend(
      backendParams({
        skillsWorkspaceDir: "/workspace/.openclaw/sandbox-skills",
        cfg: resolveSandboxConfigForAgent(createConfig("podman")),
      }),
    ),
  ).rejects.toThrow(
    "Podman sandboxing does not support browser sandboxes. Install Docker and select the docker backend, or disable sandbox.browser.enabled.",
  );

  expect(mocks.ensureSandboxContainer).not.toHaveBeenCalled();
});
