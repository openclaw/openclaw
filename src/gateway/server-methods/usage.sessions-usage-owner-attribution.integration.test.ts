import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { realisticTranscriptText } from "../../../test/helpers/session-archive.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveBuiltInModelProfile } from "../../agents/model-profiles/built-in.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { buildSystemPromptReport } from "../../agents/system-prompt-report.js";
import { handleContextCommand } from "../../auto-reply/reply/commands-context-command.js";
import { commandFixture } from "../../auto-reply/reply/commands-handler-fixture.test-support.js";
import { INBOUND_CONTEXT_MARKER } from "../../auto-reply/reply/inbound-context-marker.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { encodeSessionArchiveContent } from "../../config/sessions/archive-compression.js";
import {
  appendTranscriptMessage,
  listSessionTranscriptInstances,
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
  replaceSessionEntrySync,
  rewindSessionToMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { applySessionEntryOperation } from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as transcriptEvents from "../../config/sessions/session-transcript-events.js";
import {
  historyLane,
  sessionStoreLane,
} from "../../config/sessions/session-transcript-worker-resources.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createPersistCronSessionEntry } from "../../cron/isolated-agent/run-session-state.js";
import { prepareCronSession } from "../../cron/isolated-agent/session.js";
import { getSessionRowSelectionMetrics } from "../../infra/gateway-work-metrics.js";
import {
  createMainThreadStallMonitor,
  runWithMainThreadTask,
} from "../../infra/main-thread-stall.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import * as usagePricing from "../../infra/session-cost-usage-pricing-context.js";
import * as usageWorkerRuntime from "../../infra/session-cost-usage-worker-runtime.js";
import { discoverAllSessions, loadSessionCostSummary } from "../../infra/session-cost-usage.js";
import type { SessionUsageTimeSeries } from "../../shared/session-usage-timeseries-types.js";
import { buildUsageOverview } from "../../shared/usage-overview.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { SYSTEM_AGENT_ID } from "../../system-agent/agent-id.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { loadUsageSessionSummaries } from "./usage-session-loading.js";
import * as usageSessionSelection from "./usage-session-selection.js";
import {
  contextReport,
  invokeUsage,
  usageMessage,
  usageReply,
  writeUsage,
} from "./usage.test-support.js";

let sessionRows: ReturnType<typeof createResidentSessionRowReader>;

beforeEach(() => {
  const reader = createResidentSessionRowReader();
  sessionRows = reader;
  onTestFinished(() => reader.dispose());
});

function sessionScope(state: OpenClawTestState, agentId: string, sessionKey: string) {
  return { agentId, sessionKey, storePath: path.join(state.sessionsDir(agentId), "sessions.json") };
}

async function warmUsage(agentIds: string[]) {
  for (const agentId of agentIds) {
    for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId })) {
      await loadSessionCostSummary({ agentId, sessionId, sessionFile, config: getRuntimeConfig() });
    }
  }
}

function warmTarget(scope: ReturnType<typeof sessionScope>, sessionId: string) {
  return loadSessionCostSummary({
    config: getRuntimeConfig(),
    agentId: scope.agentId,
    sessionId,
    sessionTarget: { ...scope, sessionId },
  });
}

async function seedUsage(
  state: OpenClawTestState,
  scope: ReturnType<typeof sessionScope>,
  sessionId: string,
  tokens: number,
  timestamp: number,
  entry: Partial<SessionEntry> = {},
) {
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: timestamp, ...entry });
  await writeUsage({ ...scope, sessionId }, state.workspaceDir, tokens, timestamp);
}

async function withoutSql<T>(read: () => Promise<T>): Promise<T> {
  const sql = observeHostDataSql();
  try {
    const result = await read();
    expect(sql.queries).toEqual([]);
    return result;
  } finally {
    sql.restore();
  }
}

async function requestUsage(params: Record<string, unknown>, method = "sessions.usage") {
  const projection = await sessionRows.ready();
  return usageReply(
    await invokeUsage(method, params, getRuntimeConfig(), {
      context: bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig }),
        () => projection,
      ),
    }),
  );
}

async function readUsage(params: Record<string, unknown>) {
  const [ok, payload, error] = await requestUsage(params);
  expect(ok, JSON.stringify({ params, error })).toBe(true);
  return payload as SessionsUsageResult;
}

async function withUsageState(run: (state: OpenClawTestState) => Promise<void>) {
  await withOpenClawTestState({ label: "usage-owner" }, async (state) => {
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, opus: {} } },
      plugins: { enabled: false },
    });
    await captureRuntimeConfigAsyncReader()();
    try {
      await run(state);
    } finally {
      await sessionRows.dispose();
    }
  });
}

it("serves chat history while another session's usage worker waits for prices", async ({
  signal,
}) => {
  await withUsageState(async (state) => {
    const date = Date.UTC(2026, 7, 7);
    const usageScope = sessionScope(state, "main", "agent:main:unpriced");
    const chatScope = sessionScope(state, "main", "agent:main:other-chat");
    await upsertSessionEntryCore(usageScope, { sessionId: "unpriced", updatedAt: date });
    await writeUsage({ ...usageScope, sessionId: "unpriced" }, state.workspaceDir, 20, date, 0);
    await seedUsage(state, chatScope, "other-chat", 10, date);
    const projection = await sessionRows.ready();
    const chat = historyRpc(
      bindSessionRowProjection(createDirectChatContext({ getRuntimeConfig }), () => projection),
      chatScope.sessionKey,
    );
    const pricingStarted = createDeferred();
    const finishPricing = createDeferred();
    const pricing = vi
      .spyOn(usagePricing, "createUsageCostResolver")
      .mockImplementation(async () => {
        pricingStarted.resolve();
        await finishPricing.promise;
        return () => undefined;
      });
    const reading = requestUsage({ key: usageScope.sessionKey }, "sessions.usage.timeseries");
    try {
      await withinTest(
        awaitGateBeforeSettlement(pricingStarted.promise, reading, "Usage never requested pricing"),
        signal,
      );
      const payload = historyPayload(await withinTest(chat("chat.history"), signal));
      expect(payload).toMatchObject({
        sessionId: "other-chat",
        messages: [expect.objectContaining({ role: "assistant" })],
      });
    } finally {
      finishPricing.resolve();
      pricing.mockRestore();
      expect((await reading)[0]).toBe(true);
    }
  });
});

