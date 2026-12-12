import { expectDefined } from "@openclaw/normalization-core";
import { DEFAULT_WORKER_PENDING_BYTES } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { publishSessionCostUsageUpdated } from "../../infra/session-cost-usage-events.js";
import { compactUsageOverviewFamilies } from "../../infra/session-cost-usage-overview-load.js";
import { workerTaskPoolEntrypoints } from "../../infra/worker-task-pool-runtime.test-support.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type {
  PoolFixtureInput,
  PoolFixtureResult,
} from "../../infra/worker-task-pool.test-support.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  resolveIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { linkEmail, setDisplayName } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  discoverAllSessions: vi.fn(),
  loadSessionCostSummariesFromCache: vi.fn(),
}));

vi.mock("../../infra/session-cost-usage.js", async () => ({
  ...(await vi.importActual<typeof import("../../infra/session-cost-usage.js")>(
    "../../infra/session-cost-usage.js",
  )),
  discoverAllSessions: mocks.discoverAllSessions,
  loadSessionCostSummariesFromCache: mocks.loadSessionCostSummariesFromCache,
  loadSessionUsageOverviewFromCache: vi.fn(
    async (params: Parameters<typeof overviewFromSessionSummaries>[0]) =>
      (await import("./usage.test-support.js")).overviewFromSessionSummaries(
        params,
        mocks.loadSessionCostSummariesFromCache,
      ),
  ),
}));

import { loadSessionUsageOverviewFromCache } from "../../infra/session-cost-usage.js";
import {
  createUsageSessionStoreFixture,
  createUsageStorePaths,
  freshUsageBatch,
  invokeUsage,
  overviewFromSessionSummaries,
  usageClient,
  usageReply,
  usageRoleConfig,
  usageTotals,
  type UsageSessionStoreFixture,
} from "./usage.test-support.js";

let config: OpenClawConfig = {
  session: {},
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "main" } },
    entries: { main: {}, opus: {} },
  },
};

const baseParams = {
  startDate: "2026-02-01",
  endDate: "2026-02-02",
  limit: 10,
} as const;

function freshSummaries(sessions: unknown[], tokens = 10) {
  return freshUsageBatch(sessions.map(() => usageTotals(tokens, tokens / 1000)));
}

async function runSessionsUsage(
  params: Record<string, unknown>,
  runtimeConfig: OpenClawConfig = config,
  client?: GatewayClient,
  method: "sessions.usage" | "usage.cost" = "sessions.usage",
  rows: UsageSessionStoreFixture & { storePath?: string; agentId?: string } = { store: {} },
) {
  const [ok, payload, error] = usageReply(
    await invokeUsage(method, params, runtimeConfig, { rows, client }),
  );
  expect(ok, JSON.stringify(error)).toBe(method !== "usage.cost");
  return expectDefined(method === "usage.cost" ? error : payload, "usage result");
}

