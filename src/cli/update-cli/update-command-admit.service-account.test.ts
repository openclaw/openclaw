import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
import {
  parseUpdateAdmissionVerdict,
  type UpdateAdmissionVerdict,
} from "../../infra/update-run-schema.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import { updateAdmitCommand } from "./update-command-admit.js";
import { snapshotUpdateFixtureFiles } from "./update-command-filesystem-snapshot.test-support.js";

// Unit selection and the bus read have their own owner tests; these tests feed
// their observed results to admission and check the verdict a driver receives.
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
const execPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
const previousExitCode = process.exitCode;
let home: string;
let root: string;
let stateDir: string;
let contextPath: string;
let stdout: string;
let serviceNode: string;
// Fixture paths reported as not root-protected; everything else in the fixture tree reads as root's.
let unprotected: Map<string, { uid: number } | "group-writable">;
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
const docsPointer =
  "This installed updater cannot safely update another account's state. Follow the manual package replacement and ownership-repair instructions at https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account.";

function mismatch(overrides: Partial<SystemdServiceAccountMismatch> = {}) {
  return new SystemdServiceAccountRefusalError({
    unitName: unit.unitName,
    unitPath: unit.unitPath,
    serviceUser: "openclaw",
    programArguments: [serviceNode, path.join(root, "dist", "index.js"), "gateway"],
    workingDirectory: "",
    ...overrides,
  });
}

/** Installs the fixture package at `packageRoot` and points the unit and the driver's context at it. */
function writeInstall(packageRoot: string, packageManager: "npm" | "pnpm" = "npm") {
  root = packageRoot;
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.js"), "");
  writeFixtureJsonSync(path.join(root, "package.json"), {
    name: "openclaw",
    version: "2026.11.10",
  });
  const context: UpdateAdmissionContext = {
    protocol: 1,
    installation: {
      root,
      canonicalRoot: fs.realpathSync(root),
      version: "2026.11.10",
      installKind: "package",
      packageManager,
    },
    target: { spec: "openclaw@latest", version: null, source: "registry", channel: "stable" },
    request: { yes: true, noRestart: false, acceptCapabilities: false, json: false },
    run: { id: "service-account-admission-fixture" },
    supervisor: { version: "2026.11.10", host: "fixture", pid: process.pid },
  };
  fs.writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
  systemd.readCommand.mockRejectedValue(mismatch());
}

function editContext(edit: (context: UpdateAdmissionContext) => void) {
  const context = JSON.parse(fs.readFileSync(contextPath, "utf8")) as UpdateAdmissionContext;
  edit(context);
  fs.writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
}

/** A Node binary with npm beside it, as a Node tarball or distro package lays them out. */
function writeNode(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "node"), "");
  fs.writeFileSync(path.join(dir, "npm"), "");
  return path.join(dir, "node");
}

function isSelfOrAncestor(file: string, of: string) {
  return file === of || of.startsWith(file.endsWith(path.sep) ? file : `${file}${path.sep}`);
}

function runNodeAt(file: string) {
  Object.defineProperty(process, "execPath", { ...execPath, value: file });
}

