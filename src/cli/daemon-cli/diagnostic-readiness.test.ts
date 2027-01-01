import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayService } from "../../daemon/service.js";
import { gatewayHealthResponse } from "../../gateway/health-response.test-support.js";
import { CommandProcessCleanupError } from "../../process/exec-result.js";
import { expectNoCalls, expectPartialCall } from "./lifecycle-assertions.test-support.js";
import {
  callGateway,
  classifyPortListener,
  inspectPortUsage,
  monotonicClock,
  ownerLease,
  portUsage as makePortUsage,
  readActiveGatewayLockIdentity,
  readGatewayOwnerLease,
  requestStartupProbe,
  resetRestartHealthMocks,
  resolveGatewayProbeAuthSafeWithSecretInputs,
  restoreRestartHealthMocks,
} from "./restart-health.test-helpers.js";

const { readRuntime, readCommand, isAbsent, isLoaded, isDefaultInstallIdentity } = vi.hoisted(
  () => ({
    readCommand: vi.fn<GatewayService["readCommand"]>(),
    isLoaded: vi.fn<GatewayService["isLoaded"]>(),
    readRuntime: vi.fn<GatewayService["readRuntime"]>(),
    isAbsent: vi.fn<NonNullable<GatewayService["isAbsent"]>>(),
    isDefaultInstallIdentity: vi.fn(() => true),
  }),
);
vi.mock("../../config/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/paths.js")>()),
  isDefaultInstallIdentity,
}));
vi.mock("../../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readRuntime, readCommand, isAbsent, isLoaded }),
}));
vi.mock("../../daemon/service-layout.js", () => ({
  summarizeGatewayServiceLayout: async () => ({ packageVersion: "2025.1.1" }),
}));
vi.mock("./status.config.js", () => ({
  readDaemonStatusConfig: async ({ env }: { env: NodeJS.ProcessEnv }) => ({
    summary:
      env.TEST_TELEGRAM_POLICY === "not-a-policy"
        ? {
            valid: false,
            issues: [{ path: "channels.telegram.dmPolicy", message: "invalid value" }],
          }
        : { valid: true },
    cfg: {
      meta: { lastTouchedVersion: env.TEST_TOUCHED_VERSION },
      gateway: {
        mode: env.GATEWAY_MODE,
        bind: "loopback",
        auth: {
          mode: env.GATEWAY_AUTH_MODE,
          ...(env.TEST_PASSWORD_REF
            ? { password: { source: "env", provider: "default", id: env.TEST_PASSWORD_REF } }
            : {}),
        },
      },
    },
  }),
}));
const { waitForGatewayDiagnosticReadiness } = await import("./diagnostic-readiness.js");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const noAuthConfig: OpenClawConfig = { gateway: { auth: { mode: "none" } } };
const nativeCommand = { programArguments: ["gateway", "--port", "18789"] };

function waitForReadiness(options: Parameters<typeof waitForGatewayDiagnosticReadiness>[0] = {}) {
  return waitForGatewayDiagnosticReadiness({ config: noAuthConfig, timeoutMs: 1_250, ...options });
}

function portUsage(
  port: number,
  listeners: Array<{ pid: number; ppid?: number; command?: string }> = [],
) {
  return makePortUsage(listeners, { port });
}

function startedGateway() {
  requestStartupProbe.mockResolvedValue({ statusCode: 200, body: '{"status":"started"}' });
  callGateway.mockImplementation(gatewayHealthResponse());
}

function missingService(platformAbsent = true) {
  isAbsent.mockResolvedValue(platformAbsent);
  readCommand.mockResolvedValue(null);
  readRuntime.mockResolvedValue({ status: "stopped", missingUnit: true });
}

function expectWait(
  result: Awaited<ReturnType<typeof waitForReadiness>>,
  waitOutcome: string,
  elapsedMs: number,
  expected: object = {},
) {
  expect(result).toMatchObject({
    healthy: waitOutcome === "healthy",
    waitOutcome,
    elapsedMs,
    ...expected,
  });
  expect(monotonicClock.nowMs).toBe(elapsedMs);
}

function legacyOwner(pid = 8000, port = 18789) {
  return { pid, port, createdAt: "2026-09-01T00:00:00.000Z" };
}

