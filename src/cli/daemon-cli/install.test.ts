import "./install.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as launchdRuntime from "../../daemon/launchd-runtime.js";
import {
  ServiceInspectionError,
  ServiceOwnershipRefusalError,
  ServiceStartRefusalError,
} from "../../daemon/service-inspection-error.js";
import { withGatewayServiceUpdateAuthority } from "../../daemon/service-update-authority.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../../daemon/systemd.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../../infra/update-npm-prefix.js";
import * as wsl from "../../infra/wsl.js";
import { distroboxTestEnv, setHostUserRuntime } from "../../test-utils/container-host-fs.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { nodeProbeOutput } from "./install.test-helpers.js";
import { expectNoCalls, expectPartialCall } from "./lifecycle-assertions.test-support.js";
import type { DaemonInstallOptions } from "./types.js";

const { findInstalledSystemdGatewayScope, runGlobalPackageUpdateSteps } = vi.hoisted(() => ({
  findInstalledSystemdGatewayScope: vi.fn(async (): Promise<{ scope: string } | null> => null),
  runGlobalPackageUpdateSteps: vi.fn(),
}));
vi.mock("node:fs", async (importOriginal) =>
  (await import("../../test-utils/container-host-fs.js")).withHostUserRuntime(
    await importOriginal<typeof import("node:fs")>(),
  ),
);
vi.mock("../../daemon/systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-user-transport.js")>()),
  resolveSystemdUserTransport: (await import("../../test-utils/container-host-fs.js"))
    .selectTestTransport,
}));
vi.mock("../../daemon/systemd.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd.js")>()),
  findInstalledSystemdGatewayScope,
  isSystemdUserServiceAvailable: vi.fn(async () => true),
  resolveSystemdUserServiceAccount: () => "pi",
  readSystemdUserLingerStatus: async () => ({ user: "pi", linger: "no" }),
}));
// mock-isolation: records any durable-copy replacement instead of running npm on the test host.
vi.mock("../../infra/package-update-steps.js", () => ({ runGlobalPackageUpdateSteps }));
// mock-isolation: no npm prefix probe may spawn on the test host.
vi.mock("../../infra/update-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-global.js")>()),
  resolveGlobalInstallTarget: async () => ({ manager: "npm", command: "npm" }),
}));

const {
  actionState,
  buildGatewayInstallPlanMock,
  ensureConfigReadyMock,
  installDaemonServiceAndEmitMock,
  isGatewayDaemonRuntimeMock,
  pinSnapshotMock,
  pinMigrationMock,
  readConfigFileSnapshotMock,
  readFirstInstallPlanArg,
  replaceConfigFileMock,
  resolveGatewayAuthMock,
  resolveGatewayBindHostMock,
  resolveNodeStartupTlsEnvironmentMock,
  runDaemonInstall,
  runExecMock,
  runtimeLogs,
  service,
  setupInstallTests,
} = await import("./install.test-support.js");

function setConfig(config: object) {
  readConfigFileSnapshotMock.mockResolvedValue({
    exists: true,
    valid: true,
    config,
    sourceConfig: config,
  });
}

function expectFailure(...messages: string[]) {
  for (const message of messages) {
    expect(actionState.failed[0]?.message).toContain(message);
  }
}

function loadedService(command: Partial<GatewayServiceCommandConfig> = {}) {
  const installed = { programArguments: ["openclaw", "gateway", "run"], ...command };
  service.isLoaded.mockResolvedValue(true);
  service.readCommand.mockResolvedValue(installed);
  return installed;
}

async function expectReinstall(options: DaemonInstallOptions = {}) {
  await runDaemonInstall({ json: true, ...options });
  expect(installDaemonServiceAndEmitMock).toHaveBeenCalledOnce();
}

function expectNoPreparation() {
  expectNoCalls(
    ensureConfigReadyMock,
    readConfigFileSnapshotMock,
    replaceConfigFileMock,
    service.install,
  );
}

function performServiceInstall() {
  installDaemonServiceAndEmitMock.mockImplementationOnce(async (params) => {
    await (params as { install: () => Promise<void> }).install();
  });
}

