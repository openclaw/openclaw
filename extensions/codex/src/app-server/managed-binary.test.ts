import { access, chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { embeddedAgentLog as log } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as pathExistence from "openclaw/plugin-sdk/path-existence-runtime";
import * as runner from "openclaw/plugin-sdk/process-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { SemVer } from "semver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMigrationProvider } from "../../migration-provider-api.js";
import { CodexAppServerStartupError } from "./attempt-timeouts.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerStartOptions as StartOptions } from "./config-contracts.js";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import * as desktopAppPaths from "./desktop-app-paths.js";
import * as installedProbe from "./installed-probe.js";
import {
  assertInstalledCodexAppServerVersion as assertVersion,
  INSTALLED_CODEX_PROBE_TIMEOUT_MS as PROBE_TIMEOUT,
  InstalledCodexProbeError,
  rejectInstalledCodexAppServer as rejectInstalled,
  resolveManagedCodexAppServerStartOptions as resolveOptions,
  resolveManagedCodexNativeCommand as nativeCommand,
  setManagedCodexPluginRoot as setPluginRoot,
} from "./managed-binary.js";
import { getSharedCodexAppServerClientState } from "./shared-client-lifecycle.js";
import { resolveCodexAppServerSpawnInvocation } from "./transport-stdio.js";
import { readCodexRuntimeUpdateFacts, resolveCodexPromptError } from "./usage-limit-error.js";
import { CODEX_APP_SERVER_VERSION as VERSION } from "./version.js";

// mock-isolation: Selection owns the synthetic handshake; native probe proof stays separate.
vi.mock("./installed-probe.js", () => ({ probeCodexAppServerHandshake: vi.fn() }));

const originalPlatform = process.platform;
let root: string;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => {
  root = tempDirs.make("openclaw-codex-");
});
afterEach(() => {
  vi.unstubAllGlobals();
  setPluginRoot(undefined);
  vi.restoreAllMocks();
});
function startOptions(managedCommandOrder?: StartOptions["managedCommandOrder"]): StartOptions {
  return {
    transport: "stdio",
    command: "codex",
    commandSource: "managed",
    ...(managedCommandOrder ? { managedCommandOrder } : {}),
    args: ["app-server", "--listen", "stdio://"],
    headers: {},
  };
}

function resolveStart(
  options: Parameters<typeof resolveOptions>[1] = {},
  order?: StartOptions["managedCommandOrder"],
) {
  return resolveOptions(startOptions(order), {
    platform: "linux",
    pluginRoot: root,
    ...options,
  });
}

function resolvedStart(command: string, order?: StartOptions["managedCommandOrder"]) {
  return { ...startOptions(order), command, commandSource: "resolved-managed" };
}

function managedCommandPath(owner: string, platform: NodeJS.Platform): string {
  return path.join(owner, "node_modules", ".bin", platform === "win32" ? "codex.cmd" : "codex");
}

async function writeFixture(file: string, contents: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
}

async function writeExecutable(file: string, contents = "#!/usr/bin/env node\n"): Promise<void> {
  await writeFixture(file, contents);
  await chmod(file, 0o755);
}

async function writePackage(owner: string, name: string, bin?: string) {
  await writeFixture(
    path.join(owner, "package.json"),
    JSON.stringify({
      name,
      ...(bin ? { type: "module", bin: { codex: bin } } : {}),
    }),
  );
}

async function writePackageLauncher(owner: string): Promise<string> {
  const packageRoot = path.join(owner, "node_modules", "@openai", "codex");
  const launcher = path.join(packageRoot, "bin", "codex.js");
  await writeExecutable(launcher);
  await writePackage(packageRoot, "@openai/codex", "bin/codex.js");
  return launcher;
}