describe("sessions.usage result cache and owner attribution", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    vi.clearAllMocks();
    config = { ...config };
    mocks.discoverAllSessions.mockImplementation(async (params: { agentId?: string }) => [
      {
        sessionId: `session-${params.agentId ?? "unknown"}`,
        sessionFile: `/tmp/${params.agentId ?? "unknown"}.jsonl`,
        mtime: 100,
      },
    ]);
    mocks.loadSessionCostSummariesFromCache.mockImplementation(
      async ({ sessions }: { sessions: unknown[] }) => freshSummaries(sessions),
    );
  });

  afterEach(() => vi.useRealTimers().restoreAllMocks());

  it("reuses a detail snapshot when adding a sort and page offset", async () => {
    const query = fixture(
      [
        { sessionId: "recent", updatedAt: 200 },
        { sessionId: "heavy", updatedAt: 100 },
      ],
      { recent: 1, heavy: 9 },
    );

    expect((await query()).sessions.map(({ sessionId }) => sessionId)).toEqual(["recent"]);
    const page = await query({ sort: "tokens", sortDirection: "asc", offset: 1 });
    expect(page.sessions.map(({ sessionId }) => sessionId)).toEqual(["heavy"]);
    expect(page.totals.totalTokens).toBe(10);
    expect(page.overview?.total).toBe(2);
    expect(mocks.loadSessionCostSummariesFromCache).toHaveBeenCalledTimes(1);
  });

  it.each(["detail", "overview"] as const)(
    "%s usage follows invited membership and drops a revoked source",
    async (projectionKind) => {
      await withOpenClawTestState(
        { label: "usage-invited", prepareProfileCatalog: true },
        async (state) => {
          const owner = ensureProfileForEmail("usage-owner@invited.test");
          const member = ensureProfileForEmail("usage-member@invited.test");
          const outsider = ensureProfileForEmail("usage-outsider@invited.test");
          using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
          const runtimeConfig = usageRoleConfig(config, "invited");
          await state.writeConfig(runtimeConfig);
          const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
          const sessionIds = ["invited-shared", "invited-unshared"];
          const keys = sessionIds.map((id) => "agent:main:dashboard:" + id);
          for (const [index, sessionKey] of keys.entries()) {
            await replaceSessionEntry(
              { agentId: "main", env: state.env, sessionKey, storePath },
              ownedRow(sessionIds[index]!, 1_000 - index, owner.id, { visibility: "shared" }),
            );
          }
          mocks.discoverAllSessions.mockResolvedValue(
            sessionIds.map((sessionId, index) => ({
              sessionId,
              sessionFile: "sqlite:main:" + sessionId + ":" + storePath,
              mtime: 1_000 - index,
            })),
          );
          // The shared session answers in 10 ms; the unshared one in 1,000 ms.
          const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
          for (const [index, sessionId] of sessionIds.entries()) {
            db.prepare(
              "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, 1, 2000, 2000) ON CONFLICT (session_id) DO UPDATE SET transcript_updated_at = excluded.transcript_updated_at",
            ).run(sessionId, keys[index]!);
            db.prepare(
              "INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, 0, ?, 1000, 'assistant')",
            ).run(
              sessionId,
              JSON.stringify({
                type: "message",
                message: { role: "assistant", content: "x", durationMs: index ? 1_000 : 10 },
              }),
            );
          }
          mocks.loadSessionCostSummariesFromCache.mockImplementation(
            async ({ sessions }: { sessions: Array<{ sessionId: string }> }) =>
              freshUsageBatch(
                sessions.map((session) => {
                  const ms = session.sessionId === sessionIds[0] ? 10 : 1_000;
                  return {
                    ...usageTotals(session.sessionId === sessionIds[0] ? 11 : 23),
                    // The stored p95 differs from the transcript, so the result shows its source.
                    latency: { count: 1, avgMs: ms, p95Ms: 1, minMs: ms, maxMs: ms },
                  };
                }),
              ),
          );
          const projection = await createSessionRowProjection({
            cfg: runtimeConfig,
            getConfig: () => runtimeConfig,
          });
          const context = bindSessionRowProjection(
            { getRuntimeConfig: () => runtimeConfig },
            () => projection,
          );
          const clients = new Map(
            [member, outsider].map((profile) => [profile.id, usageClient(profile.id)]),
          );
          const list = async (profileId: string) => {
            const [ok, payload, error] = usageReply(
              await invokeUsage(
                "sessions.usage",
                {
                  range: "all",
                  agentId: "main",
                  ...(projectionKind === "overview" ? { projection: projectionKind } : {}),
                },
                runtimeConfig,
                { client: clients.get(profileId), context },
              ),
            );
            expect(ok, JSON.stringify(error)).toBe(true);
            const result = payload as SessionsUsageResult;
            // The overview sums the store's usage rows in SQL, which this fixture does not
            // write; its totals are the summed integration suite's. Both views show the rows
            // the membership allows.
            return {
              keys: result.sessions.map((session) => session.key),
              ...(projectionKind === "detail"
                ? { tokens: result.totals.totalTokens, p95: result.aggregates.latency?.p95Ms }
                : {}),
            };
          };
          const usage = (rows: string[], tokens: number, p95?: number) =>
            projectionKind === "detail" ? { keys: rows, tokens, p95 } : { keys: rows };
          try {
            const scope = { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env };
            await addSessionMember(scope, { identityId: member.id, addedBy: owner.id });
            // Detail reads the range p95 from the visible sessions' transcripts.
            expect(await list(member.id)).toEqual(usage([keys[0]!], 11, 10));
            expect(await list(outsider.id)).toEqual(usage([], 0));
            expect(await removeSessionMember(scope, member.id)).not.toBeNull();
            expect(await list(member.id)).toEqual(usage([], 0));
          } finally {
            projection.dispose();
          }
        },
      );
    },
  );

  it.each(["system", "none", "invited"] as const)(
    "keeps mixed durable and process-local usage within %s authority",
    async (cap) => {
      await withOpenClawTestState(
        { label: "usage-incognito", prepareProfileCatalog: true },
        async (state) => {
          const viewer = ensureProfileForEmail("usage-viewer@example.test");
          using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
          const runtimeConfig = usageRoleConfig(config, cap === "system" ? "none" : cap);
          await state.writeConfig(runtimeConfig);
          const key = "agent:main:dashboard:incognito-usage";
          const sessionId = "private-usage";
          const storePath = resolveIncognitoOpenClawAgentSqlitePath({
            agentId: "main",
            env: state.env,
          });
          await replaceSessionEntry(
            { agentId: "main", env: state.env, sessionKey: key, storePath },
            ownedRow(sessionId, 1_000, viewer.id, { incognito: true, label: "Private usage" }),
          );
          const durableKey = "agent:main:durable-usage";
          const durablePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
          await replaceSessionEntry(
            { agentId: "main", env: state.env, sessionKey: durableKey, storePath: durablePath },
            ownedRow("durable-usage", 999, viewer.id),
          );
          mocks.discoverAllSessions.mockResolvedValueOnce([
            { sessionId, sessionFile: `sqlite:main:${sessionId}:${storePath}`, mtime: 1_000 },
            {
              sessionId: "durable-usage",
              sessionFile: `sqlite:main:durable-usage:${durablePath}`,
              mtime: 999,
            },
          ]);
          mocks.loadSessionCostSummariesFromCache.mockImplementationOnce(
            async ({ sessions }: { sessions: Array<{ sessionId: string }> }) =>
              freshUsageBatch(
                sessions.map((session) => usageTotals(session.sessionId === sessionId ? 13 : 17)),
              ),
          );
          const projection = await createSessionRowProjection({
            cfg: runtimeConfig,
            getConfig: () => runtimeConfig,
          });
          try {
            const [ok, payload, error] = usageReply(
              await invokeUsage(
                "sessions.usage",
                { range: "all", agentId: "main" },
                runtimeConfig,
                {
                  client: usageClient(cap === "system" ? undefined : viewer.id),
                  context: bindSessionRowProjection(
                    { getRuntimeConfig: () => runtimeConfig },
                    () => projection,
                  ),
                },
              ),
            );
            expect(ok, JSON.stringify(error)).toBe(true);
            const result = payload as SessionsUsageResult;
            expect(result.sessions.map((session) => session.key)).toEqual(
              cap === "system" ? [key, durableKey] : [durableKey],
            );
            expect(result.totals.totalTokens).toBe(cap === "system" ? 30 : 17);
            if (cap === "system") {
              expect(result.sessions[0]).toMatchObject({
                label: "Private usage",
                usage: { totalTokens: 13 },
              });
            }
          } finally {
            projection.dispose();
          }
        },
      );
    },
  );

  it.each(["cold", "stale"])(
    "does not give a %s lower-cache snapshot the 30s freshness TTL",
    async (kind) => {
      mocks.loadSessionCostSummariesFromCache
        .mockResolvedValueOnce({
          summaries: [
            kind === "cold"
              ? null
              : { ...usageTotals(10, 0.01), computedAt: 100, staleSince: 200, refreshing: true },
          ],
          cacheStatus: {
            status: "refreshing",
            cachedFiles: kind === "cold" ? 0 : 1,
            pendingFiles: 1,
            staleFiles: 1,
          },
        })
        .mockResolvedValueOnce(freshSummaries([{}], 20));

      const partial: SessionsUsageResult = await runSessionsUsage(baseParams);
      const refreshed: SessionsUsageResult = await runSessionsUsage(baseParams);

      expect(partial.totals.totalTokens).toBe(kind === "cold" ? 0 : 10);
      if (kind === "cold") {
        expect(partial.sessions[0]).toMatchObject({ usage: null, computing: true });
      } else {
        expect(partial.sessions[0]?.usage).toMatchObject({
          computedAt: 100,
          staleSince: 200,
          refreshing: true,
        });
      }
      expect(refreshed.totals.totalTokens).toBe(20);
      expect(mocks.loadSessionCostSummariesFromCache).toHaveBeenCalledTimes(2);
    },
  );

  it("retains partial usage until the owner publishes complete totals", async () => {
    const query = fixture(
      [
        { sessionId: "known", updatedAt: 2, model: "Alpha" },
        { sessionId: "pending", updatedAt: 1, model: "Beta" },
      ],
      { known: 17, pending: 23 },
    );
    mocks.loadSessionCostSummariesFromCache.mockResolvedValueOnce({
      summaries: [usageTotals(17), null],
      cacheStatus: {
        status: "refreshing",
        cachedFiles: 1,
        pendingFiles: 1,
        staleFiles: 0,
      },
    });
    const partial = await query({ projection: "overview", limit: 2 });
    expect(partial.partial?.reason).toBe("summarizing");
    expect(partial.totals.totalTokens).toBe(17);
    expect(partial.sessions.map((row) => row.sessionId)).toEqual(["known", "pending"]);
    expect(partial.sessions[1]).toMatchObject({ usage: null, computing: true });

    publishSessionCostUsageUpdated("main");
    const complete = await query({ projection: "overview", limit: 2 });
    expect(complete.partial).toBeUndefined();
    expect(complete.totals.totalTokens).toBe(40);
    expect(complete.sessions.map((row) => row.usage?.totalTokens)).toEqual([17, 23]);
  });

  it("refreshes a fresh overview after its owner publishes new usage", async () => {
    const tokens = { first: 1, second: 2 };
    const query = fixture(
      [
        { sessionId: "first", updatedAt: 1 },
        { sessionId: "second", updatedAt: 2 },
      ],
      tokens,
    );
    expect((await query({ projection: "overview" })).totals.totalTokens).toBe(3);
    tokens.first = 100;
    publishSessionCostUsageUpdated("main");
    const updated = await query({ projection: "overview", sort: "tokens", sortDirection: "desc" });
    expect(updated.totals.totalTokens).toBe(102);
    expect(updated.sessions[0]).toMatchObject({ sessionId: "first", usage: { totalTokens: 100 } });
  });
});

