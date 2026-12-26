import fs from "node:fs/promises";
import path from "node:path";
import { err, ok } from "@openclaw/normalization-core/result";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { ServiceConfigAudit } from "../daemon/service-audit.js";
import { captureEnv, withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  makeDoctorIo,
  makeDoctorPrompts,
  pinSnapshotMock,
  registerDoctorRuntimePinTests,
} from "./doctor-gateway-runtime.test-utils.js";
import { registerDoctorServiceDefaultsTests } from "./doctor-gateway-service-defaults.test-support.js";
import {
  maybeRepairGatewayServiceConfig,
  maybeResolveDuelingSystemdGatewayScopes,
} from "./doctor-gateway-services.js";
import {
  fsMocks,
  mocks,
  mockProcessPlatform,
  expectNoteContaining,
  expectNoNoteContaining,
} from "./doctor-gateway-services.native.test-support.js";
import { registerDoctorGatewayTokenRepairTests } from "./doctor-gateway-services.tokens.test-support.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import { formatServiceRepairDeferredNote } from "./doctor-service-repair-policy.js";

await vi.hoisted(() => import("./doctor-gateway-services.native.test-support.js"));

const originalStdinIsTTY = process.stdin.isTTY;
const originalPlatform = process.platform;
const savedEnv = captureEnv([
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_UPDATE_IN_PROGRESS",
  "OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE",
  "OPENCLAW_UPDATE_PARENT_SUPPORTS_GATEWAY_RESTART",
  "OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR",
  "OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION",
]);

async function runRepair(
  cfg: OpenClawConfig = { gateway: {} },
  options: { allowExecSecretRefs?: boolean } = {},
  prompter = makeDoctorPrompts(),
) {
  await maybeRepairGatewayServiceConfig(cfg, "local", makeDoctorIo(), prompter, {
    ...options,
    writeConfig: mocks.writeConfig,
  });
}

const gatewayProgramArguments = createGatewayCommand().programArguments;

function createRecommendedServiceAudit(
  code: string,
  message: string,
  fields: Partial<ServiceConfigAudit["issues"][number]> = {},
): ServiceConfigAudit {
  return { ok: false, issues: [{ code, message, level: "recommended", ...fields }] };
}

function createGatewayInstallPlanFixture(): Awaited<
  ReturnType<typeof import("./daemon-install-helpers.js").buildGatewayInstallPlan>
> {
  return {
    runtime: "node",
    programArguments: gatewayProgramArguments,
    workingDirectory: "/tmp",
    environment: {},
  };
}

function createGatewayCommand(entrypoint = "/usr/local/bin/openclaw", runtime = "/usr/bin/node") {
  return {
    programArguments: [runtime, entrypoint, "gateway", "--port", "18789"],
    environment: {},
  };
}

function expectNoServiceWrite(...operations: ("writeConfig" | "stage" | "install")[]) {
  for (const operation of operations) {
    expect(mocks[operation]).not.toHaveBeenCalled();
  }
}

function configNote(message: string) {
  expectNoteContaining(message, "Gateway service config");
}

async function withSourceCheckout(run: (entrypoint: string) => Promise<void>) {
  await withTempDir("openclaw-doctor-service-layout-", async (root) => {
    for (const directory of [".git", "src", "extensions", "dist"]) {
      await fs.mkdir(path.join(root, directory), { recursive: true });
    }
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "openclaw", version: "0.0.0-test" }),
      "utf8",
    );
    const entrypoint = path.join(root, "dist", "index.js");
    await fs.writeFile(entrypoint, "export {};\n", "utf8");
    await run(entrypoint);
  });
}

function setupGatewayEntrypointRepairScenario(current: string, installed: string) {
  mocks.readCommand.mockResolvedValue(createGatewayCommand(current));
  mocks.auditGatewayServiceConfig.mockResolvedValue({ ok: true, issues: [] });
  mocks.buildGatewayInstallPlan.mockResolvedValue({
    ...createGatewayCommand(installed),
    workingDirectory: "/tmp",
  });
  fsMocks.realpath.mockImplementation(async (value: string) => value);
}

function setupGatewayTokenRepairScenario() {
  mocks.readCommand.mockResolvedValue({
    programArguments: gatewayProgramArguments,
    environment: { OPENCLAW_GATEWAY_TOKEN: "stale-token" },
  });
  mocks.auditGatewayServiceConfig.mockResolvedValue(
    createRecommendedServiceAudit(
      "gateway-token-mismatch",
      "Gateway service OPENCLAW_GATEWAY_TOKEN does not match gateway.auth.token",
    ),
  );
  mocks.buildGatewayInstallPlan.mockResolvedValue(createGatewayInstallPlanFixture());
  mocks.install.mockResolvedValue(undefined);
}

