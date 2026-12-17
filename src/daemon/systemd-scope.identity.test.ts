import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as gatewayLock from "../infra/gateway-lock.js";
import * as sqlite from "../infra/sqlite-worker-identity.js";
import * as native from "./exec-file.js";
import {
  ServiceInspectionError,
  ServiceOwnershipRefusalError,
  SystemdInspectionTimeout,
  SystemdServiceAccountRefusalError,
  type SystemdServiceAccountMismatch,
} from "./service-inspection-error.js";
import { withGatewayServiceUpdateAuthority } from "./service-update-authority.js";
import * as manager from "./systemd-command-query.js";
import * as systemdExec from "./systemd-exec.js";
import { createSystemdExecFixture, nativeExit } from "./systemd-exec.test-support.js";
import * as loadedRuntime from "./systemd-loaded-runtime.js";
import {
  assertNoSystemGatewayOwnership,
  assertNoSystemGatewayOwnershipForActivation,
  findSystemdGatewayInstallation,
  findSystemdGatewayScope,
} from "./systemd-scope.js";
import * as serviceFiles from "./systemd-service-files.js";
import * as systemdSystem from "./systemd-system.js";
import { findInstalledSystemdGatewayScope, isNonFatalSystemdInstallProbeError } from "./systemd.js";

const findServices = vi.hoisted(() =>
  vi.fn<typeof import("./inspect.js").findSystemGatewayServices>(async () => []),
);
vi.mock("./inspect.js", () => ({ findSystemGatewayServices: () => findServices() }));
const readCommand = vi.hoisted(() => ({ refusal: undefined as Error | undefined }));
vi.mock("./systemd-service-files.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./systemd-service-files.js")>();
  return {
    ...original,
    readSystemdServiceExecStart: (
      ...args: Parameters<typeof original.readSystemdServiceExecStart>
    ) =>
      readCommand.refusal
        ? Promise.reject(readCommand.refusal)
        : original.readSystemdServiceExecStart(...args),
  };
});
const HOME = "/tmp/openclaw-test-home";
const systemPath = (name: string) => `/etc/systemd/system/${name}.service`;
const userPath = (name: string) => `${HOME}/.config/systemd/user/${name}.service`;
const findScope = (profile?: string, override?: string) =>
  findInstalledSystemdGatewayScope({
    HOME,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
    OPENCLAW_PROFILE: profile,
    OPENCLAW_SYSTEMD_UNIT: override,
  });
let files: string[];
let managerDirectories: string[];
const query = vi.fn(async () => [managerDirectories]);
const close = vi.fn(async () => {});

function marker(name: string) {
  findServices.mockResolvedValue([
    {
      platform: "linux",
      label: `${name}.service`,
      detail: `unit: ${systemPath(name)}`,
      sourcePath: systemPath(name),
      scope: "system",
      marker: "openclaw",
    },
  ]);
}

beforeEach(() => {
  vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation").mockResolvedValue({
    kind: "not-loaded",
  });
  vi.spyOn(native, "execFileUtf8").mockImplementation(
    createSystemdExecFixture(
      async () => {
        throw new Error("Unexpected native command during identity discovery");
      },
      { useScenarioResponse: false },
    ),
  );
  readCommand.refusal = undefined;
  files = [];
  managerDirectories = [`${HOME}/.config/systemd/user`];
  query.mockReset().mockImplementation(async () => [managerDirectories]);
  close.mockReset().mockResolvedValue();
  vi.spyOn(manager, "createSystemdCommandQuery").mockResolvedValue({
    query,
    close,
    destination: "org.freedesktop.systemd1",
    binding: undefined,
  });
  findServices.mockReset().mockResolvedValue([]);
  vi.spyOn(fs, "access").mockImplementation(async (file) => {
    if (!files.includes(String(file))) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
  });
});
afterEach(() => vi.restoreAllMocks());