function fixture(entries: SessionEntry[], tokens: Record<string, number>) {
  const rows = Object.fromEntries(entries.map((entry) => [`agent:main:${entry.sessionId}`, entry]));
  const storePathForAgent = createUsageStorePaths();
  const creatorConfig: OpenClawConfig = { agents: { entries: { main: {} } } };
  mocks.discoverAllSessions.mockResolvedValue(
    Object.keys(tokens).map((sessionId, index) => ({
      sessionId,
      sessionFile: `/tmp/${sessionId}.jsonl`,
      mtime: index + 1,
    })),
  );
  mocks.loadSessionCostSummariesFromCache.mockImplementation(
    async ({ sessions }: { sessions: Array<{ sessionId: string }> }) => {
      const summaries = sessions.map(({ sessionId }) => {
        const totalTokens = tokens[sessionId] ?? 0;
        const totals = usageTotals(totalTokens, totalTokens / 100);
        return {
          ...totals,
          firstActivity: Date.UTC(2026, 7, 1),
          dailyBreakdown: [
            { date: "2026-08-01", ...totals, tokens: totalTokens, cost: totals.totalCost },
          ],
        };
      });
      return freshUsageBatch(summaries);
    },
  );
  return (
    params: Record<string, unknown> = {},
    client: GatewayClient | null = null,
    runtimeConfig = creatorConfig,
  ): Promise<SessionsUsageResult> =>
    runSessionsUsage(
      { range: "all", agentId: "main", limit: 1, ...params },
      runtimeConfig,
      client ?? undefined,
      "sessions.usage",
      { store: rows, agentId: "main", storePath: storePathForAgent("main") },
    );
}