describe("managed Codex app-server binary", () => {
  it.each(["/host/node", undefined])(
    "resolves the standalone Codex launcher with host Node %s",
    async (node) => {
      const launcher = await writePackageLauncher(root);
      vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
      const probe = vi.spyOn(runner, "resolveNodeRuntimeExecutableAsync").mockResolvedValue(node);
      const start = await resolveStart({ preferInstalled: false });
      expect(probe).toHaveBeenCalledOnce();
      const invocation = () => resolveCodexAppServerSpawnInvocation(start, {});
      if (!node) {
        expect(invocation).toThrow(launcher);
        expect(invocation).toThrow(/Install Node\.js or a native Codex/u);
        return;
      }
      expect(invocation()).toMatchObject({
        resolution: "node-entrypoint",
        command: node,
        argv: [launcher, ...start.args],
      });
      expect(probe).toHaveBeenCalledOnce();
    },
  );
  it("resolves native dependencies from the real package behind an isolated install shim", async () => {
    const platform = process.platform === "win32" ? "win32" : "linux";
    const modulesDir = path.join(root, "node_modules");
    const realScopeDir = path.join(modulesDir, ".pnpm", "codex-slot", "node_modules", "@openai");
    const packageRoot = path.join(realScopeDir, "codex");
    const platformRoot = path.join(realScopeDir, `codex-${platform}-x64`);
    const native = path.join(
      platformRoot,
      "vendor",
      platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl",
      "bin",
      platform === "win32" ? "codex.exe" : "codex",
    );
    const command = managedCommandPath(root, platform);
    await mkdir(path.join(modulesDir, "@openai"), { recursive: true });
    await writePackage(packageRoot, "@openai/codex");
    await writePackage(platformRoot, `@openai/codex-${platform}-x64`);
    await writeFixture(native, "native artifact fixture");
    await writeFixture(command, "launcher fixture");
    await symlink(
      packageRoot,
      path.join(modulesDir, "@openai", "codex"),
      platform === "win32" ? "junction" : "dir",
    );

    expect(nativeCommand(command, { platform, arch: "x64" })).toBe(native);
  });

  it("reports the signed desktop bundle binary as its native artifact", () => {
    const command =
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    expect(nativeCommand(command, { platform: "darwin", arch: "arm64" })).toBe(command);
  });

  it.each([true, false])(
    "uses embedded vendor binaries only when the platform package is absent (present=%s)",
    (platformPackagePresent) => {
      const packageRoot = "/repo/node_modules/@openai/codex";
      const embedded = `${packageRoot}/vendor/aarch64-apple-darwin/bin/codex`;
      expect(
        nativeCommand(`${packageRoot}/bin/codex.js`, {
          platform: "darwin",
          arch: "arm64",
          resolvePackageJson: (name) =>
            name === "@openai/codex"
              ? `${packageRoot}/package.json`
              : platformPackagePresent
                ? "/repo/node_modules/@openai/codex-darwin-arm64/package.json"
                : undefined,
          pathExists: (candidate) => candidate === embedded,
        }),
      ).toBe(platformPackagePresent ? undefined : embedded);
    },
  );

  it("resolves the isolated npm generation package without a local shim on Windows", async () => {
    const platform = "win32";
    const generation = path.join(root, "npm/projects/openclaw-codex-fixture--g-0123456789abcdef");
    const pluginRoot = path.join(generation, "node_modules", "@openclaw", "codex");
    await mkdir(pluginRoot, { recursive: true });
    const launcher = await writePackageLauncher(generation);
    await writePackageLauncher(path.join(root, "npm", "projects", "openclaw-codex-fixture"));
    await writeExecutable(managedCommandPath(root, platform));

    await expect(resolveStart({ platform, pluginRoot })).resolves.toEqual(resolvedStart(launcher));
  });

  it("shares the registered owner with separately loaded runtime modules", async () => {
    const launcher = await writePackageLauncher(root);
    setPluginRoot(root);
    vi.resetModules();
    const runtimeCopy = await import("./managed-binary.js");
    await expect(
      runtimeCopy.resolveManagedCodexAppServerStartOptions(startOptions(), {
        platform: "linux",
      }),
    ).resolves.toMatchObject({ command: launcher });
  });

  it("resolves a managed start after loading only the public migration provider", async () => {
    buildMigrationProvider();

    await expect(
      resolveStart({ pluginRoot: undefined, preferInstalled: false }),
    ).resolves.toMatchObject({ commandSource: "resolved-managed" });
  });

  it("preserves an explicit command override without managed discovery", async () => {
    const explicit = resolveCodexAppServerRuntimeOptions({
      pluginConfig: { appServer: { command: "/operator/config-codex" } },
      env: { OPENCLAW_CODEX_APP_SERVER_BIN: "/operator/env-codex" },
      codexConfigToml: null,
      requirementsToml: null,
    }).start;
    const pathExists = vi.spyOn(pathExistence, "canAccess").mockResolvedValue(false);
    expect(explicit).toMatchObject({ commandSource: "config", command: "/operator/config-codex" });
    await expect(resolveOptions(explicit)).resolves.toBe(explicit);
    expect(pathExists).not.toHaveBeenCalled();
  });

  it.each([
    {
      order: "package-only",
      desktopCommands: [
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
      ],
    },
    {
      order: "desktop-first",
      desktopCommands: [
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      ],
    },
  ] as const)(
    "honors macOS $order ordering with desktop bundles present",
    async ({ order, desktopCommands }) => {
      const launcher = await writePackageLauncher(root);
      const commands = order === "package-only" ? [launcher] : [...desktopCommands, launcher];
      vi.spyOn(pathExistence, "canAccess").mockImplementation(async (candidate) =>
        candidate.startsWith("/Applications/")
          ? desktopCommands.some((command) => command === candidate)
          : access(candidate).then(
              () => true,
              () => false,
            ),
      );
      await expect(
        resolveOptions(startOptions(order), {
          platform: "darwin",
          pluginRoot: root,
        }),
      ).resolves.toEqual({
        ...startOptions(order),
        command: commands[0],
        commandSource: "resolved-managed",
        ...(commands.length > 1 ? { managedFallbackCommandPaths: commands.slice(1) } : {}),
      });
    },
  );

  it("fails clearly when the managed package is absent even with an ancestor shim", async () => {
    const pluginRoot = path.join(root, "extensions", "codex");
    await mkdir(pluginRoot, { recursive: true });
    await writeExecutable(managedCommandPath(root, "linux"));
    await expect(resolveStart({ pluginRoot })).rejects.toThrow(
      "Managed Codex app-server binary was not found",
    );
  });

  it("requires a loader-registered owner instead of guessing from the runtime module", async () => {
    await expect(resolveStart({ pluginRoot: undefined })).rejects.toThrow(
      "Codex plugin root is unavailable",
    );
  });
});