function advanceClock<T>(ms: number, value: T) {
  monotonicClock.nowMs += ms;
  return value;
}

function foregroundOwner(owner = "fixture-owner", port = 18789) {
  return {
    ...ownerLease(8000, "live", 1),
    owner,
    port,
    mode: "foreground" as const,
    supervisor: null,
  };
}

const missingServiceCases = [
  ["managerless", true, "native", 1_000, 1_250],
  ["native missing unit", false, "native", 20_000, 30_000],
  ["external supervisor", false, "external", 1_000, 1_250],
] as const;

beforeEach(() => {
  resetRestartHealthMocks();
  inspectPortUsage.mockImplementation(async (port) => portUsage(port));
  readRuntime.mockReset().mockResolvedValue({ status: "stopped" });
  readCommand.mockReset().mockResolvedValue(nativeCommand);
  isAbsent.mockReset().mockResolvedValue(false);
  isLoaded.mockReset().mockResolvedValue(true);
  isDefaultInstallIdentity.mockReset().mockReturnValue(true);
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.stubEnv("TEST_TELEGRAM_POLICY", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
});
afterEach(() => {
  restoreRestartHealthMocks();
  vi.unstubAllEnvs();
});

it.each<{ envUrl?: string; url?: string; config?: OpenClawConfig }>([
  { url: "ws://127.0.0.1:18789" },
  { config: { gateway: { mode: "remote", remote: { url: "wss://peer.example" } } } },
  { envUrl: "wss://peer.example" },
  { config: { gateway: { auth: { mode: "token" } } } },
])("defers explicit, remote, or unauthenticated targets: %j", async ({ envUrl, ...options }) => {
  if (envUrl) {
    vi.stubEnv("OPENCLAW_GATEWAY_URL", envUrl);
  }
  await expect(
    waitForGatewayDiagnosticReadiness({ config: {}, ...options }),
  ).resolves.toBeUndefined();
  expect(monotonicClock.nowMs).toBe(0);
  expectNoCalls(readRuntime, inspectPortUsage, callGateway);
});

it.each([
  [{ GATEWAY_MODE: "local" }, [], true],
  [{}, [], false],
  [{ GATEWAY_MODE: "remote" }, [], false],
  [{ GATEWAY_MODE: "local" }, ["--bind=lan"], false],
  [{ GATEWAY_MODE: "local" }, ["--auth=password"], false],
  [{ GATEWAY_MODE: "local", GATEWAY_AUTH_MODE: "password" }, [], false],
] as const)(
  "checks the stopped service's environment %j and arguments %j independently of shell variables",
  async (environment, args, expected) => {
    vi.stubEnv("GATEWAY_MODE", "local");
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", "shell-only");
    readCommand.mockResolvedValue({
      programArguments: [...nativeCommand.programArguments, ...args],
      environment,
    });
    const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
    expect(result?.waitOutcome).toBe("stopped-free");
    expect(Boolean(result?.canStartService)).toBe(expected);
  },
);

it.each([true, false])(
  "checks the unit-only password for a stopped service (enabled=%s)",
  async (enabled) => {
    isLoaded.mockResolvedValue(enabled);
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
    readCommand.mockResolvedValue({
      ...nativeCommand,
      environment: {
        GATEWAY_MODE: "local",
        GATEWAY_AUTH_MODE: "password",
        OPENCLAW_GATEWAY_PASSWORD: "only-in-service",
      },
    });
    const result = await waitForReadiness({
      config: { gateway: { mode: "local", auth: { mode: "password" } } },
      checkServiceStart: true,
      timeoutMs: 60_000,
    });
    if (enabled) {
      expect(result).toMatchObject({ waitOutcome: "stopped-free", canStartService: true });
    } else {
      expect(result).toBeUndefined();
    }
    expectNoCalls(callGateway, requestStartupProbe);
  },
);

it.each([
  { file: ".openclaw/.env", expected: true },
  { file: ".config/openclaw/gateway.env", expected: true },
  { file: ".env", expected: false },
])("checks the service password from $file without publishing it", async ({ file, expected }) => {
  const home = tempDirs.make("gateway-status-home-");
  const state = path.join(home, ".openclaw");
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: state,
    GATEWAY_MODE: "local",
    GATEWAY_AUTH_MODE: "password",
  };
  const filePath = path.join(home, file);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "OPENCLAW_GATEWAY_PASSWORD=service-fixture-value\n");
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(state, "openclaw.json"));
  vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
  readCommand.mockResolvedValue({ ...nativeCommand, environment: env });

  const result = await waitForReadiness({
    config: { gateway: { mode: "local", auth: { mode: "password" } } },
    checkServiceStart: true,
    timeoutMs: 60_000,
  });

  expect(Boolean(result?.canStartService)).toBe(expected);
  expect(env).not.toHaveProperty("OPENCLAW_GATEWAY_PASSWORD");
  expect(process.env.OPENCLAW_GATEWAY_PASSWORD).toBeUndefined();
  expect(JSON.stringify(result ?? null)).not.toContain("service-fixture-value");
  expectNoCalls(callGateway, requestStartupProbe);
});