function channelRow(
  sessionId: string,
  updatedAt: number,
  id: string,
  channel?: string,
): SessionEntry {
  return {
    sessionId,
    updatedAt,
    createdActor: { type: "human", source: "channel", id },
    delivery: channel
      ? normalizeSessionDeliveryState({ context: { channel, to: "fixture", accountId: "one" } })
      : undefined,
  };
}

function ownedRow(
  sessionId: string,
  updatedAt: number,
  profileId: string,
  extra: Partial<SessionEntry> = {},
): SessionEntry {
  return {
    sessionId,
    updatedAt,
    createdActor: { type: "human", source: "profile", id: profileId },
    ...extra,
  };
}

describe("usage creator attribution", () => {
  beforeEach(() => vi.clearAllMocks());

  it("canonicalizes profile merges without conflating channel senders or mutable owners", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const ada = ensureProfileForEmail("ada@example.test");
      const former = ensureProfileForEmail("former@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const query = fixture(
        [
          ownedRow("ada", 6, ada.id, {
            owner: { actor: { type: "human", id: former.id } },
          }),
          ownedRow("former", 5, former.id),
          channelRow("discord", 4, ada.id, "discord"),
          channelRow("telegram", 3, ada.id, "telegram"),
          channelRow("unqualified", 2, ada.id),
          { sessionId: "system", updatedAt: 2, createdActor: { type: "system" } },
        ],
        { ada: 10, former: 20, discord: 30, telegram: 40, system: 50, orphan: 60, unqualified: 5 },
      );
      const before = await query({ limit: 20 });
      expect(before.aggregates.byCreator).toHaveLength(6);
      linkEmail("former@example.test", ada.id);
      setDisplayName(ada.id, "Ada merged");
      const after = await query({ limit: 20 });
      expect(after.aggregates.byCreator).toHaveLength(5);
      const merged = expectDefined(
        after.aggregates.byCreator?.find((creator) => creator.actor?.label === "Ada merged"),
        "merged creator",
      );
      expect(merged).toMatchObject({ sessionCount: 2, totals: { totalTokens: 30 } });
      expect(after.aggregates.byCreator?.find((creator) => !creator.actor)).toMatchObject({
        totals: { totalTokens: 65 },
      });
      const selected = await query({ limit: 20, creatorKey: merged.key });
      expect(selected).toMatchObject({
        sessions: [{ sessionId: "ada" }, { sessionId: "former" }],
        totals: { totalTokens: 30 },
      });
      expect(new Set(after.creatorOptions?.map(({ key }) => key)).size).toBe(5);
    });
  });

  it("never exposes hidden creators or counts their spend through the selector", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const ada = ensureProfileForEmail("ada@example.test");
      const bob = ensureProfileForEmail("bob@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const query = fixture(
        [
          ownedRow("ada", 1, ada.id, { visibility: "shared", model: "Alpha" }),
          ownedRow("bob", 2, bob.id, { visibility: "shared", model: "Alpha" }),
        ],
        { ada: 10, bob: 20 },
      );
      const all = await query();
      const hidden = expectDefined(
        all.creatorOptions?.find((creator) => creator.actor?.id === bob.id),
        "Bob creator",
      );
      const client = usageClient(ada.id);
      const roleConfig = usageRoleConfig({ agents: { entries: { main: {} } } });
      for (const [profileId, expectedKeys, tokens] of [
        [undefined, ["agent:main:bob", "agent:main:ada"], 30],
        [ada.id, ["agent:main:ada"], 10],
        [bob.id, ["agent:main:bob"], 20],
      ] as const) {
        const viewer = usageClient(profileId);
        const overview = { projection: "overview", query: "model:Alpha" };
        const result = await query(overview, viewer, roleConfig);
        expect(await query(overview, viewer, roleConfig)).toEqual(result);
        expect(result.sessions.map(({ key }) => key)).toEqual(expectedKeys);
        expect(result.totals.totalTokens).toBe(tokens);
      }
      expect(mocks.loadSessionCostSummariesFromCache).toHaveBeenCalledTimes(4);
      expect(await runSessionsUsage(baseParams, roleConfig, client, "usage.cost")).toMatchObject({
        code: "FORBIDDEN",
        message: expect.stringContaining("sessions hidden by your operator role"),
      });
      const restricted = await query({}, client, roleConfig);
      expect(restricted).toMatchObject({
        creatorOptions: [{ actor: { id: ada.id } }],
        totals: { totalTokens: 10 },
      });
      const blocked = await query({ creatorKey: hidden.key }, client, roleConfig);
      expect(blocked).toMatchObject({ sessions: [], totals: { totalTokens: 0 } });
      expect(blocked.creatorOptions).toEqual(restricted.creatorOptions);
    });
  });
});

