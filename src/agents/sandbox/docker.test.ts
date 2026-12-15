import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { DEFAULT_SANDBOX_IMAGE } from "./constants.js";

type SpawnCall = {
  command: string;
  args: string[];
};

const { spawnState, freshSpawnState } = vi.hoisted(() => {
  const makeState = () => ({
    calls: [] as SpawnCall[],
    imageExists: true,
    inspectError: "",
    infoAvailable: { docker: false, podman: false },
    podmanConnections: "[]\n",
    podmanInfo: "true\tfalse\t\t5.0.0\n",
    podmanInfoError: "",
    podmanInfoDelayMs: 0,
    podmanMachines: "[]\n",
    podmanMachineExitCode: 0,
    podmanDnsAddress: "192.0.2.10",
    podmanDnsAdditionalAddress: undefined as string | undefined,
    podmanDnsUnresolvableHost: undefined as string | undefined,
    podmanSshHost: undefined as string | null | undefined,
    podmanSshAliases: {} as Record<string, string>,
    gatewayContainerized: false,
    podmanClientVersion: "podman version 5.0.0\n",
    podmanVersionExitCode: 0,
    executionError: undefined as Error | undefined,
    transportFailure: false,
    transportExitCode: 0,
    commandResult: undefined as { code: number; stdout: string; stderr: string } | undefined,
  });
  return { spawnState: makeState(), freshSpawnState: makeState };
});

function processResult(code: number, stdout = "", stderr = "") {
  return {
    failed: code !== 0,
    isCanceled: false,
    exitCode: code,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
  };
}
const defaultMachine = {
  Name: "podman-machine-default",
  Running: true,
  IdentityPath: "/tmp/podman-machine-default",
  Port: 60000,
  RemoteUsername: "core",
};
function machineInfo(overrides: Partial<typeof defaultMachine> = {}) {
  return { ...defaultMachine, ...overrides };
}
function selectConnection(Name: string, URI: string, Identity?: string, isDefault = true) {
  spawnState.podmanConnections = JSON.stringify([
    { Name, URI, Identity, ...(isDefault ? { Default: true } : {}) },
  ]);
}
function selectMachine(label: string, port: number) {
  const Name = `podman-machine-${label}`;
  const Identity = `/tmp/${label}-machine-key`;
  const URI = `ssh://core@127.0.0.1:${port}/run/user/501/podman/podman.sock`;
  selectConnection(Name, URI, Identity);
  spawnState.podmanMachines = JSON.stringify([
    machineInfo({ Name, Port: port, IdentityPath: Identity }),
  ]);
}

async function spawnDockerProcess(commandAndArgs: string[], opts?: { cancelSignal?: AbortSignal }) {
  const [command = "", ...args] = commandAndArgs;
  spawnState.calls.push({ command, args });
  if (command === "podman" && args[0] === "info" && spawnState.podmanInfoDelayMs > 0) {
    const canceled = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), spawnState.podmanInfoDelayMs);
      opts?.cancelSignal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        { once: true },
      );
    });
    if (canceled) {
      return { ...processResult(1), isCanceled: true };
    }
  }
  if (spawnState.executionError) {
    throw spawnState.executionError;
  }
  if (spawnState.transportFailure) {
    return Object.assign(new Error("docker stream failed"), {
      cause: new Error("docker stream failed"),
      failed: true,
      isCanceled: false,
      exitCode: spawnState.transportExitCode,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });
  }
  if (spawnState.commandResult) {
    const { code, stdout, stderr } = spawnState.commandResult;
    return processResult(code, stdout, stderr);
  }

  let code = 0;
  let stdout = "";
  let stderr = "";
  if (command !== "docker" && command !== "podman") {
    code = 1;
    stderr = `unexpected command: ${command}`;
  } else if (command === "podman" && args[0] === "system") {
    stdout = spawnState.podmanConnections;
  } else if (command === "podman" && args[0] === "machine") {
    stdout = spawnState.podmanMachines;
    code = spawnState.podmanMachineExitCode;
  } else if (command === "podman" && args[0] === "--version") {
    stdout = spawnState.podmanClientVersion;
    code = spawnState.podmanVersionExitCode;
  } else if (args[0] === "info") {
    code = spawnState.infoAvailable[command as "docker" | "podman"] ? 0 : 1;
    if (code === 0 && command === "podman" && args.includes("--format")) {
      stdout = spawnState.podmanInfo;
    }
    stderr =
      code === 0
        ? ""
        : (command === "podman" && spawnState.podmanInfoError) || `${command} unavailable`;
  } else if (args[0] === "image" && args[1] === "inspect") {
    code = spawnState.imageExists ? 0 : 1;
    stderr = spawnState.imageExists
      ? ""
      : spawnState.inspectError || `Error response from daemon: No such image: ${args[2]}`;
  } else if (args[0] !== "pull" && args[0] !== "tag") {
    code = 1;
    stderr = `unexpected docker args: ${args.join(" ")}`;
  }
  return processResult(code, stdout, stderr);
}