it("fills the log limit after omitting empty previews and preserves timestamp ties", async () => {
  await withUsageState(async (state) => {
    const scope = sessionScope(state, "main", "agent:main:usage-log-order");
    const sessionId = "usage-log-order";
    const timestamp = Date.UTC(2026, 7, 7);
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: timestamp });
    await persistSessionTranscriptTurn(
      { ...scope, sessionId },
      {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: ["first", "second", "third", "   "].map((content, index) => {
          const now = timestamp + Number(index === 3);
          return { message: { role: "user", content, timestamp: now }, now };
        }),
      },
    );
    const [ok, payload] = await requestUsage(
      { key: scope.sessionKey, limit: 2 },
      "sessions.usage.logs",
    );
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ logs: [{ content: "second" }, { content: "third" }] });
  });
});

it("reads usage details for a tool result larger than 32 MiB", async () => {
  await withUsageState(async (state) => {
    const sessionId = "large-usage-detail";
    const scope = sessionScope(state, "main", `agent:main:${sessionId}`);
    const timestamp = Date.UTC(2026, 7, 7);
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: timestamp });
    await persistSessionTranscriptTurn(
      { ...scope, sessionId },
      {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [
          { message: usageMessage(20, timestamp, 0.25), now: timestamp },
          {
            message: {
              role: "toolResult",
              toolName: "fixture",
              content: "x".repeat(33 * 1024 * 1024),
              timestamp: timestamp + 1,
            },
            now: timestamp + 1,
          },
          {
            message: {
              role: "toolResult",
              toolName: "fixture",
              content: `${"x".repeat(3000)} ${INBOUND_CONTEXT_MARKER}\n\nVisible result`,
              timestamp: timestamp + 2,
            },
            now: timestamp + 2,
          },
        ],
      },
    );
    const [timeline, logs] = await Promise.all([
      requestUsage({ key: scope.sessionKey }, "sessions.usage.timeseries"),
      requestUsage({ key: scope.sessionKey }, "sessions.usage.logs"),
    ]);
    expect(timeline[0], JSON.stringify(timeline[2])).toBe(true);
    expect(timeline[1]).toMatchObject({ points: [{ totalTokens: 20, cumulativeCost: 0.25 }] });
    expect(logs[0], JSON.stringify(logs[2])).toBe(true);
    expect(logs[1]).toMatchObject({
      logs: [
        { tokens: 20, cost: 0.25 },
        { content: `[Tool: fixture]\n[Tool Result]\n${"x".repeat(1970)}…` },
        { content: "[Tool: fixture]\n[Tool Result]\nVisible result" },
      ],
    });
  });
});

it("preserves global session addition order across agents before overview pagination", async () => {
  await withUsageState(async (state) => {
    const config = getRuntimeConfig();
    const startMs = Date.UTC(2026, 8, 18);
    const sessions = [];
    for (const [index, cost] of [0.2, 0.1, 0.3].entries()) {
      const agentId = index === 1 ? "opus" : "main";
      const sessionId = `ordered-${index}`;
      const sessionFile = state.path(`${sessionId}.jsonl`);
      await fs.writeFile(
        sessionFile,
        `${JSON.stringify({
          type: "message",
          id: sessionId,
          parentId: null,
          message: usageMessage(1, startMs, cost),
        })}\n`,
      );
      sessions.push({
        key: sessionId,
        agentId,
        sessionId,
        sessionFile,
        channel: "same-channel",
        creatorKey: "same-creator",
        updatedAt: 30 - index * 10,
        instances: [{ sessionId, sessionFile }],
      });
    }
    for (const agentId of ["main", "opus"]) {
      await refreshCostUsageCacheForAgent({
        config,
        agentId,
        sessionFiles: sessions
          .filter((session) => session.agentId === agentId)
          .flatMap((session) => session.instances.map((instance) => instance.sessionFile)),
      });
    }
    const loaded = await loadUsageSessionSummaries({
      read: (load) => load(),
      entries: sessions,
      config,
      startMs,
      endMs: startMs + 86_400_000 - 1,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
    });
    const result = {
      ...buildUsageOverview({
        rows: sessions.map((session, index) =>
          Object.assign({}, session, { usage: loaded.summaries[index] ?? null }),
        ),
        options: { offset: 1 },
        dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
      }),
      cacheStatus: loaded.cacheStatus,
    };
    expect(result.cacheStatus?.status).toBe("fresh");
    const expectedCost = 0.6000000000000001;
    expect(result.totals.totalCost).toBe(expectedCost);
    expect(result.aggregates.byModel[0]?.totals.totalCost).toBe(expectedCost);
    expect(result.aggregates.byChannel[0]?.totals.totalCost).toBe(expectedCost);
    expect(result.aggregates.byCreator?.[0]?.totals.totalCost).toBe(expectedCost);
    expect(result.aggregates.costDaily?.[0]?.totalCost).toBe(expectedCost);
    expect(result.aggregates.daily[0]?.cost).toBe(expectedCost);
    expect(result.overview.tableTotals.cost).toBe(expectedCost);
    expect(result.sessions.map((session) => session.key)).toEqual(["ordered-1", "ordered-2"]);
    expect(result.overview).toMatchObject({ total: 3, offset: 1, limit: 50 });
  });
});