describe("runDaemonInstall", () => {
  setupInstallTests();
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it("returns without a readiness wait and names gateway start as the readiness step", async () => {
    installDaemonServiceAndEmitMock.mockImplementationOnce(async (params) => {
      await (params as { onVerified: () => Promise<void> }).onVerified();
    });

    await runDaemonInstall({});

    expect(actionState.failed).toEqual([]);
    expect(runtimeLogs.at(-1)).toContain(
      "Runtime readiness has not been checked; startup may still be in progress. Run openclaw gateway start to wait until it is ready.",
    );
  });

  it.each([
    { name: "a new user service", scope: "user", warns: true },
    { name: "an already installed user service", scope: "user", loaded: true, warns: true },
    {
      name: "a selected node service",
      scope: "user",
      loaded: true,
      unit: "custom.service",
      kind: "node",
      args: ["operator-wrapper"],
      warns: false,
    },
    {
      name: "an unmarked node command",
      scope: "user",
      loaded: true,
      unit: "custom.service",
      args: ["openclaw", "node", "run"],
      warns: false,
    },
    {
      name: "an unmarked node command with a runtime and profile",
      scope: "user",
      loaded: true,
      unit: "custom.service",
      args: ["node", "/opt/openclaw.mjs", "--profile", "work", "node", "run"],
      warns: false,
    },
    {
      name: "a custom Gateway with a node unit name",
      scope: "user",
      loaded: true,
      unit: "openclaw-node.service",
      args: ["openclaw", "--profile", "node", "gateway", "run"],
      warns: true,
    },
    { name: "a system service", scope: "system", warns: false },
    { name: "an update", scope: "user", updating: true, warns: false },
  ])("warns that the Gateway stops at logout for $name: $warns", async (testCase) => {
    const { scope, loaded, updating, warns, unit, kind, args } = testCase;
    mockProcessPlatform("linux");
    vi.mocked(isSystemdUserServiceAvailable).mockClear();
    findInstalledSystemdGatewayScope.mockResolvedValue({ scope });
    onTestFinished(() => void findInstalledSystemdGatewayScope.mockReset());
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", updating ? "1" : undefined);
    vi.stubEnv("OPENCLAW_SYSTEMD_UNIT", unit);
    if (loaded) {
      loadedService({
        programArguments: args ?? ["openclaw", "gateway", "run"],
        environment: kind ? { OPENCLAW_SERVICE_KIND: kind } : {},
      });
    } else {
      installDaemonServiceAndEmitMock.mockImplementationOnce(async (params) => {
        await (params as { onVerified: () => Promise<void> }).onVerified();
      });
    }

    await runDaemonInstall({ json: true });

    expect(actionState.failed).toEqual([]);
    expect(actionState.warnings.filter((message) => message.includes("enable-linger"))).toEqual(
      warns
        ? [
            "Systemd lingering is disabled for pi. The Gateway service can stop after the last login session ends. Run: sudo loginctl enable-linger pi",
          ]
        : [],
    );
    expect(actionState.emitted.at(-1)?.result).toBe(loaded ? "already-installed" : undefined);
    expect(isSystemdUserServiceAvailable).not.toHaveBeenCalled();
  });

  it("runs pin admission before planning and preserves the service on refusal", async () => {
    pinMigrationMock.mockRejectedValueOnce(
      new Error("Runtime pin migration conflict; run openclaw doctor."),
    );

    await runDaemonInstall({ json: true, force: true });

    expectFailure("Runtime pin migration conflict");
    expectNoCalls(pinSnapshotMock, buildGatewayInstallPlanMock, service.install);
  });

  it("adds foreground hints only when service inspection reports no service manager", async () => {
    mockProcessPlatform("linux");
    vi.spyOn(wsl, "isWSL").mockResolvedValue(false);
    delete process.env.OPENCLAW_PROFILE;
    delete process.env.OPENCLAW_CONTAINER_HINT;

    const unavailableMessage =
      "No supported service manager detected. Manage the Gateway through the supervisor or terminal that started it.";
    const userBusError = new ServiceInspectionError("systemd-user-bus-unavailable");
    for (const error of [
      new ServiceInspectionError("service-manager-unavailable"),
      userBusError,
      new Error(unavailableMessage),
    ]) {
      service.readCommand.mockRejectedValueOnce(error);
      await runDaemonInstall({ json: true });
    }

    expect(actionState.failed).toEqual([
      {
        message: unavailableMessage,
        hints: [
          "systemd user services are unavailable; install/enable systemd or run the gateway under your supervisor.",
          "If you're in a container, run the gateway in the foreground instead of as a service: `openclaw gateway run`.",
        ],
      },
      { message: userBusError.message },
      { message: "SERVICE_DEFINITION_UNKNOWN: Service definition cannot be safely inspected." },
    ]);
  });

  it("adds WSL hints when service inspection reports no service manager", async () => {
    mockProcessPlatform("linux");
    vi.spyOn(wsl, "isWSL").mockResolvedValue(true);
    service.readCommand.mockRejectedValueOnce(
      new ServiceInspectionError("service-manager-unavailable"),
    );

    await runDaemonInstall({ json: true });

    expect(actionState.failed[0]?.hints).toEqual([
      "WSL2 needs systemd enabled: edit /etc/wsl.conf and add systemd=true under [boot].",
      "Then run: wsl --shutdown (from PowerShell) and reopen your distro.",
      "Verify: systemctl --user status",
    ]);
  });

  it.each([true, false])(
    "attests pre-write service holds only from native refusal facts (%s)",
    async (typed) => {
      const message = "Service is masked. Run `systemctl --user unmask openclaw-gateway.service`.";
      service.readCommand.mockRejectedValueOnce(
        typed ? new ServiceStartRefusalError({ reason: "masked", message }) : new Error(message),
      );

      await runDaemonInstall({ json: true, force: true });

      expect(actionState.failed[0]?.message).toBe(
        typed
          ? `SERVICE_DEFINITION_UNKNOWN: ${message}`
          : "SERVICE_DEFINITION_UNKNOWN: Service definition cannot be safely inspected.",
      );
      expectNoCalls(
        readConfigFileSnapshotMock,
        replaceConfigFileMock,
        installDaemonServiceAndEmitMock,
        service.install,
      );
    },
  );

  it.each([false, true])(
    "refuses the Mac app's login item before any other step (force=%s)",
    async (force) => {
      mockProcessPlatform("darwin");
      service.isLoaded.mockResolvedValue(true);
      const message = "The OpenClaw app uses this file for Launch at Login";
      const guard = vi
        .spyOn(launchdRuntime, "assertNotMacAppLoginItem")
        .mockRejectedValueOnce(new ServiceOwnershipRefusalError("launchd-system-owned", message));

      await runDaemonInstall({ json: true, force });

      expect(guard).toHaveBeenCalledWith(process.env);
      expect(actionState.failed[0]?.message).toBe(message);
      expect(actionState.emitted).toEqual([]);
      expectNoCalls(
        readConfigFileSnapshotMock,
        replaceConfigFileMock,
        installDaemonServiceAndEmitMock,
        service.install,
      );
    },
  );

  describe("restore service CLI", () => {
    const expected = { revision: "observed", definition: "failed-app-service", stored: true };
    const expectedRuntimePin = JSON.stringify({
      revision: expected.revision,
      definition: expected.definition,
    });
    function recoveryFixture(runtime: "node" | "bun" | "standalone" = "node") {
      const root = tempDirs.make("openclaw-restore-cli-");
      const executable = path.join(
        root,
        runtime === "node" && process.platform === "win32" ? "node.exe" : runtime,
      );
      const entrypoint = path.join(root, "openclaw.mjs");
      const sqliteLibrary = path.join(root, "libsqlite3.dylib");
      for (const file of [executable, entrypoint, sqliteLibrary]) {
        fs.writeFileSync(file, "", { mode: 0o755 });
      }
      if (runtime === "standalone") {
        fs.mkdirSync(path.join(root, "runtime"));
        fs.writeFileSync(
          path.join(root, "manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            mode: "aot",
            executable: { path: "standalone" },
            runtime: { path: "runtime" },
            openclaw: { version: "2026.10.25" },
            bun: { version: "1.4.4" },
          }),
        );
      }
      pinSnapshotMock.mockReturnValue(expected);
      return {
        executable,
        entrypoint,
        sqliteLibrary,
      };
    }
    const restore = (cli: object, options: Partial<DaemonInstallOptions> = {}) =>
      runDaemonInstall({
        json: true,
        force: true,
        runtime: "node",
        expectedRuntimePin,
        restoreServiceCli: JSON.stringify(cli),
        ...options,
      });

    it.each([false, true])(
      "retains the probed fnm selection across a switch (pinned=%s)",
      async (pinned) => {
        const current = recoveryFixture();
        const next = recoveryFixture();
        const shell = path.join(
          tempDirs.make("openclaw-restore-node-"),
          "fnm_multishells",
          "4242_1764918000000",
        );
        fs.mkdirSync(path.dirname(shell));
        const link = (file: string) =>
          fs.symlinkSync(
            path.dirname(file),
            shell,
            process.platform === "win32" ? "junction" : "dir",
          );
        link(current.executable);
        const executable = path.join(shell, path.basename(current.executable));
        const selected = pinned ? executable : fs.realpathSync(current.executable);
        runExecMock.mockImplementationOnce(async () => {
          fs.unlinkSync(shell);
          link(next.executable);
          return nodeProbeOutput("26.12.1");
        });

        await restore({ ...current, executable }, pinned ? { runtimePath: executable } : {});

        expect(actionState.failed).toEqual([]);
        expect(runExecMock.mock.calls[0]?.[0]).toBe(selected);
        expect(fs.realpathSync(executable)).toBe(fs.realpathSync(next.executable));
        expect(readFirstInstallPlanArg()).toMatchObject({
          serviceCli: { executable: selected, entrypoint: current.entrypoint },
          runtimePath: selected,
          pinnedRuntimePath: pinned ? executable : undefined,
        });
      },
    );

    it.each<[string, Partial<DaemonInstallOptions>, string]>([
      ["missing fence", { expectedRuntimePin: undefined }, "requires --expected-runtime-pin"],
      ["missing runtime", { runtime: undefined }, "requires an explicit --runtime"],
      ["mismatched pin", { runtimePath: "/another/node" }, "must match"],
      ["inherited wrapper", {}, "cannot be combined with a wrapper"],
      ["update reconciliation", {}, "update-owned reconciliation"],
      ["invalid entrypoint", {}, "Invalid restore service CLI."],
    ])("refuses %s before preparation", async (name, options, message) => {
      const cli = recoveryFixture();
      if (name === "inherited wrapper") {
        service.readCommand.mockResolvedValue({
          programArguments: [cli.executable, cli.entrypoint],
          environment: { OPENCLAW_WRAPPER: "/wrapper" },
        });
      }
      if (name === "update reconciliation") {
        process.env.OPENCLAW_UPDATE_IN_PROGRESS = "1";
      }
      if (name === "invalid entrypoint") {
        cli.entrypoint = "relative/path";
      }
      await restore(cli, options);
      expectFailure(message);
      expectNoPreparation();
    });

    it.each([
      { runtime: "node", library: false },
      { runtime: "bun", library: true },
      { runtime: "standalone", library: false },
    ] as const)(
      "restores $runtime with retained library=$library and definition custody",
      async ({ runtime, library }) => {
        const files = recoveryFixture(runtime);
        const cli = {
          ...files,
          entrypoint: runtime === "standalone" ? null : files.entrypoint,
          sqliteLibrary: library ? files.sqliteLibrary : null,
        };
        process.env.OPENCLAW_SQLITE_LIBRARY = "/installer/libsqlite3.dylib";
        if (runtime !== "node") {
          const probe = nodeProbeOutput("26.12.1");
          runExecMock.mockResolvedValue({
            ...probe,
            stdout: JSON.stringify({ ...JSON.parse(probe.stdout), bunVersion: "1.4.4" }),
          });
        }
        performServiceInstall();
        await restore(cli, {
          runtime,
          ...(runtime !== "node" ? { runtimePath: cli.executable } : {}),
        });
        expect(actionState.failed).toEqual([]);
        const plan = readFirstInstallPlanArg();
        expect(plan).toMatchObject({
          serviceCli: { executable: cli.executable, entrypoint: cli.entrypoint },
          runtimePath: cli.executable,
          pinnedRuntimePath: runtime !== "node" ? cli.executable : undefined,
        });
        expectPartialCall(service.install, {
          runtimePinUpdate: {
            expected,
            pin: runtime !== "node" ? { runtime, path: cli.executable } : undefined,
            requireDefinitionMatch: true,
          },
          env: plan.env,
        });
        for (const call of runExecMock.mock.calls) {
          expect(call[2].baseEnv.OPENCLAW_SQLITE_LIBRARY).toBe(
            library ? cli.sqliteLibrary : undefined,
          );
        }
        if (library) {
          expect(plan.env).toHaveProperty("OPENCLAW_SQLITE_LIBRARY", cli.sqliteLibrary);
        } else {
          expect(plan.env).not.toHaveProperty("OPENCLAW_SQLITE_LIBRARY");
        }
        expect(process.env.OPENCLAW_SQLITE_LIBRARY).toBe("/installer/libsqlite3.dylib");
      },
    );
  });

  it.each([
    { change: "operator pin", revision: "previous-pin", definition: "current-service" },
    { change: "service definition", revision: "current-pin", definition: "previous-service" },
    { change: "none", revision: "current-pin", definition: "current-service" },
    { change: "none-absent", revision: "current-pin", definition: null },
  ])(
    "checks caller custody before config preparation when change is $change",
    async ({ change, revision, definition }) => {
      const current = {
        revision: "current-pin",
        definition: change === "none-absent" ? undefined : "current-service",
        stored: true,
      };
      pinSnapshotMock.mockReturnValue(current);
      performServiceInstall();
      await runDaemonInstall({
        json: true,
        force: true,
        runtime: "node",
        expectedRuntimePin: JSON.stringify({ revision, definition }),
      });
      if (!change.startsWith("none")) {
        expectFailure("newer selection was preserved");
        expectNoPreparation();
        expectNoCalls(installDaemonServiceAndEmitMock);
        return;
      }
      expect(actionState.failed).toEqual([]);
      expect(ensureConfigReadyMock).toHaveBeenCalledOnce();
      expectPartialCall(service.install, {
        runtimePinUpdate: {
          expected: current,
          pin: undefined,
          requireDefinitionMatch: true,
          ...(definition !== null ? { requireRunning: true } : {}),
        },
      });
    },
  );

  it("rejects malformed runtime custody before preparation", async () => {
    await runDaemonInstall({ json: true, force: true, expectedRuntimePin: "invalid JSON" });
    expectFailure("Invalid expected runtime pin snapshot");
    expectNoCalls(ensureConfigReadyMock, readConfigFileSnapshotMock, service.install);
  });

  it("refuses update-owned gateway defaults when authority expires during write preparation", async () => {
    const snapshot = await readConfigFileSnapshotMock();
    readConfigFileSnapshotMock.mockResolvedValue({ ...snapshot, sourceConfig: {} });
    let current = true;
    let committed = false;
    replaceConfigFileMock.mockImplementationOnce(async (params) => {
      await Promise.resolve();
      current = false;
      await params.writeOptions.beforeCommit?.();
      params.writeOptions.assertCurrent?.();
      committed = true;
    });
    await expect(
      withGatewayServiceUpdateAuthority(
        () => expect(current, "original owner revoked").toBe(true),
        () => runDaemonInstall({ force: true, json: true }),
      ),
    ).rejects.toThrow("original owner revoked");
    expect(committed).toBe(false);
    expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "lan",
      "0.0.0.0",
      "test-token",
      [
        "Gateway install blocked",
        "gateway.bind=lan",
        "gateway.auth.mode=none",
        "openclaw config set gateway.auth.mode token",
      ],
    ],
    ["tailnet", "127.0.0.1", undefined, ["can later resolve to a Tailnet interface"]],
  ] as const)("blocks no-auth %s installation", async (bind, host, token, messages) => {
    setConfig({ gateway: { mode: "local", bind, auth: { mode: "none", token } } });
    resolveGatewayAuthMock.mockReturnValue({
      mode: "none",
      token,
      password: undefined,
      allowTailscale: false,
    });
    resolveGatewayBindHostMock.mockResolvedValue(host);
    await runDaemonInstall({ json: true });
    expectFailure(...messages);
    expectNoCalls(buildGatewayInstallPlanMock, installDaemonServiceAndEmitMock);
  });

  it("does not persist gateway mode when runtime validation fails", async () => {
    setConfig({ gateway: { auth: { mode: "token", token: "durable-token" } } });
    isGatewayDaemonRuntimeMock.mockReturnValue(false);

    await runDaemonInstall({ json: true, runtime: "bogus" });

    expectFailure("Invalid --runtime");
    expectNoCalls(replaceConfigFileMock, installDaemonServiceAndEmitMock);
  });

  it.each([
    ["Failed to connect to bus", false],
    ["read-only file system", true],
  ] as const)("handles service probe failure %s (fatal=%s)", async (message, fatal) => {
    service.isLoaded.mockRejectedValueOnce(
      new Error(`systemctl is-enabled unavailable: ${message}`),
    );
    await runDaemonInstall({ json: true });
    if (fatal) {
      expectFailure("Gateway service check failed", message);
      expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
    } else {
      expect(actionState.failed).toStrictEqual([]);
      expect(installDaemonServiceAndEmitMock).toHaveBeenCalledOnce();
    }
  });

  it("refreshes changed service start mode with local primary", async () => {
    setConfig({ gateway: { mode: "local", auth: { mode: "token" } } });
    const command = (override: boolean) =>
      ["openclaw", "gateway", "run"].concat(override ? ["--allow-unconfigured"] : []);
    const environment = { NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt" };
    resolveNodeStartupTlsEnvironmentMock.mockReturnValue(environment);
    loadedService({ programArguments: command(true), environment });
    buildGatewayInstallPlanMock.mockResolvedValue({
      programArguments: command(false),
      environment,
      workingDirectory: "/tmp",
    });
    await expectReinstall();
    expect(actionState.failed).toEqual([]);
  });

  it.each([
    { failure: "probe", message: "openclaw gateway install --force" },
    { failure: "no-replacement", message: "No supported Node runtime is available" },
  ])(
    "refuses runtime repair on $failure without claiming success",
    async ({ failure, message }) => {
      const oldNode = failure === "probe" ? resolveTestNodeExecPath() : "/opt/old/bin/node";
      loadedService({ programArguments: [oldNode, "/opt/openclaw/dist/index.js", "gateway"] });
      runExecMock.mockImplementation(async () => {
        if (failure === "probe") {
          throw new Error("runtime probe timed out");
        }
        return nodeProbeOutput("22.23.1");
      });
      await runDaemonInstall({ json: true });
      expectFailure(message);
      expect(actionState.emitted).toEqual([]);
      expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
    },
  );

  it("reinstalls when the loaded service still embeds OPENCLAW_GATEWAY_TOKEN", async () => {
    const managedDefinition = {
      programArguments: [
        "/usr/bin/node",
        "--max-old-space-size=24576",
        "--require=/tmp/service-preload.js",
        "/usr/local/bin/openclaw",
        "gateway",
      ],
      environment: { OPENCLAW_GATEWAY_TOKEN: "stale-service-token" },
    };
    const existingCommand = loadedService({
      ...managedDefinition,
      environment: { NODE_OPTIONS: "--max-old-space-size=512" },
      managedDefinition,
      managedOverrides: { environment: { keys: ["NODE_OPTIONS"] } },
    });
    await expectReinstall();
    for (const [options] of buildGatewayInstallPlanMock.mock.calls) {
      expect(options).toEqual(expect.objectContaining({ existingCommand }));
    }
    expect(actionState.warnings).toContain(
      "Gateway service OPENCLAW_GATEWAY_TOKEN differs from the current install plan; refreshing the install.",
    );
  });

  it("rejects an unsupported --runtime bun before replacing the durable copy a service runs", async () => {
    const root = tempDirs.make("openclaw-npx-bun-");
    const npxPackage = path.join(root, ".npm", "_npx", "abc", "node_modules", "openclaw");
    fs.mkdirSync(npxPackage, { recursive: true });
    fs.writeFileSync(
      path.join(npxPackage, "package.json"),
      '{"name":"openclaw","version":"1.2.3"}',
    );
    fs.writeFileSync(path.join(npxPackage, "openclaw.mjs"), "");
    fs.mkdirSync(path.join(npxPackage, "dist"));
    fs.writeFileSync(path.join(npxPackage, "dist", "index.js"), "");
    const durablePackage = path.join(
      resolveNpmGlobalPrefixLayoutFromPrefix(path.join(root, ".openclaw", "npm")).globalRoot,
      "openclaw",
    );
    fs.mkdirSync(durablePackage, { recursive: true });
    const durableManifest = path.join(durablePackage, "package.json");
    fs.writeFileSync(durableManifest, '{"name":"openclaw","version":"1.0.0"}');
    fs.writeFileSync(path.join(durablePackage, "openclaw.mjs"), "");
    process.env.HOME = root;
    delete process.env.OPENCLAW_STATE_DIR;
    process.env.PATH = path.join(root, "no-bun");
    vi.spyOn(process, "argv", "get").mockReturnValue([
      process.execPath,
      path.join(npxPackage, "openclaw.mjs"),
      "gateway",
      "install",
    ]);
    const probe = JSON.parse(nodeProbeOutput("26.12.1").stdout);
    runExecMock.mockResolvedValue({ stdout: JSON.stringify({ ...probe, bunVersion: "1.3.0" }) });
    const { buildGatewayInstallPlan } = await vi.importActual<
      typeof import("../../commands/daemon-install-helpers.js")
    >("../../commands/daemon-install-helpers.js");
    buildGatewayInstallPlanMock.mockImplementation(
      buildGatewayInstallPlan as unknown as typeof buildGatewayInstallPlanMock,
    );

    await expect(runDaemonInstall({ json: true, force: true, runtime: "bun" })).rejects.toThrow(
      "No supported Bun runtime was selected",
    );
    expectNoCalls(runGlobalPackageUpdateSteps, installDaemonServiceAndEmitMock, service.install);
    expect(fs.readFileSync(durableManifest, "utf8")).toContain('"1.0.0"');
  });

  it("moves a loaded service off a temporary npx copy onto a durable one", async () => {
    const npxPackage = path.join(path.sep, "home", "test", ".npm", "_npx", "abc", "node_modules");
    loadedService({
      programArguments: [
        "/usr/bin/node",
        path.join(npxPackage, "openclaw", "openclaw.mjs"),
        "gateway",
        "--port",
        "18789",
      ],
    });

    await expectReinstall();

    expect(actionState.warnings).toContain(
      "Gateway service runs from a temporary npx or pnpm dlx copy that can be deleted; refreshing the install.",
    );
  });

  it("refreshes a loaded service when its definition is missing", async () => {
    service.isLoaded.mockResolvedValue(true);

    await expectReinstall();

    expect(actionState.warnings).toContain(
      "Gateway service definition is missing; refreshing the install.",
    );
  });

  it("returns already-installed when the embedded gateway token matches the install plan", async () => {
    const environment = { OPENCLAW_GATEWAY_TOKEN: "durable-token" };
    const command = loadedService({ environment });
    buildGatewayInstallPlanMock.mockResolvedValueOnce({
      ...command,
      environment,
      workingDirectory: "/tmp",
    });
    await runDaemonInstall({ json: true });
    expect(buildGatewayInstallPlanMock).toHaveBeenCalledTimes(1);
    expectNoCalls(replaceConfigFileMock, installDaemonServiceAndEmitMock);
    expect(actionState.emitted.at(-1)).toMatchObject({ result: "already-installed" });
  });

  it("reinstalls when wrapper command matches but wrapper env is missing", async () => {
    loadedService({
      programArguments: ["/usr/local/bin/openclaw-doppler", "gateway", "run"],
      environment: {},
    });

    await expectReinstall({ wrapper: "/usr/local/bin/openclaw-doppler" });
    expect(actionState.warnings).toContain(
      "Gateway service OPENCLAW_WRAPPER differs from the current wrapper install plan; refreshing the install.",
    );
  });

  it.each([false, "prepared-release"] as const)(
    "prepares the installed package before activating the service (%s)",
    async (prepared) => {
      const adoption = vi
        .spyOn(await import("./package-adoption.js"), "tryAdoptManagedGatewayPackage")
        .mockResolvedValue(prepared);

      await runDaemonInstall({ json: true, force: true });

      if (prepared === false) {
        expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
      } else {
        expect(installDaemonServiceAndEmitMock).toHaveBeenCalledOnce();
        expect(adoption).toHaveBeenCalledBefore(installDaemonServiceAndEmitMock);
      }
    },
  );

  it("keeps environment wrapper staging out of resident release adoption", async () => {
    const adoption = vi
      .spyOn(await import("./package-adoption.js"), "tryAdoptManagedGatewayPackage")
      .mockResolvedValue(undefined);
    const { resolvePrefix } = await import("../../update/store.js");
    const wrapper = "/usr/local/bin/openclaw-doppler";
    process.env.OPENCLAW_WRAPPER = wrapper;
    loadedService({
      programArguments: [
        resolveTestNodeExecPath(),
        path.join(resolvePrefix(), "openclaw-launcher.mjs"),
        "gateway",
      ],
    });

    await runDaemonInstall({ json: true, force: true, stageOnly: true });

    expect(actionState.failed).toEqual([]);
    expect(readFirstInstallPlanArg().wrapperPath).toBe(wrapper);
    expect(installDaemonServiceAndEmitMock).toHaveBeenCalledOnce();
    expect(adoption).not.toHaveBeenCalled();
  });

  it("reinstalls when the installed service still runs from nvm even if the installer runtime does not", async () => {
    const serviceNode = "/home/test/.nvm/versions/node/v22.19.0/bin/node";
    resolveNodeStartupTlsEnvironmentMock.mockImplementation(({ execPath }) => ({
      NODE_EXTRA_CA_CERTS:
        typeof execPath === "string" && execPath.includes("/.nvm/")
          ? "/etc/ssl/certs/ca-certificates.crt"
          : undefined,
      NODE_USE_SYSTEM_CA: undefined,
    }));
    loadedService({
      programArguments: [serviceNode, "dist/entry.js"],
      environment: {},
    });

    await expectReinstall();
    expect(resolveNodeStartupTlsEnvironmentMock.mock.calls[0]?.[0]).toMatchObject({
      execPath: serviceNode,
    });
  });

  it("leaves an nvm service with its own CA installed", async () => {
    resolveNodeStartupTlsEnvironmentMock.mockReturnValue({
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      NODE_USE_SYSTEM_CA: undefined,
    });
    loadedService({
      programArguments: ["/home/test/.nvm/versions/node/v22.19.0/bin/node", "dist/entry.js"],
      environment: { NODE_EXTRA_CA_CERTS: "/opt/private-ca.pem" },
    });

    await runDaemonInstall({ json: true });

    expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
    expect(actionState.emitted.at(-1)).toMatchObject({ result: "already-installed" });
  });

  it("reinstalls an nvm service that saved a Gateway egress proxy CA", async () => {
    resolveNodeStartupTlsEnvironmentMock.mockReturnValue({
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      NODE_USE_SYSTEM_CA: undefined,
    });
    loadedService({
      programArguments: ["/home/test/.nvm/versions/node/v22.19.0/bin/node", "dist/entry.js"],
      environment: {
        NODE_EXTRA_CA_CERTS: "/state/secret-egress-proxy/gateway-old/trust-bundle.pem",
      },
    });

    await expectReinstall();
  });

  it("leaves a system Node service without a CA installed when the shell has one", async () => {
    const actual = await vi.importActual<typeof import("../../bootstrap/node-startup-env.js")>(
      "../../bootstrap/node-startup-env.js",
    );
    resolveNodeStartupTlsEnvironmentMock.mockImplementation((params) =>
      actual.resolveNodeStartupTlsEnvironment({ ...params, platform: "linux" }),
    );
    vi.stubEnv("NODE_EXTRA_CA_CERTS", "/opt/shell-ca.pem");
    vi.stubEnv("NVM_DIR", undefined);
    loadedService({ programArguments: ["/usr/bin/node", "dist/entry.js"], environment: {} });

    await runDaemonInstall({ json: true });

    expect(installDaemonServiceAndEmitMock).not.toHaveBeenCalled();
    expect(actionState.emitted.at(-1)).toMatchObject({ result: "already-installed" });
  });

  describe("legacy macOS CA bundle drift check", () => {
    const staleBundleWarning =
      "Gateway service trusts the outdated macOS CA bundle; refreshing the install.";

    async function useRealDarwinResolver() {
      const actual = await vi.importActual<typeof import("../../bootstrap/node-startup-env.js")>(
        "../../bootstrap/node-startup-env.js",
      );
      resolveNodeStartupTlsEnvironmentMock.mockImplementation((params) =>
        actual.resolveNodeStartupTlsEnvironment({ ...params, platform: "darwin" }),
      );
    }

    it("reinstalls a macOS service that still trusts the legacy /etc/ssl/cert.pem bundle", async () => {
      await useRealDarwinResolver();
      loadedService({ environment: { NODE_EXTRA_CA_CERTS: "/etc/ssl/cert.pem" } });

      await expectReinstall();
      expect(actionState.warnings).toContain(staleBundleWarning);
    });

    it("does not flag an operator-chosen macOS CA bundle", async () => {
      await useRealDarwinResolver();
      loadedService({ environment: { NODE_EXTRA_CA_CERTS: "/opt/corporate-ca.pem" } });

      await runDaemonInstall({ json: true });
      expect(actionState.warnings).not.toContain(staleBundleWarning);
    });
  });

  it("does not reuse stale service control env during forced reinstall", async () => {
    loadedService({
      environment: {
        OPENCLAW_STATE_DIR: "/tmp/openclaw-doctor-manual",
        OPENCLAW_CONFIG_PATH: "/tmp/openclaw-doctor-manual/openclaw.json",
        OPENCLAW_GATEWAY_TOKEN: "stale-service-token",
        PATH: "/tmp/doctor-bin:/usr/bin",
        NODE_OPTIONS: "--require /tmp/evil.js",
        OPENAI_API_KEY: "service-openai-key",
      },
    });

    delete process.env.OPENAI_API_KEY;
    await expectReinstall({ force: true });

    const env = readFirstInstallPlanArg().env as Record<string, string | undefined>;
    expect(env.OPENAI_API_KEY).toBe("service-openai-key");
    for (const key of [
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_GATEWAY_TOKEN",
      "NODE_OPTIONS",
    ]) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.PATH).not.toContain("/tmp/doctor-bin");
  });
});

