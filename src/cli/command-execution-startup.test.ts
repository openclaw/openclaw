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
    const [dotenv, { withUtf16DotEnvPaths }] = await Promise.all([
      import("../infra/dotenv-global.js"),
      import("../infra/dotenv-global-paths.js"),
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
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        await run();
        return stderr.mock.calls.join("").includes(`${stateEnvPath} seems to contain UTF-16 text`);
      } finally {
        stderr.mockRestore();
      }
    };
    vi.stubEnv("OPENCLAW_LOG_LEVEL", level);
    await withUtf16DotEnvPaths(async () => {
      fs.writeFileSync(stateEnvPath, "API_KEY=secret\r\n");
      await load();
      expect(await warns(bootstrap)).toBe(false);

      fs.appendFileSync(stateEnvPath, "OTHER_KEY=value\r\n", "utf16le");
      expect(await warns(load)).toBe(false);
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
    ["wiki status", true],
    ["--log-level error wiki status", false],
    ["wiki status --log-level error", false],
    ["wiki status --json --log-level error", false],
    ["wiki ingest notes.md --title --log-level=silent", true],
    ["wiki search -- --log-level=error", true],
  ])(
    "handles UTF-16 warnings when plugin discovery rejects config for %s",
    async (command, warn) => {
      const [{ runCli }, database, service] = await Promise.all([
        import("./run-main.js"),
        import("./database-engine-selection.js"),
        import("./run-main-service-installation.js"),
      ]);
      const root = tempDirs.make("openclaw-cli-utf16-plugin-");
      const stateEnvPath = path.join(root, ".env");
      const configPath = path.join(root, "openclaw.json");
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
      fs.writeFileSync(configPath, JSON.stringify({ gateway: { port: "abc" } }));
      fs.writeFileSync(stateEnvPath, "OPENCLAW_LOG_LEVEL=warn\r\n");
      fs.appendFileSync(stateEnvPath, "OTHER_KEY=value\r\n", "utf16le");
      const prepare = vi.spyOn(database, "prepareCliDatabaseEngine").mockResolvedValue(false);
      const inspect = vi
        .spyOn(service, "inspectCliGatewayServiceInstallation")
        .mockResolvedValue(undefined);
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        await expect(runCli(["node", "openclaw", ...command.split(" ")])).rejects.toThrow(
          /Invalid config at .*gateway\.port/s,
        );
        const warning = `${stateEnvPath} seems to contain UTF-16 text`;
        expect(stderr.mock.calls.join("").split(warning).length - 1).toBe(Number(warn));
      } finally {
        stderr.mockRestore();
        inspect.mockRestore();
        prepare.mockRestore();
      }
    },
  );

  it("reports the UTF-16 file when models cannot resolve the PostgreSQL connection", async () => {
    const { runCli } = await import("./run-main.js");
    const service = await import("./run-main-service-installation.js");
    const root = tempDirs.make("openclaw-cli-utf16-dsn-");
    const stateEnvPath = path.join(root, ".env");
    const configPath = path.join(root, "openclaw.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    vi.stubEnv("OPENCLAW_LOG_LEVEL", "warn");
    vi.stubEnv("TEST_PG_DSN", undefined);
    const connection = { source: "env", provider: "default", id: "TEST_PG_DSN" };
    fs.writeFileSync(
      configPath,
      JSON.stringify({ database: { engine: "postgres", postgres: { connection } } }),
    );
    fs.writeFileSync(stateEnvPath, "TEST_PG_DSN=postgres://example.test/db\r\n", "utf16le");
    using inspect = vi.spyOn(service, "inspectCliGatewayServiceInstallation");
    inspect.mockResolvedValue(undefined);
    using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await expect(runCli(["node", "openclaw", "models", "status", "--json"])).rejects.toThrow(
      "Configure a resolvable PostgreSQL DSN",
    );
    expect(stderr.mock.calls.join("")).toContain(`${stateEnvPath} seems to contain UTF-16 text`);
  });

  it.each([
    ["config", true],
    ["--log-level error config", false],
    ["config unset gateway.port", true],
    ["--log-level error config unset gateway.port", false],
  ])(
    "reports UTF-16 text only on the terminal before openclaw %s runs (%s)",
    async (command, reported) => {
      const [
        { loadGlobalRuntimeDotEnvFiles },
        { withUtf16DotEnvPaths },
        { registerPreActionHooks },
        { tryRouteCli },
        { getConsoleSettings },
        { flushLogger, resetLogger, setLoggerOverride },
        { createDiagnosticLogRecordCapture },
      ] = await Promise.all([
        import("../infra/dotenv-global.js"),
        import("../infra/dotenv-global-paths.js"),
        import("./program/preaction.js"),
        import("./route.js"),
        import("../logging/console.js"),
        import("../logging/logger.js"),
        import("../logging/test-helpers/diagnostic-log-capture.js"),
      ]);
      vi.stubEnv("OPENCLAW_LOG_LEVEL", undefined);
      const program = new Command().name("openclaw").option("--log-level <level>");
      program.command("config").action(runCommandMock);
      registerPreActionHooks(program, "1.2.3");
      const root = tempDirs.make("openclaw-cli-utf16-log-");
      const stateEnvPath = path.join(root, ".env");
      const file = path.join(root, "openclaw.log");
      fs.writeFileSync(stateEnvPath, "API_KEY=secret\r\n", "utf16le");
      const logs = createDiagnosticLogRecordCapture();
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      let printed = "";
      runCommandMock.mockImplementationOnce(async () => {
        printed = stderr.mock.calls.join("");
      });
      const originalArgv = process.argv;
      process.argv = ["node", "openclaw", ...command.split(" ")];
      setLoggerOverride({ level: "warn", consoleLevel: "warn", file });
      getConsoleSettings();
      try {
        await withUtf16DotEnvPaths(async () => {
          loadGlobalRuntimeDotEnvFiles({ env: { HOME: root }, stateEnvPath });
          if (!(await tryRouteCli(process.argv))) {
            await program.parseAsync(process.argv);
          }
        });
        await Promise.all([flushLogger(), logs.flush()]);
      } finally {
        process.argv = originalArgv;
        stderr.mockRestore();
        logs.cleanup();
        setLoggerOverride(null);
        resetLogger();
      }
      expect(runCommandMock).toHaveBeenCalledOnce();
      expect(logs.records).toEqual([]);
      expect(printed.includes(`${stateEnvPath} seems to contain UTF-16 text`)).toBe(reported);
      expect(fs.existsSync(file)).toBe(false);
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