it("keeps same-key overview context reports with their selected agent", async () => {
  await withUsageState(async (state) => {
    const config = getRuntimeConfig();
    const timestamp = Date.now() - 60_000;
    const candidates: usageSessionSelection.UsageSessionSelection[] = [];
    const reports = [contextReport(timestamp, 1), contextReport(timestamp, 2)];
    for (const [index, agentId] of ["main", "opus"].entries()) {
      const sessionId = `${agentId}-global-context`;
      const scope = sessionScope(state, agentId, "global");
      await seedUsage(state, scope, sessionId, index + 1, timestamp, {
        systemPromptReport: reports[index],
      });
      await warmTarget(scope, sessionId);
      candidates.push(
        ...(await usageSessionSelection.selectUsageSessions({
          config,
          projection: await sessionRows.ready(),
          agentId,
          specificKey: null,
          groupingMode: "instance",
          startMs: 0,
          endMs: Date.now(),
        })),
      );
    }
    expect(candidates.map(({ agentId, key }) => [agentId, key])).toEqual([
      ["main", "global"],
      ["opus", "global"],
    ]);
    using _ = vi
      .spyOn(usageSessionSelection, "selectUsageSessions")
      .mockResolvedValueOnce(candidates);
    const result = await readUsage({
      agentScope: "all",
      range: "all",
      projection: "overview",
      includeContextWeight: true,
    });
    expect(result.sessions).toHaveLength(2);
    for (const [index, agentId] of ["main", "opus"].entries()) {
      expect(result.sessions.find((row) => row.agentId === agentId)).toMatchObject({
        key: "global",
        agentId,
        sessionId: `${agentId}-global-context`,
        hasContextWeight: true,
        contextWeight: reports[index],
      });
    }
  });
});

it("keeps prior cron runs attributed through guarded replacement and the real usage handler", async () => {
  await withUsageState(async (state) => {
    const config = getRuntimeConfig();
    const sessionKey = "agent:main:cron:usage-history";
    const scope = { agentId: "main", sessionKey };
    const sessionIds: string[] = [];
    const timestamp = Date.now() - 60_000;
    for (const tokens of [10, 20, 30]) {
      const cronSession = await prepareCronSession({
        cfg: config,
        ...scope,
        nowMs: timestamp,
        forceNew: true,
      });
      await createPersistCronSessionEntry({
        cronSession,
        agentSessionKey: sessionKey,
        workspaceDir: state.workspaceDir,
        persistSessionEntry: async ({ storePath, operation }) => {
          return await applySessionEntryOperation({ ...scope, storePath }, operation, {
            fallbackEntry: operation.next,
            replaceEntry: true,
          });
        },
      })();
      const sessionId = cronSession.sessionEntry.sessionId;
      sessionIds.push(sessionId);
      await writeUsage({ ...scope, sessionId }, state.workspaceDir, tokens, timestamp);
    }
    expect(loadSessionEntryReadOnly(scope)).toMatchObject({
      usageFamilyKey: sessionKey,
      usageFamilySessionIds: sessionIds,
      createdActor: { type: "system" },
    });
    await warmUsage(["main"]);
    for (const groupBy of ["instance", "family"]) {
      const result = await withoutSql(() => readUsage({ range: "all", agentId: "main", groupBy }));
      expect(result.totals.totalTokens).toBe(60);
      expect(result.totals.totalCost).toBeCloseTo(0.03);
      expect(result.sessions).toHaveLength(groupBy === "instance" ? 3 : 1);
      expect(result.sessions.every((row) => row.createdActor?.type === "system")).toBe(true);
      expect(result.aggregates.byCreator).toMatchObject([
        { actor: { type: "system" }, totals: { totalTokens: 60, totalCost: 0.03 } },
      ]);
    }
    const hydrate = vi.spyOn(transcriptEvents, "loadSessionTranscriptEvents");
    onTestFinished(() => hydrate.mockRestore());
    for (const method of ["sessions.usage.timeseries", "sessions.usage.logs"]) {
      const [ok, payload] = await withoutSql(() => requestUsage({ key: sessionKey }, method));
      expect(ok).toBe(true);
      expect(payload).toMatchObject(
        method === "sessions.usage.timeseries"
          ? { points: [expect.objectContaining({ totalTokens: 30 })] }
          : { logs: [expect.objectContaining({ role: "assistant", tokens: 30 })] },
      );
    }
    expect(hydrate).not.toHaveBeenCalled();
  });
});

it("filters current-instance turns by displayed day before sampling the timeline", async () => {
  await withUsageState(async (state) => {
    const key = "agent:main:midnight-usage";
    const scope = sessionScope(state, "main", key);
    const sessionId = "midnight-usage";
    const midnight = Date.parse("2026-05-13T18:15:00Z");
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: midnight });
    await persistSessionTranscriptTurn(
      { ...scope, sessionId },
      {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: Array.from({ length: 201 }, (_, index) => {
          const now = midnight + index - 5;
          const tokens = index === 4 ? 7 : 1 + (index % 2);
          return { message: usageMessage(tokens, now, tokens / 4), now };
        }),
      },
    );
    const calendar = {
      startDate: "2026-05-12",
      endDate: "2026-05-14",
      mode: "specific",
      timeZone: "Asia/Kathmandu",
    };
    for (const [selection, tokens, cost] of [
      [{}, 307, 76.75],
      [{ ...calendar, selectedDays: ["2026-05-13"] }, 13, 3.25],
      [{ ...calendar, selectedDays: ["2026-05-12", "2026-05-14"] }, 294, 73.5],
      [{ ...calendar, mode: "utc", selectedDays: ["2026-05-14"] }, 0, 0],
    ] as const) {
      const [ok, payload, error] = await requestUsage(
        { key, ...selection },
        "sessions.usage.timeseries",
      );
      expect(ok, JSON.stringify(error)).toBe(true);
      const { points } = payload as SessionUsageTimeSeries;
      expect(points.length).toBeLessThanOrEqual(200);
      expect(points.at(-1)?.cumulativeTokens ?? 0).toBe(tokens);
      expect(points.at(-1)?.cumulativeCost ?? 0).toBe(cost);
    }
  });
});

