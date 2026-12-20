import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { recoverInstalledLaunchAgent } from "../cli/daemon-cli/launchd-recovery.js";
import { stubNodeRuntime } from "../cli/update-cli/update-command-runtime-recovery.test-support.js";
import { removeStateAndLinkedPaths } from "../commands/cleanup-utils.js";
import { buildGatewayInstallPlan } from "../commands/daemon-install-helpers.js";
import { MACOS_APP_INSTALL_OWNER_MARKER } from "../commands/test-runtime-config-helpers.js";
import { ensureOpenClawCliOnPath } from "../infra/path-env.js";
import * as exitCleanup from "../infra/process-exit-cleanup.js";
import * as exec from "../process/exec.js";
import { createNonExitingRuntime } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { isNodeOnlyUpdateInstallation } from "../update/installation-identity.js";
import { writeLauncher } from "../update/launcher.js";
import { resolveNodeServiceIdentityEnvironment } from "./constants.js";
import * as gatewayEntrypoint from "./gateway-entrypoint.js";
import * as currentService from "./launchd-current-service.js";
import { installLaunchAgent, stageLaunchAgent, uninstallLaunchAgent } from "./launchd-install.js";
import { restartLaunchAgent } from "./launchd-lifecycle.js";
import {
  buildLaunchAgentPlist,
  decodeLaunchdPlistMetadata,
  readLaunchAgentCommandFields,
  readLaunchAgentProgramArgumentsFromFile as readCommand,
  resolveLaunchAgentProgramArguments,
} from "./launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "./launchd-plist.test-support.js";
import { readLaunchAgentProgramArguments } from "./launchd-runtime.js";
import * as serviceFiles from "./launchd-service-files.js";
import { macosAppCliScripts } from "./macos-app-cli-scripts.js";
import * as runtimePaths from "./runtime-paths.js";
import { commitDaemonRuntimePin, readDaemonRuntimePin } from "./runtime-pin-state.js";
import { auditGatewayInstallPreservation } from "./service-audit-preservation.js";
import type { ServiceDefinitionDrift } from "./service-audit-types.js";
import * as serviceEnv from "./service-env.js";
import { seedCompletedRuntimePinMigration } from "./test-helpers/service-audit-runtime-pin.js";