it.runIf(process.platform === "linux")(
  "skips the manager when neither systemd nor the unit exists",
  async () => {
    vi.spyOn(fs, "lstat").mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
    const createQuery = vi
      .spyOn(manager, "createSystemdCommandQuery")
      .mockRejectedValue(new Error("unavailable"));
    const env = { HOME, OPENCLAW_SYSTEMD_UNIT: "fixture" };
    await expect(
      serviceFiles.readSystemdServiceExecStart(env, { checkDeadline: () => 5000 }),
    ).resolves.toBeNull();
    expect(createQuery).not.toHaveBeenCalled();
    expect(findServices).toHaveBeenCalledOnce();
  },
);

it("stops comparing installation paths after the account lookup expires", async () => {
  const account = vi.spyOn(os, "userInfo");
  const resolve = vi.spyOn(fsSync.realpathSync, "native");
  const checkDeadline = () => {
    if (resolve.mock.calls.length) {
      throw new Error("expired");
    }
    return 100;
  };
  await expect(findSystemdGatewayScope({}, "system", { checkDeadline })).rejects.toThrow("expired");
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(account).toHaveBeenCalledTimes(1);
});

it("stops unit discovery after an expired user probe", async () => {
  const checkDeadline = () => {
    if (vi.mocked(fs.access).mock.calls.length) {
      throw new Error("expired");
    }
    return 100;
  };
  await expect(
    findInstalledSystemdGatewayScope({ HOME, OPENCLAW_SYSTEMD_UNIT: "fixture" }, { checkDeadline }),
  ).rejects.toThrow("expired");
  expect(fs.access).toHaveBeenCalledExactlyOnceWith(userPath("fixture"));
});

it.each([
  ["user", "EACCES"],
  ["system", "EACCES"],
])("reports %s unit inspection failure %s instead of absence", async (scope, code) => {
  const unitPath = (scope === "user" ? userPath : systemPath)("openclaw-gateway");
  const inspectionError = Object.assign(new Error("unit inspection failed"), { code });
  vi.spyOn(fs, "access").mockImplementation(async (file) => {
    throw String(file) === unitPath
      ? inspectionError
      : Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });

  await expect(findScope()).rejects.toBe(inspectionError);
});

type Source = "user" | "system" | "marker" | "aliases";
type SelectionCase = [string | undefined, string | undefined, string, Source, boolean?, string?];
const template = "openclaw@gateway.service";
const nodeName = "openclaw-node-work";
const aliases = ["openclaw-node", "openclaw-gateway", "openclaw-gateway-lisa"].map(userPath);
const selectionCases: SelectionCase[] = [
  [undefined, undefined, "openclaw", "marker"],
  ["lisa", undefined, "openclaw-lisa", "system"],
  ["lisa", "openclaw-node", "openclaw-node", "system"],
  ["lisa", "openclaw-gateway-lisa", "openclaw-gateway-lisa", "user"],
  [undefined, template, "openclaw@", "system"],
  [undefined, template, "openclaw@", "marker"],
  ["lisa", undefined, "openclaw-darlene", "marker", false],
  ["Lisa", undefined, "openclaw-gateway-lisa", "marker", false],
  [undefined, undefined, "my-custom-gateway", "marker", false],
  [undefined, "my-gateway", "my-gateway@", "marker", false],
  [undefined, "my-gateway", "my-gateway@gateway", "marker", false],
  [undefined, template, "openclaw@other", "marker", false],
  [undefined, "openclaw-node", "openclaw-darlene", "marker", false],
  ["node", undefined, "", "aliases", false],
  ["gateway", undefined, "", "aliases", false],
  ["gateway-lisa", undefined, "", "aliases", false],
  ...(["user", "system"] as const).flatMap((scope): SelectionCase[] => [
    ["node-work", undefined, nodeName, scope, true, "gateway"],
    ["node-work", undefined, nodeName, scope, false, "node"],
    ["work", nodeName, nodeName, scope, true, "node"],
  ]),
];
function mockGatewayUnitFile(kind = "gateway") {
  vi.spyOn(fs, "readFile").mockResolvedValue(
    `[Service]\nExecStart=/usr/bin/openclaw gateway\nEnvironment=OPENCLAW_SERVICE_KIND=${kind}\n`,
  );
}

