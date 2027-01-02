import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { note } from "../../../packages/terminal-core/src/note.js";
import { createPluginPackagingConfigIssues } from "../../commands/test-runtime-config-helpers.js";
import type { ConfigSnapshotReadMeasure } from "../../config/io.js";
import { resolveConfigPath } from "../../config/paths.js";
import type { ConfigValidationIssue, OpenClawConfig } from "../../config/types.js";
import { loadGlobalRuntimeDotEnvFiles } from "../../infra/dotenv-global.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import {
  adoptProcessPluginCache,
  createPluginCache,
  getPluginCacheRetirementSignal,
  getProcessPluginCache,
  withPluginCache,
} from "../../plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { ExitError } from "../../runtime.js";
import { withExistingOpenClawStateSchema } from "../../state/openclaw-state-db-schema-policy.js";
import {
  captureEnv,
  deleteTestEnvValue,
  setTestEnvValue,
  withEnvAsync,
} from "../../test-utils/env.js";
import { formatCliCommand } from "../command-format.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "../profile.js";
import { ensureConfigReady, testApi } from "./config-guard.js";
import { captureStdout, expectNoCalls } from "./program.test-helpers.js";

const resetEnv = [
  "OPENCLAW_NIX_MODE",
  "OPENCLAW_CONFIG_READONLY",
  "OPENCLAW_PROFILE",
  "OPENCLAW_STATE_DIR",
];

const preflightMock = vi.hoisted(() => vi.fn());
const readSnapshotMock = vi.hoisted(() => vi.fn());
const publishConfigMock = vi.hoisted(() => vi.fn());

// mock-isolation: Control startup preflight outcomes without running real repair operations.
vi.mock("../../commands/startup-config-preflight.js", () => ({
  runStartupConfigPreflight: preflightMock,
}));

// mock-isolation: Use explicit config fixtures without reading operator config.
vi.mock("../../config/config.js", () => ({
  readConfigFileSnapshot: readSnapshotMock,
  setRuntimeConfigSnapshot: publishConfigMock,
}));

const recoveryMocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  isInteractive: vi.fn(),
  runDoctor: vi.fn(),
}));
vi.mock("../prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../prompt.js")>()),
  promptYesNo: recoveryMocks.confirm,
}));
vi.mock("../terminal-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../terminal-interactivity.js")>()),
  isTerminalInteractive: recoveryMocks.isInteractive,
}));
// mock-isolation: Consent and retry tests must not initialize Doctor migrations or state admission.
vi.mock("../../commands/doctor.js", () => ({ doctorCommand: recoveryMocks.runDoctor }));

function makeSnapshot(config?: OpenClawConfig) {
  return {
    exists: false,
    valid: true,
    raw: null as string | null,
    parsed: {},
    sourceConfig: config ?? {},
    issues: [] as ConfigValidationIssue[],
    warnings: [] as ConfigValidationIssue[],
    legacyIssues: [] as ConfigValidationIssue[],
    path: "/tmp/openclaw.json",
    ...(config ? { config } : {}),
  };
}

const makeRuntime = () => ({ log: vi.fn(), error: vi.fn(), exit: vi.fn() });

function errorOutput(runtime: ReturnType<typeof makeRuntime>): string {
  const ansiPattern = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");
  return runtime.error.mock.calls
    .map((call) => String(call[0]).replace(ansiPattern, ""))
    .join("\n");
}

