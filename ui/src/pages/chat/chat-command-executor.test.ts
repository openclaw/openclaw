import { describe, expect, it, vi } from "vitest";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
// @vitest-environment node
import { contextBudgetStatusFixture } from "../../../../src/config/sessions/context-budget.test-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsPatchResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { formatCompactTokenCount, formatCost } from "../../lib/format.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import {
  createResolvedModelPatch,
  createModelCatalog,
  OPENAI_GPT5_MINI_MODEL,
} from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { executeSlashCommand as executeSlashCommandImpl } from "./chat-command-executor.ts";

const resultText = (key: string, values?: Record<string, string>) =>
  t(`chat.commandResults.${key}`, values);
const optionsText = (current: string, options: string) =>
  `${current}\n${resultText("options", { options })}`;
const sessionSnapshot = (client: GatewayBrowserClient) => ({
  client,
  hello: sessionMutationGatewayHello(),
  phase: "connected" as const,
});

function usageText(input: string, output: string, total: string, context?: string) {
  return [
    `**${resultText("usage.title")}**`,
    ...[
      ["inputTokens", input],
      ["outputTokens", output],
      ["totalTokens", total],
    ].map(([field, count]) => resultText(`usage.${field}`, { count: `**${count}**` })),
    ...(context ? [context] : []),
    resultText("usage.model", { model: "`gpt-4.1-mini`" }),
  ].join("\n");
}

function mockRequests(responses: Record<string, (params?: unknown) => unknown>) {
  const handlers = new Map(Object.entries(responses));
  return vi.fn(async (method: string, params?: unknown) => {
    const respond = handlers.get(method);
    if (!respond) {
      throw new Error(`unexpected method: ${method}`);
    }
    return respond(params);
  });
}

function createCommandSessionCapability(client: GatewayBrowserClient): SessionCapability {
  const sessions = createTestSessionCapability({
    snapshot: sessionSnapshot(client),
    subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined,
  });
  const patch: SessionCapability["patch"] = async (key, sessionPatch, options) =>
    await client.request<SessionsPatchResult>("sessions.patch", {
      key,
      ...(options?.agentId ? { agentId: options.agentId } : {}),
      ...sessionPatch,
    });
  return Object.assign(sessions, { patch });
}

function executeSlashCommand(
  client: GatewayBrowserClient,
  sessionKey: string,
  commandName: string,
  args: string,
  context: Omit<
    Parameters<typeof executeSlashCommandImpl>[4],
    "sessionAccessSnapshot" | "sessions"
  > & {
    sessionAccessSnapshot?: Parameters<typeof executeSlashCommandImpl>[4]["sessionAccessSnapshot"];
  } = {},
) {
  const { sessionAccessSnapshot = sessionSnapshot(client), ...rest } = context;
  return executeSlashCommandImpl(client, sessionKey, commandName, args, {
    sessions: createCommandSessionCapability(client),
    ...rest,
    sessionAccessSnapshot,
  });
}

function runCommand(
  request: Parameters<typeof createTestGatewayClient>[0],
  command: string,
  args = "",
  sessionKey = "agent:main:main",
) {
  return executeSlashCommand(createTestGatewayClient(request), sessionKey, command, args);
}

function restrictedSnapshot(
  client: GatewayBrowserClient,
  methods: string[],
  scopes = ["operator.read"],
): Pick<ApplicationGatewaySnapshot, "client" | "hello" | "phase"> {
  return {
    client,
    phase: "connected",
    hello: {
      auth: { role: "operator", scopes },
      features: { methods },
    } as ApplicationGatewaySnapshot["hello"],
  };
}

function row(key: string, overrides?: Partial<GatewaySessionRow>): GatewaySessionRow {
  return { key, kind: "direct", updatedAt: null, ...overrides };
}

function requireRequestCall(
  request: ReturnType<typeof vi.fn>,
  method: string,
): { method: string; payload: Record<string, unknown> } {
  const call = request.mock.calls.find(([calledMethod]) => calledMethod === method);
  if (!call) {
    throw new Error(`expected ${method} request`);
  }
  return { method: call[0] as string, payload: call[1] as Record<string, unknown> };
}

