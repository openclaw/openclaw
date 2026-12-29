import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  SystemdServiceAccountRefusalError,
  type SystemdServiceAccountMismatch,
} from "../../daemon/service-inspection-error.js";
import type { SystemdServiceReadTarget } from "../../daemon/service-types.js";
import {
  isUpdateAdmissionAuthorityEnvKey,
  type UpdateAdmissionContext,
} from "../../infra/update-admission-contract.js";
import * as globalUpdate from "../../infra/update-global.js";
import {
  parseUpdateAdmissionVerdict,
  type UpdateAdmissionVerdict,
} from "../../infra/update-run-schema.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import { unwritablePackageAdvice } from "./update-command-admit-service-account.js";
import { updateAdmitCommand } from "./update-command-admit.js";
import { snapshotUpdateFixtureFiles } from "./update-command-filesystem-snapshot.test-support.js";

const systemd = vi.hoisted(() => ({
  findScope:
    vi.fn<
      (
        env: NodeJS.ProcessEnv,
        options?: { onAccountMismatch?: (mismatch: SystemdServiceAccountMismatch) => void },
      ) => Promise<SystemdServiceReadTarget | null>
    >(),
  readCommand: vi.fn<(env: NodeJS.ProcessEnv) => Promise<unknown>>(),
}));
vi.mock("../../daemon/systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-scope.js")>()),
  findInstalledSystemdGatewayScope: systemd.findScope,
}));
vi.mock("../../daemon/systemd-service-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-service-files.js")>()),
  readSystemdServiceExecStart: systemd.readCommand,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const previousExitCode = process.exitCode;
let home: string;
let root: string;
let stateDir: string;
let contextPath: string;
let stdout: string;
const unit: SystemdServiceReadTarget = {
  scope: "system",
  unitName: "openclaw-gateway.service",
  unitPath: "/etc/systemd/system/openclaw-gateway.service",
};

const account = (username: string, uid: number) => ({
  username,
  uid,
  gid: uid,
  homedir: `/home/${username}`,
  shell: "/bin/sh",
});
const otherInstall = ["/usr/bin/node", "/opt/other/openclaw/dist/index.js"];

function mismatch(overrides: Partial<SystemdServiceAccountMismatch> = {}) {
  return new SystemdServiceAccountRefusalError({
    unitName: unit.unitName,
    unitPath: unit.unitPath,
    serviceUser: "openclaw",
    programArguments: [process.execPath, path.join(root, "dist", "index.js"), "gateway"],
    workingDirectory: "",
    ...overrides,
  });
}