it.each(selectionCases)(
  "selects only the owned identity: profile=%s override=%s name=%s source=%s found=%s kind=%s",
  async (profile, override, name, source, found, kind) => {
    if (name === "openclaw@") {
      const account = { username: "other", uid: 1000, gid: 1000, homedir: HOME, shell: "/bin/sh" };
      vi.spyOn(os, "userInfo").mockReturnValue(account);
    }
    const scope = source === "user" ? "user" : "system";
    const unitPath = (scope === "user" ? userPath : systemPath)(name);
    files = source === "aliases" ? aliases : source === "marker" ? [] : [unitPath];
    if (source === "marker") {
      marker(name);
    }
    if (source !== "aliases") {
      mockGatewayUnitFile(kind);
    }
    const selected = {
      scope,
      unitName: name === "openclaw@" ? template : `${name}.service`,
      unitPath,
    };
    await expect(findScope(profile, override)).resolves.toEqual(found !== false ? selected : null);
  },
);

it("keeps a canonical user service independent of an inactive legacy system service", async () => {
  mockGatewayUnitFile();
  files = [userPath("openclaw-gateway-work"), systemPath("openclaw-work")];
  vi.spyOn(serviceFiles, "readSystemdServiceExecStart").mockResolvedValue({
    programArguments: ["/usr/bin/node", import.meta.filename, "gateway"],
    environment: { HOME, OPENCLAW_PROFILE: "work", OPENCLAW_STATE_DIR: "/var/lib/separate" },
  });
  await expect(
    findSystemdGatewayInstallation(
      { HOME, OPENCLAW_PROFILE: "work" },
      { requireExclusiveState: true },
    ),
  ).resolves.toMatchObject({ kind: "user", user: { unitName: "openclaw-gateway-work.service" } });
});

it("keeps ordinary activation on the selected name but checks peers for an update", async () => {
  const env = { HOME, OPENCLAW_PROFILE: "work", OPENCLAW_SYSTEMD_UNIT: "openclaw-work.service" };
  const check = vi
    .spyOn(systemdSystem, "assertNoSystemSystemdOwnership")
    .mockImplementation(async (unit) => {
      if (unit !== env.OPENCLAW_SYSTEMD_UNIT) {
        throw new ServiceOwnershipRefusalError("systemd-competing-managers");
      }
    });
  const activate = () => assertNoSystemGatewayOwnershipForActivation(env);
  await expect(activate()).resolves.toBeUndefined();
  await expect(withGatewayServiceUpdateAuthority(undefined, activate)).rejects.toMatchObject({
    reason: "systemd-competing-managers",
  });
  check.mockRejectedValueOnce(new Error("same-name owner"));
  await expect(activate()).rejects.toThrow("same-name owner");
});