it.runIf(process.platform === "linux").each([
  { managed: true, dotenv: "GATEWAY_MODE=local", expected: true },
  { managed: false, dotenv: "GATEWAY_MODE=local", expected: false },
  { managed: true, dotenv: "GATEWAY_MODE=local\nOPENCLAW_PROFILE=other", expected: false },
])(
  "respects managed service precedence and selection $dotenv (managed=$managed)",
  async ({ managed, dotenv, expected }) => {
    const state = tempDirs.make("gateway-status-state-");
    await fs.writeFile(path.join(state, ".env"), dotenv);
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(state, "openclaw.json"));
    readCommand.mockResolvedValue({
      ...nativeCommand,
      environment: {
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: managed ? "GATEWAY_MODE" : "",
        GATEWAY_MODE: "remote",
      },
    });
    const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
    expect(Boolean(result?.canStartService)).toBe(expected);
  },
);

it.runIf(process.platform === "linux").each([false, true])(
  "keeps a managed password absent from dotenv only for a SecretRef (referenced=%s)",
  async (referenced) => {
    const state = tempDirs.make("gateway-status-state-");
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(state, "openclaw.json"));
    vi.stubEnv("OPENCLAW_GATEWAY_PASSWORD", undefined);
    readCommand.mockResolvedValue({
      ...nativeCommand,
      environment: {
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENCLAW_GATEWAY_PASSWORD",
        OPENCLAW_GATEWAY_PASSWORD: "saved-service-fixture",
        GATEWAY_MODE: "local",
        GATEWAY_AUTH_MODE: "password",
        ...(referenced ? { TEST_PASSWORD_REF: "OPENCLAW_GATEWAY_PASSWORD" } : {}),
      },
    });
    const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
    expect(Boolean(result?.canStartService)).toBe(referenced);
  },
);

it("keeps a verified maintenance refusal without caller credentials", async () => {
  const startRefusal = { reason: "refuse-manual-start", message: "RefuseManualStart=yes" } as const;
  readRuntime.mockResolvedValue({ status: "stopped", systemd: { startRefusal } });
  const result = await waitForReadiness({
    config: { gateway: { mode: "local", auth: { mode: "token" } } },
    checkServiceStart: true,
    timeoutMs: 60_000,
  });
  expect(result).toMatchObject({
    waitOutcome: "stopped-free",
    startupRecovery: startRefusal.message,
  });
  expect(result?.canStartService).toBeUndefined();
  expectNoCalls(isLoaded, callGateway, requestStartupProbe);
});

it("checks caller preflight even with valid installed channel settings", async () => {
  vi.stubEnv("TEST_TELEGRAM_POLICY", "not-a-policy");
  readCommand.mockResolvedValue({
    ...nativeCommand,
    environment: { GATEWAY_MODE: "local", TEST_TELEGRAM_POLICY: "pairing" },
  });
  const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
  expect(result?.canStartService).not.toBe(true);
  expect(result?.startupRecovery).toContain("channels.telegram.dmPolicy");
  expect(result?.startupRecovery).toContain("openclaw config validate");
});