const native = vi.hoisted(() => ({
  ownership: vi.fn<typeof import("./launchd-system.js").assertNoSystemLaunchDaemonOwnership>(),
  launchctl: vi.fn<typeof import("./launchd-exec.js").execLaunchctl>(),
}));
vi.mock("./launchd-system.js", async (original) => ({
  ...(await original<typeof import("./launchd-system.js")>()),
  assertNoSystemLaunchDaemonOwnership: native.ownership,
}));
vi.mock("./launchd-exec.js", async (original) => ({
  ...(await original<typeof import("./launchd-exec.js")>()),
  execLaunchctl: native.launchctl,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
function fixture(name: string, environment: Record<string, string>, stateDir = false) {
  const home = dirs.make(`launchd-${name}-`);
  const label = `ai.openclaw.${name}-test`;
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir ? path.join(home, "state") : home,
    OPENCLAW_LAUNCHD_LABEL: label,
  };
  return {
    home,
    label,
    env,
    args: { env, stdout: new PassThrough(), programArguments, environment: { ...environment } },
    plistPath: serviceFiles.resolveLaunchAgentPlistPath(env),
    wrapper: serviceFiles.resolveLaunchAgentEnvWrapperPath(env, label),
    envFile: serviceFiles.resolveLaunchAgentEnvFilePath(env, label),
  };
}
const programArguments = ["/usr/bin/node", "/opt/openclaw/openclaw.mjs", "gateway"];
async function writeFile(file: string, contents: string | Buffer, mode: number) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
  await fs.chmod(file, mode);
}
async function readSnapshot(file: Parameters<typeof fs.stat>[0]) {
  return { contents: await fs.readFile(file), mode: (await fs.stat(file)).mode & 0o7777 };
}
beforeEach(() => {
  native.ownership.mockReset().mockResolvedValue(undefined);
  native.launchctl.mockReset().mockImplementation(async (args) => {
    const responses = new Map([
      ["print", { stderr: "Could not find service", code: 113 }],
      ["enable", { stderr: "", code: 0 }],
      ["bootstrap", { stderr: "synthetic activation refusal", code: 1 }],
    ]);
    const result = responses.get(args[0] ?? "");
    if (!result) {
      throw new Error(`Unexpected launchctl command: ${args[0]}`);
    }
    return { stdout: "", ...result, termination: "exit" };
  });
  vi.stubEnv("OPENCLAW_LAUNCHD_LABEL", undefined);
});
afterEach(() => vi.restoreAllMocks());

const buildPlist = (overrides: Partial<Parameters<typeof buildLaunchAgentPlist>[0]> = {}) =>
  buildLaunchAgentPlist({
    label: "ai.openclaw.gateway",
    programArguments,
    stdoutPath: "/dev/null",
    stderrPath: "/dev/null",
    ...overrides,
  });
const writePlist = (file: string, overrides: Parameters<typeof buildPlist>[0]) =>
  writeFile(file, buildPlist(overrides), 0o644);
function mockPlutil() {
  const runExec = exec.runExec;
  vi.spyOn(exec, "runExec").mockImplementation(async (file, args, options) => {
    if (file === process.execPath) {
      return runExec(file, args, options);
    }
    if (file !== "/usr/bin/plutil" || typeof options !== "object" || !options.input) {
      throw new Error(`Unexpected native command: ${file}`);
    }
    return decodeLaunchAgentPlistFixture(options.input, args[1]);
  });
}

it("routes a node-only LaunchAgent install to its package installer", async () => {
  mockProcessPlatform("darwin");
  const { env, plistPath } = fixture("gateway", {}, true);
  const nodeEnv = { ...env, ...resolveNodeServiceIdentityEnvironment(env) };
  await writePlist(serviceFiles.resolveLaunchAgentPlistPath(nodeEnv), {
    label: nodeEnv.OPENCLAW_LAUNCHD_LABEL,
  });
  await expect(isNodeOnlyUpdateInstallation(env)).resolves.toBe(true);
  await writePlist(plistPath, { label: env.OPENCLAW_LAUNCHD_LABEL });
  await expect(isNodeOnlyUpdateInstallation(env)).resolves.toBe(false);
});

it.each(["external", "resident", "install-cli", "app-alias"] as const)(
  "removes a %s LaunchAgent after state-only cleanup without losing its ownership evidence",
  async (installation) => {
    mockProcessPlatform("darwin");
    mockPlutil();
    vi.spyOn(currentService, "isCurrentProcessInsideLaunchdService").mockResolvedValue(false);
    const home = dirs.make("launchd-state-uninstall-");
    const stateDir = path.join(home, ".openclaw");
    if (installation === "app-alias") {
      const actualState = path.join(home, "actual-state");
      await fs.mkdir(actualState);
      await fs.symlink(actualState, stateDir, "junction");
    }
    const env = { HOME: home, OPENCLAW_STATE_DIR: stateDir };
    const runtime = createNonExitingRuntime();
    vi.spyOn(runtime, "log").mockImplementation(() => {});
    let entrypoint = path.resolve("openclaw.mjs");
    let executable = process.execPath;
    const retainedCliFiles: string[] = [];
    if (installation === "resident") {
      const prefix = path.join(stateDir, "git-install");
      const release = path.join(prefix, "releases/current/openclaw");
      await fs.mkdir(release, { recursive: true });
      await fs.writeFile(path.join(release, "package.json"), JSON.stringify({ name: "openclaw" }));
      await fs.writeFile(path.join(release, "openclaw.mjs"), "");
      await fs.symlink(release, path.join(prefix, "openclaw"), "junction");
      entrypoint = await writeLauncher(prefix);
    } else if (installation === "install-cli") {
      const nodeRoot = path.join(stateDir, "tools/node-v24.24.0");
      const packageRoot = path.join(nodeRoot, "lib/node_modules/openclaw");
      await fs.mkdir(path.join(nodeRoot, "bin"), { recursive: true });
      await fs.mkdir(path.join(packageRoot, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "openclaw" }),
      );
      entrypoint = path.join(packageRoot, "dist/entry.js");
      await fs.writeFile(entrypoint, "");
      await fs.symlink(process.execPath, path.join(nodeRoot, "bin/node"), "file");
      await fs.symlink(nodeRoot, path.join(stateDir, "tools/node"), "junction");
      executable = path.join(stateDir, "tools/node/bin/node");
      const frontend = path.join(stateDir, "bin/openclaw");
      await fs.mkdir(path.dirname(frontend));
      await fs.writeFile(
        frontend,
        `#!/usr/bin/env bash\nset -euo pipefail\nexec ${JSON.stringify(executable)} ${JSON.stringify(entrypoint)} "$@"\n`,
      );
      retainedCliFiles.push(frontend, executable);
    } else if (installation === "app-alias") {
      const build = path.join(stateDir, "runtime/build");
      const packageRoot = path.join(build, "lib/node_modules/openclaw");
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.writeFile(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "openclaw" }),
      );
      await fs.writeFile(
        path.join(packageRoot, "openclaw-install-owner.json"),
        MACOS_APP_INSTALL_OWNER_MARKER,
      );
      entrypoint = path.join(packageRoot, "openclaw.mjs");
      await fs.writeFile(entrypoint, "");
      await fs.symlink(build, path.join(stateDir, "runtime/current"), "junction");
      const frontend = path.join(stateDir, "bin/openclaw");
      await writeFile(frontend, macosAppCliScripts(stateDir, "default").previous[0]!, 0o755);
      retainedCliFiles.push(frontend);
    }
    const { plistPath } = await stageLaunchAgent({
      env,
      stdout: new PassThrough(),
      programArguments: [executable, entrypoint, "gateway"],
      environment: env,
    });
    const configPath = path.join(stateDir, "openclaw.json");
    await fs.writeFile(configPath, "{}\n");
    const cleanup = {
      stateDir,
      configPath,
      oauthDir: path.join(stateDir, "credentials"),
      configInsideState: true,
      oauthInsideState: true,
      env,
    };
    const wrapper = serviceFiles.resolveLaunchAgentEnvWrapperPath(env, "ai.openclaw.gateway");
    const envFile = serviceFiles.resolveLaunchAgentEnvFilePath(env, "ai.openclaw.gateway");
    const original = installation === "external" ? await fs.readFile(wrapper) : undefined;
    await expect(removeStateAndLinkedPaths(cleanup, runtime)).resolves.toBe(true);
    await expect(fs.access(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(plistPath)).resolves.toBeUndefined();
    if (installation === "external") {
      const unlink = fs.unlink;
      using _failure = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
        if (file === envFile) {
          throw Object.assign(new Error("generated environment cleanup refused"), {
            code: "EACCES",
          });
        }
        return unlink(file);
      });
      await expect(uninstallLaunchAgent({ env, stdout: new PassThrough() })).rejects.toThrow(
        "generated environment cleanup refused",
      );
      await expect(fs.access(plistPath)).resolves.toBeUndefined();
      await expect(fs.readFile(wrapper)).resolves.toEqual(original);
    }
    await expect(uninstallLaunchAgent({ env, stdout: new PassThrough() })).resolves.toBeUndefined();
    for (const file of [plistPath, wrapper, envFile]) {
      await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const file of [entrypoint, ...retainedCliFiles]) {
      await expect(fs.access(file)).resolves.toBeUndefined();
    }
  },
);