it("uses committed metadata for selected usage and families with an empty current window", async () => {
  await withUsageState(async (state) => {
    const key = "agent:main:usage-receipts";
    const scope = sessionScope(state, "main", key);
    const timestamp = Date.now() - 60_000;
    const firstId = "usage-receipts-first";
    await seedUsage(state, scope, firstId, 17, timestamp, { label: "Before rename" });
    await warmTarget(scope, firstId);
    const params = { range: "all", key };
    expect((await readUsage(params)).sessions).toMatchObject([
      { key, sessionId: firstId, label: "Before rename", usage: { totalTokens: 17 } },
    ]);

    const before = await readUsage(params);
    const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + 31_000);
    try {
      expect(await readUsage(params)).toEqual(before);
      expect(worker).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      worker.mockRestore();
    }

    await patchSessionEntryCore(scope, () => ({ label: "After rename" }));
    expect((await readUsage(params)).sessions).toMatchObject([
      { key, sessionId: firstId, label: "After rename", usage: { totalTokens: 17 } },
    ]);

    const currentId = "usage-receipts-current";
    await upsertSessionEntryCore(scope, {
      sessionId: currentId,
      updatedAt: timestamp + 1,
      label: "Replacement",
    });
    await warmTarget(scope, currentId);
    for (const selector of [{ key }, { agentId: "main" }]) {
      const result = await readUsage({ range: "all", groupBy: "family", ...selector });
      expect(result.sessions).toMatchObject([
        {
          key,
          sessionId: currentId,
          currentSessionId: currentId,
          label: "Replacement",
          includedSessionIds: [currentId, firstId],
          usage: { totalTokens: 17 },
        },
      ]);
      expect(result.totals.totalTokens).toBe(17);
    }
  });
});

it("keeps a rewound session's usage on its own window", async () => {
  await withUsageState(async (state) => {
    const key = "agent:main:usage-rewind";
    const scope = sessionScope(state, "main", key);
    const firstId = "usage-rewind-first";
    const timestamp = Date.now() - 60_000;
    await upsertSessionEntryCore(scope, { sessionId: firstId, updatedAt: timestamp });
    const target = { ...scope, sessionId: firstId };
    await appendTranscriptMessage(target, {
      eventId: "rewind-user",
      message: { role: "user", content: "first prompt" },
      now: timestamp - 1_000,
      parentId: null,
    });
    await appendTranscriptMessage(target, {
      eventId: "rewind-assistant",
      message: usageMessage(23, timestamp),
      now: timestamp,
      parentId: "rewind-user",
    });

    const rewound = await rewindSessionToMessage({ ...scope, entryId: "rewind-user" });
    assert(rewound.status === "created");
    const currentId = rewound.entry.sessionId;
    await warmUsage(["main"]);
    for (const projection of [{}, { projection: "overview" }]) {
      const result = await readUsage({
        range: "all",
        agentId: "main",
        groupBy: "family",
        ...projection,
      });
      expect(result.sessions).toMatchObject([
        {
          key,
          currentSessionId: currentId,
          includedSessionIds: [firstId],
          usage: { totalTokens: 23 },
        },
      ]);
      expect(currentId).toBe(firstId);
      expect(result.totals.totalTokens).toBe(23);
    }
  });
});