function createOtherPackageInstallation() {
  const otherRoot = path.join(home, "other-prefix", "lib", "node_modules", "openclaw");
  fs.mkdirSync(path.join(otherRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(otherRoot, "dist", "index.js"), "");
  writeFixtureJsonSync(path.join(otherRoot, "package.json"), {
    name: "openclaw",
    version: "2026.11.10",
  });
  return otherRoot;
}

async function admit(): Promise<UpdateAdmissionVerdict> {
  await updateAdmitCommand(contextPath);
  const verdict = parseUpdateAdmissionVerdict(JSON.parse(stdout));
  expect(verdict).not.toBeNull();
  return verdict!;
}

beforeEach(() => {
  process.exitCode = undefined;
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  vi.spyOn(os, "userInfo").mockReturnValue(account("root", 0));
  home = dirs.make("service-account-admission-");
  root = path.join(home, "prefix", "lib", "node_modules", "openclaw");
  stateDir = path.join(home, "root-state");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.js"), "");
  fs.writeFileSync(path.join(root, "openclaw.mjs"), "");
  fs.mkdirSync(stateDir);
  writeFixtureJsonSync(path.join(root, "package.json"), {
    name: "openclaw",
    version: "2026.11.10",
  });
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{ not json");
  contextPath = path.join(home, "context.json");
  const context: UpdateAdmissionContext = {
    protocol: 1,
    installation: {
      root,
      canonicalRoot: fs.realpathSync(root),
      version: "2026.11.10",
      installKind: "package",
      packageManager: "npm",
    },
    target: { spec: "openclaw@latest", version: null, source: "registry", channel: "stable" },
    request: { yes: true, noRestart: false, acceptCapabilities: false, json: false },
    run: { id: "service-account-admission-fixture" },
    supervisor: { version: "2026.11.10", host: "fixture", pid: process.pid },
  };
  fs.writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
  for (const key of Object.keys(process.env)) {
    if (isUpdateAdmissionAuthorityEnvKey(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  for (const [key, value] of Object.entries({
    HOME: home,
    OPENCLAW_HOME: undefined,
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  })) {
    vi.stubEnv(key, value);
  }
  systemd.findScope.mockReset().mockResolvedValue(unit);
  systemd.readCommand.mockReset().mockRejectedValue(mismatch());
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("candidate admission for a system unit run by another account", () => {
  it.each([
    ["root", 0],
    ["admin", 1000],
  ] as const)("keeps shipped candidate state checks refused for %s", async (username, uid) => {
    vi.spyOn(os, "userInfo").mockReturnValue(account(username, uid));
    const before = snapshotUpdateFixtureFiles(home);
    const verdict = await admit();

    expect(process.exitCode).toBe(3);
    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reasons[0]?.code).toBe("service-account-mismatch");
    expect(verdict.reasons[0]?.message).toContain(`this update runs as ${username}`);
    expect(verdict.reasons[0]?.message).toContain("package could not be confirmed");
    expect(verdict.reasons[0]?.message).toContain(
      "requested package openclaw@latest was not installed",
    );
    expect(verdict.reasons[0]?.message).toContain("unit was not stopped");
    expect(verdict.reasons[0]?.message).not.toContain("sudo systemctl stop");
    expect(verdict.reasons[0]?.message).toContain(
      "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account",
    );
    expect(verdict.reasons[0]?.nextAction).toBeTruthy();
    expect(verdict.reasons[0]?.message).toContain(verdict.reasons[0]?.nextAction);
    expect(snapshotUpdateFixtureFiles(home)).toEqual(before);
  });

  it("identifies a custom unit skipped by discovery for its account", async () => {
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    systemd.findScope.mockImplementation(async (_env, options) => {
      options?.onAccountMismatch?.(
        mismatch({
          unitName: "unrelated-gateway.service",
          programArguments: ["/bin/bash", "/opt/other/start.sh"],
        }).mismatch,
      );
      options?.onAccountMismatch?.(mismatch({ unitName: "company-gateway.service" }).mismatch);
      return null;
    });
    const verdict = await admit();
    expect(verdict.reasons[0]?.message).toContain("company-gateway.service");
    expect(verdict.reasons[0]?.message).not.toContain("sudo systemctl stop");
    expect(verdict.verdict).toBe("refuse");
  });

  it.each([
    {
      name: "npm's conventional prefix",
      manager: "npm",
      packagePath: "usr/local/lib/node_modules/openclaw",
      globalPath: "usr/local/lib/node_modules",
      install: (base: string) =>
        `sudo npm i -g --allow-scripts=openclaw --prefix ${base}/usr/local openclaw@2026.11.12 --no-fund --no-audit --loglevel=error --min-release-age=0`,
    },
    {
      name: "a custom npm prefix",
      manager: "npm",
      packagePath: "custom prefix/lib/node_modules/openclaw",
      globalPath: "custom prefix/lib/node_modules",
      install: (base: string) =>
        `sudo npm i -g --allow-scripts=openclaw --prefix '${base}/custom prefix' openclaw@2026.11.12 --no-fund --no-audit --loglevel=error --min-release-age=0`,
    },
    {
      name: "pnpm's global project",
      manager: "pnpm",
      packagePath: "pnpm/global/5/node_modules/openclaw",
      globalPath: "pnpm/global/5/node_modules",
      install: undefined,
    },
    {
      name: "Bun's global project",
      manager: "bun",
      packagePath: "bun/install/global/node_modules/openclaw",
      globalPath: "bun/install/global/node_modules",
      install: undefined,
    },
  ] as const)("refuses an unverified system-service package for $name", async (row) => {
    const nextRoot = path.join(home, row.packagePath);
    fs.mkdirSync(path.dirname(nextRoot), { recursive: true });
    fs.renameSync(root, nextRoot);
    root = nextRoot;
    const context: UpdateAdmissionContext = JSON.parse(fs.readFileSync(contextPath, "utf8"));
    context.installation.root = root;
    context.installation.canonicalRoot = fs.realpathSync(root);
    context.installation.packageManager = row.manager;
    context.installation.globalRoot = path.join(home, row.globalPath);
    context.target.spec = "openclaw@2026.11.12";
    fs.writeFileSync(contextPath, JSON.stringify(context));
    systemd.readCommand.mockRejectedValue(mismatch());

    const verdict = await admit();

    expect(process.exitCode).toBe(3);
    const message = verdict.reasons[0]?.message;
    expect(message).toContain("package could not be confirmed");
    expect(message).toContain("requested package openclaw@2026.11.12 was not installed");
    expect(message).not.toContain("sudo systemctl stop");
    expect(message).not.toContain("sudo npm");
    expect(message).not.toContain("sudo pnpm");
    expect(message).not.toContain("sudo bun");
  });

  it("keeps the user-requested artifact path rather than the candidate staging path", async () => {
    const requestedArchive = path.join(home, "requested candidate.tgz");
    const context: UpdateAdmissionContext = JSON.parse(fs.readFileSync(contextPath, "utf8"));
    context.target = { ...context.target, source: "artifact", spec: requestedArchive };
    fs.writeFileSync(contextPath, JSON.stringify(context));

    const verdict = await admit();

    expect(verdict.reasons[0]?.message).toContain(
      `requested package ${requestedArchive} was not installed`,
    );
    expect(verdict.reasons[0]?.message).not.toContain("sudo systemctl stop");
  });

  it.each([
    {
      name: "the global layout is unidentifiable",
      setup: (context: UpdateAdmissionContext) => {
        context.installation.globalRoot = path.join(home, "unknown-layout");
      },
    },
    {
      name: "the artifact lifecycle command is unrepresentable",
      setup: (context: UpdateAdmissionContext) => {
        context.target = {
          ...context.target,
          source: "artifact",
          spec: path.join(home, "build,cache", "candidate.tgz"),
        };
      },
    },
  ])("does not stop an unverified unit when $name", async ({ setup }) => {
    const context: UpdateAdmissionContext = JSON.parse(fs.readFileSync(contextPath, "utf8"));
    setup(context);
    fs.writeFileSync(contextPath, JSON.stringify(context));

    const verdict = await admit();
    const message = verdict.reasons[0]?.message;

    expect(process.exitCode).toBe(3);
    expect(message).not.toContain("sudo systemctl stop openclaw-gateway.service");
    expect(message).toContain(
      "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account",
    );
    expect(message).not.toContain("sudo npm");
  });

  it.each([
    {
      name: "the unit runs another installation",
      setup: () =>
        systemd.readCommand.mockRejectedValue(mismatch({ programArguments: otherInstall })),
    },
    {
      name: "the unit runs as this account",
      setup: () => systemd.readCommand.mockResolvedValue({ programArguments: [] }),
    },
    {
      name: "a skipped custom unit runs another installation",
      setup: () =>
        systemd.findScope.mockImplementation(async (_env, options) => {
          options?.onAccountMismatch?.(mismatch({ programArguments: otherInstall }).mismatch);
          return null;
        }),
    },
    {
      name: "a skipped custom wrapper has no installation identity",
      setup: () => {
        vi.spyOn(process, "geteuid").mockReturnValue(0);
        systemd.findScope.mockImplementation(async (_env, options) => {
          options?.onAccountMismatch?.(
            mismatch({ programArguments: ["/bin/bash", "/opt/other/start.sh"] }).mismatch,
          );
          return null;
        });
      },
    },
    {
      name: "the unit could not be inspected",
      setup: () => systemd.readCommand.mockRejectedValue(new Error("bus unavailable")),
    },
    {
      name: "a user unit is selected",
      setup: () => systemd.findScope.mockResolvedValue({ ...unit, scope: "user" }),
    },
    { name: "no unit is installed", setup: () => systemd.findScope.mockResolvedValue(null) },
    {
      name: "the host is not Linux",
      setup: () => Object.defineProperty(process, "platform", { ...platform, value: "darwin" }),
    },
  ])("leaves the decision to the other checks when $name", async ({ setup }) => {
    setup();
    const verdict = await admit();

    const checks = verdict.facts.checks.map((check) => check.name);
    expect(checks).toContain("config");
    expect(checks).not.toContain("managed-service-account");
  });
});

describe("advice for an unwritable package", () => {
  const spec = "openclaw@2026.12.23";
  const npm = () =>
    `run npm install -g --prefix ${path.join(home, "prefix")} ${spec} --allow-scripts=openclaw`;
  const command = (entry: string) => ({ programArguments: [process.execPath, entry, "gateway"] });

  beforeEach(() => {
    vi.spyOn(os, "userInfo").mockReturnValue(account("admin", 1000));
    vi.spyOn(globalUpdate, "detectGlobalInstallManagerForRoot").mockResolvedValue("npm");
    const entrypoint = fs.realpathSync(path.join(root, "openclaw.mjs"));
    const runtime = fs.realpathSync(process.execPath);
    const protectedPaths = new Map<string, boolean>();
    for (const target of [entrypoint, runtime]) {
      for (let current = target; ; current = path.dirname(current)) {
        protectedPaths.set(current, current === target);
        const parent = path.dirname(current);
        if (parent === current) {
          break;
        }
      }
    }
    const stat = fsPromises.stat.bind(fsPromises);
    vi.spyOn(fsPromises, "stat").mockImplementation(async (candidate, options) => {
      const file = String(candidate);
      const isFile = protectedPaths.get(file);
      if (isFile !== undefined) {
        return {
          uid: 0,
          mode: isFile ? 0o100755 : 0o40755,
          isFile: () => isFile,
          isDirectory: () => !isFile,
        } as Awaited<ReturnType<typeof fsPromises.stat>>;
      }
      return stat(candidate, options as never);
    });
  });

  it.each([
    ["the same account", () => command(path.join(root, "openclaw.mjs")), true],
    ["another account", () => Promise.reject(mismatch()), true],
    [
      "another installation",
      () => command(path.join(createOtherPackageInstallation(), "dist", "index.js")),
      false,
    ],
    [
      "an unidentified wrapper",
      () => Promise.reject(mismatch({ programArguments: ["/usr/local/bin/openclaw", "gateway"] })),
      false,
    ],
    [
      "another account and installation",
      () => {
        const otherRoot = createOtherPackageInstallation();
        return Promise.reject(
          mismatch({
            programArguments: [
              process.execPath,
              path.join(otherRoot, "dist", "index.js"),
              "gateway",
            ],
          }),
        );
      },
      false,
    ],
  ])("matches a system service of %s to this package", async (_label, read, matched) => {
    systemd.readCommand.mockImplementation(async () => await read());
    const advice = await unwritablePackageAdvice(process.env, root, spec);
    if (matched) {
      expect(advice).toContain("System service");
      expect(advice).toContain(`OPENCLAW_SYSTEMD_UNIT=${unit.unitName}`);
      expect(advice).toContain(
        `sudo OPENCLAW_SYSTEMD_UNIT=${unit.unitName} ${process.execPath} ${path.join(root, "openclaw.mjs")} update --yes --tag 2026.12.23`,
      );
      expect(advice).toContain("checks Gateway readiness");
      expect(advice).toContain("restores the previous package if startup fails");
      expect(advice).not.toContain("systemctl stop");
      expect(advice).not.toContain("sudo npm");
    } else if (_label === "an unidentified wrapper") {
      expect(advice).toContain("System service");
      expect(advice).toContain("could not be confirmed as the package");
      expect(advice).toContain("unit was not stopped and no package was changed");
      expect(advice).not.toContain("sudo systemctl stop");
      expect(advice).not.toContain("Stop the Gateway");
      expect(advice).not.toContain("sudo npm");
    } else {
      expect(advice).toContain("Stop the Gateway and run npm install");
      expect(advice).not.toContain("System service");
      expect(advice).not.toContain("sudo systemctl stop");
    }
  });

  it("carries the verified selected unit into the elevated updater", async () => {
    const selectedUnit = "openclaw-secondary.service";
    systemd.readCommand.mockRejectedValue(
      mismatch({ unitName: selectedUnit, unitPath: `/etc/systemd/system/${selectedUnit}` }),
    );

    const advice = await unwritablePackageAdvice(process.env, root, spec);

    expect(advice).toContain(`sudo OPENCLAW_SYSTEMD_UNIT=${selectedUnit}`);
  });

  it("does not recommend the package updater for a unit launched through OpenClaw itself", async () => {
    systemd.readCommand.mockRejectedValue(
      mismatch({ programArguments: [path.join(root, "openclaw.mjs"), "gateway"] }),
    );

    const advice = await unwritablePackageAdvice(process.env, root, spec);

    expect(advice).toContain("ExecStart does not use a direct Node or Bun runtime");
    expect(advice).toContain("unit was not stopped and no package was changed");
    expect(advice).not.toContain("Run sudo");
  });

  it("does not ask for a restart that the update was told to skip", async () => {
    systemd.readCommand.mockResolvedValue(command(path.join(root, "openclaw.mjs")));
    const advice = await unwritablePackageAdvice(process.env, root, spec, false);
    expect(advice).toContain("--no-restart --tag 2026.12.23");
    expect(advice).toContain("leaves the Gateway running without restarting it");
    expect(advice).not.toContain("systemctl stop");
  });

  it.each([
    ["npm" as const, undefined],
    ["pnpm" as const, `install ${spec} with pnpm from the account that installed it`],
    ["bun" as const, `install ${spec} with bun from the account that installed it`],
    [null, `install ${spec} with the package manager that owns the package`],
  ])("names a command only when it can target this package: %s", async (manager, expected) => {
    vi.stubEnv("OPENCLAW_PROFILE", "work");
    systemd.findScope.mockResolvedValue(null);
    vi.mocked(globalUpdate.detectGlobalInstallManagerForRoot).mockResolvedValue(manager);
    const advice = await unwritablePackageAdvice(process.env, root, spec);
    expect(advice).toContain(`Stop the Gateway and ${expected ?? npm()}`);
    expect(advice).toContain("run openclaw --profile work doctor --fix");
    expect(advice).toContain(
      "start the Gateway again the way you usually do. If OpenClaw installed its service, use openclaw --profile work gateway install --force.",
    );
  });

  it.each([
    ["macOS", "darwin", () => `--prefix ${path.join(home, "prefix")}`],
    ["Windows", "win32", () => `--prefix "${path.join(home, "prefix")}"`],
  ] as const)(
    "keeps the %s package-only recovery wording",
    async (_label, platformName, prefixArg) => {
      Object.defineProperty(process, "platform", { ...platform, value: platformName });
      vi.stubEnv("OPENCLAW_PROFILE", "work");

      const advice = await unwritablePackageAdvice(process.env, root, spec);

      expect(advice).toContain(
        `Stop the Gateway and run npm install -g ${prefixArg()} ${spec} --allow-scripts=openclaw from an account that can write the package`,
      );
      expect(advice).toContain("run openclaw --profile work doctor --fix");
      expect(advice).toContain("start the Gateway again the way you usually do");
      expect(advice).not.toContain("sudo openclaw update");
      expect(systemd.findScope).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "/builds/openclaw.tgz", "github:openclaw/openclaw"])(
    "never replaces a target outside the registry with a release: %s",
    async (target) => {
      expect(await unwritablePackageAdvice(process.env, root, target)).toBe(
        "Get write access to it for this account, then retry the same update.",
      );
    },
  );
});