describe("maybeRepairGatewayServiceConfig", () => {
  beforeEach(() => {
    pinSnapshotMock.mockReset().mockReturnValue({ revision: "empty", stored: false });
    vi.clearAllMocks();
    mocks.writeConfig.mockReset().mockImplementation(async (nextConfig) => nextConfig);
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    fsMocks.realpath.mockImplementation(async (value: string) => value);
    mocks.resolveGatewayPort.mockReturnValue(18789);
    mocks.isDefaultInstallIdentity.mockReturnValue(true);
    mocks.readRuntime.mockResolvedValue({ status: "unknown" });
    mocks.needsNodeRuntimeMigration.mockReturnValue(false);
    mocks.renderSystemNodeWarning.mockReturnValue(undefined);
    mocks.resolveSystemNodeInfo.mockResolvedValue(null);
    mocks.resolveNodeRuntimeInfo.mockResolvedValue({ status: "supported" });
    mocks.isSystemdUnitActive.mockResolvedValue(ok(false));
    mocks.resolveGatewayAuthTokenForService.mockImplementation(async (cfg: OpenClawConfig, env) => {
      const configToken =
        typeof cfg.gateway?.auth?.token === "string" ? cfg.gateway.auth.token.trim() : undefined;
      const envToken = env.OPENCLAW_GATEWAY_TOKEN?.trim() || undefined;
      return { token: configToken || envToken };
    });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, "isTTY", {
      value: originalStdinIsTTY,
      configurable: true,
    });
    mockProcessPlatform(originalPlatform);
    savedEnv.restore();
  });

  it("uses authored launcher diagnostics when loaded inspection succeeds", async () => {
    mockProcessPlatform("win32");
    const authored = {
      ...createGatewayCommand(),
      environment: { NODE_OPTIONS: "--max-old-space-size=4096" },
    };
    const loaded = {
      programArguments: [
        authored.programArguments[0],
        "--max-old-space-size=1024",
        ...authored.programArguments.slice(1),
      ],
    };
    mocks.readCommand.mockImplementation(async (_env, options) =>
      options?.requireLoaded ? loaded : authored,
    );
    mocks.buildGatewayInstallPlan.mockResolvedValue(createGatewayInstallPlanFixture());
    mocks.auditGatewayServiceConfig.mockResolvedValue({ ok: true, issues: [] });
    await runRepair();
    expectNoteContaining("service NODE_OPTIONS: --max-old-space-size=4096", "Gateway heap");
    expectNoNoteContaining("--max-old-space-size=1024", "Gateway heap");
    expectNoServiceWrite("writeConfig", "stage", "install");
  });

  it("reports Windows task diagnostics without authorizing repair after failed loaded inspection", async () => {
    mockProcessPlatform("win32");
    const command = {
      ...createGatewayCommand(),
      environment: { NODE_OPTIONS: "--max-old-space-size=4096" },
    };
    mocks.readCommand.mockImplementation(async (_env, options) => {
      if (options?.requireLoaded) {
        throw new Error("private-native-inspection-detail");
      }
      return command;
    });
    const diagnostic = "Scheduled Task Actions.Exec contains an unrecognized setting.";
    mocks.auditGatewayServiceConfig.mockImplementation(async ({ command: inspected }) => ({
      ok: true,
      issues: [],
      ...(inspected
        ? {
            definitionDrift: [
              {
                kind: "unknown-edit",
                key: "Actions.Exec",
                reason: "Duplicate native definition field.",
                message: diagnostic,
              },
            ],
          }
        : {}),
    }));
    const prompter = makeDoctorPrompts();
    prompter.shouldForce = true;
    await runRepair(undefined, {}, prompter);
    expectNoteContaining(diagnostic, "Gateway service definition");
    expectNoteContaining("cannot be safely inspected", "Gateway service config");
    expect(mocks.note.mock.calls.flat().join(" ")).not.toContain(
      "private-native-inspection-detail",
    );
    expect(mocks.buildGatewayInstallPlan).not.toHaveBeenCalled();
    expectNoServiceWrite("writeConfig", "stage", "install");
    expectNoteContaining("service NODE_OPTIONS: --max-old-space-size=4096", "Gateway heap");
  });

  it("reports a host-only timeout without offering service repair", async () => {
    const command = createGatewayCommand("/opt/openclaw/dist/index.js");
    mocks.readCommand.mockResolvedValue(command);
    mocks.buildGatewayInstallPlan.mockResolvedValue(command);
    mocks.auditGatewayServiceConfig.mockResolvedValue(
      createRecommendedServiceAudit(
        "systemd-user-manager-stop-timeout",
        "Host shutdown limits the Gateway drain to 5s",
        { repair: "host" },
      ),
    );
    const prompter = makeDoctorPrompts();
    await runRepair(undefined, {}, prompter);
    expectNoteContaining("Gateway drain to 5s", "Gateway service config");
    expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });
  it("does not offer to rewrite a legacy unit for controllers its user manager lacks", async () => {
    await withTempDir("doctor-legacy-unit-", async (root) => {
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
      const command = createGatewayCommand(path.join(root, "dist/index.js"));
      mocks.readCommand.mockResolvedValue(command);
      mocks.readRuntime.mockResolvedValue({ status: "running" });
      mocks.buildGatewayInstallPlan.mockResolvedValue(command);
      mocks.auditGatewayServiceConfig.mockResolvedValue({
        ...createRecommendedServiceAudit("systemd-exec-delegation", "User manager lacks io", {
          repair: "host",
        }),
        definitionDrift: [
          {
            kind: "outdated",
            key: "Service.Delegate",
            current: null,
            expected: "yes",
            message: "Missing Delegate=yes",
          },
        ],
      });
      const prompter = makeDoctorPrompts();
      await runRepair(undefined, {}, prompter);
      expectNoteContaining("User manager lacks io", "Gateway service config");
      expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
      expect(mocks.install).not.toHaveBeenCalled();
    });
  });

  it("reports pending runtime pin migration without rewriting the service", async () => {
    const command = createGatewayCommand("/opt/openclaw/dist/index.js");
    mocks.readCommand.mockResolvedValue(command);
    mocks.buildGatewayInstallPlan.mockResolvedValue(command);
    mocks.auditGatewayServiceConfig.mockResolvedValue({
      ok: true,
      issues: [],
      runtimeNote: "Runtime pin migration pending; run openclaw doctor.",
    });
    await runRepair();
    expectNoteContaining("Runtime pin migration pending", "Gateway runtime");
    expect(mocks.resolveSystemNodeInfo).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("skips service audit and rewrite for a non-default install identity", async () => {
    mocks.isDefaultInstallIdentity.mockReturnValue(false);
    await runRepair();
    expect(mocks.readCommand).not.toHaveBeenCalled();
    expect(mocks.auditGatewayServiceConfig).not.toHaveBeenCalled();
    expectNoServiceWrite("stage", "install");
    expectNoteContaining(
      "service management skipped: non-default state dir or config path",
      "Gateway",
    );
  });

  it("reports an orphaned unsafe systemd backup without an active service command", async () => {
    mocks.readCommand.mockResolvedValue(null);
    mocks.auditGatewayServiceConfig.mockResolvedValue(
      createRecommendedServiceAudit(
        "systemd-unit-backup-unsafe",
        "Systemd service backup exposes gateway credentials.",
        { detail: "/home/test/.config/systemd/user/openclaw-gateway.service.bak" },
      ),
    );
    await runRepair();
    expect(mocks.auditGatewayServiceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ command: null, platform: process.platform }),
    );
    configNote("Systemd service backup exposes gateway credentials");
    expectNoServiceWrite("stage", "install");
  });

  it("passes exec SecretRef policy into service token resolution", async () => {
    setupGatewayTokenRepairScenario();
    const cfg: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "token",
          token: {
            source: "exec",
            provider: "execmain",
            id: "gateway/token",
          },
        },
      },
    };
    await runRepair(cfg, { allowExecSecretRefs: true });
    expect(mocks.resolveGatewayAuthTokenForService).toHaveBeenCalledWith(cfg, process.env, {
      allowExecSecretRefs: true,
    });
  });

  it("reports failed Bun probes without runtime migration", async () => {
    const command = createGatewayCommand(undefined, "/opt/bun");
    mocks.readCommand.mockResolvedValue(command);
    mocks.buildGatewayInstallPlan.mockResolvedValue(command);
    mocks.auditGatewayServiceConfig.mockResolvedValue({
      ok: false,
      issues: [
        {
          code: "gateway-runtime-probe-failed",
          message: "Gateway service Bun runtime check failed.",
          detail: "/opt/bun (cwd /root): EACCES",
        },
      ],
    });
    const prompter = makeDoctorPrompts();
    await runRepair(undefined, {}, prompter);
    configNote("/opt/bun (cwd /root): EACCES");
    expectNoNoteContaining("unsupported", "Gateway service config");
    expect(mocks.resolveSystemNodeInfo).not.toHaveBeenCalled();
    expect(prompter.confirmRuntimeRepair).toHaveBeenCalledTimes(0);
    expect(mocks.install).toHaveBeenCalledTimes(0);
    for (const [options] of mocks.buildGatewayInstallPlan.mock.calls) {
      expect(options).toEqual(expect.objectContaining({ runtime: "bun", runtimePath: "/opt/bun" }));
    }
  });

  registerDoctorRuntimePinTests({ mocks, runRepair, createRecommendedServiceAudit });

  it("migrates an unsupported Bun Gateway service to supported system Node", async () => {
    const bunPath = "/home/test/.bun/bin/bun";
    const systemNodePath = "/usr/bin/node";
    mocks.readCommand.mockResolvedValue(createGatewayCommand(undefined, bunPath));
    mocks.buildGatewayInstallPlan.mockImplementation(async ({ runtimePath }) => ({
      programArguments: [runtimePath, ...gatewayProgramArguments.slice(1)],
      environment: {},
    }));
    mocks.auditGatewayServiceConfig.mockResolvedValue(
      createRecommendedServiceAudit("gateway-runtime-bun", "Bun runtime is unsupported"),
    );
    mocks.needsNodeRuntimeMigration.mockReturnValue(true);
    mocks.resolveSystemNodeInfo.mockResolvedValue({
      path: systemNodePath,
      version: "24.22.1",
      status: "supported",
    });
    await runRepair();
    expect(mocks.buildGatewayInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: "node", runtimePath: systemNodePath }),
    );
    expect(mocks.install).toHaveBeenCalledWith(
      expect.objectContaining({
        programArguments: [systemNodePath, "/usr/local/bin/openclaw", "gateway", "--port", "18789"],
      }),
    );
  });

  registerDoctorServiceDefaultsTests({
    mocks,
    gatewayProgramArguments,
    runRepair,
    mockProcessPlatform,
    expectNoNoteContaining,
  });

  registerDoctorGatewayTokenRepairTests({ runRepair, setupGatewayTokenRepairScenario });

  it.each([
    [
      "an operator-owned managed key with a different embedded managed key",
      "/usr/local/bin/openclaw",
      { environment: { keys: ["MANAGED_A"] } },
      "gateway-managed-env-embedded",
    ],
    [
      "a file reset with an inline PATH issue",
      "/usr/local/bin/openclaw",
      { environment: { resetFiles: true } },
      "gateway-path-missing",
    ],
  ] as const)(
    "does not attribute unrelated repair issues to %s",
    async (_, entrypoint, overrides, issue) => {
      mockProcessPlatform("linux");
      const embeddedManagedIssue = issue === "gateway-managed-env-embedded";
      const managedDefinition = {
        ...createGatewayCommand(entrypoint),
        environment: embeddedManagedIssue
          ? { MANAGED_B: "embedded-base-value" }
          : { PATH: "/managed/bin" },
      };
      mocks.readCommand.mockResolvedValue({
        ...managedDefinition,
        workingDirectory: undefined,
        environment:
          "environment" in overrides && "keys" in overrides.environment
            ? {
                ...managedDefinition.environment,
                [overrides.environment.keys[0]]: "operator-owned",
              }
            : managedDefinition.environment,
        managedDefinition,
        managedOverrides: overrides,
      });
      mocks.auditGatewayServiceConfig.mockResolvedValue(
        createRecommendedServiceAudit(issue, "repair", {
          environmentKeys: embeddedManagedIssue ? ["MANAGED_B"] : undefined,
        }),
      );
      mocks.buildGatewayInstallPlan.mockResolvedValue({
        ...createGatewayCommand(entrypoint),
        ...(embeddedManagedIssue
          ? { environment: { OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "MANAGED_A,MANAGED_B" } }
          : {}),
        environmentValueSources: {
          PATH: "inline",
          OPENCLAW_GATEWAY_TOKEN: "inline",
        },
      });
      await runRepair({ gateway: { auth: { token: "configured-token" } } });
      expectNoNoteContaining("operator-owned systemd drop-in", "Gateway service config");
      expect(mocks.install).toHaveBeenCalledTimes(1);
    },
  );

  it("skips entrypoint rewrites for an active systemd unit", async () => {
    mockProcessPlatform("linux");
    mocks.readCommand.mockResolvedValue({
      ...createGatewayCommand("/opt/old-openclaw/dist/index.js"),
      sourcePath: "/etc/systemd/system/custom-gateway.service",
      managedDefinition: createGatewayCommand("/opt/new-openclaw/dist/index.js"),
    });
    mocks.auditGatewayServiceConfig.mockResolvedValue({ ok: true, issues: [] });
    mocks.buildGatewayInstallPlan.mockResolvedValue({
      ...createGatewayCommand("/opt/new-openclaw/dist/index.js"),
      workingDirectory: "/tmp",
    });
    mocks.isSystemdUnitActive.mockResolvedValue(ok(true));
    await runRepair();
    expect(mocks.isSystemdUnitActive).toHaveBeenCalledWith(
      process.env,
      "custom-gateway.service",
      "system",
    );
    configNote("skipped command/entrypoint rewrites");
    expectNoServiceWrite("install", "stage");
  });

  it("keeps a running service's retained Node split visible without promising doctor will move it", async () => {
    mockProcessPlatform("linux");
    const entrypoint =
      "/home/example/.nvm/versions/node/v24.16.0/lib/node_modules/openclaw/dist/index.js";
    const nodePath = "/home/example/.nvm/versions/node/v24.22.1/bin/node";
    mocks.readCommand.mockResolvedValue({
      ...createGatewayCommand(entrypoint, nodePath),
      sourcePath: "/home/example/.config/systemd/user/openclaw-gateway.service",
    });
    mocks.auditGatewayServiceConfig.mockResolvedValue(
      createRecommendedServiceAudit(
        "gateway-node-prefix-skew",
        "Gateway Node v24.22.1 (/home/example/.nvm/versions/node/v24.22.1) does not own this install (v24.16.0 at /home/example/.nvm/versions/node/v24.16.0). Removing the install's Node version stops the gateway before OpenClaw can start.",
      ),
    );
    mocks.buildGatewayInstallPlan.mockResolvedValue({
      ...createGatewayCommand(entrypoint, nodePath),
      workingDirectory: "/tmp",
    });
    mocks.isSystemdUnitActive.mockResolvedValue(ok(true));
    await runRepair();
    configNote("does not own this install");
    configNote("Doctor keeps this supported Node");
    configNote(
      "openclaw gateway install --runtime-path /home/example/.nvm/versions/node/v24.16.0/bin/node --force",
    );
    expectNoNoteContaining("doctor --fix` to point", "Gateway service config");
    expectNoServiceWrite("install", "stage");
  });

  it.each([true, false])(
    "keeps symlinked package identity in Doctor advice (active=%s)",
    async (active) => {
      mockProcessPlatform("linux");
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      fsMocks.realpath.mockImplementation(actualFs.realpath);
      await withTempDir("openclaw-doctor-node-symlink-", async (root) => {
        const nodePath = path.join(root, ".nvm/versions/node/v24.22.1/bin/node");
        const linkedEntry = path.join(
          root,
          ".nvm/versions/node/v24.22.1/lib/node_modules/openclaw/dist/index.js",
        );
        const realEntry = path.join(
          root,
          ".nvm/versions/node/v24.16.0/lib/node_modules/openclaw/dist/index.js",
        );
        for (const file of [nodePath, realEntry]) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, "");
        }
        await fs.mkdir(path.dirname(linkedEntry), { recursive: true });
        await fs.symlink(realEntry, linkedEntry);
        const command = {
          ...createGatewayCommand(linkedEntry, nodePath),
          sourcePath: path.join(root, ".config/systemd/user/openclaw-gateway.service"),
        };
        mocks.readCommand.mockResolvedValue(command);
        mocks.buildGatewayInstallPlan.mockResolvedValue(command);
        mocks.auditGatewayServiceConfig.mockResolvedValue(
          createRecommendedServiceAudit(
            "gateway-node-prefix-skew",
            "Gateway Node versions are split.",
          ),
        );
        mocks.isSystemdUnitActive.mockResolvedValue(ok(active));
        await runRepair();
        const title = active ? "Gateway service config" : "Gateway service repair preview";
        expectNoteContaining("gateway install --runtime-path", title);
        expectNoteContaining(
          `${root.replaceAll("\\", "/")}/.nvm/versions/node/v24.16.0/bin/node`,
          title,
        );
      });
    },
  );

  it("points a running service at doctor when the plan selects the install Node", async () => {
    mockProcessPlatform("linux");
    const entrypoint =
      "/home/example/.nvm/versions/node/v24.16.0/lib/node_modules/openclaw/dist/index.js";
    const serviceNode = "/home/example/.nvm/versions/node/v24.22.1/bin/node";
    const installNode = "/home/example/.nvm/versions/node/v24.16.0/bin/node";
    mocks.readCommand.mockResolvedValue({
      ...createGatewayCommand(entrypoint, serviceNode),
      sourcePath: "/home/example/.config/systemd/user/openclaw-gateway.service",
    });
    mocks.auditGatewayServiceConfig.mockResolvedValue(
      createRecommendedServiceAudit(
        "gateway-node-prefix-skew",
        "Gateway Node versions are split across nvm directories.",
      ),
    );
    mocks.buildGatewayInstallPlan.mockResolvedValue({
      ...createGatewayCommand(entrypoint, installNode),
      workingDirectory: "/tmp",
    });
    mocks.isSystemdUnitActive.mockResolvedValue(ok(true));
    await runRepair();
    configNote("openclaw doctor --fix");
    configNote(installNode);
    expectNoNoteContaining("reinstalls that Node", "Gateway service config");
    expectNoServiceWrite("install", "stage");
  });

  it.each([
    {
      name: "retained supported Node",
      pin: undefined,
      nodePath: "/home/example/.nvm/versions/node/v24.22.1/bin/node",
      remains: "Doctor keeps this supported Node",
    },
    {
      name: "explicit runtime pin",
      pin: "/home/example/.nvm/versions/node/v24.22.1/bin/node",
      nodePath: "/home/example/.nvm/versions/node/v24.22.1/bin/node",
      remains: "explicit runtime pin",
    },
  ])(
    "reinstalls a stopped service on the $name and says the split remains",
    async ({ pin, nodePath, remains }) => {
      mockProcessPlatform("linux");
      const entrypoint =
        "/home/example/.nvm/versions/node/v24.16.0/lib/node_modules/openclaw/dist/index.js";
      if (pin) {
        pinSnapshotMock.mockReturnValue({
          revision: "prior",
          stored: true,
          pin: { runtime: "node", path: pin },
        });
      }
      const command = {
        ...createGatewayCommand(entrypoint, nodePath),
        sourcePath: "/home/example/.config/systemd/user/openclaw-gateway.service",
      };
      mocks.readCommand.mockResolvedValue(command);
      mocks.auditGatewayServiceConfig.mockResolvedValue(
        createRecommendedServiceAudit(
          "gateway-node-prefix-skew",
          "Gateway Node versions are split across nvm directories.",
        ),
      );
      mocks.buildGatewayInstallPlan.mockResolvedValue({
        ...createGatewayCommand(entrypoint, nodePath),
        workingDirectory: "/tmp",
      });
      mocks.isSystemdUnitActive.mockResolvedValue(ok(false));
      await runRepair();
      expectNoteContaining(remains, "Gateway service repair preview");
      expectNoteContaining(
        "openclaw gateway install --runtime-path /home/example/.nvm/versions/node/v24.16.0/bin/node --force",
        "Gateway service repair preview",
      );
      expect(mocks.install).toHaveBeenCalledWith(
        expect.objectContaining({
          programArguments: [nodePath, entrypoint, "gateway", "--port", "18789"],
        }),
      );
    },
  );

  it.each([
    ["command", { launcher: "command" as const }, "gateway-port-mismatch"],
    ["directory", { launcher: "working-directory" as const }, "gateway-entrypoint-mismatch"],
    ["environment", { environment: { keys: ["tavily_api_key"] } }, "gateway-managed-env-embedded"],
    ["lowercase proxy", { environment: { keys: ["https_proxy"] } }, "gateway-proxy-env-embedded"],
    ["file-backed token reset", { environment: { resetFiles: true } }, "gateway-token-mismatch"],
    ["future inline PATH reset", { environment: { resetInline: true } }, "gateway-path-missing"],
  ])(
    "does not rewrite a stopped service controlled by a %s drop-in",
    async (_, overrides, issue) => {
      mockProcessPlatform("linux");
      const fileReset = "environment" in overrides && "resetFiles" in overrides.environment;
      const managedDefinition = {
        ...createGatewayCommand("/usr/local/bin/openclaw"),
        environment: { TAVILY_API_KEY: "same-value", https_proxy: "http://proxy.local" },
      };
      mocks.readCommand.mockResolvedValue({
        ...managedDefinition,
        sourcePath: "/home/test/.config/systemd/user/custom-gateway.service",
        managedDefinition,
        managedOverrides: overrides,
      });
      mocks.auditGatewayServiceConfig.mockResolvedValue(
        createRecommendedServiceAudit(issue, "repair", {
          environmentKeys:
            issue === "gateway-proxy-env-embedded" ? ["https_proxy"] : ["TAVILY_API_KEY"],
        }),
      );
      mocks.buildGatewayInstallPlan.mockResolvedValue({
        ...managedDefinition,
        environment: {
          PATH: "/usr/bin",
          OPENCLAW_GATEWAY_TOKEN: "future-managed-token",
          OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "TAVILY_API_KEY",
        },
        environmentValueSources: {
          PATH: "inline",
          OPENCLAW_GATEWAY_TOKEN: fileReset ? "file" : "inline",
          tavily_api_key: fileReset ? "file" : "inline",
        },
      });
      await runRepair();
      configNote("operator-owned systemd drop-in");
      configNote("systemctl --user cat custom-gateway.service");
      expectNoServiceWrite("writeConfig", "install", "stage");
    },
  );

  it("leaves service metadata unchanged when the activity query fails alongside command drift", async () => {
    mockProcessPlatform("linux");
    mocks.readCommand.mockResolvedValue({
      programArguments: ["/usr/bin/openclaw", "run"],
      environment: {},
      sourcePath: "/home/test/.config/systemd/user/openclaw-gateway.service",
    });
    mocks.auditGatewayServiceConfig.mockResolvedValue({
      ok: false,
      issues: [
        {
          code: "gateway-command-missing",
          message: "Service command does not include the gateway subcommand",
          level: "aggressive",
        },
        {
          code: "gateway-port-mismatch",
          message: "Gateway service port does not match current gateway config.",
          detail: "18789 -> 18888",
          level: "recommended",
        },
      ],
    });
    mocks.buildGatewayInstallPlan.mockResolvedValue(createGatewayInstallPlanFixture());
    mocks.isSystemdUnitActive.mockResolvedValue(err("Failed to connect to bus: Permission denied"));
    await runRepair({ gateway: { port: 18888 } });
    configNote("Gateway service port does not match current gateway config.");
    configNote("supervisor metadata unchanged");
    configNote("Service command does not include");
    configNote("Failed to connect to bus: Permission denied");
    configNote("systemctl --user status openclaw-gateway.service");
    expectNoNoteContaining("is running;", "Gateway service config");
    expectNoServiceWrite("writeConfig", "install", "stage");
  });

  it("skips entrypoint rewrite in non-interactive fix mode", async () => {
    setupGatewayEntrypointRepairScenario(
      "/Users/test/Library/npm/node_modules/openclaw/dist/entry.js",
      "/Users/test/Library/npm/node_modules/openclaw/dist/index.js",
    );

    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    delete process.env.OPENCLAW_UPDATE_IN_PROGRESS;
    await maybeRepairGatewayServiceConfig(
      { gateway: {} },
      "local",
      makeDoctorIo(),
      createDoctorPrompter({
        runtime: makeDoctorIo(),
        options: { repair: true, nonInteractive: true },
      }),
      { writeConfig: mocks.writeConfig },
    );
    configNote("Gateway service entrypoint does not match the current install.");
    configNote("openclaw gateway install --force");
    expectNoServiceWrite("stage", "install");
  });

  it("does not persist EnvironmentFile-backed service tokens into config", async () => {
    mocks.readCommand.mockResolvedValue({
      programArguments: gatewayProgramArguments,
      environment: { OPENCLAW_GATEWAY_TOKEN: "env-file-token" },
      environmentValueSources: { OPENCLAW_GATEWAY_TOKEN: "file" },
    });
    mocks.auditGatewayServiceConfig.mockResolvedValue({ ok: false, issues: [] });
    mocks.buildGatewayInstallPlan.mockResolvedValue(createGatewayInstallPlanFixture());
    mocks.install.mockResolvedValue(undefined);
    const cfg: OpenClawConfig = { gateway: {} };
    await runRepair(cfg);
    expectNoServiceWrite("writeConfig", "stage");
    expect(mocks.buildGatewayInstallPlan).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ config: cfg }),
    );
  });

  it("reports service config drift but skips repair when externally managed", async () => {
    await withEnvAsync({ OPENCLAW_SERVICE_REPAIR_POLICY: "external" }, async () => {
      setupGatewayEntrypointRepairScenario(
        "/Users/test/Library/npm/node_modules/openclaw/dist/entry.js",
        "/Users/test/Library/npm/node_modules/openclaw/dist/index.js",
      );
      const prompter = makeDoctorPrompts();
      await runRepair(undefined, {}, prompter);
      expect(mocks.auditGatewayServiceConfig).toHaveBeenCalledOnce();
      configNote("Gateway service entrypoint does not match the current install.");
      expect(mocks.note).toHaveBeenCalledWith(
        formatServiceRepairDeferredNote("external"),
        "Gateway service config",
      );
      expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
      expect(mocks.writeConfig).not.toHaveBeenCalled();
      expectNoServiceWrite("stage", "install");
    });
  });

  it("warns when the gateway service entrypoint resolves to a source checkout", async () => {
    await withSourceCheckout(async (entrypoint) => {
      mocks.readCommand.mockResolvedValue(createGatewayCommand(entrypoint));
      mocks.auditGatewayServiceConfig.mockResolvedValue({ ok: true, issues: [] });
      mocks.buildGatewayInstallPlan.mockResolvedValue(createGatewayCommand(entrypoint));
      await runRepair();
      configNote("resolves to a source checkout");
      configNote(
        "Run `openclaw gateway install --force` from the intended package install to replace the gateway service definition.",
      );
      expectNoNoteContaining("openclaw doctor --fix", "Gateway service config");
      expect(mocks.install).not.toHaveBeenCalled();
    });
  });

  it.each(["standalone", "with-systemd-policy", "with-nonmatching-unset-dropin"] as const)(
    "repairs missing MALLOC_ARENA_MAX in doctor --fix --non-interactive (%s)",
    async (scenario) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      await withTempDir("openclaw-doctor-malloc-fix-", async (tmp) => {
        const pkgRoot = path.join(tmp, "pkg");
        const stateDir = path.join(tmp, "state");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway.service");
        const dropInPath = `${unitPath}.d/override.conf`;
        const dropInContent = "[Service]\nUnsetEnvironment=MALLOC_ARENA_MAX=8\n";
        await fs.mkdir(path.join(pkgRoot, "dist"), { recursive: true });
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(pkgRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
        );
        const entrypoint = path.join(pkgRoot, "dist/index.js");
        await fs.writeFile(entrypoint, "export {};\n");
        await fs.writeFile(unitPath, "[Service]\nExecStart=/usr/bin/node gateway\n");
        if (scenario === "with-nonmatching-unset-dropin") {
          await fs.mkdir(path.dirname(dropInPath), { recursive: true });
          await fs.writeFile(dropInPath, dropInContent);
        }
        const baseCommand = createGatewayCommand(entrypoint);
        const command = {
          ...baseCommand,
          sourcePath: unitPath,
          definitionPaths:
            scenario === "with-nonmatching-unset-dropin" ? [unitPath, dropInPath] : [unitPath],
          ...(scenario === "with-nonmatching-unset-dropin"
            ? {
                managedDefinition: baseCommand,
                managedOverrides: {
                  environment: {
                    keys: ["MALLOC_ARENA_MAX"],
                    unsetOnlyKeys: ["MALLOC_ARENA_MAX"],
                  },
                },
                mallocArenaMaxUnset: ["8"],
              }
            : {}),
        };
        const plan = {
          ...createGatewayCommand(entrypoint),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: false,
          issues: [
            {
              code: "gateway-malloc-arena-max-missing",
              message:
                "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); run `openclaw gateway install --force` or set it in the service environment.",
              environmentKeys: ["MALLOC_ARENA_MAX"],
              level: "recommended",
            },
            ...(scenario === "with-systemd-policy"
              ? [
                  {
                    code: "systemd-kill-mode-control-group",
                    message: "KillMode=mixed is required",
                    level: "recommended" as const,
                  },
                ]
              : []),
          ],
          definitionDrift: [
            {
              kind: "outdated",
              key: "Environment.MALLOC_ARENA_MAX",
              current: null,
              expected: "2",
              sourcePath: unitPath,
              message: "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
            },
            ...(scenario === "with-systemd-policy"
              ? [
                  {
                    kind: "outdated" as const,
                    key: "Service.KillMode",
                    current: "control-group",
                    expected: "mixed",
                    sourcePath: unitPath,
                    message: "Systemd Service.KillMode differs from the installer value mixed.",
                  },
                ]
              : []),
          ],
        });

        const runtime = makeDoctorIo();
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig(
              { gateway: {} },
              "local",
              runtime,
              createDoctorPrompter({
                runtime,
                options: { repair: true, nonInteractive: true },
              }),
              { writeConfig: mocks.writeConfig },
            );
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        expectNoteContaining("MALLOC_ARENA_MAX: not set -> 2", "Gateway service repair preview");
        expect(mocks.install).toHaveBeenCalledWith(
          expect.objectContaining({
            environment: expect.objectContaining({ MALLOC_ARENA_MAX: "2" }),
          }),
        );
        if (scenario === "with-nonmatching-unset-dropin") {
          await expect(fs.readFile(dropInPath, "utf8")).resolves.toBe(dropInContent);
        }
      });
    },
  );

  it.each([
    {
      layout: "source-checkout" as const,
      profile: undefined,
      mode: "doctor --non-interactive (source checkout, default profile)",
      options: { nonInteractive: true },
      isTTY: false,
      withHostIssue: false,
    },
    {
      layout: "source-checkout" as const,
      profile: undefined,
      mode: "doctor --fix --non-interactive (source checkout, default profile)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withHostIssue: false,
    },
    {
      layout: "source-checkout" as const,
      profile: undefined,
      mode: "interactive doctor --fix (source checkout, default profile)",
      options: { repair: true },
      isTTY: true,
      withHostIssue: false,
    },
    {
      layout: "source-checkout" as const,
      profile: "gitproof",
      mode: "interactive doctor --fix (source checkout, --profile gitproof)",
      options: { repair: true },
      isTTY: true,
      withHostIssue: false,
    },
    {
      layout: "git-release-launcher" as const,
      profile: undefined,
      mode: "interactive doctor (git release launcher, default profile)",
      options: {},
      isTTY: true,
      withHostIssue: false,
    },
    {
      layout: "git-release-launcher" as const,
      profile: "gitproof",
      mode: "doctor --fix --non-interactive (git release launcher, --profile gitproof)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withHostIssue: false,
    },
    {
      layout: "git-release-launcher" as const,
      profile: "gitproof",
      mode: "interactive doctor --fix (git release launcher, --profile gitproof)",
      options: { repair: true },
      isTTY: true,
      withHostIssue: false,
    },
    {
      layout: "git-release-launcher" as const,
      profile: "gitproof",
      mode: "interactive doctor --fix with host-only finding (git release launcher, --profile gitproof)",
      options: { repair: true },
      isTTY: true,
      withHostIssue: true,
    },
  ])(
    "keeps missing MALLOC_ARENA_MAX advisory with profile-aware install hint and no reinstall prompt in $mode",
    async ({ layout, profile, options, isTTY, withHostIssue }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      fsMocks.realpath.mockImplementation(actualFs.realpath);
      await withTempDir("openclaw-doctor-malloc-source-", async (tmp) => {
        const stateDir = path.join(tmp, "state");
        const unitName = profile
          ? `openclaw-gateway-${profile}.service`
          : "openclaw-gateway.service";
        const unitPath = path.join(tmp, ".config/systemd/user", unitName);
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });

        let entrypoint: string;
        if (layout === "git-release-launcher") {
          const gitPrefix = path.join(stateDir, "git-install");
          const releaseRoot = path.join(gitPrefix, "releases", "git-r1", "openclaw");
          for (const directory of [".git", "src", "extensions", "dist"]) {
            await fs.mkdir(path.join(releaseRoot, directory), { recursive: true });
          }
          await fs.writeFile(
            path.join(releaseRoot, "package.json"),
            JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
            "utf8",
          );
          await fs.writeFile(path.join(releaseRoot, "dist", "index.js"), "export {};\n", "utf8");
          await fs.symlink(
            path.join("releases", "git-r1", "openclaw"),
            path.join(gitPrefix, "openclaw"),
          );
          entrypoint = path.join(gitPrefix, "openclaw-launcher.mjs");
          await fs.writeFile(entrypoint, "// git release launcher\n", "utf8");
        } else {
          const checkoutRoot = path.join(tmp, "checkout");
          for (const directory of [".git", "src", "extensions", "dist"]) {
            await fs.mkdir(path.join(checkoutRoot, directory), { recursive: true });
          }
          await fs.writeFile(
            path.join(checkoutRoot, "package.json"),
            JSON.stringify({ name: "openclaw", version: "0.0.0-test" }),
            "utf8",
          );
          entrypoint = path.join(checkoutRoot, "dist", "index.js");
          await fs.writeFile(entrypoint, "export {};\n", "utf8");
        }

        const originalUnit = `[Service]\nExecStart=/usr/bin/node ${entrypoint} gateway --port 18789\n`;
        await fs.writeFile(unitPath, originalUnit, "utf8");

        const expectedInstallCmd = profile
          ? `openclaw --profile ${profile} gateway install --force`
          : "openclaw gateway install --force";
        const command = {
          ...createGatewayCommand(entrypoint),
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        };
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue({
          ...command,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
        });
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: false,
          issues: [
            {
              code: "gateway-malloc-arena-max-missing",
              message: `Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); run \`${expectedInstallCmd}\` or set it in the service environment.`,
              environmentKeys: ["MALLOC_ARENA_MAX"],
              level: "recommended",
            },
            ...(withHostIssue
              ? [
                  {
                    code: "systemd-user-manager-stop-timeout",
                    message: "Host shutdown limits Gateway drain",
                    level: "recommended" as const,
                    repair: "host" as const,
                  },
                ]
              : []),
          ],
          definitionDrift: [
            {
              kind: "outdated",
              key: "Environment.MALLOC_ARENA_MAX",
              current: null,
              expected: "2",
              sourcePath: unitPath,
              message: "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
            },
          ],
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair").mockResolvedValue(true);
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: profile,
            OPENCLAW_CONTAINER_HINT: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", runtime, prompter, {
              writeConfig: mocks.writeConfig,
            });
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        configNote("resolves to a source checkout");
        configNote("MALLOC_ARENA_MAX");
        configNote(`\`${expectedInstallCmd}\``);
        expectNoNoteContaining("openclaw doctor --fix", "Gateway service config");
        expectNoNoteContaining("MALLOC_ARENA_MAX: not set ->", "Gateway service repair preview");
        expect(confirmSpy).not.toHaveBeenCalled();
        expectNoServiceWrite("stage", "install");
        await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(originalUnit);
      });
    },
  );

  it.each([
    {
      mode: "doctor --fix --non-interactive (Git release launcher, KillMode + missing allocator)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      extraEnv: {} as Record<string, string>,
      extraIssue: {
        code: "systemd-kill-mode-control-group",
        message: "KillMode=mixed is required",
        level: "recommended" as const,
      },
      extraDrift: [
        {
          kind: "outdated" as const,
          key: "Service.KillMode",
          current: "control-group",
          expected: "mixed",
          message: "Systemd Service.KillMode differs from the installer value mixed.",
        },
      ],
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "interactive doctor --fix declining (Git release launcher, KillMode + missing allocator)",
      options: { repair: true },
      isTTY: true,
      extraEnv: {} as Record<string, string>,
      extraIssue: {
        code: "systemd-kill-mode-control-group",
        message: "KillMode=mixed is required",
        level: "recommended" as const,
      },
      extraDrift: [
        {
          kind: "outdated" as const,
          key: "Service.KillMode",
          current: "control-group",
          expected: "mixed",
          message: "Systemd Service.KillMode differs from the installer value mixed.",
        },
      ],
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "interactive doctor --fix accepting (Git release launcher, KillMode + missing allocator)",
      options: { repair: true },
      isTTY: true,
      extraEnv: {} as Record<string, string>,
      extraIssue: {
        code: "systemd-kill-mode-control-group",
        message: "KillMode=mixed is required",
        level: "recommended" as const,
      },
      extraDrift: [
        {
          kind: "outdated" as const,
          key: "Service.KillMode",
          current: "control-group",
          expected: "mixed",
          message: "Systemd Service.KillMode differs from the installer value mixed.",
        },
      ],
      acceptInteractivePrompt: true,
      expectInstall: true,
    },
    {
      mode: "interactive doctor --fix accepting (Git release launcher, inline token + missing allocator)",
      options: { repair: true },
      isTTY: true,
      extraEnv: { OPENCLAW_GATEWAY_TOKEN: "configured-gateway-token" } as Record<string, string>,
      extraIssue: {
        code: "gateway-token-embedded",
        message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
        level: "recommended" as const,
      },
      extraDrift: [],
      acceptInteractivePrompt: true,
      expectInstall: true,
    },
  ])(
    "preserves interactive confirmation and preview consistency for unrelated drift on source installs in $mode",
    async ({
      options,
      isTTY,
      extraEnv,
      extraIssue,
      extraDrift,
      acceptInteractivePrompt,
      expectInstall,
    }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      fsMocks.realpath.mockImplementation(actualFs.realpath);
      await withTempDir("openclaw-doctor-malloc-source-combined-", async (tmp) => {
        const stateDir = path.join(tmp, "state");
        const gitPrefix = path.join(stateDir, "git-install");
        const releaseRoot = path.join(gitPrefix, "releases", "git-r1", "openclaw");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway-gitproof.service");
        for (const directory of [".git", "src", "extensions", "dist"]) {
          await fs.mkdir(path.join(releaseRoot, directory), { recursive: true });
        }
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(releaseRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
          "utf8",
        );
        await fs.writeFile(path.join(releaseRoot, "dist", "index.js"), "export {};\n", "utf8");
        await fs.symlink(
          path.join("releases", "git-r1", "openclaw"),
          path.join(gitPrefix, "openclaw"),
        );
        const launcher = path.join(gitPrefix, "openclaw-launcher.mjs");
        await fs.writeFile(launcher, "// git release launcher\n", "utf8");
        const originalUnit = `[Service]\nExecStart=/usr/bin/node ${launcher} gateway --port 18789\n`;
        await fs.writeFile(unitPath, originalUnit, "utf8");

        const command = {
          ...createGatewayCommand(launcher),
          environment: { PATH: "/usr/bin:/bin", ...extraEnv },
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        };
        const plan = {
          ...createGatewayCommand(launcher),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: false,
          issues: [
            extraIssue,
            {
              code: "gateway-malloc-arena-max-missing",
              message:
                "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); run `openclaw --profile gitproof gateway install --force` or set it in the service environment.",
              environmentKeys: ["MALLOC_ARENA_MAX"],
              level: "recommended",
            },
          ],
          definitionDrift: [
            ...extraDrift.map((entry) => ({ ...entry, sourcePath: unitPath })),
            {
              kind: "outdated",
              key: "Environment.MALLOC_ARENA_MAX",
              current: null,
              expected: "2",
              sourcePath: unitPath,
              message: "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
            },
          ],
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair");
        if (isTTY) {
          confirmSpy.mockResolvedValue(acceptInteractivePrompt);
        }
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: "gitproof",
            OPENCLAW_CONTAINER_HINT: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig(
              { gateway: { auth: { mode: "token", token: "configured-gateway-token" } } },
              "local",
              runtime,
              prompter,
              { writeConfig: mocks.writeConfig },
            );
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        expectNoteContaining("MALLOC_ARENA_MAX: not set -> 2", "Gateway service repair preview");
        expectNoteContaining(
          "retains a source-checkout entrypoint",
          "Gateway service repair preview",
        );
        expect(confirmSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Apply the gateway service repair shown above now?",
            initialValue: true,
            requiresInteractiveConfirmation: true,
          }),
        );
        if (expectInstall) {
          expect(mocks.install).toHaveBeenCalledTimes(1);
          const installArgs = mocks.install.mock.calls[0]?.[0];
          expect(installArgs?.definitionTransaction).toBeUndefined();
          expect(installArgs?.environment).toEqual({
            PATH: "/usr/bin:/bin",
            MALLOC_ARENA_MAX: "2",
          });
          for (const removedKey of Object.keys(extraEnv)) {
            expect(Object.hasOwn(installArgs?.environment ?? {}, removedKey)).toBe(false);
          }
        } else {
          expectNoServiceWrite("stage", "install");
          await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(originalUnit);
        }
      });
    },
  );

  it.each([
    {
      mode: "doctor --non-interactive (clean unit)",
      options: { nonInteractive: true },
      isTTY: false,
      withKillMode: false,
      withUnknownDropIn: false,
      expectInstall: false,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "doctor --fix --non-interactive (clean unit)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withKillMode: false,
      withUnknownDropIn: false,
      expectInstall: false,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "interactive doctor --fix (clean unit)",
      options: { repair: true },
      isTTY: true,
      withKillMode: false,
      withUnknownDropIn: false,
      expectInstall: false,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "doctor --non-interactive with KillMode drift",
      options: { nonInteractive: true },
      isTTY: false,
      withKillMode: true,
      withUnknownDropIn: false,
      expectInstall: false,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "doctor --fix --non-interactive with KillMode drift (unattended #151691)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withKillMode: true,
      withUnknownDropIn: false,
      expectInstall: true,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "interactive doctor --fix with KillMode drift",
      options: { repair: true },
      isTTY: true,
      withKillMode: true,
      withUnknownDropIn: false,
      expectInstall: true,
      acceptInteractivePrompt: false,
      withVerificationNote: true,
    },
    {
      mode: "interactive doctor --fix accepting general repair prompt (KillMode + drop-in unknown-edit)",
      options: { repair: true },
      isTTY: true,
      withKillMode: true,
      withUnknownDropIn: true,
      expectInstall: true,
      acceptInteractivePrompt: true,
      withVerificationNote: true,
    },
    {
      mode: "interactive doctor accepting KillMode repair prompt",
      options: {},
      isTTY: true,
      withKillMode: true,
      withUnknownDropIn: false,
      expectInstall: true,
      acceptInteractivePrompt: true,
      withVerificationNote: true,
    },
    {
      mode: "doctor --fix --non-interactive with KillMode drift and inherited MALLOC_ARENA_MAX",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withKillMode: true,
      withUnknownDropIn: false,
      expectInstall: true,
      acceptInteractivePrompt: false,
      withVerificationNote: false,
    },
  ])(
    "preserves unverified or inherited MALLOC_ARENA_MAX in $mode",
    async ({
      options,
      isTTY,
      withKillMode,
      withUnknownDropIn,
      expectInstall,
      acceptInteractivePrompt,
      withVerificationNote,
    }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      await withTempDir("openclaw-doctor-malloc-unverified-", async (tmp) => {
        const pkgRoot = path.join(tmp, "pkg");
        const stateDir = path.join(tmp, "state");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway.service");
        const dropInPath = `${unitPath}.d/override.conf`;
        await fs.mkdir(path.join(pkgRoot, "dist"), { recursive: true });
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(pkgRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
        );
        const entrypoint = path.join(pkgRoot, "dist/index.js");
        await fs.writeFile(entrypoint, "export {};\n");
        await fs.writeFile(unitPath, "[Service]\nExecStart=/usr/bin/node gateway\n");
        if (withUnknownDropIn) {
          await fs.mkdir(path.dirname(dropInPath), { recursive: true });
          await fs.writeFile(dropInPath, "[Service]\nUnsetEnvironment=MALLOC_ARENA_MAX=6\n");
        }

        const command = {
          ...createGatewayCommand(entrypoint),
          sourcePath: unitPath,
          definitionPaths: withUnknownDropIn ? [unitPath, dropInPath] : [unitPath],
        };
        const plan = {
          ...createGatewayCommand(entrypoint),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        const diagnostic =
          "Could not verify whether the systemd user manager inherits MALLOC_ARENA_MAX; the allocator check is incomplete, so Doctor will leave MALLOC_ARENA_MAX unchanged. Inspect the user manager environment or verify the running Gateway's MALLOC_ARENA_MAX setting before retrying.";
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: !withKillMode,
          issues: withKillMode
            ? [
                {
                  code: "systemd-kill-mode-control-group",
                  message: "KillMode=mixed is required",
                  level: "recommended",
                },
              ]
            : [],
          ...(withKillMode
            ? {
                definitionDrift: [
                  {
                    kind: "outdated" as const,
                    key: "Service.KillMode",
                    current: "control-group",
                    expected: "mixed",
                    sourcePath: unitPath,
                    message: "Systemd Service.KillMode differs from the installer value mixed.",
                  },
                  ...(withUnknownDropIn
                    ? [
                        {
                          kind: "unknown-edit" as const,
                          key: "Service.UnsetEnvironment",
                          sourcePath: dropInPath,
                          reason: "Operator drop-in overrides installer policy.",
                          message: "Custom systemd Service.UnsetEnvironment; not changed.",
                        },
                      ]
                    : []),
                ],
              }
            : {}),
          ...(withVerificationNote ? { definitionNotes: [diagnostic] } : {}),
          preserveMissingMallocArenaMax: true,
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair");
        if (acceptInteractivePrompt) {
          confirmSpy.mockResolvedValue(true);
        }
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", runtime, prompter, {
              writeConfig: mocks.writeConfig,
            });
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        if (withVerificationNote) {
          expectNoteContaining(diagnostic, "Gateway service definition");
        } else {
          expectNoNoteContaining("Could not verify", "Gateway service definition");
        }
        expectNoNoteContaining("MALLOC_ARENA_MAX: not set ->", "Gateway service repair preview");
        if (withUnknownDropIn) {
          expect(confirmSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              message: "Apply the gateway service repair shown above now?",
              initialValue: true,
              requiresInteractiveConfirmation: true,
            }),
          );
        }
        if (!withKillMode) {
          expect(confirmSpy).not.toHaveBeenCalled();
        }
        if (expectInstall) {
          expect(mocks.install).toHaveBeenCalledTimes(1);
          const installArgs = mocks.install.mock.calls[0]?.[0];
          expect(installArgs?.environment).toEqual({ PATH: "/usr/bin:/bin" });
          expect(Object.hasOwn(installArgs?.environment ?? {}, "MALLOC_ARENA_MAX")).toBe(false);
          expect(installArgs?.environmentValueSources).toEqual({ PATH: "inline" });
        } else {
          expectNoServiceWrite("stage", "install");
        }
      });
    },
  );

  it.each([
    {
      mode: "doctor --non-interactive (diagnostic-only custom MemoryMax=1G)",
      options: { nonInteractive: true },
      isTTY: false,
      withBlockedIssue: false,
    },
    {
      mode: "doctor --fix --non-interactive (diagnostic-only custom MemoryMax=1G)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      withBlockedIssue: false,
    },
    {
      mode: "interactive doctor (diagnostic-only custom MemoryMax=1G)",
      options: {},
      isTTY: true,
      withBlockedIssue: false,
    },
    {
      mode: "interactive doctor --fix (diagnostic-only custom MemoryMax=1G)",
      options: { repair: true },
      isTTY: true,
      withBlockedIssue: false,
    },
    {
      mode: "interactive doctor --fix (defense-in-depth blocked allocator issue with MemoryMax=1G)",
      options: { repair: true },
      isTTY: true,
      withBlockedIssue: true,
    },
  ])(
    "keeps custom MemoryMax=1G intact without prompting for allocator-only repair in $mode",
    async ({ options, isTTY, withBlockedIssue }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      await withTempDir("openclaw-doctor-malloc-custom-unit-", async (tmp) => {
        const pkgRoot = path.join(tmp, "pkg");
        const stateDir = path.join(tmp, "state");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway.service");
        const originalUnit = "[Service]\nExecStart=/usr/bin/node gateway\nMemoryMax=1G\n";
        await fs.mkdir(path.join(pkgRoot, "dist"), { recursive: true });
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(pkgRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
        );
        const entrypoint = path.join(pkgRoot, "dist/index.js");
        await fs.writeFile(entrypoint, "export {};\n");
        await fs.writeFile(unitPath, originalUnit);

        const command = {
          ...createGatewayCommand(entrypoint),
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        };
        const plan = {
          ...createGatewayCommand(entrypoint),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        const customAllocatorNote =
          "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); Doctor will leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present. Set MALLOC_ARENA_MAX=2 in the service environment or a systemd drop-in, or run `openclaw gateway install --force` to replace the unit.";
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: !withBlockedIssue,
          issues: withBlockedIssue
            ? [
                {
                  code: "gateway-malloc-arena-max-missing",
                  message:
                    "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); run `openclaw gateway install --force` or set it in the service environment.",
                  environmentKeys: ["MALLOC_ARENA_MAX"],
                  level: "recommended",
                },
              ]
            : [],
          definitionDrift: [
            {
              kind: "unknown-edit",
              key: "Service.MemoryMax",
              sourcePath: unitPath,
              reason: "The installer would replace a custom directive in the managed unit.",
              message: "Custom systemd Service.MemoryMax; not changed.",
            },
            ...(withBlockedIssue
              ? [
                  {
                    kind: "outdated" as const,
                    key: "Environment.MALLOC_ARENA_MAX",
                    current: null,
                    expected: "2",
                    sourcePath: unitPath,
                    message:
                      "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
                  },
                ]
              : []),
          ],
          ...(!withBlockedIssue
            ? { definitionNotes: [customAllocatorNote], preserveMissingMallocArenaMax: true }
            : {}),
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair").mockResolvedValue(true);
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", runtime, prompter, {
              writeConfig: mocks.writeConfig,
            });
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        expectNoteContaining(
          "Custom systemd Service.MemoryMax; not changed.",
          "Gateway service definition",
        );
        if (withBlockedIssue) {
          configNote("MALLOC_ARENA_MAX");
        } else {
          expectNoteContaining(customAllocatorNote, "Gateway service definition");
        }
        expect(confirmSpy).not.toHaveBeenCalled();
        expectNoServiceWrite("stage", "install");
        await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(originalUnit);
      });
    },
  );

  it.each([
    {
      mode: "doctor --non-interactive (MemoryMax=1G + KillMode, missing allocator)",
      options: { nonInteractive: true },
      isTTY: false,
      allocatorState: "missing" as const,
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "doctor --fix --non-interactive (MemoryMax=1G + KillMode, missing allocator)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      allocatorState: "missing" as const,
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "interactive doctor --fix declining repair (MemoryMax=1G + KillMode, missing allocator)",
      options: { repair: true },
      isTTY: true,
      allocatorState: "missing" as const,
      withPreservedPolicy: false,
      acceptInteractivePrompt: false,
      expectInstall: false,
      expectReconcileRefusal: false,
    },
    {
      mode: "interactive doctor --fix accepting repair (MemoryMax=1G + KillMode, missing allocator)",
      options: { repair: true },
      isTTY: true,
      allocatorState: "missing" as const,
      withPreservedPolicy: false,
      acceptInteractivePrompt: true,
      expectInstall: true,
      expectReconcileRefusal: false,
    },
    {
      mode: "interactive doctor --fix accepting repair (MemoryMax=1G + KillMode, inherited allocator)",
      options: { repair: true },
      isTTY: true,
      allocatorState: "inherited" as const,
      withPreservedPolicy: false,
      acceptInteractivePrompt: true,
      expectInstall: true,
      expectReconcileRefusal: false,
    },
    {
      mode: "interactive doctor --fix accepting repair (MemoryMax=1G + KillMode, unavailable allocator)",
      options: { repair: true },
      isTTY: true,
      allocatorState: "unavailable" as const,
      withPreservedPolicy: false,
      acceptInteractivePrompt: true,
      expectInstall: true,
      expectReconcileRefusal: false,
    },
    {
      mode: "interactive doctor --fix accepting repair (MemoryMax=1G + preserved TimeoutStopSec=600 + KillMode)",
      options: { repair: true },
      isTTY: true,
      allocatorState: "missing" as const,
      withPreservedPolicy: true,
      acceptInteractivePrompt: true,
      expectInstall: false,
      expectReconcileRefusal: true,
    },
  ])(
    "keeps existing customized-unit routing and preserved MALLOC_ARENA_MAX consistent in $mode",
    async ({
      options,
      isTTY,
      allocatorState,
      withPreservedPolicy = false,
      acceptInteractivePrompt,
      expectInstall,
      expectReconcileRefusal = false,
    }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      await withTempDir("openclaw-doctor-malloc-custom-killmode-", async (tmp) => {
        const pkgRoot = path.join(tmp, "pkg");
        const stateDir = path.join(tmp, "state");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway.service");
        const originalUnit = [
          "[Service]",
          "ExecStart=/usr/bin/node gateway",
          "KillMode=control-group",
          "MemoryMax=1G",
          ...(withPreservedPolicy ? ["TimeoutStopSec=600"] : []),
          "",
        ].join("\n");
        await fs.mkdir(path.join(pkgRoot, "dist"), { recursive: true });
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(pkgRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
        );
        const entrypoint = path.join(pkgRoot, "dist/index.js");
        await fs.writeFile(entrypoint, "export {};\n");
        await fs.writeFile(unitPath, originalUnit);

        const command = {
          ...createGatewayCommand(entrypoint),
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        };
        const plan = {
          ...createGatewayCommand(entrypoint),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        const definitionNote =
          allocatorState === "missing"
            ? "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); Doctor will leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present. Set MALLOC_ARENA_MAX=2 in the service environment or a systemd drop-in, or run `openclaw gateway install --force` to replace the unit."
            : allocatorState === "unavailable"
              ? "Could not verify whether the systemd user manager inherits MALLOC_ARENA_MAX; the allocator check is incomplete, so Doctor will leave MALLOC_ARENA_MAX unchanged. Inspect the user manager environment or verify the running Gateway's MALLOC_ARENA_MAX setting before retrying."
              : undefined;
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: false,
          issues: [
            {
              code: "systemd-kill-mode-control-group",
              message: "KillMode=mixed is required",
              level: "recommended",
            },
          ],
          definitionDrift: [
            {
              kind: "unknown-edit",
              key: "Service.MemoryMax",
              sourcePath: unitPath,
              reason: "The installer would replace a custom directive in the managed unit.",
              message: "Custom systemd Service.MemoryMax; not changed.",
            },
            {
              kind: "outdated",
              key: "Service.KillMode",
              current: "control-group",
              expected: "mixed",
              sourcePath: unitPath,
              message: "Systemd Service.KillMode differs from the installer value mixed.",
            },
            ...(withPreservedPolicy
              ? [
                  {
                    kind: "preserved" as const,
                    key: "Service.TimeoutStopSec",
                    sourcePath: unitPath,
                    message: "Custom Service.TimeoutStopSec; not changed.",
                  },
                ]
              : []),
          ],
          ...(definitionNote ? { definitionNotes: [definitionNote] } : {}),
          preserveMissingMallocArenaMax: true,
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair");
        if (isTTY) {
          confirmSpy.mockResolvedValue(acceptInteractivePrompt);
        }
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig({ gateway: {} }, "local", runtime, prompter, {
              writeConfig: mocks.writeConfig,
            });
          },
        );

        expectNoNoteContaining("MALLOC_ARENA_MAX: not set ->", "Gateway service repair preview");
        expect(confirmSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Apply the gateway service repair shown above now?",
            initialValue: true,
            requiresInteractiveConfirmation: true,
          }),
        );
        if (expectReconcileRefusal) {
          expect(runtime.error).toHaveBeenCalledWith(
            expect.stringMatching(/SERVICE_DEFINITION_UNKNOWN[\s\S]*Service\.MemoryMax/),
          );
          expectNoServiceWrite("stage", "install");
          await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(originalUnit);
        } else {
          expect(runtime.error).not.toHaveBeenCalled();
          if (expectInstall) {
            expect(mocks.install).toHaveBeenCalledTimes(1);
            const installArgs = mocks.install.mock.calls[0]?.[0];
            expect(installArgs?.definitionTransaction).toBeUndefined();
            expect(installArgs?.environment).toEqual({ PATH: "/usr/bin:/bin" });
            expect(Object.hasOwn(installArgs?.environment ?? {}, "MALLOC_ARENA_MAX")).toBe(false);
            expect(installArgs?.environmentValueSources).toEqual({ PATH: "inline" });
          } else {
            expectNoServiceWrite("stage", "install");
            await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(originalUnit);
          }
        }
      });
    },
  );

  it.each([
    {
      mode: "doctor --non-interactive (legacy inline token + missing allocator)",
      options: { nonInteractive: true },
      isTTY: false,
      legacyEnv: { OPENCLAW_GATEWAY_TOKEN: "configured-gateway-token" } as Record<string, string>,
      legacyIssue: {
        code: "gateway-token-embedded",
        message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
        level: "recommended" as const,
      },
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "doctor --fix --non-interactive (legacy inline token + missing allocator)",
      options: { repair: true, nonInteractive: true },
      isTTY: false,
      legacyEnv: { OPENCLAW_GATEWAY_TOKEN: "configured-gateway-token" } as Record<string, string>,
      legacyIssue: {
        code: "gateway-token-embedded",
        message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
        level: "recommended" as const,
      },
      acceptInteractivePrompt: false,
      expectInstall: false,
    },
    {
      mode: "interactive doctor --fix accepting repair (legacy inline token + missing allocator)",
      options: { repair: true },
      isTTY: true,
      legacyEnv: { OPENCLAW_GATEWAY_TOKEN: "configured-gateway-token" } as Record<string, string>,
      legacyIssue: {
        code: "gateway-token-embedded",
        message: "Gateway service embeds OPENCLAW_GATEWAY_TOKEN and should be reinstalled.",
        level: "recommended" as const,
      },
      acceptInteractivePrompt: true,
      expectInstall: true,
    },
    {
      mode: "interactive doctor --fix accepting repair (legacy inline HTTP_PROXY + missing allocator)",
      options: { repair: true },
      isTTY: true,
      legacyEnv: { HTTP_PROXY: "http://proxy.local:8080" } as Record<string, string>,
      legacyIssue: {
        code: "gateway-proxy-env-embedded",
        message: "Gateway service embeds proxy environment values that should not be persisted.",
        environmentKeys: ["HTTP_PROXY"],
        level: "recommended" as const,
      },
      acceptInteractivePrompt: true,
      expectInstall: true,
    },
  ])(
    "keeps confirmed config reinstall route eligible alongside missing MALLOC_ARENA_MAX in $mode",
    async ({ options, isTTY, legacyEnv, legacyIssue, acceptInteractivePrompt, expectInstall }) => {
      mockProcessPlatform("linux");
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
      await withTempDir("openclaw-doctor-malloc-inline-env-", async (tmp) => {
        const pkgRoot = path.join(tmp, "pkg");
        const stateDir = path.join(tmp, "state");
        const unitPath = path.join(tmp, ".config/systemd/user/openclaw-gateway.service");
        await fs.mkdir(path.join(pkgRoot, "dist"), { recursive: true });
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(path.dirname(unitPath), { recursive: true });
        await fs.writeFile(
          path.join(pkgRoot, "package.json"),
          JSON.stringify({ name: "openclaw", version: "2026.12.25" }),
        );
        const entrypoint = path.join(pkgRoot, "dist/index.js");
        await fs.writeFile(entrypoint, "export {};\n");
        await fs.writeFile(unitPath, "[Service]\nExecStart=/usr/bin/node gateway\n");

        const command = {
          ...createGatewayCommand(entrypoint),
          environment: { PATH: "/usr/bin:/bin", ...legacyEnv },
          sourcePath: unitPath,
          definitionPaths: [unitPath],
        };
        const plan = {
          ...createGatewayCommand(entrypoint),
          workingDirectory: tmp,
          environment: { PATH: "/usr/bin:/bin", MALLOC_ARENA_MAX: "2" },
          environmentValueSources: { PATH: "inline" as const, MALLOC_ARENA_MAX: "inline" as const },
        };
        mocks.readCommand.mockResolvedValue(command);
        mocks.readRuntime.mockResolvedValue({ status: "running" });
        mocks.buildGatewayInstallPlan.mockResolvedValue(plan);
        mocks.install.mockResolvedValue(undefined);
        mocks.auditGatewayServiceConfig.mockResolvedValue({
          ok: false,
          issues: [
            legacyIssue,
            {
              code: "gateway-malloc-arena-max-missing",
              message:
                "Gateway service does not set MALLOC_ARENA_MAX (planned value 2 on Linux); run `openclaw gateway install --force` or set it in the service environment.",
              environmentKeys: ["MALLOC_ARENA_MAX"],
              level: "recommended",
            },
          ],
          definitionDrift: [
            {
              kind: "outdated",
              key: "Environment.MALLOC_ARENA_MAX",
              current: null,
              expected: "2",
              sourcePath: unitPath,
              message: "Gateway service Environment.MALLOC_ARENA_MAX is missing; installer sets 2.",
            },
          ],
        });

        const runtime = makeDoctorIo();
        const prompter = createDoctorPrompter({ runtime, options });
        const confirmSpy = vi.spyOn(prompter, "confirmRuntimeRepair");
        if (isTTY) {
          confirmSpy.mockResolvedValue(acceptInteractivePrompt);
        }
        await withEnvAsync(
          {
            HOME: tmp,
            XDG_CONFIG_HOME: undefined,
            OPENCLAW_PROFILE: undefined,
            OPENCLAW_SYSTEMD_UNIT: undefined,
            OPENCLAW_STATE_DIR: stateDir,
          },
          async () => {
            await maybeRepairGatewayServiceConfig(
              { gateway: { auth: { mode: "token", token: "configured-gateway-token" } } },
              "local",
              runtime,
              prompter,
              { writeConfig: mocks.writeConfig },
            );
          },
        );

        expect(runtime.error).not.toHaveBeenCalled();
        expectNoteContaining("MALLOC_ARENA_MAX: not set -> 2", "Gateway service repair preview");
        expect(confirmSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Apply the gateway service repair shown above now?",
            initialValue: true,
            requiresInteractiveConfirmation: true,
          }),
        );
        if (expectInstall) {
          expect(mocks.install).toHaveBeenCalledTimes(1);
          const installArgs = mocks.install.mock.calls[0]?.[0];
          expect(installArgs?.definitionTransaction).toBeUndefined();
          expect(installArgs?.environment).toEqual({
            PATH: "/usr/bin:/bin",
            MALLOC_ARENA_MAX: "2",
          });
          for (const removedKey of Object.keys(legacyEnv)) {
            expect(Object.hasOwn(installArgs?.environment ?? {}, removedKey)).toBe(false);
          }
        } else {
          expectNoServiceWrite("stage", "install");
        }
      });
    },
  );
});

