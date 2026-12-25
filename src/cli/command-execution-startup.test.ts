import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { resolveCliStartupPolicy } from "./command-startup-policy.js";

function startupPolicy(overrides: Partial<ReturnType<typeof resolveCliStartupPolicy>> = {}) {
  return {
    suppressDoctorStdout: true,
    hideBanner: false,
    skipConfigGuard: false,
    loadPlugins: false,
    pluginRegistry: { scope: "channels" as const },
    ...overrides,
  };
}

const emitCliBannerMock = vi.hoisted(() => vi.fn());
const routeLogsToStderrMock = vi.hoisted(() => vi.fn());
const ensureConfigReadyMock = vi.hoisted(() => vi.fn(async () => {}));
const ensureCliPluginRegistryLoadedMock = vi.hoisted(() => vi.fn(async () => {}));
const runCommandMock = vi.hoisted(() => vi.fn(async () => {}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// mock-isolation: Observe startup ordering without emitting a real terminal banner.
vi.mock("./banner.js", () => ({ emitCliBanner: emitCliBannerMock }));

vi.mock("../logging/console.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/console.js")>();
  return { ...actual, routeLogsToStderr: routeLogsToStderrMock };
});

// mock-isolation: Control startup admission without loading operator configuration.
vi.mock("./program/config-guard.js", () => ({ ensureConfigReady: ensureConfigReadyMock }));

vi.mock("./plugin-registry-loader.js", () => ({
  ensureCliPluginRegistryLoaded: ensureCliPluginRegistryLoadedMock,
}));

// mock-isolation: Dispatch the routed command without loading operator configuration.
vi.mock("./config-cli.js", () => ({ runConfigUnset: runCommandMock }));