describe("runDaemonInstall inside a distrobox container", () => {
  setupInstallTests();

  beforeEach(() => {
    mockProcessPlatform("linux");
    setHostUserRuntime("shared");
    for (const [key, value] of Object.entries(distroboxTestEnv)) {
      vi.stubEnv(key, value);
    }
  });

  afterEach(() => {
    setHostUserRuntime("absent");
  });

  it("refuses a new service before writing it and offers the foreground route", async () => {
    await runDaemonInstall({ json: true });

    expectFailure('OpenClaw is running inside the distrobox container "dev-box"');
    expect(actionState.failed[0]?.hints?.[0]).toContain("openclaw gateway run");
    expect(actionState.failed[0]?.result).toBe("container-shares-host-manager");
    expectNoCalls(
      pinMigrationMock,
      readConfigFileSnapshotMock,
      buildGatewayInstallPlanMock,
      installDaemonServiceAndEmitMock,
    );
  });

  it("installs a service that a wrapper starts", async () => {
    await runDaemonInstall({ json: true, wrapper: "/home/test/.local/bin/openclaw-dev-box" });

    expect(actionState.failed).toEqual([]);
    expect(installDaemonServiceAndEmitMock).toHaveBeenCalledOnce();
  });

  it("keeps reinstalling a service that already exists", async () => {
    loadedService();

    await expectReinstall({ force: true });

    expect(actionState.failed).toEqual([]);
  });

  it("keeps the installed wrapper when a forced reinstall names none", async () => {
    const wrapper = "/home/test/.local/bin/openclaw-dev-box";
    loadedService({
      programArguments: [wrapper, "gateway", "run"],
      environment: { OPENCLAW_WRAPPER: wrapper },
    });

    await expectReinstall({ force: true });

    expect(actionState.failed).toEqual([]);
    expect(buildGatewayInstallPlanMock).toHaveBeenCalledWith(
      expect.objectContaining({ wrapperPath: wrapper }),
    );
  });
});
