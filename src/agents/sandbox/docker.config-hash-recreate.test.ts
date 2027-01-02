import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../test-utils/prepare-compiled-subprocesses.js";
import { SANDBOX_DOCKER_EXPLICIT_ENV_POLICY_EPOCH } from "./config-hash.js";
import { SANDBOX_DOCKER_CREATE_ARGS_EPOCH } from "./constants.js";
import { createSandboxContainerTestHarness } from "./docker.create.test-helpers.js";
import { collectDockerFlagValues } from "./test-args.js";
import type { SandboxConfig } from "./types.js";
import {
  ensureReadOnlyWorkspaceSkillMountSources,
  SANDBOX_MOUNT_FORMAT_VERSION,
} from "./workspace-mounts.js";

const USER_STORAGE_CONFIG = "/home/operator/.config/containers/storage.conf";

describe("ensureSandboxContainer recreation and managed mounts", () => {
  afterEach(() => vi.restoreAllMocks());

  const harness = createSandboxContainerTestHarness();
  const {
    spawnState,
    registryMocks,
    tempDirs,
    usePodmanMachine,
    createSandboxConfig,
    computeTestSandboxHash,
    ensureSandboxCreateCallForTest,
    resolveDockerSourceNamespace,
  } = harness;

  let workspaceDir: string;
  let cfg: SandboxConfig;
  beforeEach(() => {
    workspaceDir = fs.realpathSync(tempDirs.make("openclaw-container-recreate-"));
    cfg = createSandboxConfig([], []);
  });
  const containerParams = (config = cfg, workspace = workspaceDir) => ({
    scopeKey: "shared",
    workspaceDir: workspace,
    agentWorkspaceDir: workspace,
    cfg: config,
  });
  const podmanParams = () => ({
    ...containerParams(),
    engine: harness.PODMAN_SANDBOX_ENGINE,
  });
  const ensure = (params: Partial<Parameters<typeof harness.ensureSandboxContainer>[0]> = {}) =>
    harness.ensureSandboxContainer({ ...containerParams(), ...params });
  const createPodman = () => ensureSandboxCreateCallForTest(podmanParams());
  const calls = (operation: string) =>
    spawnState.calls.filter((call) => call.args[0] === operation);
  const mount = (Source: string, Destination: string, RW = true, Type = "bind") => ({
    Type,
    Source,
    Destination,
    RW,
  });
  const expectNoMutation = () => {
    expect(spawnState.calls.some((call) => ["rm", "create", "start"].includes(call.args[0]!))).toBe(
      false,
    );
  };
  const recordContainer = (config: SandboxConfig, entry: Record<string, unknown>) =>
    registryMocks.readRegistryEntry.mockResolvedValue({
      containerName: "oc-test-shared",
      sessionKey: "shared",
      createdAtMs: 1,
      lastUsedAtMs: 0,
      image: config.docker.image,
      ...entry,
    });
  const allocatedContainer = (containerName = "oc-test-shared") => ({
    containerName,
    containerId: "c".repeat(64),
    configHash: expect.any(String),
    currentConfig: true,
  });
  const prepareCreation = (missing = false) => {
    spawnState.inspectRunning = false;
    if (missing) {
      spawnState.containerExists = false;
    }
    registryMocks.readRegistryEntry.mockResolvedValue(null);
  };

  const hashInput = (config: SandboxConfig, workspace: string) => ({
    docker: config.docker,
    workspaceAccess: config.workspaceAccess,
    workspaceDir: workspace,
    agentWorkspaceDir: workspace,
    mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
    createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
  });

  it.each([
    "slirp4netns:allow_host_loopback=true",
    "pasta:--map-gw",
    "pasta:--map-host-loopback=10.0.2.2",
    "pasta:-T,8080",
  ])("requires consent only when creating Podman network %s", async (network) => {
    cfg.backend = "podman";
    cfg.docker.network = network;
    cfg.docker.dangerouslyAllowContainerNamespaceJoin = true;
    prepareCreation(true);
    await expect(ensure(podmanParams())).rejects.toThrow("sandbox.dangerous_network_mode=true");
    expect(calls("create")).toHaveLength(0);
    cfg.dangerous_network_mode = true;
    const call = await createPodman();
    expect(call.args).toContain(network);
    const published = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
    registryMocks.readRegistryEntry.mockResolvedValue(published);
    const originalHash = spawnState.labelHash;
    cfg.dangerous_network_mode = undefined;
    spawnState.inspectRunning = false;
    await expect(ensure(podmanParams())).resolves.toMatchObject({
      containerId: "c".repeat(64),
      configHash: originalHash,
      currentConfig: true,
    });
    expect(calls("create")).toHaveLength(1);
    expect(calls("rm")).toHaveLength(0);
    expect(calls("start")).toHaveLength(2);
    prepareCreation(true);
    await expect(ensure(podmanParams())).rejects.toThrow("sandbox.dangerous_network_mode=true");
    expect(calls("create")).toHaveLength(1);
  });

  it("preserves a cold runtime instead of deleting it for a forbidden replacement", async () => {
    cfg.backend = "podman";
    cfg.docker.network = "pasta:--map-gw";
    cfg.dangerous_network_mode = true;
    prepareCreation(true);
    await createPodman();
    const published = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
    registryMocks.readRegistryEntry.mockResolvedValue({ ...published, lastUsedAtMs: 0 });
    const originalHash = spawnState.labelHash;
    cfg.dangerous_network_mode = undefined;
    cfg.docker.image = "fixture:replacement";
    spawnState.inspectRunning = false;
    await expect(ensure(podmanParams())).resolves.toMatchObject({
      containerId: "c".repeat(64),
      configHash: originalHash,
      currentConfig: false,
    });
    expect(calls("rm")).toHaveLength(0);
    expect(calls("create")).toHaveLength(1);
    await expect(ensure({ ...podmanParams(), requireCurrentConfig: true })).rejects.toThrow(
      "restricted dispatch requires the current container config",
    );
    expect(calls("rm")).toHaveLength(0);
    cfg.docker.binds = [`${workspaceDir}:/extra:rw`];
    await expect(ensure(podmanParams())).rejects.toThrow("Sandbox mounts changed");
    expect(calls("rm")).toHaveLength(0);
    cfg.docker.binds = [];
    cfg.docker.network = "none";
    spawnState.inspectRunning = false;
    await expect(ensure(podmanParams())).resolves.toMatchObject({ currentConfig: true });
    expect(calls("rm")).toHaveLength(1);
    expect(calls("create")).toHaveLength(2);
  });

  it("propagates a blocked Podman network through backend preparation", async () => {
    const { createSandboxBackend } = await import("./backend.js");
    cfg.backend = "podman";
    cfg.docker.network = "pasta:--map-gw";
    prepareCreation(true);
    await expect(
      createSandboxBackend({ ...containerParams(), sessionKey: "shared" }),
    ).rejects.toThrow("sandbox.dangerous_network_mode=true");
    expectNoMutation();
    expect(spawnState.calls.some((call) => call.command === "docker")).toBe(false);
  });

  it("restarts a stopped container only while its bind sources pass the creation check", async () => {
    const outside = fs.realpathSync(tempDirs.make("openclaw-container-outside-"));
    const source = path.join(workspaceDir, "cache");
    fs.mkdirSync(path.join(workspaceDir, "data"));
    fs.symlinkSync("data", source);
    cfg = createSandboxConfig([], [`${source}:/cache:rw`]);
    prepareCreation(true);
    await ensure();
    registryMocks.readRegistryEntry.mockResolvedValue(
      registryMocks.updateRegistry.mock.calls.at(-1)?.[0],
    );
    spawnState.inspectRunning = false;
    await expect(ensure()).resolves.toMatchObject({ currentConfig: true });
    expect(calls("start")).toHaveLength(2);

    fs.unlinkSync(source);
    fs.symlinkSync(outside, source);
    spawnState.inspectRunning = false;
    const restart = ensure();
    await expect(restart).rejects.toThrow('Sandbox container "oc-test-shared" was not restarted.');
    await expect(restart).rejects.toThrow(`bind mount "${source}:/cache:rw"`);
    await expect(restart).rejects.toThrow("put the original directory back at that path");
    expect(calls("start")).toHaveLength(2);
    expect(calls("create")).toHaveLength(1);
  });

  function expectVerifiedDockerStart() {
    const id = allocatedContainer().containerId;
    const ops = spawnState.calls.filter(({ args }) => args[0] === "inspect" || args[0] === "start");
    const start = ops.findLastIndex(({ args }) => args[0] === "start");
    const inspect = ["inspect", "-f", expect.stringContaining("{{json .State}}"), id];
    expect(ops.slice(start - 1, start + 2)).toMatchObject([
      { args: inspect, inspectedRunning: false },
      { args: ["start", id] },
      { args: inspect, inspectedRunning: true },
    ]);
  }

  it("serializes provisioning and verifies the workspace around the single start", async () => {
    cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
    prepareCreation(true);

    registryMocks.updateRegistry.mockImplementationOnce(async (entry) => {
      registryMocks.readRegistryEntry.mockResolvedValue(entry);
    });
    const params = containerParams();
    const [first, second] = await Promise.all([ensure(params), ensure(params)]);

    expect(first).toMatchObject(allocatedContainer());
    expect(second).toMatchObject(allocatedContainer());
    expect(calls("create")).toHaveLength(1);
    expect(calls("start")).toHaveLength(1);
    expect(calls("inspect")).toHaveLength(4);
    expectVerifiedDockerStart();
    expect(calls("image")).toHaveLength(0);
    expect(calls("create")[0]?.args).toContain("--pull=never");
  });

  it.each(["docker", "podman"] as const)(
    "%s publishes allocation once through the backend entry point, including warm reuse",
    async (backendId) => {
      const target = await import("./docker-persistent-target.js");
      using capture = vi.spyOn(target, "captureDockerPersistentTarget");
      capture.mockResolvedValue(undefined);
      const { createSandboxBackend, registerSandboxBackend } = await import("./backend.js");
      cfg.backend = backendId;
      prepareCreation(true);
      const params = { ...containerParams(), sessionKey: "shared" };
      const first = await createSandboxBackend(params);
      expect(calls("image")).toHaveLength(0);
      expect(calls("info")).toHaveLength(backendId === "podman" ? 1 : 0);
      expect(registryMocks.updateRegistry).toHaveBeenCalledTimes(1);
      const published = registryMocks.updateRegistry.mock.calls[0]?.[0];
      expect(published).toMatchObject({
        containerName: first.runtimeId,
        backendId,
        sessionKey: "shared",
        workspaceDir,
        configHash: expect.any(String),
        image: cfg.docker.image,
      });
      registryMocks.readRegistryEntry.mockResolvedValue(published);
      const identityInspections = backendId === "docker" ? 2 : 0;
      if (backendId === "docker") {
        expectVerifiedDockerStart();
      }
      const coldInspections = calls("inspect").length;
      const second = await createSandboxBackend(params);
      expect(calls("inspect")).toHaveLength(3 + identityInspections);
      expect(calls("inspect").length - coldInspections).toBe(1);
      expect(calls("info")).toHaveLength(backendId === "podman" ? 1 : 0);
      expect(second.runtimeId).toBe(first.runtimeId);
      expect(registryMocks.updateRegistry).toHaveBeenCalledTimes(2);
      expect(calls("create")).toHaveLength(1);
      expect(calls("start")).toHaveLength(1);

      registryMocks.readRegistryEntry.mockResolvedValue({
        ...published,
        idleStoppedAtLastUsedMs: published.lastUsedAtMs,
      });
      spawnState.inspectRunning = false;
      const resumed = await createSandboxBackend(params);
      expect(resumed.runtimeId).toBe(first.runtimeId);
      if (backendId === "docker") {
        expectVerifiedDockerStart();
      }
      expect(calls("create")).toHaveLength(1);
      expect(calls("start")).toHaveLength(2);
      const resumedEntry = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
      expect(resumedEntry).toMatchObject({ workspaceDir });
      expect(resumedEntry.idleStoppedAtLastUsedMs).toBeUndefined();

      spawnState.inspectRunning = false;
      cfg.docker.image = "fixture:replacement";
      const inspections = calls("inspect").length;
      const replaced = await createSandboxBackend(params);
      expect(replaced.configLabel).toBe("fixture:replacement");
      expect(calls("create")).toHaveLength(2);
      expect(calls("inspect")).toHaveLength(inspections + 2 + identityInspections);
      if (backendId === "docker") {
        expectVerifiedDockerStart();
      }

      using overrides = new DisposableStack();
      overrides.defer(registerSandboxBackend(backendId, async () => first));
      await createSandboxBackend(params);
      expect(registryMocks.updateRegistry).toHaveBeenCalledTimes(5);
    },
  );

  it("retains managed allocation custody and stamps activity after provisioning", async () => {
    prepareCreation(true);
    using now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const writes: Array<{ createdAtMs: number; lastUsedAtMs: number }> = [];
    registryMocks.updateRegistry.mockImplementation(async (entry) => {
      writes.push({ createdAtMs: entry.createdAtMs, lastUsedAtMs: entry.lastUsedAtMs });
      if (writes.length === 1) {
        expect(calls("create")).toHaveLength(0);
        now.mockReturnValue(10_000);
      } else {
        expect(calls("start")).toHaveLength(1);
      }
    });
    await ensure({
      workspaceSource: "managed-worktree",
    });
    expect(writes).toEqual([
      { createdAtMs: 1000, lastUsedAtMs: 1000 },
      { createdAtMs: 1000, lastUsedAtMs: 10_000 },
    ]);
  });

  it.each([
    [
      "No such image: example/custom:latest",
      "Sandbox image not found: example/custom:latest. Build or pull it first.",
    ],
    ["", "container name is already in use"],
  ])(
    "diagnoses failed Docker creation without starting a container (%s)",
    async (imageError, message) => {
      cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
      cfg.docker.image = "example/custom:latest";
      prepareCreation(true);
      spawnState.createError = imageError || "container name is already in use";
      spawnState.imageError = imageError;

      await expect(ensure()).rejects.toThrow(message);

      expect(calls("create")).toHaveLength(1);
      expect(calls("image")).toHaveLength(1);
      expect(calls("start")).toHaveLength(0);
    },
  );

  it.each(["docker", "podman"] as const)(
    "completes %s setup after recreation with retained registry custody",
    async (backendId) => {
      const { withOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
      const registry = await vi.importActual<typeof import("./registry.js")>("./registry.js");
      using registryScope = new DisposableStack();
      for (const name of [
        "readRegistryEntry",
        "updateRegistry",
        "completeSandboxRegistryReservation",
        "removeRegistryEntry",
      ] as const) {
        registryMocks[name].mockImplementation(registry[name]);
        registryScope.defer(() => registryMocks[name].mockReset());
      }
      await withOpenClawTestState({ label: "sandbox-setup-recreation" }, async (state) => {
        const stateWorkspaceDir = state.workspaceDir;
        const retainedWorkspaceDir = state.path("retained-workspace");
        fs.mkdirSync(retainedWorkspaceDir);
        const stateConfig = createSandboxConfig([], []);
        stateConfig.backend = backendId;
        stateConfig.docker.setupCommand = "echo setup";
        const containerName = backendId === "podman" ? "oc-test-podman-shared" : "oc-test-shared";
        await registry.updateRegistry({
          containerName,
          backendId,
          ...(backendId === "podman" ? { backendTarget: { key: "local", globalArgs: [] } } : {}),
          sessionKey: "shared",
          workspaceDir: retainedWorkspaceDir,
          createdAtMs: 1,
          lastUsedAtMs: 1,
          image: stateConfig.docker.image,
          configHash: "stale-hash",
          runtimeState: "ready",
        });
        spawnState.inspectRunning = false;
        spawnState.labelHash = "stale-hash";

        await expect(
          ensure({
            ...(backendId === "podman" ? { engine: harness.PODMAN_SANDBOX_ENGINE } : {}),
            ...containerParams(stateConfig, stateWorkspaceDir),
          }),
        ).resolves.toMatchObject({
          containerName,
          currentConfig: true,
        });

        await expect(registry.readRegistryEntry(containerName)).resolves.toMatchObject({
          runtimeState: "ready",
          createdAtMs: 1,
          workspaceDir: retainedWorkspaceDir,
          configHash: spawnState.labelHash,
        });
        expect(calls("exec")).toHaveLength(1);
        expect(calls("rm")).toHaveLength(1);
        expect(spawnState).toMatchObject({ containerExists: true, inspectRunning: true });
      });
    },
  );

  it("uses the canonical non-shared scope for Docker names, labels, and registry identity", async () => {
    cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
    cfg.scope = "agent";
    prepareCreation(true);
    const scopeKey = `agent:poly:workspace:${"a".repeat(32)}`;

    const createCall = await ensureSandboxCreateCallForTest({ cfg, workspaceDir, scopeKey });

    const containerName = createCall.args[createCall.args.indexOf("--name") + 1];
    expect(containerName).toMatch(/^oc-test-workspace-[a-f0-9]{32}$/);
    expect(createCall.args).toContain(`openclaw.sessionKey=${scopeKey}`);
    expect(registryMocks.updateRegistry.mock.calls.at(-1)?.[0]).toMatchObject({
      containerName,
      sessionKey: scopeKey,
    });
  });

  it("recreates shared container when previously filtered explicit env becomes allowed", async () => {
    cfg = createSandboxConfig(["1.1.1.1"], undefined, "rw", {
      LANG: "C.UTF-8",
      GEMINI_API_KEY: "dummy-gemini",
    });
    cfg.docker.binds = [`${workspaceDir}:/workspace:rw`];

    const oldHash = await computeTestSandboxHash(hashInput(cfg, workspaceDir));
    const newHash = await computeTestSandboxHash({
      ...hashInput(cfg, workspaceDir),
      dockerEnvPolicyEpoch: SANDBOX_DOCKER_EXPLICIT_ENV_POLICY_EPOCH,
    });
    expect(newHash).not.toBe(oldHash);

    spawnState.labelHash = oldHash;
    recordContainer(cfg, { configHash: oldHash });

    const createCall = await ensureSandboxCreateCallForTest({ cfg, workspaceDir });
    expect(createCall.args).toContain(`openclaw.configHash=${newHash}`);
    expect(createCall.args).not.toContain("--env");
    expect(createCall.envFileContents).toContain("LANG=C.UTF-8\n");
    expect(createCall.envFileContents).toContain("GEMINI_API_KEY=dummy-gemini\n");
    expect(createCall.args.join(" ")).not.toContain("dummy-gemini");
    expect(createCall.envFileContents).toContain("OPENCLAW_CLI=1\n");
    const envFile = collectDockerFlagValues(createCall.args, "--env-file")[0];
    expect(envFile).toBeDefined();
    expect(fs.existsSync(envFile!)).toBe(false);

    const registryUpdate = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
    expect(registryUpdate?.configHash).toBe(newHash);
  });

  it("reports a missing Podman init dependency without weakening or completing provisioning", async () => {
    cfg = createSandboxConfig([], [], "rw", {});
    cfg.backend = "podman";
    cfg.docker.setupCommand = "echo setup-must-not-run";
    prepareCreation(true);
    spawnState.createError =
      'Error: lookup init binary: exec: "catatonit": executable file not found in $PATH\n';

    const error = await ensure(podmanParams()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: expect.stringContaining("Install catatonit on the Podman engine host"),
      code: 125,
      stderr: Buffer.from(spawnState.createError),
    });
    const creates = calls("create");
    expect(creates).toHaveLength(1);
    const create = creates[0]!;
    expect(create.command).toBe("podman");
    expect(create.args.filter((arg) => arg === "--init")).toHaveLength(1);
    expect(create.args).toContain("--read-only");
    expect(collectDockerFlagValues(create.args, "--network")).toEqual(["none"]);
    expect(collectDockerFlagValues(create.args, "--cap-drop")).toEqual(["ALL"]);
    expect(collectDockerFlagValues(create.args, "--security-opt")).toContain("no-new-privileges");
    expect(
      spawnState.calls.some((call) => ["start", "exec", "rm"].includes(call.args[0] ?? "")),
    ).toBe(false);
    expect(registryMocks.updateRegistry).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeState: "pending" }),
      undefined,
    );
    expect(registryMocks.completeSandboxRegistryReservation).not.toHaveBeenCalled();
    expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
    const envFile = collectDockerFlagValues(create.args, "--env-file")[0];
    expect(envFile).toBeDefined();
    expect(fs.existsSync(envFile!)).toBe(false);
  });

  it.each(["default", "configured"] as const)(
    "uses rootless Podman ownership with bounded %s tmpfs",
    async (source) => {
      cfg.docker.user = "1001:1002";
      if (source === "configured") {
        cfg.dockerTmpfsSource = source;
        cfg.docker.tmpfs = [];
      }
      prepareCreation();

      const createCall = await createPodman();

      expect(createCall.command).toBe("podman");
      expect(collectDockerFlagValues(createCall.args, "--userns")).toEqual([
        "keep-id:uid=1001,gid=1002",
      ]);
      expect(collectDockerFlagValues(createCall.args, "--user")).toEqual(["1001:1002"]);
      expect(createCall.args).toEqual(
        expect.arrayContaining(["--http-proxy=false", "--init", "--read-only-tmpfs=true"]),
      );
      expect(collectDockerFlagValues(createCall.args, "--tmpfs")).toEqual([
        "/tmp:size=1g",
        "/var/tmp:size=256m",
        "/run:size=256m",
      ]);
      expect(collectDockerFlagValues(createCall.args, "-v")).toContain(
        `${workspaceDir}:/workspace:z`,
      );
      const update = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
      expect(update?.backendId).toBe("podman");
      expect(update?.backendTarget).toEqual({ key: "local", globalArgs: [] });
    },
  );

  it("bounds unspecified tmpfs sizes while preserving explicit limits and mount options", async () => {
    cfg.docker.tmpfs = [
      "/tmp:mode=1777",
      "/run",
      "/tmp/openclaw-deps:mode=1777",
      "/scratch:size=32m,mode=700",
    ];
    prepareCreation(true);
    const created = await ensureSandboxCreateCallForTest(containerParams());
    expect(collectDockerFlagValues(created.args, "--tmpfs")).toEqual([
      "/tmp:mode=1777,size=1g",
      "/run:size=256m",
      "/tmp/openclaw-deps:mode=1777,size=4g",
      "/scratch:size=32m,mode=700",
    ]);
  });

  it.each([
    { user: "0", error: /cannot use UID or GID 0/iu },
    { user: "1001:000", error: /cannot use UID or GID 0/iu },
    { user: "node", error: /must be a numeric UID or UID:GID/iu },
    { user: "1001:1002", version: "4.2.0", error: /requires Podman 4\.3 or newer/iu },
    {
      gpus: "all",
      rootless: false,
      version: "4.9.3",
      error: /GPU passthrough requires Podman 5\.0 or newer/iu,
    },
  ])(
    "rejects unsupported Podman policy %j before creation",
    async ({ user, gpus, rootless = true, version = "5.0.0", error }) => {
      cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
      cfg.docker.user = user;
      cfg.docker.gpus = gpus;
      spawnState.podmanInfo = `${rootless}\tfalse\t\t${version}\n`;
      prepareCreation();
      await expect(ensure(podmanParams())).rejects.toThrow(error);
      expect(spawnState.calls).not.toContainEqual(
        expect.objectContaining({ command: "podman", args: expect.arrayContaining(["create"]) }),
      );
    },
  );

  it.each([
    { expected: "both" },
    { root: "writable", expected: "none" },
    { graphOptions: { "overlay.mountopt": "nodev" }, expected: "none" },
    { supportsVolatile: "false", expected: "none" },
    { version: "6.0.0", configFile: undefined, expected: "none" },
    { hostFile: "/etc/containers/storage.conf", expected: "none" },
    { hostFile: USER_STORAGE_CONFIG, expected: "none" },
    { hostFile: USER_STORAGE_CONFIG, hostError: "EACCES", expected: "none" },
    { hostFileLater: USER_STORAGE_CONFIG, expected: "first" },
  ])("starts a sandbox without a disk flush only where the host allows it: %j", async (row) => {
    let hostFile = row.hostFile;
    vi.spyOn(fsp, "access").mockImplementation(async (file) => {
      if (file !== hostFile || row.hostError) {
        const code = file === hostFile ? row.hostError : "ENOENT";
        throw Object.assign(new Error("unavailable"), { code });
      }
    });
    cfg.backend = "podman";
    cfg.docker.readOnlyRoot = row.root !== "writable";
    spawnState.readOnlyRoot = cfg.docker.readOnlyRoot;
    const store = {
      configFile: "configFile" in row ? row.configFile : USER_STORAGE_CONFIG,
      graphOptions: row.graphOptions ?? {},
      graphStatus: { "Supports volatile": row.supportsVolatile ?? "true" },
    };
    spawnState.podmanInfo = `true\tfalse\t\t${row.version ?? "5.7.0"}\t${JSON.stringify(store)}\n`;
    prepareCreation(true);
    await ensure(podmanParams());
    registryMocks.readRegistryEntry.mockResolvedValue(
      registryMocks.updateRegistry.mock.calls.at(-1)?.[0],
    );
    spawnState.inspectRunning = false;
    hostFile ??= row.hostFileLater;
    await ensure(podmanParams());
    const starts = calls("start");
    const flagged = spawnState.calls.filter((call) =>
      call.globalArgs.includes("overlay.mountopt=volatile"),
    );
    expect(starts).toHaveLength(2);
    expect(flagged).toEqual(starts.slice(0, { both: 2, first: 1, none: 0 }[row.expected]));
  });

  it("rejects a preselected Podman target that changed before allocation", async () => {
    await expect(
      ensure({
        ...podmanParams(),
        podmanTarget: { key: "socket:previous", globalArgs: ["--url", "unix:///previous.sock"] },
      }),
    ).rejects.toThrow("active Podman connection changed");
    expect(calls("info")).toHaveLength(1);
    expect(calls("inspect")).toHaveLength(0);
    expectNoMutation();
  });

  it.each(["changed", "missing", "unreachable"] as const)(
    "handles a recorded Podman target that is %s",
    async (state) => {
      cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
      const containerName = "oc-test-podman-shared";
      const backendTarget =
        state === "changed"
          ? { key: "local", globalArgs: [] }
          : {
              key: `machine:${"a".repeat(32)}`,
              globalArgs: ["--url", "ssh://core@127.0.0.1:60001/run/user/501/podman/podman.sock"],
            };
      if (state === "changed") {
        usePodmanMachine();
      } else if (state === "missing") {
        spawnState.containerExists = spawnState.inspectRunning = false;
        spawnState.inspectError =
          'Error: no container with name or ID "oc-test-podman-shared" found: no such container';
      } else {
        spawnState.inspectError = "Error: unable to connect to Podman socket: connection refused";
      }
      recordContainer(cfg, {
        containerName,
        backendId: "podman",
        backendTarget,
        lastUsedAtMs: 1,
      });
      const operation = ensure(podmanParams());
      const createCall = expect.objectContaining({
        command: "podman",
        globalArgs: ["--remote=false"],
        args: expect.arrayContaining(["create", "--name", containerName]),
      });
      if (state === "missing") {
        await expect(operation).resolves.toMatchObject(allocatedContainer(containerName));
        expect(registryMocks.removeRegistryEntry).toHaveBeenCalledWith(
          containerName,
          {},
          undefined,
        );
        expect(spawnState.calls).toContainEqual(createCall);
      } else {
        await expect(operation).rejects.toThrow(
          state === "changed"
            ? /active Podman connection changed/u
            : /unable to connect to Podman socket/iu,
        );
        expect(registryMocks.removeRegistryEntry).not.toHaveBeenCalled();
        expect(spawnState.calls).not.toContainEqual(
          state === "changed"
            ? expect.objectContaining({
                command: "podman",
                globalArgs: ["--remote=false"],
                args: expect.arrayContaining(["inspect"]),
              })
            : createCall,
        );
      }
    },
  );

  it("invalidates a Podman container when the same tmpfs list becomes explicit", async () => {
    cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
    const genericHash = await computeTestSandboxHash({
      ...hashInput(cfg, workspaceDir),
      dockerEnvPolicyEpoch: harness.resolveDockerEnvPolicyEpoch(cfg.docker.env),
    });
    const oldHash = `${genericHash}:podman-runtime-v8:keep-id:default`;
    cfg.dockerTmpfsSource = "configured";
    spawnState.inspectRunning = false;
    spawnState.labelHash = oldHash;
    recordContainer(cfg, {
      containerName: "oc-test-podman-shared",
      backendId: "podman",
      backendTarget: { key: "local", globalArgs: [] },
      configHash: oldHash,
    });

    await expect(
      ensure({
        ...podmanParams(),
        scopeKey: "agent:main:session-1",
      }),
    ).rejects.toThrow("would cover Podman's init path");

    expect(
      spawnState.calls.some(
        (call) => call.command === "podman" && call.args[0] === "rm" && call.args[1] === "-f",
      ),
    ).toBe(true);
  });

  it("allows Podman Machine workspaces under the default home share", async () => {
    cfg = createSandboxConfig([], [`${workspaceDir}:/workspace:rw`]);
    workspaceDir = path.join(os.homedir(), "openclaw-podman-workspace");
    cfg.docker.binds = [`${workspaceDir}:/workspace:rw`];
    usePodmanMachine();
    prepareCreation();

    const createCall = await createPodman();

    expect(createCall.command).toBe("podman");
    expect(createCall.globalArgs).toEqual([
      "--url",
      "ssh://core@127.0.0.1:60000/run/user/501/podman/podman.sock",
      "--identity",
      "/tmp/podman-machine-default",
    ]);
  });

  const workspaceNamespace = (source: string) =>
    resolveDockerSourceNamespace.mockResolvedValue([
      { type: "bind", source, destination: workspaceDir, writable: true },
    ]);

  const restartIdleWorkspace = async (withReceipt: boolean) => {
    prepareCreation(true);
    await ensure();
    const saved = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
    const idle = {
      ...saved,
      idleStoppedAtLastUsedMs: saved.lastUsedAtMs,
      dockerBindReceipts: withReceipt ? saved.dockerBindReceipts : undefined,
    };
    registryMocks.readRegistryEntry.mockResolvedValue(idle);
    registryMocks.updateRegistry.mockClear();
    spawnState.calls.length = 0;
    spawnState.startedAt = "2026-01-02T00:00:00Z";
    return idle;
  };

  it("refuses a replacement without scheduling it for the previous container's idle stop", async () => {
    const idle = await restartIdleWorkspace(true);
    spawnState.containerId = "d".repeat(64);
    const { pendingDockerIdleStop } = await import("./docker.js");
    await expect(ensure()).rejects.toThrow(/Cannot verify/);
    expect(pendingDockerIdleStop(idle)).toBeUndefined();
    expectNoMutation();
    expect(registryMocks.updateRegistry).not.toHaveBeenCalled();
  });

  it.each([
    { target: "workspace", withReceipt: true },
    { target: "workspace", withReceipt: false },
    { target: "settings", withReceipt: true },
    { target: "settings", withReceipt: false },
  ])(
    "defers an external start after idle stop for /$target (prior receipt=$withReceipt)",
    async ({ target, withReceipt }) => {
      if (target === "settings") {
        const file = path.join(workspaceDir, target);
        fs.writeFileSync(file, "initial");
        cfg = createSandboxConfig([], [file + ":/settings:rw"], "ro");
      }
      const idle = await restartIdleWorkspace(withReceipt);
      const { pendingDockerIdleStop } = await import("./docker.js");
      await expect(ensure()).rejects.toThrow(new RegExp("/" + target + ".*idle stop"));
      expect(pendingDockerIdleStop(idle)).toMatchObject({
        id: spawnState.containerId,
        startedAt: spawnState.startedAt,
      });
      expectNoMutation();
      expect(registryMocks.updateRegistry).not.toHaveBeenCalled();
      spawnState.inspectRunning = false;
      spawnState.startedAt = "2026-01-03T00:00:00Z";
      await expect(ensure()).resolves.toMatchObject(allocatedContainer());
      expect(pendingDockerIdleStop(idle)).toBeUndefined();
      const receipts = registryMocks.updateRegistry.mock.calls.at(-1)?.[0].dockerBindReceipts;
      expect(Object.keys(receipts)).toHaveLength(1);
      expect(receipts).not.toEqual(idle.dockerBindReceipts);
    },
  );

  it("starts and reuses a writable Docker bind when Windows source casing changes", async () => {
    workspaceNamespace("C:/Users/Example/project");
    prepareCreation(true);
    await ensure();

    spawnState.inspectRunning = false;
    spawnState.mounts = JSON.stringify([mount("C:/users/example/project", "/workspace")]);
    await expect(ensure()).resolves.toMatchObject(allocatedContainer());
    spawnState.mounts = JSON.stringify([mount("C:/Users/EXAMPLE/project", "/workspace")]);
    const resumed = registryMocks.updateRegistry.mock.calls.at(-1)?.[0];
    await expect(ensure()).rejects.toThrow(/Cannot verify/);
    registryMocks.readRegistryEntry.mockResolvedValueOnce({
      ...resumed,
      dockerBindReceipts: "invalid",
    });
    await expect(ensure()).rejects.toThrow(/Cannot verify/);
    registryMocks.readRegistryEntry.mockResolvedValue(resumed);
    await expect(ensure()).resolves.toMatchObject(allocatedContainer());
    expect(calls("create")).toHaveLength(1);
    expect(calls("start")).toHaveLength(2);
  });

  it.each(["Docker source change", "Podman tmpfs removal"])(
    "preserves hot %s and replaces it only after stopping",
    async (change) => {
      const podman = change === "Podman tmpfs removal";
      const source = podman ? workspaceDir : "/host/first";
      if (podman) {
        cfg.backend = "podman";
        cfg.docker.tmpfs = ["/workspace/cache:rw"];
      } else {
        workspaceNamespace(source);
      }
      const params = podman ? podmanParams() : containerParams();
      prepareCreation(true);
      await ensure(params);
      const firstHash = spawnState.labelHash;
      spawnState.mounts = JSON.stringify([mount(source, "/workspace")]);
      if (podman) {
        spawnState.tmpfs = { "/workspace/cache": "rw,nosuid,nodev" };
        cfg.docker.env = { CHANGED: "1" };
        await expect(ensure(params)).resolves.toBeDefined();
        cfg.docker.tmpfs = [];
      } else {
        recordContainer(cfg, { lastUsedAtMs: Date.now(), configHash: firstHash });
        workspaceNamespace("/host/second");
      }
      spawnState.calls.length = 0;
      await expect(ensure(params)).rejects.toThrow(
        podman ? "Sandbox mounts changed" : "Recreate first: openclaw sandbox recreate --all",
      );
      expectNoMutation();
      expect(spawnState.labelHash).toBe(firstHash);
      spawnState.inspectRunning = false;
      await ensure(params);
      expect(calls("rm")).not.toHaveLength(0);
      expect(spawnState.labelHash).not.toBe(firstHash);
      const create = calls("create")[0];
      expect(create).toBeDefined();
      if (podman) {
        expect(collectDockerFlagValues(create!.args, "--tmpfs")).not.toContain(
          "/workspace/cache:rw",
        );
      } else {
        expect(collectDockerFlagValues(create!.args, "-v")).toContain("/host/second:/workspace:z");
      }
    },
  );

  it.each([
    { scenario: "Docker restart", backendId: "docker", replace: true },
    { scenario: "Podman restart", backendId: "podman", replace: true },
    { scenario: "current Gateway use", backendId: "docker", replace: false },
    { scenario: "writable root", backendId: "docker", replace: false },
    { scenario: "user source change", backendId: "docker", replace: false },
    { scenario: "persistent custody", backendId: "docker", replace: false },
    { scenario: "restricted dispatch", backendId: "docker", replace: false },
    { scenario: "image volume", backendId: "docker", replace: false },
    { scenario: "writable skill bind", backendId: "docker", replace: false },
    { scenario: "user read-only skill bind", backendId: "docker", replace: false },
  ] as const)(
    "handles protected skill mount upgrades with $scenario",
    async ({ scenario, backendId, replace }) => {
      fs.writeFileSync(path.join(workspaceDir, "work.txt"), "saved work");
      cfg = createSandboxConfig([], [], "none");
      cfg.backend = backendId;
      if (scenario === "user read-only skill bind") {
        cfg.docker.binds = [`${workspaceDir}/previous:/workspace/skills:ro`];
      }
      const params = {
        ...containerParams(),
        requireCurrentConfig: scenario === "restricted dispatch",
        ...(backendId === "podman" ? { engine: harness.PODMAN_SANDBOX_ENGINE } : {}),
      };
      prepareCreation(true);
      await ensure(params);
      spawnState.mounts = JSON.stringify([
        mount(
          scenario === "user source change" ? `${workspaceDir}/previous` : workspaceDir,
          "/workspace",
        ),
        ...(scenario === "image volume" ? [mount("/volume", "/data", true, "volume")] : []),
        ...(scenario === "writable skill bind"
          ? [mount(`${workspaceDir}/skills`, "/workspace/skills")]
          : []),
        ...(scenario === "user read-only skill bind"
          ? [mount(`${workspaceDir}/previous`, "/workspace/skills", false)]
          : []),
      ]);
      spawnState.readOnlyRoot = scenario !== "writable root";
      recordContainer(cfg, {
        backendId,
        ...(backendId === "podman" ? { backendTarget: { key: "local", globalArgs: [] } } : {}),
        lastUsedAtMs: Date.now() - 2_000,
        configHash: spawnState.labelHash,
      });
      await ensureReadOnlyWorkspaceSkillMountSources({
        ...params,
        workdir: cfg.docker.workdir,
        workspaceAccess: cfg.workspaceAccess,
      });
      using startedAt = vi.spyOn(performance, "timeOrigin", "get");
      startedAt.mockReturnValue(Date.now() - (scenario === "current Gateway use" ? 60_000 : 100));
      using persistent =
        scenario === "persistent custody"
          ? vi.spyOn(await import("./persistent-exec.js"), "hasSandboxPersistentExecCustody")
          : undefined;
      persistent?.mockResolvedValue(true);
      spawnState.calls.length = 0;
      registryMocks.updateRegistry.mockClear();
      if (!replace) {
        await expect(ensure(params)).rejects.toThrow(
          scenario === "restricted dispatch"
            ? "restricted dispatch requires the current container config"
            : "Sandbox mounts changed",
        );
        expectNoMutation();
        expect(registryMocks.updateRegistry).not.toHaveBeenCalled();
        return;
      }
      await expect(ensure(params)).resolves.toMatchObject({
        currentConfig: true,
      });
      expect(calls("rm")).toHaveLength(1);
      expect(collectDockerFlagValues(calls("create")[0]!.args, "-v")).toEqual(
        expect.arrayContaining([
          `${workspaceDir}:/workspace:z`,
          `${workspaceDir}/skills:/workspace/skills:ro,z`,
          `${workspaceDir}/.agents/skills:/workspace/.agents/skills:ro,z`,
        ]),
      );
      expect(fs.readFileSync(path.join(workspaceDir, "work.txt"), "utf8")).toBe("saved work");
    },
  );

  it("skips user binds that conflict with protected skill overlays for Podman", async () => {
    const customRoot = tempDirs.make("openclaw-docker-mounts-");
    fs.mkdirSync(path.join(workspaceDir, "skills", "demo"), { recursive: true });
    const customMount = `${customRoot}:/workspace/skills:rw`;
    cfg = createSandboxConfig([], [customMount]);
    cfg.backend = "podman";
    cfg.docker.workdir = "/workspace/.";
    cfg.docker.dangerouslyAllowExternalBindSources = true;
    prepareCreation();
    const createCall = await createPodman();
    const bindArgs = collectDockerFlagValues(createCall.args, "-v");
    expect(createCall.command).toBe("podman");
    expect(bindArgs).not.toContain(customMount);
    expect(bindArgs).toContain(`${path.join(workspaceDir, "skills")}:/workspace/skills:ro,z`);
  });
});