/** The candidate and the unit run the same Node binary at `file`. */
function serviceAndCandidateRunNode(file: string) {
  runNodeAt(file);
  systemd.readCommand.mockRejectedValue(
    mismatch({ programArguments: [file, path.join(root, "dist", "index.js"), "gateway"] }),
  );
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
  // Real paths: admission walks the real path of Node, npm and the package.
  home = fs.realpathSync(dirs.make("service-account-admission-"));
  serviceNode = writeNode(path.join(home, "node", "bin"));
  stateDir = path.join(home, "root-state");
  contextPath = path.join(home, "context.json");
  fs.mkdirSync(stateDir);
  // Invalid on purpose: admission must refuse on the service account before reading this state.
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{ not json");
  for (const key of Object.keys(process.env)) {
    // pnpm and npm scripts export npm_config_*; the line is printed only without them.
    if (isUpdateAdmissionAuthorityEnvKey(key) || /^npm_config_/iu.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  for (const [key, value] of Object.entries({
    // Root's home stays apart from the package prefix: shipped drivers redact paths under it.
    HOME: path.join(home, "root-home"),
    OPENCLAW_HOME: undefined,
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  })) {
    vi.stubEnv(key, value);
  }
  systemd.findScope.mockReset().mockResolvedValue(unit);
  systemd.readCommand.mockReset();
  writeInstall(path.join(home, "prefix", "lib", "node_modules", "openclaw"));
  // The fixture tree and its ancestors belong to the test user; admission sees the owner and
  // mode a root install reports, except for paths a case marks as unprotected.
  unprotected = new Map();
  const lstat = fs.promises.lstat;
  vi.spyOn(fs.promises, "lstat").mockImplementation(async (target, options) => {
    const stat = await lstat(target, options);
    const file = String(target);
    if (!isSelfOrAncestor(home, file) && !isSelfOrAncestor(file, home)) {
      return stat;
    }
    const marked = unprotected.get(file);
    const mode = Number(stat.mode);
    return Object.assign(stat, {
      uid: typeof marked === "object" ? marked.uid : 0,
      mode: marked === "group-writable" ? mode | 0o020 : mode & ~0o022,
    });
  });
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "execPath", execPath);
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
    expect(snapshotUpdateFixtureFiles(home)).toEqual(before);
  });

  it("prints the exact root npm command for a root-owned global npm package", async () => {
    runNodeAt(serviceNode);
    const verdict = await admit();

    // The driver asked for `latest`; the command names the candidate's exact version.
    expect(verdict.facts.candidateVersion).toMatch(/^\d+\.\d+\.\d+/);
    const message =
      "Gateway service openclaw-gateway.service runs as openclaw, but this update runs as root; the candidate cannot check that account's state.";
    expect(verdict.reasons).toEqual([
      {
        code: "service-account-mismatch",
        message,
        nextAction: `This installed updater cannot safely update another account's state. After a verified backup as the service account (https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account), replace the package and restart the unit as root, and run the same line again if the install is interrupted: sudo env 'PATH=${path.dirname(serviceNode)}:/usr/sbin:/usr/bin:/sbin:/bin' npm install -g --prefix '${path.join(home, "prefix")}' --allow-scripts=openclaw openclaw@${verdict.facts.candidateVersion} && sudo systemctl reset-failed 'openclaw-gateway.service' && sudo systemctl restart 'openclaw-gateway.service'`,
      },
    ]);
    expect(verdict.facts.checks).toEqual([
      { name: "managed-service-account", status: "refuse", detail: message },
    ]);
  });

  it.runIf(fs.existsSync("/bin/sh"))(
    "quotes an escaped unit name and paths with a space or a quote so the shell passes them unchanged",
    async () => {
      const node = writeNode(path.join(home, "no'de js", "bin"));
      const unitName = "openclaw\\x2dgateway.service";
      writeInstall(path.join(home, "npm prefix", "lib", "node_modules", "openclaw"));
      runNodeAt(node);
      systemd.findScope.mockImplementation(async (_env, options) => {
        const programArguments = [node, path.join(root, "dist", "index.js"), "gateway"];
        options?.onAccountMismatch?.(mismatch({ unitName, programArguments }).mismatch);
        return null;
      });
      const verdict = await admit();
      const command = verdict.reasons[0]?.nextAction?.split("if the install is interrupted: ")[1];
      expect(command).toBeDefined();

      // Stand-in for sudo: print each argument the shell would hand it.
      const argv = execFileSync(
        "/bin/sh",
        ["-c", `sudo() { for a in "$@"; do printf '<%s>' "$a"; done; echo; }; ${command}`],
        { encoding: "utf8" },
      );
      expect(argv.split("\n")).toEqual([
        `<env><PATH=${path.dirname(node)}:/usr/sbin:/usr/bin:/sbin:/bin><npm><install><-g><--prefix><${path.join(home, "npm prefix")}><--allow-scripts=openclaw><openclaw@${verdict.facts.candidateVersion}>`,
        `<systemctl><reset-failed><${unitName}>`,
        `<systemctl><restart><${unitName}>`,
        "",
      ]);
    },
  );

  it.each([
    {
      name: "the update runs as another non-root account",
      setup: () => vi.spyOn(os, "userInfo").mockReturnValue(account("admin", 1000)),
    },
    {
      name: "another account owns the package root",
      setup: () => unprotected.set(root, { uid: 1000 }),
    },
    {
      name: "the service account owns the Node directory",
      setup: () => unprotected.set(path.dirname(serviceNode), { uid: 1000 }),
    },
    {
      name: "the service account owns the Node binary",
      setup: () => unprotected.set(serviceNode, { uid: 1000 }),
    },
    {
      name: "the Node directory's parent is group-writable",
      setup: () => unprotected.set(path.dirname(path.dirname(serviceNode)), "group-writable"),
    },
    {
      name: "the Node directory is a link to a user-writable directory",
      setup: () => {
        writeNode(path.join(home, "user-node", "bin"));
        unprotected.set(path.join(home, "user-node"), { uid: 1000 });
        fs.symlinkSync(path.join(home, "user-node", "bin"), path.join(home, "node-link"));
        serviceAndCandidateRunNode(path.join(home, "node-link", "node"));
      },
    },
    {
      // A link chain through a directory the service account owns can be swapped later.
      name: "npm beside Node links through a service-account directory",
      setup: () => {
        const npm = path.join(path.dirname(serviceNode), "npm");
        fs.renameSync(npm, path.join(path.dirname(serviceNode), "npm-cli.js"));
        fs.mkdirSync(path.join(home, "tools"));
        unprotected.set(path.join(home, "tools"), { uid: 1000 });
        fs.symlinkSync(
          path.join(path.dirname(serviceNode), "npm-cli.js"),
          path.join(home, "tools", "npm"),
        );
        fs.symlinkSync(path.join(home, "tools", "npm"), npm);
      },
    },
    {
      // The kernel resolves `current` before `..`: the file really sits in the user's directory.
      name: "npm beside Node links through `..` after a link into a user-owned directory",
      setup: () => {
        const npm = path.join(path.dirname(serviceNode), "npm");
        fs.rmSync(npm);
        fs.mkdirSync(path.join(home, "tools"));
        fs.mkdirSync(path.join(home, "user-slot", "inner"), { recursive: true });
        unprotected.set(path.join(home, "user-slot"), { uid: 1000 });
        fs.writeFileSync(path.join(home, "user-slot", "npm-cli.js"), "");
        fs.writeFileSync(path.join(home, "tools", "npm-cli.js"), "");
        fs.symlinkSync(path.join(home, "user-slot", "inner"), path.join(home, "tools", "current"));
        // A raw target: path.join would fold `..` and hide the kernel's reading.
        fs.symlinkSync(
          `${path.join(home, "tools", "current")}${path.sep}..${path.sep}npm-cli.js`,
          npm,
        );
      },
    },
    {
      name: "npm is not beside Node",
      setup: () => fs.rmSync(path.join(path.dirname(serviceNode), "npm")),
    },
    {
      name: "the run selects an npm registry the line cannot carry",
      setup: () => vi.stubEnv("npm_config_registry", "https://registry.example.invalid/"),
    },
    { name: "the unit runs another Node", setup: () => runNodeAt("/usr/local/bin/node") },
    {
      name: "Node's directory holds a PATH separator",
      setup: () => serviceAndCandidateRunNode(writeNode(path.join(home, "node:24", "bin"))),
    },
    {
      // Shipped drivers redact e-mail-like text (v2026.11.12 diagnostic-support-redaction.ts:42).
      name: "a shipped driver would redact a template unit name",
      setup: () =>
        systemd.readCommand.mockRejectedValue(mismatch({ unitName: "openclaw@prod.service" })),
    },
    {
      // Paths under root's home and state become `~` and `$OPENCLAW_STATE_DIR` (same file, :207-208).
      name: "the package is under root's home",
      setup: () =>
        writeInstall(path.join(home, "root-home", "npm", "lib", "node_modules", "openclaw")),
    },
    {
      name: "the package is under the selected state directory",
      setup: () => writeInstall(path.join(stateDir, "npm", "lib", "node_modules", "openclaw")),
    },
    {
      name: "the driver installs a local artifact",
      setup: () => editContext((context) => (context.target.source = "artifact")),
    },
    {
      name: "the operator deferred the restart",
      setup: () => editContext((context) => (context.request.noRestart = true)),
    },
    {
      name: "pnpm owns the package",
      setup: () => writeInstall(path.join(home, "pnpm", "lib", "node_modules", "openclaw"), "pnpm"),
    },
    {
      name: "the package is not in an npm global prefix",
      setup: () => writeInstall(path.join(home, "opt", "openclaw")),
    },
    {
      name: "the package root is a link",
      setup: () => {
        writeInstall(path.join(home, "checkout"));
        const link = path.join(home, "linked", "lib", "node_modules", "openclaw");
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(root, link);
        writeInstall(link);
      },
    },
  ])("keeps the docs pointer when $name", async ({ setup }) => {
    runNodeAt(serviceNode);
    setup();
    const verdict = await admit();

    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reasons[0]?.nextAction).toBe(docsPointer);
  });

  it("keeps the docs pointer when the shipped drivers would cut the line", async () => {
    runNodeAt(serviceNode);
    const printed = (await admit()).reasons[0]?.nextAction ?? "";
    // Published drivers cut nextAction at 1,021 characters (update-candidate-admission.ts:193).
    const fill = (length: number) =>
      Array.from({ length }, (_, index) => (index % 100 === 99 ? path.sep : "p")).join("");
    for (const [extra, fits] of [
      [1021 - printed.length, true],
      [1022 - printed.length, false],
    ] as const) {
      // The fill replaces the default prefix directory name "prefix".
      writeInstall(
        path.join(home, fill(extra + "prefix".length), "lib", "node_modules", "openclaw"),
      );
      stdout = "";
      const nextAction = (await admit()).reasons[0]?.nextAction;
      expect(nextAction === docsPointer).toBe(!fits);
      expect(nextAction?.length).toBe(fits ? 1021 : docsPointer.length);
    }
  });

  it("identifies a custom unit skipped by discovery for its account", async () => {
    systemd.findScope.mockImplementation(async (_env, options) => {
      options?.onAccountMismatch?.(mismatch({ unitName: "company-gateway.service" }).mismatch);
      return null;
    });
    const verdict = await admit();
    expect(verdict.reasons[0]?.message).toContain("company-gateway.service");
    expect(verdict.verdict).toBe("refuse");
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

    // The broken fixture config is now inspected and judged on its own terms.
    const checks = verdict.facts.checks.map((check) => check.name);
    expect(checks).toContain("config");
    expect(checks).not.toContain("managed-service-account");
  });
});