it("hydrates context metadata only for emitted usage rows while aggregating every match", async () => {
  await withUsageState(async (state) => {
    const ada = ensureProfileForEmail("ada@example.test");
    const bob = ensureProfileForEmail("bob@example.test");
    const timestamp = Date.now() - 60_000;
    const fixtures = ["main", "opus"].flatMap((agentId, agentIndex) =>
      Array.from({ length: agentId === "main" ? 8 : 51 }, (_, index) => {
        const ordinal = agentIndex * 8 + index;
        return {
          agentId,
          sessionId: `usage-page-${index}`,
          key: `agent:${agentId}:dashboard:usage-page-${index}`,
          label: ordinal === 0 ? undefined : `${agentId} usage ${index}`,
          updatedAt: timestamp + ordinal,
          tokens: agentIndex * 100 + index + 1,
          promptMarker: `usage-page-prompt-${agentId}-${index}:`,
          report: ordinal === 0 ? undefined : contextReport(timestamp + ordinal, ordinal),
        };
      }),
    );
    for (const fixture of fixtures) {
      const scope = {
        ...sessionScope(state, fixture.agentId, fixture.key),
        sessionId: fixture.sessionId,
      };
      await seedUsage(state, scope, fixture.sessionId, fixture.tokens, fixture.updatedAt, {
        label: fixture.label,
        createdActor: {
          type: "human",
          source: "profile",
          id: fixture.agentId === "main" ? ada.id : bob.id,
        },
        skillsSnapshot: { prompt: fixture.promptMarker + "x".repeat(65_536), skills: [] },
        systemPromptReport: fixture.report,
      });
      fixture.updatedAt = expectDefined(
        loadSessionEntryReadOnly({ ...scope, projection: "list" }),
        "persisted usage fixture",
      ).updatedAt;
    }
    await warmUsage(["main", "opus"]);
    const adaFixtures = fixtures.filter((fixture) => fixture.agentId === "main");
    const row = (index: number) => expectDefined(fixtures.at(index), `usage row ${index}`);
    const newest = row(-1);
    const adaNewest = expectDefined(adaFixtures.at(-1), "newest Ada usage row");
    const adaCreatorKey = JSON.stringify(["profile", ada.id]);
    const scenarios: Array<
      [typeof fixtures, boolean, { key?: string; creatorKey?: string; projection?: "overview" }?]
    > = [
      [[newest], false],
      [[newest], true],
      [[row(3)], true, { key: row(3).key }],
      [[row(0)], true, { key: row(0).key }],
      [[newest, row(-2)], false],
      [[adaNewest], false, { creatorKey: adaCreatorKey }],
      [[adaNewest], true, { creatorKey: adaCreatorKey }],
      [adaFixtures.toReversed(), true, { creatorKey: adaCreatorKey, projection: "overview" }],
    ];
    for (const [selected, includeContextWeight, filters = {}] of scenarios) {
      let payload: unknown;
      const transferredPrompts = new Set<string>();
      const transfers = [historyLane, sessionStoreLane].map(({ pool }) => {
        const run = pool.run.bind(pool);
        return vi.spyOn(pool, "run").mockImplementation(async (...args) => {
          const reply = await run(...args);
          const bytes = JSON.stringify(reply);
          for (const fixture of fixtures) {
            if (bytes.includes(fixture.promptMarker)) {
              transferredPrompts.add(fixture.promptMarker);
            }
          }
          return reply;
        });
      });
      try {
        payload = await readUsage({
          ...(filters.key ? {} : { agentScope: "all" }),
          range: "all",
          limit: selected.length,
          includeContextWeight,
          ...filters,
        });
      } finally {
        for (const transfer of transfers) {
          transfer.mockRestore();
        }
      }
      const matches = filters.key ? selected : filters.creatorKey ? adaFixtures : fixtures;
      expect(payload).toMatchObject({
        sessions: selected.map((fixture) => ({
          key: fixture.key,
          agentId: fixture.agentId,
          sessionId: fixture.sessionId,
          label: fixture.label,
          updatedAt: fixture.updatedAt,
          usage: { totalTokens: fixture.tokens, totalCost: 0.01 },
          hasContextWeight: Boolean(fixture.report),
          ...(includeContextWeight ? { contextWeight: fixture.report ?? null } : {}),
        })),
        totals: { totalTokens: matches.reduce((total, fixture) => total + fixture.tokens, 0) },
        aggregates: { sessionCount: matches.length },
      });
      if (!includeContextWeight) {
        expect(JSON.stringify(payload)).not.toContain('"contextWeight":');
      }
      const emittedPrompts = new Set(selected.map((fixture) => fixture.promptMarker));
      expect
        .soft(
          [...transferredPrompts].filter((marker) => !emittedPrompts.has(marker)),
          "large saved prompts outside the emitted usage page must not cross the worker boundary",
        )
        .toEqual([]);
    }
  });
});

it("keeps a recorded DeepSeek selection and inherited origins across usage and context replay", async () => {
  await withUsageState(async (state) => {
    const timestamp = Date.now() - 60_000;
    const sessionId = "usage-deepseek-profile";
    const scope = sessionScope(state, "main", `agent:main:${sessionId}`);
    const provider = "deepseek";
    const model = "deepseek-v4-pro";
    const profileId = "openclaw/deepseek-v4-pro";
    const report = buildSystemPromptReport({
      source: "run",
      generatedAt: timestamp,
      sessionId,
      sessionKey: scope.sessionKey,
      provider,
      model,
      modelProfile: resolveBuiltInModelProfile(
        { providerId: provider, canonicalModelId: model, runtime: "embedded", task: "chat" },
        { agent: profileId, defaults: "openclaw/base" },
      ),
      bootstrapMaxChars: 12_000,
      systemPrompt: "Private fixture instructions",
      injectedWorkspaceFiles: [],
      skillsPrompt: "",
      tools: [],
    });
    expect(report.modelProfile).toMatchObject({
      status: "resolved",
      profileId,
      selectionSource: "agent-explicit",
      ancestry: [{ profileId: "openclaw/base" }, { profileId }],
      origins: expect.arrayContaining([
        {
          field: "/behavior/chat/defaults/reasoning/level",
          profileId,
          kind: "profile",
          inherited: false,
        },
        ...["toolSearch/searchDefaultLimit", "codeMode/timeoutMs"].map((key) => ({
          field: `/openclaw.ai/embedded/chat/defaults/tools/${key}`,
          profileId: "openclaw/base",
          kind: "base",
          inherited: true,
        })),
      ]),
      truncated: false,
    });
    await upsertSessionEntryCore(scope, {
      sessionId,
      updatedAt: timestamp,
      modelProvider: provider,
      model,
      systemPromptReport: report,
    });
    await persistSessionTranscriptTurn(
      { ...scope, sessionId },
      {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [
          {
            message: { ...usageMessage(7, timestamp), api: "openai-completions", provider, model },
            now: timestamp,
          },
        ],
      },
    );
    const sessionEntry = expectDefined(loadSessionEntryReadOnly(scope), "saved run");
    expect(sessionEntry.systemPromptReport).toEqual(report);
    await warmTarget(scope, sessionId);
    for (const projection of [{}, { projection: "overview" }]) {
      const usage = await readUsage({
        agentId: "main",
        range: "all",
        includeContextWeight: true,
        ...projection,
      });
      expect(usage.sessions).toHaveLength(1);
      const [row] = usage.sessions;
      expect(row).toMatchObject({ sessionId, hasContextWeight: true });
      expect(row?.contextWeight).toEqual(report);
      expect(JSON.stringify(row?.contextWeight)).not.toMatch(
        /packIdentity|Private fixture instructions/u,
      );
      expect(usage.totals.totalTokens).toBe(7);
    }
    for (const body of ["/context detail", "/context json"]) {
      const result = await handleContextCommand(
        commandFixture(body, { ...scope, sessionEntry, provider, model: undefined }),
        true,
      );
      const text = expectDefined(result?.reply?.text, "saved context");
      expect(text).not.toMatch(/packIdentity|Private fixture instructions/u);
      if (body === "/context json") {
        expect(JSON.parse(text).report.modelProfile).toEqual(report.modelProfile);
      } else {
        expect(text).toContain(`Model profile (admitted): ${profileId} · agent-explicit`);
        expect(text).toContain(`reasoning/level ← ${profileId} (profile)`);
        expect(text).toContain("codeMode/timeoutMs ← openclaw/base (base, inherited)");
      }
    }
  });
});