describe("maybeResolveDuelingSystemdGatewayScopes", () => {
  const duelingInstallation = {
    kind: "dueling" as const,
    user: {
      scope: "user" as const,
      unitName: "openclaw-gateway.service",
      unitPath: "/home/test/.config/systemd/user/openclaw-gateway.service",
    },
    system: {
      scope: "system" as const,
      unitName: "openclaw-gateway.service",
      unitPath: "/etc/systemd/system/openclaw-gateway.service",
    },
  };

  beforeEach(() => {
    pinSnapshotMock.mockReset().mockReturnValue({ revision: "empty", stored: false });
    vi.clearAllMocks();
    mocks.writeConfig.mockReset().mockImplementation(async (nextConfig) => nextConfig);
    mockProcessPlatform("linux");
    mocks.findSystemdGatewayInstallation.mockResolvedValue(duelingInstallation);
    mocks.isSystemUnitActiveAndEnabled.mockResolvedValue(true);
    mocks.renderGatewayServiceCleanupHints.mockReturnValue([]);
    delete process.env.OPENCLAW_SERVICE_REPAIR_POLICY;
  });

  afterEach(() => {
    mockProcessPlatform(originalPlatform);
    delete process.env.OPENCLAW_SERVICE_REPAIR_POLICY;
  });

  it.each([
    [true, "Cleanup of openclaw-gateway.service completed."],
    [false, "systemctl --user disable --now openclaw-gateway.service"],
  ] as const)("reports user-unit removal with disabled=%s", async (disabled, message) => {
    mocks.uninstallUserSystemdGatewayUnit.mockResolvedValue({
      unitName: "openclaw-gateway.service",
      unitPath: duelingInstallation.user.unitPath,
      removed: true,
      disabled,
    });
    const runtime = makeDoctorIo();
    await maybeResolveDuelingSystemdGatewayScopes(runtime, makeDoctorPrompts());
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining(message));
    if (disabled) {
      expect(mocks.uninstallUserSystemdGatewayUnit).toHaveBeenCalledTimes(1);
    } else {
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("sole gateway manager"));
    }
  });

  it("emits cleanup hints and does not remove anything when declined", async () => {
    mocks.renderGatewayServiceCleanupHints.mockReturnValue([
      "systemctl --user disable --now openclaw-gateway.service",
      "rm ~/.config/systemd/user/openclaw-gateway.service",
    ]);
    const prompter = makeDoctorPrompts();
    prompter.confirmRuntimeRepair = vi.fn().mockResolvedValue(false);
    await maybeResolveDuelingSystemdGatewayScopes(makeDoctorIo(), prompter);
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
    expect(mocks.renderGatewayServiceCleanupHints).toHaveBeenCalled();
  });

  it("skips removal and repair confirmation when externally supervised", async () => {
    const prompter = makeDoctorPrompts();
    await withEnvAsync({ OPENCLAW_SUPERVISOR_MODE: "external" }, async () => {
      await maybeResolveDuelingSystemdGatewayScopes(makeDoctorIo(), prompter);
    });
    expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
    expect(mocks.note).toHaveBeenCalledWith(
      formatServiceRepairDeferredNote("external"),
      "Gateway cleanup skipped",
    );
  });

  it("fails closed when the system unit ownership probe errors", async () => {
    mocks.isSystemUnitActiveAndEnabled.mockRejectedValue(new Error("systemctl wedged"));
    const prompter = makeDoctorPrompts();
    await maybeResolveDuelingSystemdGatewayScopes(makeDoctorIo(), prompter);
    expect(prompter.confirmRuntimeRepair).not.toHaveBeenCalled();
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  });

  it("does nothing for a single-scope (user-only) install", async () => {
    mocks.findSystemdGatewayInstallation.mockResolvedValue({
      kind: "user",
      user: duelingInstallation.user,
    });
    await maybeResolveDuelingSystemdGatewayScopes(makeDoctorIo(), makeDoctorPrompts());
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  });

  it("does nothing on non-Linux platforms", async () => {
    mockProcessPlatform("darwin");
    await maybeResolveDuelingSystemdGatewayScopes(makeDoctorIo(), makeDoctorPrompts());
    expect(mocks.findSystemdGatewayInstallation).not.toHaveBeenCalled();
    expect(mocks.uninstallUserSystemdGatewayUnit).not.toHaveBeenCalled();
  });
});