describe("LaunchAgent plist", () => {
  beforeEach(mockPlutil);
  it("limits each plist conversion to the remaining service budget", async () => {
    const remaining = vi.fn().mockReturnValueOnce(100).mockReturnValue(35);
    await decodeLaunchdPlistMetadata(Buffer.from(buildPlist()), 5000, remaining);
    const timeouts = vi.mocked(exec.runExec).mock.calls.map((call) => {
      const options = call[2];
      return typeof options === "object" ? options.timeoutMs : options;
    });
    expect(timeouts).toEqual([100, 35]);
  });

  it.each([undefined, "/runtime/bun", "/runtime/node", null])(
    "observes Program=%s without rewriting saved argv",
    async (Program) => {
      const onEffectiveExecutable = vi.fn();
      const command = await resolveLaunchAgentProgramArguments(
        { Program, ProgramArguments: programArguments },
        "/synthetic/gateway.plist",
        { requireEffective: true, onEffectiveExecutable },
      );
      expect(command).toEqual({ programArguments, sourcePath: "/synthetic/gateway.plist" });
      if (Program === null) {
        expect(onEffectiveExecutable).not.toHaveBeenCalled();
      } else {
        expect(onEffectiveExecutable).toHaveBeenCalledExactlyOnceWith(
          Program ?? programArguments[0],
        );
      }
    },
  );
  it("resolves service paths without loading the XML policy editor", async () => {
    const result = await runNodeScript(
      [
        "--import",
        fileURLToPath(new URL("../../scripts/tsx.mjs", import.meta.url)),
        "--input-type=module",
        "--eval",
        `import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "linkedom") throw new Error("Service path lookup loaded the XML policy editor");
  return nextResolve(specifier, context);
} });
const { resolveLaunchAgentPlistPathForLabel } = await import(${JSON.stringify(new URL("./launchd-service-files.ts", import.meta.url).href)});
assert.equal(resolveLaunchAgentPlistPathForLabel({ HOME: "/synthetic" }, "test.service"), "/synthetic/Library/LaunchAgents/test.service.plist");
console.log("service-path-import-ok");`,
      ],
      {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: dirs.make("launchd-import-"),
      },
      30_000,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("service-path-import-ok");
  });

  it("gives the installed Gateway 330 seconds to drain and exit", () => {
    expect(buildPlist()).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>330<\/integer>/u);
  });
  it.each([false, true])("round-trips environment (strict=%s)", async (strict) => {
    const { plistPath, envFile, wrapper } = fixture("plist-env", {});
    await writeFile(
      envFile,
      strict
        ? "export FILE='file'\nexport SHARED='file wins'\n"
        : "export EDITED=$(id)\nexport NEXT='retained'\n",
      0o600,
    );
    await writePlist(plistPath, {
      programArguments: ["/bin/sh", wrapper, envFile, ...programArguments],
      environment: strict ? { INLINE: "inline", SHARED: "original" } : undefined,
    });
    const onEffectiveExecutable = vi.fn();
    const command = await readCommand(
      plistPath,
      strict
        ? {
            requireEffective: true,
            expectedEnvironmentWrapperPath: wrapper,
            expectedEnvironmentFilePath: envFile,
            onEffectiveExecutable,
          }
        : undefined,
    );
    expect(command?.environment).toMatchObject(
      strict
        ? { INLINE: "inline", SHARED: "file wins", FILE: "file" }
        : { EDITED: "$(id)", NEXT: "retained" },
    );
    if (strict) {
      expect(onEffectiveExecutable).toHaveBeenCalledExactlyOnceWith(programArguments[0]);
      expect(command).toMatchObject({
        programArguments,
        environmentValueSources: { INLINE: "inline", SHARED: "inline-and-file", FILE: "file" },
      });
    }
  });
  it("observes Program instead of a generated-looking argv executable", async () => {
    const { plistPath, wrapper, envFile } = fixture("program-wrapper", {});
    await writeFile(envFile, "export FIXTURE='value'\n", 0o600);
    const onEffectiveExecutable = vi.fn();
    await resolveLaunchAgentProgramArguments(
      {
        Program: "/runtime/bun",
        ProgramArguments: ["/bin/sh", wrapper, envFile, ...programArguments],
      },
      plistPath,
      {
        requireEffective: true,
        expectedEnvironmentWrapperPath: wrapper,
        expectedEnvironmentFilePath: envFile,
        onEffectiveExecutable,
      },
    );
    expect(onEffectiveExecutable).toHaveBeenCalledExactlyOnceWith("/runtime/bun");
  });
  it.each(["", "--max-old-space-size=24576"])("preserves NODE_OPTIONS=%j", async (nodeOptions) => {
    const { plistPath } = fixture("node-options", {});
    const commandArgs = ["/usr/bin/node", "--max-old-space-size=16384", "gateway.js"];
    await writePlist(plistPath, {
      programArguments: commandArgs,
      environment: { NODE_OPTIONS: nodeOptions, UNUSED: "", MISSING: undefined },
    });
    const command = await readCommand(plistPath);
    expect(command?.environment).toEqual({ NODE_OPTIONS: nodeOptions });
    expect(command?.programArguments).toEqual(commandArgs);
  });
});