it("bounds saved profile diagnostics in context hydration and usage replies", async () => {
  await withUsageState(async (state) => {
    type Report = NonNullable<SessionEntry["systemPromptReport"]>;
    const timestamp = Date.now() - 60_000;
    const normal = {
      status: "resolved" as const,
      profileId: "openclaw/openai-gpt-5",
      selectionSource: "class",
      ancestry: [{ profileId: "openclaw/base" }],
      origins: [
        {
          field: "/behavior/chat/prompt/instructions",
          profileId: "openclaw/gpt-5",
          kind: "profile" as const,
          inherited: true,
        },
      ],
      diagnostics: [{ profileId: "openclaw/base", reason: "mismatch:canonicalModelId" }],
      truncated: false,
    };
    const privateProfile = {
      ...normal,
      profileId: "openclaw/private-name",
      selectionSource: "private-selection",
      prompt: "private-prompt",
      ancestry: Array.from({ length: 40 }, () => ({
        profileId: "openclaw/private-name",
        packIdentity: "/private-pack",
      })),
      origins: Array.from({ length: 40 }, () => ({
        field: "/behavior/chat/prompt/sectionReplacements/private-name",
        profileId: "openclaw/private-name",
        kind: "profile" as const,
        inherited: true,
        packIdentity: "/private-pack",
      })),
      diagnostics: Array.from({ length: 40 }, () => ({
        profileId: "openclaw/private-name",
        reason: "private-reason".repeat(100),
      })),
    };
    const fixtures: Array<{ name: string; report: Report; expected?: Report["modelProfile"] }> = [
      {
        name: "normal",
        report: { ...contextReport(timestamp), modelProfile: normal },
        expected: normal,
      },
      {
        name: "private",
        report: { ...contextReport(timestamp), modelProfile: privateProfile },
        expected: {
          status: "resolved",
          profileId: "[redacted]",
          selectionSource: "[redacted]",
          ancestry: Array.from({ length: 32 }, () => ({ profileId: "[redacted]" })),
          origins: Array.from({ length: 32 }, () => ({
            field: "[redacted]",
            profileId: "[redacted]",
            kind: "profile" as const,
            inherited: true,
          })),
          diagnostics: Array.from({ length: 32 }, () => ({
            profileId: "[redacted]",
            reason: "[redacted]",
          })),
          truncated: true,
        },
      },
      {
        name: "invalid",
        report: {
          ...contextReport(timestamp),
          modelProfile: { ...privateProfile, ancestry: null } as unknown as Report["modelProfile"],
        },
      },
      {
        name: "estimate",
        report: { ...contextReport(timestamp), source: "estimate", modelProfile: privateProfile },
      },
      {
        name: "deferred",
        report: {
          ...contextReport(timestamp),
          modelProfile: {
            status: "native-deferred",
            prompt: "private-prompt",
          } as Report["modelProfile"],
        },
        expected: { status: "native-deferred" },
      },
      { name: "unattributed", report: contextReport(timestamp) },
    ];
    for (const fixture of fixtures) {
      const sessionId = `usage-profile-${fixture.name}`;
      await seedUsage(
        state,
        sessionScope(state, "main", `agent:main:${sessionId}`),
        sessionId,
        7,
        timestamp,
        { systemPromptReport: fixture.report },
      );
    }
    await warmUsage(["main"]);
    const selected = await usageSessionSelection.selectUsageSessions({
      config: getRuntimeConfig(),
      projection: await sessionRows.ready(),
      agentId: "main",
      specificKey: null,
      groupingMode: "instance",
      startMs: 0,
      endMs: Date.now(),
    });
    await usageSessionSelection.loadUsageSessionContext(selected);
    const check = (rows: Array<{ sessionId?: string; contextWeight?: Report | null }>) => {
      expect(rows).toHaveLength(fixtures.length);
      for (const fixture of fixtures) {
        const report = rows.find(
          (row) => row.sessionId === `usage-profile-${fixture.name}`,
        )?.contextWeight;
        expect(report).toEqual({ ...fixture.report, modelProfile: fixture.expected });
        expect(JSON.stringify(report)).not.toMatch(/private-|\/private\/|packIdentity/u);
      }
    };
    check(selected);
    for (const projection of [{}, { projection: "overview" }]) {
      const result = await readUsage({
        agentId: "main",
        range: "all",
        includeContextWeight: true,
        ...projection,
      });
      check(result.sessions);
      expect(result.totals.totalTokens).toBe(fixtures.length * 7);
      expect(result.sessions.every((row) => row.hasContextWeight)).toBe(true);
    }
  });
});