describe("ensureConfigReady", () => {
  const resetConfigGuardStateForTests = testApi.resetConfigGuardStateForTests;
  let home: string;
  let envSnapshot: ReturnType<typeof captureEnv>;
  let processCache: ReturnType<typeof getProcessPluginCache>;
  let cache: ReturnType<typeof createPluginCache>;
  let metadata: ReturnType<typeof createPluginMetadataSnapshotFixture>;
  let statePath: string;
  let runtime: ReturnType<typeof makeRuntime>;
  let originalArgv: string[];

  function preflightResult(snapshot = makeSnapshot()) {
    return { snapshot, baseConfig: {}, pluginCache: cache, pluginMetadataSnapshot: metadata };
  }

  function failedRead(cause: Error) {
    const issue = { path: "", errorCode: "CONFIG_READ_FAILED", message: cause.message, cause };
    return { ...makeSnapshot(), exists: true, valid: false, issues: [issue] };
  }

  function throwOnExit() {
    runtime.exit.mockImplementation((code: number): never => {
      throw new ExitError(code);
    });
  }

  const guard = (command: string, options: Partial<Parameters<typeof ensureConfigReady>[0]> = {}) =>
    ensureConfigReady({ runtime, commandPath: command ? command.split(" ") : [], ...options });

  async function runGuard(command: string, suppressDoctorStdout = false) {
    const commandRuntime = makeRuntime();
    await guard(command, { runtime: commandRuntime, suppressDoctorStdout });
    return commandRuntime;
  }

  function setInvalidSnapshot(overrides?: Partial<ReturnType<typeof makeSnapshot>>) {
    const snapshot = {
      ...makeSnapshot(),
      exists: true,
      valid: false,
      issues: [{ path: "channels.quietchat", message: "invalid" }],
      ...overrides,
    };
    readSnapshotMock.mockResolvedValue(snapshot);
    preflightMock.mockResolvedValue(preflightResult(snapshot));
    return snapshot;
  }

  beforeEach(() => {
    runtime = makeRuntime();
    originalArgv = process.argv;
    processCache = getProcessPluginCache();
    cache = createPluginCache();
    metadata = withPluginCache(cache, createPluginMetadataSnapshotFixture);
    envSnapshot = captureEnv(["HOME", "OPENCLAW_HOME", ...resetEnv]);
    vi.clearAllMocks();
    recoveryMocks.confirm.mockReset().mockResolvedValue(true);
    recoveryMocks.isInteractive.mockReset().mockReturnValue(false);
    recoveryMocks.runDoctor.mockReset().mockResolvedValue(undefined);
    resetConfigGuardStateForTests();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-config-guard-"));
    setTestEnvValue("OPENCLAW_HOME", home);
    for (const key of resetEnv) {
      deleteTestEnvValue(key);
    }
    statePath = path.join(home, ".openclaw", "state", "openclaw.sqlite");
    readSnapshotMock.mockResolvedValue(makeSnapshot());
    preflightMock.mockImplementation(async () => preflightResult());
  });

  afterEach(async () => {
    process.argv = originalArgv;
    adoptProcessPluginCache(processCache);
    await cache[Symbol.asyncDispose]();
    envSnapshot.restore();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("publishes valid config without loading error-location rendering", async () => {
    vi.resetModules();
    const loadRenderer = vi.fn(() => {
      throw new Error("Valid startup must not load error-location rendering");
    });
    // mock-isolation: Importing the real renderer would defeat this load-boundary assertion.
    vi.doMock("../../config/issue-location.js", loadRenderer);
    try {
      const config = { gateway: { mode: "local" as const } };
      readSnapshotMock.mockResolvedValue({ ...makeSnapshot(config), exists: true });
      const { ensureConfigReady: ensureFreshConfigReady } = await import("./config-guard.js");
      await ensureFreshConfigReady({ runtime, commandPath: ["health"] });
      expect(publishConfigMock).toHaveBeenCalledWith(config, config);
      expect(loadRenderer).not.toHaveBeenCalled();
      expect(runtime.error).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../../config/issue-location.js");
      vi.resetModules();
    }
  });

  it.each([
    { command: "connect", valid: true },
    { command: "node run", valid: false },
  ])("validates managed $command with valid=$valid", async ({ command, valid }) => {
    const config = { plugins: { entries: { fixture: { enabled: true } } } };
    readSnapshotMock.mockResolvedValue({
      ...makeSnapshot(config),
      exists: true,
      valid,
      issues: valid
        ? []
        : [{ path: "plugins.entries.fixture.config", message: "invalid plugin value" }],
    });
    throwOnExit();
    recoveryMocks.isInteractive.mockReturnValue(true);
    const result = withExistingOpenClawStateSchema({ path: statePath }, () => guard(command));
    if (valid) {
      await result;
      expect(publishConfigMock).toHaveBeenCalledWith(config, config);
      expect(runtime.exit).not.toHaveBeenCalled();
    } else {
      await expect(result).rejects.toMatchObject({ name: "ExitError", code: 1 });
      expectNoCalls(recoveryMocks.isInteractive, publishConfigMock);
      expect(runtime.error.mock.calls.join("\n")).toContain("invalid plugin value");
    }
    expect(preflightMock).not.toHaveBeenCalled();
    expect(readSnapshotMock).toHaveBeenCalledWith({ observe: false });
  });

  it("retries service preparation only for its own maintenance holder", async () => {
    const services = await import("../../daemon/service.js");
    const service = services.resolveGatewayService();
    const readRuntime = vi.fn<typeof service.readRuntime>();
    const resolve = vi
      .spyOn(services, "resolveGatewayService")
      .mockReturnValue({ ...service, readRuntime });
    try {
      const held = new StateDatabaseOfflineMaintenanceError(
        statePath,
        "offline maintenance",
        process.pid,
        true,
      );
      const unknown = new StateDatabaseOfflineMaintenanceError(
        statePath,
        "unknown namespace",
        process.pid,
      );
      preflightMock
        .mockRejectedValueOnce(unknown)
        .mockRejectedValueOnce(held)
        .mockRejectedValueOnce(held);
      await expect(guard("gateway start")).rejects.toBe(unknown);
      expect(readRuntime).not.toHaveBeenCalled();
      resetConfigGuardStateForTests();
      const unrelatedPid = 999_999_999;
      readRuntime.mockResolvedValueOnce({ status: "running", pid: unrelatedPid });
      await expect(guard("gateway start")).rejects.toBe(held);
      resetConfigGuardStateForTests();
      readRuntime.mockResolvedValueOnce({ status: "running", pid: process.pid });
      const owners = await import("../../infra/gateway-state-owner.js");
      using admission = vi.spyOn(owners, "assertStateDatabaseAccessAllowed");
      admission.mockImplementationOnce(() => {
        throw new StateDatabaseAdmissionPendingError(statePath, "publishing the next owner");
      });
      preflightMock.mockImplementationOnce(async () => {
        expect(admission).toHaveBeenCalledTimes(2);
        return preflightResult();
      });
      await guard("daemon start");
      expect(preflightMock).toHaveBeenCalledTimes(4);
      resetConfigGuardStateForTests();
      const failed = failedRead(held);
      preflightMock.mockResolvedValueOnce(preflightResult(failed));
      readRuntime.mockResolvedValueOnce({ status: "running", pid: process.pid });
      await guard("gateway start");
      expect(preflightMock).toHaveBeenCalledTimes(6);
      expectNoCalls(readSnapshotMock, runtime.exit);
      resetConfigGuardStateForTests();
      preflightMock
        .mockRejectedValueOnce(held)
        .mockRejectedValueOnce(held)
        .mockResolvedValueOnce(preflightResult(failed));
      readRuntime.mockResolvedValueOnce({ status: "running", pid: process.pid });
      using clock = vi.spyOn(performance, "now");
      admission.mockImplementationOnce(() => {
        clock.mockReturnValue(performance.now() + 60_000);
        throw held;
      });
      await guard("gateway install", { serviceRefresh: true });
      expect(preflightMock).toHaveBeenCalledTimes(10);
    } finally {
      resolve.mockRestore();
    }
  });

  it.each([
    { servicePid: process.ppid, holderPid: process.pid, local: true, waits: true },
    { servicePid: process.pid, holderPid: process.ppid, local: true, waits: false },
    { servicePid: process.pid, holderPid: process.ppid, local: true, waits: false, timeout: true },
    { servicePid: process.ppid, holderPid: process.pid, local: false, waits: false },
  ])("checks the local schema holder before retrying a worker read: %o", async (testCase) => {
    const { servicePid, holderPid, local, waits } = testCase;
    const services = await import("../../daemon/service.js");
    const service = services.resolveGatewayService();
    using resolve = vi.spyOn(services, "resolveGatewayService");
    using clock = vi.spyOn(performance, "now");
    resolve.mockReturnValue({
      ...service,
      readRuntime: async (_env, options) => {
        if (testCase.timeout) {
          clock.mockReturnValue(performance.now() + (options?.timeoutMs ?? 0) + 1);
        }
        return { status: "running", pid: servicePid };
      },
    });
    const owners = await import("../../infra/gateway-state-owner.js");
    using admission = vi.spyOn(owners, "assertStateDatabaseAccessAllowed");
    const held = new StateDatabaseAdmissionPendingError(statePath, "schema lock", holderPid, local);
    admission.mockImplementationOnce(() => {
      throw held;
    });
    const refusal = new StateDatabaseAdmissionPendingError(statePath, "schema lock", holderPid);
    preflightMock.mockRejectedValueOnce(refusal);
    if (waits) {
      await guard("gateway start");
      expect(publishConfigMock).toHaveBeenCalled();
    } else {
      await expect(guard("gateway start")).rejects.toBe(refusal);
    }
    resetConfigGuardStateForTests();
    preflightMock.mockResolvedValueOnce(preflightResult(failedRead(held)));
    await guard("gateway start");
    if (waits) {
      expect(publishConfigMock).toHaveBeenCalledTimes(2);
    } else {
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(errorOutput(runtime)).toContain("/tmp/openclaw.json");
      expect(errorOutput(runtime)).toContain(held.message);
    }
  });

  it("reports still-starting when the running service keeps its maintenance lock until the deadline", async () => {
    const { resolveGatewayStartupTiming } =
      await import("../../commands/gateway-startup-timing.js");
    const services = await import("../../daemon/service.js");
    const owners = await import("../../infra/gateway-state-owner.js");
    const held = new StateDatabaseOfflineMaintenanceError(
      statePath,
      "offline maintenance",
      42,
      true,
    );
    const observed = Promise.withResolvers<void>();
    const service = services.resolveGatewayService();
    using resolve = vi.spyOn(services, "resolveGatewayService");
    resolve.mockReturnValue({
      ...service,
      readRuntime: async () => ({ status: "running", pid: 42 }),
    });
    using admission = vi.spyOn(owners, "assertStateDatabaseAccessAllowed");
    admission.mockImplementation(() => {
      observed.resolve();
      throw held;
    });
    preflightMock.mockRejectedValueOnce(held);
    process.argv = ["node", "openclaw", "gateway", "start", "--json"];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const output = await captureStdout(async () => {
        const finished = expect(guard("gateway start")).rejects.toMatchObject({ code: 2 });
        await observed.promise;
        await vi.advanceTimersByTimeAsync(resolveGatewayStartupTiming().deadlineMs);
        await finished;
      });
      expect(JSON.parse(output)).toMatchObject({
        action: "start",
        ok: false,
        result: "still-starting",
        error: "The Gateway is still starting.",
        hints: [formatCliCommand("openclaw gateway status --deep")],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects changed state selectors before config or migration work", async () => {
    await expect(
      withExistingOpenClawStateSchema({ path: statePath }, async () => {
        setTestEnvValue("OPENCLAW_STATE_DIR", path.join(path.dirname(statePath), "other"));
        await guard("node run", { runtime: makeRuntime() });
      }),
    ).rejects.toThrow(/state.*(?:bound|changed)/i);

    expectNoCalls(readSnapshotMock, preflightMock);
  });

  it.each([
    ["update status", 0],
    ["logs", 0],
    ["", 1],
  ])("prepares %s with %s preflight calls", async (command, expectedPreflightCalls) => {
    await runGuard(command);
    expect(preflightMock).toHaveBeenCalledTimes(expectedPreflightCalls);
    expect(getProcessPluginCache()).toBe(processCache);
    if (expectedPreflightCalls > 0) {
      expect(preflightMock).toHaveBeenCalledWith({
        gateway: false,
        skipPluginSourceCleanup: false,
      });
    }
    if (command === "logs") {
      expect(readSnapshotMock).toHaveBeenCalledWith({
        observe: false,
        pluginValidation: "core-only",
      });
    }
  });

  it.each([
    { command: "approvals native", skip: true },
    { command: "approvals get", skip: false },
    { command: "message", skip: false },
  ])(
    "skips startup capture cleanup only for $command when skip=$skip",
    async ({ command, skip }) => {
      await runGuard(command);
      expect(preflightMock).toHaveBeenCalledWith({
        gateway: false,
        skipPluginSourceCleanup: skip,
      });
    },
  );

  it.each([true, false])("retires non-Gateway preflight resources with valid=%s", async (valid) => {
    if (!valid) {
      setInvalidSnapshot();
    }
    const retired = getPluginCacheRetirementSignal(cache);
    throwOnExit();

    const ready = guard("message");
    if (valid) {
      await ready;
    } else {
      await expect(ready).rejects.toMatchObject({ name: "ExitError", code: 1 });
      expect(errorOutput(runtime)).toContain("channels.quietchat: invalid");
      expect(errorOutput(runtime)).toContain(formatCliCommand("openclaw doctor --fix"));
    }

    expect(retired.aborted).toBe(true);
    expect(getProcessPluginCache()).toBe(processCache);
  });

  it("retains accepted startup facts with stdout suppressed", async () => {
    const retired = getPluginCacheRetirementSignal(cache);
    await runGuard("gateway run", true);

    expect(preflightMock).toHaveBeenCalledWith({
      gateway: true,
      skipPluginSourceCleanup: false,
      validateStartupConfig: expect.any(Function),
    });
    expect(getProcessPluginCache() === cache).toBe(true);
    expect(retired.aborted).toBe(false);
    expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
  });

  it("honors a readiness refusal after preflight resources unwind", async () => {
    let preflightUnwound = false;
    preflightMock.mockImplementation(async () => {
      try {
        throw new ExitError(78);
      } finally {
        preflightUnwound = true;
      }
    });
    runtime.exit.mockImplementation(() => {
      expect(preflightUnwound).toBe(true);
    });

    await expect(guard("gateway")).rejects.toMatchObject({ name: "ExitError", code: 78 });

    expect(runtime.exit).toHaveBeenCalledWith(78);
    expect(getProcessPluginCache()).toBe(processCache);
  });

  it.each([
    { command: "health", preflight: false },
    { command: "agent", preflight: true },
  ])("measures snapshot reads (preflight=$preflight)", async ({ command, preflight }) => {
    const measuredStages: string[] = [];
    const measure: ConfigSnapshotReadMeasure = async (stage, run) => {
      measuredStages.push(stage);
      return await run();
    };
    const read = preflight ? preflightMock : readSnapshotMock;
    read.mockImplementationOnce(async (options?: { measure?: ConfigSnapshotReadMeasure }) => {
      await options?.measure?.("config.snapshot.read.validate", async () => undefined);
      return preflight ? { snapshot: makeSnapshot(), baseConfig: {} } : makeSnapshot();
    });

    await guard(command, { measure });
    expect(measuredStages).toEqual(["config.snapshot.read.validate"]);
  });

  it("retries the cached config snapshot after a read rejection", async () => {
    const transientError = new Error("temporary config read failure");
    readSnapshotMock.mockRejectedValueOnce(transientError).mockResolvedValueOnce(makeSnapshot());

    await expect(runGuard("health")).rejects.toThrow(transientError);
    await expect(runGuard("health")).resolves.toBeDefined();
    await expect(runGuard("health")).resolves.toBeDefined();

    expect(readSnapshotMock).toHaveBeenCalledTimes(2);
    expect(publishConfigMock).toHaveBeenCalledWith(undefined, {});
  });

  it("names the good copy instead of doctor when the config cannot be parsed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-last-good-"));
    const configPath = path.join(dir, "openclaw.json");
    fs.writeFileSync(`${configPath}.last-good`, "{}");
    recoveryMocks.isInteractive.mockReturnValue(true);
    setInvalidSnapshot({
      path: configPath,
      raw: '{"gateway":{"mode":"lo',
      issues: [
        {
          path: "",
          message: "JSON5 parse failed",
          errorCode: "CONFIG_SOURCE_INVALID",
          source: configPath,
        },
      ],
    });
    try {
      const commandRuntime = await runGuard("gateway run");
      expect(errorOutput(commandRuntime)).toContain(`${configPath}.last-good`);
      expect(errorOutput(commandRuntime)).not.toContain("doctor --fix");
      expect(recoveryMocks.confirm).not.toHaveBeenCalled();
      expect(commandRuntime.exit).toHaveBeenCalledWith(78);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("points at a broken include even when a comment precedes the root", async () => {
    recoveryMocks.isInteractive.mockReturnValue(true);
    const snapshot = setInvalidSnapshot({
      raw: '// main config\n{"$include":"broken.json"}\n',
      issues: [
        {
          path: "",
          message: "JSON5 parse failed",
          errorCode: "CONFIG_SOURCE_INVALID",
          source: "/tmp/broken.json",
        },
      ],
    });
    expect(snapshot.path).not.toBe("/tmp/broken.json");
    const commandRuntime = await runGuard("gateway run");
    expect(errorOutput(commandRuntime)).toContain("Fix the include error shown above.");
    expect(recoveryMocks.confirm).not.toHaveBeenCalled();
  });

  it("runs doctor and retries the config guard once after consent", async () => {
    const invalidSnapshot = setInvalidSnapshot();
    const validSnapshot = makeSnapshot({ gateway: { mode: "local" } });
    preflightMock
      .mockResolvedValueOnce({ snapshot: invalidSnapshot, baseConfig: {} })
      .mockResolvedValueOnce({ snapshot: validSnapshot, baseConfig: validSnapshot.config });
    readSnapshotMock.mockResolvedValue(validSnapshot);
    recoveryMocks.isInteractive.mockReturnValue(true);

    await guard("message");

    expect(recoveryMocks.confirm).toHaveBeenCalledWith(
      `Run "${formatCliCommand("openclaw doctor --fix")}" now?`,
      true,
    );
    expect(recoveryMocks.runDoctor).toHaveBeenCalledOnce();
    expect(preflightMock).toHaveBeenCalledTimes(2);
    expectNoCalls(readSnapshotMock, runtime.exit);
    expect(publishConfigMock).toHaveBeenCalledWith(
      validSnapshot.config,
      validSnapshot.sourceConfig,
    );
  });

  it.each([
    ["json", ["onboard", "--json"], 1],
    ["mcp", ["mcp", "serve"], 1],
    ["nix", ["gateway", "run"], 78],
    ["read-failure", ["gateway", "start"], 1],
  ] as const)("rejects invalid config without repair in %s mode", async (mode, argv, exitCode) => {
    setInvalidSnapshot(
      mode === "read-failure"
        ? {
            issues: [{ path: "", errorCode: "CONFIG_READ_FAILED", message: "read failed: ENOSPC" }],
          }
        : {},
    );
    if (mode === "nix") {
      setTestEnvValue("OPENCLAW_NIX_MODE", "1");
    }
    recoveryMocks.isInteractive.mockReturnValue(true);
    process.argv = ["node", "openclaw", ...argv];
    await guard(argv.filter((arg) => !arg.startsWith("--")).join(" "), {
      suppressDoctorStdout: mode === "json" || mode === "mcp",
    });
    expect(runtime.exit).toHaveBeenCalledExactlyOnceWith(exitCode);
    expectNoCalls(recoveryMocks.confirm);
    if (mode === "json") {
      expect(runtime.log).toHaveBeenCalledOnce();
      expect(JSON.parse(String(runtime.log.mock.calls[0]?.[0]))).toMatchObject({
        ok: false,
        error: { type: "cli_error", message: "OpenClaw config is invalid: /tmp/openclaw.json" },
        repairHint: "Run `openclaw doctor --fix` to repair, then retry.",
        issues: [{ path: "channels.quietchat", message: "invalid" }],
      });
    } else if (mode === "mcp") {
      expectNoCalls(runtime.log);
    } else if (mode === "nix") {
      expect(errorOutput(runtime)).toContain("OPENCLAW_NIX_MODE=1");
    } else {
      expect(errorOutput(runtime)).not.toContain("doctor --fix");
    }
  });

  it.each([false, true])(
    "keeps every issue but offers local commands only for writable config (readOnly=%s)",
    async (readOnly) => {
      const legacyIssues = [
        {
          path: "agents.defaults.models",
          message:
            'Legacy agents.defaults.models restricts model overrides; run "openclaw doctor --fix" to migrate valid refs to agents.defaults.modelPolicy.allow.',
        },
        {
          path: "memorySearch",
          message:
            'top-level memorySearch was moved; use memory.search instead. Run "openclaw doctor --fix".',
        },
        {
          path: "gateway.controlUi.toolTitles",
          message:
            'gateway.controlUi.toolTitles is retired. Run "openclaw doctor --fix" to remove it.',
        },
      ];
      setInvalidSnapshot({ legacyIssues });
      if (readOnly) {
        setTestEnvValue("OPENCLAW_CONFIG_READONLY", "1");
      }

      const gatewayRuntime = await runGuard("gateway run");
      const output = errorOutput(gatewayRuntime);

      expect(gatewayRuntime.exit).toHaveBeenCalledWith(78);
      expect(output).toContain("channels.quietchat: invalid");
      expect(output).toContain("Legacy config keys detected:");
      if (readOnly) {
        expect(output).toContain(
          [
            "  - agents.defaults.models: Legacy agents.defaults.models restricts model overrides; migrate valid refs to agents.defaults.modelPolicy.allow.",
            "  - memorySearch: top-level memorySearch was moved; use memory.search instead.",
            "  - gateway.controlUi.toolTitles: gateway.controlUi.toolTitles is retired. Remove it.\n",
          ].join("\n"),
        );
        expect(output).toContain("OPENCLAW_CONFIG_READONLY=1");
        expect(output).not.toMatch(/doctor|config validate/);
      } else {
        for (const issue of legacyIssues) {
          expect(output).toContain(`- ${issue.path}: ${issue.message}`);
        }
        expect(output).toContain(formatCliCommand("openclaw config validate"));
      }
    },
  );

  it.each([true, false])(
    "keeps an explicit default profile in invalid-config hints (suppressDoctorStdout=%s)",
    async (suppressDoctorStdout) => {
      const profile = await import("../profile.js");
      using _ = vi.spyOn(profile, "getSelectedCliProfile").mockReturnValue("default");
      setInvalidSnapshot();
      const commandRuntime = await withEnvAsync(
        { OPENCLAW_PROFILE: "default", OPENCLAW_CONTAINER_HINT: undefined },
        () => runGuard("message", suppressDoctorStdout),
      );
      const output = errorOutput(commandRuntime);
      expect(output).toContain("Inspect: openclaw --profile default config validate");
      if (suppressDoctorStdout) {
        expect(output).toContain("Fix: openclaw --profile default doctor --fix");
      } else {
        expect(output).toContain(
          'Run "openclaw --profile default doctor --fix" to repair the config, then retry.',
        );
      }
    },
  );

  it("keeps pasted repair and inspection commands on the state .env config for an inherited default", async () => {
    const shell = { OPENCLAW_HOME: home, OPENCLAW_PROFILE: "default" };
    const stateDir = path.join(home, ".openclaw");
    const configPath = path.join(stateDir, "custom.json");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, ".env"), `OPENCLAW_CONFIG_PATH=${configPath}`);
    setInvalidSnapshot({ path: configPath });
    const commandRuntime = await withEnvAsync(
      { ...shell, OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_CONTAINER_HINT: undefined },
      () => runGuard("message", true),
    );
    const commands = [...errorOutput(commandRuntime).matchAll(/^(?:Fix|Inspect): (.+)$/gm)];
    expect(commands).toHaveLength(2);
    for (const [, command] of commands) {
      assert.isDefined(command);
      const env = { ...shell };
      const parsed = parseCliProfileArgs(["node", ...command.split(" ")]);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }
      if (parsed.profile) {
        applyCliProfileEnv({ profile: parsed.profile, env });
      }
      loadGlobalRuntimeDotEnvFiles({ env });
      expect(resolveConfigPath(env)).toBe(configPath);
    }
  });

  it("replaces doctor fix advice for plugin packaging-only invalid config", async () => {
    setInvalidSnapshot(createPluginPackagingConfigIssues());
    const messageRuntime = await runGuard("message");
    expect(errorOutput(messageRuntime)).toContain(
      "plugin packaging issue, not a local config problem",
    );
    expect(errorOutput(messageRuntime)).not.toContain(formatCliCommand("openclaw doctor --fix"));
    expect(messageRuntime.exit).toHaveBeenCalledWith(1);

    const gatewayRuntime = await runGuard("gateway start");
    expect(gatewayRuntime.exit).toHaveBeenCalledWith(78);
  });

  it("allows read-only invalid-config commands but blocks gateway startup", async () => {
    setInvalidSnapshot({
      issues: [{ path: "agents.defaults", message: 'Unrecognized key: "agentRuntime"' }],
    });
    for (const command of ["status", "audit", "gateway health"]) {
      expect((await runGuard(command)).exit).not.toHaveBeenCalled();
    }
    for (const command of ["gateway", "gateway run", "gateway start", "gateway restart"]) {
      expect((await runGuard(command)).exit).toHaveBeenCalledWith(78);
    }

    const doctorRuntime = await runGuard("doctor fix");
    expect(doctorRuntime.exit).not.toHaveBeenCalled();
    expect(doctorRuntime.error).toHaveBeenCalledWith(expect.stringContaining("agentRuntime"));
    expect(getProcessPluginCache()).toBe(processCache);
  });

  it("does not suppress unrelated concurrent stdout writes while suppressing preflight notes", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    preflightMock.mockImplementation(async () => {
      note("Startup warnings", "Config warnings");
      started.resolve();
      await release.promise;
      return { snapshot: makeSnapshot(), baseConfig: {} };
    });

    let callbackCalled = false;
    const output = await captureStdout(async () => {
      const ready = runGuard("message", true);
      await started.promise;
      process.stdout.write("Concurrent output\n", () => {
        callbackCalled = true;
      });
      release.resolve();
      await ready;
    });

    expect(output).toContain("Concurrent output");
    expect(output).not.toContain("Startup warnings");
    expect(callbackCalled).toBe(true);
  });
});