it("directs a service-only config error to the installed environment", async () => {
  vi.stubEnv("TEST_TELEGRAM_POLICY", "pairing");
  readCommand.mockResolvedValue({
    ...nativeCommand,
    environment: { GATEWAY_MODE: "local", TEST_TELEGRAM_POLICY: "not-a-policy" },
  });
  const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
  expect(result?.canStartService).not.toBe(true);
  expect(result?.startupRecovery).toContain("channels.telegram.dmPolicy");
  expect(result?.startupRecovery).toContain("installed Gateway service");
  expect(result?.startupRecovery).not.toContain("config validate");
});

it("applies the caller version guard even when the installed config is older", async () => {
  vi.stubEnv("TEST_TOUCHED_VERSION", "2099.1.1");
  vi.stubEnv("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS", undefined);
  readCommand.mockResolvedValue({
    ...nativeCommand,
    environment: { GATEWAY_MODE: "local", TEST_TOUCHED_VERSION: "2025.1.1" },
  });
  const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
  expect(result?.canStartService).not.toBe(true);
  expect(result?.startupRecovery).toContain("2099.1.1");
  expect(result?.startupRecovery).toContain("Run the newer openclaw binary");
});

it("uses the installed binary version when the service predates the config", async () => {
  vi.stubEnv("OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS", "1");
  readCommand.mockResolvedValue({
    ...nativeCommand,
    environment: { GATEWAY_MODE: "local", TEST_TOUCHED_VERSION: "2026.1.1" },
  });
  const result = await waitForReadiness({ checkServiceStart: true, timeoutMs: 60_000 });
  expect(result?.canStartService).not.toBe(true);
  expect(result?.startupRecovery).toContain("2025.1.1");
  expect(result?.startupRecovery).toContain("Run the newer openclaw binary");
});

it("skips unauthenticated readiness probes for a running password-protected service", async () => {
  readRuntime.mockResolvedValue({ status: "running" });
  await expect(
    waitForReadiness({
      config: { gateway: { mode: "local", auth: { mode: "password" } } },
      checkServiceStart: true,
    }),
  ).resolves.toBeUndefined();
  expectNoCalls(callGateway, requestStartupProbe, isLoaded);
});

it.each([22_000, 61_000])(
  "charges %d ms of authentication preparation to the caller's absolute deadline",
  async (authElapsedMs) => {
    resolveGatewayProbeAuthSafeWithSecretInputs.mockImplementation(async () =>
      advanceClock(authElapsedMs, { auth: { token: "fixture-token" } }),
    );
    readGatewayOwnerLease.mockReturnValue(foregroundOwner());
    const result = await waitForGatewayDiagnosticReadiness({
      config: { gateway: { auth: { mode: "token" } } },
      timeoutMs: 60_000,
      deadlineMs: 60_000,
    });
    expect(result).toMatchObject({
      healthy: false,
      waitOutcome: authElapsedMs < 60_000 ? "still-starting" : "timeout",
      elapsedMs: Math.max(0, 60_000 - authElapsedMs),
    });
    expect(monotonicClock.nowMs).toBe(Math.max(60_000, authElapsedMs));
    expect(callGateway).not.toHaveBeenCalled();
    if (authElapsedMs >= 60_000) {
      expect(inspectPortUsage).not.toHaveBeenCalled();
      expect(result?.probeError).toBe("Gateway readiness budget exhausted.");
    }
  },
);