it("keeps the selected user unit but checks its current system name before writes", async () => {
  const legacy = "openclaw-work";
  const current = "openclaw-gateway-work";
  const env = { HOME, OPENCLAW_PROFILE: "work", OPENCLAW_SYSTEMD_UNIT: legacy };
  files = [userPath(legacy), userPath(current), systemPath(current)];
  const ownership = { requireExclusiveState: true };
  const read = vi
    .spyOn(serviceFiles, "readSystemdServiceExecStart")
    .mockImplementation(async (_, options) => ({
      environment: { HOME, OPENCLAW_PROFILE: "work" },
      programArguments: [
        "/usr/bin/node",
        import.meta.filename,
        "gateway",
        ...(options?.systemdReadTarget?.unitName.includes("@")
          ? []
          : ["--port", options?.systemdReadTarget?.scope === "system" ? "19003" : "19002"]),
      ],
      sourcePath: options?.systemdReadTarget?.unitPath,
    }));
  await expect(findSystemdGatewayInstallation(env, ownership)).resolves.toMatchObject({
    kind: "dueling",
    user: { unitPath: userPath(legacy) },
    system: { unitPath: systemPath(current) },
  });
  await expect(findSystemdGatewayInstallation(env)).resolves.toMatchObject({ kind: "user" });
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const systemctl = vi.spyOn(systemdExec, "execSystemctl").mockResolvedValue(nativeExit("loaded"));
  const assertUnowned = systemdSystem.assertNoSystemSystemdOwnership;
  const check = vi
    .spyOn(systemdSystem, "assertNoSystemSystemdOwnership")
    .mockImplementation(async (unit, timeout, options) => {
      if (!options?.requireLoaded) {
        await assertUnowned(unit, timeout);
      }
    })
    .mockResolvedValueOnce();
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toMatchObject({
    ownership: { unitName: `${current}.service` },
  });
  expect(check.mock.calls.map(([unit]) => unit)).toEqual([
    `${legacy}.service`,
    `${current}.service`,
  ]);
  const separate = {
    programArguments: ["/opt/deployment/wrapper", "gateway"],
    environment: { ...env, OPENCLAW_STATE_DIR: "/var/lib/separate" },
    sourcePath: systemPath(current),
  };
  const database = vi
    .spyOn(sqlite, "readDatabasePathIdentity")
    .mockImplementation(async (canonicalPath) => ({
      canonicalPath,
      key: canonicalPath.includes("separate") ? "file:1:2" : "file:1:1",
    }));
  vi.spyOn(loadedRuntime, "readLoadedSystemdServiceRuntime").mockResolvedValue({
    status: "running",
    pid: 42,
  });
  const owner = { pid: 42, port: 19003, createdAt: "2026-01-01", stateDir: "/var/lib/separate" };
  const lock = vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue(owner);
  const checkWrapper = () => {
    check.mockResolvedValueOnce();
    read.mockResolvedValueOnce(separate);
    return assertNoSystemGatewayOwnership(env);
  };
  await expect(checkWrapper()).resolves.toBeUndefined();
  const inspection = { managerUid: 1001, assertCurrent: vi.fn() };
  read
    .mockImplementationOnce(async (_, options) => (options?.loadForInspection ? null : separate))
    .mockImplementationOnce(async (_, options) =>
      options?.loadForInspection === inspection
        ? { ...separate, environment: env, sourcePath: userPath(legacy) }
        : null,
    );
  await expect(
    findSystemdGatewayInstallation(env, {
      ...ownership,
      requireLoaded: true,
      loadForInspection: inspection,
    }),
  ).resolves.toMatchObject({ kind: "user", user: { unitPath: userPath(legacy) } });
  database.mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
  await expect(checkWrapper()).rejects.toThrow("separate data folders");
  lock.mockResolvedValueOnce({ ...owner, stateDir: HOME });
  await expect(checkWrapper()).rejects.toThrow("startup script");
  lock.mockResolvedValueOnce({ ...owner, pid: 43 });
  await expect(checkWrapper()).rejects.toMatchObject({ reason: "systemd-competing-managers" });
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toMatchObject({
    ownership: { unitName: `${legacy}.service` },
  });
  check.mockResolvedValueOnce();
  read.mockRejectedValueOnce(new ServiceOwnershipRefusalError("systemd-account-refused"));
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toMatchObject({
    reason: "systemd-competing-managers",
  });
  for (const command of [
    { ...separate, stateIdentityUnverified: true as const },
    { ...separate, programArguments: ["/opt/deployment/wrapper", "--profile"] },
  ]) {
    check.mockResolvedValueOnce();
    read.mockResolvedValueOnce(command);
    await expect(assertNoSystemGatewayOwnership(env)).rejects.toMatchObject({
      reason: "systemd-competing-managers",
    });
  }
  const runtimeUnit = `/run/systemd/system/${current}.service`;
  files = [userPath(legacy), runtimeUnit];
  await expect(findSystemdGatewayInstallation(env, ownership)).resolves.toMatchObject({
    kind: "dueling",
    system: { unitPath: runtimeUnit },
  });
  vi.mocked(fs.access)
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(Object.assign(new Error("cannot inspect unit"), { code: "EACCES" }));
  await expect(findSystemdGatewayInstallation(env, ownership)).rejects.toMatchObject({
    reason: "systemd-competing-managers",
  });
  const instance = systemPath(`${current}@gateway`);
  files = [userPath(legacy), systemPath(current), instance];
  read.mockResolvedValueOnce({ ...separate, foreignServiceAccount: "other" });
  await expect(findSystemdGatewayInstallation(env, ownership)).resolves.toMatchObject({
    kind: "dueling",
    system: { unitName: `${current}@gateway.service` },
  });
  check.mockResolvedValueOnce();
  read.mockResolvedValueOnce({ ...separate, foreignServiceAccount: "other" });
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toMatchObject({
    reason: "systemd-competing-managers",
  });
  files = [userPath(legacy), instance];
  check.mockResolvedValueOnce();
  systemctl.mockResolvedValueOnce(nativeExit("", "permission denied", 1));
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toThrow("same database");
  mockGatewayUnitFile();
  for (const selector of [undefined, legacy]) {
    await expect(
      findSystemdGatewayInstallation({ ...env, OPENCLAW_SYSTEMD_UNIT: selector }, ownership),
    ).resolves.toMatchObject({
      kind: "dueling",
      system: { unitPath: systemPath(`${current}@gateway`) },
    });
  }
  vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), username: "alice" });
  const account = `${current}@alice`;
  files = [userPath(legacy), systemPath(account)];
  check.mockImplementation(async (unit) => {
    if (unit === `${account}.service`) {
      await assertUnowned(unit);
    }
  });
  read.mockResolvedValueOnce({ ...separate, sourcePath: systemPath(account) });
  await expect(findSystemdGatewayInstallation(env, ownership)).resolves.toMatchObject({
    kind: "user",
  });
  files = [userPath(legacy)];
  await expect(findSystemdGatewayInstallation(env, ownership)).rejects.toThrow(
    "couldn't find its service file",
  );
  check.mockImplementation(async (unit) => {
    if (unit === `${current}@gateway.service`) {
      await assertUnowned(unit);
    }
  });
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toThrow(
    "couldn't find its service file",
  );
  const templatePath = systemPath(`${current}@`);
  files.push(templatePath);
  await expect(findSystemdGatewayInstallation(env, ownership)).resolves.toMatchObject({
    kind: "dueling",
    system: { unitName: `${current}@gateway.service`, unitPath: templatePath },
  });
  read.mockResolvedValueOnce({ ...separate, sourcePath: instance });
  await expect(assertNoSystemGatewayOwnership(env)).rejects.toThrow("separate data folders");
  read.mockResolvedValueOnce({ ...separate, sourcePath: templatePath });
  await expect(assertNoSystemGatewayOwnership(env)).resolves.toBeUndefined();
});

