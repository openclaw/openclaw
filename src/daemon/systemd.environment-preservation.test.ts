import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { buildGatewayInstallPlan } from "../commands/daemon-install-helpers.js";
import {
  applyServiceAuditToInstallPlan,
  hasRepairableServiceDefinitionDrift,
  isServiceDefinitionOnlyRepair,
} from "../commands/doctor-service-audit.js";
import { execFileUtf8 } from "./exec-file.js";
import { auditGatewayServiceConfig, SERVICE_AUDIT_CODES } from "./service-audit.js";
import { resolveManagedGatewayServiceCommand } from "./service-types.js";
import {
  buildSystemdManagerPropertyOutput,
  buildSystemdUnitPropertyOutput,
  type SystemdManagerSnapshotFixture,
} from "./service.test-helpers.js";
import { stageSystemdService } from "./systemd-install.js";
import {
  readSystemdServiceExecStart,
  resolveSystemdEnvironmentFilePath,
  resolveSystemdUnitPath,
} from "./systemd-service-files.js";
import { buildSystemdUnit, parseSystemdInlineEnvironment } from "./systemd-unit.js";

vi.mock("./exec-file.js", () => ({ execFileUtf8: vi.fn() }));
vi.mock("./systemd-user-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-user-transport.js")>()),
  resolveSystemdUserTransport: vi.fn(async () => undefined),
}));
vi.mock("./runtime-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime-paths.js")>()),
  resolveSystemNodeInfo: vi.fn(async () => null),
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  vi.mocked(execFileUtf8).mockReset();
});
afterEach(() => vi.restoreAllMocks());

