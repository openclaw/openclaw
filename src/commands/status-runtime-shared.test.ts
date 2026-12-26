import "../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import {
  resolveStatusGatewayDiagnosticsSafe,
  resolveStatusGatewayHealthSafe,
  resolveStatusRuntimeSnapshot,
  resolveStatusUsageSummary,
} from "./status-runtime-shared.ts";
import { createStatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummary: vi.fn(),
  runSecurityAudit: vi.fn(),
  callGateway: vi.fn(),
  resolveGatewayService: vi.fn(),
  resolveNodeService: vi.fn(),
  resolveModelAuthLabelAsync: vi.fn(),
}));

vi.mock("../infra/provider-usage.js", () => ({
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

// mock-isolation: Usage status uses fixture auth labels without loading host profiles or CLI keys.
vi.mock("../agents/model-auth-label.js", () => ({
  resolveModelAuthLabelAsync: mocks.resolveModelAuthLabelAsync,
}));

vi.mock("../security/audit.runtime.js", () => ({
  runSecurityAudit: mocks.runSecurityAudit,
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
}));

vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: mocks.resolveGatewayService,
}));
vi.mock("../daemon/node-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/node-service.js")>()),
  resolveNodeService: mocks.resolveNodeService,
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => null,
}));

function usageParams(runtime: "codex" | "openclaw" = "codex") {
  return {
    ...createStatusGatewayProbeBudget(3456),
    config: {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.5" },
          models: { "openai/gpt-5.5": { agentRuntime: { id: runtime } } },
        },
      },
    } satisfies OpenClawConfig,
    agentDir: "/tmp/status-agent",
  };
}

function gatewayParams(timeoutMs = 4321) {
  return {
    config: { gateway: {} },
    ...createStatusGatewayProbeBudget(timeoutMs),
    gatewayReachable: true,
  };
}

function expectGatewayCall(method: string, params: object, overrides = {}) {
  expect(mocks.callGateway).toHaveBeenCalledWith({
    method,
    params,
    timeoutMs: 4321,
    config: { gateway: {} },
    ...overrides,
  });
}

function usageSummary(updatedAt: number, providers: object[]) {
  return { updatedAt, providers };
}

function explicitAgents(
  entries: NonNullable<OpenClawConfig["agents"]>["entries"],
  systemAgentId?: string,
) {
  return {
    agents: {
      ownership: "explicit" as const,
      entries,
      ...(systemAgentId ? { defaults: { systemAgent: { agentId: systemAgentId } } } : {}),
    },
  };
}

function snapshot(overrides: Partial<Parameters<typeof resolveStatusRuntimeSnapshot>[0]>) {
  return resolveStatusRuntimeSnapshot({
    ...createStatusGatewayProbeBudget(),
    config: { gateway: {} },
    sourceConfig: { gateway: {} },
    deep: true,
    gatewayReachable: true,
    ...overrides,
  });
}

function anthropicUsage() {
  return { provider: "anthropic", displayName: "Claude", windows: [], error: "HTTP 429" };
}
function openaiUsage(usedPercent?: number) {
  return {
    provider: "openai",
    displayName: "OpenAI",
    windows: usedPercent === undefined ? [] : [{ label: "5h", usedPercent }],
  };
}

