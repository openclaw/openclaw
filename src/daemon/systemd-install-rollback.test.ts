import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { auditGatewayServiceConfig } from "./service-audit.js";
import {
  captureGatewayServiceDefinitionBackup,
  restoreGatewayServiceDefinitionBackup,
  verifyGatewayServiceDefinitionBackup,
} from "./service-definition-backup.js";
import { withGatewayServiceOperationLock } from "./service-operation-lock.js";
import { reconcileGatewayServiceDefinition } from "./service-reconciliation.js";
import {
  assertGatewayServiceUpdateCurrent,
  withGatewayServiceUpdateAuthority,
} from "./service-update-authority.js";
import { standaloneManifestFixture } from "./standalone-manifest.test-support.js";
import { withSystemdDefinitionMutation } from "./systemd-definition-mutation.js";
import { nativeExit } from "./systemd-exec.test-support.js";
import { installSystemdService, stageSystemdService } from "./systemd-install.js";
import { parseSystemdInlineEnvironment } from "./systemd-unit.js";
import { seedCompletedRuntimePinMigration } from "./test-helpers/service-audit-runtime-pin.js";

const native = vi.hoisted(() => ({
  paths: [] as string[],
  checkSystemUnit: vi.fn<typeof import("./systemd-system.js").assertNoSystemSystemdOwnership>(),
  exec: vi.fn<typeof import("./systemd-exec.js").execSystemctlUser>(),
  location: vi.fn<typeof import("./systemd-service-files.js").readSystemdServiceCommandLocation>(),
  active: vi.fn<typeof import("./systemd-exec.js").isSystemdUnitActive>(),
  available: vi.fn<typeof import("./systemd-exec.js").assertSystemdAvailable>(),
  read: vi.fn<typeof import("./systemd-service-files.js").readSystemdServiceExecStart>(),
}));
vi.mock("./systemd-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-exec.js")>()),
  assertSystemdAvailable: native.available,
  execSystemctlUser: native.exec,
  reloadSystemdUserManager: async () => {},
  isSystemdUnitActive: native.active,
}));
vi.mock("./systemd-system.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-system.js")>()),
  assertNoSystemSystemdOwnership: native.checkSystemUnit,
}));
vi.mock("./systemd-command-query.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-command-query.js")>()),
  createSystemdCommandQuery: async () => ({
    query: async () => [native.paths],
    destination: "org.freedesktop.systemd1",
    binding: undefined,
    close: async () => {},
  }),
}));
vi.mock("./systemd-service-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-service-files.js")>()),
  readSystemdServiceExecStart: native.read,
  readSystemdServiceCommandLocation: native.location,
}));

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  native.checkSystemUnit.mockReset().mockResolvedValue(undefined);
  native.exec.mockReset();
  native.location.mockReset().mockResolvedValue({ kind: "not-loaded" });
  native.active.mockReset();
  native.available.mockReset().mockResolvedValue(undefined);
  native.read.mockReset().mockResolvedValue(null);
  native.paths = [];
});

async function createInstallFixture() {
  const root = temporary.make("openclaw-systemd-rollback-");
  const env = {
    HOME: root,
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_SYSTEMD_UNIT: "openclaw-rollback",
  };
  const unit = path.join(root, ".config/systemd/user/openclaw-rollback.service");
  const runtime = path.join(root, "runtime/systemd");
  native.paths = [
    path.dirname(unit) + ".control",
    path.join(runtime, "user.control"),
    path.join(runtime, "transient"),
    path.join(runtime, "generator.early"),
    path.dirname(unit),
  ];
  const environment = path.join(env.OPENCLAW_STATE_DIR, "gateway.systemd.env");
  const originals = new Map([
    [unit, "[Service]\nExecStart=/usr/bin/node /prefix-a/openclaw/dist/index.js gateway\n"],
    [environment, "OPERATOR=original\n"],
    [`${unit}.bak`, "older backup\n"],
  ]);
  for (const [file, contents] of originals) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, contents, { mode: 0o600 });
  }
  const installArgs = {
    env,
    stdout: new PassThrough(),
    programArguments: ["/usr/bin/node", "/prefix-b/openclaw/dist/index.js", "gateway"],
    environment: { SERVICE_VALUE: "candidate" },
    environmentValueSources: { SERVICE_VALUE: "file" as const },
  };
  return { env, unit, environment, originals, installArgs };
}