it.skipIf(process.platform === "win32").each(["api_key", "token"] as const)(
  "delivers %s auth-profile credentials through the owner-only env file across reinstall",
  async (type) => {
    const home = await fs.realpath(tempDirs.make("systemd-auth-profile-secret-"));
    const stateDir = path.join(home, "state");
    const env = { HOME: home, OPENCLAW_STATE_DIR: stateDir };
    const key = "OPENCLAW_CUSTOM_PROVIDER_CREDENTIAL";
    const value = "synthetic-provider-credential";
    const wrapperPath = path.join(home, "openclaw-wrapper");
    await fs.writeFile(wrapperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const authStore = {
      version: 1,
      profiles: {
        "custom:default": {
          type,
          provider: "custom",
          ...(type === "api_key"
            ? { keyRef: { source: "env" as const, provider: "default", id: key } }
            : { tokenRef: { source: "env" as const, provider: "default", id: key } }),
        },
      },
    };
    const unitPath = resolveSystemdUnitPath(env);
    const envFilePath = resolveSystemdEnvironmentFilePath({ stateDir });
    const programArguments = [wrapperPath, "gateway", "--port", "18789"];
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(
      unitPath,
      buildSystemdUnit({ programArguments, environment: { ...env, [key]: value } }),
      { mode: 0o644 },
    );
    mockSystemdManagerSnapshot({
      programArguments,
      fragmentPath: unitPath,
      environment: [`${key}=${value}`],
      environmentFiles: [],
    });
    let installed: Awaited<ReturnType<typeof readSystemdServiceExecStart>> = null;
    for (const callerEnvironment of [{ ...env, [key]: value }, env]) {
      const plan = await buildGatewayInstallPlan({
        env: callerEnvironment,
        port: 18789,
        runtime: "node",
        runtimePath: "/usr/bin/node",
        platform: "linux",
        wrapperPath,
        authStore,
        existingEnvironment: installed?.environment,
        existingEnvironmentValueSources: installed?.environmentValueSources,
      });
      expect(plan.environmentValueSources?.[key]).toBe("file");
      await stageSystemdService({ env, stdout: new PassThrough(), ...plan });
      const unit = await fs.readFile(unitPath, "utf8");
      expect(unit).not.toContain(`${key}=`);
      expect(unit).not.toContain(value);
      expect(await fs.readFile(`${unitPath}.bak`, "utf8")).not.toContain(value);
      expect(unit).toContain(`EnvironmentFile=-${envFilePath}`);
      expect((await fs.stat(envFilePath)).mode & 0o777).toBe(0o600);
      mockSystemdManagerSnapshot({
        programArguments: plan.programArguments,
        fragmentPath: unitPath,
        environment: Object.entries(plan.environment).flatMap(([name, entry]) =>
          entry === undefined || name === key ? [] : [`${name}=${entry}`],
        ),
        environmentFiles: [[envFilePath, false]],
      });
      installed = expectDefined(await readSystemdServiceExecStart(env), "installed service");
      expect(installed.environment?.[key]).toBe(value);
      expect(installed.environmentValueSources?.[key]).toBe("file");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "repairs persisted secret references across an audited reinstall and keeps operator settings",
  async () => {
    const home = await fs.realpath(tempDirs.make("systemd-stale-secret-sentinel-"));
    const stateDir = path.join(home, "state");
    const env = { HOME: home, OPENCLAW_STATE_DIR: stateDir };
    const unitPath = resolveSystemdUnitPath(env);
    const envFilePath = resolveSystemdEnvironmentFilePath({ stateDir });
    const wrapperPath = path.join(home, "openclaw-wrapper");
    await fs.writeFile(wrapperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const programArguments = [wrapperPath, "gateway", "--port", "18789"];
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o700 });
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(
      unitPath,
      buildSystemdUnit({ programArguments, environmentFiles: [envFilePath] }),
      { mode: 0o600 },
    );
    await fs.writeFile(
      envFilePath,
      [
        "OPENAI_API_KEY=oc-sent-v2.fixture.end",
        "REQUESTS_CA_BUNDLE=/state/secret-egress-proxy/gateway-expired/trust-bundle.pem",
        "OPERATOR_VALUE=keep",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    mockSystemdManagerSnapshot({
      programArguments,
      fragmentPath: unitPath,
      environment: [],
      environmentFiles: [[envFilePath, false]],
    });

    const command = expectDefined(await readSystemdServiceExecStart(env), "installed service");
    expect(command.environment?.OPENAI_API_KEY).toBe("oc-sent-v2.fixture.end");
    const plan = await buildGatewayInstallPlan({
      env,
      port: 18789,
      runtime: "node",
      runtimePath: "/usr/bin/node",
      platform: "linux",
      wrapperPath,
      authStore: { version: 1, profiles: {} },
      existingEnvironment: command.environment,
      existingEnvironmentValueSources: command.environmentValueSources,
    });
    const audit = await auditGatewayServiceConfig({
      env,
      command,
      expectedCommand: plan,
      expectedServicePath: plan.environment.PATH,
      platform: "linux",
    });
    expect(audit.definitionDrift).toContainEqual(
      expect.objectContaining({ kind: "outdated", key: "Environment.OPENAI_API_KEY" }),
    );
    expect(audit.definitionDrift).not.toContainEqual(
      expect.objectContaining({ kind: "unknown-edit", key: "Environment.OPENAI_API_KEY" }),
    );
    expect(JSON.stringify(audit)).not.toContain("oc-sent-v2.fixture.end");
    await stageSystemdService({ env, stdout: new PassThrough(), ...plan });
    expect(await fs.readFile(envFilePath, "utf8")).toBe("OPERATOR_VALUE=keep\n");
    expect((await fs.stat(envFilePath)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(unitPath, "utf8")).not.toContain("OPENAI_API_KEY");
    const repaired = expectDefined(await readSystemdServiceExecStart(env), "reinstalled service");
    expect(repaired.environment?.OPENAI_API_KEY).toBeUndefined();
    expect(repaired.environment?.REQUESTS_CA_BUNDLE).toBeUndefined();
    expect(repaired.environment?.OPERATOR_VALUE).toBe("keep");
  },
);

function mockSystemdManagerSnapshot(
  snapshot: SystemdManagerSnapshotFixture & {
    fragmentPath: string;
    managerEnvironment?: string[] | null;
    managerEnvironmentTruncatedBytes?: number;
    killMode?: string;
  },
) {
  vi.mocked(execFileUtf8).mockImplementation(async (command, args) => {
    let stdout: string;
    let stdoutTruncatedBytes: number | undefined;
    if (command === "busctl" && (args.includes("LoadUnit") || args.includes("GetUnit"))) {
      stdout = JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/fixture"] });
    } else if (command === "busctl" && args.includes("org.freedesktop.systemd1.Unit")) {
      stdout = buildSystemdUnitPropertyOutput(snapshot);
    } else if (command === "busctl" && args.includes("org.freedesktop.systemd1.Service")) {
      stdout = buildSystemdManagerPropertyOutput(snapshot);
    } else if (command === "systemctl" && args.includes("--property=LoadState")) {
      stdout = "not-found";
    } else if (command === "systemctl" && args.includes("--property=UnitPath")) {
      stdout = path.join(path.dirname(snapshot.fragmentPath), "absent-system-units");
    } else if (command === "systemctl" && args[0] === "--user" && args[1] === "show") {
      stdout = `After=network-online.target\nWants=network-online.target\nRestartUSec=5s\nKillMode=${snapshot.killMode ?? "mixed"}\nLoadState=loaded\nTimeoutStopUSec=330s\nDelegate=yes\nDelegateSubgroup=gateway\n`;
    } else if (command === "systemctl" && args[0] === "--user" && args[1] === "show-environment") {
      if (snapshot.managerEnvironment === null) {
        return {
          code: 1,
          termination: "exit",
          stdout: "",
          stderr: "Failed to connect to bus",
        };
      }
      stdout = (snapshot.managerEnvironment ?? []).join("\n");
      stdoutTruncatedBytes = snapshot.managerEnvironmentTruncatedBytes;
    } else if (
      command === "systemctl" &&
      args[0] === "--user" &&
      (args[1] === "status" || args[1] === "daemon-reload")
    ) {
      stdout = "";
    } else {
      throw new Error(`Unexpected native fixture request: ${command} ${args.join(" ")}`);
    }
    return {
      code: 0,
      termination: "exit",
      stdout,
      stderr: "",
      ...(stdoutTruncatedBytes ? { stdoutTruncatedBytes } : {}),
    };
  });
}

it.skipIf(process.platform === "win32").each(["LoadUnit", "drop-in"])(
  "stops command inspection when %s spends the remaining budget",
  async (stage) => {
    const env = { HOME: tempDirs.make("systemd-deadline-") };
    const unit = resolveSystemdUnitPath(env);
    const dropIn = `${unit}.d/first.conf`;
    const file = path.join(env.HOME, "override.env");
    await fs.mkdir(path.dirname(dropIn), { recursive: true });
    await fs.writeFile(unit, "[Service]\nExecStart=node gateway\n");
    await fs.writeFile(dropIn, `[Service]\nEnvironmentFile=${file}\n`);
    await fs.writeFile(file, "PORT=1234\n");
    mockSystemdManagerSnapshot({
      programArguments: ["node", "gateway"],
      fragmentPath: unit,
      dropInPaths: [dropIn, `${unit}.d/next.conf`],
      environmentFiles: [[file, false]],
    });
    const reads = vi.spyOn(fs, "readFile");
    const queries = vi.mocked(execFileUtf8).mock.calls;
    const checkDeadline = () => {
      if (stage === "LoadUnit" ? queries.length : reads.mock.calls.some(([p]) => p === dropIn)) {
        throw new Error("expired");
      }
      return 5000;
    };
    await readSystemdServiceExecStart(env, { checkDeadline });
    expect(queries).toHaveLength(stage === "LoadUnit" ? 1 : 3);
    expect(reads.mock.calls.map(([p]) => p)).toEqual(
      stage === "LoadUnit" ? [unit] : [unit, dropIn],
    );
  },
);

it.skipIf(process.platform === "win32").each([
  {
    source: "EnvironmentFile",
    servicePath: "/usr/local/bin:/usr/bin:/bin",
    operatorKey: "OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS",
  },
  {
    source: "Environment",
    servicePath: "/usr/local/bin:/usr/bin:/bin",
    operatorKey: "MALLOC_ARENA_MAX",
  },
  {
    source: "Environment",
    servicePath: "/usr/local/bin:/opt/operator/bin:/usr/bin:/bin",
    operatorKey: "OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS",
  },
])(
  "preserves operator $source $operatorKey settings across audited reinstall",
  async ({ source, servicePath: systemPath, operatorKey }) => {
    const home = await fs.realpath(tempDirs.make("systemd-environment-preservation-"));
    const servicePath = `/opt/openclaw-runtime/bin:${systemPath}:${home}/.local/bin:${home}/.npm-global/bin:${home}/bin:${home}/.nix-profile/bin`;
    const stateDir = path.join(home, "state");
    const env = {
      HOME: home,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_SYSTEMD_UNIT: "openclaw-environment-proof",
    };
    const unitPath = resolveSystemdUnitPath(env);
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.mkdir(`${unitPath}.d`, { recursive: true, mode: 0o700 });
    const wrapperPath = path.join(stateDir, "openclaw-wrapper");
    const dropInPath = `${unitPath}.d/operator.conf`;
    const operatorFile = path.join(stateDir, "operator.env");
    const operatorValue = operatorKey === "MALLOC_ARENA_MAX" ? "4" : "120000";
    const base = {
      programArguments: [wrapperPath, "gateway", "--port", "18789"],
      environment: {
        ...env,
        OPENCLAW_SYSTEMD_UNIT: `${env.OPENCLAW_SYSTEMD_UNIT}.service`,
        PATH: servicePath,
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: operatorKey,
      },
    };
    const dropIn = `[Service]\n${source}=${source === "EnvironmentFile" ? operatorFile : `${operatorKey}=${operatorValue}`}\n`;
    await fs.writeFile(wrapperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.writeFile(unitPath, buildSystemdUnit(base), { mode: 0o600 });
    await fs.writeFile(dropInPath, dropIn, { mode: 0o600 });
    if (source === "EnvironmentFile") {
      await fs.writeFile(operatorFile, `${operatorKey}=${operatorValue}\n`, { mode: 0o600 });
    }
    const snapshot = (config: {
      programArguments: string[];
      environment: Record<string, string | undefined>;
    }): SystemdManagerSnapshotFixture & { fragmentPath: string } => ({
      programArguments: config.programArguments,
      fragmentPath: unitPath,
      dropInPaths: [dropInPath],
      environment: [
        ...Object.entries(config.environment).flatMap(([key, value]) =>
          value === undefined ? [] : [`${key}=${value}`],
        ),
        ...(source === "Environment" ? [`${operatorKey}=${operatorValue}`] : []),
      ],
      environmentFiles: source === "EnvironmentFile" ? [[operatorFile, false]] : [],
    });
    mockSystemdManagerSnapshot(snapshot(base));
    const command = expectDefined(
      await readSystemdServiceExecStart(env, { requireEffective: true }),
      "effective service command",
    );
    expect(command.environment?.[operatorKey]).toBe(operatorValue);
    expect(command.managedOverrides?.environment).toEqual({ keys: [operatorKey] });
    const managed = expectDefined(resolveManagedGatewayServiceCommand(command), "managed base");
    expect(managed.environment?.[operatorKey]).toBeUndefined();
    const plan = await buildGatewayInstallPlan({
      env,
      port: 18789,
      runtime: "node",
      platform: "linux",
      runtimePath: "/opt/openclaw-runtime/bin/node",
      wrapperPath,
      existingCommand: command,
      existingEnvironment: managed.environment,
      existingEnvironmentValueSources: managed.environmentValueSources,
      authStore: { version: 1, profiles: {} },
    });
    expect(plan.environment.PATH).toBe(servicePath);
    const audit = await auditGatewayServiceConfig({
      env,
      command,
      expectedCommand: plan,
      expectedServicePath: plan.environment.PATH,
      platform: "linux",
    });
    expect(audit.definitionDriftError).toBeUndefined();
    expect(audit.definitionDrift).toBeUndefined();
    expect(audit.issues).toEqual([]);
    expect(plan.environment[operatorKey]).toBe(
      operatorKey === "MALLOC_ARENA_MAX" ? "2" : undefined,
    );

    await stageSystemdService({ env, stdout: new PassThrough(), ...plan });
    const rewrittenUnit = await fs.readFile(unitPath, "utf8");
    if (operatorKey !== "MALLOC_ARENA_MAX") {
      expect(rewrittenUnit).not.toContain(operatorKey);
    }
    await expect(fs.readFile(dropInPath, "utf8")).resolves.toBe(dropIn);
    if (source === "EnvironmentFile") {
      await expect(fs.readFile(operatorFile, "utf8")).resolves.toBe(
        `${operatorKey}=${operatorValue}\n`,
      );
    }
    const generatedFiles = [...rewrittenUnit.matchAll(/^EnvironmentFile=-?(.*)$/gm)].map(
      (match): [string, boolean] => [
        expectDefined(match[1], "generated environment file path"),
        true,
      ],
    );
    const rewrittenSnapshot = snapshot({
      ...plan,
      environment: parseSystemdInlineEnvironment(rewrittenUnit),
    });
    mockSystemdManagerSnapshot({
      ...rewrittenSnapshot,
      environmentFiles: [...generatedFiles, ...(rewrittenSnapshot.environmentFiles ?? [])],
    });
    const rewritten = await readSystemdServiceExecStart(env, { requireEffective: true });
    expect(rewritten?.environment?.[operatorKey]).toBe(operatorValue);
    expect(rewritten?.managedDefinition?.environment?.[operatorKey]).toBe(
      operatorKey === "MALLOC_ARENA_MAX" ? "2" : undefined,
    );
    expect(rewritten?.managedDefinition?.environment?.PATH).toBe(plan.environment.PATH);
  },
);

it.skipIf(process.platform === "win32")(
  "delivers allocator defaults and dotenv overrides before startup across audited reinstall",
  async () => {
    const home = await fs.realpath(tempDirs.make("systemd-allocator-"));
    const stateDir = path.join(home, "state");
    const env = { HOME: home, OPENCLAW_STATE_DIR: stateDir };
    const unitPath = resolveSystemdUnitPath(env);
    const wrapperPath = path.join(home, "openclaw-wrapper");
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
    await fs.writeFile(wrapperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const programArguments = [wrapperPath, "gateway", "--port", "18789"];
    await fs.writeFile(unitPath, buildSystemdUnit({ programArguments, environment: env }));
    mockSystemdManagerSnapshot({ programArguments, fragmentPath: unitPath, environmentFiles: [] });
    let installed: Awaited<ReturnType<typeof readSystemdServiceExecStart>> = null;
    for (const expected of ["2", "6", "6", "", "0"]) {
      if (expected === "") {
        await fs.unlink(path.join(stateDir, ".env"));
      }
      if (expected === "6") {
        await fs.writeFile(path.join(stateDir, ".env"), `MALLOC_ARENA_MAX=${expected}\n`);
      }
      const plan = await buildGatewayInstallPlan({
        env: expected === "" || expected === "0" ? { ...env, MALLOC_ARENA_MAX: expected } : env,
        port: 18789,
        runtime: "node",
        runtimePath: "/usr/bin/node",
        platform: "linux",
        wrapperPath,
        authStore: { version: 1, profiles: {} },
        existingEnvironment: installed?.environment,
        existingEnvironmentValueSources: installed?.environmentValueSources,
      });
      if (installed) {
        const audit = await auditGatewayServiceConfig({
          env,
          command: installed,
          expectedCommand: plan,
          expectedServicePath: plan.environment.PATH,
          platform: "linux",
        });
        expect(audit.definitionDrift).toBeUndefined();
      }
      await stageSystemdService({ env, stdout: new PassThrough(), ...plan });
      const unit = await fs.readFile(unitPath, "utf8");
      expect(parseSystemdInlineEnvironment(unit).MALLOC_ARENA_MAX).toBe(expected);
      mockSystemdManagerSnapshot({
        programArguments: plan.programArguments,
        fragmentPath: unitPath,
        environment: Object.entries(parseSystemdInlineEnvironment(unit)).map(
          ([key, value]) => `${key}=${value}`,
        ),
        environmentFiles: [...unit.matchAll(/^EnvironmentFile=-?(.*)$/gm)].map((match) => [
          expectDefined(match[1], "generated environment file path"),
          true,
        ]),
      });
      installed = await readSystemdServiceExecStart(env);
      expect(installed?.environment?.MALLOC_ARENA_MAX).toBe(expected);
      const audit = await auditGatewayServiceConfig({
        env,
        command: installed,
        expectedCommand: plan,
        expectedServicePath: plan.environment.PATH,
        platform: "linux",
      });
      expect(audit.issues).toEqual([]);
    }
  },
);

it.skipIf(process.platform === "win32").each([
  {
    name: "drop-in UnsetEnvironment=MALLOC_ARENA_MAX=8 (different value)",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8"],
    effectiveUnset: ["MALLOC_ARENA_MAX=8"],
    expectMissing: true,
    expectRepairable: true,
  },
  {
    name: "drop-in bare UnsetEnvironment=MALLOC_ARENA_MAX",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX"],
    effectiveUnset: ["MALLOC_ARENA_MAX"],
    expectMissing: false,
    expectRepairable: false,
  },
  {
    name: "drop-in matching UnsetEnvironment=MALLOC_ARENA_MAX=2",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=2"],
    effectiveUnset: ["MALLOC_ARENA_MAX=2"],
    expectMissing: false,
    expectRepairable: false,
  },
  {
    name: "base UnsetEnvironment=MALLOC_ARENA_MAX cleared by drop-in UnsetEnvironment=",
    baseUnset: "MALLOC_ARENA_MAX",
    dropInLines: ["UnsetEnvironment="],
    effectiveUnset: [],
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "drop-in Environment=MALLOC_ARENA_MAX=8 combined with UnsetEnvironment=MALLOC_ARENA_MAX=8",
    baseUnset: undefined,
    dropInLines: ["Environment=MALLOC_ARENA_MAX=8", "UnsetEnvironment=MALLOC_ARENA_MAX=8"],
    effectiveUnset: ["MALLOC_ARENA_MAX=8"],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
  },
  {
    name: "manager inherits MALLOC_ARENA_MAX=8 without unit unset",
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: ["MALLOC_ARENA_MAX=8", "SYNTHETIC_MANAGER_SECRET=manager-secret-value-456"],
    expectMissing: false,
    expectRepairable: false,
  },
  {
    name: "manager inherits MALLOC_ARENA_MAX=8 cleared by drop-in UnsetEnvironment=MALLOC_ARENA_MAX=8",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8"],
    effectiveUnset: ["MALLOC_ARENA_MAX=8"],
    managerEnvironment: ["MALLOC_ARENA_MAX=8", "SYNTHETIC_MANAGER_SECRET=manager-secret-value-456"],
    expectMissing: true,
    expectRepairable: true,
  },
  {
    name: "manager inherits MALLOC_ARENA_MAX=8 suppressed by drop-in bare UnsetEnvironment=MALLOC_ARENA_MAX",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX"],
    effectiveUnset: ["MALLOC_ARENA_MAX"],
    managerEnvironment: ["MALLOC_ARENA_MAX=8"],
    expectMissing: false,
    expectRepairable: false,
  },
  {
    name: "KillMode=control-group with manager MALLOC_ARENA_MAX=8 surviving drop-in UnsetEnvironment=MALLOC_ARENA_MAX=6",
    baseKillMode: "control-group",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=6"],
    effectiveUnset: ["MALLOC_ARENA_MAX=6"],
    managerEnvironment: ["MALLOC_ARENA_MAX=8"],
    expectMissing: false,
    expectRepairable: false,
    expectUnknownEdit: true,
  },
  {
    name: "KillMode=control-group with manager MALLOC_ARENA_MAX=8 cleared by drop-in UnsetEnvironment=MALLOC_ARENA_MAX=8",
    baseKillMode: "control-group",
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=MALLOC_ARENA_MAX=8"],
    effectiveUnset: ["MALLOC_ARENA_MAX=8"],
    managerEnvironment: ["MALLOC_ARENA_MAX=8"],
    expectMissing: true,
    expectRepairable: true,
    expectUnknownEdit: false,
  },
  {
    name: "drop-in unrelated UnsetEnvironment=OTHER_VAR stays unknown-edit",
    baseKillMode: undefined,
    baseUnset: undefined,
    dropInLines: ["UnsetEnvironment=OTHER_VAR"],
    effectiveUnset: ["OTHER_VAR"],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectUnknownEdit: true,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit custom MemoryMax=1G keeps missing MALLOC_ARENA_MAX diagnostic-only",
    baseKillMode: undefined,
    baseUnset: undefined,
    baseExtraLines: ["MemoryMax=1G"],
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit custom MemoryMax=1G with KillMode=control-group keeps missing MALLOC_ARENA_MAX preserved",
    baseKillMode: "control-group",
    baseUnset: undefined,
    baseExtraLines: ["MemoryMax=1G"],
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit custom MemoryMax=1G with KillMode=control-group and inherited MALLOC_ARENA_MAX=8",
    baseKillMode: "control-group",
    baseUnset: undefined,
    baseExtraLines: ["MemoryMax=1G"],
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: ["MALLOC_ARENA_MAX=8"] as string[] | null | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
  },
  {
    name: "base unit custom MemoryMax=1G with KillMode=control-group and unavailable manager environment",
    baseKillMode: "control-group",
    baseUnset: undefined,
    baseExtraLines: ["MemoryMax=1G"],
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: null as string[] | null | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: true,
  },
  {
    name: "base unit custom Unit.Description keeps missing MALLOC_ARENA_MAX diagnostic-only",
    baseKillMode: undefined,
    baseUnset: undefined,
    baseDescription: "Custom Operator Gateway",
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit custom WorkingDirectory keeps missing MALLOC_ARENA_MAX diagnostic-only",
    baseKillMode: undefined,
    baseUnset: undefined,
    baseWorkingDirectory: "/srv/custom-gateway",
    passPlannedCommand: true,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit unpreserved Environment=CUSTOM_FOO keeps missing MALLOC_ARENA_MAX diagnostic-only",
    baseKillMode: undefined,
    baseUnset: undefined,
    baseExtraEnvironment: { CUSTOM_FOO: "operator-value" } as Record<string, string> | undefined,
    passPlannedCommand: true,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "base unit legacy inline OPENCLAW_GATEWAY_TOKEN stays eligible for confirmed config reinstall with MALLOC_ARENA_MAX",
    baseKillMode: undefined,
    baseUnset: undefined,
    baseExtraEnvironment: {
      OPENCLAW_GATEWAY_TOKEN: "legacy-inline-token-fixture",
    } as Record<string, string> | undefined,
    passPlannedCommand: true,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: true,
    expectRepairable: false,
    expectPreserveMissing: false,
    verifyConfirmedConfigStage: true,
  },
  {
    name: "base unit MemoryMax=1G with preserved TimeoutStopSec=600 and KillMode=control-group keeps custom unit preserved",
    baseKillMode: "control-group",
    baseTimeoutStopSec: "600",
    baseUnset: undefined,
    baseExtraLines: ["MemoryMax=1G"],
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: undefined as string[] | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectCustomUnitDiagnostic: true,
  },
  {
    name: "unavailable manager environment reports unverified diagnostic without rewriting clean unit",
    baseKillMode: undefined,
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: null as string[] | null | undefined,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: true,
  },
  {
    name: "truncated manager environment reports unverified diagnostic without rewriting clean unit",
    baseKillMode: undefined,
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-value-456"] as
      | string[]
      | null
      | undefined,
    managerEnvironmentTruncatedBytes: 19,
    expectMissing: false,
    expectRepairable: false,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: true,
  },
  {
    name: "KillMode=control-group with unavailable manager environment repairs KillMode while leaving allocator intact",
    baseKillMode: "control-group",
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: null as string[] | null | undefined,
    expectMissing: false,
    expectRepairable: true,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: true,
  },
  {
    name: "KillMode=control-group with truncated manager environment repairs KillMode while leaving allocator intact",
    baseKillMode: "control-group",
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: ["OTHER_VAR=1", "SYNTHETIC_MANAGER_SECRET=manager-secret-value-456"] as
      | string[]
      | null
      | undefined,
    managerEnvironmentTruncatedBytes: 19,
    expectMissing: false,
    expectRepairable: true,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: true,
  },
  {
    name: "KillMode=control-group with inherited MALLOC_ARENA_MAX=8 repairs KillMode while leaving allocator intact",
    baseKillMode: "control-group",
    baseUnset: undefined,
    dropInLines: undefined as string[] | undefined,
    effectiveUnset: [],
    managerEnvironment: [
      "MALLOC_ARENA_MAX=8",
      "SYNTHETIC_MANAGER_SECRET=manager-secret-value-456",
    ] as string[] | null | undefined,
    expectMissing: false,
    expectRepairable: true,
    expectPreserveMissing: true,
    expectUnverifiedDiagnostic: false,
  },
])(
  "evaluates effective systemd unset semantics for MALLOC_ARENA_MAX ($name)",
  async ({
    baseKillMode,
    baseTimeoutStopSec,
    baseUnset,
    baseExtraLines,
    baseDescription,
    baseWorkingDirectory,
    baseExtraEnvironment,
    passPlannedCommand = false,
    dropInLines,
    effectiveUnset,
    managerEnvironment,
    managerEnvironmentTruncatedBytes,
    expectMissing,
    expectRepairable,
    expectUnknownEdit,
    expectPreserveMissing,
    expectUnverifiedDiagnostic = false,
    expectCustomUnitDiagnostic = false,
    verifyConfirmedConfigStage = false,
  }) => {
    const home = await fs.realpath(tempDirs.make("systemd-malloc-unset-"));
    const stateDir = path.join(home, "state");
    const env = { HOME: home, OPENCLAW_STATE_DIR: stateDir };
    const unitPath = resolveSystemdUnitPath(env);
    const dropInPath = `${unitPath}.d/override.conf`;
    const wrapperPath = path.join(home, "openclaw-wrapper");
    const servicePath = "/usr/local/bin:/usr/bin:/bin";
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
    await fs.writeFile(wrapperPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const programArguments = [wrapperPath, "gateway", "--port", "18789"];
    const baseEnvironment = {
      PATH: servicePath,
      OPENCLAW_STATE_DIR: stateDir,
      ...baseExtraEnvironment,
    };
    let baseUnit = buildSystemdUnit({
      ...(baseDescription ? { description: baseDescription } : {}),
      programArguments,
      ...(baseWorkingDirectory ? { workingDirectory: baseWorkingDirectory } : {}),
      environment: baseEnvironment,
    }).replace("KillMode=mixed", baseKillMode ? `KillMode=${baseKillMode}` : "KillMode=mixed");
    if (baseTimeoutStopSec) {
      baseUnit = baseUnit.replace("TimeoutStopSec=330", `TimeoutStopSec=${baseTimeoutStopSec}`);
    }
    const injectedBaseLines = [
      ...(baseUnset ? [`UnsetEnvironment=${baseUnset}`] : []),
      ...(baseExtraLines ?? []),
    ];
    await fs.writeFile(
      unitPath,
      injectedBaseLines.length > 0
        ? baseUnit.replace(
            `Environment=PATH=${servicePath}`,
            `Environment=PATH=${servicePath}\n${injectedBaseLines.join("\n")}`,
          )
        : baseUnit,
    );
    const dropInContent = dropInLines ? `[Service]\n${dropInLines.join("\n")}\n` : undefined;
    if (dropInContent) {
      await fs.mkdir(path.dirname(dropInPath), { recursive: true, mode: 0o755 });
      await fs.writeFile(dropInPath, dropInContent);
    }
    mockSystemdManagerSnapshot({
      programArguments,
      ...(baseWorkingDirectory ? { workingDirectory: baseWorkingDirectory } : {}),
      fragmentPath: unitPath,
      dropInPaths: dropInContent ? [dropInPath] : [],
      environment: [
        ...Object.entries(baseEnvironment).map(([key, value]) => `${key}=${value}`),
        ...(dropInLines?.includes("Environment=MALLOC_ARENA_MAX=8") ? ["MALLOC_ARENA_MAX=8"] : []),
      ],
      environmentFiles: [],
      unsetEnvironment: [...effectiveUnset, "SYNTHETIC_TOKEN=secret-value-123"],
      managerEnvironment,
      managerEnvironmentTruncatedBytes,
      killMode: baseKillMode,
    });

    const command = expectDefined(
      await readSystemdServiceExecStart(env, { requireEffective: true }),
      "effective systemd command",
    );
    expect(command.environment?.MALLOC_ARENA_MAX).toBeUndefined();
    expect(JSON.stringify(command)).not.toMatch(
      /SYNTHETIC_TOKEN|secret-value-123|SYNTHETIC_MANAGER_SECRET|manager-secret-value-456|unsetEnvironment/,
    );
    const audit = await auditGatewayServiceConfig({
      env,
      command,
      expectedServicePath: servicePath,
      expectedDurableEnvironment: {
        PATH: servicePath,
        OPENCLAW_STATE_DIR: stateDir,
        MALLOC_ARENA_MAX: "2",
      },
      ...(passPlannedCommand
        ? {
            plannedCommand: {
              programArguments,
              environment: {
                PATH: servicePath,
                OPENCLAW_STATE_DIR: stateDir,
                MALLOC_ARENA_MAX: "2",
              },
            },
          }
        : {}),
      platform: "linux",
    });

    expect(JSON.stringify(audit)).not.toMatch(
      /SYNTHETIC_TOKEN|secret-value-123|SYNTHETIC_MANAGER_SECRET|manager-secret-value-456/,
    );
    expect(
      audit.issues.some((issue) => issue.code === SERVICE_AUDIT_CODES.gatewayMallocArenaMaxMissing),
    ).toBe(expectMissing);
    expect(
      (audit.definitionDrift ?? []).some((fact) => fact.key === "Environment.MALLOC_ARENA_MAX"),
    ).toBe(expectMissing);
    if (expectUnknownEdit !== undefined) {
      expect(
        (audit.definitionDrift ?? []).some(
          (fact) => fact.kind === "unknown-edit" && fact.key === "Service.UnsetEnvironment",
        ),
      ).toBe(expectUnknownEdit);
    }
    expect(audit.definitionDriftError).toBeUndefined();
    if (expectPreserveMissing !== undefined) {
      expect(audit.preserveMissingMallocArenaMax).toBe(expectPreserveMissing ? true : undefined);
    }
    if (expectUnverifiedDiagnostic) {
      expect(audit.definitionNotes).toHaveLength(1);
      expect(audit.definitionNotes?.[0]).toMatch(/could not verify.*MALLOC_ARENA_MAX/i);
      expect(audit.definitionNotes?.[0]).toMatch(/leave MALLOC_ARENA_MAX unchanged/i);
      expect(audit.definitionNotes?.[0]).toMatch(/user manager environment/i);
      expect(audit.definitionNotes?.[0]).toMatch(/running Gateway/i);
      expect(audit.definitionNotes?.[0]).not.toMatch(/OTHER_VAR/);
    } else if (expectCustomUnitDiagnostic) {
      expect(audit.definitionNotes).toHaveLength(1);
      expect(audit.definitionNotes?.[0]).toMatch(
        /does not set MALLOC_ARENA_MAX \(planned value 2 on Linux\)/,
      );
      expect(audit.definitionNotes?.[0]).toMatch(
        /leave MALLOC_ARENA_MAX unchanged while custom systemd settings are present/i,
      );
      expect(audit.definitionNotes?.[0]).toMatch(/MALLOC_ARENA_MAX=2/);
      expect(audit.definitionNotes?.[0]).toMatch(/openclaw gateway install --force/);
      if (baseExtraLines?.includes("MemoryMax=1G")) {
        expect(audit.definitionDrift).toContainEqual(
          expect.objectContaining({
            kind: "unknown-edit",
            key: "Service.MemoryMax",
            sourcePath: unitPath,
            message: "Custom systemd Service.MemoryMax; not changed.",
          }),
        );
      }
      if (baseTimeoutStopSec === "600") {
        expect(audit.definitionDrift).toContainEqual(
          expect.objectContaining({
            kind: "preserved",
            key: "Service.TimeoutStopSec",
            sourcePath: unitPath,
            message: "Custom Service.TimeoutStopSec; not changed.",
          }),
        );
      }
    } else {
      expect(audit.definitionNotes).toBeUndefined();
    }
    expect(hasRepairableServiceDefinitionDrift(audit)).toBe(expectRepairable);
    if (expectRepairable || verifyConfirmedConfigStage) {
      if (expectRepairable) {
        expect(isServiceDefinitionOnlyRepair(audit)).toBe(true);
      } else {
        expect(isServiceDefinitionOnlyRepair(audit)).toBe(false);
      }
      const managed = expectDefined(resolveManagedGatewayServiceCommand(command), "managed base");
      const plan = applyServiceAuditToInstallPlan(
        await buildGatewayInstallPlan({
          env,
          port: 18789,
          runtime: "node",
          platform: "linux",
          runtimePath: "/usr/bin/node",
          wrapperPath,
          existingCommand: command,
          existingEnvironment: managed.environment,
          existingEnvironmentValueSources: managed.environmentValueSources,
          authStore: { version: 1, profiles: {} },
        }),
        audit,
      );
      await stageSystemdService({ env, stdout: new PassThrough(), ...plan });
      const repairedUnit = await fs.readFile(unitPath, "utf8");
      if (audit.preserveMissingMallocArenaMax) {
        expect(parseSystemdInlineEnvironment(repairedUnit).MALLOC_ARENA_MAX).toBeUndefined();
        expect(repairedUnit).not.toContain("MALLOC_ARENA_MAX");
      } else {
        expect(parseSystemdInlineEnvironment(repairedUnit).MALLOC_ARENA_MAX).toBe("2");
      }
      if (verifyConfirmedConfigStage) {
        expect(parseSystemdInlineEnvironment(repairedUnit).OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
        expect(repairedUnit).not.toContain("legacy-inline-token-fixture");
      }
      if (baseKillMode === "control-group") {
        expect(repairedUnit).toContain("KillMode=mixed");
      }
      if (dropInContent) {
        await expect(fs.readFile(dropInPath, "utf8")).resolves.toBe(dropInContent);
      }
    }
  },
);