it("reads selected reports from the physical owner of shared-store sentinels and qualified rows", async () => {
  await withOpenClawTestState({ label: "usage-shared-context" }, async (state) => {
    const storePath = state.statePath("shared.sqlite");
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries: { main: {}, ops: {}, worker: {} },
        defaults: { sessionStore: { agentId: "ops" } },
      },
      session: { store: storePath },
      plugins: { enabled: false },
    });
    await captureRuntimeConfigAsyncReader()();
    openOpenClawAgentDatabase({ agentId: "main", path: storePath });
    for (const [agentId, key] of [
      ["ops", "global"],
      ["worker", "agent:worker:usage"],
    ] as const) {
      const contextWeight = contextReport(agentId === "ops" ? 10 : 20);
      replaceSessionEntrySync(
        { agentId, sessionKey: key, storePath },
        { sessionId: `${agentId}-usage`, updatedAt: 1, systemPromptReport: contextWeight },
      );
      const params = { range: "all", key, includeContextWeight: true };
      for (const requestedAgent of [undefined, agentId]) {
        const payload = await readUsage({ ...params, agentId: requestedAgent });
        expect(payload).toMatchObject({
          sessions: [{ key, agentId, hasContextWeight: true, contextWeight }],
        });
      }
    }
    await sessionRows.dispose();
  });
});

it.each([
  { owner: "opus", key: undefined },
  { owner: "opus", key: "global" },
  { owner: SYSTEM_AGENT_ID, key: `agent:${SYSTEM_AGENT_ID}:usage` },
])(
  "keeps independent same-id transcripts with $owner store key $key through the real usage handler",
  async ({ owner, key: opusKey }) => {
    await withUsageState(async (state) => {
      const sessionId = "shared-usage-session";
      const mainKey = "agent:main:telegram:dm";
      for (const agentId of ["main", owner]) {
        const key = agentId === "main" ? mainKey : opusKey;
        const scope = {
          agentId,
          sessionId,
          sessionKey: key ?? `agent:${agentId}:${sessionId}`,
          storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
        };
        if (key) {
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: Date.now(),
            displayName: `${agentId} generated chat`,
            ...(agentId === "main" ? {} : { label: `${agentId} chat` }),
          });
        }
        await persistSessionTranscriptTurn(scope, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [
            {
              message: { role: "user", content: `${agentId} turn`, timestamp: Date.now() },
              now: Date.now(),
            },
          ],
        });
      }

      const result = await readUsage({ agentScope: "all", range: "all", limit: 50 });
      expect(result.sessions).toHaveLength(2);
      expect(result.sessions.map(({ key, agentId, label }) => ({ key, agentId, label }))).toEqual(
        expect.arrayContaining([
          { key: mainKey, agentId: "main", label: "main generated chat" },
          {
            key: opusKey ?? `agent:${owner}:${sessionId}`,
            agentId: owner,
            label: opusKey ? `${owner} chat` : undefined,
          },
        ]),
      );
      if (opusKey) {
        const selected = expectDefined(
          result.sessions.find((session) => session.agentId === owner),
          "selected usage owner",
        );
        for (const method of ["sessions.usage.timeseries", "sessions.usage.logs"] as const) {
          for (const explicitOwner of owner === SYSTEM_AGENT_ID ? [false, true] : [true]) {
            const [detailOk, detailPayload, detailError] = await requestUsage(
              { key: selected.key, ...(explicitOwner ? { agentId: selected.agentId } : {}) },
              method,
            );
            if (owner === SYSTEM_AGENT_ID && explicitOwner) {
              expect(detailOk).toBe(false);
              expect(detailError).toMatchObject({ message: `Unknown agent id "${owner}"` });
            } else {
              expect.soft(detailOk, method).toBe(true);
              if (detailOk) {
                expect(detailPayload, method).toMatchObject(
                  method === "sessions.usage.logs"
                    ? { logs: [expect.objectContaining({ content: `${owner} turn` })] }
                    : { sessionId },
                );
              }
            }
          }
        }
      }
    });
  },
);