function expectNoRequestCall(request: ReturnType<typeof vi.fn>, method: string) {
  expect(request.mock.calls.some(([calledMethod]) => calledMethod === method)).toBe(false);
}

function expectPatch(
  request: ReturnType<typeof vi.fn>,
  patch: Parameters<SessionCapability["patch"]>[1],
  key = "agent:main:main",
) {
  expect(request).toHaveBeenCalledWith("sessions.patch", { key, ...patch });
}

function mockSession(
  overrides: Partial<GatewaySessionRow>,
  responses: Record<string, (params?: unknown) => unknown> = {},
) {
  return mockRequests({
    "sessions.describe": () => ({ session: row("agent:main:main", overrides) }),
    ...responses,
  });
}

describe("executeSlashCommand directives", () => {
  it("does not compact a session without operator.admin", async () => {
    const request = vi.fn();
    const client = createTestGatewayClient(request);
    const result = await executeSlashCommand(client, "main", "compact", "", {
      sessionAccessSnapshot: restrictedSnapshot(client, ["sessions.compact"]),
    });
    expect(result.failed).toBe(true);
    expectNoRequestCall(request, "sessions.compact");
  });

  it.each([
    { name: "allows /model with operator.write", scopes: ["operator.write"], allowed: true },
    { name: "rejects /model without operator.write", scopes: ["operator.read"], allowed: false },
  ])("$name", async ({ scopes, allowed }) => {
    const request = vi.fn(async () => createResolvedModelPatch("gpt-5-mini", "openai"));
    const client = createTestGatewayClient(request);
    const result = await executeSlashCommand(client, "main", "model", "gpt-5-mini", {
      sessionAccessSnapshot: restrictedSnapshot(client, ["sessions.patch"], scopes),
      chatModelCatalog: [{ id: "gpt-5-mini", name: "GPT-5 Mini", provider: "openai" }],
    });
    expect(result.failed === true).toBe(!allowed);
    if (allowed) {
      expect(requireRequestCall(request, "sessions.patch").payload).toMatchObject({
        key: "main",
        model: "gpt-5-mini",
      });
    } else {
      expectNoRequestCall(request, "sessions.patch");
    }
  });

  it("shows the /model permission guidance without suggesting a retry", async () => {
    const message = "Switch this session to Standard or ask an admin to grant you Daybreak Red.";
    const request = vi
      .fn()
      .mockRejectedValue(new GatewayRequestError({ code: "FORBIDDEN", message }));
    expect(await runCommand(request, "model", "example/target")).toEqual({
      content: message,
      failed: true,
    });
  });

  it("passes the captured chat owner to canonical model patching", async () => {
    const client = createTestGatewayClient(vi.fn());
    const patch = vi
      .fn()
      .mockResolvedValue(
        createResolvedModelPatch(OPENAI_GPT5_MINI_MODEL.id, OPENAI_GPT5_MINI_MODEL.provider),
      );
    const ownsModelOverride = vi.fn(() => true);
    const sessions = {
      ...createCommandSessionCapability(client),
      patch,
    } as SessionCapability;
    const result = await executeSlashCommandImpl(client, "global", "model", "gpt-5-mini", {
      sessions,
      sessionAccessSnapshot: sessionSnapshot(client),
      agentId: "work",
      ownsModelOverride,
      chatModelCatalog: createModelCatalog(OPENAI_GPT5_MINI_MODEL),
    });
    expect(result.failed).not.toBe(true);
    expect(patch).toHaveBeenCalledWith(
      "global",
      { model: "gpt-5-mini" },
      expect.objectContaining({
        agentId: "work",
        ownsModelOverride,
      }),
    );
  });

  it.each(["connection", "scope"] as const)(
    "rechecks %s before patching after session loading",
    async (changed) => {
      const description = createDeferred<{ session: GatewaySessionRow }>();
      const request = mockRequests({
        "sessions.describe": () => description.promise,
        "sessions.patch": () => ({ ok: true }),
      });
      const client = createTestGatewayClient(request);
      let current = true;
      let snapshot = restrictedSnapshot(client, ["sessions.patch"], ["operator.admin"]);
      const pending = executeSlashCommand(client, "agent:main:main", "think", "high", {
        isCurrent: () => current,
        ...(changed === "scope"
          ? {
              sessionAccessSnapshot: snapshot,
              readSessionAccessSnapshot: () => snapshot,
            }
          : {}),
      });
      if (changed === "connection") {
        current = false;
      } else {
        snapshot = restrictedSnapshot(client, ["sessions.patch"]);
      }
      description.resolve({
        session: row("agent:main:main", { thinkingOptions: ["off", "low", "high"] }),
      });
      expect((await pending).failed).toBe(true);
      expectNoRequestCall(request, "sessions.patch");
    },
  );

  it("resolves the legacy main alias for bare /model", async () => {
    const request = mockSession(
      {
        model: "gpt-4.1-mini",
      },
      {
        "models.list": () => ({
          models: [{ id: "gpt-4.1-mini" }, { id: "gpt-4.1" }],
        }),
      },
    );
    const result = await runCommand(request, "model", "", "main");
    expect(result.content).toBe(
      [
        resultText("model.current", { model: "`gpt-4.1-mini`" }),
        resultText("model.available", {
          models: "`gpt-4.1-mini`, `gpt-4.1`",
          remaining: "",
        }),
      ].join("\n"),
    );
    expect(request).toHaveBeenNthCalledWith(1, "sessions.describe", {
      key: "main",
      agentId: "main",
    });
    expect(request).toHaveBeenNthCalledWith(2, "models.list", {
      sessionKey: "main",
      agentId: "main",
      view: "configured",
    });
  });

  it.each([false, true])(
    "reports model defaults only for the default agent (default=%s)",
    async (isDefault) => {
      const model = isDefault ? "work-default" : "work-model";
      const request = mockRequests({
        "sessions.describe": () => ({ session: null }),
        ...(isDefault
          ? {
              "sessions.list": () => ({
                defaults: { modelProvider: "openai", model },
                sessions: [],
              }),
            }
          : {}),
      });
      const result = await executeSlashCommand(
        createTestGatewayClient(request),
        "agent:work:main",
        "model",
        "",
        {
          agentId: "work",
          ...(isDefault ? { defaultAgentId: "work" } : {}),
          chatModelCatalog: [{ id: model, name: model, provider: "openai", available: true }],
        },
      );
      expect(result.content).toBe(
        [
          resultText("model.current", { model: isDefault ? "`work-default`" : "`default`" }),
          resultText("model.available", {
            models: isDefault ? "`work-default`" : "`work-model`",
            remaining: "",
          }),
        ].join("\n"),
      );
      if (isDefault) {
        expect(requireRequestCall(request, "sessions.list").payload).toMatchObject({
          limit: 1,
          rowMode: "compact",
          agentId: "work",
        });
      }
    },
  );

  it("refreshes successful compaction without a duplicate command message", async () => {
    const request = mockRequests({ "sessions.compact": () => ({ ok: true, compacted: true }) });
    const result = await executeSlashCommand(
      createTestGatewayClient(request),
      "global",
      "compact",
      "",
      {
        agentId: "work",
      },
    );
    expect(result).toEqual({ action: "refresh" });
    expect(request).toHaveBeenCalledWith("sessions.compact", {
      key: "global",
      agentId: "work",
    });
  });

  it("reports a compaction the agent does not confirm as sent, not skipped", async () => {
    const request = mockRequests({
      "sessions.compact": () => ({
        ok: true,
        compacted: false,
        reason: "Antigravity does not confirm compaction",
        result: { details: { pending: true } },
      }),
    });
    const result = await runCommand(request, "compact", "", "main");
    expect(result).toEqual({
      content: resultText("compaction.sentWithReason", {
        reason: "Antigravity does not confirm compaction",
      }),
      action: "refresh",
    });
  });

  it("surfaces terminal compaction failures instead of reporting a skip", async () => {
    const request = mockRequests({
      "sessions.compact": () => ({
        ok: false,
        compacted: false,
        reason: "codex app-server compaction timed out",
      }),
    });
    const result = await runCommand(request, "compact", "", "main");
    expect(result).toEqual({
      content: resultText("compaction.failedWithReason", {
        reason: "codex app-server compaction timed out",
      }),
      failed: true,
    });
  });

  it.each([
    {
      name: "stale context",
      state: { totalTokensFresh: false },
      counts: ["1.2k", "300", "~1.5k"],
      context: undefined,
    },
    {
      name: "unavailable usage",
      state: { totalTokensFresh: false, usageReport: { state: "unavailable" as const } },
      counts: [
        resultText("usage.notAvailable"),
        resultText("usage.notAvailable"),
        resultText("usage.notAvailable"),
      ],
      context: undefined,
    },
    {
      name: "fresh snapshot distinct from cumulative total",
      state: {},
      counts: ["1.2k", "300", "1.5k"],
      context: resultText("usage.context", { percent: "**31%**", total: "4k" }),
    },
  ] as const)("reports /usage for $name", async ({ state, counts, context }) => {
    const request = mockSession({
      model: "gpt-4.1-mini",
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1250,
      contextTokens: 4000,
      ...state,
    });
    expect((await runCommand(request, "usage")).content).toBe(
      usageText(counts[0], counts[1], counts[2], context),
    );
  });

  it("reports the prompt cache countdown in /usage", async () => {
    const base = {
      model: "gpt-4.1-mini",
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1250,
      contextTokens: 4000,
    };
    const warm = await runCommand(
      mockSession({ ...base, promptCacheExpiresAt: Date.now() + 4 * 60_000 + 30_500 }),
      "usage",
    );
    expect(warm.content?.split("\n").at(-1)).toMatch(/^Prompt cache: warm for \*\*4:3[01]\*\*$/);
    const long = await runCommand(
      mockSession({ ...base, promptCacheExpiresAt: Date.now() + 12 * 3_600_000 - 500 }),
      "usage",
    );
    expect(long.content?.split("\n").at(-1)).toBe("Prompt cache: warm for **12:00:00**");
    const expired = await runCommand(
      mockSession({ ...base, promptCacheExpiresAt: Date.now() - 1 }),
      "usage",
    );
    expect(expired.content?.split("\n").at(-1)).toBe(resultText("usage.promptCacheExpired"));
  });

  function usageCostRequest(
    overrides: { staleSince?: number; totalCost?: number; missingCostEntries?: number } = {},
    cacheStatus: "fresh" | "stale" = "fresh",
  ) {
    const usage = { totalTokens: 728, totalCost: 0.0041, missingCostEntries: 0, ...overrides };
    const date = new Date().toLocaleDateString("en-CA");
    return mockSession(
      {},
      {
        "sessions.usage": (params) => {
          if ((params as { range: string }).range === "all") {
            return { sessions: [{ key: "agent:main:main", usage }] };
          }
          return {
            totals: { totalCost: 0.05, missingCostEntries: 0 },
            aggregates: { costDaily: [{ date, totalCost: 0.0041, missingCostEntries: 0 }] },
            cacheStatus: { status: cacheStatus },
          };
        },
      },
    );
  }

  it("reports /usage cost with session, today, and last-30-day totals", async () => {
    const request = usageCostRequest();
    const result = await runCommand(request, "usage", "cost");
    expect(result.content).toBe(
      [
        `**${resultText("usage.costTitle")}**`,
        resultText("usage.costSession", {
          cost: `**${formatCost(0.0041)}**${resultText("usage.costSessionTokens", {
            count: formatCompactTokenCount(728),
          })}`,
        }),
        resultText("usage.costToday", { cost: `**${formatCost(0.0041)}**` }),
        resultText("usage.costLast30", { cost: `**${formatCost(0.05)}**` }),
      ].join("\n"),
    );
    const usageCalls = request.mock.calls.filter(([method]) => method === "sessions.usage");
    expect(usageCalls.map(([, params]) => (params as { range?: string })?.range)).toEqual([
      "all",
      "30d",
    ]);
    expect((usageCalls[1]?.[1] as { projection?: string })?.projection).toBe("overview");
  });

  it("marks a stale session lifetime total instead of presenting it as final", async () => {
    const request = usageCostRequest({ staleSince: 123 });
    const result = await runCommand(request, "usage", "cost");
    expect(result.content).toContain(
      resultText("usage.costSession", {
        cost: `**${formatCost(0.0041)}**${resultText("usage.costStale")}${resultText(
          "usage.costSessionTokens",
          { count: formatCompactTokenCount(728) },
        )}`,
      }),
    );
    expect(result.content).not.toContain(resultText("usage.costPartial"));
  });

  it("marks unpriced usage instead of showing a $0 session total", async () => {
    const request = usageCostRequest({ totalCost: 0, missingCostEntries: 3 });
    const result = await runCommand(request, "usage", "cost");
    expect(result.content).toContain(
      resultText("usage.costSession", {
        cost: `**${resultText("usage.costUnpriced")}**${resultText("usage.costPartial")}${resultText(
          "usage.costSessionTokens",
          { count: formatCompactTokenCount(728) },
        )}`,
      }),
    );
  });

  const defaultSessionUsage = {
    input: 600,
    output: 128,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 728,
    totalCost: 0.0041,
    inputCost: 0.0024,
    outputCost: 0.0017,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    missingCostEntries: 0,
    cacheUnmeasuredInput: 0,
  };

  function usageCostRequestPair(
    lifetime: Record<string, unknown>,
    window: Record<string, unknown>,
  ) {
    return vi.fn(async (method: string, params?: unknown) => {
      if (method === "sessions.describe") {
        return { session: row("agent:main:main", { model: "gpt-4.1-mini" }) };
      }
      if (method === "sessions.usage") {
        const range = (params as { range?: unknown } | undefined)?.range;
        return range === "all" ? lifetime : window;
      }
      throw new Error(`unexpected method: ${method}`);
    });
  }

  function usageCostWindow(overrides: Record<string, unknown> = {}) {
    const todayKey = new Date().toLocaleDateString("en-CA");
    return {
      updatedAt: 1,
      startDate: "",
      endDate: "",
      sessions: [],
      totals: { totalCost: 0.05, missingCostEntries: 0 },
      aggregates: { costDaily: [{ date: todayKey, totalCost: 0.0041, missingCostEntries: 0 }] },
      cacheStatus: { status: "fresh", cachedFiles: 1, pendingFiles: 0, staleFiles: 0 },
      ...overrides,
    };
  }

  it("notes incomplete usage aggregates when the cost cache is stale after retries", async () => {
    vi.useFakeTimers();
    try {
      const request = usageCostRequestPair(
        {
          sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
          totals: { totalCost: 0.0041, missingCostEntries: 0 },
          aggregates: {},
        },
        usageCostWindow({
          cacheStatus: { status: "stale", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
        }),
      );
      const pending = runCommand(request, "usage", "cost");
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.content?.endsWith(resultText("usage.costCacheNote", { status: "stale" }))).toBe(
        true,
      );
      const windowReads = request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.usage" && (params as { range?: string })?.range === "30d",
      );
      expect(windowReads).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a partial cost-cache read until the aggregates are fresh", async () => {
    vi.useFakeTimers();
    try {
      const lifetime = {
        sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
        totals: { totalCost: 0.0041, missingCostEntries: 0 },
        aggregates: {},
      };
      let windowReads = 0;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "sessions.describe") {
          return { session: row("agent:main:main", { model: "gpt-4.1-mini" }) };
        }
        if (method === "sessions.usage") {
          const range = (params as { range?: unknown } | undefined)?.range;
          if (range === "all") {
            return lifetime;
          }
          windowReads += 1;
          return usageCostWindow(
            windowReads === 1
              ? {
                  totals: { totalCost: 0.01, missingCostEntries: 2 },
                  aggregates: {
                    costDaily: [
                      {
                        date: new Date().toLocaleDateString("en-CA"),
                        totalCost: 0.002,
                        missingCostEntries: 2,
                      },
                    ],
                  },
                  cacheStatus: {
                    status: "partial",
                    cachedFiles: 0,
                    pendingFiles: 2,
                    staleFiles: 2,
                  },
                }
              : {},
          );
        }
        throw new Error(`unexpected method: ${method}`);
      });
      const pending = runCommand(request, "usage", "cost");
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.content).not.toContain(resultText("usage.costCacheNote"));
      expect(result.content).not.toContain(resultText("usage.costPartial"));
      expect(result.content).toContain(
        resultText("usage.costToday", { cost: `**${formatCost(0.0041)}**` }),
      );
      expect(result.content).toContain(
        resultText("usage.costLast30", { cost: `**${formatCost(0.05)}**` }),
      );
      const windowCalls = request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.usage" && (params as { range?: string })?.range === "30d",
      );
      expect(windowCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the partial card when a retry read fails", async () => {
    vi.useFakeTimers();
    try {
      let windowReads = 0;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "sessions.describe") {
          return { session: row("agent:main:main", { model: "gpt-4.1-mini" }) };
        }
        if (method === "sessions.usage") {
          const range = (params as { range?: unknown } | undefined)?.range;
          if (range === "all") {
            return {
              sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
              totals: { totalCost: 0.0041, missingCostEntries: 0 },
              aggregates: {},
            };
          }
          windowReads += 1;
          if (windowReads > 1) {
            throw new Error("overview read timed out");
          }
          return usageCostWindow({
            cacheStatus: { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
          });
        }
        throw new Error(`unexpected method: ${method}`);
      });
      const pending = runCommand(request, "usage", "cost");
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.failed).toBeUndefined();
      expect(
        result.content?.endsWith(resultText("usage.costCacheNote", { status: "partial" })),
      ).toBe(true);
      const windowCalls = request.mock.calls.filter(
        ([method, params]) =>
          method === "sessions.usage" && (params as { range?: string })?.range === "30d",
      );
      expect(windowCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a retry read failure when the command was cancelled", async () => {
    vi.useFakeTimers();
    try {
      let current = true;
      let windowReads = 0;
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "sessions.describe") {
          return { session: row("agent:main:main", { model: "gpt-4.1-mini" }) };
        }
        if (method === "sessions.usage") {
          const range = (params as { range?: unknown } | undefined)?.range;
          if (range === "all") {
            return {
              sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
              totals: { totalCost: 0.0041, missingCostEntries: 0 },
              aggregates: {},
            };
          }
          windowReads += 1;
          if (windowReads > 1) {
            current = false;
            throw new Error("connection lost");
          }
          return usageCostWindow({
            cacheStatus: { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
          });
        }
        throw new Error(`unexpected method: ${method}`);
      });
      const pending = executeSlashCommand(
        createTestGatewayClient(request),
        "agent:main:main",
        "usage",
        "cost",
        { isCurrent: () => current },
      );
      await vi.advanceTimersByTimeAsync(250);
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.failed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying a partial cost read when the command loses currentness", async () => {
    vi.useFakeTimers();
    try {
      let current = true;
      const request = usageCostRequestPair(
        {
          sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
          totals: { totalCost: 0.0041, missingCostEntries: 0 },
          aggregates: {},
        },
        usageCostWindow({
          cacheStatus: { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
        }),
      );
      const pending = executeSlashCommand(
        createTestGatewayClient(request),
        "agent:main:main",
        "usage",
        "cost",
        { isCurrent: () => current },
      );
      await vi.advanceTimersByTimeAsync(250);
      current = false;
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.failed).toBe(true);
      const usageCalls = request.mock.calls.filter(([method]) => method === "sessions.usage");
      expect(usageCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting and renders the partial card when newer input is queued", async () => {
    vi.useFakeTimers();
    try {
      let queued = false;
      const request = usageCostRequestPair(
        {
          sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
          totals: { totalCost: 0.0041, missingCostEntries: 0 },
          aggregates: {},
        },
        usageCostWindow({
          cacheStatus: { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
        }),
      );
      const pending = executeSlashCommand(
        createTestGatewayClient(request),
        "agent:main:main",
        "usage",
        "cost",
        { isCurrent: () => true, hasQueuedInput: () => queued },
      );
      await vi.advanceTimersByTimeAsync(250);
      queued = true;
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.failed).toBeUndefined();
      expect(
        result.content?.endsWith(resultText("usage.costCacheNote", { status: "partial" })),
      ).toBe(true);
      const usageCalls = request.mock.calls.filter(([method]) => method === "sessions.usage");
      expect(usageCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks the queue at the retry deadline when input lands during the last slice", async () => {
    vi.useFakeTimers();
    try {
      let queued = false;
      const request = usageCostRequestPair(
        {
          sessions: [{ key: "agent:main:main", usage: defaultSessionUsage }],
          totals: { totalCost: 0.0041, missingCostEntries: 0 },
          aggregates: {},
        },
        usageCostWindow({
          cacheStatus: { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 },
        }),
      );
      const pending = executeSlashCommand(
        createTestGatewayClient(request),
        "agent:main:main",
        "usage",
        "cost",
        { isCurrent: () => true, hasQueuedInput: () => queued },
      );
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(4_500);
      queued = true;
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.failed).toBeUndefined();
      expect(
        result.content?.endsWith(resultText("usage.costCacheNote", { status: "partial" })),
      ).toBe(true);
      const usageCalls = request.mock.calls.filter(([method]) => method === "sessions.usage");
      expect(usageCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sets the usage footer mode through the session owner", async () => {
    const request = mockRequests({ "sessions.patch": () => ({ ok: true }) });
    expect(await runCommand(request, "usage", "tokens")).toEqual({
      content: resultText("usage.footerSet", { mode: "tokens" }),
      action: "refresh",
    });
    expectPatch(request, { responseUsage: "tokens" });
  });

  it("resets the usage footer override", async () => {
    const request = mockRequests({ "sessions.patch": () => ({ ok: true }) });
    expect(await runCommand(request, "usage", "reset")).toEqual({
      content: resultText("usage.footerReset"),
      action: "refresh",
    });
    expectPatch(request, { responseUsage: null });
  });

  it("shows the usage hint for unknown modes", async () => {
    const request = mockRequests({});
    const result = await runCommand(request, "usage", "bogus");
    expect(result.content).toBe(resultText("usage.hint"));
    expectNoRequestCall(request, "sessions.patch");
  });

  it.each([
    ["think", "default", { thinkingLevel: null }, "thinking.reset"],
    ["fast", "default", { fastMode: null }, "fast.reset"],
    ["fast", "on", { fastMode: true }, "fast.enabled"],
    ["fast", "auto", { fastMode: "auto" }, "fast.setAuto"],
  ] as const)("patches /%s %s through the session owner", async (command, arg, patch, key) => {
    const request = mockRequests({ "sessions.patch": () => ({ ok: true }) });
    expect(await runCommand(request, command, arg)).toEqual({
      content: resultText(key),
      action: "refresh",
    });
    expectPatch(request, patch);
  });

  it("uses default thinking options when the active session is absent", async () => {
    const levels = ["off", "minimal", "low", "medium", "adaptive", "high", "xhigh", "maximum"];
    const request = mockRequests({
      "sessions.describe": () => ({ session: null }),
      "sessions.list": () => ({
        defaults: {
          modelProvider: "openai",
          model: "gpt-5.5",
          thinkingLevels: levels.map((label) => ({
            id: label === "maximum" ? "max" : label,
            label,
          })),
          thinkingOptions: levels,
          thinkingDefault: "adaptive",
        },
        sessions: [],
      }),
      "models.list": () => ({ models: [{ id: "gpt-5.5", provider: "openai", reasoning: true }] }),
      "sessions.patch": () => ({ ok: true }),
    });
    const status = await runCommand(request, "think");
    expect(status.content).toBe(
      optionsText(
        resultText("thinking.current", { level: "adaptive" }),
        "default, off, minimal, low, medium, adaptive, high, xhigh, maximum",
      ),
    );
    for (const [input, level] of [
      ["xhigh", "xhigh"],
      ["max", "max"],
      ["maximum", "max"],
      ["auto", "adaptive"],
    ]) {
      expect((await runCommand(request, "think", input)).content).toBe(
        resultText("thinking.set", { level: `**${level}**` }),
      );
      expectPatch(request, { thinkingLevel: level });
    }
  });

  it("rejects thinking levels when the selected model advertises empty support", async () => {
    const request = mockSession(
      {
        modelProvider: "thinking-fixture",
        model: "selected",
        thinkingLevels: [],
      },
      {
        "sessions.patch": () => ({ ok: true }),
      },
    );
    const result = await runCommand(request, "think", "high");
    expect(result.content).toBe(
      resultText("thinking.unsupported", { level: "high", options: "none" }),
    );
    expectNoRequestCall(request, "sessions.patch");
  });

  it("reports the current verbose level for bare /verbose", async () => {
    const request = mockSession({ verboseLevel: "full" });
    const result = await runCommand(request, "verbose");
    expect(result.content).toBe(
      optionsText(resultText("verbose.current", { level: "full" }), "on, full, off"),
    );
  });

  it.each([
    { row: { fastMode: true }, seconds: "60", valueKey: "on", sourceKey: undefined },
    { row: { fastMode: "auto" }, seconds: "60", valueKey: "autoValue", sourceKey: undefined },
    {
      row: { effectiveFastMode: "auto", effectiveFastModeSource: "config", fastAutoOnSeconds: 30 },
      seconds: "30",
      valueKey: "autoValue",
      sourceKey: "sourceModel",
    },
  ] as const)(
    "reports bare /fast status for $row",
    async ({ row: session, seconds, valueKey, sourceKey }) => {
      const request = mockSession(session);
      const result = await runCommand(request, "fast");
      expect(result.content).toBe(
        optionsText(
          `${resultText("fast.current", {
            value: resultText(`fast.${valueKey}`, { seconds }),
          })}${sourceKey ? resultText(`fast.${sourceKey}`) : ""}.`,
          resultText("fast.options", { seconds }),
        ),
      );
    },
  );
});

describe("executeSlashCommand /steer (soft inject)", () => {
  it.each([
    [{ status: "started", runId: "run-1" }, "requested"],
    [{ status: "in_flight", runId: "run-pending" }, "requested"],
    [{ runId: "run-legacy" }, "requested"],
    [{ status: "ok", runId: "run-ok", messageSeq: 2 }, "succeeded"],
    [{ status: "timeout", runId: "run-timeout", summary: "aborted" }, "timeout"],
    [{ status: "error", runId: "run-error", summary: "aborted" }, "failed"],
  ] as const)("sends the selected session and settles a %j steer ACK", async (ack, key) => {
    const request = mockRequests({ "chat.send": () => ack });
    const result = await runCommand(request, "steer", "try a different approach");
    expect(result.content).toBe(key === "requested" ? undefined : resultText(`steer.${key}`));
    expect(result.failed ?? false).toBe(key === "timeout" || key === "failed");
    const { payload } = requireRequestCall(request, "chat.send");
    expect(payload).toMatchObject({
      sessionKey: "agent:main:main",
      message: "try a different approach",
      deliver: false,
      queueMode: "steer",
      idempotencyKey: expect.any(String),
    });
    expect(payload).not.toHaveProperty("expectedRunId");
    expect(payload).not.toHaveProperty("expectedLeafEntryId");
    expectNoRequestCall(request, "sessions.list");
  });

  it("returns steer usage when no message is provided", async () => {
    const request = vi.fn();
    const result = await runCommand(request, "steer");
    expect(result.content).toBe(resultText("steer.usage"));
    expect(request).not.toHaveBeenCalled();
  });
});

describe("executeSlashCommand /redirect (hard kill-and-restart)", () => {
  it.each(["started", "in_flight"])(
    "keeps a %s redirect in progress and treats prefixes as current-session text",
    async (status) => {
      const request = mockRequests({
        "chat.send": () => ({ status, runId: "run-3", messageSeq: 1 }),
      });
      const result = await runCommand(request, "redirect", "researcher start over completely");
      expect(result.content).toBe(resultText("redirect.requested"));
      expect(result.trackRunId).toBe("run-3");
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        {
          sessionKey: "agent:main:main",
          message: "researcher start over completely",
          queueMode: "interrupt",
          idempotencyKey: expect.any(String),
        },
        {
          timeoutMs: GATEWAY_STARTUP_ADMISSION_WAIT_MS,
          signal: undefined,
          retainSentResultOnAbort: true,
        },
      );
    },
  );
});

it("reports the last-reply prompt budget through /usage", async () => {
  const request = vi.fn(async () => ({
    session: row("agent:main:main", {
      totalTokens: 160_000,
      contextTokens: 200_000,
      contextBudgetStatus: contextBudgetStatusFixture(),
    }),
  }));
  const result = await runCommand(request, "usage");
  expect(result.content).toContain("Prompt budget (last reply): **89%** of 180k");
});
