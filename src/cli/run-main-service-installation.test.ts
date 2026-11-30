import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAmbiguousMacReplacementMarker } from "../../cli-invocation.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as nativeService from "../daemon/exec-file.js";
import { buildLaunchAgentEnvironmentWrapper } from "../daemon/launchd-env-wrapper.js";
import { captureTestLaunchAgentDefinition } from "../daemon/launchd-install.test-support.js";
import { buildLaunchAgentPlist } from "../daemon/launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "../daemon/launchd-plist.test-support.js";
import { resolveLaunchAgentGuiDomain } from "../daemon/launchd-runtime.js";
import {
  resolveLaunchAgentEnvironmentReadOptions,
  resolveLaunchAgentPlistPath,
} from "../daemon/launchd-service-files.js";
import * as launchdSystem from "../daemon/launchd-system.js";
import { buildTaskScript } from "../daemon/schtasks-layout.js";
import * as cryptoDigest from "../infra/crypto-digest.js";
import { loadGlobalRuntimeDotEnvFiles, loadWorkspaceDotEnvFile } from "../infra/dotenv.js";
import { withGatewayServiceInstallation } from "../infra/gateway-service-installation-context.js";
import * as openClawRoot from "../infra/openclaw-root.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import * as exec from "../process/exec.js";
import { assertGatewayServiceSchemaMigrationAllowed } from "../state/openclaw-state-service-installation.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { cliServiceInspectionImportEntrypoint } from "./cli-entrypoint.test-support.js";
import { formatCliProcessFailure, runCliProcessChild } from "./cli-process-child.test-helpers.js";
import {
  inspectCliGatewayServiceInstallation,
  prepareCliServiceInstallation,
  ReplacementDoctorTargetError,
} from "./run-main-service-installation.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const inspectionEntry = resolveRuntimeWorkerUrl(cliServiceInspectionImportEntrypoint);

it("inspects a service without loading service mutation or database ownership", async () => {
  const root = dirs.make("service-inspection-import-");
  const nodeExecutable = resolveTestNodeExecPath();
  const result = await runCliProcessChild({
    nodeExecutable,
    nodeArgs: [
      ...resolveRuntimeWorkerArgv(inspectionEntry, nodeExecutable).slice(0, -1),
      "--input-type=module",
      "--eval",
      `
        import assert from "node:assert/strict";
        import { registerHooks } from "node:module";
        let loadedOwner = false;
        const hooks = registerHooks({ load(url, context, next) {
          if (/\\/(?:daemon\\/service|state\\/openclaw-state-db)\\.(?:ts|js)(?:[?#].*)?$/.test(url)) loadedOwner = true;
          return next(url, context);
        }});
        const { inspectCliGatewayServiceInstallation } = await import(${JSON.stringify(inspectionEntry.href)});
        Object.defineProperty(process, "platform", { value: "aix" });
        assert.equal(await inspectCliGatewayServiceInstallation({ HOME: ${JSON.stringify(root)} }), undefined);
        assert.equal(loadedOwner, false, "read-only inspection loaded a mutation owner");
        hooks.deregister();
      `,
    ],
    env: { PATH: process.env.PATH, HOME: root, OPENCLAW_STATE_DIR: root },
  });
  expect(
    result,
    formatCliProcessFailure({ reason: "service inspection imports", ...result }),
  ).toMatchObject({
    code: 0,
    signal: null,
  });
});

const nativePlutil = process.platform === "darwin";
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  if (!nativePlutil) {
    // Only macOS supplies plutil; retain the real service file and identity owners.
    vi.spyOn(exec, "runExec").mockImplementation(async (file, args, options) => {
      if (file !== "/usr/bin/plutil" || typeof options !== "object" || !options.input) {
        throw new Error(`Unexpected native command: ${file}`);
      }
      return decodeLaunchAgentPlistFixture(options.input, args[1]);
    });
  }
});