it.each(["direct owner", "compressed history", "compressed bomb history", "current JSONL"])(
  "keeps family usage with %s before the current SQLite transcript exists",
  async (mode) => {
    const directOwner = mode === "direct owner";
    const artifact = mode.startsWith("compressed");
    const currentArtifact = mode === "current JSONL";
    await withUsageState(async (state) => {
      const config = getRuntimeConfig();
      const mainKey = "agent:main:chat";
      const opusKey = "agent:opus:chat";
      const archiveManager = SessionManager.inMemory(state.workspaceDir);
      const firstId = artifact ? archiveManager.getSessionId() : "family-first";
      const directKey = `agent:main:subagent:${firstId}`;
      const secondId = "family-second";
      const currentId = currentArtifact ? archiveManager.getSessionId() : "family-current";
      const timestamp = Date.now();
      const mainScope = sessionScope(state, "main", mainKey);
      const opusScope = sessionScope(state, "opus", opusKey);
      const writeArtifact = async (tokens: number) => {
        const padding =
          mode === "compressed bomb history"
            ? ["x".repeat(2 * 1024 * 1024)]
            : artifact
              ? Array.from({ length: 24 }, (_, index) =>
                  realisticTranscriptText(64 * 1024, index + 1),
                )
              : [];
        for (const content of padding) {
          archiveManager.appendMessage({ role: "user", content, timestamp });
        }
        archiveManager.appendMessage(usageMessage(tokens, timestamp));
        const content = [archiveManager.getHeader(), ...archiveManager.getEntries()]
          .map((entry) => JSON.stringify(entry))
          .join("\n");
        const encoded = artifact
          ? encodeSessionArchiveContent(content)
          : { bytes: Buffer.from(content), suffix: "" };
        expect(encoded.suffix).toBe(artifact ? ".zst" : "");
        if (artifact) {
          expect(Buffer.byteLength(content)).toBeGreaterThan(encoded.bytes.length + 1024 * 1024);
        }
        const filePath = path.join(
          state.sessionsDir(),
          `${archiveManager.getSessionId()}.jsonl.reset.2026-08-01T00-00-00.000Z${encoded.suffix}`,
        );
        await fs.mkdir(state.sessionsDir(), { recursive: true });
        await fs.writeFile(filePath, encoded.bytes);
        return filePath;
      };
      for (const [scope, sessionId, tokens] of [
        [mainScope, firstId, 10],
        [mainScope, secondId, 20],
        [opusScope, firstId, 100],
      ] as const) {
        await upsertSessionEntryCore(scope, {
          sessionId,
          displayName: `${scope.agentId} chat`,
          updatedAt: timestamp,
        });
        if (artifact && scope.agentId === "main" && sessionId === firstId) {
          await writeArtifact(tokens);
          continue;
        }
        await writeUsage({ ...scope, sessionId }, state.workspaceDir, tokens, timestamp);
      }
      const current = await upsertSessionEntryCore(mainScope, {
        sessionId: currentId,
        updatedAt: timestamp + 1,
      });
      if (currentArtifact) {
        const artifactPath = await writeArtifact(40);
        const older = new Date(timestamp - 60_000);
        await fs.utimes(artifactPath, older, older);
      }
      if (directOwner) {
        await upsertSessionEntryCore(sessionScope(state, "main", directKey), {
          sessionId: firstId,
          label: "retained run",
          updatedAt: timestamp,
          archivedAt: timestamp,
        });
        await upsertSessionEntryCore(sessionScope(state, "main", "agent:main:retained-alias"), {
          sessionId: firstId,
          label: "newer alias",
          updatedAt: timestamp + 2,
        });
      }
      expect(current?.usageFamilySessionIds).toEqual([firstId, secondId, currentId]);
      expect(
        listSessionTranscriptInstances(mainScope)
          .map(({ sessionId }) => sessionId)
          .toSorted(),
      ).toEqual((artifact ? [secondId] : [firstId, secondId]).toSorted());

      for (const agentId of ["main", "opus"]) {
        const discovered = await discoverAllSessions({ agentId });
        if (currentArtifact && agentId === "main") {
          expect(discovered[0]?.sessionId).not.toBe(currentId);
        }
        for (const { sessionId, sessionFile } of discovered) {
          await loadSessionCostSummary({ agentId, sessionId, sessionFile, config });
        }
      }
      await warmTarget(mainScope, currentId);

      for (const specificKey of [undefined, mainKey]) {
        const result = await readUsage({
          ...(specificKey ? { key: specificKey } : { agentScope: "all" }),
          range: "all",
          groupBy: "family",
          limit: 50,
        });
        const mainTokens = currentArtifact && !specificKey ? 70 : directOwner ? 20 : 30;
        expect(result.sessions).toHaveLength(specificKey ? 1 : directOwner ? 3 : 2);
        expect(result.sessions.find(({ key }) => key === mainKey)).toMatchObject({
          key: mainKey,
          agentId: "main",
          label: "main chat",
          sessionId: currentId,
          scope: "family",
          includedSessionIds: directOwner ? [currentId, secondId] : [currentId, firstId, secondId],
          usage: { totalTokens: mainTokens },
        });
        if (!specificKey) {
          expect(result.sessions.find(({ key }) => key === opusKey)).toMatchObject({
            key: opusKey,
            agentId: "opus",
            sessionId: firstId,
            usage: { totalTokens: 100 },
          });
          if (directOwner) {
            expect(result.sessions.find(({ key }) => key === directKey)).toMatchObject({
              agentId: "main",
              sessionId: firstId,
              usage: { totalTokens: 10 },
            });
          }
        }
        expect(result.totals.totalTokens).toBe(
          specificKey ? mainTokens : currentArtifact ? 170 : 130,
        );
      }
    });
  },
);

it("reads usage ownership from matching rows regardless of unrelated store size", async () => {
  await withUsageState(async (state) => {
    const timestamp = Date.now() - 60_000;
    const key = "agent:main:usage-count";
    const scope = sessionScope(state, "main", key);
    await seedUsage(state, scope, "usage-count", 17, timestamp);
    await warmUsage(["main"]);
    const day = new Date(timestamp).toISOString().slice(0, 10);
    const monitor = createMainThreadStallMonitor();
    onTestFinished(() => monitor.stop());

    const selectedRows = () =>
      getSessionRowSelectionMetrics()
        .selections.filter(({ task }) => task === "sessions.usage")
        .reduce((count, { rows }) => count + rows, 0);
    const read = async () => {
      const before = selectedRows();
      const result = await runWithMainThreadTask("gateway:rpc:sessions.usage", () =>
        readUsage({
          agentId: "main",
          groupBy: "family",
          startDate: day,
          endDate: day,
          mode: "utc",
        }),
      );
      expect(result.sessions).toMatchObject([
        { key, sessionId: "usage-count", usage: { totalTokens: 17 } },
      ]);
      return selectedRows() - before;
    };

    expect(await read()).toBe(1);
    for (let index = 0; index < 512; index++) {
      const sessionId = `unrelated-${index}`;
      replaceSessionEntrySync(sessionScope(state, "main", `agent:main:${sessionId}`), {
        sessionId,
        updatedAt: 1,
      });
    }
    await patchSessionEntryCore(scope, () => ({ label: "Refreshed usage" }));
    expect(await read()).toBe(1);
  });
});