const installedState = (globalThis as Record<PropertyKey, unknown>)[
  Symbol.for("openclaw.codexInstalledAppServer")
] as {
  selection?: Promise<unknown>;
  selected?: { command: string; nativeCommand: string; version: string };
  rejected?: string;
  skipped?: unknown;
};

const NATIVE_TRIPLES: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
};
const NEWER = new SemVer(VERSION).inc("minor").version;

describe.skipIf(process.platform === "win32")("installed Codex selection", () => {
  let bin: string;
  beforeEach(async () => {
    bin = path.join(root, "prefix", "bin");
    await mkdir(bin, { recursive: true });
    delete installedState.selection;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.mocked(installedProbe.probeCodexAppServerHandshake).mockReset();
    vi.unstubAllEnvs();
    Object.defineProperty(process, "platform", { value: originalPlatform });
    installedState.selection = Promise.resolve(undefined);
    delete installedState.selected;
    delete installedState.rejected;
    delete installedState.skipped;
  });

  async function installNpmCodex(versionScript = `echo "codex-cli ${NEWER}"`) {
    const target = `${process.platform}-${process.arch}`;
    const packageRoot = path.join(root, "prefix", "lib", "node_modules", "@openai", "codex");
    const platformRoot = path.join(packageRoot, "node_modules", "@openai", `codex-${target}`);
    const native = path.join(platformRoot, "vendor", NATIVE_TRIPLES[target]!, "bin", "codex");
    const launcher = await writePackageLauncher(path.join(root, "prefix", "lib"));
    await writePackage(platformRoot, `@openai/codex-${target}`);
    await writeExecutable(native, `#!/bin/sh\n${versionScript}\n`);
    await symlink(launcher, path.join(bin, "codex"));
    return { launcher, native };
  }

  async function select(
    probes: {
      probeHandshake?: (command: string) => Promise<string | undefined>;
      runVersion?: (nativeCommand: string) => Promise<string>;
    } = {},
    selectionTimeoutMs?: number,
  ) {
    vi.stubEnv("PATH", bin);
    vi.spyOn(installedProbe, "probeCodexAppServerHandshake").mockImplementation(
      (command) => probes.probeHandshake?.(command) ?? Promise.resolve(NEWER),
    );
    if (probes.runVersion) {
      const runVersion = probes.runVersion;
      vi.spyOn(runner, "runUtf8CommandWithTimeout").mockImplementation(async (argv) => {
        const stdout = await runVersion(argv[0] ?? "");
        return { stdout, stderr: "", code: 0, signal: null, killed: false, termination: "exit" };
      });
    }
    await writePackageLauncher(root);
    await resolveStart({ selectionTimeoutMs });
    return installedState.selected;
  }
  const expectBundled = (probes?: Parameters<typeof select>[0]) =>
    expect(select(probes)).resolves.toBeUndefined();

  function selectInstalled(command = "/opt/codex/bin/codex", nativePath = command) {
    const selected = { command, nativeCommand: nativePath, version: NEWER };
    installedState.selection = Promise.resolve(selected);
    installedState.selected = selected;
    return selected;
  }

  it("selects a newer npm-installed Codex after its version and handshake probes", async () => {
    const { launcher, native } = await installNpmCodex(`echo "codex-cli ${NEWER}"`);
    const probeHandshake = vi.fn(async () => NEWER);

    await expect(select({ probeHandshake })).resolves.toEqual({
      command: launcher,
      nativeCommand: native,
      version: NEWER,
    });
    expect(probeHandshake).toHaveBeenCalledExactlyOnceWith(launcher);
  });

  it.each([
    { output: `echo "codex-cli ${VERSION}"`, reason: "is not newer" },
    { output: 'echo "codex-cli 0.149.0"', reason: "0.149.0 is not newer" },
    { output: `echo "codex-cli ${NEWER}-alpha.4"`, reason: "is a prerelease" },
    { output: 'echo "codex-cli 1.0.0"', reason: "1.0.0 is a different major version" },
    { output: 'echo "garbage"', reason: "did not report a parseable version" },
    { output: "exit 3", reason: "--version failed: Version check failed (3)" },
  ])("keeps the bundled package when the installed Codex $reason", async ({ output }) => {
    await installNpmCodex(output);
    const probeHandshake = vi.fn(async () => NEWER);

    await expectBundled({ probeHandshake });
    expect(probeHandshake).not.toHaveBeenCalled();
  });

  function updateRequiredMessage(start: StartOptions) {
    const client = { getServerVersion: () => VERSION } as unknown as CodexAppServerClient;
    getSharedCodexAppServerClientState().startMetadata.set(client, {
      requestedStartOptions: start,
      startOptions: start,
    });
    const error = resolveCodexPromptError(
      {
        message:
          "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
        codexErrorInfo: "modelNotFound",
      },
      { model: "gpt-6.2-sol", ...readCodexRuntimeUpdateFacts(client) },
    );
    expect(error).toMatchObject({ code: "harness_update_required" });
    return error instanceof Error ? error.message : undefined;
  }
  const bundledNeedsNewer = `gpt-6.2-sol needs a newer Codex than ${VERSION}, the version that ships with OpenClaw.`;
  const whenNewerIsOut = `Once a stable Codex newer than ${VERSION} with the same major version is out, install it with "npm i -g @openai/codex" and restart the Gateway.`;

  it.each([
    {
      installed: `${NEWER}-alpha.9`,
      instruction: `OpenClaw skipped your installed Codex ${NEWER}-alpha.9 because it’s a prerelease, and OpenClaw switches automatically only to stable releases. To use it anyway, set plugins.entries.codex.config.appServer.command or OPENCLAW_CODEX_APP_SERVER_BIN to its path, which the Gateway log shows, then restart the Gateway.`,
    },
    {
      installed: VERSION,
      instruction: `OpenClaw skipped your installed Codex ${VERSION} because it isn’t newer. ${whenNewerIsOut}`,
    },
    { installed: undefined, instruction: whenNewerIsOut },
  ])(
    "explains why the bundled Codex ran when installed is $installed",
    async ({ installed, instruction }) => {
      if (installed) {
        await installNpmCodex(`echo "codex-cli ${installed}"`);
      }
      vi.stubEnv("PATH", bin);
      await writePackageLauncher(root);

      expect(updateRequiredMessage(await resolveStart())).toBe(
        `${bundledNeedsNewer} ${instruction} Or choose another model.`,
      );
    },
  );

  const override =
    "set plugins.entries.codex.config.appServer.command or OPENCLAW_CODEX_APP_SERVER_BIN to its path, which the Gateway log shows, then restart the Gateway.";
  it.each([
    {
      name: "managed requirements",
      failure: () =>
        new InstalledCodexProbeError(
          "managed-requirements",
          "managed Codex configuration prevents an isolated selection probe",
        ),
      instruction: `Codex requirements on the computer running OpenClaw block automatic selection of your installed Codex ${NEWER}. To use it anyway, ${override}`,
    },
    {
      name: "timeout",
      failure: () => new InstalledCodexProbeError("timed-out", "timed out after 4000 ms"),
      instruction: `OpenClaw didn’t get an answer from your installed Codex ${NEWER} in time during startup. Restart the Gateway to check it again.`,
    },
    {
      name: "install fault",
      failure: () => new Error("exited (1) before answering initialize"),
      instruction: `OpenClaw couldn’t use your installed Codex ${NEWER}, and the Gateway log says why. Repair or reinstall it, then restart the Gateway.`,
    },
  ])("matches the advice to a handshake $name", async ({ failure, instruction }) => {
    await installNpmCodex();
    await expectBundled({
      probeHandshake: async () => {
        throw failure();
      },
    });

    expect(updateRequiredMessage(await resolveStart())).toBe(
      `${bundledNeedsNewer} ${instruction} Or choose another model.`,
    );
  });

  it("suggests a restart when the selected Codex times out during startup", async () => {
    const { command } = selectInstalled();
    rejectInstalled(command, new CodexAppServerStartupError("timed_out"));
    await writePackageLauncher(root);

    expect(updateRequiredMessage(await resolveStart())).toBe(
      `${bundledNeedsNewer} OpenClaw didn’t get an answer from your installed Codex ${NEWER} in time during startup. Restart the Gateway to check it again. Or choose another model.`,
    );
  });

  it("asks for a repair instead of the override when the installed Codex disappears", async () => {
    selectInstalled(path.join(root, "missing", "codex"));
    await writePackageLauncher(root);

    expect(updateRequiredMessage(await resolveStart())).toBe(
      `${bundledNeedsNewer} OpenClaw couldn’t use your installed Codex ${NEWER}, and the Gateway log says why. Repair or reinstall it, then restart the Gateway. Or choose another model.`,
    );
  });

  it("keeps calling a running installed Codex installed after another start rejects it", async () => {
    const { command } = selectInstalled();
    const start: StartOptions = { ...startOptions(), command, commandSource: "resolved-managed" };
    rejectInstalled(command, new Error("spawn failed"));

    expect(updateRequiredMessage(start)).toBe(
      `gpt-6.2-sol needs a newer Codex than ${VERSION}. Update your global Codex with "npm i -g @openai/codex", then restart the Gateway. Or choose another model.`,
    );
  });

  it("keeps the bundled package without a codex on PATH", async () => {
    await expectBundled();
  });

  it.each(["timeout", "mismatch"])("keeps the bundled package on handshake %s", async (failure) => {
    await installNpmCodex();
    await expectBundled({
      probeHandshake: async () => {
        if (failure === "mismatch") {
          return VERSION;
        }
        throw new Error("timed out after 15000 ms");
      },
    });
  });

  it("reserves bundled startup time across the complete cold selection", async () => {
    await installNpmCodex();
    const probeHandshake = vi.fn(async () => NEWER);
    vi.useFakeTimers({ toFake: ["performance"] });
    await expectBundled({
      runVersion: async () => {
        vi.advanceTimersByTime(PROBE_TIMEOUT + 1);
        return `codex-cli ${NEWER}`;
      },
      probeHandshake,
    });
    expect(probeHandshake).not.toHaveBeenCalled();
  });

  it("returns the bundled pin within a caller's shorter selection budget and ignores late success", async () => {
    await installNpmCodex();
    const entered = createDeferred<void>();
    const completed = createDeferred<string>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const selected = select(
        {
          runVersion: async () => `codex-cli ${NEWER}`,
          probeHandshake: async () => {
            entered.resolve();
            return completed.promise;
          },
        },
        100,
      );
      await entered.promise;
      await vi.advanceTimersByTimeAsync(100);
      await expect(selected).resolves.toBeUndefined();
      completed.resolve(NEWER);
      await expectBundled();
      expect(updateRequiredMessage(await resolveStart())).toBe(
        `${bundledNeedsNewer} OpenClaw didn’t get an answer from your installed Codex in time during startup. Restart the Gateway to check it again. Or choose another model.`,
      );
    } finally {
      completed.resolve(NEWER);
    }
  });

  it("rejects script wrappers that are not the official npm launcher", async () => {
    await writeExecutable(path.join(bin, "codex"), `#!/bin/sh\necho "codex-cli ${NEWER}"\n`);

    await expectBundled();
  });

  it("accepts a standalone native Codex as its own native artifact", async () => {
    const standalone = path.join(root, "standalone", "bin", "codex");
    await mkdir(path.dirname(standalone), { recursive: true });
    await writeFile(standalone, "\u007fELF native fixture");
    await chmod(standalone, 0o755);
    await symlink(standalone, path.join(bin, "codex"));
    const runVersion = vi.fn(async () => `codex-cli ${NEWER}\n`);

    await expect(select({ runVersion })).resolves.toEqual({
      command: standalone,
      nativeCommand: standalone,
      version: NEWER,
    });
    expect(runVersion).toHaveBeenCalledExactlyOnceWith(standalone);
  });

  it("does not adopt a desktop-owned binary found through a PATH symlink", async () => {
    const desktop = path.join(root, "Codex.app", "Contents", "Resources", "codex");
    await writeExecutable(desktop, "\u007fELF native fixture");
    await symlink(desktop, path.join(bin, "codex"));
    vi.spyOn(desktopAppPaths, "resolveMacOSDesktopCodexAppServerCommandCandidates").mockReturnValue(
      [desktop],
    );
    const runVersion = vi.spyOn(runner, "runUtf8CommandWithTimeout");
    const probeHandshake = vi.spyOn(installedProbe, "probeCodexAppServerHandshake");
    vi.stubEnv("PATH", bin);
    Object.defineProperty(process, "platform", { value: "darwin" });

    await writePackageLauncher(root);
    await resolveStart({ platform: "darwin" });
    expect(installedState.selected).toBeUndefined();
    expect(runVersion).not.toHaveBeenCalled();
    expect(probeHandshake).not.toHaveBeenCalled();
  });

  it("starts the selected installed binary unless the caller pins the package", async () => {
    const packaged = await writePackageLauncher(root);
    const selected = selectInstalled("/opt/codex/launcher", "/opt/codex/native");
    vi.spyOn(pathExistence, "canAccess").mockResolvedValue(true);
    await expect(resolveStart()).resolves.toMatchObject({
      command: selected.command,
      commandSource: "resolved-managed",
      managedFallbackCommandPaths: [packaged],
    });
    expect(nativeCommand(selected.command)).toBe(selected.nativeCommand);
    await expect(resolveStart({ preferInstalled: false })).resolves.toMatchObject({
      command: packaged,
    });
  });

  it("starts and reports the desktop app for desktop-first without probing PATH", async () => {
    const packaged = await writePackageLauncher(root);
    const accessPath = vi
      .spyOn(pathExistence, "canAccess")
      .mockImplementation(async (command) => command.includes("Codex.app") || command === packaged);

    await expect(resolveStart({ platform: "darwin" }, "desktop-first")).resolves.toMatchObject({
      command: expect.stringContaining("Codex.app"),
      managedFallbackCommandPaths: expect.arrayContaining([packaged]),
    });
    expect(installedState.selection).toBeUndefined();

    const { launcher, native } = await installNpmCodex();
    vi.stubEnv("PATH", bin);
    vi.spyOn(installedProbe, "probeCodexAppServerHandshake").mockResolvedValue(NEWER);
    accessPath.mockImplementation(async (command) =>
      [packaged, launcher, native].includes(command),
    );
    await expect(resolveStart({ platform: "darwin" }, "desktop-first")).resolves.toMatchObject({
      command: launcher,
    });
  });

  it.each(["launcher", "native executable"])(
    "drops an installed Codex whose %s disappeared after selection",
    async (missing) => {
      const packaged = await writePackageLauncher(root);
      const selected = selectInstalled(
        "/opt/codex/lib/node_modules/@openai/codex/bin/codex.js",
        "/opt/codex/lib/node_modules/@openai/codex-linux-x64/vendor/codex",
      );
      const gone = missing === "launcher" ? selected.command : selected.nativeCommand;
      vi.spyOn(pathExistence, "canAccess").mockImplementation(async (command) => command !== gone);

      await expect(resolveStart()).resolves.toMatchObject({ command: packaged });
    },
  );

  it("lets every start that captured a rejected installed Codex fall back, logging once", () => {
    const selected = selectInstalled();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);

    expect(rejectInstalled(selected.command, new Error("spawn EACCES"))).toBe(true);
    expect(rejectInstalled(selected.command, new Error("spawn EACCES"))).toBe(true);
    expect(rejectInstalled("/usr/bin/other-codex", new Error("boom"))).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(() => assertVersion(selected.command, NEWER)).toThrow(
      "another start already rejected this installed Codex",
    );
    expect(() => assertVersion("/usr/bin/other-codex", NEWER)).not.toThrow();
  });
});