it("skips the CLI package when service inspection cannot identify an installation", async () => {
  await withMockedPlatform("darwin", async () => {
    const home = dirs.make("service-without-package-");
    const env = { HOME: home, OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.test" };
    const cliRoot = await openClawRoot.resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
    expect(cliRoot).toBeTruthy();
    const lookup = vi.spyOn(openClawRoot, "resolveOpenClawPackageRoot");
    const realpath = vi.spyOn(fs, "realpath");

    await expect(inspectCliGatewayServiceInstallation(env)).resolves.toBeUndefined();
    const plist = resolveLaunchAgentPlistPath(env);
    await writeDoctorPlist(plist, env.OPENCLAW_LAUNCHD_LABEL, [
      "node",
      "relative-entry.mjs",
      "gateway",
    ]);
    await expect(inspectCliGatewayServiceInstallation(env)).resolves.toBeUndefined();
    expect(realpath).toHaveBeenCalledWith(plist);
    expect(realpath).not.toHaveBeenCalledWith(cliRoot);
    expect(lookup).not.toHaveBeenCalled();
  });
});

it.each(["default", "home", "profile", "state", "argv", "windows", "windows-lowercase"] as const)(
  "uses installed service %s state instead of the inspecting CLI's selectors",
  async (selector) => {
    const windows = selector === "windows" || selector === "windows-lowercase";
    await withMockedPlatform(windows ? "win32" : "darwin", async () => {
      const home = dirs.make("service-installation-");
      const callerState = path.join(home, selector === "argv" ? ".openclaw-service" : "lab-state");
      const env = {
        HOME: home,
        OPENCLAW_HOME: path.join(home, "lab-home"),
        OPENCLAW_STATE_DIR: callerState,
        OPENCLAW_PROFILE: "lab",
        OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.scope-test",
        OPENCLAW_TASK_SCRIPT: path.join(home, "gateway.cmd"),
      };
      const root = path.join(home, "older-package");
      const entry = path.join(root, "openclaw.mjs");
      await fs.mkdir(root);
      await fs.writeFile(
        path.join(root, "package.json"),
        '{"name":"openclaw","version":"2026.7.1"}',
      );
      await fs.writeFile(entry, "");
      const serviceHome = path.join(home, "service-home");
      const environment = {
        HOME: home,
        ...(selector === "home" ? { OPENCLAW_HOME: serviceHome } : {}),
        ...(selector === "profile" ? { OPENCLAW_PROFILE: "service" } : {}),
        ...(selector === "state" || selector === "windows"
          ? { OPENCLAW_STATE_DIR: callerState }
          : {}),
        ...(selector === "windows-lowercase" ? { openclaw_state_dir: callerState } : {}),
      };
      const service = {
        programArguments: [
          process.execPath,
          entry,
          ...(selector === "argv" ? ["--profile=service"] : []),
          "gateway",
        ],
        environment,
      };
      if (windows) {
        await fs.writeFile(env.OPENCLAW_TASK_SCRIPT, buildTaskScript(service));
      } else {
        const plist = resolveLaunchAgentPlistPath(env);
        await fs.mkdir(path.dirname(plist), { recursive: true });
        await fs.writeFile(
          plist,
          buildLaunchAgentPlist({
            ...service,
            label: env.OPENCLAW_LAUNCHD_LABEL,
            stdoutPath: path.join(home, "stdout.log"),
            stderrPath: path.join(home, "stderr.log"),
          }),
        );
      }
      const stateDir =
        selector === "state" || windows
          ? callerState
          : selector === "home"
            ? path.join(serviceHome, ".openclaw")
            : path.join(
                home,
                selector === "profile" || selector === "argv" ? ".openclaw-service" : ".openclaw",
              );
      const installation = await inspectCliGatewayServiceInstallation(env);
      expect(installation).toMatchObject({
        root,
        version: "2026.7.1",
        databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
      });
      withGatewayServiceInstallation({ installation }, () => {
        const migrate = () =>
          assertGatewayServiceSchemaMigrationAllowed(
            path.join(callerState, "state", "openclaw.sqlite"),
            1,
            2,
          );
        if (selector === "state" || selector === "argv" || windows) {
          expect(migrate).toThrow("Refusing a forward database schema migration");
        } else {
          expect(migrate).not.toThrow();
        }
      });
    });
  },
);

const prepare = ["doctor", "--client-credentials", "--fix", "--non-interactive"] as const;
const marker = "OPENCLAW_REPLACING_GATEWAY_SERVICE_ENTRYPOINT";
const definition = "OPENCLAW_REPLACING_GATEWAY_SERVICE_DEFINITION";

async function captureDefinition(plist: string) {
  return (await captureTestLaunchAgentDefinition(plist)).replacementDigest;
}

async function writeDoctorPlist(
  plist: string,
  label: string,
  programArguments: string[],
  home?: string,
) {
  const options = { label, programArguments, environment: home ? { HOME: home } : undefined };
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await fs.writeFile(
    plist,
    buildLaunchAgentPlist({ ...options, stdoutPath: "log", stderrPath: "log" }),
  );
}

async function writeDoctorBuild(runtimeDir: string, build: string) {
  const root = path.join(runtimeDir, build);
  const pkg = path.join(root, "lib/node_modules/openclaw");
  const cli = path.join(pkg, "openclaw.mjs");
  const bun = path.join(root, "bin/bun");
  await fs.mkdir(pkg, { recursive: true });
  await fs.mkdir(path.dirname(bun), { recursive: true });
  await fs.writeFile(cli, "");
  await fs.writeFile(path.join(pkg, "package.json"), '{"name":"openclaw","version":"2026.7.1"}');
  await fs.writeFile(bun, `fixture ${build}`, { mode: 0o700 });
  return { root, cli, bun };
}

it("refuses replacement before Doctor runs if the captured plist is missing, changed or unreadable", async () => {
  await withMockedPlatform("darwin", async () => {
    const home = dirs.make("missing-replacement-");
    const env = { HOME: home, OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.replacement-test" };
    const plist = resolveLaunchAgentPlistPath(env);
    const argv = ["node", "openclaw.mjs", ...prepare];
    const runDoctor = vi.fn();
    const inspect = (markers: NodeJS.ProcessEnv) =>
      inspectCliGatewayServiceInstallation(env, {
        argv,
        inheritedEnv: { ...env, ...markers },
      }).then(runDoctor);
    const entrypoint = path.join(home, "openclaw.mjs");
    await writeDoctorPlist(plist, env.OPENCLAW_LAUNCHD_LABEL, [
      process.execPath,
      entrypoint,
      "gateway",
    ]);
    const captured = { [marker]: entrypoint, [definition]: await captureDefinition(plist) };
    const print = vi
      .spyOn(nativeService, "execFileUtf8")
      .mockRejectedValue(new Error("unexpected print"));
    const denied = Object.assign(new Error("read denied"), { code: "EACCES" });
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(denied);
    const unreadable = inspect(captured);
    await expect(unreadable).rejects.toBeInstanceOf(ReplacementDoctorTargetError);
    await expect(unreadable).rejects.toMatchObject({ message: "read denied", cause: denied });
    await fs.appendFile(plist, "\n");
    await expect(inspect(captured)).rejects.toThrow(/definition/);
    await fs.writeFile(plist, "unparseable plist");
    await expect(
      inspect({ ...captured, [definition]: await captureDefinition(plist) }),
    ).rejects.toThrow();
    await fs.unlink(plist);
    await expect(inspect(captured)).rejects.toMatchObject({ cause: { code: "ENOENT" } });
    await expect(inspect({ [marker]: entrypoint })).rejects.toThrow(/definition and entrypoint/);
    await expect(inspect({ [definition]: captured[definition] })).rejects.toThrow(
      /definition and entrypoint/,
    );
    expect(runDoctor).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    await inspect({});
    expect(runDoctor).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});

async function createDoctorSidecarFixture(wrapped: boolean) {
  const home = dirs.make("doctor-sidecar-");
  const label = "ai.openclaw.replacement-test";
  const env = { HOME: home, OPENCLAW_STATE_DIR: home, OPENCLAW_LAUNCHD_LABEL: label };
  const plist = resolveLaunchAgentPlistPath(env);
  const { expectedEnvironmentFilePath: exports, expectedEnvironmentWrapperPath: wrapper } =
    resolveLaunchAgentEnvironmentReadOptions(env, label);
  const runtime = path.join(home, ".openclaw/runtime");
  const { cli: entry, root, bun } = await writeDoctorBuild(runtime, "old");
  const executable = wrapped ? path.join(runtime, "service/bun") : bun;
  const args = [executable, "--no-install", entry, "gateway"];
  await fs.mkdir(path.dirname(exports), { recursive: true });
  const originalEnv = "export SAMPLE='original'\n";
  await fs.writeFile(exports, originalEnv);
  if (wrapped) {
    await fs.mkdir(path.dirname(executable));
    await fs.copyFile(bun, executable);
    await fs.writeFile(wrapper, buildLaunchAgentEnvironmentWrapper());
    args.unshift("/bin/sh", wrapper, exports);
  }
  await writeDoctorPlist(plist, label, args);
  const { plistDigest, replacementDigest } = await captureTestLaunchAgentDefinition(
    plist,
    exports,
    wrapped ? wrapper : undefined,
  );
  const domain = resolveLaunchAgentGuiDomain();
  const unloaded = {
    code: 113,
    termination: "exit" as const,
    stdout: "",
    stderr: `Could not find service "${label}" in domain for user ${domain.replace("/", ": ")}`,
  };
  vi.spyOn(launchdSystem, "assertNoSystemLaunchDaemonOwnership").mockResolvedValue(undefined);
  const print = vi.spyOn(nativeService, "execFileUtf8").mockResolvedValue(unloaded);
  const capturedEntry = await fs.realpath(entry);
  const argv = ["node", "openclaw.mjs", ...prepare];
  const inheritedEnv = { ...env, [marker]: capturedEntry, [definition]: replacementDigest };
  const files = { root, bun, executable, exports, wrapper, originalEnv };
  const inspect = (digest: string) =>
    inspectCliGatewayServiceInstallation(env, {
      argv,
      inheritedEnv: { ...inheritedEnv, [definition]: digest },
    });
  return {
    files,
    env,
    argv,
    inheritedEnv,
    inspect,
    replacementDigest,
    plistDigest,
    print,
    unloaded,
  };
}

it.each(["reload", "environment edit"])(
  "refuses Doctor on %s during Bun verification",
  async (change) => {
    await withMockedPlatform("darwin", async () => {
      const { env, argv, inheritedEnv, files, print, unloaded } =
        await createDoctorSidecarFixture(true);
      const hashFile = cryptoDigest.sha256File;
      const hash = vi.spyOn(cryptoDigest, "sha256File").mockImplementation(async (file) => {
        const digest = await hashFile(file);
        if (file === files.executable) {
          if (change === "reload") {
            print.mockResolvedValue({
              ...unloaded,
              code: 0,
              stdout: "state = running",
              stderr: "",
            });
          } else {
            await fs.appendFile(files.exports, "export SAMPLE='edited'\n");
          }
        }
        return digest;
      });
      const previousExitCode = process.exitCode;
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        process.exitCode = 0;
        const admitted = await withEnvAsync(
          { ...env, OPENCLAW_PROFILE: undefined, OPENCLAW_HOME: undefined },
          () =>
            prepareCliServiceInstallation(argv, {
              serviceInstallation: {},
              runtimeRecoveryEnv: inheritedEnv,
            }),
        );
        expect(hash).toHaveBeenCalledWith(files.executable);
        expect(admitted).toBe(false);
        expect(process.exitCode).toBe(75);
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining(
            change === "reload" ? "is booted out" : "definition does not match",
          ),
        );
      } finally {
        process.exitCode = previousExitCode;
      }
    });
  },
);

it.each(["inline", "wrapped"])("rechecks %s sidecars and runtime for Doctor", async (kind) => {
  await withMockedPlatform("darwin", async () => {
    const wrapped = kind === "wrapped";
    const { files, inspect, replacementDigest, plistDigest, print, unloaded } =
      await createDoctorSidecarFixture(wrapped);
    const { root, bun, executable, exports, wrapper, originalEnv } = files;
    await expect(inspect(replacementDigest)).resolves.toBeUndefined();
    for (const target of new Set([root, bun, executable])) {
      print.mockImplementationOnce(async () => {
        await fs.rename(target, `${target}.moved`);
        await fs.symlink(`${target}.moved`, target);
        return unloaded;
      });
      await expect(inspect(replacementDigest), target).rejects.toBeInstanceOf(
        ReplacementDoctorTargetError,
      );
      await fs.unlink(target);
      await fs.rename(`${target}.moved`, target);
    }
    if (wrapped) {
      await fs.writeFile(executable, "fixture new");
      await expect(inspect(replacementDigest)).rejects.toBeInstanceOf(ReplacementDoctorTargetError);
      await fs.copyFile(bun, executable);
    }
    await expect(inspect(plistDigest)).rejects.toBeInstanceOf(ReplacementDoctorTargetError);
    await fs.appendFile(exports, "export SAMPLE='edited'\n");
    await expect(inspect(replacementDigest)).rejects.toThrow(/definition does not match/);
    await fs.writeFile(exports, originalEnv);
    print.mockImplementationOnce(async () => {
      await fs.appendFile(wrapper, "# operator edit\n");
      return unloaded;
    });
    await expect(inspect(replacementDigest)).rejects.toThrow(/definition does not match/);
  });
});

it("admits replacement only for the matching booted-out LaunchAgent", async () => {
  await withMockedPlatform("darwin", async () => {
    const home = dirs.make("service-replacement-");
    const env = { HOME: home, OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.replacement-test" };
    const runtime = path.join(home, ".openclaw/runtime");
    const { cli: stale, bun } = await writeDoctorBuild(runtime, "stale-package");
    const { cli: other } = await writeDoctorBuild(runtime, "other-package");
    const plist = resolveLaunchAgentPlistPath(env);
    const writePlist = (label: string) =>
      writeDoctorPlist(plist, label, [bun, stale, "gateway"], home);
    await writePlist(env.OPENCLAW_LAUNCHD_LABEL);
    const digest = await captureDefinition(plist);
    const dotenvPath = path.join(home, ".env");
    await fs.writeFile(dotenvPath, `${marker}=${stale}\n${definition}=${digest}\n`);
    const bunStartupEnv = parseEnv(await fs.readFile(dotenvPath, "utf8"));
    expect(bunStartupEnv[marker]).toBe(stale);
    const domain = resolveLaunchAgentGuiDomain();
    const target = `${domain}/${env.OPENCLAW_LAUNCHD_LABEL}`;
    const missingJob = `Could not find service "${env.OPENCLAW_LAUNCHD_LABEL}" in domain for user gui: ${process.getuid?.() ?? 501}`;
    const registrations = {
      running: { code: 0, stdout: `${target} = {\n\tstate = running\n}`, stderr: "" },
      idle: { code: 0, stdout: `${target} = {\n\tstate = not running\n}`, stderr: "" },
      unknown: { code: 13, stdout: "", stderr: "Permission denied" },
      noDomain: { code: 125, stdout: "", stderr: "Domain not found" },
      spawnError: { code: 1, stdout: "", stderr: "launchctl not found" },
      notFound: { code: 113, stdout: "", stderr: "Path not found" },
      otherJob: {
        code: 113,
        stdout: "",
        stderr: missingJob.replace(env.OPENCLAW_LAUNCHD_LABEL, "another.job"),
      },
      unloaded: { code: 113, stdout: "", stderr: `Bad request.\n${missingJob}\n` },
    };
    const print = vi.spyOn(nativeService, "execFileUtf8");
    const checkSystem = vi
      .spyOn(launchdSystem, "assertNoSystemLaunchDaemonOwnership")
      .mockResolvedValue(undefined);
    for (const [source, args, replacing, registration, outcome] of [
      ["bun-dotenv", prepare, undefined, "unloaded", "refused"],
      ["launch", prepare, stale, "running", "refused"],
      ["launch", prepare, stale, "idle", "refused"],
      ["launch", prepare, stale, "unknown", "refused"],
      ["launch", prepare, stale, "noDomain", "refused"],
      ["launch", prepare, stale, "spawnError", "refused"],
      ["lookup-error", prepare, stale, "unloaded", "refused"],
      ["launch", prepare, stale, "notFound", "refused"],
      ["launch", prepare, stale, "otherJob", "refused"],
      ["launch", prepare, stale, "unloaded", "admitted"],
      ["launch", prepare, other, "unloaded", "refused"],
      ["launch", prepare, undefined, "unloaded", "ordinary"],
      ["launch", ["doctor", "--fix"], stale, "unloaded", "ordinary"],
      ["launch", ["gateway", "run"], stale, "unloaded", "ordinary"],
      ["workspace", prepare, undefined, "unloaded", "ordinary"],
      ["workspace", prepare, stale, "unloaded", "refused"],
      ["state", prepare, undefined, "unloaded", "ordinary"],
      ["mismatched-label", prepare, stale, "unloaded", "refused"],
    ] as const) {
      if (source === "mismatched-label") {
        await writePlist("ai.openclaw.other-job");
      }
      checkSystem.mockClear();
      print.mockClear().mockResolvedValue({
        ...registrations[registration],
        termination: registration === "spawnError" ? "error" : "exit",
      });
      if (source === "lookup-error") {
        print.mockRejectedValueOnce(new Error("launchctl lookup failed"));
      }
      const inheritedEnv = {
        ...env,
        [marker]: source === "bun-dotenv" ? bunStartupEnv[marker] : replacing,
        [definition]:
          source === "bun-dotenv"
            ? bunStartupEnv[definition]
            : source === "mismatched-label"
              ? await captureDefinition(plist)
              : source === "launch" || source === "lookup-error"
                ? replacing && digest
                : undefined,
      };
      const effectiveEnv = { ...inheritedEnv };
      if (source === "bun-dotenv") {
        clearAmbiguousMacReplacementMarker({ env: inheritedEnv, cwd: home, bun: true });
      }
      if (source === "workspace") {
        loadWorkspaceDotEnvFile(dotenvPath, { env: effectiveEnv });
      } else if (source === "state") {
        loadGlobalRuntimeDotEnvFiles({ stateEnvPath: dotenvPath, env: effectiveEnv });
      }
      const inspect = () =>
        inspectCliGatewayServiceInstallation(effectiveEnv, {
          argv: ["node", "openclaw.mjs", ...args],
          inheritedEnv,
        });
      const inspection = inspect();
      if (outcome === "refused") {
        await expect(inspection, `${source}/${registration}`).rejects.toThrow();
        continue;
      }
      const installation = await inspection;
      withGatewayServiceInstallation({ installation }, () => {
        const migrate = () =>
          assertGatewayServiceSchemaMigrationAllowed(
            path.join(home, ".openclaw", "state", "openclaw.sqlite"),
            1,
            2,
          );
        if (outcome === "admitted") {
          expect(migrate).not.toThrow();
        } else {
          expect
            .soft(migrate, `${source}/${registration}`)
            .toThrow("Refusing a forward database schema migration");
        }
      });
      if (outcome === "admitted") {
        const labelCheck = [env.OPENCLAW_LAUNCHD_LABEL];
        expect(checkSystem.mock.calls).toEqual([labelCheck, labelCheck]);
        const printTarget = ["/bin/launchctl", ["print", target]];
        expect
          .soft(print.mock.calls.map(([file, commandArgs]) => [file, commandArgs]))
          .toEqual([printTarget, printTarget]);
        for (const message of [
          "System LaunchDaemon owns this label",
          "Cannot verify system ownership",
        ]) {
          checkSystem.mockRejectedValueOnce(new Error(message));
          await expect(inspect()).rejects.toThrow(message);
        }
      }
    }
  });
});
