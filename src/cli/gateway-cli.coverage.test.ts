import "../test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEmptyCostUsageTotals } from "../infra/session-cost-usage-totals.js";
import type { CostUsageSummary } from "../infra/session-cost-usage.js";
import { resetLogger } from "../logging/logger.js";
import { withEnvAsync } from "../test-utils/env.js";
import { writeFixtureJsonSync } from "./cli-fixtures.test-support.js";
import { createStatusWithSecretListener } from "./daemon-cli/status-secret-listener.test-support.js";
import * as statusGather from "./daemon-cli/status.gather.js";
import { registerGatewayCli } from "./gateway-cli.js";

type DiscoveredBeacon = Awaited<
  ReturnType<typeof import("../infra/bonjour-discovery.js").discoverGatewayBeacons>
>[number];
const defaultCallGateway = async (): Promise<unknown> => ({ ok: true });
const callGateway = vi.fn<(opts: unknown) => Promise<unknown>>(defaultCallGateway);
const formatGatewayAuthErrorJson = vi.fn();
const formatGatewayClientRequestErrorJson = vi.fn();
const formatGatewayTransportErrorJson = vi.fn();
const setVerbose = vi.fn();
const discoverGatewayBeacons = vi.fn<(opts: unknown) => Promise<DiscoveredBeacon[]>>(
  async () => [],
);
const gatewayStatusCommand = vi.fn<(opts: unknown) => Promise<void>>(async () => {});

const mocks = await vi.hoisted(async () => {
  const { createCliRuntimeMock } = await import("./test-runtime-mock.js");
  return createCliRuntimeMock(vi);
});

const { runtimeLogs, runtimeErrors, defaultRuntime } = mocks;
const work = vi.hoisted(() => ({ signal: undefined as AbortSignal | undefined }));
vi.mock("../shared/async-work-scope.js", async (importActual) => ({
  ...(await importActual<typeof import("../shared/async-work-scope.js")>()),
  getAsyncWorkSignal: () => work.signal,
}));

vi.mock(
  new URL("../../gateway/call.ts", new URL("./gateway-cli/call.ts", import.meta.url)).href,
  async () => ({
    buildGatewayConnectionDetails: () => ({
      message: "Gateway mode: local\nGateway target: ws://127.0.0.1:18789",
      url: "ws://127.0.0.1:18789",
    }),
    buildGatewayProbeConnectionDetails: () => ({
      preauthHandshakeTimeoutMs: 1000,
      tlsFingerprint: undefined,
      url: "ws://127.0.0.1:18789",
    }),
    callGateway: (opts: unknown) => callGateway(opts),
    formatGatewayAuthErrorJson: (error: unknown) => formatGatewayAuthErrorJson(error),
    formatGatewayClientRequestErrorJson: (error: unknown) =>
      formatGatewayClientRequestErrorJson(error),
    formatGatewayTransportErrorJson: (error: unknown) => formatGatewayTransportErrorJson(error),
    isGatewayClientRequestError: (
      await vi.importActual<typeof import("../gateway/call.js")>("../gateway/call.js")
    ).isGatewayClientRequestError,
    isGatewayCredentialsRequiredError: () => false,
    randomIdempotencyKey: () => "rk_test",
  }),
);

vi.mock("../globals.js", () => ({
  info: (msg: string) => msg,
  isVerbose: () => false,
  setVerbose: (enabled: boolean) => setVerbose(enabled),
}));

vi.mock("../runtime.js", async () => ({
  ...(await vi.importActual<typeof import("../runtime.js")>("../runtime.js")),
  defaultRuntime: mocks.defaultRuntime,
}));

vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({
    label: "LaunchAgent",
    loadedText: "loaded",
    notLoadedText: "not loaded",
    stage: vi.fn(),
    install: vi.fn(),
    uninstall: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    isLoaded: vi.fn().mockResolvedValue(true),
    readCommand: vi.fn(),
    readRuntime: vi.fn().mockResolvedValue({ status: "running" }),
  }),
}));

vi.mock("../daemon/program-args.js", () => ({
  resolveGatewayProgramArguments: async () => ({
    programArguments: ["/bin/node", "cli", "gateway", "--port", "18789"],
  }),
}));