const binaryPlist = Buffer.from(
  "YnBsaXN0MDDVAQIDBAUGBwkMDFVMYWJlbF8QEFByb2dyYW1Bcmd1bWVudHNfEBRFbnZpcm9ubWVudFZhcmlhYmxlc1lSdW5BdExvYWRZS2VlcEFsaXZlXxAZYWkub3BlbmNsYXcucm9sbGJhY2stdGVzdKEIXS91c3IvYmluL3RydWXRCgtfEBBTWU5USEVUSUNfSU5MSU5FXxAVcHJpdmF0ZSBmaXh0dXJlIHZhbHVlCQgTGSxDTVdzdYOGmbEAAAAAAAABAQAAAAAAAAANAAAAAAAAAAAAAAAAAAAAsg==",
  "base64",
);

describe.skipIf(process.platform === "win32")("LaunchAgent file restoration", () => {
  it.each([false, true])(
    "keeps the selected executable on rewrite (private env: %s)",
    async (wrap) => {
      mockPlutil();
      const { env, label, plistPath } = fixture("selected-program", {});
      const argv = ["/usr/bin/false", "-c", 'printf "%s" "${FIXTURE:-direct}"'];
      const plist = buildPlist({
        programArguments: argv,
        environment: wrap ? { FIXTURE: "private" } : {},
      });
      await writeFile(
        plistPath,
        plist.replace("<key>Label", "<key>Program</key><string>/bin/sh</string><key>Label"),
        0o600,
      );
      await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
      const job = await decodeLaunchdPlistMetadata(await fs.readFile(plistPath));
      const [argv0 = "", ...args] = readLaunchAgentCommandFields(job).args;
      const executable = typeof job?.Program === "string" ? job.Program : argv0;
      expect(spawnSync(executable, args, { argv0, env: {}, encoding: "utf8" })).toMatchObject({
        status: 0,
        stdout: wrap ? "private" : "direct",
      });
      if (!wrap) {
        expect(job?.Program).toBe("/bin/sh");
        expect(argv0).toBe(argv[0]);
      }
    },
  );

  it("preserves the saved Gateway definition and refuses a customized launcher", async () => {
    mockPlutil();
    const { env, label, args, plistPath, wrapper, envFile } = fixture("bun-repin", {});
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const stable = path.join(env.HOME, "openclaw");
    await fs.symlink(root, stable, "dir");
    const old = path.join(stable, "openclaw.mjs");
    const tail = ["gateway", "--port", "28789", "--bind", "loopback"];
    const heap = "--max-old-space-size=4096";
    const library = path.join(env.HOME, "libsqlite3.dylib");
    const replacement = `${library}.new`;
    const installEnv = {
      ...env,
      OPENCLAW_SQLITE_LIBRARY: path.relative(process.cwd(), replacement),
    };
    await fs.writeFile(library, "");
    await fs.copyFile(library, replacement);
    await stageLaunchAgent({
      ...args,
      workingDirectory: env.HOME,
      programArguments: ["/usr/bin/node", heap, old, ...tail],
      environment: {
        ...env,
        OPENCLAW_SERVICE_MARKER: "openclaw",
        NODE_OPTIONS: "--max-old-space-size=3072",
        OPENCLAW_SQLITE_LIBRARY: " ./libsqlite3.dylib ",
      },
    });
    const source = await fs.readFile(plistPath, "utf8");
    await fs.writeFile(
      plistPath,
      source.replace(
        /<key>RunAtLoad<\/key>\s*<true\/>/u,
        "<key>StartInterval</key><integer>600</integer>",
      ),
    );
    const before = await fs.readFile(envFile);
    const entry = path.join(root, "dist", "index.js");
    vi.spyOn(gatewayEntrypoint, "resolveGatewayInstallEntrypoint").mockResolvedValue(entry);
    vi.spyOn(runtimePaths, "resolvePinnedDaemonRuntimePath").mockImplementation(
      async (_path, _runtime, probeEnv) => {
        await fs.access(probeEnv.OPENCLAW_SQLITE_LIBRARY ?? "");
        return "/opt/bun";
      },
    );
    await seedCompletedRuntimePinMigration(env);
    const refresh = () =>
      serviceFiles.stageLaunchAgentBunRuntime({ env: installEnv, runtimePath: "/opt/bun" });
    await refresh();
    expect((await readLaunchAgentProgramArguments(env))?.programArguments).toEqual([
      "/opt/bun",
      "--no-install",
      heap,
      entry,
      ...tail,
    ]);
    expect(await fs.readFile(envFile)).toEqual(before);
    await fs.unlink(library);
    const { ino } = await fs.stat(envFile);
    native.ownership.mockRejectedValueOnce(new Error("system-owned"));
    await expect(refresh()).rejects.toThrow("system-owned");
    expect((await fs.stat(envFile)).ino).toBe(ino);
    await refresh();
    const installed =
      (await readLaunchAgentProgramArguments(env))?.environment?.OPENCLAW_SQLITE_LIBRARY ?? "";
    expect(path.isAbsolute(installed)).toBe(true);
    expect(await fs.realpath(installed)).toBe(await fs.realpath(replacement));
    await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
    const saved = await fs.readFile(plistPath);
    const job = await decodeLaunchdPlistMetadata(saved);
    expect(job?.StartInterval).toBe(600);
    expect(job?.RunAtLoad).toBeUndefined();
    await fs.appendFile(wrapper, "# local setup\n");
    expect(await refresh()).toBe(false);
    expect(await fs.readFile(plistPath)).toEqual(saved);
    expect(native.launchctl).not.toHaveBeenCalled();
  });

  it("keeps release selection and CLI precedence through Bun refresh and restart", async () => {
    mockPlutil();
    const { env, label, plistPath } = fixture("resident-bun", {});
    const prefix = path.join(env.OPENCLAW_STATE_DIR, "git-install");
    const launcher = await writeLauncher(prefix);
    const release = path.join(prefix, "releases", "active", "openclaw");
    await fs.mkdir(release, { recursive: true });
    await fs.symlink(release, path.join(prefix, "openclaw"), "junction");
    const cli = macosAppCliScripts(env.HOME, "default");
    const entry = path.join(release, "dist/index.js");
    await writeFile(entry, "", 0o644);
    await writeFile(path.join(release, "package.json"), '{"name":"openclaw"}', 0o644);
    const owner = path.join(release, "openclaw-install-owner.json");
    await writeFile(owner, MACOS_APP_INSTALL_OWNER_MARKER, 0o644);
    await fs.mkdir(path.dirname(cli.packageRoot), { recursive: true });
    await fs.symlink(release, cli.packageRoot, "dir");
    await writeFile(cli.selected, "echo app", 0o644);
    await writeFile(cli.serviceBun, '#!/bin/sh\nexec /bin/sh "$@"\n', 0o755);
    await writeFile(path.join(env.HOME, "bin/openclaw"), cli.script, 0o755);
    await writeFile(path.join(env.HOME, "openclaw"), "#!/bin/sh\necho cwd\n", 0o755);
    const save = (PATH: string, runtime: string) =>
      writePlist(plistPath, {
        label,
        workingDirectory: env.HOME,
        programArguments: [runtime, launcher, "gateway"],
        environment: { ...env, OPENCLAW_SERVICE_MARKER: "openclaw", PATH },
      });
    await save(":/usr/bin:/bin", "/usr/bin/node");
    await seedCompletedRuntimePinMigration(env);
    vi.spyOn(runtimePaths, "resolvePinnedDaemonRuntimePath").mockResolvedValue("/opt/bun");
    const refresh = () => serviceFiles.stageLaunchAgentBunRuntime({ env, runtimePath: "/opt/bun" });
    const original = await fs.readFile(launcher);
    await fs.appendFile(launcher, "\nconsole.log('operator startup');\n");
    expect(await refresh()).toBe(false);
    await fs.writeFile(launcher, original);
    await refresh();
    const saved = await readLaunchAgentProgramArguments(env);
    expect(saved?.programArguments).toEqual(["/opt/bun", "--no-install", launcher, "gateway"]);
    const run = (childEnv = process.env) =>
      spawnSync("openclaw", [], { cwd: env.HOME, env: childEnv, encoding: "utf8" }).stdout?.trim();
    expect.soft(run({ ...saved?.environment, OPENCLAW_LAUNCHER_IPC: "1" })).toBe("app");

    const previous = path.join(release, "previous");
    await writeFile(path.join(previous, "bun"), "#!/bin/sh\nexit 1\n", 0o755);
    await writeFile(path.join(previous, "openclaw"), "#!/bin/sh\necho old\n", 0o755);
    await save(`${previous}:/usr/bin:/bin`, path.join(previous, "bun"));
    const replacement = path.join(env.HOME, "replacement/bun");
    await writeFile(replacement, '#!/bin/sh\nexec /bin/sh "$@"\n', 0o755);
    const plan = async () => {
      const existingCommand = await readLaunchAgentProgramArguments(env);
      return buildGatewayInstallPlan({
        env: { ...env, PATH: previous },
        platform: "darwin",
        port: 18789,
        runtime: "bun",
        runtimePath: replacement,
        serviceCli: { executable: replacement, entrypoint: entry },
        existingCommand,
        existingEnvironment: existingCommand?.environment,
      });
    };
    const reinstall = await plan();
    vi.mocked(runtimePaths.resolvePinnedDaemonRuntimePath).mockResolvedValue(replacement);
    await serviceFiles.stageLaunchAgentBunRuntime({ env, runtimePath: replacement });
    await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
    const switched = await readLaunchAgentProgramArguments(env);
    const originalBun = path.join(previous, "bun");
    vi.mocked(runtimePaths.resolvePinnedDaemonRuntimePath).mockResolvedValueOnce(originalBun);
    await serviceFiles.stageLaunchAgentBunRuntime({ env, runtimePath: originalBun });
    const restored = await readLaunchAgentProgramArguments(env);

    await save("", originalBun);
    const defaults = [previous, "/usr/bin", "/bin"];
    vi.spyOn(serviceEnv, "getMinimalServicePathPartsFromEnv").mockReturnValueOnce(defaults);
    await serviceFiles.stageLaunchAgentBunRuntime({ env, runtimePath: replacement });
    const repaired = await readLaunchAgentProgramArguments(env);
    expect(repaired?.environment?.PATH?.split(":")).toContain(previous);

    await stageLaunchAgent({ ...reinstall, env, stdout: new PassThrough() });
    const installed = await readLaunchAgentProgramArguments(env);
    const stale = path.join(previous, "openclaw");
    await fs.rename(stale, `${stale}.saved`);
    await writeFile(stale, "#!/bin/sh\necho replacement\n", 0o755);
    const findings: ServiceDefinitionDrift[] = [];
    auditGatewayInstallPreservation(installed, await plan(), "darwin", findings);
    expect.soft(findings).toEqual([]);
    await fs.rename(`${stale}.saved`, stale);

    const operator = path.join(env.HOME, "operator ");
    const preferred = path.join(operator, "openclaw");
    await writeFile(
      preferred,
      '#!/bin/sh\n[ "$1" != delegated ] || exit 1\nprintf "operator "\nexec openclaw delegated\n',
      0o755,
    );
    const sibling = path.join(path.dirname(replacement), "openclaw");
    const hostBin = dirs.make("launchd-host-cli-");
    await writeFile(path.join(hostBin, "openclaw"), "#!/bin/sh\necho host\n", 0o755);
    await save(`${operator}:${previous}:${hostBin}:/usr/bin:/bin`, path.join(previous, "bun"));
    await serviceFiles.stageLaunchAgentBunRuntime({ env, runtimePath: replacement });
    await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
    const restarted = await readLaunchAgentProgramArguments(env);
    mockProcessPlatform("darwin");
    const executable = vi.spyOn(process, "execPath", "get").mockReturnValue(replacement);
    vi.spyOn(process, "argv", "get").mockReturnValue([replacement, entry, "gateway"]);
    const fixtureBin = (dir: string) => dir.startsWith(`${env.HOME}${path.sep}`);
    const withGateway = async (
      environment: NodeJS.ProcessEnv | undefined,
      check: () => void | Promise<void>,
    ) => {
      let cleanup: (() => void) | undefined;
      vi.spyOn(exitCleanup, "registerProcessExitCleanup").mockImplementationOnce((close) => {
        cleanup = close;
        return vi.fn();
      });
      const gatewayEnv = {
        OPENCLAW_PATH_BOOTSTRAPPED: undefined,
        ...environment,
        PNPM_HOME: hostBin,
        PATH: (environment?.PATH ?? process.env.PATH ?? "")
          .split(path.delimiter)
          .filter(fixtureBin)
          .join(path.delimiter),
      };
      await withEnvAsync(gatewayEnv, async () => {
        try {
          ensureOpenClawCliOnPath();
          process.env.PATH = (process.env.PATH ?? "")
            .split(path.delimiter)
            .filter((dir, index) => index === 0 || fixtureBin(dir))
            .join(path.delimiter);
          await check();
        } finally {
          cleanup?.();
        }
      });
    };
    expect.soft(reinstall.environment.PATH?.split(":")).toContain(previous);
    for (const service of [reinstall, switched, repaired]) {
      await withGateway(service?.environment, () => {
        expect.soft(run()).toBe("app");
      });
    }
    executable.mockReturnValue(originalBun);
    await withGateway(restored?.environment, async () => {
      const profile = path.join(env.HOME, "bin/openclaw");
      await fs.unlink(profile);
      expect.soft(run()).toBe("old");
      await writeFile(profile, cli.script, 0o755);
    });
    executable.mockReturnValue(replacement);
    await writeFile(sibling, "#!/bin/sh\necho sibling\n", 0o755);
    await withGateway(restarted?.environment, async () => {
      expect(run()).toBe("operator sibling");
      const tools = path.join(env.HOME, "plugin tools");
      await writeFile(path.join(tools, "openclaw"), "#!/bin/sh\necho plugin\n", 0o755);
      const runPlugin = () => run({ ...process.env, PATH: `${process.env.PATH}:${tools}` });
      await fs.unlink(sibling);
      await writeFile(
        preferred,
        '#!/bin/sh\ndir=${0%/*}:\nPATH=${PATH%%"$dir"*}${PATH#*"$dir"}\necho operator\nexec openclaw\n',
        0o755,
      );
      expect.soft(runPlugin()).toBe("operator\nplugin");
      const alternate = path.join(env.HOME, "alternate");
      await fs.mkdir(alternate);
      await fs.rename(preferred, path.join(alternate, "openclaw"));
      const delegated = process.env.PATH?.replace(operator, alternate);
      expect.soft(run({ ...process.env, PATH: `${delegated}:${tools}` })).toBe("operator\nplugin");
      expect.soft(runPlugin()).toBe("plugin");
      await withGateway(restarted?.environment, () => {
        expect.soft(runPlugin()).toBe("plugin");
      });
      await writeFile(`${stale}.new`, "#!/bin/sh\necho replacement\n", 0o755);
      await fs.rename(`${stale}.new`, stale);
      expect.soft(runPlugin()).toBe("replacement");
      await fs.unlink(stale);
      expect(runPlugin()).toBe("plugin");
    });
  });

  it("switches a stopped Gateway from a removed nvm installation to Bun", async () => {
    mockPlutil();
    const { env, label, plistPath, home } = fixture("removed-nvm-bun", {});
    const prefix = path.join(home, ".nvm/versions/node/v24.22.1");
    const oldEntry = path.join(prefix, "lib/node_modules/openclaw/dist/index.js");
    await writePlist(plistPath, {
      label,
      programArguments: ["/opt/homebrew/bin/node", oldEntry, "gateway"],
      environment: {
        ...env,
        OPENCLAW_SERVICE_MARKER: "openclaw",
        OPENCLAW_SQLITE_LIBRARY: path.join(prefix, "libsqlite3.dylib"),
      },
    });
    await seedCompletedRuntimePinMigration(env);
    const entry = "/opt/openclaw/dist/index.js";
    vi.spyOn(gatewayEntrypoint, "resolveGatewayInstallEntrypoint").mockResolvedValue(entry);
    vi.spyOn(runtimePaths, "resolvePinnedDaemonRuntimePath").mockResolvedValue("/opt/bun");
    const installEnv = { ...env, OPENCLAW_SQLITE_LIBRARY: path.join(home, "libsqlite3.dylib") };
    const refresh = () =>
      serviceFiles.stageLaunchAgentBunRuntime({ env: installEnv, runtimePath: "/opt/bun" });
    await writeFile(oldEntry, "console.log('custom launcher')", 0o644);
    expect(await refresh()).toBe(false);
    await fs.rm(prefix, { recursive: true });
    await refresh();
    const saved = await readLaunchAgentProgramArguments(env);
    expect(saved?.programArguments).toEqual(["/opt/bun", "--no-install", entry, "gateway"]);
    expect(saved?.environment?.OPENCLAW_SQLITE_LIBRARY).toBe(installEnv.OPENCLAW_SQLITE_LIBRARY);
  });

  const actions = [
    ["started", false],
    ["started", true],
    ["restarted", false],
    ["native restart", false],
  ] as const;
  it.each(actions)("runs the moved nvm install: %s, pinned: %s", async (action, pinned) => {
    mockPlutil();
    const { env, args, plistPath, home } = fixture("removed-node", { FIXTURE: "started" });
    await seedCompletedRuntimePinMigration(env);
    const { execPath } = stubNodeRuntime();
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const oldPrefix = path.join(home, ".nvm/versions/node/v24.22.1");
    const nodePrefix = action === "started" ? path.join(home, "homebrew") : oldPrefix;
    const oldNode = path.join(nodePrefix, "bin/node");
    const script = "lib/node_modules/openclaw/dist/index.js";
    const oldEntry = path.join(oldPrefix, script);
    const newEntry = path.join(home, ".nvm/versions/node/v24.22.3", script);
    await fs.mkdir(path.dirname(oldNode), { recursive: true });
    await fs.symlink(execPath, oldNode);
    for (const [entry, marker] of [
      [oldEntry, "old"],
      [newEntry, "new"],
    ] as const) {
      await writeFile(
        entry,
        `console.log(process.env.FIXTURE, "${marker}", ...process.argv.slice(2))`,
        0o644,
      );
      await fs.writeFile(path.join(path.dirname(entry), "../package.json"), '{"name":"openclaw"}');
    }
    vi.spyOn(process, "argv", "get").mockReturnValue([execPath, newEntry]);
    await stageLaunchAgent({
      ...args,
      environment: { ...args.environment, ...env },
      programArguments: [oldNode, "--no-warnings", oldEntry, "gateway", "--port", "29123"],
    });
    const scope = { kind: "gateway" as const, env };
    const pin = { runtime: "node" as const, path: oldNode };
    if (pinned) {
      const expected = readDaemonRuntimePin(scope, null);
      commitDaemonRuntimePin(scope, { expected, pin }, await readLaunchAgentProgramArguments(env));
    }
    if (action !== "native restart") {
      await fs.rm(oldPrefix, { recursive: true });
    } else {
      await fs.unlink(oldNode);
    }
    native.launchctl.mockImplementation(async ([command]) =>
      command === "print" || command === "bootout"
        ? { code: 113, termination: "exit", stdout: "", stderr: "Could not find service" }
        : { code: 0, termination: "exit", stdout: "", stderr: "" },
    );
    if (action === "native restart") {
      await restartLaunchAgent({ env, stdout: args.stdout });
    } else {
      await recoverInstalledLaunchAgent({ result: action, env });
    }
    const job = await decodeLaunchdPlistMetadata(await fs.readFile(plistPath));
    const [exe = "", ...argv] = readLaunchAgentCommandFields(job).args;
    const run = spawnSync(exe, argv, { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(
      `started ${action === "native restart" ? "old" : "new"} gateway --port 29123\n`,
    );
    if (action === "started") {
      expect(argv).toContain(oldNode);
    }
    if (pinned) {
      expect(readDaemonRuntimePin(scope, await readLaunchAgentProgramArguments(env)).pin).toEqual(
        pin,
      );
    }
  });

  it("preserves the private environment when Program runs the generated wrapper", async () => {
    mockPlutil();
    const { env, label, plistPath, wrapper, envFile, args } = fixture("override-wrapper", {
      FILE_ONLY: "private",
    });
    await stageLaunchAgent(args);
    const command = ["/bin/sh", "-c", 'printf "%s:%s" "$INLINE" "$FILE_ONLY"'];
    await writePlist(plistPath, {
      program: "/bin/bash",
      programArguments: ["/bin/sh", wrapper, envFile, ...command],
      environment: { INLINE: "inline" },
    });
    await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
    const job = await decodeLaunchdPlistMetadata(await fs.readFile(plistPath));
    expect(job?.Program).toBe("/bin/bash");
    await expect(readLaunchAgentProgramArguments(env)).resolves.toMatchObject({
      programArguments: command,
    });
    const [argv0 = "", ...rest] = readLaunchAgentCommandFields(job).args;
    const executable = typeof job?.Program === "string" ? job.Program : argv0;
    expect(spawnSync(executable, rest, { argv0, env: {}, encoding: "utf8" })).toMatchObject({
      status: 0,
      stdout: "inline:private",
    });
  });

  it.each([
    ["three-line PEM", "-----BEGIN PRIVATE KEY-----  \nfixture\n-----END PRIVATE KEY-----"],
    ["escaped quotes and trailing newline", "first 'quoted'\nsecond 'line'\n"],
  ])("preserves %s through service readCommand and restart regeneration", async (_name, value) => {
    mockPlutil();
    const environment = { FIXTURE: value, NEXT: "retained" };
    const { env, label, plistPath, wrapper, envFile, args } = fixture("reinstall", environment);
    const expected = { programArguments, environment };
    const legacy = path.join(
      env.HOME,
      "Library",
      "LaunchAgents",
      "ai.openclaw.legacy-gateway.plist",
    );
    await writeFile(legacy, "legacy definition", 0o600);
    await stageLaunchAgent(args);
    expect(await readSnapshot(legacy)).toEqual({
      contents: Buffer.from("legacy definition"),
      mode: 0o600,
    });
    expect(native.launchctl).not.toHaveBeenCalled();
    await expect(readLaunchAgentProgramArguments(env)).resolves.toMatchObject(expected);
    await serviceFiles.rewriteLaunchAgentPlistForRestart({ env, label, plistPath });
    const plist = await fs.readFile(plistPath, "utf8");
    const array =
      plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? "";
    const rawArguments = [...array.matchAll(/<string>(.*?)<\/string>/g)].map((match) => match[1]);
    expect(rawArguments).toEqual(["/bin/sh", wrapper, envFile, ...programArguments]);
    await expect(
      readCommand(plistPath, {
        ...serviceFiles.resolveLaunchAgentEnvironmentReadOptions(env, label),
        requireEffective: true,
      }),
    ).resolves.toMatchObject(expected);
  });

  it("executes the installed env wrapper only with its generated readable environment", async () => {
    const value = "literal ' value\nsecond line";
    const { home, wrapper, envFile, args } = fixture("wrapper", { FIXTURE: value });
    await stageLaunchAgent(args);
    const run = (input: string, command: string) =>
      spawnSync("/bin/sh", [wrapper, input, "/bin/sh", "-c", command], { encoding: "utf8" });
    expect(run(envFile, 'printf "%s" "$FIXTURE"')).toMatchObject({ status: 0, stdout: value });

    const nonEnv = path.join(home, "not-generated.env");
    await fs.writeFile(nonEnv, "printf sourced-unexpected-input\n");
    for (const input of [process.execPath, nonEnv, home, path.join(home, "missing.env")]) {
      const invalid = run(input, "printf started");
      expect(invalid).toMatchObject({ status: 78, stdout: "" });
      expect(invalid.stderr).toContain("Invalid LaunchAgent environment file");
      expect(invalid.stderr).toContain("openclaw gateway install --force");
    }
  });

  it("binds rollback bytes and permissions to one file and closes its descriptor", async () => {
    const { home, plistPath } = fixture("snapshot", {});
    const replacementPath = path.join(home, "replacement.plist");
    const original = { contents: binaryPlist, mode: 0o600 };
    await writeFile(plistPath, original.contents, original.mode);
    await writeFile(replacementPath, "replacement", 0o644);
    const { readFile, open } = fs;
    let replaced = false;
    const replacePath = async <T>(target: Parameters<typeof fs.readFile>[0], result: T) => {
      if (target === plistPath && !replaced) {
        replaced = true;
        await fs.rename(replacementPath, plistPath);
      }
      return result;
    };
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) =>
      replacePath(args[0], await readFile(...args)),
    );
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (...args) => replacePath(args[0], await open(...args)));
    expect(await serviceFiles.readExistingLaunchAgentPlist(plistPath)).toEqual(original);
    const captureIndex = openSpy.mock.calls.findIndex(([file]) => file === plistPath);
    const captured = openSpy.mock.results[captureIndex];
    if (captured?.type !== "return") {
      throw new Error("Snapshot descriptor was not captured");
    }
    await expect((await captured.value).stat()).rejects.toMatchObject({ code: "EBADF" });
    expect(await readFile(plistPath, "utf8")).toBe("replacement");
    expect((await fs.stat(plistPath)).mode & 0o7777).toBe(0o644);
  });

  it.each([
    { mode: 0o640, failure: "publication ownership" },
    { mode: 0o1600, failure: "install activation" },
  ])("restores bytes and mode $mode after $failure failure", async ({ mode, failure }) => {
    const { plistPath, envFile, wrapper, args } = fixture(
      "rollback",
      { FIXTURE: "replacement" },
      true,
    );
    const publicationFailure = failure === "publication ownership";
    const originalFiles = [
      [plistPath, binaryPlist, mode],
      [envFile, Buffer.from("export FIXTURE='prior'\n"), 0o600],
      [wrapper, Buffer.from('#!/bin/sh\nexec "$@"\n'), 0o700],
    ] as const;
    for (const [file, contents, permissions] of originalFiles) {
      await writeFile(file, contents, permissions);
    }
    const publications: Array<{ contents: Buffer; mode: number }> = [];
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === plistPath) {
        publications.push(await readSnapshot(from));
      }
      await rename(from, to);
      const stat = await fs.stat(to);
      await fs.utimes(to, stat.atime, new Date(stat.mtimeMs + 10));
    });
    if (publicationFailure) {
      native.ownership.mockImplementation(async () => {
        if (!(await fs.readFile(plistPath)).equals(binaryPlist)) {
          throw new Error("synthetic ownership conflict");
        }
      });
    }
    const install = publicationFailure ? stageLaunchAgent : installLaunchAgent;
    await expect(install(args)).rejects.toThrow(
      publicationFailure ? "synthetic ownership conflict" : "synthetic activation refusal",
    );
    if (publicationFailure) {
      expect(native.launchctl).not.toHaveBeenCalled();
    }
    expect(publications.at(-1)).toEqual({ contents: binaryPlist, mode });
    for (const [file, contents, permissions] of originalFiles) {
      expect(await readSnapshot(file)).toEqual({ contents, mode: permissions });
    }
  });
});