const skippedUnit: SystemdServiceAccountMismatch = {
  unitName: "company-gateway.service",
  unitPath: systemPath("company-gateway"),
  serviceUser: "openclaw",
  programArguments: ["/usr/bin/node", "/usr/lib/node_modules/openclaw/dist/index.js", "gateway"],
  workingDirectory: "",
};
it.each([
  [new SystemdServiceAccountRefusalError(skippedUnit), [skippedUnit]],
  [new ServiceOwnershipRefusalError("systemd-account-refused"), []],
])(
  "still skips a custom unit run by another account and reports what it saw",
  async (refusal, expected) => {
    readCommand.refusal = refusal;
    marker("company-gateway");
    const reported: SystemdServiceAccountMismatch[] = [];
    const env = { HOME: os.userInfo().homedir };

    await expect(
      findInstalledSystemdGatewayScope(env, { onAccountMismatch: (seen) => reported.push(seen) }),
    ).resolves.toBeNull();
    expect(reported).toEqual(expected);
  },
);

it("accepts legacy command-failure install probes", () => {
  expect(
    isNonFatalSystemdInstallProbeError(
      new Error("Command failed: systemctl --user is-enabled openclaw-gateway.service"),
    ),
  ).toBe(true);
});

it.each(["canonical", "legacy", "legacy-before-stale-canonical", "private-before-stale-canonical"])(
  "discovers %s using the user manager's paths without loading a unit",
  async (scenario) => {
    const dir = `${HOME}/manager config/systemd/user`;
    managerDirectories = [dir];
    const canonical = "openclaw-gateway-work.service";
    const legacy = "openclaw-work.service";
    const unitName =
      scenario === "legacy" || scenario.endsWith("before-stale-canonical") ? legacy : canonical;
    files = [`${dir}/${unitName}`];
    vi.spyOn(fs, "readFile").mockResolvedValue(
      "[Service]\nExecStart=/usr/bin/openclaw gateway\nEnvironment=OPENCLAW_SERVICE_KIND=gateway\n",
    );
    if (scenario.endsWith("before-stale-canonical")) {
      files.push(userPath("openclaw-gateway-work"));
    }
    if (scenario === "private-before-stale-canonical") {
      vi.mocked(manager.createSystemdCommandQuery).mockImplementation(
        async (_env, _unit, options) => {
          if (options?.requireLoaded) {
            throw new ServiceInspectionError("systemd-user-bus-unavailable");
          }
          return { query, close, destination: "org.freedesktop.systemd1", binding: undefined };
        },
      );
    }
    const env = {
      HOME,
      OPENCLAW_PROFILE: "work",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
    };
    const checkDeadline = vi.fn(() => 1000);
    await expect(
      findSystemdGatewayInstallation(env, { requireLoaded: true, checkDeadline }),
    ).resolves.toEqual({
      kind: "user",
      user: { scope: "user", unitName, unitPath: `${dir}/${unitName}` },
    });
    expect(query).toHaveBeenCalledWith(expect.arrayContaining(["UnitPath"]), ["as"]);
    expect(close).toHaveBeenCalledOnce();
    expect(checkDeadline).toHaveBeenCalled();
  },
);