vi.mock("../infra/bonjour-discovery.js", async () => ({
  ...(await vi.importActual<typeof import("../infra/bonjour-discovery.js")>(
    "../infra/bonjour-discovery.js",
  )),
  discoverGatewayBeacons: (opts: unknown) => discoverGatewayBeacons(opts),
}));

vi.mock("../commands/gateway-status.js", () => ({
  gatewayStatusCommand: (opts: unknown) => gatewayStatusCommand(opts),
}));

let gatewayProgram: Command;

function createGatewayProgram() {
  const program = new Command();
  program.exitOverride();
  registerGatewayCli(program);
  return program;
}

async function runGatewayCommand(args: string[]) {
  await gatewayProgram.parseAsync(["gateway", ...args], { from: "user" });
}

async function expectGatewayExit(args: string[]) {
  await expect(runGatewayCommand(args)).rejects.toThrow("__exit__:1");
}

function expectGatewayCall(expected: Record<string, unknown>) {
  expect(callGateway).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(expected));
}

async function expectJsonValidationFailure(args: string[], message: unknown) {
  await expectGatewayExit([...args, "--json"]);
  expect(callGateway).not.toHaveBeenCalled();
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
    ok: false,
    error: { type: "cli_error", message },
  });
  expect(runtimeErrors).toHaveLength(0);
}

