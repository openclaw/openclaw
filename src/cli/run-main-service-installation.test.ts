import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { buildLaunchAgentPlist } from "../daemon/launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "../daemon/launchd-plist.test-support.js";
import { resolveLaunchAgentPlistPath } from "../daemon/launchd-service-files.js";
import { buildTaskScript } from "../daemon/schtasks-layout.js";
import { withGatewayServiceInstallation } from "../infra/gateway-service-installation-context.js";
import * as openClawRoot from "../infra/openclaw-root.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import * as exec from "../process/exec.js";
import { assertGatewayServiceSchemaMigrationAllowed } from "../state/openclaw-state-service-installation.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { cliServiceInspectionImportEntrypoint } from "./cli-entrypoint.test-support.js";
import { formatCliProcessFailure, runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { inspectCliGatewayServiceInstallation } from "./run-main-service-installation.js";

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
    await fs.mkdir(path.dirname(plist), { recursive: true });
    await fs.writeFile(
      plist,
      buildLaunchAgentPlist({
        label: env.OPENCLAW_LAUNCHD_LABEL,
        programArguments: ["node", "relative-entry.mjs", "gateway"],
        stdoutPath: path.join(home, "stdout.log"),
        stderrPath: path.join(home, "stderr.log"),
      }),
    );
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

// #211777: a service written for an older package tree forwards through its launcher marker to
// the release this Gateway runs, so it is not an older installation.
it("does not report an older service when its package tree forwards to this release", async () => {
  await withMockedPlatform("darwin", async () => {
    const home = dirs.make("forwarded-service-");
    const env = { HOME: home, OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.forwarded-test" };
    const prefix = path.join(home, ".openclaw", "git-install");
    const release = path.join(prefix, "releases", "r2", "openclaw");
    await fs.mkdir(path.join(release, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(release, "package.json"),
      '{"name":"openclaw","version":"2099.1.2"}',
    );
    await fs.writeFile(path.join(release, "dist", "index.js"), "");
    await fs.symlink(path.relative(prefix, release), path.join(prefix, "openclaw"));
    const launcher = path.join(prefix, "openclaw-launcher.mjs");
    await fs.writeFile(launcher, "");
    const tree = path.join(home, "npm", "lib", "node_modules", "openclaw");
    await fs.mkdir(tree, { recursive: true });
    await fs.writeFile(path.join(tree, "package.json"), '{"name":"openclaw","version":"2026.7.1"}');
    await fs.writeFile(path.join(tree, "openclaw.mjs"), "");
    await fs.writeFile(path.join(tree, "release-launcher-forward.mjs"), "");
    await fs.writeFile(path.join(tree, ".openclaw-launcher"), `${launcher}\n`);
    const plist = resolveLaunchAgentPlistPath(env);
    await fs.mkdir(path.dirname(plist), { recursive: true });
    await fs.writeFile(
      plist,
      buildLaunchAgentPlist({
        label: env.OPENCLAW_LAUNCHD_LABEL,
        programArguments: [process.execPath, path.join(tree, "openclaw.mjs"), "gateway"],
        stdoutPath: path.join(home, "stdout.log"),
        stderrPath: path.join(home, "stderr.log"),
      }),
    );
    vi.spyOn(openClawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(release);

    await expect(inspectCliGatewayServiceInstallation(env)).resolves.toBeUndefined();

    await fs.rm(path.join(tree, ".openclaw-launcher"));
    await expect(inspectCliGatewayServiceInstallation(env)).resolves.toMatchObject({
      version: "2026.7.1",
    });
  });
});