it.each([
  new SystemdInspectionTimeout("unit paths"),
  new ServiceOwnershipRefusalError("systemd-manager-changed"),
])("retains discovery failure: %s", async (error) => {
  query.mockRejectedValue(error);
  await expect(findScope("work")).rejects.toBe(error);
  expect(close).toHaveBeenCalledOnce();
});

it("bounds legacy discovery when status supplies no timeout", async () => {
  files = [userPath("openclaw-work")];
  let limit: number | undefined;
  vi.mocked(serviceFiles.readSystemdServiceCommandLocation).mockImplementation(
    async (_env, _target, timeoutMs) => {
      limit = timeoutMs;
      throw new SystemdInspectionTimeout("legacy unit");
    },
  );
  await expect(
    findSystemdGatewayInstallation({ HOME, OPENCLAW_PROFILE: "work" }),
  ).rejects.toBeInstanceOf(SystemdInspectionTimeout);
  expect(limit).toBeGreaterThan(0);
  expect(limit).toBeLessThanOrEqual(5000);
});

it("discovers a system unit without binding the user path query to its manager", async () => {
  files = [systemPath("openclaw-gateway-work")];
  vi.mocked(manager.createSystemdCommandQuery).mockImplementation(async (_env, _unit, options) => {
    if (options?.loadForInspection?.managerUid === 0) {
      throw new ServiceOwnershipRefusalError("systemd-manager-changed");
    }
    return { query, close, destination: "org.freedesktop.systemd1", binding: undefined };
  });
  const assertCurrent = vi.fn();
  await expect(
    findSystemdGatewayInstallation(
      {
        HOME,
        OPENCLAW_PROFILE: "work",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
      },
      { requireLoaded: true, loadForInspection: { managerUid: 0, assertCurrent } },
    ),
  ).resolves.toEqual({
    kind: "system",
    system: { scope: "system", unitName: "openclaw-gateway-work.service", unitPath: files[0] },
  });
  expect(assertCurrent).toHaveBeenCalled();
});

it("still discovers a system unit when the user bus is unavailable", async () => {
  query.mockRejectedValue(new ServiceInspectionError("systemd-user-bus-unavailable"));
  files = [systemPath("openclaw-gateway-work")];
  await expect(findScope("work")).resolves.toEqual({
    scope: "system",
    unitName: "openclaw-gateway-work.service",
    unitPath: files[0],
  });
});