vi.mock("../../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/exec.js")>()),
  spawnCommand: spawnDockerProcess,
}));
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: vi.fn(async (hostname: string, options?: { all?: boolean }) => {
    if (hostname === spawnState.podmanDnsUnresolvableHost) {
      throw Object.assign(new Error("hostname not found"), { code: "ENOTFOUND" });
    }
    const address = { address: spawnState.podmanDnsAddress, family: 4 };
    return options?.all
      ? [
          address,
          ...(spawnState.podmanDnsAdditionalAddress
            ? [{ address: spawnState.podmanDnsAdditionalAddress, family: 4 }]
            : []),
        ]
      : address;
  }),
}));
vi.mock("../../infra/container-environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/container-environment.js")>()),
  isContainerEnvironment: () => spawnState.gatewayContainerized,
}));
vi.mock("../../infra/ssh-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/ssh-config.js")>()),
  resolveSshConfig: vi.fn(async (target: { host: string }) =>
    spawnState.podmanSshHost === null
      ? null
      : {
          host: spawnState.podmanSshAliases[target.host] ?? spawnState.podmanSshHost ?? target.host,
          identityFiles: [],
        },
  ),
}));

let docker: typeof import("./docker.js");
let podmanRuntime: typeof import("./podman-runtime.js");
let containerImage: typeof import("./container-image.js");

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("../../process/exec.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../process/exec.js")>()),
    spawnCommand: spawnDockerProcess,
  }));
  docker = await import("./docker.js");
  containerImage = await import("./container-image.js");
});

beforeEach(() => {
  Object.assign(spawnState, freshSpawnState());
});