it.each([
  [20_000, 19_500, false, "lease"],
  [7_500, 20_000, false, "lease"],
  [20_000, 20_000, false, "lease"],
  [20_000, 19_500, true, "lease"],
  [20_000, 19_500, false, "legacy lock"],
  [20_000, 19_500, true, "legacy lock"],
] as const)(
  "observes startup within %d ms, ready at %d ms (late owner=%s, kind=%s)",
  async (timeoutMs, readyAtMs, ownerAppearsDuringProbe, ownerKind) => {
    isAbsent.mockResolvedValue(true);
    const config: OpenClawConfig = { gateway: { port: 19091, auth: { mode: "token" } } };
    resolveGatewayProbeAuthSafeWithSecretInputs.mockResolvedValue({
      auth: { token: "fixture-token" },
    });
    const owner = foregroundOwner("fixture-owner", 19091);
    const publishOwner = () => {
      if (ownerKind === "lease") {
        readGatewayOwnerLease.mockReturnValue(owner);
      }
      readActiveGatewayLockIdentity.mockResolvedValue(legacyOwner(owner.pid, owner.port));
    };
    if (ownerAppearsDuringProbe) {
      readCommand.mockResolvedValue(null);
      inspectPortUsage.mockImplementationOnce(async (port) => {
        publishOwner();
        return portUsage(port);
      });
    } else {
      publishOwner();
    }
    inspectPortUsage.mockImplementation(async (port) => {
      const listening = ownerKind !== "legacy lock" || monotonicClock.nowMs >= 1_000;
      return portUsage(port, listening ? [{ pid: 8000 }] : []);
    });
    requestStartupProbe.mockImplementation(async () => ({
      statusCode: monotonicClock.nowMs < readyAtMs ? 503 : 200,
      body: JSON.stringify(
        monotonicClock.nowMs < readyAtMs
          ? { status: "starting", pendingReason: "plugin-convergence" }
          : { status: "started" },
      ),
    }));
    callGateway.mockImplementation(gatewayHealthResponse());
    const result = await waitForGatewayDiagnosticReadiness({
      config,
      token: "fixture-token",
      timeoutMs,
    });
    expectWait(
      result,
      readyAtMs < timeoutMs ? "healthy" : "still-starting",
      Math.min(timeoutMs, readyAtMs),
      {
        runtime: { status: "running", pid: 8000 },
        portUsage: { port: 19091 },
      },
    );
    expect(readRuntime).not.toHaveBeenCalled();
    if (readyAtMs < timeoutMs) {
      expectPartialCall(callGateway, {
        config,
        token: "fixture-token",
        localPortOverride: 19091,
      });
    } else {
      expect(result?.startupPhase).toBe("plugin-convergence");
      expect(callGateway).not.toHaveBeenCalled();
    }
  },
);

it("waits for a legacy replacement after an observed owner lease dies", async () => {
  let leasePublished = false;
  isAbsent.mockResolvedValue(true);
  readCommand.mockResolvedValue(null);
  readGatewayOwnerLease.mockImplementation(() =>
    leasePublished
      ? {
          ...foregroundOwner("previous-owner"),
          state: monotonicClock.nowMs === 0 ? "live" : "dead",
        }
      : undefined,
  );
  inspectPortUsage.mockImplementation(async (port) => {
    if (monotonicClock.nowMs === 0) {
      leasePublished = true;
      readActiveGatewayLockIdentity.mockResolvedValue(legacyOwner(8000, port));
    } else {
      readActiveGatewayLockIdentity.mockResolvedValue(legacyOwner(9000, port));
    }
    const listening = monotonicClock.nowMs >= 1_000;
    return portUsage(port, listening ? [{ pid: 9000 }] : []);
  });
  startedGateway();
  const result = await waitForReadiness({ timeoutMs: 5_000 });
  expectWait(result, "healthy", 1_000, { runtime: { status: "running", pid: 9000 } });
});

it.each([
  ...["service-command", "absence", "legacy lock", "late legacy lock"].map(
    (source) =>
      [source, source === "late legacy lock" ? 30_000 : 1_250, undefined, undefined] as const,
  ),
  ...missingServiceCases.map(
    ([name, platformAbsent, serviceMode, _readyAtMs, timeoutMs]) =>
      [`startup migration (${name})`, timeoutMs, platformAbsent, serviceMode] as const,
  ),
])(
  "retains startup grace when %s lookup fails",
  async (source, timeoutMs, platformAbsent, serviceMode) => {
    const error = new Error("owner lookup unavailable");
    if (platformAbsent !== undefined) {
      missingService(platformAbsent);
      readActiveGatewayLockIdentity.mockRejectedValue(error);
    } else if (source === "service-command") {
      readCommand.mockRejectedValue(error);
    } else if (source === "absence") {
      isAbsent.mockRejectedValue(error);
    } else {
      if (source !== "late legacy lock") {
        readCommand.mockResolvedValue(null);
      }
      readRuntime.mockResolvedValue({ status: "stopped", missingUnit: true });
      readActiveGatewayLockIdentity.mockRejectedValue(error);
    }
    const result = await waitForReadiness({ serviceMode, timeoutMs });
    expectWait(result, "timeout", timeoutMs);
  },
);