describe("status-runtime-shared", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(performance, "now").mockReturnValue(0);
    mocks.loadProviderUsageSummary.mockResolvedValue({ providers: [] });
    mocks.runSecurityAudit.mockResolvedValue({ summary: { critical: 0 }, findings: [] });
    mocks.callGateway.mockResolvedValue({ ok: true });
    mocks.resolveGatewayService.mockReturnValue(createMockGatewayService());
    mocks.resolveNodeService.mockReturnValue(createMockGatewayService({ label: "node" }));
    mocks.resolveModelAuthLabelAsync.mockReturnValue(undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it("uses the named system agent for agent-scoped usage credentials", async () => {
    const config = explicitAgents(
      {
        main: { agentDir: "/tmp/status-main-agent" },
        ops: { agentDir: "/tmp/status-ops-agent" },
      },
      "ops",
    );

    await resolveStatusUsageSummary({ ...createStatusGatewayProbeBudget(), config });

    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith({
      timeoutMs: 60_000,
      config,
      agentDir: "/tmp/status-ops-agent",
    });
  });

  it.each([
    [undefined, "Set agents.defaults.systemAgent.agentId"],
    ["ghost", 'Unknown agent id "ghost"'],
  ] as const)("rejects ambiguous or unknown explicit usage owner %s", async (agentId, error) => {
    await expect(
      resolveStatusUsageSummary({
        ...createStatusGatewayProbeBudget(),
        config: explicitAgents({ main: {}, ops: {} }),
        agentId,
      }),
    ).rejects.toThrow(error);
    expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();
  });

  it.each([undefined, 9])(
    "shares the usage deadline and merges available Codex windows (%s)",
    async (usedPercent) => {
      const initial = usedPercent === undefined ? [openaiUsage(22)] : [anthropicUsage()];
      const expected = usedPercent === undefined ? initial : [...initial, openaiUsage(usedPercent)];
      mocks.loadProviderUsageSummary
        .mockImplementationOnce(async () => {
          vi.spyOn(performance, "now").mockReturnValue(3456);
          return usageSummary(1, initial);
        })
        .mockResolvedValueOnce(usageSummary(2, [openaiUsage(usedPercent)]));
      await expect(resolveStatusUsageSummary(usageParams())).resolves.toEqual(
        usageSummary(1, expected),
      );
      expect(mocks.loadProviderUsageSummary).toHaveBeenNthCalledWith(2, {
        timeoutMs: 0,
        providers: ["openai"],
        auth: [{ provider: "openai", token: "codex-app-server", hookProvider: "codex" }],
        config: expect.any(Object),
        agentDir: "/tmp/status-agent",
      });
    },
  );

  it("keeps WHAM windows with fresher same-profile native reset counts and isolates unbound counts", async () => {
    const wham = {
      ...openaiUsage(22),
      authProfileId: "openai:work",
      resetCredits: { availableCount: 2 },
    };
    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [
          { ...openaiUsage(), authProfileId: "openai:work", resetCredits: { availableCount: 0 } },
        ]),
      );
    const sameProfileZero = await resolveStatusUsageSummary(usageParams());
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledTimes(2);
    expect(mocks.loadProviderUsageSummary).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        auth: [
          {
            provider: "openai",
            token: "codex-app-server",
            authProfileId: "openai:work",
            hookProvider: "codex",
          },
        ],
      }),
    );
    expect(sameProfileZero.providers[0]).toMatchObject({
      windows: [{ label: "5h", usedPercent: 22 }],
      resetCredits: { availableCount: 0 },
    });

    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [{ ...openaiUsage(), resetCredits: { availableCount: 1 } }]),
      );
    const unbound = await resolveStatusUsageSummary(usageParams());
    expect(unbound.providers[0]).toMatchObject({
      windows: [{ label: "5h", usedPercent: 22 }],
      resetCredits: { availableCount: 2 },
    });
  });

  it("preserves WHAM balance for a single saved login and isolates user-home Codex logins", async () => {
    const wham = {
      ...openaiUsage(22),
      authProfileId: "openai:work",
      accountEmail: "saved@example.com",
      plan: "pro",
      billing: [{ type: "balance" as const, amount: 42.5, unit: "credits" }],
      resetCredits: { availableCount: 2 },
    };
    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [
          { ...openaiUsage(10), authProfileId: "openai:work", resetCredits: { availableCount: 1 } },
        ]),
      );
    const sameLogin = await resolveStatusUsageSummary(usageParams());
    expect(sameLogin.providers[0]).toMatchObject({
      plan: "pro",
      billing: [{ type: "balance", amount: 42.5, unit: "credits" }],
      windows: [{ label: "5h", usedPercent: 10 }],
      resetCredits: { availableCount: 1 },
    });

    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [{ ...openaiUsage(10), resetCredits: { availableCount: 1 } }]),
      );
    const distinctLogin = await resolveStatusUsageSummary(usageParams());
    expect(distinctLogin.providers[0]).toMatchObject({
      windows: [{ label: "5h", usedPercent: 10 }],
      resetCredits: { availableCount: 1 },
    });
    expect(distinctLogin.providers[0]).not.toHaveProperty("billing");
    expect(distinctLogin.providers[0]).not.toHaveProperty("accountEmail");

    const org = {
      provider: "openai",
      displayName: "OpenAI",
      windows: [],
      plan: "Admin API",
      billing: [{ type: "spend" as const, amount: 25, unit: "USD", period: "30d" }],
      costHistory: { unit: "USD", periodDays: 30, daily: [], models: [], categories: [] },
      summary: "12 requests · 4,000 tokens",
    };
    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [org]))
      .mockResolvedValueOnce(
        usageSummary(2, [
          {
            ...openaiUsage(10),
            accountEmail: "user@example.com",
            resetCredits: { availableCount: 2 },
          },
        ]),
      );
    const withOrg = await resolveStatusUsageSummary(usageParams());
    expect(withOrg.providers).toEqual([
      org,
      expect.objectContaining({
        windows: [{ label: "5h", usedPercent: 10 }],
        accountEmail: "user@example.com",
        resetCredits: { availableCount: 2 },
      }),
    ]);

    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [{ ...openaiUsage(10), authProfileId: "openai:work" }]),
      );
    const warmSameLogin = await resolveStatusUsageSummary(usageParams());
    expect(warmSameLogin.providers[0]).toMatchObject({
      windows: [{ label: "5h", usedPercent: 10 }],
      resetCredits: { availableCount: 2 },
    });

    mocks.loadProviderUsageSummary
      .mockResolvedValueOnce(usageSummary(1, [wham]))
      .mockResolvedValueOnce(
        usageSummary(2, [
          { ...openaiUsage(10), authProfileId: "openai:work", resetCredits: { availableCount: 0 } },
        ]),
      );
    const zeroSameLogin = await resolveStatusUsageSummary(usageParams());
    expect(zeroSameLogin.providers[0]).toMatchObject({
      windows: [{ label: "5h", usedPercent: 10 }],
      resetCredits: { availableCount: 0 },
    });
  });

  it.each(["openclaw", "codex"] as const)(
    "does not add synthetic usage for API-backed %s routes",
    async (runtime) => {
      mocks.resolveModelAuthLabelAsync.mockReturnValue(
        runtime === "codex" ? "api-key (openai:api)" : undefined,
      );
      await resolveStatusUsageSummary(usageParams(runtime));
      expect(mocks.loadProviderUsageSummary).toHaveBeenCalledOnce();
      expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]).not.toHaveProperty("auth");
      if (runtime === "codex") {
        expect(mocks.resolveModelAuthLabelAsync).toHaveBeenCalledWith({
          provider: "openai",
          cfg: expect.any(Object),
          agentDir: "/tmp/status-agent",
          includeExternalProfiles: false,
        });
      }
    },
  );

  it("resolves usage auth from an explicitly selected agent", async () => {
    const config = explicitAgents({
      alpha: { agentDir: "/tmp/alpha-agent" },
      beta: { agentDir: "/tmp/beta-agent" },
    });

    await resolveStatusRuntimeSnapshot({
      ...createStatusGatewayProbeBudget(2345),
      config,
      sourceConfig: config,
      agentId: "beta",
      usage: true,
      gatewayReachable: false,
    });

    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith({
      timeoutMs: 2345,
      config,
      agentDir: "/tmp/beta-agent",
    });
  });

  it.each([false, true])(
    "does not call an unreachable gateway (snapshot=%s)",
    async (runtimeSnapshot) => {
      const params = { ...gatewayParams(), gatewayReachable: false, gatewayProbeError: "timeout" };
      const result = runtimeSnapshot
        ? await snapshot({ ...params, suppressHealthErrors: true })
        : { health: await resolveStatusGatewayHealthSafe(params) };
      expect(result).toEqual(
        runtimeSnapshot
          ? expect.objectContaining({ health: { error: "timeout" }, lastHeartbeat: null })
          : { health: { error: "timeout" } },
      );
      expect(mocks.callGateway).not.toHaveBeenCalled();
    },
  );

  it("passes gateway call overrides through the safe health path", async () => {
    await resolveStatusGatewayHealthSafe({
      ...gatewayParams(),
      callOverrides: { url: "ws://127.0.0.1:18789", token: "tok" },
    });

    expectGatewayCall(
      "health",
      { probe: true },
      {
        url: "ws://127.0.0.1:18789",
        token: "tok",
      },
    );
  });

  it("requests the typed exporter stability projection", async () => {
    await expect(
      resolveStatusGatewayDiagnosticsSafe({ ...gatewayParams(), type: "telemetry.exporter" }),
    ).resolves.toEqual({ ok: true, value: { ok: true } });

    expectGatewayCall("diagnostics.stability", { limit: 1000, type: "telemetry.exporter" });
  });

  it("preserves failed gateway diagnostics as a typed result", async () => {
    mocks.callGateway.mockRejectedValueOnce(new Error("diagnostics probe timed out"));

    await expect(resolveStatusGatewayDiagnosticsSafe(gatewayParams())).resolves.toEqual({
      ok: false,
      error: "Error: diagnostics probe timed out",
    });
  });

  it("resolves the shared runtime snapshot with security audit and runtime details", async () => {
    await expect(
      snapshot({
        sourceConfig: { gateway: { mode: "local" } },
        ...createStatusGatewayProbeBudget(1234),
        usage: true,
        includeSecurityAudit: true,
      }),
    ).resolves.toEqual({
      securityAudit: { summary: { critical: 0 }, findings: [] },
      usage: { providers: [] },
      health: { ok: true },
      lastHeartbeat: { ok: true },
      gatewayService: expect.objectContaining({ label: "LaunchAgent" }),
      nodeService: expect.objectContaining({ label: "node" }),
    });
    expectGatewayCall("health", { probe: true }, { timeoutMs: 1234 });
    expect(mocks.runSecurityAudit).toHaveBeenCalledWith({
      config: { gateway: {} },
      sourceConfig: { gateway: { mode: "local" } },
      deep: false,
      deepTimeoutMs: 1234,
      includeFilesystem: true,
      loadPluginSecurityCollectors: false,
    });
  });

  it("keeps failed deep health probes visible in nonthrowing status snapshots", async () => {
    mocks.callGateway.mockRejectedValueOnce(new Error("gateway health probe timed out"));

    await expect(snapshot({ suppressHealthErrors: true })).resolves.toMatchObject({
      health: { error: "Error: gateway health probe timed out" },
      lastHeartbeat: { ok: true },
    });
  });

  it("shares the readiness deadline with deep health and skips heartbeat when it expires", async () => {
    mocks.callGateway.mockImplementation(async () => {
      vi.spyOn(performance, "now").mockReturnValue(38_000);
      return { ok: true };
    });
    const result = await snapshot({
      config: {},
      sourceConfig: {},
      gatewayProbeDeadlineMs: 38_000,
    });

    expect(result.health).toEqual({ ok: true });
    expect(result.lastHeartbeat).toBeNull();
    expect(mocks.callGateway).toHaveBeenCalledExactlyOnceWith({
      method: "health",
      params: { probe: true },
      config: {},
      timeoutMs: 38_000,
    });
  });

  it.each([
    () => resolveStatusGatewayHealthSafe(gatewayParams()),
    () => snapshot({ suppressHealthErrors: true }),
  ])("aborts a pending gateway read without swallowing the interrupt (%#)", async (resolve) => {
    const scope = new AsyncWorkScope();
    const reason = new DOMException("interrupted", "AbortError");
    mocks.callGateway.mockImplementation(({ signal }: { signal?: AbortSignal }) => {
      const { promise, reject } = Promise.withResolvers<never>();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      queueMicrotask(() => scope.beginClose(reason));
      return promise;
    });
    await expect(scope.run(() => resolve())).rejects.toBe(reason);
  });
});