async function legacyProfile() {
  const { unit, installArgs, environment } = await createInstallFixture();
  const name = "openclaw-work.service";
  const legacy = path.join(path.dirname(unit), name);
  await fs.rename(unit, legacy);
  const { HOME, OPENCLAW_STATE_DIR } = installArgs.env;
  const profile = { HOME, OPENCLAW_STATE_DIR, OPENCLAW_PROFILE: "work" };
  const programArguments = [process.execPath, path.join(process.cwd(), "openclaw.mjs"), "gateway"];
  const stage = () => {
    native.read.mockResolvedValue({ programArguments, environment: profile, sourcePath: legacy });
    return stageSystemdService({ ...installArgs, env: profile, programArguments });
  };
  return { unit, installArgs, environment, name, legacy, profile, programArguments, stage };
}

it.skipIf(process.platform !== "linux")(
  "serializes a legacy profile restart with explicit lifecycle operations",
  async () => {
    const { profile, name, legacy, installArgs, programArguments } = await legacyProfile();
    const entered = createDeferred();
    const release = createDeferred();
    native.read.mockResolvedValue({ programArguments, environment: profile, sourcePath: legacy });
    native.active.mockResolvedValue({ ok: true, value: true });
    native.exec.mockImplementation(async (_, args) => {
      if (args[0] === "restart") {
        entered.resolve();
        await release.promise;
      }
      return nativeExit(args[0] === "is-enabled" ? "enabled" : "");
    });
    const install = withGatewayServiceOperationLock(profile, () =>
      installSystemdService({ ...installArgs, env: profile, programArguments }),
    );
    await Promise.race([entered.promise, install]);
    const competing = vi.fn(async () => {});
    const other = withGatewayServiceOperationLock(
      { ...profile, OPENCLAW_SYSTEMD_UNIT: name },
      competing,
    );
    try {
      await setTimeout(150);
      expect(competing).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([install, other]);
    }
    expect(competing).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform !== "linux").each(["legacy", "canonical"])(
  "keeps the manager-selected %s file through staging and failed reinstall rollback",
  async (kind) => {
    const fixture = await legacyProfile();
    const { installArgs, profile, programArguments, environment } = fixture;
    if (kind === "canonical") {
      native.paths = [
        ...new Set([
          path.join(profile.HOME, "unit-overrides"),
          path.dirname(fixture.unit),
          path.join(profile.HOME, "runtime/systemd/transient"),
          ...native.paths.filter((dir) => !dir.endsWith("/generator.early")),
        ]),
      ];
    }
    const name = kind === "canonical" ? "openclaw-gateway-work.service" : fixture.name;
    const legacy = path.join(path.dirname(fixture.legacy), name);
    if (legacy !== fixture.legacy) {
      await fs.rename(fixture.legacy, legacy);
    }
    const env = { ...profile, XDG_CONFIG_HOME: path.join(profile.HOME, "other config") };
    native.read.mockResolvedValue({
      programArguments,
      environment: profile,
      sourcePath: legacy,
      definitionPaths: [legacy],
    });
    native.active.mockResolvedValue({ ok: true, value: true });
    let refuseRestart = true;
    native.exec.mockImplementation(async (_, args) => {
      if (kind === "canonical" && args[0] === "show-environment") {
        return nativeExit("XDG_CONFIG_HOME=" + env.XDG_CONFIG_HOME + "\n");
      }
      if (args[0] === "restart" && refuseRestart) {
        refuseRestart = false;
        return { ...nativeExit(), code: 1, stderr: "start refused" };
      }
      if (args.some((arg) => arg.includes("TimeoutStopUSec"))) {
        return nativeExit(
          "LoadState=loaded\nAfter=network-online.target\nWants=network-online.target\nRestartUSec=5s\nKillMode=mixed\nTimeoutStopUSec=330s\nDelegate=yes\nDelegateSubgroup=gateway\n",
        );
      }
      return nativeExit(args[0] === "is-enabled" ? "enabled" : "");
    });
    const before = await fs.readFile(legacy);
    const input = { ...installArgs, env, programArguments };
    await expect(stageSystemdService(input)).resolves.toEqual({ unitPath: legacy });
    expect(await fs.readFile(`${legacy}.bak`)).toEqual(before);
    const staged = await fs.readFile(legacy);
    const stagedEnvironment = await fs.readFile(environment);
    await expect(
      installSystemdService({
        ...input,
        description: "replacement",
        environment: { ...input.environment, SERVICE_VALUE: "replacement" },
      }),
    ).rejects.toThrow("start refused");
    expect(await fs.readFile(legacy)).toEqual(staged);
    expect(await fs.readFile(environment)).toEqual(stagedEnvironment);
    expect(await fs.readFile(`${legacy}.bak`)).toEqual(before);
    await expect(
      fs.stat(path.join(env.XDG_CONFIG_HOME, "systemd/user", name)),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    const observed = {
      programArguments,
      environment: profile,
      sourcePath: legacy,
      definitionPaths: [legacy],
    };
    const audit = await auditGatewayServiceConfig({ env, command: observed, platform: "linux" });
    expect(audit.definitionUnmanaged).toBeUndefined();
    expect(audit.definitionDriftError).toBeUndefined();
    expect(
      native.exec.mock.calls.some(([, args]) => args.includes("show") && args.includes(name)),
      "audit must query the selected unit",
    ).toBe(true);
    const recoveries = ["compensate", "receipt"];
    for (const recovery of recoveries) {
      const context = { env, command: observed, assertCurrent: () => {} };
      const capture = await captureGatewayServiceDefinitionBackup(context);
      expect(capture.receipt.files.map((file) => file.sourcePath)).toEqual([legacy, environment]);
      await stageSystemdService({
        ...input,
        env,
        description: "transactional replacement",
        environment: { ...input.environment, SERVICE_VALUE: "transaction" },
        definitionTransaction: capture.hooks,
      });
      expect(await fs.readFile(legacy)).not.toEqual(staged);
      expect(await fs.readFile(environment)).not.toEqual(stagedEnvironment);
      if (recovery === "receipt") {
        const retained = { ...context, receipt: capture.receipt };
        await verifyGatewayServiceDefinitionBackup(retained);
        await restoreGatewayServiceDefinitionBackup(retained);
      } else {
        await expect(capture.compensate()).resolves.toBe(true);
      }
      expect(await fs.readFile(legacy)).toEqual(staged);
      expect(await fs.readFile(environment)).toEqual(stagedEnvironment);
    }
  },
);

it.skipIf(process.platform !== "linux").each(["package", "custom-pair"])(
  "preserves a %s unit outside the manager configuration directory",
  async (layout) => {
    const { profile, name, legacy, installArgs, programArguments } = await legacyProfile();
    const target = path.join(profile.HOME, ".local/share/systemd/user", name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(legacy, target);
    if (layout === "custom-pair") {
      native.paths = [path.dirname(target) + ".control", path.dirname(target)];
    } else {
      native.paths.push(path.dirname(target));
    }
    native.read.mockResolvedValue({
      programArguments,
      environment: profile,
      sourcePath: target,
    });
    native.exec.mockResolvedValue(nativeExit());
    const before = await fs.readFile(target);
    await expect(
      stageSystemdService({
        ...installArgs,
        env: { ...profile, XDG_CONFIG_HOME: path.join(profile.HOME, "empty") },
        programArguments,
      }),
    ).rejects.toThrow("not a managed user configuration file");
    expect(await fs.readFile(target)).toEqual(before);
    await expect(fs.stat(target + ".bak")).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["openclaw-work.service", "openclaw-gateway-work.service"])(
  "refuses a legacy profile reinstall when the system owns %s",
  async (systemUnit) => {
    const { legacy, stage } = await legacyProfile();
    const before = await fs.readFile(legacy);
    native.checkSystemUnit.mockImplementation(async (unit) => {
      if (unit === systemUnit) {
        throw new Error("system service exists");
      }
    });
    await expect(stage()).rejects.toThrow("system service exists");
    expect(await fs.readFile(legacy)).toEqual(before);
    expect(native.exec).not.toHaveBeenCalled();
  },
);

it("keeps standalone reinstall independent of a stopped system instance", async () => {
  const { legacy, stage } = await legacyProfile();
  native.checkSystemUnit.mockImplementation(async (unit) => {
    if (unit === "openclaw-gateway-work@gateway.service") {
      throw new Error("separate system instance");
    }
  });
  await expect(stage()).resolves.toEqual({ unitPath: legacy });
});

it.skipIf(process.platform !== "linux")(
  "keeps the verified legacy unit selected from backup through staging",
  async () => {
    const { legacy, name, profile, programArguments } = await legacyProfile();
    const command = {
      programArguments,
      environment: { ...profile, OPENCLAW_SYSTEMD_UNIT: name },
      sourcePath: legacy,
      definitionPaths: [legacy],
    };
    await seedCompletedRuntimePinMigration(profile);
    native.exec.mockResolvedValue(nativeExit("LoadState=loaded"));
    const stage = (launcher?: "command") => {
      const inspected = launcher ? { ...command, managedOverrides: { launcher } } : command;
      native.read.mockResolvedValue(inspected);
      return reconcileGatewayServiceDefinition({
        env: profile,
        root: process.cwd(),
        command: inspected,
        expectedCommand: command,
        warn: vi.fn(),
        install: async (definitionTransaction) => {
          await stageSystemdService({
            env: profile,
            stdout: new PassThrough(),
            programArguments,
            environment: command.environment,
            definitionTransaction,
          });
        },
      });
    };
    const before = await fs.readFile(legacy);
    await expect(stage("command")).rejects.toThrow("ExecStart override");
    expect(await fs.readFile(legacy)).toEqual(before);
    const receipt = await stage();
    expect(receipt.files[0]?.sourcePath).toBe(legacy);
    expect(
      parseSystemdInlineEnvironment(await fs.readFile(legacy, "utf8")).OPENCLAW_SYSTEMD_UNIT,
    ).toBe(name);
    await expect(
      fs.stat(path.join(path.dirname(legacy), "openclaw-gateway-work.service")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["standalone", "root options"])("refreshes a legacy profile with %s", async (kind) => {
  const { profile, legacy, programArguments, stage } = await legacyProfile();
  if (kind === "standalone") {
    const executable = path.join(profile.HOME, "openclaw");
    await fs.writeFile(executable, "", { mode: 0o755 });
    await fs.mkdir(path.join(profile.HOME, "runtime"));
    await fs.writeFile(
      path.join(profile.HOME, "manifest.json"),
      JSON.stringify(standaloneManifestFixture("jit", "openclaw", "2026.12.10", "1.4.4")),
    );
    programArguments.splice(0, 2, executable);
  } else {
    programArguments.splice(2, 0, "--log-level", "debug");
  }
  await expect(stage()).resolves.toEqual({ unitPath: legacy });
  if (kind === "standalone") {
    await fs.rmdir(path.join(profile.HOME, "runtime"));
    await expect(stage()).rejects.toThrow("standalone installation is incomplete");
  }
});

it("leaves a legacy profile client command untouched", async () => {
  const { legacy, profile, programArguments, installArgs } = await legacyProfile();
  native.read.mockResolvedValue({
    programArguments: [...programArguments, "health"],
    environment: profile,
    sourcePath: legacy,
  });
  const before = await fs.readFile(legacy);
  await expect(
    stageSystemdService({ ...installArgs, env: profile, programArguments }),
  ).rejects.toThrow("The service was left unchanged because its command doesn’t start a Gateway.");
  expect(await fs.readFile(legacy)).toEqual(before);
});

it("does not replace a legacy profile unit based on a different file", async () => {
  const { legacy, profile, name, programArguments, installArgs } = await legacyProfile();
  const sourcePath = path.join(profile.HOME, name);
  await fs.writeFile(sourcePath, `[Service]\nExecStart=${programArguments.join(" ")}\n`);
  native.read.mockResolvedValue({
    programArguments,
    environment: profile,
    sourcePath,
    definitionPaths: [sourcePath],
  });
  const before = await fs.readFile(legacy);
  await expect(
    stageSystemdService({ ...installArgs, env: profile, programArguments }),
  ).rejects.toThrow(
    "A different service file is in use. OpenClaw left this file unchanged. Run openclaw --profile work gateway status to see the active file.",
  );
  expect(await fs.readFile(legacy)).toEqual(before);
});

it("refuses an unknown legacy launcher without suggesting a service override", async () => {
  const { stage, programArguments, profile } = await legacyProfile();
  programArguments.splice(0, 2, path.join(profile.HOME, "wrapper"));
  await expect(stage()).rejects.toThrow("Check the service command");
});

it.each([false, true])(
  "reinstalls a legacy profile twice without changing its saved override (saved=%s)",
  async (hasOverride) => {
    const { unit, installArgs, name, legacy, profile, programArguments } = await legacyProfile();
    native.active.mockResolvedValue({ ok: true, value: true });
    native.exec.mockImplementation(async (_, args) =>
      nativeExit(args[0] === "is-enabled" ? "enabled" : ""),
    );
    const override = hasOverride ? name : undefined;
    let savedEnv: Record<string, string> = hasOverride
      ? { ...profile, OPENCLAW_SYSTEMD_UNIT: name }
      : profile;
    for (let pass = 0; pass < 2; pass++) {
      native.read.mockResolvedValue({
        programArguments,
        environment: savedEnv,
        sourcePath: legacy,
      });
      const before = await fs.readFile(legacy, "utf8");
      const result = await installSystemdService({
        ...installArgs,
        env: profile,
        environment: { ...profile, OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-work.service" },
        programArguments,
      });
      expect(result.unitPath).toBe(legacy);
      expect(await fs.readFile(`${legacy}.bak`, "utf8")).toBe(before);
      const saved = parseSystemdInlineEnvironment(await fs.readFile(legacy, "utf8"));
      expect(saved.OPENCLAW_PROFILE).toBe("work");
      expect(saved.OPENCLAW_SYSTEMD_UNIT).toBe(override);
      savedEnv = { ...profile, ...saved };
    }
    const restarts = native.exec.mock.calls.filter(([, args]) => args[0] === "restart");
    expect(restarts.map(([, args]) => args[1])).toEqual([name, name]);
    await expect(
      fs.stat(path.join(path.dirname(unit), "openclaw-gateway-work.service")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each([false, true])(
  "retains generated input referenced by a concurrent unit edit (replacement=%s)",
  async (replacement) => {
    const { unit, environment, installArgs } = await createInstallFixture();
    await fs.rm(environment);
    const rename = fs.rename.bind(fs);
    let edited = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      await rename(source, destination);
      if (destination === unit && !edited) {
        edited = true;
        const contents = `${await fs.readFile(unit, "utf8")}# concurrent edit\n`;
        const target = replacement ? `${unit}.operator` : unit;
        await fs.writeFile(target, contents, { mode: 0o600 });
        if (replacement) {
          await rename(target, unit);
        }
      }
    });

    await expect(stageSystemdService(installArgs)).rejects.toThrow(
      "Service files changed during installation",
    );
    expect(await fs.readFile(unit, "utf8")).toContain("# concurrent edit");
    expect(await fs.readFile(unit, "utf8")).toContain(environment);
    expect(await fs.readFile(environment, "utf8")).toContain("SERVICE_VALUE=candidate");
  },
);

it("activates a repaired unit once when its previous executable exhausted the start limit", async () => {
  const { installArgs, unit } = await createInstallFixture();
  let limited = true;
  let starts = 0;
  native.active.mockResolvedValue({ ok: true, value: false });
  native.exec.mockImplementation(async (_env, args) => {
    if (args[0] === "reset-failed" && args[1] === path.basename(unit)) {
      limited = false;
    }
    if (args[0] === "restart") {
      starts++;
      if (limited) {
        return nativeExit("", "Start request repeated too quickly.", 1);
      }
    }
    return nativeExit(args[0] === "is-enabled" ? "enabled" : "");
  });
  await installSystemdService(installArgs);
  expect(starts).toBe(1);
  expect(await fs.readFile(unit, "utf8")).toContain("/prefix-b/");
});

it.each(["success", "failure", "interruption"] as const)(
  "keeps cached candidate inputs until rollback reload confirms restoration (%s)",
  async (reload) => {
    const {
      legacy: unit,
      profile,
      programArguments,
      environment,
      installArgs,
    } = await legacyProfile();
    await fs.rm(environment);
    const original = await fs.readFile(unit, "utf8");
    let cachedUnit = original;
    native.read.mockResolvedValue({ programArguments, environment: profile, sourcePath: unit });
    native.checkSystemUnit.mockImplementation(async (name) => {
      if (name === "openclaw-gateway-work@gateway.service") {
        throw new Error("separate system instance");
      }
    });
    let activationFailed = false;
    let restartedOriginal = false;
    let inputPresentAtReload = false;
    const warnings: string[] = [];
    native.active.mockResolvedValue({ ok: true, value: true });
    native.exec.mockImplementation(async (_env, args) => {
      if (args[0] === "daemon-reload") {
        const diskUnit = await fs.readFile(unit, "utf8");
        if (activationFailed) {
          expect(diskUnit).toBe(original);
          expect(native.checkSystemUnit.mock.calls.map(([name]) => name)).toEqual(
            expect.arrayContaining(["openclaw-work.service", "openclaw-gateway-work.service"]),
          );
          inputPresentAtReload = await fs.stat(environment).then(
            () => true,
            () => false,
          );
          if (reload !== "success") {
            return {
              code: 1,
              termination: reload === "failure" ? "exit" : "signal",
              stdout: "",
              stderr: `rollback reload ${reload}`,
            };
          }
        }
        cachedUnit = diskUnit;
      }
      if (args[0] === "restart" && activationFailed) {
        restartedOriginal = cachedUnit === original;
      }
      if (args[0] === "restart" && !activationFailed) {
        expect(cachedUnit).toContain(environment);
        native.checkSystemUnit.mockClear();
        activationFailed = true;
        return { code: 1, termination: "exit", stdout: "", stderr: "candidate failed" };
      }
      return nativeExit(args[0] === "is-enabled" ? "enabled" : "");
    });
    const installation = withGatewayServiceUpdateAuthority(
      undefined,
      () =>
        installSystemdService({
          ...installArgs,
          env: profile,
          programArguments,
          warn: (message) => warnings.push(message),
        }),
      { updateOwned: false },
    );
    await expect(installation).rejects.toThrow("candidate failed");
    expect(await fs.readFile(unit, "utf8")).toBe(original);
    expect(inputPresentAtReload).toBe(true);
    if (reload === "success") {
      expect(restartedOriginal).toBe(true);
      expect(cachedUnit).toBe(original);
      await expect(fs.stat(environment)).rejects.toMatchObject({ code: "ENOENT" });
      expect(warnings).toEqual([]);
    } else {
      expect(cachedUnit).toContain(environment);
      expect(await fs.readFile(environment, "utf8")).toContain("SERVICE_VALUE=candidate");
      expect(warnings.join("\n")).toContain("retained");
      expect(warnings.join("\n")).toContain(environment);
      expect(warnings.join("\n")).toContain("Retry");
    }
  },
);

it("retries a failed rollback reload before retiring retained generated inputs", async () => {
  const { env, unit, environment, originals } = await createInstallFixture();
  await fs.rm(environment);
  const warnings: string[] = [];
  await withSystemdDefinitionMutation(
    env,
    env,
    async (mutation) => {
      await mutation.publish(environment, "SERVICE_VALUE=candidate\n", 0o600);
      await mutation.publish(unit, `[Service]\nEnvironmentFile=${environment}\n`, 0o600);
      native.exec.mockResolvedValueOnce(nativeExit("", "reload failed", 1));
      await expect(mutation.restoreAll()).rejects.toThrow("reload was not confirmed");
      expect(await fs.readFile(unit, "utf8")).toBe(originals.get(unit));
      expect(await fs.readFile(environment, "utf8")).toContain("SERVICE_VALUE=candidate");
      native.exec.mockImplementationOnce(async (_env, args) => {
        expect(args).toEqual(["daemon-reload"]);
        expect(await fs.readFile(unit, "utf8")).toBe(originals.get(unit));
        expect(await fs.readFile(environment, "utf8")).toContain("SERVICE_VALUE=candidate");
        return { code: 0, termination: "exit", stdout: "", stderr: "" };
      });
      await expect(mutation.restoreAll()).resolves.toBe(true);
      await expect(fs.stat(environment)).rejects.toMatchObject({ code: "ENOENT" });
    },
    { warn: (message) => warnings.push(message) },
  );
  expect(warnings).toHaveLength(1);
});

it.each([
  { enabled: "enabled", running: true, failure: "activation" },
  { enabled: "disabled", running: false, failure: "activation" },
  { enabled: "enabled-runtime", running: true, failure: "activation" },
  { enabled: "enabled", running: true, failure: "availability-read" },
  { enabled: "enabled", running: true, failure: "definition-read" },
  { enabled: "enabled", running: true, failure: "policy-read" },
])("preserves the previous prefix and native policy after $failure ($enabled)", async (prior) => {
  const { unit, originals, installArgs } = await createInstallFixture();
  let enabled = prior.enabled;
  let running = prior.running;
  let failed = false;
  let current = true;
  const revoke = () => {
    current = false;
    assertGatewayServiceUpdateCurrent();
  };
  if (prior.failure === "availability-read") {
    native.available.mockImplementationOnce(async () => revoke());
  }
  if (prior.failure === "definition-read") {
    native.read.mockImplementationOnce(async () => {
      revoke();
      return null;
    });
  }
  native.active.mockImplementation(async () => ({ ok: true, value: running }));
  native.exec.mockImplementation(async (_env, args) => {
    let stdout = "";
    if (args[0] === "is-enabled") {
      if (prior.failure === "policy-read") {
        revoke();
      }
      stdout = enabled;
    }
    if (args[0] === "enable") {
      enabled = args.includes("--runtime") ? "enabled-runtime" : "enabled";
    }
    if (args[0] === "disable") {
      enabled = "disabled";
    }
    if (args[0] === "stop") {
      running = false;
    }
    if (args[0] === "restart") {
      if (!failed) {
        expect(await fs.readFile(unit, "utf8")).toContain("/prefix-b/");
        running = false;
        failed = true;
        return { code: 1, termination: "exit", stdout: "", stderr: "candidate failed" };
      }
      expect(await fs.readFile(unit, "utf8")).toBe(originals.get(unit));
      running = true;
    }
    return { code: 0, termination: "exit", stdout, stderr: "" };
  });
  const installation = withGatewayServiceUpdateAuthority(
    () => {
      if (!current) {
        throw new Error("Doctor custody revoked during service preparation");
      }
    },
    () => installSystemdService(installArgs),
    { updateOwned: false, assertRecoveryCurrent: () => {} },
  );
  if (prior.failure === "activation") {
    await expect(installation).rejects.toThrow("candidate failed");
  } else {
    await expect(installation).rejects.toMatchObject({
      code: "service-authority-revoked",
      outcome: "unchanged",
    });
    expect(native.exec.mock.calls.every(([, args]) => args[0] === "is-enabled")).toBe(true);
  }
  for (const [file, contents] of originals) {
    expect(await fs.readFile(file, "utf8")).toBe(contents);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  }
  expect({ enabled, running }).toEqual({ enabled: prior.enabled, running: prior.running });
});

it.each(["publication", "activation"])(
  "leaves %s interruption recovery to the definition transaction",
  async (failure) => {
    const { unit, environment, originals, installArgs } = await createInstallFixture();
    let current = true;
    const revoke = () => {
      current = false;
      assertGatewayServiceUpdateCurrent();
    };
    native.exec.mockImplementation(async (_env, args) => {
      assertGatewayServiceUpdateCurrent();
      if (failure === "activation" && args[0] === "restart") {
        revoke();
      }
      return { code: 0, termination: "exit", stdout: "", stderr: "" };
    });
    const check = async () => {
      assertGatewayServiceUpdateCurrent();
    };
    const installation = withGatewayServiceUpdateAuthority(
      () => {
        if (!current) {
          throw new Error("Doctor custody revoked during transaction-owned installation");
        }
      },
      () =>
        installSystemdService({
          ...installArgs,
          definitionTransaction: {
            assertCurrent: assertGatewayServiceUpdateCurrent,
            beforeWrite: check,
            filePrepared: check,
            fileWritten: async (file) => {
              if (failure === "publication" && file === unit) {
                revoke();
              }
              await check();
            },
            taskPrepared: check,
            taskWritten: check,
          },
        }),
      { updateOwned: false, assertRecoveryCurrent: () => {} },
    );
    await expect(installation).rejects.toMatchObject({
      code: "service-authority-revoked",
      outcome: undefined,
    });
    expect(await fs.readFile(unit, "utf8")).toContain("/prefix-b/");
    expect(await fs.readFile(environment, "utf8")).toContain("SERVICE_VALUE=candidate");
    expect(await fs.readFile(`${unit}.bak`, "utf8")).toBe(originals.get(unit));
    expect(native.exec.mock.calls.map(([, args]) => args[0])).toEqual(
      failure === "publication" ? [] : ["daemon-reload", "enable", "reset-failed", "restart"],
    );
  },
);

it.each([
  ["stops the replacement", "exit", ["stop", "recovery hook", "start"]],
  ["cannot stop the replacement", "stop-fails", ["stop"]],
] as const)(
  "runs the caller's recovery hook only when rollback %s, before the previous unit starts",
  async (_name, rollback, expected) => {
    const { installArgs } = await createInstallFixture();
    const events: string[] = [];
    native.active.mockResolvedValue({ ok: true, value: true });
    native.exec.mockImplementation(async (_env, args) => {
      if (args[0] === "restart") {
        return { code: 1, termination: "exit", stdout: "", stderr: "candidate failed" };
      }
      if (args[0] === "stop" || args[0] === "start") {
        events.push(args[0]);
        if (args[0] === "stop" && rollback === "stop-fails") {
          return { code: 1, termination: "exit", stdout: "", stderr: "stop timed out" };
        }
      }
      return nativeExit(args[0] === "is-enabled" ? "enabled" : "");
    });

    await expect(
      installSystemdService({
        ...installArgs,
        beforeRecovery: async () => {
          events.push("recovery hook");
        },
      }),
    ).rejects.toThrow("candidate failed");
    expect(events).toEqual(expected);
  },
);