it.each(["initial runtime", "late legacy owner"])(
  "preserves uncertain cleanup from %s inspection",
  async (phase) => {
    const error = new CommandProcessCleanupError();
    if (phase === "initial runtime") {
      readRuntime.mockRejectedValueOnce(error);
    } else {
      isAbsent.mockResolvedValue(true);
      readActiveGatewayLockIdentity.mockResolvedValueOnce(undefined).mockRejectedValueOnce(error);
    }
    await expect(waitForReadiness()).rejects.toBe(error);
  },
);

it.each(["missing command", "different port"])(
  "does not wait for an absent Gateway with %s",
  async (reason) => {
    isAbsent.mockResolvedValue(reason !== "different port");
    readCommand.mockResolvedValue(reason === "missing command" ? null : nativeCommand);
    readRuntime.mockResolvedValueOnce({ status: "running" });
    const result = await waitForReadiness({ localPortOverride: 19092, timeoutMs: 60_000 });
    expect(result).toBeUndefined();
    expect(monotonicClock.nowMs).toBe(0);
    expect(readRuntime).not.toHaveBeenCalled();
    if (reason === "missing command") {
      expect(readCommand).not.toHaveBeenCalled();
    }
  },
);

it.each(
  ["external", "isolated"].flatMap((context) =>
    ["absent", "starting"].map((state) => ({ context, state })),
  ),
)(
  "avoids unrelated native inspection for a $context $state Gateway",
  async ({ context, state }) => {
    isDefaultInstallIdentity.mockReturnValue(context !== "isolated");
    isAbsent.mockRejectedValue(new Error("service manager unavailable"));
    if (state === "starting") {
      readGatewayOwnerLease.mockReturnValue({
        ...foregroundOwner("external-owner"),
        mode: context === "isolated" ? "foreground" : "supervised",
        supervisor: context === "isolated" ? null : { kind: "systemd", name: "custom-gateway" },
      });
    }
    const result = await waitForReadiness({
      serviceMode: context === "external" ? "external" : undefined,
    });
    if (state === "starting") {
      expectWait(result, "still-starting", 1_250, { runtime: { status: "running", pid: 8000 } });
    } else {
      expect(result).toBeUndefined();
      expect(monotonicClock.nowMs).toBe(0);
    }
    expectNoCalls(isAbsent, readCommand, readRuntime);
  },
);

it.each(missingServiceCases)(
  "does not wait for a local agent that holds state with %s",
  async (_name, platformAbsent, serviceMode, _readyAtMs, timeoutMs) => {
    missingService(platformAbsent);
    readActiveGatewayLockIdentity.mockImplementation(
      async (options?: { includeEmbedded?: boolean }) =>
        options?.includeEmbedded
          ? { pid: 8000, role: "agent-embedded", createdAt: "2026-12-18T00:00:00.000Z" }
          : undefined,
    );
    const onProgress = vi.fn();
    await expect(waitForReadiness({ serviceMode, timeoutMs, onProgress })).resolves.toBeUndefined();
    expect(monotonicClock.nowMs).toBe(0);
    expect(onProgress).not.toHaveBeenCalled();
  },
);

it.each(missingServiceCases)(
  "waits for startup migration to hand off to a foreground Gateway with %s",
  async (_name, platformAbsent, serviceMode, readyAtMs, timeoutMs) => {
    missingService(platformAbsent);
    readActiveGatewayLockIdentity.mockImplementation(
      async (options?: { includeEmbedded?: boolean; includeMaintenance?: boolean }) =>
        options?.includeEmbedded
          ? {
              pid: 8000,
              role: options.includeMaintenance ? "sqlite-maintenance" : "agent-embedded",
              createdAt: "2026-12-18T00:00:00.000Z",
            }
          : undefined,
    );
    readGatewayOwnerLease.mockImplementation(() =>
      monotonicClock.nowMs < readyAtMs ? undefined : foregroundOwner("migrated-owner"),
    );
    inspectPortUsage.mockImplementation(async (port) =>
      portUsage(port, monotonicClock.nowMs < readyAtMs ? [] : [{ pid: 8000 }]),
    );
    startedGateway();
    const result = await waitForReadiness({ serviceMode, timeoutMs });
    expectWait(result, "healthy", readyAtMs);
  },
);