it("returns complete overview family usage while other reports occupy worker input capacity", async () => {
  // The detail regression's reservation; one descriptor per instance would not fit.
  const backgroundBytes = 265_155_910;
  const storePath =
    "/tmp/synthetic-usage-admission/retained-team-shaped-session-cost-usage-fixture/agents/opus/agent/openclaw-agent.sqlite";
  const families = [
    { key: "agent:opus:capacity-first", prefix: "capacity-first", count: 6001, tokens: 7 },
    { key: "agent:opus:capacity-second", prefix: "capacity-second", count: 6000, tokens: 11 },
  ];
  mocks.discoverAllSessions.mockResolvedValue(
    families.flatMap(({ prefix, count }) =>
      Array.from({ length: count }, (_, index) => ({
        sessionId: `${prefix}-${index}`,
        sessionFile: `sqlite:opus:${prefix}-${index}:${storePath}`,
        mtime: 1000,
      })),
    ),
  );
  const rows = createUsageSessionStoreFixture(
    Object.fromEntries(
      families.map(({ key, prefix, count }) => [
        key,
        {
          sessionId: `${prefix}-0`,
          updatedAt: 1000,
          usageFamilyKey: key,
          usageFamilySessionIds: Array.from({ length: count }, (_, index) => `${prefix}-${index}`),
        },
      ]),
    ),
    families.map(({ key }) => [key, "opus"] as const),
  );
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl: resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker),
    maxWorkers: 2,
    idleTimeoutMs: 0,
  });
  const release = createDeferred();
  const background = Promise.allSettled([
    pool.run(
      async () => {
        await release.promise;
        return { label: "background usage reports" };
      },
      { inputBytes: backgroundBytes },
    ),
  ]);
  vi.mocked(loadSessionUsageOverviewFromCache).mockImplementationOnce(async (params) => {
    const descriptors = params.families.map((family) =>
      family.map(({ sessionId, sessionFile }) => ({ sessionId, sessionFile })),
    );
    expect(2 * JSON.stringify({ families: descriptors }).length).toBeGreaterThan(
      DEFAULT_WORKER_PENDING_BYTES - backgroundBytes,
    );
    await pool.run(
      { label: "family overview report" },
      { inputBytes: 2 * JSON.stringify(compactUsageOverviewFamilies(params.families)).length },
    );
    return overviewFromSessionSummaries(params, async ({ sessions }) =>
      freshUsageBatch(
        sessions.map(({ sessionId }) =>
          usageTotals(sessionId?.startsWith("capacity-first-") ? 7 : 11),
        ),
      ),
    );
  });
  try {
    const result = (await runSessionsUsage(
      { ...baseParams, agentId: "opus", groupBy: "family", projection: "overview" },
      config,
      undefined,
      "sessions.usage",
      rows,
    )) as SessionsUsageResult;
    expect(result.partial).toBeUndefined();
    expect(result.totals.totalTokens).toBe(6001 * 7 + 6000 * 11);
    expect(
      Object.fromEntries(result.sessions.map((row) => [row.key, row.usage?.totalTokens])),
    ).toEqual({ "agent:opus:capacity-first": 6001 * 7, "agent:opus:capacity-second": 6000 * 11 });
  } finally {
    mocks.discoverAllSessions.mockReset();
    release.resolve();
    await background;
    await pool.close();
  }
});
