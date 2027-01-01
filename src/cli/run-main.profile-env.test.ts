import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { isFileLoggingSuppressed } from "../logging/state.js";
import {
  finalizeDebugProxyCaptureAsync,
  initializeDebugProxyCaptureAsync,
} from "../proxy-capture/runtime.js";
import { ExitError } from "../runtime.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import * as containerTarget from "./container-target.js";
import { runCliWithExitFinalization } from "./one-shot-exit.js";

const startup = vi.hoisted(() => ({
  readConfig: vi.fn(async () => ({ proxy: { selected: "synthetic" } })),
  loadDotEnv: vi.fn(() => process.env.OPENCLAW_PROFILE),
  prepareDatabase: vi.fn(async () => {}),
  startProxy: vi.fn(async () => null),
  ensurePath: vi.fn(),
  ensureDispatcher: vi.fn(),
  route: vi.fn(async () => true),
  schemas: { incompatible: [], indeterminate: [] },
  prepareDoctorDatabasePreflight: vi.fn<typeof prepareDoctorDatabasePreflight>(),
  runDoctorHealthFlow: vi.fn(),
  reportLauncherUsageError: vi.fn(),
  selectGatewayRunEnvironment: vi.fn(async () => {}),
}));

vi.mock("./gateway-cli/pre-bootstrap.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-cli/pre-bootstrap.js")>()),
  selectGatewayRunEnvironment: startup.selectGatewayRunEnvironment,
}));
vi.mock("../update/launcher-usage-error.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../update/launcher-usage-error.js")>()),
  reportLauncherUsageError: startup.reportLauncherUsageError,
}));

vi.mock("../commands/doctor-database-preflight.js", () => ({
  prepareDoctorDatabasePreflight: startup.prepareDoctorDatabasePreflight,
}));
vi.mock("../flows/doctor-health.js", () => ({
  runDoctorHealthFlow: startup.runDoctorHealthFlow,
}));
vi.mock("./program/preaction.js", () => ({ registerPreActionHooks() {} }));

// mock-isolation: This suite tests dispatch ordering; engine routing has separate boundary coverage.
vi.mock("./database-engine-selection.js", () => ({
  prepareCliDatabaseEngine: startup.prepareDatabase,
}));

vi.mock("../config/io.js", () => ({
  readSourceConfigBestEffort: startup.readConfig,
  readBestEffortConfig: startup.readConfig,
}));

vi.mock("../infra/net/proxy/proxy-lifecycle.js", () => ({
  startProxy: startup.startProxy,
}));

vi.mock("../infra/net/proxy-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/net/proxy-env.js")>()),
  hasEnvHttpProxyAgentConfigured: () => true,
}));

vi.mock("../infra/net/undici-global-dispatcher.js", () => ({
  ensureGlobalUndiciEnvProxyDispatcher: startup.ensureDispatcher,
}));

vi.mock("./dotenv.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dotenv.js")>()),
  loadCliDotEnv: startup.loadDotEnv,
}));

vi.mock("../infra/env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/env.js")>()),
  normalizeEnv: vi.fn(),
}));

vi.mock("../infra/runtime-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/runtime-guard.js")>()),
  assertSupportedRuntime: vi.fn(async () => {}),
}));

vi.mock("../infra/path-env.js", () => ({
  ensureOpenClawCliOnPath: startup.ensurePath,
}));

vi.mock("./route.js", () => ({
  tryRouteCli: startup.route,
}));

vi.mock("./windows-argv.js", () => ({
  normalizeWindowsArgv: (argv: string[]) => argv,
}));

import { runCli } from "./run-main.js";