describe("resolvePodmanSandboxRuntimeInfo", () => {
  beforeEach(async () => {
    vi.stubEnv("HOME", os.userInfo().homedir);
    vi.resetModules();
    podmanRuntime = await import("./podman-runtime.js");
    spawnState.infoAvailable.podman = true;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("on a busy host", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
        return controller.signal;
      });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("shares one slow but healthy discovery across concurrent preparations", async () => {
      spawnState.podmanInfoDelayMs = 12_000;
      const first = podmanRuntime.resolvePodmanSandboxRuntimeInfo();
      const second = podmanRuntime.resolvePodmanSandboxRuntimeInfo();
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(first).resolves.toMatchObject({ rootless: true, version: "5.0.0" });
      await expect(second).resolves.toEqual(await first);
      expect(spawnState.calls.filter((call) => call.args[0] === "info")).toHaveLength(1);
    });

    it("names a timed-out probe and retries discovery after recovery", async () => {
      spawnState.podmanInfoDelayMs = 60_000;
      const assertion = expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).rejects.toThrow(
        /^Podman did not answer `podman info` within 30s\./u,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      spawnState.podmanInfoDelayMs = 0;
      expect((await podmanRuntime.resolvePodmanSandboxRuntimeInfo()).rootless).toBe(true);
    });
  });

  it("allows rootful Podman Machine connections", async () => {
    const uri = "ssh://root@127.0.0.1:60000/run/podman/podman.sock";
    spawnState.podmanInfo = "false\ttrue\t\t5.0.0\n";
    selectConnection("podman-machine-default-root", uri, "/tmp/podman-machine-default");
    spawnState.podmanMachines = JSON.stringify([machineInfo()]);
    await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).resolves.toEqual({
      machine: true,
      rootless: false,
      version: "5.0.0",
      target: {
        key: expect.stringMatching(/^machine:[a-f0-9]{32}$/u),
        globalArgs: ["--url", uri, "--identity", "/tmp/podman-machine-default"],
      },
    });
  });

  it.each(["localhost", "localhost.", "LOCALHOST", "Localhost."])(
    "recognizes the %s Podman Machine spelling",
    async (host) => {
      const uri = `ssh://core@${host}:60000/run/user/501/podman/podman.sock`;
      spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
      selectConnection("podman-machine-default", uri, "/tmp/podman-machine-default");
      spawnState.podmanMachines = JSON.stringify([machineInfo()]);
      await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).resolves.toMatchObject({
        machine: true,
        target: { globalArgs: ["--url", uri, "--identity", "/tmp/podman-machine-default"] },
      });
    },
  );

  it("pins the named endpoint using client rather than server precedence", async () => {
    spawnState.podmanInfo = "true\ttrue\t/tmp/fallback.sock\t4.7.2\n";
    spawnState.podmanClientVersion = "podman-remote.exe version 4.8.0-dev\n";
    selectConnection("named", "unix:///tmp/named.sock");
    await withEnvAsync({ CONTAINER_CONNECTION: "named", CONTAINER_HOST: "" }, async () => {
      const runtime = await podmanRuntime.resolvePodmanSandboxRuntimeInfo();
      expect(runtime).toMatchObject({
        machine: false,
        rootless: true,
        version: "4.7.2",
        target: { globalArgs: ["--url", "unix:///tmp/named.sock"] },
      });
      expect(spawnState.calls.filter((call) => call.args[0] === "--version")).toEqual([
        { command: "podman", args: ["--version"] },
      ]);
      spawnState.commandResult = { code: 0, stdout: "container", stderr: "" };
      await docker.execContainerRaw(docker.bindPodmanSandboxEngine(runtime.target), [
        "inspect",
        "container",
      ]);
      expect(spawnState.calls.at(-1)).toEqual({
        command: "podman",
        args: ["--url", "unix:///tmp/named.sock", "inspect", "container"],
      });
    });
  });

  it.each([
    ["missing", "unix:///tmp/host.sock", 0, /could not be identified/u],
    ["remote", "  ", 0, /active Podman connection is remote/u],
    ["named", "unix:///tmp/host.sock", 125, /Unset either CONTAINER_HOST or CONTAINER_CONNECTION/u],
  ] as const)("rejects unresolvable selection %s (%s, %s)", async (name, host, code, error) => {
    spawnState.podmanInfo = "true\ttrue\t/tmp/fallback.sock\t4.7.2\n";
    spawnState.podmanVersionExitCode = code;
    const remote = name === "remote";
    selectConnection(
      remote ? "remote" : "named",
      remote ? "ssh://example.test/run/user/1000/podman/podman.sock" : "unix:///tmp/named.sock",
    );
    await withEnvAsync({ CONTAINER_CONNECTION: name, CONTAINER_HOST: host }, async () => {
      await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).rejects.toThrow(error);
    });
  });

  it.skipIf(process.platform === "win32").each([
    ["5.0.0", "", "ssh://192.0.2.10/run/user/1000/podman/podman.sock"],
    ["5.0.0", "remote", ""],
    ["4.7.2", "missing", "ssh://192.0.2.10/run/user/1000/podman/podman.sock"],
    ["4.8.0", "remote", "unix:///tmp/losing-host.sock"],
  ])("classifies an explicit remote before contacting it (%s, %s)", async (version, name, host) => {
    spawnState.infoAvailable.podman = false;
    spawnState.podmanClientVersion = `podman version ${version}\n`;
    selectConnection("remote", "ssh://192.0.2.10/run/user/1000/podman/podman.sock");
    await withEnvAsync({ CONTAINER_CONNECTION: name, CONTAINER_HOST: host }, async () => {
      await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).rejects.toBeInstanceOf(
        podmanRuntime.UnsupportedPodmanRemoteConnectionError,
      );
      expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(false);
    });
  });

  it.each([
    ["ssh://example.test/run/user/1000/podman/podman.sock", "[]", 0, true],
    ["tcp://192.0.2.10:8080", "[]", 0, true],
    ["tcp://127.0.0.1:8080", "[]", 0, false],
    ["tcp://localhost:8080", "[]", 0, false],
    ["ssh://localhost/run/user/1000/podman/podman.sock", "[]", 0, false],
    ["ssh://core@127.0.0.1:60000/run/user/1000/podman/podman.sock", "[]", 0, false],
    ["ssh://core@127.0.0.1:60000/run/user/1000/podman/podman.sock", '[{"Running":true}]', 0, false],
    ["ssh://core@127.0.0.1:60000/run/user/1000/podman/podman.sock", "invalid", 0, false],
    ["ssh://core@localhost:60000/run/user/1000/podman/podman.sock", "invalid", 0, false],
    ["ssh://core@127.0.0.1:60000/run/user/1000/podman/podman.sock", "[]", 125, false],
    ["not-a-uri", "[]", 0, false],
  ] as const)(
    "distinguishes an identified remote target from uncertain Machine inspection (%s, %s, %s)",
    async (uri, machines, exitCode, identified) => {
      spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
      spawnState.podmanMachines = machines;
      spawnState.podmanMachineExitCode = exitCode;
      selectConnection("remote", uri);
      await withEnvAsync({ CONTAINER_CONNECTION: "", CONTAINER_HOST: "" }, async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).toMatchObject({ code: "INVALID_CONFIG" });
        expect(error instanceof podmanRuntime.UnsupportedPodmanRemoteConnectionError).toBe(
          identified && (process.platform !== "win32" || !uri.startsWith("ssh:")),
        );
      });
    },
  );

  it("keeps a hostname resolving to the Gateway host unclassified", async () => {
    spawnState.podmanDnsAddress = "127.0.0.1";
    spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
    selectConnection("remote", "tcp://machine.test:8080");
    const error: unknown = await podmanRuntime
      .resolvePodmanSandboxRuntimeInfo()
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "INVALID_CONFIG" });
    expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
  });

  it.each(["127.0.0.1", null])("keeps an SSH hostname override fail-closed (%s)", async (host) => {
    spawnState.podmanSshHost = host;
    spawnState.infoAvailable.podman = false;
    await withEnvAsync(
      {
        CONTAINER_CONNECTION: "",
        CONTAINER_HOST: "ssh://192.0.2.10/run/user/1000/podman/podman.sock",
      },
      async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("keeps an SSH-only alias with uncertain Podman parsing fail-closed", async () => {
    spawnState.podmanDnsUnresolvableHost = "remote-alias";
    spawnState.podmanSshHost = "192.0.2.10";
    spawnState.infoAvailable.podman = false;
    await withEnvAsync(
      {
        CONTAINER_CONNECTION: "",
        CONTAINER_HOST: "ssh://remote-alias/run/user/1000/podman/podman.sock",
      },
      async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("retains a local URI when OpenSSH resolves it elsewhere", async () => {
    spawnState.podmanSshHost = "192.0.2.10";
    spawnState.podmanDnsAddress = "127.0.0.1";
    spawnState.infoAvailable.podman = false;
    await withEnvAsync(
      {
        CONTAINER_CONNECTION: "",
        CONTAINER_HOST: "ssh://local-store/run/user/1000/podman/podman.sock",
      },
      async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("retains the probe when Podman and OpenSSH use different homes", async () => {
    spawnState.infoAvailable.podman = false;
    await withEnvAsync(
      {
        HOME: `${os.userInfo().homedir}-alternate`,
        CONTAINER_CONNECTION: "",
        CONTAINER_HOST: "ssh://192.0.2.10/run/user/1000/podman/podman.sock",
      },
      async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("preserves case when resolving Podman SSH aliases", async () => {
    spawnState.podmanSshAliases["PODMAN-HOST"] = "127.0.0.1";
    spawnState.infoAvailable.podman = false;
    await withEnvAsync(
      {
        CONTAINER_CONNECTION: "",
        CONTAINER_HOST: "ssh://PODMAN-HOST/run/user/1000/podman/podman.sock",
      },
      async () => {
        const error: unknown = await podmanRuntime
          .resolvePodmanSandboxRuntimeInfo()
          .catch((cause: unknown) => cause);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("preserves the availability probe for a stopped selected Machine", async () => {
    selectMachine("stopped", 60000);
    spawnState.podmanMachines = JSON.stringify([
      machineInfo({ Name: "podman-machine-stopped", Running: false }),
    ]);
    spawnState.infoAvailable.podman = false;
    spawnState.podmanInfoError = "dial tcp 127.0.0.1:60000: connect: connection refused";
    await withEnvAsync(
      { CONTAINER_CONNECTION: "podman-machine-stopped", CONTAINER_HOST: "" },
      async () => {
        await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).rejects.toThrow(
          "connect: connection refused",
        );
        expect(spawnState.calls.some((call) => call.args[0] === "info")).toBe(true);
      },
    );
  });

  it("does not identify mixed-address SSH aliases as a local Machine", async () => {
    spawnState.podmanDnsAddress = "127.0.0.1";
    spawnState.podmanDnsAdditionalAddress = "192.0.2.10";
    spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
    selectConnection(
      "podman-machine-default",
      "ssh://core@machine.test:60000/run/user/501/podman/podman.sock",
      "/tmp/podman-machine-default",
    );
    spawnState.podmanMachines = JSON.stringify([machineInfo()]);
    const error: unknown = await podmanRuntime
      .resolvePodmanSandboxRuntimeInfo()
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "INVALID_CONFIG" });
    expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
  });

  it("cannot exclude a host engine using container-local network interfaces", async () => {
    spawnState.gatewayContainerized = true;
    spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
    selectConnection("host-engine", "tcp://host.docker.internal:8080");
    const error: unknown = await podmanRuntime
      .resolvePodmanSandboxRuntimeInfo()
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "INVALID_CONFIG" });
    expect(error).not.toBeInstanceOf(podmanRuntime.UnsupportedPodmanRemoteConnectionError);
  });

  it.each(["4.7.2", "4.8.0"])(
    "keeps the selected Machine identity for client %s and validates that Machine",
    async (client) => {
      const uri = "ssh://core@127.0.0.1:60000/run/user/501/podman/podman.sock";
      const identity = "/tmp/selected-machine-key";
      const hostWins = client === "4.7.2";
      spawnState.podmanClientVersion = `podman version ${client}\n`;
      spawnState.podmanInfo = "true\ttrue\t\t4.7.2\n";
      selectConnection(
        "podman-machine-default",
        uri,
        hostWins ? "/tmp/losing-named-key" : identity,
        false,
      );
      const machine = machineInfo({ IdentityPath: identity });
      spawnState.podmanMachines = JSON.stringify([machine]);
      await withEnvAsync(
        {
          CONTAINER_CONNECTION: hostWins ? "missing" : "podman-machine-default",
          CONTAINER_HOST: hostWins ? uri : "unix:///tmp/host.sock",
          CONTAINER_SSHKEY: hostWins ? identity : "/tmp/losing-host-key",
        },
        async () => {
          await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).resolves.toMatchObject({
            machine: true,
            target: { globalArgs: ["--url", uri, "--identity", identity] },
          });
        },
      );
    },
  );

  it("retains the process-owned native target for later preparations", async () => {
    const remoteUri = "ssh://example.test/run/user/1000/podman/podman.sock";
    selectConnection("saved-remote", remoteUri);
    const first = await podmanRuntime.resolvePodmanSandboxRuntimeInfo();
    expect(first.target).toEqual({ key: "local", globalArgs: [] });
    expect(spawnState.calls.some((call) => call.args[0] === "system")).toBe(false);
    spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
    selectConnection("remote", remoteUri);

    await expect(podmanRuntime.resolvePodmanSandboxRuntimeInfo()).resolves.toEqual(first);
    expect(spawnState.calls.filter((call) => call.args[0] === "info")).toHaveLength(1);
  });

  it("rejects a recorded target different from the process-owned Podman Machine", async () => {
    spawnState.podmanInfo = "true\ttrue\t\t5.0.0\n";
    selectMachine("first", 60001);
    const first = await podmanRuntime.resolvePodmanSandboxRuntimeInfo();

    await expect(
      podmanRuntime.validateSandboxContainerEngineTarget(docker.PODMAN_SANDBOX_ENGINE, {
        ...first.target,
        key: "machine:other",
      }),
    ).rejects.toThrow(/active Podman connection changed/u);
  });
});

it.each([
  [
    "docker",
    DEFAULT_SANDBOX_IMAGE,
    "",
    `Sandbox image not found: ${DEFAULT_SANDBOX_IMAGE}. Run openclaw doctor --fix to build it before enabling Docker sandboxing. The default image includes python3 for sandbox write/edit helpers; OpenClaw will not substitute plain debian:trixie-slim.`,
  ],
  [
    "podman",
    DEFAULT_SANDBOX_IMAGE,
    "",
    `podman build -t ${DEFAULT_SANDBOX_IMAGE} -f scripts/docker/sandbox/Dockerfile .`,
  ],
  [
    "docker",
    DEFAULT_SANDBOX_IMAGE,
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    "Docker daemon is not available",
  ],
  [
    "docker",
    DEFAULT_SANDBOX_IMAGE,
    "permission denied",
    "Failed to inspect sandbox image: permission denied",
  ],
  [
    "docker",
    "example/custom:latest",
    "",
    "Sandbox image not found: example/custom:latest. Build or pull it first.",
  ],
] as const)(
  "ensureContainerImage reports %s image inspection failure (%s, %s): %s",
  async (engine, image, stderr, error) => {
    spawnState.imageExists = false;
    spawnState.inspectError = stderr;
    const result = containerImage.ensureContainerImage(
      engine === "docker" ? docker.DOCKER_SANDBOX_ENGINE : docker.PODMAN_SANDBOX_ENGINE,
      image,
    );
    if (engine === "docker" && image === DEFAULT_SANDBOX_IMAGE && !stderr) {
      await expect(result).rejects.toBeInstanceOf(Error);
      await expect(result).rejects.toMatchObject({ message: error });
    } else {
      await expect(result).rejects.toThrow(error);
    }
    expect(spawnState.calls).toEqual([{ command: engine, args: ["image", "inspect", image] }]);
  },
);

describe("execDockerRaw", () => {
  it("preserves canonical wrapper execution errors", async () => {
    spawnState.executionError = new Error("docker execution failed");

    await expect(
      docker.execDockerRaw(["image", "inspect", DEFAULT_SANDBOX_IMAGE], { allowFailure: true }),
    ).rejects.toThrow("docker execution failed");
  });

  it("rejects transport failures even when Docker exits 7", async () => {
    spawnState.transportFailure = true;
    spawnState.transportExitCode = 7;
    await expect(docker.execDockerRaw(["version"], { allowFailure: true })).rejects.toThrow(
      "docker stream failed",
    );
  });

  it("does not include raw container arguments when stderr is empty", async () => {
    spawnState.commandResult = { code: 1, stdout: "", stderr: "" };
    const secret = "sandbox-secret-value";

    const error = await docker
      .execDockerRaw(["create", "--env", `TOKEN=${secret}`])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Docker command failed (exit 1)");
    expect((error as Error).message).not.toContain(secret);
  });
});
import os from "node:os";