it.each([
  { phase: "service inspection", ownerElapsedMs: 0, deadlineMs: 60_000 },
  { phase: "initial owner", ownerElapsedMs: 400 },
  { phase: "initial owner", ownerElapsedMs: 1_500 },
  { phase: "final owner", ownerElapsedMs: 1_500 },
  { phase: "initial lock", ownerElapsedMs: 0, deadlineMs: 60_000 },
  { phase: "late lock", ownerElapsedMs: 0, deadlineMs: 60_000 },
])(
  "charges $phase reads ($ownerElapsedMs ms owner lookup) to the remaining diagnostic budget",
  async ({ phase, ownerElapsedMs, deadlineMs }) => {
    if (phase === "service inspection") {
      isAbsent.mockImplementation(async () => advanceClock(400, false));
      readCommand.mockImplementation(async () => advanceClock(300, nativeCommand));
      readRuntime.mockImplementation(async (_env, options) =>
        advanceClock(options?.timeoutMs ?? 0, { status: "stopped" as const }),
      );
    } else if (phase === "initial owner") {
      readGatewayOwnerLease.mockImplementationOnce(() => advanceClock(ownerElapsedMs, undefined));
      isAbsent.mockImplementation(async (options) => advanceClock(options?.timeoutMs ?? 0, true));
    } else {
      isAbsent.mockResolvedValue(true);
      if (phase === "final owner") {
        readActiveGatewayLockIdentity
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(async () => advanceClock(ownerElapsedMs, undefined));
      } else {
        if (phase === "initial lock") {
          isAbsent.mockImplementation(async () => advanceClock(1_125, true));
        } else {
          readActiveGatewayLockIdentity.mockImplementationOnce(async () =>
            advanceClock(1_125, undefined),
          );
        }
        readActiveGatewayLockIdentity.mockImplementationOnce(
          async (options?: { timeoutMs?: number }) =>
            advanceClock(options?.timeoutMs ?? 1_000, undefined),
        );
      }
    }
    expectWait(await waitForReadiness({ deadlineMs }), "timeout", Math.max(1_250, ownerElapsedMs));
    if (phase === "initial owner") {
      expect(readActiveGatewayLockIdentity).not.toHaveBeenCalled();
      if (ownerElapsedMs >= 1_250) {
        expect(isAbsent).not.toHaveBeenCalled();
      }
    }
  },
);