describe("runCli environment and passive startup", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const envSnapshot = captureEnv([
    "HOME",
    "OPENCLAW_HOME",
    "OPENCLAW_UPDATE_IN_PROGRESS",
    "OPENCLAW_PROFILE",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_WORKSPACE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_CONTAINER",
    "OPENCLAW_CLI_CONTAINER_BYPASS",
    "OPENCLAW_GATEWAY_PORT",
    "OPENCLAW_GATEWAY_URL",
    "OPENCLAW_GATEWAY_TOKEN",
    "OPENCLAW_GATEWAY_PASSWORD",
  ]);

  beforeEach(() => {
    vi.clearAllMocks();
    deleteTestEnvValue("OPENCLAW_UPDATE_IN_PROGRESS");
    startup.prepareDoctorDatabasePreflight.mockResolvedValue(startup.schemas);
    deleteTestEnvValue("OPENCLAW_PROFILE");
    deleteTestEnvValue("OPENCLAW_STATE_DIR");
    deleteTestEnvValue("OPENCLAW_CONFIG_PATH");
    deleteTestEnvValue("OPENCLAW_CONTAINER");
    deleteTestEnvValue("OPENCLAW_GATEWAY_PORT");
    deleteTestEnvValue("OPENCLAW_GATEWAY_URL");
    deleteTestEnvValue("OPENCLAW_GATEWAY_TOKEN");
    deleteTestEnvValue("OPENCLAW_GATEWAY_PASSWORD");
  });

  afterEach(() => {
    envSnapshot.restore();
  });

  it.each([
    [["gateway", "run"], undefined],
    [["--profile", "work", "gateway"], undefined],
    [["gateway", "--dev", "--reset"], undefined],
    [["gateway", "run"], "workspace-only"],
  ])(
    "ends a launcher Gateway start once for an invalid OPENCLAW_PROFILE: %j (override: %s)",
    async (args, override) => {
      setTestEnvValue("OPENCLAW_PROFILE", "my profile");
      deleteTestEnvValue("OPENCLAW_STATE_DIR");
      deleteTestEnvValue("OPENCLAW_WORKSPACE_DIR");
      if (override === "workspace-only") {
        setTestEnvValue("OPENCLAW_WORKSPACE_DIR", tempDirs.make("cli-ws-only-"));
      }
      const originalExitCode = process.exitCode;
      let suppressedDuringError = false;
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {
        suppressedDuringError = isFileLoggingSuppressed();
      });
      try {
        await runCli(["node", "openclaw", ...args]);
        expect(process.exitCode).toBe(2);
      } finally {
        process.exitCode = originalExitCode;
      }
      expect(startup.reportLauncherUsageError.mock.calls).toEqual([[2]]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('Invalid OPENCLAW_PROFILE "my profile"'),
      );
      expect(suppressedDuringError).toBe(true);
      expect(startup.route).not.toHaveBeenCalled();
    },
  );

  it.each([
    [["gateway", "run"], false],
    [["--profile", "work", "gateway"], true],
    [["--profile", "work", "gateway", "--dev", "--reset"], true],
  ])(
    "preserves Gateway starts with an explicit OPENCLAW_STATE_DIR despite an invalid OPENCLAW_PROFILE: %j",
    async (args, replacesProfile) => {
      setTestEnvValue("OPENCLAW_PROFILE", "my profile");
      deleteTestEnvValue("OPENCLAW_WORKSPACE_DIR");
      const stateDir = tempDirs.make("cli-explicit-state-");
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      startup.selectGatewayRunEnvironment.mockRejectedValueOnce(new Error("state dir admission"));
      await expect(runCli(["node", "openclaw", ...args])).rejects.toThrow("state dir admission");
      expect(startup.reportLauncherUsageError).not.toHaveBeenCalled();
      expect(startup.selectGatewayRunEnvironment).toHaveBeenCalledOnce();
      expect(process.env.OPENCLAW_STATE_DIR).toBe(stateDir);
      expect(process.env.OPENCLAW_PROFILE).toBe(replacesProfile ? "work" : "my profile");
    },
  );

  it("keeps explicit default-location state and config when replacing an invalid OPENCLAW_PROFILE", async () => {
    const home = tempDirs.make("cli-explicit-default-home-");
    const defaultStateDir = path.join(home, ".openclaw");
    const defaultConfigPath = path.join(defaultStateDir, "openclaw.json");
    setTestEnvValue("HOME", home);
    deleteTestEnvValue("OPENCLAW_HOME");
    deleteTestEnvValue("OPENCLAW_WORKSPACE_DIR");
    setTestEnvValue("OPENCLAW_PROFILE", "my profile");
    setTestEnvValue("OPENCLAW_STATE_DIR", defaultStateDir);
    setTestEnvValue("OPENCLAW_CONFIG_PATH", defaultConfigPath);
    startup.selectGatewayRunEnvironment.mockRejectedValueOnce(new Error("default state admission"));
    await expect(
      runCli(["node", "openclaw", "--profile", "work", "gateway", "run"]),
    ).rejects.toThrow("default state admission");
    expect(startup.reportLauncherUsageError).not.toHaveBeenCalled();
    expect(startup.selectGatewayRunEnvironment).toHaveBeenCalledOnce();
    expect(process.env.OPENCLAW_PROFILE).toBe("work");
    expect(process.env.OPENCLAW_STATE_DIR).toBe(defaultStateDir);
    expect(process.env.OPENCLAW_CONFIG_PATH).toBe(defaultConfigPath);
    expect(existsSync(path.join(home, ".openclaw-work"))).toBe(false);
  });

  it.each([
    { argv: ["config", "get", "gateway.mode"], json: false },
    { argv: ["status", "--json"], json: true },
  ])(
    "rejects an invalid OPENCLAW_PROFILE loaded by ordinary CLI dotenv before database/config imports: %j",
    async ({ argv, json }) => {
      const home = tempDirs.make("cli-dotenv-invalid-profile-");
      setTestEnvValue("HOME", home);
      deleteTestEnvValue("OPENCLAW_HOME");
      deleteTestEnvValue("OPENCLAW_PROFILE");
      deleteTestEnvValue("OPENCLAW_STATE_DIR");
      deleteTestEnvValue("OPENCLAW_WORKSPACE_DIR");
      const cwd = tempDirs.make("cli-dotenv-cwd-");
      writeFileSync(path.join(cwd, ".env"), 'OPENCLAW_PROFILE="my profile"\n');
      const originalCwd = process.cwd();
      const originalExitCode = process.exitCode;
      let suppressedDuringError = false;
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {
        suppressedDuringError = isFileLoggingSuppressed();
      });
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      startup.loadDotEnv.mockImplementationOnce(() => {
        process.env.OPENCLAW_PROFILE = "my profile";
        return "my profile";
      });
      try {
        process.chdir(cwd);
        await runCli(["node", "openclaw", ...argv]);
        expect(process.exitCode).toBe(2);
        expect(suppressedDuringError).toBe(true);
        expect(process.env.OPENCLAW_PROFILE).toBeUndefined();
        expect(startup.prepareDatabase).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('[openclaw] Invalid OPENCLAW_PROFILE "my profile"'),
        );
        if (json) {
          const jsonText = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
          expect(JSON.parse(jsonText)).toMatchObject({
            ok: false,
            error: {
              message: expect.stringContaining('Invalid OPENCLAW_PROFILE "my profile"'),
            },
          });
        } else {
          expect(stdout).not.toHaveBeenCalled();
        }
      } finally {
        process.chdir(originalCwd);
        process.exitCode = originalExitCode;
        stderr.mockRestore();
        stdout.mockRestore();
      }
    },
  );

  it("preserves container dispatch for an invalid OPENCLAW_PROFILE", async () => {
    setTestEnvValue("OPENCLAW_PROFILE", "my profile");
    using containerSpy = vi
      .spyOn(containerTarget, "maybeRunCliInContainer")
      .mockReturnValueOnce({ handled: true, exitCode: 0 });
    await runCli(["node", "openclaw", "--container", "demo", "gateway", "run"]);
    expect(containerSpy).toHaveBeenCalledOnce();
    expect(process.env.OPENCLAW_PROFILE).toBeUndefined();
    expect(startup.reportLauncherUsageError).not.toHaveBeenCalled();
  });

  it("rejects an invalid OPENCLAW_PROFILE for a bypassed container gateway run", async () => {
    setTestEnvValue("OPENCLAW_PROFILE", "my profile");
    setTestEnvValue("OPENCLAW_CONTAINER", "demo");
    setTestEnvValue("OPENCLAW_CLI_CONTAINER_BYPASS", "1");
    const originalExitCode = process.exitCode;
    let suppressedDuringError = false;
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {
      suppressedDuringError = isFileLoggingSuppressed();
    });
    try {
      await runCli(["node", "openclaw", "gateway", "run"]);
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = originalExitCode;
    }
    expect(startup.reportLauncherUsageError.mock.calls).toEqual([[2]]);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Invalid OPENCLAW_PROFILE "my profile"'),
    );
    expect(suppressedDuringError).toBe(true);
  });

  it.each(["OPENCLAW_STATE_DIR", "OPENCLAW_WORKSPACE_DIR"])(
    "leaves a dev reset with an explicit %s to the Gateway despite an invalid OPENCLAW_PROFILE",
    async (key) => {
      setTestEnvValue("OPENCLAW_PROFILE", "my profile");
      deleteTestEnvValue("OPENCLAW_STATE_DIR");
      deleteTestEnvValue("OPENCLAW_WORKSPACE_DIR");
      setTestEnvValue(key, tempDirs.make("cli-dev-reset-"));
      startup.selectGatewayRunEnvironment.mockRejectedValueOnce(new Error("reset admission"));
      await expect(runCli(["node", "openclaw", "gateway", "--dev", "--reset"])).rejects.toThrow(
        "reset admission",
      );
      expect(startup.reportLauncherUsageError).not.toHaveBeenCalled();
      expect(startup.selectGatewayRunEnvironment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ opts: { force: false, reset: true } }),
      );
    },
  );

  it.each([
    [["--profile", "bad name", "gateway", "run"], "Invalid --profile"],
    [["gateway", "run", "--container"], "--container requires a value"],
  ])("reports invalid arguments before an invalid OPENCLAW_PROFILE: %j", async (args, message) => {
    setTestEnvValue("OPENCLAW_PROFILE", "my profile");
    await expect(runCli(["node", "openclaw", ...args])).rejects.toThrow(message);
    expect(startup.reportLauncherUsageError.mock.calls).toEqual([[1]]);
    expect(process.env.OPENCLAW_PROFILE).toBeUndefined();
  });

  it("defers capture before update, Doctor, and proxy dispatch with debug capture enabled", async () => {
    const stateDir = tempDirs.make("cli-deferred-capture-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", "1");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_REQUIRE", "1");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_SESSION_ID", "cli-original-state");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", undefined);
    vi.stubGlobal("fetch", globalThis.fetch);
    const database = resolveOpenClawStateSqlitePath();
    const originalArgv = process.argv;
    const originalExitCode = process.exitCode;
    const originalListeners = process.listeners("uncaughtException");
    try {
      for (const args of [
        ["update"],
        ["proxy", "start"],
        ["proxy", "run", "--", "synthetic-child"],
        ["--update"],
        ["doctor", "--fix", "--non-interactive"],
        ["update", "status"],
        ["update", "--dry-run"],
        ["update", "--help"],
        ["doctor", "--help"],
      ]) {
        if (!args.includes("--help")) {
          startup.route.mockImplementationOnce(async () => {
            expect(existsSync(database), `before dispatch: ${args.join(" ")}`).toBe(false);
            return true;
          });
        }
        const argv = ["node", "openclaw", ...args];
        process.argv = argv;
        await runCliWithExitFinalization({
          run: () => runCli(argv),
          onError: (error) => {
            throw error;
          },
        });
        expect(existsSync(database), `after invocation: ${args.join(" ")}`).toBe(false);
      }
      await initializeDebugProxyCaptureAsync("cli-enabled-control");
      expect(existsSync(database)).toBe(true);
    } finally {
      try {
        await finalizeDebugProxyCaptureAsync();
      } finally {
        try {
          await closeOpenClawStateDatabaseAsync();
        } finally {
          process.argv = originalArgv;
          process.exitCode = originalExitCode;
          for (const listener of process.listeners("uncaughtException")) {
            if (!originalListeners.includes(listener)) {
              process.off("uncaughtException", listener);
            }
          }
          vi.unstubAllGlobals();
          vi.unstubAllEnvs();
        }
      }
    }
  });

  it("carries the single early update preflight through Commander into Doctor", async () => {
    setTestEnvValue("OPENCLAW_UPDATE_IN_PROGRESS", "1");
    startup.route.mockResolvedValueOnce(false);
    const argv = ["node", "openclaw", "doctor", "--fix", "--non-interactive"];
    const originalArgv = process.argv;
    const originalListeners = process.listeners("uncaughtException");
    process.argv = argv;
    try {
      await expect(runCli(argv)).rejects.toEqual(new ExitError(0));
    } finally {
      process.argv = originalArgv;
      for (const listener of process.listeners("uncaughtException")) {
        if (!originalListeners.includes(listener)) {
          process.off("uncaughtException", listener);
        }
      }
    }

    expect(
      startup.prepareDoctorDatabasePreflight.mock.calls.map(([options]) => options?.scope),
    ).toEqual([undefined]);
    expect(startup.prepareDoctorDatabasePreflight).toHaveBeenCalledBefore(startup.startProxy);
    expect(startup.runDoctorHealthFlow).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      expect.objectContaining({ repair: true, nonInteractive: true }),
      undefined,
      startup.schemas,
    );
  });

  it.each([
    ["--channel", "--", "cleanup"],
    ["cleanup", "--version"],
  ])("keeps cleanup passive before dispatch: %j", async (...args) => {
    const argv = ["node", "openclaw", "update", ...args];
    await runCli(argv);

    expect(startup.route).toHaveBeenCalledWith(argv);
    expect({
      configReads: startup.readConfig.mock.calls.length,
      proxyStarts: startup.startProxy.mock.calls.length,
      pathEnsures: startup.ensurePath.mock.calls.length,
      dispatcherEnsures: startup.ensureDispatcher.mock.calls.length,
    }).toEqual({ configReads: 0, proxyStarts: 0, pathEnsures: 0, dispatcherEnsures: 0 });
  });

  it.each(["--channel"])("retains update startup when cleanup is the value of %s", async (flag) => {
    await runCli(["node", "openclaw", "update", flag, "cleanup"]);
    expect(startup.readConfig).toHaveBeenCalledOnce();
    expect(startup.startProxy).toHaveBeenCalledWith({ selected: "synthetic" });
    expect(startup.ensurePath).toHaveBeenCalledOnce();
    expect(startup.ensureDispatcher).toHaveBeenCalledOnce();
  });

  it("applies --profile before dotenv loading", async () => {
    const stateDir = tempDirs.make("cli-profile-env-");
    const workDir = tempDirs.make("cli-profile-work-");
    using _ = vi.spyOn(process, "cwd").mockReturnValue(workDir);
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    writeFileSync(path.join(stateDir, ".env"), "");
    await runCli(["node", "openclaw", "--profile", "rawdog", "status"]);

    expect(startup.loadDotEnv).toHaveBeenCalledOnce();
    expect(startup.loadDotEnv).toHaveBeenCalledBefore(startup.prepareDatabase);
    expect(startup.loadDotEnv).toHaveReturnedWith("rawdog");
    expect(process.env.OPENCLAW_PROFILE).toBe("rawdog");
  });

  it("leaves a profile-prefixed pairing code to the container's own CLI", async () => {
    setTestEnvValue("OPENCLAW_CLI_CONTAINER_BYPASS", "1");
    await runCli(["node", "openclaw", "--container", "demo", "pair", "work:ABCD-EFGH"]);
    expect(process.env.OPENCLAW_PROFILE).toBeUndefined();
  });

  it("rejects --container combined with interleaved --dev", async () => {
    await expect(
      runCli(["node", "openclaw", "status", "--container", "demo", "--dev"]),
    ).rejects.toThrow("--container cannot be combined with --profile/--dev");
  });
});