describe("gateway-cli coverage", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  afterEach(resetLogger);

  beforeEach(() => {
    resetLogger();
    gatewayProgram = createGatewayProgram();
    work.signal = undefined;
    callGateway.mockReset();
    callGateway.mockImplementation(defaultCallGateway);
    runtimeLogs.length = 0;
    runtimeErrors.length = 0;
    for (const mock of Object.values(defaultRuntime)) {
      mock.mockClear();
    }
    for (const mock of [
      formatGatewayAuthErrorJson,
      formatGatewayClientRequestErrorJson,
      formatGatewayTransportErrorJson,
    ]) {
      mock.mockReset().mockReturnValue(null);
    }
  });

  it("renders gateway request failures without the client error class in human mode", async () => {
    const error = Object.assign(new Error("invalid audit.activity.list params"), {
      name: "GatewayClientRequestError",
      gatewayCode: "INVALID_REQUEST",
    });
    callGateway.mockRejectedValueOnce(error);

    await expectGatewayExit(["call", "audit.activity.list"]);

    expect(runtimeErrors.join("\n")).toContain("invalid audit.activity.list params");
    expect(runtimeErrors.join("\n")).not.toContain("GatewayClientRequestError");
  });

  it.each([false, true])("requests administrator scope only with --admin: %s", async (admin) => {
    const params = { key: "agent:main:cloud", agentId: "main", profileId: "aws" };

    await runGatewayCommand([
      "call",
      "sessions.dispatch",
      "--params",
      JSON.stringify(params),
      ...(admin ? ["--admin"] : []),
      "--json",
    ]);

    expectGatewayCall({
      method: "sessions.dispatch",
      params,
      scopes: admin ? ["operator.admin"] : undefined,
    });
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({ ok: true });
  });

  it.each([
    [["usage-cost"], "usage.cost", { days: 30 }],
    [["stability", "--limit", "5"], "diagnostics.stability", { limit: 5 }],
  ])("prints no gateway %j reply that lands after Ctrl+C", async (args, method, params) => {
    work.signal = AbortSignal.abort();
    await runGatewayCommand([...args, "--json"]);
    expectGatewayCall({ method, params });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
  });

  it("scopes usage-cost to an agent and prints its missing-cost breakdown", async () => {
    callGateway.mockResolvedValue({
      updatedAt: 1,
      days: 7,
      daily: [],
      totals: {
        ...createEmptyCostUsageTotals(),
        input: 12,
        totalTokens: 12,
        missingCostEntries: 12,
        missingCostByModel: {
          "openai/gpt-5.6-sol": 10,
          "openai-codex/gpt-5.5": 2,
        },
      },
      cacheStatus: { status: "fresh", cachedFiles: 1, pendingFiles: 0, staleFiles: 0 },
    });

    await runGatewayCommand(["usage-cost", "--agent", "alpha", "--days", "7"]);

    expectGatewayCall({ method: "usage.cost", params: { days: 7, agentId: "alpha" } });
    expect(runtimeLogs.join("\n")).toContain("Total: Unpriced · 12 tokens");
    expect(runtimeLogs.join("\n")).toContain(
      "Missing cost: 12 (openai/gpt-5.6-sol 10, openai-codex/gpt-5.5 2)",
    );
  });

  it.each([
    [
      "usage-cost",
      "Gateway usage.cost reply did not include a valid cost summary. Try again, or contact the Gateway admin if the problem persists.",
    ],
    [
      "stability",
      "Gateway diagnostics.stability reply did not include a valid stability snapshot. Try again, or contact the Gateway admin if the problem persists.",
    ],
  ] as const)(
    "rejects malformed %s Gateway replies in text and JSON modes",
    async (command, message) => {
      for (const reply of [null, undefined, {}, [], "summary"]) {
        callGateway.mockResolvedValueOnce(reply);
        await expect(runGatewayCommand([command])).rejects.toMatchObject({
          name: "ExpectedCliError",
          message,
        });
        expect(runtimeLogs.join("\n")).not.toContain("Usage cost");
        expect(runtimeLogs.join("\n")).not.toContain("Gateway Stability");
        expect(runtimeErrors).toEqual([]);

        callGateway.mockResolvedValueOnce(reply);
        await expectGatewayExit([command, "--json"]);
        expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
          ok: false,
          error: { type: "cli_error", message },
        });
      }
    },
  );

  it("preserves valid empty usage-cost and stability replies", async () => {
    callGateway.mockResolvedValueOnce({
      updatedAt: 1,
      days: 7,
      daily: [],
      totals: createEmptyCostUsageTotals(),
    });
    await runGatewayCommand(["usage-cost", "--json"]);
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      updatedAt: 1,
      days: 7,
      daily: [],
      totals: createEmptyCostUsageTotals(),
    });
    callGateway.mockResolvedValueOnce({
      generatedAt: "2026-04-22T12:00:00.000Z",
      capacity: 100,
      count: 0,
      dropped: 0,
      events: [],
      summary: { byType: {} },
    });
    await runGatewayCommand(["stability", "--json"]);
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      generatedAt: "2026-04-22T12:00:00.000Z",
      capacity: 100,
      count: 0,
      dropped: 0,
      events: [],
      summary: { byType: {} },
    });
  });

  const usageTotals = {
    ...createEmptyCostUsageTotals(),
    totalTokens: 3000,
    totalCost: 0.15,
    missingCostEntries: 1,
    missingCostByModel: { "openai/gpt-5.6-sol": 1 },
  };
  const deadlineSummary = {
    updatedAt: 1,
    days: 7,
    daily: [
      { date: "2026-08-31", ...usageTotals },
      { date: "2026-09-01", ...usageTotals },
    ],
    totals: usageTotals,
    cacheStatus: { status: "refreshing", cachedFiles: 1, pendingFiles: 1, staleFiles: 0 },
    partial: { reason: "time-budget", message: "Usage request ran out of time." },
  };
  const deadlineError = (partialSummary: unknown, code = "UNAVAILABLE") =>
    new GatewayClientRequestError({
      code,
      message: "Usage request exceeded its 15-second budget.",
      details: { partialSummary },
    });

  it.each([deadlineSummary, { ...deadlineSummary, daily: [] }])(
    "prints retained totals with the Gateway error when usage-cost reaches the deadline",
    async (summary) => {
      callGateway.mockRejectedValue(deadlineError(summary));

      await expectGatewayExit(["usage-cost", "--days", "7"]);

      const output = runtimeLogs.join("\n");
      expect(output).toContain("Total: ≥ $0.15 (partial) · 3.0k tokens");
      expect(output).toContain("Partial: Usage request ran out of time.");
      expect(runtimeErrors).toEqual([
        "Gateway usage cost failed: Usage request exceeded its 15-second budget.",
      ]);
    },
  );

  it("keeps the Gateway error JSON when usage-cost reaches the deadline", async () => {
    const { formatGatewayClientRequestErrorJson: format } =
      await vi.importActual<typeof import("../gateway/call.js")>("../gateway/call.js");
    formatGatewayClientRequestErrorJson.mockImplementation(format);
    callGateway.mockRejectedValue(deadlineError(deadlineSummary));

    await expectGatewayExit(["usage-cost", "--days", "7", "--json"]);

    expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith({
      ok: false,
      error: {
        type: "gateway_request_error",
        code: "UNAVAILABLE",
        message: "Usage request exceeded its 15-second budget.",
        details: { partialSummary: deadlineSummary },
        retryable: false,
      },
    });
    expect(runtimeLogs).toHaveLength(1);
    expect(runtimeErrors).toHaveLength(0);
  });

  const invalidTotals: Array<[string, unknown]> = [
    ["empty totals", {}],
    ["null totals", null],
    ["a null cost", { ...usageTotals, totalCost: null }],
    ["a NaN cost", { ...usageTotals, totalCost: Number.NaN }],
    ["a string token count", { ...usageTotals, totalTokens: "3000" }],
    ["no missing cost count", { ...usageTotals, missingCostEntries: undefined }],
    ["a string model count", { ...usageTotals, missingCostByModel: { "openai/gpt-5.6-sol": "1" } }],
  ];
  it.each<[string, unknown, string?]>([
    ["no summary", undefined],
    ["a string summary", "totals"],
    ["empty objects", { totals: {}, partial: {}, daily: [] }],
    ["another error code", deadlineSummary, "INVALID_REQUEST"],
    ["no deadline marker", { ...deadlineSummary, partial: undefined }],
    [
      "another partial reason",
      { ...deadlineSummary, partial: { reason: "aggregate-boundary", message: "Partial." } },
    ],
    ["no partial message", { ...deadlineSummary, partial: { reason: "time-budget" } }],
    ["no cache status", { ...deadlineSummary, cacheStatus: undefined }],
    [
      "a fresh cache status",
      { ...deadlineSummary, cacheStatus: { ...deadlineSummary.cacheStatus, status: "fresh" } },
    ],
    ["no daily rows field", { ...deadlineSummary, daily: undefined }],
    ["a null daily row", { ...deadlineSummary, daily: [null, ...deadlineSummary.daily] }],
    ["a daily row without a date", { ...deadlineSummary, daily: [usageTotals] }],
    ...invalidTotals.flatMap(([name, totals]): Array<[string, unknown]> => [
      [name, { ...deadlineSummary, totals }],
      [
        `${name} in an earlier daily row`,
        {
          ...deadlineSummary,
          daily: [{ date: "2026-08-30", ...(totals as object | null) }, ...deadlineSummary.daily],
        },
      ],
    ]),
  ])("reports the Gateway error for deadline details with %s", async (_name, summary, code) => {
    const error = deadlineError(summary, code);
    callGateway.mockRejectedValue(error);

    await expectGatewayExit(["usage-cost", "--days", "7"]);
    expect(runtimeLogs).toHaveLength(0);
    expect(runtimeErrors.join("\n")).toContain("Usage request exceeded its 15-second budget.");
  });

  it("preserves the first unavailable partial usage-cost result", async () => {
    const totals: CostUsageSummary["totals"] = {
      ...createEmptyCostUsageTotals(),
      input: 100,
      totalTokens: 100,
      totalCost: 0.1,
      inputCost: 0.1,
    };
    const summary: CostUsageSummary = {
      updatedAt: 1,
      days: 7,
      daily: [{ date: "2026-09-01", ...totals }],
      totals,
      cacheStatus: { status: "partial", cachedFiles: 1, pendingFiles: 2, staleFiles: 2 },
    };
    callGateway.mockResolvedValue(summary);

    await runGatewayCommand(["usage-cost", "--all-agents", "--days", "7"]);

    expectGatewayCall({
      method: "usage.cost",
      params: { days: 7, agentScope: "all" },
      timeoutMs: 10_000,
    });
    const output = runtimeLogs.join("\n");
    const figures = "$0.10 · 100 tokens";
    expect(output).toContain(`Latest day: 2026-09-01 · ${figures}`);
    expect(output).toContain(
      `Usage totals may be incomplete (partial). Run this command again later.\nTotal: ${figures}`,
    );
  });

  it.each([
    {
      args: ["usage-cost", "--agent", "alpha", "--all-agents"],
      message: "Use --agent or --all-agents, not both",
    },
    {
      args: ["usage-cost", "--agent", "  "],
      message: expect.stringContaining("--agent must not be blank"),
    },
    {
      args: ["usage-cost", "--agent=", "--all-agents"],
      message: expect.stringContaining("--agent must not be blank"),
    },
    { args: ["usage-cost", "--days", "7d"], message: expect.stringContaining("Invalid --days") },
    { args: ["health", "--timeout", "abc"], message: expect.stringContaining("Invalid --timeout") },
    {
      args: ["call", "system-presence", "--params", "not-json"],
      message: "--params must be valid JSON.",
    },
  ])("rejects invalid $args before calling Gateway", async ({ args, message }) => {
    await expectJsonValidationFailure(args, message);
  });

  it.each([
    {
      command: "health",
      reject: callGateway,
      format: formatGatewayTransportErrorJson,
      error: new Error("gateway closed (1006)"),
      detail: { type: "gateway_transport_error", kind: "closed", message: "gateway closed (1006)" },
      suppressed: "gateway closed",
    },
    {
      command: "stability",
      reject: callGateway,
      format: formatGatewayClientRequestErrorJson,
      error: Object.assign(new Error("unauthorized role: operator"), {
        name: "GatewayClientRequestError",
        gatewayCode: "INVALID_REQUEST",
      }),
      detail: {
        type: "gateway_request_error",
        code: "INVALID_REQUEST",
        message: "unauthorized role: operator",
        retryable: false,
      },
      suppressed: "unauthorized role",
    },
    {
      command: "discover",
      reject: discoverGatewayBeacons,
      format: formatGatewayTransportErrorJson,
      error: new Error("gateway transport unavailable"),
      detail: {
        type: "gateway_transport_error",
        kind: "closed",
        message: "gateway transport unavailable",
      },
      suppressed: undefined,
    },
  ])(
    "writes gateway $command failures as JSON",
    async ({ command, reject, format, error, detail, suppressed }) => {
      const payload = {
        ok: false,
        error: detail,
        ...(command === "health"
          ? { gateway: { url: "ws://127.0.0.1:18789", urlSource: "local loopback" } }
          : {}),
      };
      reject.mockRejectedValueOnce(error);
      format.mockReturnValueOnce(payload);
      await expectGatewayExit([command, "--json"]);
      expect(format).toHaveBeenCalledWith(error);
      expect(defaultRuntime.writeJson).toHaveBeenCalledWith(payload);
      if (suppressed) {
        expect(runtimeErrors.join("\n")).not.toContain(suppressed);
      } else {
        expect(runtimeErrors).toHaveLength(0);
      }
    },
  );

  it.each([8, 9, 11])("reports omitted types for a stability summary of %i types", async (size) => {
    const byType = Object.fromEntries(Array.from({ length: size }, (_, i) => [`event.${i}`, 1]));
    callGateway.mockResolvedValue({
      count: size,
      capacity: 500,
      dropped: 0,
      events: [],
      summary: { byType },
    });
    await runGatewayCommand(["stability"]);
    const types = runtimeLogs.find((line) => line.includes("Types:"));
    expect(types?.match(/event\.\d+=1/g)).toHaveLength(8);
    expect(types).not.toContain("event.8=1");
    if (size > 8) {
      expect(types).toContain(`+${size - 8} more`);
    } else {
      expect(types).not.toContain("more");
    }
  });

  it("prints the latest stability bundle without calling Gateway", async () => {
    const tempDir = tempDirs.make("openclaw-gateway-cli-bundle-");
    const bundleDir = path.join(tempDir, "logs", "stability");
    const bundlePath = path.join(
      bundleDir,
      "openclaw-stability-2026-04-22T12-00-00-000Z-123-test.json",
    );
    const bundle = {
      version: 1,
      generatedAt: "2026-04-22T12:00:00.000Z",
      reason: "gateway.restart_startup_failed",
      process: {
        pid: 123,
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
        uptimeMs: 2000,
        openclawVersion: "2026.4.22-beta.1+fixture",
        buildId: "2026.4.22-abcdef012345-2026-04-22T12-00-00.000Z",
        commit: "abcdef0",
      },
      host: { hostname: "test-host" },
      evidence: {
        memoryPressure: {
          level: "critical",
          reason: "rss_threshold",
          memory: {
            rssBytes: 4096,
            heapTotalBytes: 2048,
            heapUsedBytes: 1536,
            externalBytes: 128,
            arrayBuffersBytes: 64,
          },
          thresholdBytes: 3000,
          heapStatistics: {
            totalAvailableSizeBytes: 8192,
            usedHeapSizeBytes: 1536,
            heapSizeLimitBytes: 4096,
          },
          activeResources: { total: 2, byType: { Timeout: 2 } },
          topSessionFiles: [
            {
              relativePath: "agents/<agent>/sessions/<session>.jsonl",
              sizeBytes: 4096,
              mtimeMs: Date.parse("2026-04-22T12:00:00.000Z"),
            },
          ],
        },
      },
      snapshot: {
        generatedAt: "2026-04-22T12:00:00.000Z",
        capacity: 1000,
        count: 1,
        dropped: 0,
        events: [
          {
            seq: 1,
            ts: Date.parse("2026-04-22T12:00:00.000Z"),
            type: "payload.large",
            surface: "gateway.http.json",
            action: "rejected",
            bytes: 2048,
          },
        ],
        summary: {
          byType: {},
        },
      },
    };
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

    await withEnvAsync({ OPENCLAW_STATE_DIR: tempDir }, async () => {
      await runGatewayCommand([
        "--port",
        "19096",
        "stability",
        "--bundle",
        "latest",
        "--url",
        "ws://127.0.0.1:19096",
      ]);
    });

    const output = runtimeLogs.join("\n");
    expect(callGateway).not.toHaveBeenCalled();
    expect(output).toContain("Stability bundle");
    expect(output).toContain("gateway.restart_startup_failed");
    expect(output).toContain("openclaw=2026.4.22-beta.1+fixture");
    expect(output).toContain("build=2026.4.22-abcdef012345-2026-04-22T12-00-00.000Z");
    expect(output).toContain("commit=abcdef0");
    expect(output).toContain("Memory pressure");
    expect(output).toContain("rss_threshold");
    expect(output).toContain("Largest session files");
    expect(output).toContain("agents/<agent>/sessions/<session>.jsonl");
    expect(output).toContain("payload.large");
    expect(output).toContain("gateway.http.json");
  });

  it.each([
    ["diagnostics export", 3000, true],
    ["--port 19097 stability --bundle latest --export", 10_000, true],
    ["diagnostics export", 3000, false],
    ["--port 19097 stability --bundle latest --export", 10_000, false],
  ] as const)(
    "writes %s export with service-owned snapshots (timeout=%i, JSON=%s)",
    async (command, timeoutMs, json) => {
      callGateway.mockResolvedValue({ ok: true, source: "serving-gateway" });
      const gatherSpy = vi
        .spyOn(statusGather, "gatherDaemonStatus")
        .mockResolvedValue(createStatusWithSecretListener());
      onTestFinished(() => gatherSpy.mockRestore());
      const tempDir = tempDirs.make("openclaw-gateway-cli-support-");
      const windows = process.platform === "win32";
      const directory = windows ? "Café\u202e-safe" : "Café\u202e\nline\rreturn\ttab";
      const outputPath = path.join(tempDir, directory, "diagnostics.zip");
      fs.mkdirSync(path.dirname(outputPath));
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: tempDir, OPENCLAW_TEST_FILE_LOG: undefined },
        async () => {
          await runGatewayCommand([
            ...command.split(" "),
            "--output",
            outputPath,
            ...(json ? ["--json"] : []),
          ]);
        },
      );

      for (const method of ["health", "diagnostics.capabilities"]) {
        expect(callGateway).toHaveBeenCalledWith(
          expect.objectContaining({
            method,
            timeoutMs,
            localPortOverride: undefined,
            sharedStateMode: "read-only",
          }),
        );
      }
      const zip = await JSZip.loadAsync(fs.readFileSync(outputPath));
      const entries = await Promise.all(
        Object.values(zip.files)
          .filter((entry) => !entry.dir)
          .map((entry) => entry.async("string")),
      );
      expect(entries.join("\n")).toContain("server --password ***");
      expect(entries.join("\n")).not.toMatch(/fixture-(?:head|tail)/u);
      const capabilities = zip.file("runtime/gateway-capabilities.json");
      if (!capabilities) {
        throw new Error("Diagnostics export is missing Gateway capabilities");
      }
      expect(JSON.parse(await capabilities.async("string"))).toMatchObject({
        status: "ok",
        data: { source: "serving-gateway" },
      });
      const output = runtimeLogs.join("\n");
      expect(output).toContain("diagnostics.zip");
      if (json) {
        expect(JSON.parse(output)).toMatchObject({
          path: outputPath,
          manifest: { privacy: { payloadFree: true } },
        });
      } else {
        const displayedPath = path.join(
          tempDir,
          windows ? "Café-safe" : "Café\\nline\\rreturn\\ttab",
          "diagnostics.zip",
        );
        expect(runtimeLogs).toEqual([
          "Diagnostics export",
          `Path: ${displayedPath}`,
          expect.stringMatching(/^Size: /),
          expect.stringMatching(/^Files: \d+$/),
          "Privacy: payload-free stability, sanitized logs/status/health/config",
        ]);
        expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
      }
    },
  );

  it("gateway diagnostics export redacts namespaced paths in the ZIP across repeated exports", async () => {
    const stateDir = tempDirs.make("openclaw-gateway-redaction-");
    const configPath = path.join(stateDir, "openclaw.json");
    const logPath = path.join(stateDir, "input.log");
    const userProfile = "C:\\Users\\support-user";
    const cases = [
      [
        `mkdir '\\\\?\\${stateDir}${path.sep}agents'`,
        `mkdir '$OPENCLAW_STATE_DIR${path.sep}agents'`,
      ],
      [
        `failed at \\\\?\\${userProfile}\\Documents\\error.txt`,
        "failed at ~\\Documents\\error.txt",
      ],
      [
        "failed at \\\\?\\c:\\users\\support-user\\Documents\\error.txt",
        "failed at ~\\Documents\\error.txt",
      ],
      [
        `failed at \\\\.\\${userProfile}\\Documents\\error.txt`,
        "failed at ~\\Documents\\error.txt",
      ],
      [`\\\\?\\${userProfile}\\Documents\\error.txt`, "~\\Documents\\error.txt"],
      ["scanned \\\\?\\D:\\unrelated\\root", "scanned \\\\?\\D:\\unrelated\\root"],
      ["\\\\?\\UNC\\server\\share\\config.json", "\\\\?\\UNC\\server\\share\\config.json"],
      ["\\\\.\\pipe\\openclaw-gateway", "\\\\.\\pipe\\openclaw-gateway"],
    ] as const;
    writeFixtureJsonSync(configPath, { logging: { file: logPath }, plugins: { enabled: false } });
    fs.writeFileSync(logPath, cases.map(([msg]) => JSON.stringify({ msg })).join("\n") + "\n");
    const expected = cases.map(([, msg]) => JSON.stringify({ msg })).join("\n") + "\n";

    await withEnvAsync(
      {
        HOME: stateDir,
        USERPROFILE: userProfile,
        OPENCLAW_HOME: stateDir,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_TEST_FILE_LOG: "1",
      },
      async () => {
        resetLogger();
        const cwd = vi.spyOn(process, "cwd").mockReturnValue(userProfile);
        try {
          for (const filename of ["first.zip", "second.zip"]) {
            const outputPath = path.join(stateDir, filename);
            await runGatewayCommand(["diagnostics", "export", "--output", outputPath, "--json"]);
            const zip = await JSZip.loadAsync(fs.readFileSync(outputPath));
            const logs = await zip.file("logs/openclaw-sanitized.jsonl")?.async("string");
            const diagnostics = JSON.parse(
              (await zip.file("diagnostics.json")?.async("string")) ?? "{}",
            ).logs;
            let logContext: string | undefined;
            if (logs !== expected) {
              logContext = JSON.stringify({
                iteration: filename === "first.zip" ? 1 : 2,
                selectedConfiguredFile:
                  diagnostics?.file === `$OPENCLAW_STATE_DIR${path.sep}input.log`,
                lineCount:
                  typeof diagnostics?.lineCount === "number" ? diagnostics.lineCount : null,
                size: typeof diagnostics?.size === "number" ? diagnostics.size : null,
                cursor: typeof diagnostics?.cursor === "number" ? diagnostics.cursor : null,
                status:
                  typeof diagnostics?.file !== "string"
                    ? "missing-metadata"
                    : diagnostics.file === "unavailable"
                      ? "failed"
                      : "included",
              });
            }
            expect(
              diagnostics?.file === `$OPENCLAW_STATE_DIR${path.sep}input.log`,
              logContext,
            ).toBe(true);
            expect(logs, logContext).toBe(expected);
            if (logs === undefined) {
              throw new Error("Diagnostics export is missing sanitized logs");
            }
            const config = await zip.file("config/shape.json")?.async("string");
            expect(config).toContain('"parseOk": true');
            expect(config).toContain(
              `"path": ${JSON.stringify(`$OPENCLAW_STATE_DIR${path.sep}openclaw.json`)}`,
            );
            fs.writeFileSync(logPath, logs);
          }
        } finally {
          cwd.mockRestore();
          resetLogger();
        }
      },
    );
  });

  it("rejects an explicitly empty gateway diagnostics export --log-bytes", async () => {
    const tempDir = tempDirs.make("openclaw-gateway-cli-empty-");
    const outputPath = path.join(tempDir, "diagnostics.zip");
    await withEnvAsync(
      { OPENCLAW_STATE_DIR: tempDir, OPENCLAW_TEST_FILE_LOG: undefined },
      async () => {
        await expectJsonValidationFailure(
          ["diagnostics", "export", "--log-bytes", "", "--output", outputPath],
          "--log-bytes must be a positive integer.",
        );
      },
    );

    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects gateway diagnostics export --output with a directory suffix on an existing file",
    async () => {
      const tempDir = tempDirs.make("openclaw-gateway-cli-suffix-");
      const outputPath = path.join(tempDir, "diagnostics.zip");
      fs.writeFileSync(outputPath, "marker");
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: tempDir, OPENCLAW_TEST_FILE_LOG: undefined },
        async () => {
          for (const suffix of ["/", "/."]) {
            gatewayProgram = createGatewayProgram();
            await expectGatewayExit([
              "diagnostics",
              "export",
              "--output",
              `${outputPath}${suffix}`,
            ]);
          }
        },
      );

      expect(runtimeErrors.join("\n")).toContain("ENOTDIR");
      expect(fs.readFileSync(outputPath, "utf8")).toBe("marker");
    },
  );

  it.each<[DiscoveredBeacon, string | null]>([
    [
      {
        instanceName: "Studio gateway",
        host: "studio.openclaw.internal",
        port: 18789,
        lanHost: "untrusted.example.test",
        tailnetDns: "untrusted.tailnet.test",
        gatewayPort: 12345,
      },
      "ws://studio.openclaw.internal:18789",
    ],
    [
      {
        instanceName: "Secure gateway",
        host: "secure.openclaw.internal",
        port: 18789,
        gatewayTls: true,
      },
      "wss://secure.openclaw.internal:18789",
    ],
    [
      {
        instanceName: "Unresolved gateway",
        lanHost: "unresolved.openclaw.internal",
        gatewayPort: 18789,
      },
      null,
    ],
  ])("derives the Gateway discovery URL from the resolved beacon %j", async (beacon, wsUrl) => {
    discoverGatewayBeacons.mockResolvedValueOnce([beacon]);

    await runGatewayCommand(["discover", "--json"]);

    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        count: 1,
        beacons: [{ ...beacon, wsUrl }],
      }),
    );
  });

  it("forwards the resolved Gateway port in discovery SSH tunnel hints", async () => {
    const port = 29443;
    discoverGatewayBeacons.mockResolvedValueOnce([
      {
        instanceName: "Remote gateway",
        host: "gateway.example",
        port,
        gatewayPort: 41111,
        sshPort: 2222,
      },
    ]);

    await runGatewayCommand(["discover"]);

    const output = runtimeLogs.join("\n");
    expect(output).toContain(`ws://gateway.example:${port}`);
    expect(output).toContain(`ssh -N -L 18789:127.0.0.1:${port} <user>@gateway.example -p 2222`);
  });

  it.each(["", "help"])("prints help for gateway diagnostics %s", async (subcommand) => {
    const previousExitCode = process.exitCode;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command()
      .name("openclaw")
      .exitOverride()
      .configureOutput({
        writeOut: (text) => stdout.push(text),
        writeErr: (text) => stderr.push(text),
      });
    registerGatewayCli(program);
    try {
      process.exitCode = subcommand ? undefined : 1;
      const parsed = program.parseAsync(
        subcommand ? ["gateway", "diagnostics", subcommand] : ["gateway", "diagnostics"],
        { from: "user" },
      );
      if (subcommand) {
        await expect(parsed).rejects.toMatchObject({ code: "commander.help", exitCode: 0 });
      } else {
        await parsed;
        expect(process.exitCode).toBe(0);
      }
      expect(stdout.join("")).toContain("Usage: openclaw gateway diagnostics [options] [command]");
      expect(stdout.join("")).toContain("  help [command]");
      expect(stderr).toEqual([]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