it.each(["initial", "late"])(
  "bounds the %s legacy lookup through the numeric diagnostic budget",
  async (phase) => {
    isAbsent.mockResolvedValue(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const entered = createDeferred();
    const released = createDeferred();
    let nativeInspections = 0;
    if (phase === "late") {
      readActiveGatewayLockIdentity.mockResolvedValueOnce(undefined);
    }
    readActiveGatewayLockIdentity.mockImplementationOnce(
      async (options?: { signal?: AbortSignal }) => {
        entered.resolve();
        await released.promise;
        options?.signal?.throwIfAborted();
        nativeInspections += 1;
        return undefined;
      },
    );
    const settled = vi.fn();
    const observed = waitForReadiness({ deadlineMs: 60_000 }).then(
      (value) => settled({ value }),
      (error: unknown) => settled({ error }),
    );
    const reads = () => [
      readRuntime.mock.calls.length,
      inspectPortUsage.mock.calls.length,
      readGatewayOwnerLease.mock.calls.length,
      nativeInspections,
    ];
    try {
      await entered.promise;
      monotonicClock.nowMs = 1_250;
      await vi.advanceTimersByTimeAsync(1_250);
      expectPartialCall(settled, {
        value: expect.objectContaining({ waitOutcome: "timeout", elapsedMs: 1_250 }),
      });
      const atExpiry = reads();
      released.resolve();
      await observed;
      await vi.advanceTimersByTimeAsync(0);
      expect(reads()).toEqual(atExpiry);
    } finally {
      released.resolve();
      await observed;
      vi.useRealTimers();
    }
  },
);

it.each(["loaded", "unverifiable", "absent", "stopped", "unknown"] as const)(
  "honors the native runtime's %s verdict within the caller's deadline",
  async (owner) => {
    if (owner === "stopped" || owner === "unknown") {
      readRuntime.mockResolvedValue({ status: owner });
    } else {
      readCommand.mockResolvedValue(null);
      readRuntime.mockResolvedValue(
        owner === "absent"
          ? { status: "stopped", missingUnit: true }
          : {
              status: "unknown",
              systemLaunchDaemon: { status: owner, serviceTarget: "system/ai.openclaw.gateway" },
            },
      );
    }
    const result = await waitForReadiness();
    if (owner === "absent") {
      expect(result).toBeUndefined();
      expect(monotonicClock.nowMs).toBe(0);
    } else {
      expectWait(result, "timeout", 1_250);
      if (owner === "stopped" || owner === "unknown") {
        expect(result).toMatchObject({ healthy: false, portUsage: { status: "free" } });
        expect(callGateway).not.toHaveBeenCalled();
      }
    }
  },
);

it("still probes an unowned listener without an installed service", async () => {
  readCommand.mockResolvedValue(null);
  inspectPortUsage.mockResolvedValue(portUsage(18789, [{ pid: 8000 }]));
  callGateway.mockImplementation(gatewayHealthResponse());
  const result = await waitForGatewayDiagnosticReadiness({ config: noAuthConfig });
  expectWait(result, "healthy", 0);
});

it.each(["missing", "stopped"])(
  "reports a verified foreign port for a %s service without consuming the budget",
  async (runtime) => {
    if (runtime === "missing") {
      readCommand.mockResolvedValue(null);
    }
    classifyPortListener.mockReturnValue("non_gateway");
    inspectPortUsage.mockResolvedValue(portUsage(18789, [{ pid: 4242, command: "socat" }]));
    const result = await waitForReadiness();
    expectWait(result, "port-held", 0);
    expect(result?.probeError).toContain("port 18789 is held by another process");
    expect(result?.probeError).toContain("openclaw gateway status --deep");
    if (!result) {
      throw new Error("Expected the port-conflict diagnostic");
    }
    const { formatGatewayRestartFailure } = await import("./restart-health-diagnostics.js");
    const failure = formatGatewayRestartFailure({
      health: result,
      port: 18789,
      defaultTimeoutSeconds: 60,
    });
    expect(failure.failMessage).toContain("held by another process");
    expect(failure.statusLine).not.toContain("Timed out");
  },
);

function nativePid(pid: number) {
  readCommand.mockResolvedValue(nativeCommand);
  readRuntime.mockResolvedValue({ status: "stopped", pid });
}

it.each(
  Object.entries({
    "unknown listener": () => classifyPortListener.mockReturnValue("unknown"),
    "empty attribution": () =>
      inspectPortUsage.mockResolvedValue({ ...portUsage(18789), status: "busy" }),
    "mixed listeners": () => {
      const foreign = { pid: 4242, ppid: 1, command: "socat" };
      inspectPortUsage.mockResolvedValue(
        portUsage(18789, [foreign, { pid: 4243, ppid: 1, command: "node" }]),
      );
      classifyPortListener.mockImplementation((listener) =>
        listener === foreign ? "non_gateway" : "unknown",
      );
    },
    "runtime PID": () => nativePid(4242),
    "runtime PPID": () => nativePid(1),
    "live owner": () => readGatewayOwnerLease.mockReturnValue(foregroundOwner()),
    "unknown owner": () =>
      readActiveGatewayLockIdentity.mockRejectedValue(new Error("owner identity unavailable")),
    "legacy owner": () => readActiveGatewayLockIdentity.mockResolvedValue(legacyOwner()),
  }),
)("preserves startup grace for %s on a busy port", async (_reason, setup) => {
  readCommand.mockResolvedValue(null);
  classifyPortListener.mockReturnValue("non_gateway");
  inspectPortUsage.mockResolvedValue(portUsage(18789, [{ pid: 4242, ppid: 1, command: "socat" }]));
  setup();
  expectWait(await waitForReadiness(), "timeout", 1_250);
});