describe("command-execution-startup", () => {
  let mod: typeof import("./command-execution-startup.js");
  const argv = ["node", "openclaw", "status"];
  const cliRuntime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

  beforeAll(async () => {
    vi.resetModules();
    mod = await import("./command-execution-startup.js");
  });

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("preserves console exports for a co-sharded subsystem logger", async () => {
    const { createSubsystemLogger } = await import("../logging/subsystem.js");

    expect(() =>
      createSubsystemLogger("test/cli-startup").isEnabled("info", "console"),
    ).not.toThrow();
  });

  it.each([
    { name: "normal", startupPolicy: startupPolicy(), argv, banner: true },
    {
      name: "hidden",
      startupPolicy: startupPolicy({ suppressDoctorStdout: false, hideBanner: true }),
      showBanner: true,
      banner: false,
    },
    { name: "json", startupPolicy: startupPolicy(), argv: [...argv, "--json"], banner: false },
  ])("routes diagnostics and respects $name banner policy", async ({ banner, ...params }) => {
    await mod.applyCliExecutionStartupPresentation({ ...params, version: "1.2.3" });
    expect(routeLogsToStderrMock).toHaveBeenCalledTimes(
      Number(params.startupPolicy.suppressDoctorStdout),
    );
    expect(emitCliBannerMock.mock.calls).toEqual(banner ? [["1.2.3", { argv }]] : []);
  });

  it.each([false, true])("forwards bootstrap policy with overrides=%s", async (overrides) => {
    const commandPath = overrides ? ["message", "send"] : ["status"];
    await mod.ensureCliExecutionBootstrap({
      runtime: cliRuntime,
      commandPath,
      startupPolicy: startupPolicy({
        suppressDoctorStdout: !overrides,
        pluginRegistry: { scope: overrides ? "all" : "channels" },
      }),
      ...(overrides ? { allowInvalid: true, loadPlugins: true } : {}),
    });
    expect(ensureConfigReadyMock).toHaveBeenCalledWith({
      runtime: cliRuntime,
      commandPath,
      measure: expect.any(Function),
      ...(overrides ? { allowInvalid: true } : { suppressDoctorStdout: true }),
    });
    expect(ensureCliPluginRegistryLoadedMock.mock.calls).toEqual(
      overrides ? [[{ scope: "all", routeLogsToStderr: false }]] : [],
    );
  });

  it.each([
    ["loadGlobalRuntimeDotEnvFiles", "warn"],
    ["loadGlobalRuntimeDotEnvFilesAsync", "warn"],
    ["loadGlobalRuntimeDotEnvFiles", "error"],
  ] as const)("reports UTF-16 text seen by %s once at log level %s", async (loader, level) => {
    const [dotenv, { withUtf16DotEnvPaths }, { createWarnLogCapture }] = await Promise.all([
      import("../infra/dotenv-global.js"),
      import("../infra/dotenv-global-paths.js"),
      import("../logging/test-helpers/warn-log-capture.js"),
    ]);
    const root = tempDirs.make("openclaw-cli-utf16-dotenv-");
    const stateEnvPath = path.join(root, ".env");
    const env: NodeJS.ProcessEnv = { HOME: root };
    const load = () => dotenv[loader]({ env, stateEnvPath });
    const bootstrap = () =>
      mod.ensureCliExecutionBootstrap({
        runtime: cliRuntime,
        commandPath: ["status"],
        startupPolicy: startupPolicy(),
      });
    const warns = async (run: () => unknown) => {
      const logs = createWarnLogCapture("openclaw-cli-utf16-dotenv");
      try {
        await run();
        return (await logs.findText(`${stateEnvPath} seems to contain UTF-16 text`)) !== undefined;
      } finally {
        logs.cleanup();
      }
    };
    await withUtf16DotEnvPaths(async () => {
      fs.writeFileSync(stateEnvPath, "API_KEY=secret\r\n");
      await load();
      expect(await warns(bootstrap)).toBe(false);

      fs.appendFileSync(stateEnvPath, "OTHER_KEY=value\r\n", "utf16le");
      expect(await warns(load)).toBe(false);
      vi.stubEnv("OPENCLAW_LOG_LEVEL", level);
      ensureConfigReadyMock.mockRejectedValueOnce(new Error("invalid config"));
      expect(await warns(() => expect(bootstrap()).rejects.toThrow("invalid config"))).toBe(
        level === "warn",
      );
      await load();
      expect(await warns(bootstrap)).toBe(false);
    });
    expect(env.API_KEY).toBe("secret");
  });

  it.each([
    ["config", true, true],
    ["--log-level error config", false, false],
    ["config set gateway.port 19002 --dry-run", true, false],
    ["--log-level error config set gateway.port 19002 --dry-run", false, false],
    ["message send --message --dry-run", true, true],
    ["update --dry-run cleanup", true, false],
    ["config unset gateway.port", true, true],
    ["config unset gateway.port --dry-run", true, false],
    ["--log-level error config unset gateway.port --dry-run", false, false],
  ])(
    "reports UTF-16 text before openclaw %s runs (terminal: %s, log file: %s)",
    async (command, onTerminal, inLogFile) => {
      const [
        { noteUtf16DotEnvPath, withUtf16DotEnvPaths },
        { registerPreActionHooks },
        { tryRouteCli },
        { flushLogger, getFileLogLevel, resetLogger, setLoggerOverride },
        { loggingState },
      ] = await Promise.all([
        import("../infra/dotenv-global-paths.js"),
        import("./program/preaction.js"),
        import("./route.js"),
        import("../logging/logger.js"),
        import("../logging/state.js"),
      ]);
      vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
      const program = new Command().name("openclaw").option("--log-level <level>");
      const config = program.command("config").action(runCommandMock);
      config.command("set <path> <value>").option("--dry-run").action(runCommandMock);
      program.command("update").option("--dry-run").command("cleanup").action(runCommandMock);
      const send = program.command("message").command("send").option("--message <text>");
      send.option("--dry-run").action(runCommandMock);
      registerPreActionHooks(program, "1.2.3");
      const file = path.join(tempDirs.make("openclaw-cli-utf16-log-"), "openclaw.log");
      const print = vi.fn();
      let printed: unknown[] | undefined;
      runCommandMock.mockImplementationOnce(async () => {
        printed = print.mock.calls.flat();
      });
      const originalArgv = process.argv;
      const originalConsole = loggingState.rawConsole;
      process.argv = ["node", "openclaw", ...command.split(" ")];
      loggingState.rawConsole = { log: print, info: print, warn: print, error: print };
      setLoggerOverride({ level: "warn", consoleLevel: "warn", file });
      try {
        expect(getFileLogLevel()).toBe("warn");
        await withUtf16DotEnvPaths(async () => {
          noteUtf16DotEnvPath("/state/.env");
          if (!(await tryRouteCli(process.argv))) {
            await program.parseAsync(process.argv);
          }
        });
        await flushLogger();
      } finally {
        process.argv = originalArgv;
        loggingState.rawConsole = originalConsole;
        setLoggerOverride(null);
        resetLogger();
      }
      const message = expect.stringContaining("/state/.env seems to contain UTF-16 text");
      expect(printed).toEqual(onTerminal ? [message] : []);
      expect(fs.existsSync(file)).toBe(inLogFile);
    },
  );

  it("prepares fresh snapshots asynchronously without runtime activation ownership", async () => {
    const root = tempDirs.make("openclaw-cli-snapshot-preparation-");
    const configPath = path.join(root, "openclaw.json");
    const env = {
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      VITEST: "true",
    };
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const [{ createConfigIoContext }, snapshots, metadata, runtime, lifecycle, state] =
      await Promise.all([
        import("../config/io.context.js"),
        import("../config/io.snapshot.js"),
        import("../config/io.plugin-metadata.js"),
        import("../config/runtime-snapshot.js"),
        import("../plugins/plugin-metadata-lifecycle.js"),
        import("../state/openclaw-state-db.js"),
      ]);
    const context = createConfigIoContext({
      configPath,
      env,
      homedir: () => root,
      observe: false,
    });
    const prepare = vi.spyOn(metadata, "resolveConfigWidePluginMetadataSnapshotAsync");
    ensureConfigReadyMock.mockImplementationOnce(async () => {
      expect(runtime.hasManagedRuntimeConfigWriteOwner(configPath)).toBe(false);
      await expect(
        runtime.preflightManagedRuntimeConfigWrite(
          configPath,
          {},
          { requireImmediateApplication: true },
        ),
      ).rejects.toThrow("The Gateway cannot apply this activation");
      for (const port of [19001, 19002]) {
        fs.writeFileSync(
          configPath,
          JSON.stringify({ gateway: { mode: "local", port }, plugins: { enabled: false } }),
        );
        const result = await snapshots.readConfigFileSnapshotWithPluginMetadataFromContext(
          context,
          {
            allowCurrentPluginMetadata: false,
          },
        );
        expect(result.snapshot).toMatchObject({
          issues: [],
          valid: true,
          config: { gateway: { port } },
        });
        expect(result.pluginMetadataSnapshot).toBeDefined();
      }
    });
    try {
      await mod.ensureCliExecutionBootstrap({
        runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
        commandPath: ["doctor"],
        startupPolicy: startupPolicy({ hideBanner: true, pluginRegistry: { scope: "all" } }),
      });
      expect(prepare).toHaveBeenCalledTimes(2);
    } finally {
      prepare.mockRestore();
      vi.unstubAllEnvs();
      lifecycle.clearPluginMetadataLifecycleCaches();
      state.closeOpenClawStateDatabaseForTest();
    }
  });
});
