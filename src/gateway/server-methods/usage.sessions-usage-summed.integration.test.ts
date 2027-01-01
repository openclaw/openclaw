import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import {
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { refreshCostUsageCacheForAgent as refreshUsage } from "../../infra/session-cost-usage-aggregation.js";
import { publishSessionCostUsageUpdated } from "../../infra/session-cost-usage-events.js";
import { USAGE_COST_ROLLUP_VERSION } from "../../infra/session-cost-usage-rollup-codec.js";
import * as usageWorkerRuntime from "../../infra/session-cost-usage-worker-runtime.js";
import * as sessionCostUsage from "../../infra/session-cost-usage.js";
import { discoverAllSessions, loadSessionCostSummary } from "../../infra/session-cost-usage.js";
import type { CostUsageSummary } from "../../infra/session-cost-usage.types.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { createUsageAggregateAccumulator as createMainUsageAggregateAccumulator } from "../../shared/usage-aggregates-main.test-support.js";
import { createUsageAggregateAccumulator } from "../../shared/usage-aggregates.js";
import type { SessionsUsageResult, UsageCreatorModel } from "../../shared/usage-types.js";
import {
  openOpenClawAgentDatabase,
  resolveIncognitoOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { bumpGatewayAccessRevision } from "../gateway-access-revision.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import { createProfileSessionEntryFilter } from "../session-sharing-read.js";
import * as sessionUtilsList from "../session-utils-list.js";
import type { GatewayClient } from "./types.js";
import * as usageOverviewSql from "./usage-overview-sql.js";
import * as usageResultCache from "./usage-result-cache.js";
import * as usageSessionSelection from "./usage-session-selection.js";
import {
  contextReport,
  invokeUsage,
  usageClient,
  usageMessage,
  usageReply,
  usageRoleConfig,
  usageTotals,
  writeUsage,
} from "./usage.test-support.js";

let sessionRows: ReturnType<typeof createResidentSessionRowReader>;

beforeEach(() => {
  const reader = createResidentSessionRowReader();
  sessionRows = reader;
  onTestFinished(() => reader.dispose());
});

function dashboardScope(sessionId: string, storePath: string) {
  return { agentId: "main", sessionKey: `agent:main:dashboard:${sessionId}`, sessionId, storePath };
}

function spyOnUncachedUsage() {
  return vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
}

async function readUsage(
  params: Record<string, unknown>,
  client?: GatewayClient,
  config = getRuntimeConfig(),
) {
  const projection = await sessionRows.ready();
  const [ok, payload, error] = usageReply(
    await invokeUsage("sessions.usage", params, config, {
      context: bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => config }),
        () => projection,
      ),
      ...(client ? { client } : {}),
    }),
  );
  expect(ok, JSON.stringify({ params, error })).toBe(true);
  return payload as SessionsUsageResult;
}

const settled = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "number" ? Math.round(item * 1e9) / 1e9 : item,
    ),
  );

async function seedSharedUsage(state: {
  sessionsDir(agentId: string): string;
  workspaceDir: string;
}) {
  const viewer = ensureProfileForEmail("viewer@usage.test");
  const owner = ensureProfileForEmail("owner@usage.test");
  const agentId = "main";
  const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
  const scope = (sessionId: string) => ({
    agentId,
    sessionId,
    sessionKey: `agent:main:dashboard:${sessionId}`,
    storePath,
  });
  const first = scope("shared");
  const second = scope("owned");
  const now = Date.now() - 60_000;
  for (const [target, creator, tokens] of [
    [first, owner.id, 17],
    [second, viewer.id, 23],
  ] as const) {
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      updatedAt: now,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: creator },
    });
    await writeUsage(target, state.workspaceDir, tokens, now);
  }
  return { viewer, owner, agentId, scope, first, second, now };
}

it.each([0, 1, 2, 3, 4])(
  "preserves ordinary Usage rows and JSON accounting across measured quarters %s",
  async (scenario) => {
    const start = Date.UTC(2026, 11, 30, 12);
    const missing = { provider: "cloud", model: undefined, tokens: 20 };
    const literal = { provider: "cloud", model: "unknown", tokens: 80 };
    const local = { provider: "local", model: "Atlas", tokens: 90 };
    const cases = [
      { name: "single", sources: [[missing, literal]] },
      { name: "two", sources: [[missing], [literal]] },
      { name: "dominant", sources: [[literal, missing, local]] },
      { name: "stored", sources: [[missing, literal]], stored: "unknown" },
      { name: "reversed", sources: [[literal], [missing]] },
    ];
    const { name, sources, stored } = cases[scenario]!;
    await withOpenClawTestState({ label: "usage-ordinary-" + name }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const config = await captureRuntimeConfigAsyncReader()();
      const store = path.join(state.sessionsDir("main"), "sessions.json");
      for (const [index, entries] of sources.entries()) {
        const target = dashboardScope(name + "-" + index, store);
        await upsertSessionEntryCore(target, {
          sessionId: target.sessionId,
          updatedAt: start - index,
          model: stored,
        });
        await persistSessionTranscriptTurn(target, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: entries.map(({ provider, model, tokens }, i) => {
            const now = start + i * 900_000;
            const message = { ...usageMessage(tokens, now), provider };
            if (model === undefined) {
              Reflect.deleteProperty(message, "model");
            } else {
              message.model = model;
            }
            return { message, now };
          }),
        });
      }
      await refreshUsage({ agentId: "main", config, waitForRefresh: true });
      const params = {
        agentId: "main",
        startDate: "2026-12-30",
        endDate: "2026-12-30",
        mode: "utc",
      };
      const view = await readUsage({ ...params, projection: "overview" }, undefined, config);
      const { sessions, totals, aggregates } = await readUsage(
        { ...params, includeContextWeight: true },
        undefined,
        config,
      );
      for (const rows of [view.sessions, sessions]) {
        const main = createMainUsageAggregateAccumulator();
        const branch = createUsageAggregateAccumulator();
        for (const row of rows) {
          main.add(row);
          branch.add(row);
        }
        const expected = main.finish();
        const actual = branch.finish();
        expect(
          settled({
            sessions: rows,
            totals: branch.totals,
            aggregates: actual,
            daily: actual.costDaily ?? [],
          }),
        ).toEqual(
          settled({
            sessions: rows,
            totals: main.totals,
            aggregates: expected,
            daily: expected.costDaily ?? [],
          }),
        );
      }
      expect(sessions).toHaveLength(sources.length);
      expect(view.sessions).toHaveLength(sources.length);
      const expectedModel =
        name === "dominant" || name === "stored" || name === "two" ? "unknown" : undefined;
      const firstLabel = name === "dominant" || name === "two" ? "unknown" : undefined;
      expect(view.sessions[0]?.modelProvider).toBe("cloud");
      expect(sessions[0]?.modelProvider).toBe("cloud");
      expect(view.sessions[0]?.model).toBe(name === "reversed" ? undefined : "unknown");
      expect(sessions[0]?.model).toBe(expectedModel);
      expect(aggregates.byModel[0]?.model).toBe(firstLabel);
      expect(aggregates.modelDaily?.[0]?.model).toBe(firstLabel);
      const reference: unknown = JSON.parse(
        await fs.readFile(
          new URL("./usage-attribution-main.fixture.json", import.meta.url),
          "utf8",
        ),
      );
      if (!Array.isArray(reference)) {
        throw new Error("Invalid main Usage comparison fixture");
      }
      const expected: unknown = reference[scenario];
      if (!isRecord(expected) || !Array.isArray(expected.rows) || !isRecord(expected.json)) {
        throw new Error("Invalid main Usage comparison fixture");
      }
      const mainRow: unknown = expected.rows[0];
      const mainSessions: unknown = expected.json.sessions;
      if (!isRecord(mainRow) || !Array.isArray(mainSessions) || !isRecord(mainSessions[0])) {
        throw new Error("Invalid main Usage comparison fixture");
      }
      if (scenario === 2) {
        expect(mainRow).toMatchObject({ modelProvider: "local", model: "Atlas" });
        expect(view.sessions[0]).toMatchObject({ modelProvider: "cloud", model: "unknown" });
        Object.assign(mainRow, { modelProvider: "cloud", model: "unknown" });
      }
      if (scenario === 3) {
        expect(mainSessions[0]).not.toHaveProperty("modelProvider");
        expect(sessions[0]?.modelProvider).toBe("cloud");
        Object.assign(mainSessions[0], { modelProvider: "cloud" });
      }
      const comparable = {
        name,
        rows: view.sessions,
        viewAggregates: view.aggregates,
        json: {
          sessions,
          totals,
          aggregates,
          daily: aggregates.costDaily ?? [],
        },
      };
      expect(
        JSON.parse(
          JSON.stringify(comparable, (key, value: unknown) =>
            ["updatedAt", "computedAt", "sessionFile"].includes(key)
              ? undefined
              : typeof value === "number"
                ? Math.round(value * 1e9) / 1e9
                : value,
          ),
        ),
      ).toEqual(expected);
    });
  },
);

const rowTokens = (result: SessionsUsageResult) =>
  result.sessions.reduce((sum, row) => sum + (row.usage?.totalTokens ?? 0), 0);

it.for([
  { projection: "activity", change: "remove" },
  { projection: "activity", change: "grant" },
  { projection: "overview", change: "none" },
  { projection: "overview", change: "remove" },
  { projection: "overview", change: "grant" },
  { projection: "detail", change: "none" },
  { projection: "detail", change: "remove" },
  { projection: "detail", change: "grant" },
] as const)(
  "checks $projection access once at admission when access changes ($change) during the read",
  async ({ projection, change }) => {
    await withOpenClawTestState(
      { label: "usage-publication", prepareProfileCatalog: true },
      async (state) => {
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
        const config = await captureRuntimeConfigAsyncReader()();
        const { viewer, owner, agentId, first, second } = await seedSharedUsage(state);
        if (change !== "grant") {
          await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
        }
        await refreshUsage({ config, agentId, waitForRefresh: true });
        const ownerProjection = await sessionRows.ready();
        const context = bindSessionRowProjection(
          createDirectChatContext({ getRuntimeConfig: () => config }),
          () => ownerProjection,
        );
        let reads = 0;
        const completeRead = async () => {
          reads += 1;
          if (change === "grant") {
            await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
          } else if (change === "remove") {
            await removeSessionMember(first, viewer.id, undefined, first.sessionId);
            bumpGatewayAccessRevision();
          }
        };
        using observers = new DisposableStack();
        if (projection !== "detail") {
          const load = usageOverviewSql.loadUsageOverviewSqlAgents;
          observers.use(
            vi
              .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
              .mockImplementation(async (params) => {
                const result = await load(params);
                expect(result).toBeDefined();
                await completeRead();
                return result;
              }),
          );
        } else {
          const load = sessionCostUsage.loadSessionCostSummariesFromCache;
          observers.use(
            vi
              .spyOn(sessionCostUsage, "loadSessionCostSummariesFromCache")
              .mockImplementation(async (params) => {
                const result = await load(params);
                await completeRead();
                return result;
              }),
          );
        }
        try {
          const params = {
            agentId,
            range: "all",
            ...(projection !== "detail" ? { projection } : {}),
            ...(projection === "activity"
              ? { creatorKey: JSON.stringify(["profile", owner.id]) }
              : {}),
          };
          const read = async () =>
            usageReply(
              await invokeUsage("sessions.usage", params, config, {
                context,
                client: usageClient(viewer.id),
              }),
            );
          const [ok, payload, error] = await read();
          expect(ok, JSON.stringify(error)).toBe(true);
          expect(reads).toBe(1);
          if (projection === "activity") {
            const visible = [{ totals: { totalTokens: 17 } }];
            expect(payload).toMatchObject({
              aggregates: { byCreator: change === "grant" ? [] : visible },
            });
            observers.dispose();
            const [nextOk, nextReport] = await read();
            expect(nextOk).toBe(true);
            expect(nextReport).toMatchObject({
              aggregates: { byCreator: change === "grant" ? visible : [] },
            });
            return;
          }
          const result = payload as SessionsUsageResult;
          const admitted =
            change === "grant" || (change === "remove" && projection === "detail")
              ? [second.sessionKey]
              : [first.sessionKey, second.sessionKey];
          expect(result.sessions.map((row) => row.key).toSorted()).toEqual(admitted.toSorted());
          expect(result.totals.totalTokens).toBe(admitted.length === 1 ? 23 : 40);
          expect(result.totals.totalTokens).toBe(rowTokens(result));
          expect(result.aggregates.sessionCount).toBe(admitted.length);
          if (projection === "overview") {
            expect(result.overview).toMatchObject({
              total: admitted.length,
              unfilteredSessionCount: admitted.length,
            });
          }
        } finally {
          await sessionRows.dispose();
        }
      },
    );
  },
);

it.for(["owner", "invited viewer"] as const)(
  "answers the %s overview when sessions are created and access changes during every read",
  async (who) => {
    await withOpenClawTestState(
      { label: "usage-admission", prepareProfileCatalog: true },
      async (state) => {
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
        const config = await captureRuntimeConfigAsyncReader()();
        const { viewer, owner, agentId, scope, first, now } = await seedSharedUsage(state);
        await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
        await refreshUsage({ config, agentId, waitForRefresh: true });
        const projection = await sessionRows.ready();
        const context = bindSessionRowProjection(
          createDirectChatContext({ getRuntimeConfig: () => config }),
          () => projection,
        );
        let reads = 0;
        const load = usageOverviewSql.loadUsageOverviewSqlAgents;
        using observers = new DisposableStack();
        observers.use(
          vi
            .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
            .mockImplementation(async (params) => {
              const result = await load(params);
              reads += 1;
              const created = scope(`created-${reads}`);
              await upsertSessionEntryCore(created, {
                sessionId: created.sessionId,
                updatedAt: now,
                createdActor: { type: "human", source: "profile", id: owner.id },
              });
              bumpGatewayAccessRevision();
              return result;
            }),
        );
        try {
          const [ok, payload, error] = usageReply(
            await invokeUsage(
              "sessions.usage",
              { agentId, range: "all", projection: "overview" },
              config,
              {
                context,
                client: who === "owner" ? usageClient() : usageClient(viewer.id),
              },
            ),
          );
          expect(ok, JSON.stringify(error)).toBe(true);
          expect(reads).toBe(1);
          const result = payload as SessionsUsageResult;
          expect(result.totals.totalTokens).toBe(40);
          expect(result.totals.totalTokens).toBe(rowTokens(result));
          expect(result.sessions).toHaveLength(2);
        } finally {
          await sessionRows.dispose();
        }
      },
    );
  },
);

it.for(["owner", "invited viewer"] as const)(
  "reuses the %s overview after a store retry and session creation, and reloads visible changes",
  async (who) => {
    await withOpenClawTestState(
      { label: "usage-snapshot-reuse", prepareProfileCatalog: true },
      async (state) => {
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
        const config = await captureRuntimeConfigAsyncReader()();
        const { viewer, owner, agentId, scope, first, now } = await seedSharedUsage(state);
        await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
        await refreshUsage({ config, agentId, waitForRefresh: true });
        const projection = await sessionRows.ready();
        const context = bindSessionRowProjection(
          createDirectChatContext({ getRuntimeConfig: () => config }),
          () => projection,
        );
        const client = who === "owner" ? usageClient() : usageClient(viewer.id);
        using observers = new DisposableStack();
        const run = usageWorkerRuntime.runUsageCostWorker;
        const worker = observers.adopt(vi.spyOn(usageWorkerRuntime, "runUsageCostWorker"), (spy) =>
          spy.mockRestore(),
        );
        worker.mockImplementationOnce((...args) => {
          sessionChanges.emit({ all: true, scope: { agentId, topology: true } });
          return run(...args);
        });
        const overviewReads = () =>
          worker.mock.calls.filter(([, operation]) => operation.kind === "overview-sql").length;
        const read = async () => {
          const [ok, payload, error] = usageReply(
            await invokeUsage(
              "sessions.usage",
              { agentId, range: "all", projection: "overview" },
              config,
              { context, client },
            ),
          );
          expect(ok, JSON.stringify(error)).toBe(true);
          return payload as SessionsUsageResult;
        };
        try {
          const initial = await read();
          expect(initial.totals.totalTokens).toBe(40);
          expect(initial.comparisonRevision).toEqual(expect.any(String));
          const loaded = overviewReads();
          expect(loaded).toBe(2);
          for (let index = 0; index < 3; index += 1) {
            const created = scope(`created-${index}`);
            await upsertSessionEntryCore(created, {
              sessionId: created.sessionId,
              updatedAt: now,
              createdActor: { type: "human", source: "profile", id: owner.id },
            });
            bumpGatewayAccessRevision();
          }
          const reused = await read();
          expect(reused.totals.totalTokens).toBe(40);
          expect(overviewReads()).toBe(loaded);
          expect(reused.comparisonRevision).toBe(initial.comparisonRevision);
          publishSessionCostUsageUpdated("opus");
          expect((await read()).comparisonRevision).toBe(initial.comparisonRevision);
          const other = {
            agentId: "opus",
            sessionKey: "agent:opus:dashboard:other",
            sessionId: "other",
            storePath: path.join(state.sessionsDir("opus"), "sessions.json"),
          };
          await upsertSessionEntryCore(other, { sessionId: other.sessionId, updatedAt: now });
          await writeUsage(other, state.workspaceDir, 21, now);
          expect((await read()).comparisonRevision).toBe(initial.comparisonRevision);
          expect(overviewReads()).toBe(loaded);
          publishSessionCostUsageUpdated(agentId);
          const refreshed = await read();
          expect(refreshed.comparisonRevision).not.toBe(initial.comparisonRevision);
          const afterRefresh = overviewReads();
          expect(afterRefresh).toBe(loaded + 1);
          await drainGlobalSingletonLifecycleState("restart");
          observers.defer((await prepareUserProfileCatalog()).release);
          expect((await read()).totals.totalTokens).toBe(40);
          expect(overviewReads()).toBe(afterRefresh + 1);
          await removeSessionMember(first, viewer.id, undefined, first.sessionId);
          const changed = await read();
          expect(overviewReads()).toBe(afterRefresh + 2);
          expect(changed.totals.totalTokens).toBe(who === "owner" ? 40 : 23);
          expect(changed.totals.totalTokens).toBe(rowTokens(changed));
        } finally {
          await sessionRows.dispose();
        }
      },
    );
  },
);

it("reloads a keyed read after any session is created, since a new exact key can take it over", async () => {
  await withOpenClawTestState(
    { label: "usage-keyed-reload", prepareProfileCatalog: true },
    async (state) => {
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
      const config = await captureRuntimeConfigAsyncReader()();
      const { owner, agentId, scope, first, now } = await seedSharedUsage(state);
      await refreshUsage({ config, agentId, waitForRefresh: true });
      const projection = await sessionRows.ready();
      const context = bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => config }),
        () => projection,
      );
      using observers = new DisposableStack();
      const select = observers.adopt(
        vi.spyOn(usageSessionSelection, "selectUsageSessions"),
        (spy) => spy.mockRestore(),
      );
      const read = async () => {
        const [ok, payload, error] = usageReply(
          await invokeUsage(
            "sessions.usage",
            { agentId, key: first.sessionKey, range: "all" },
            config,
            { context, client: usageClient() },
          ),
        );
        expect(ok, JSON.stringify(error)).toBe(true);
        return payload as SessionsUsageResult;
      };
      try {
        expect((await read()).totals.totalTokens).toBe(17);
        expect((await read()).totals.totalTokens).toBe(17);
        const loaded = select.mock.calls.length;
        const created = scope("created");
        await upsertSessionEntryCore(created, {
          sessionId: created.sessionId,
          updatedAt: now,
          createdActor: { type: "human", source: "profile", id: owner.id },
        });
        expect((await read()).totals.totalTokens).toBe(17);
        expect(select.mock.calls.length).toBe(loaded + 1);
      } finally {
        await sessionRows.dispose();
      }
    },
  );
});

async function rebuildUsageSummaries(config: ReturnType<typeof getRuntimeConfig>) {
  const { db } = openOpenClawAgentDatabase({ agentId: "main" });
  db.exec(`UPDATE session_usage_sources SET rollup_facts = replace(rollup_facts, '"version":${USAGE_COST_ROLLUP_VERSION},', '"version":12,');
        UPDATE cache_entries SET value_json = replace(value_json, '{"version":${USAGE_COST_ROLLUP_VERSION},', '{"version":12,') WHERE scope = 'session-cost-usage-rollup-v3';`);
  await refreshUsage({ agentId: "main", config, waitForRefresh: true });
  return db;
}

it("does not reuse a comparison revision across an append before the SQL snapshot", async () => {
  await withOpenClawTestState({ label: "usage-revision-append" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const target = dashboardScope(
      "intervening-write",
      path.join(state.sessionsDir("main"), "sessions.json"),
    );
    const now = Math.floor(Date.now() / 900_000) * 900_000 - 899_000;
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
    await writeUsage(target, state.workspaceDir, 100, now);
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const query = { agentId: "main", range: "7d", projection: "overview" };
    const before = await readUsage(query, undefined, config);
    expect(before.totals.totalTokens).toBe(100);
    expect(before.comparisonRevision).toEqual(expect.any(String));
    const readSql = usageOverviewSql.loadUsageOverviewSqlAgents;
    using load = vi
      .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
      .mockImplementationOnce(async (params) => {
        await writeUsage(target, state.workspaceDir, 20, now + 10);
        return readSql(params);
      });
    const pair = { provider: "fixture", model: "usage-model" };
    const scoped = await readUsage({ ...query, creatorModel: pair }, undefined, config);
    expect(load).toHaveBeenCalledOnce();
    expect(scoped.totals.totalTokens).toBe(120);
    expect(scoped.overview?.creatorModelUsage?.rows).toEqual([{ key: '["unknown"]', tokens: 120 }]);
    expect(scoped.comparisonRevision).not.toBe(before.comparisonRevision);
  });
});

it.each(["separate", "same", "tie", "repeated"] as const)(
  "keeps the dominant measured session group while comparing exact recorded models (%s)",
  async (scenario) => {
    const rebuild = scenario !== "separate";
    const tied = scenario === "tie";
    const repeated = scenario === "repeated";
    const merged = scenario === "same" || tied;
    const displayedModel = tied ? undefined : "unknown";
    await withOpenClawTestState({ label: "usage-measured-model" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const config = await captureRuntimeConfigAsyncReader()();
      const target = dashboardScope(
        "measured-model",
        path.join(state.sessionsDir("main"), "sessions.json"),
      );
      const start = Math.floor(Date.now() / 900_000) * 900_000 - 3_600_000 + 10_000;
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: start });
      const entries = [
        ["cloud", tied ? undefined : "unknown", 80],
        ["cloud", tied || repeated ? "unknown" : undefined, 20],
        ["local", "Atlas", tied ? 100 : 90],
      ] as const;
      await persistSessionTranscriptTurn(target, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: entries.map(([provider, model, tokens], index) => {
          const now = start + (tied && index === 2 ? 900_000 : index * (merged ? 1_000 : 900_000));
          const message = {
            ...usageMessage(tokens, now, tied && index === 2 ? 0.02 : 0.01),
            provider,
          };
          if (model === undefined) {
            Reflect.deleteProperty(message, "model");
          } else {
            message.model = model;
          }
          return { message, now };
        }),
      });
      await refreshUsage({ agentId: "main", config, waitForRefresh: true });
      const params = { agentId: "main", range: "7d" };
      if (rebuild) {
        const db = await rebuildUsageSummaries(config);
        expect(
          db
            .prepare(
              "SELECT count(DISTINCT quarter_time) AS quarters, count(*) AS models FROM session_usage_models",
            )
            .get(),
        ).toMatchObject({ quarters: tied ? 2 : repeated ? 3 : 1, models: merged ? 2 : 3 });
      }
      const detail = await readUsage(params, undefined, config);
      expect(detail.sessions).toMatchObject([
        {
          modelProvider: "cloud",
          model: displayedModel,
          usage: {
            totalTokens: tied ? 200 : 190,
            modelUsage: [
              { provider: "cloud", model: displayedModel, count: 2, totals: { totalTokens: 100 } },
              {
                provider: "local",
                model: "Atlas",
                count: 1,
                totals: { totalTokens: tied ? 100 : 90 },
              },
            ],
          },
        },
      ]);
      const overview = { ...params, projection: "overview" };
      const baseline = await readUsage(overview, undefined, config);
      expect(baseline.comparisonRevision).toEqual(expect.any(String));
      const sorted = await readUsage(
        { ...overview, sort: "tokens", offset: 50 },
        undefined,
        config,
      );
      expect(sorted.comparisonRevision).toBe(baseline.comparisonRevision);
      using detailReads = vi.spyOn(sessionCostUsage, "loadSessionCostSummariesFromCache");
      if (repeated) {
        const selectedDays = [
          ...new Set(
            entries.map((_, index) => new Date(start + index * 900_000).toISOString().slice(0, 10)),
          ),
        ];
        const selected = await readUsage(
          {
            ...overview,
            query: "provider:cloud",
            selectedDays,
            creatorModel: { provider: "cloud", model: "unknown" },
          },
          undefined,
          config,
        );
        expect(selected.overview?.creatorModelUsage?.rows).toEqual([
          { key: '["unknown"]', tokens: 100 },
        ]);
        expect(JSON.stringify(selected)).not.toContain("singleCallGroups");
        expect(JSON.stringify(selected)).not.toContain("uncertainModels");
      }
      for (const query of [undefined, "provider:cloud"]) {
        const ordinary = await readUsage({ ...overview, query }, undefined, config);
        if (scenario === "separate") {
          const atlas = {
            provider: "local",
            model: "Atlas",
            count: 1,
            totals: usageTotals(90, 0.01),
          };
          expect(ordinary.sessions[0]?.usage?.modelUsage).toEqual([
            atlas,
            { provider: "cloud", model: "unknown", count: 1, totals: usageTotals(80, 0.01) },
            { provider: "cloud", count: 1, totals: usageTotals(20, 0.01) },
          ]);
          expect(detail.sessions[0]?.usage?.modelUsage).toEqual([
            { provider: "cloud", model: "unknown", count: 2, totals: usageTotals(100, 0.02) },
            atlas,
          ]);
        } else {
          expect(ordinary.sessions[0]?.usage?.modelUsage).toEqual(
            detail.sessions[0]?.usage?.modelUsage,
          );
        }
        expect(ordinary.aggregates.byModel).toEqual(detail.aggregates.byModel);
        expect(ordinary.aggregates.modelDaily).toEqual(detail.aggregates.modelDaily);
        expect(ordinary.sessions).toMatchObject([
          {
            modelProvider: "cloud",
            model: displayedModel,
            usage: { totalTokens: tied ? 200 : 190 },
          },
        ]);
      }
      expect(detailReads).not.toHaveBeenCalled();
      for (const query of [undefined, "provider:cloud"]) {
        for (const [provider, model, tokens] of entries) {
          const report = await readUsage(
            { ...overview, query, creatorModel: { provider, model: model ?? null } },
            undefined,
            config,
          );
          expect(report.totals.totalTokens).toBe(tied ? 200 : 190);
          expect(report.overview?.creatorModelUsage?.rows).toEqual([
            { key: '["unknown"]', tokens: repeated && provider === "cloud" ? 100 : tokens },
          ]);
        }
      }
      expect(detailReads).toHaveBeenCalledTimes(merged ? 4 : 0);
      for (const [request] of detailReads.mock.calls) {
        expect(request).toMatchObject({
          verifyCreatorModel: { provider: "cloud" },
          requestRefresh: false,
        });
      }
      await refreshUsage({ agentId: "main", config, waitForRefresh: true, publish: true });
      expect((await readUsage(overview, undefined, config)).comparisonRevision).not.toBe(
        baseline.comparisonRevision,
      );
    });
  },
);

it.each([false, true, "native", "file", "large"] as const)(
  "keeps provider totals across complementary sessions in SQL and detail (scenario: %s)",
  async (scenario) => {
    const reverse = scenario === true;
    await withOpenClawTestState({ label: "usage-two-sessions" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const config = await captureRuntimeConfigAsyncReader()();
      const store = path.join(state.sessionsDir("main"), "sessions.json");
      const start = Math.floor(Date.now() / 900_000) * 900_000 - 899_000;
      for (const modelOnly of reverse ? [true, false] : [false, true]) {
        const now = start + (modelOnly !== reverse ? 1000 : 0);
        const target = dashboardScope(modelOnly ? "model-only" : "provider-only", store);
        await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
        const message = {
          ...usageMessage(modelOnly ? 80 : 20, now),
          provider: "unknown",
          model: "unknown",
        };
        Reflect.deleteProperty(message, modelOnly ? "provider" : "model");
        await persistSessionTranscriptTurn(target, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [{ message, now }],
        });
      }
      await refreshUsage({ agentId: "main", config, waitForRefresh: true });
      const request = { agentId: "main", range: "7d" };
      const overview = await readUsage({ ...request, projection: "overview" }, undefined, config);
      const detail = await readUsage({ ...request, includeContextWeight: true }, undefined, config);
      expect(overview.totals.totalTokens).toBe(100);
      expect(detail.sessions).toHaveLength(2);
      expect(detail.aggregates.byProvider).toMatchObject([
        { provider: "unknown", count: 2, totals: { totalTokens: 100 } },
      ]);
      const expectRecordedProvider = (report: SessionsUsageResult) => {
        expect(
          report.aggregates.byProvider.find((row) => row.provider === "unknown"),
        ).toMatchObject({
          provider: "unknown",
          count: 2,
          totals: { totalTokens: 100, totalCost: 0.02 },
        });
      };
      expectRecordedProvider(detail);
      expectRecordedProvider(overview);
      expect(overview.aggregates.byProvider).toEqual(detail.aggregates.byProvider);
      if (reverse) {
        const day = {
          date: new Date(start).toISOString().slice(0, 10),
          tokens: 100,
          cost: 0.02,
          count: 2,
        };
        const group = { count: 2, totals: usageTotals(100, 0.02) };
        expect(overview.aggregates.byModel).toEqual([{ ...group, model: "unknown" }]);
        expect(detail.aggregates.byModel).toEqual([{ ...group, provider: "unknown" }]);
        expect(overview.aggregates.modelDaily).toEqual([{ ...day, model: "unknown" }]);
        expect(detail.aggregates.modelDaily).toEqual([{ ...day, provider: "unknown" }]);
      } else {
        expect(overview.aggregates.byModel).toEqual(detail.aggregates.byModel);
        expect(overview.aggregates.modelDaily).toEqual(detail.aggregates.modelDaily);
      }
      if (scenario === "large") {
        const large = dashboardScope("long-history", store);
        await upsertSessionEntryCore(large, { sessionId: large.sessionId, updatedAt: start });
        await writeUsage(large, state.workspaceDir, 1, start);
        await refreshUsage({ agentId: "main", config, waitForRefresh: true });
        const { db } = openOpenClawAgentDatabase({ agentId: "main" });
        for (const table of ["session_usage_quarters", "session_usage_models"]) {
          const columns = db
            .prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid")
            .all(table)
            .map(({ name }) => {
              if (typeof name !== "string") {
                throw new Error("Missing usage column");
              }
              return name === "quarter_time" ? "u.quarter_time - n.i * 900000" : "u." + name;
            });
          db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<39999)
          INSERT INTO ${table} SELECT ${columns.join(",")} FROM ${table} u CROSS JOIN n
          WHERE source_id = (SELECT source_id FROM session_usage_sources WHERE session_id='long-history')`);
        }
        const all = await readUsage(
          { agentId: "main", projection: "overview", range: "all" },
          undefined,
          config,
        );
        expect(all.totals.totalTokens).toBe(40100);
        expect(all.partial).toBeUndefined();
        expectRecordedProvider(all);
        return;
      }
      if (scenario === "file") {
        const archive = path.join(
          state.sessionsDir("main"),
          "past.jsonl.deleted.2026-01-01T00-00-00.000Z",
        );
        await fs.mkdir(state.sessionsDir("main"), { recursive: true });
        await fs.writeFile(
          archive,
          JSON.stringify({
            type: "message",
            timestamp: new Date(start).toISOString(),
            message: usageMessage(7, start),
          }) + "\n",
        );
        await refreshUsage({ agentId: "main", config, waitForRefresh: true });
        await fs.rename(archive, path.join(state.workspaceDir, "moved-archive"));
        using uncached = spyOnUncachedUsage();
        const stored = await readUsage({ ...request, projection: "overview" }, undefined, config);
        expect(stored.totals.totalTokens).toBe(107);
        expectRecordedProvider(stored);
        expect(stored.totals.totalCost).toBeCloseTo(0.03);
        const readComparison = (filters: Record<string, unknown> = {}) =>
          readUsage(
            {
              ...request,
              projection: "overview",
              creatorModel: { provider: "fixture", model: "usage-model" },
              ...filters,
            },
            undefined,
            config,
          );
        const archiveOnly = await readComparison();
        expect(archiveOnly.overview?.creatorModelUsage?.rows).toEqual([
          { key: '["unknown"]', tokens: 7 },
        ]);
        expect(archiveOnly.totals.totalTokens).toBe(107);
        expect(
          (await readComparison({ creatorKey: '["unknown"]' })).overview?.creatorModelUsage?.rows,
        ).toEqual([]);
        expect(
          (
            await readComparison({
              mode: "utc",
              selectedDays: [new Date(start).toISOString().slice(0, 10)],
            })
          ).overview?.creatorModelUsage?.rows,
        ).toEqual([]);
        const { db } = openOpenClawAgentDatabase({ agentId: "main" });
        db.exec("UPDATE session_usage_models SET model='unknown',calls=2 WHERE provider='fixture'");
        const uncertain = await readComparison({
          creatorModel: { provider: "fixture", model: null },
        });
        expect(uncertain.totals.totalTokens).toBe(107);
        expect(uncertain.overview?.creatorModelUsage).toBeUndefined();
        uncached.mockRestore();
        return;
      }
      if (scenario === "native") {
        const native = dashboardScope("native", store);
        const now = start + 2000;
        await upsertSessionEntryCore(native, { sessionId: native.sessionId, updatedAt: now });
        await writeUsage(native, state.workspaceDir, 30, now);
        const { db } = openOpenClawAgentDatabase({ agentId: "main" });
        expect(
          db
            .prepare(
              "SELECT rollup_facts, applied_seq > 0 AS applied FROM session_usage_sources WHERE session_id = 'native'",
            )
            .get(),
        ).toMatchObject({ rollup_facts: null, applied: 1 });
        const updated = await readUsage({ ...request, projection: "overview" }, undefined, config);
        expect(updated.totals.totalTokens).toBe(130);
        expectRecordedProvider(updated);
        expect(updated.partial).toBeUndefined();
        expect(updated.totals.totalCost).toBeCloseTo(0.03);
        return;
      }
      const removed = dashboardScope("provider-only", store);
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath: store,
        target: { canonicalKey: removed.sessionKey, storeKeys: [removed.sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
      const retained = await readUsage({ ...request, projection: "overview" }, undefined, config);
      expect(retained.sessions.map((row) => row.key)).toEqual(["agent:main:dashboard:model-only"]);
      expect(retained.totals.totalTokens).toBe(100);
      expect(retained.aggregates.byModel[0]?.totals.totalTokens).toBe(100);
      expectRecordedProvider(retained);
    });
  },
);

it("keeps single-call name evidence when older calls in the same group need replay", async () => {
  await withOpenClawTestState({ label: "usage-confirmed-name" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const target = dashboardScope(
      "confirmed-name",
      path.join(state.sessionsDir("main"), "sessions.json"),
    );
    const now = Math.floor(Date.now() / 900_000) * 900_000 - 1_799_000;
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
    const literal = (n: number, timestamp: number) => ({
      ...usageMessage(n, timestamp),
      provider: "unknown",
      model: "unknown",
    });
    const older = literal(20, now + 10);
    Reflect.deleteProperty(older, "model");
    await persistSessionTranscriptTurn(target, {
      cwd: state.workspaceDir,
      updateMode: "none",
      messages: [literal(80, now), older, literal(7, now + 900_000)].map((message) => ({
        message,
        now: message.timestamp,
      })),
    });
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const db = await rebuildUsageSummaries(config);
    db.exec(
      "UPDATE session_usage_sources SET rollup_facts = json_set(rollup_facts, '$.checkpoint.size', 16777217) WHERE session_id = 'confirmed-name'",
    );
    const params = { agentId: "main", range: "7d", mode: "utc" };
    for (const projection of ["overview", undefined]) {
      for (const query of ["model:unknown provider:unknown", "has:model has:provider"]) {
        const report = await readUsage({ ...params, projection, query }, undefined, config);
        expect(report.sessions.map((row) => row.key)).toEqual([target.sessionKey]);
        expect(report.totals.totalTokens).toBe(107);
        expect(report.overview?.filterOptionCounts?.model).toEqual({ unknown: 1 });
        expect(report.overview?.filterOptionCounts?.provider).toEqual({ unknown: 1 });
        expect(report.sessions[0]?.usage).not.toHaveProperty("confirmedUnknownNames");
        expect(report.partial).toBeUndefined();
      }
    }
    const split = await readUsage(
      {
        ...params,
        projection: "overview",
        query: "model:unknown",
        creatorModel: { model: "unknown" },
      },
      undefined,
      config,
    );
    expect(split.totals.totalTokens).toBe(107);
    expect(split.partial?.reason).toBe("replay-budget");
  });
});

it("keeps confirmed exports complete when only filter names exceed the replay budget", async () => {
  await withOpenClawTestState({ label: "usage-option-budget" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const target = dashboardScope(
      "option-budget",
      path.join(state.sessionsDir("main"), "sessions.json"),
    );
    const now = Math.floor(Date.now() / 900_000) * 900_000 - 899_000;
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
    const known = { ...usageMessage(7, now), model: "Atlas", provider: "cloud" };
    const providerOnly = { ...usageMessage(80, now + 10), provider: "unknown" };
    const modelOnly = { ...usageMessage(20, now + 20), model: "unknown" };
    Reflect.deleteProperty(providerOnly, "model");
    Reflect.deleteProperty(modelOnly, "provider");
    await persistSessionTranscriptTurn(target, {
      cwd: state.workspaceDir,
      updateMode: "none",
      messages: [known, providerOnly, modelOnly].map((message) => ({
        message,
        now: message.timestamp,
      })),
    });
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const db = await rebuildUsageSummaries(config);
    db.exec(
      "UPDATE session_usage_sources SET rollup_facts = json_set(rollup_facts, '$.checkpoint.size', 16777217) WHERE session_id = 'option-budget'",
    );
    const params = { agentId: "main", range: "7d", mode: "utc" };
    for (const projection of ["overview", undefined]) {
      for (const [axis, name] of [
        ["model", "Atlas"],
        ["provider", "cloud"],
      ] as const) {
        for (const query of ["has:" + axis, axis + ":" + name + " " + axis + ":unknown"]) {
          const result = await readUsage({ ...params, projection, query }, undefined, config);
          expect(result.sessions.map((row) => row.key)).toEqual([target.sessionKey]);
          expect(result.totals.totalTokens).toBe(107);
          expect(result.partial, query).toBeUndefined();
          expect(result.cacheStatus?.status).toBe("fresh");
          expect(result.overview?.filterOptions[axis]).toEqual([name]);
          expect(result.overview?.queryWarnings.join(" ")).toContain("filter");
        }
        const unresolved = await readUsage(
          { ...params, projection, query: "has:" + axis + " " + axis + ":unknown" },
          undefined,
          config,
        );
        expect(unresolved.partial?.reason).toBe("replay-budget");
        expect(unresolved.cacheStatus?.status).toBe("partial");
      }
    }
  });
});

it("keeps both recorded search terms in detail exports before grouping complementary names", async () => {
  await withOpenClawTestState({ label: "usage-complementary" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const target = dashboardScope(
      "complementary",
      path.join(state.sessionsDir("main"), "sessions.json"),
    );
    const now = Math.floor(Date.now() / 900_000) * 900_000 - 899_000;
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
    const providerOnly = { ...usageMessage(80, now), provider: "unknown" };
    const modelOnly = { ...usageMessage(20, now + 10), model: "unknown" };
    Reflect.deleteProperty(providerOnly, "model");
    Reflect.deleteProperty(modelOnly, "provider");
    await persistSessionTranscriptTurn(target, {
      cwd: state.workspaceDir,
      updateMode: "none",
      messages: [
        { message: providerOnly, now },
        { message: modelOnly, now: now + 10 },
      ],
    });
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const db = await rebuildUsageSummaries(config);

    for (const filters of [
      { query: "model:unknown" },
      { query: "provider:unknown" },
      {
        query: "model:unknown provider:unknown",
        groupBy: "family",
        mode: "utc",
        selectedDays: [new Date(now).toISOString().slice(0, 10)],
      },
    ]) {
      const params = { agentId: "main", range: "7d", ...filters };
      const overview = await readUsage({ ...params, projection: "overview" }, undefined, config);
      const detail = await readUsage(params, undefined, config);
      expect(overview.sessions.map((row) => row.key)).toEqual([target.sessionKey]);
      expect(
        detail.sessions.map((row) => row.key),
        filters.query,
      ).toEqual([target.sessionKey]);
      expect(detail.totals.totalTokens).toBe(100);
      expect(detail.aggregates.byModel).toEqual(overview.aggregates.byModel);
      expect(detail.aggregates.byProvider).toEqual(overview.aggregates.byProvider);
      expect(detail.aggregates.modelDaily).toEqual(overview.aggregates.modelDaily);
      expect(detail.sessions[0]?.usage?.modelUsage).toEqual(
        overview.sessions[0]?.usage?.modelUsage,
      );
      expect(detail.sessions[0]?.usage?.modelUsage).toHaveLength(1);
    }
    const query = { agentId: "main", range: "7d", mode: "utc", query: "model:unknown" };
    const selectedDays = [new Date(now - 86_400_000).toISOString().slice(0, 10)];
    const calendar = await readUsage(
      { ...query, selectedDays, projection: "overview" },
      undefined,
      config,
    );
    expect(calendar.totals.totalTokens).toBe(0);
    expect(calendar.aggregates.costDaily?.map((row) => row.totalTokens)).toEqual([100]);
    db.exec(
      "UPDATE session_usage_sources SET rollup_facts = json_set(rollup_facts, '$.checkpoint.size', 16777217) WHERE session_id = 'complementary'",
    );
    using _ = spyOnUncachedUsage();
    for (const projection of ["overview", undefined]) {
      for (const scope of [
        { selectedHours: [(new Date(now).getUTCHours() + 1) % 24] },
        { selectedDays, selectedSessions: ["agent:main:dashboard:elsewhere"] },
        { query: "model:unknown agent:elsewhere" },
      ]) {
        const excluded = await readUsage({ ...query, ...scope, projection }, undefined, config);
        expect(excluded.sessions).toEqual([]);
        expect(excluded.partial, JSON.stringify(scope)).toBeUndefined();
      }
      const included = await readUsage({ ...query, projection }, undefined, config);
      expect(included.partial?.reason).toBe("replay-budget");
    }
  });
});

it("keeps one released model row per JSONL quarter and verifies exact names for comparison", async () => {
  await withOpenClawTestState({ label: "usage-jsonl-quarter" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const base = Math.floor(Date.now() / 900_000) * 900_000 - 899_000;
    const file = path.join(state.sessionsDir("main"), "cloud.jsonl");
    using _ = spyOnUncachedUsage();
    await fs.mkdir(state.sessionsDir("main"), { recursive: true });
    const literal = { ...usageMessage(80, base), provider: "cloud", model: "unknown" };
    const missing = { ...usageMessage(20, base + 1000), provider: "cloud" };
    Reflect.deleteProperty(missing, "model");
    await fs.writeFile(
      file,
      [literal, missing]
        .map((message) =>
          JSON.stringify({
            type: "message",
            timestamp: new Date(message.timestamp).toISOString(),
            message,
          }),
        )
        .join("\n") + "\n",
    );
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    expect(
      db
        .prepare(
          "SELECT provider,model,calls,total_tokens FROM session_usage_models WHERE provider='cloud'",
        )
        .all(),
    ).toEqual([{ provider: "cloud", model: "unknown", calls: 2, total_tokens: 100 }]);
    for (const [model, tokens] of [
      ["unknown", 80],
      [null, 20],
    ] as const) {
      const selected = await readUsage(
        {
          agentId: "main",
          range: "7d",
          projection: "overview",
          creatorModel: { provider: "cloud", model },
        },
        undefined,
        config,
      );
      expect(selected.totals.totalTokens).toBe(100);
      expect(selected.overview?.creatorModelUsage?.rows).toEqual([{ key: '["unknown"]', tokens }]);
    }
    const readCloud = () =>
      readUsage(
        {
          agentId: "main",
          range: "7d",
          projection: "overview",
          creatorModel: { provider: "cloud" },
        },
        undefined,
        config,
      );
    const at = base + 2000;
    await fs.appendFile(
      file,
      JSON.stringify({
        type: "message",
        timestamp: new Date(at).toISOString(),
        message: { ...usageMessage(5, at), provider: "cloud" },
      }) + "\n",
    );
    const stale = await readCloud();
    expect(stale.totals.totalTokens).toBe(100);
    expect(stale.overview?.creatorModelUsage).toBeUndefined();
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    const repaired = await readCloud();
    expect(repaired.totals.totalTokens).toBe(105);
    expect(repaired.overview?.creatorModelUsage?.rows).toEqual([
      { key: '["unknown"]', tokens: 105 },
    ]);
  });
});

it("keeps the recorded provider on a selected day beside older retained history", async () => {
  await withOpenClawTestState({ label: "usage-retained-calendar" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    const config = await captureRuntimeConfigAsyncReader()();
    const store = path.join(state.sessionsDir("main"), "sessions.json");
    const target = dashboardScope("day-pair", store);
    const now = new Date().setUTCHours(12, 0, 0, 0) - 86_400_000;
    const old = dashboardScope("previous-day", store);
    await upsertSessionEntryCore(old, { sessionId: old.sessionId, updatedAt: now - 86_400_000 });
    await writeUsage(old, state.workspaceDir, 7, now - 86_400_000);
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
    const model = { ...usageMessage(80, now), model: "unknown" };
    const provider = { ...usageMessage(20, now + 900_000), provider: "unknown" };
    Reflect.deleteProperty(model, "provider");
    Reflect.deleteProperty(provider, "model");
    await persistSessionTranscriptTurn(target, {
      cwd: state.workspaceDir,
      updateMode: "none",
      messages: [
        { message: model, now },
        { message: provider, now: now + 900_000 },
      ],
    });
    await refreshUsage({ agentId: "main", config, waitForRefresh: true });
    await deleteSessionEntryLifecycle({
      agentId: "main",
      storePath: store,
      target: { canonicalKey: old.sessionKey, storeKeys: [old.sessionKey] },
      archiveTranscript: false,
      deleteTranscriptWithoutArchive: true,
    });
    const request = {
      agentId: "main",
      range: "7d",
      mode: "utc",
      selectedDays: [new Date(now).toISOString().slice(0, 10)],
    };
    const ordinary = await readUsage({ ...request, projection: "overview" }, undefined, config);
    const detail = await readUsage({ ...request, includeContextWeight: true }, undefined, config);
    expect(ordinary.totals.totalTokens).toBe(100);
    expect(detail.totals.totalTokens).toBe(100);
    expect(ordinary.aggregates.costDaily?.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(107);
    expect(ordinary.aggregates.byProvider).toMatchObject([
      { provider: "unknown", totals: { totalTokens: 100 } },
    ]);
    expect(detail.aggregates.byProvider).toEqual(ordinary.aggregates.byProvider);
    expect(detail.aggregates.byModel).toEqual(ordinary.aggregates.byModel);
  });
});

it.each([
  false,
  true,
  "append",
  "missed",
  "limit",
  "family",
  "matching-family",
  "missed-family",
  "missed-family-sql",
  "missed-family-named",
] as const)(
  "recovers merged model identities without replacing session spend (archive or append: %s)",
  async (archive) => {
    await withOpenClawTestState({ label: "usage-merged-model" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const config = await captureRuntimeConfigAsyncReader()();
      const storePath = path.join(state.sessionsDir("main"), "sessions.json");
      const target = dashboardScope("legacy-pair", storePath);
      const now = Math.floor((Date.now() - 900_000) / 900_000) * 900_000 + 10_000;
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: now });
      const missing = usageMessage(20, now + 10);
      Reflect.deleteProperty(missing, "model");
      await persistSessionTranscriptTurn(target, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [
          { message: { ...usageMessage(80, now), model: "unknown" }, now },
          { message: missing, now: now + 10 },
        ],
      });
      await refreshUsage({ agentId: "main", config, waitForRefresh: true });
      const { db } = openOpenClawAgentDatabase({ agentId: "main" });
      expect(
        db
          .prepare(
            "SELECT provider, model, calls, total_tokens, total_cost FROM session_usage_models",
          )
          .all(),
      ).toEqual([
        { provider: "fixture", model: "unknown", calls: 2, total_tokens: 100, total_cost: 0.02 },
      ]);
      using uncached = spyOnUncachedUsage();
      const read = (creatorModel: UsageCreatorModel, query?: string) =>
        readUsage(
          { agentId: "main", range: "7d", projection: "overview", creatorModel, query },
          undefined,
          config,
        );
      for (const query of [undefined, "provider:fixture"]) {
        for (const [model, tokens] of [
          ["unknown", 80],
          [null, 20],
        ] as const) {
          const report = await read({ provider: "fixture", model }, query);
          expect(report).not.toHaveProperty("creatorModelChecks");
          expect(report.totals).toMatchObject({ totalTokens: 100, totalCost: 0.02 });
          expect(report.overview?.creatorModelUsage?.rows).toEqual([
            { key: '["unknown"]', tokens },
          ]);
        }
      }
      const missUsageWrite = async (append: () => Promise<unknown>) => {
        db.exec(`CREATE TRIGGER fail_usage BEFORE INSERT ON session_usage_quarters
          BEGIN SELECT RAISE(ABORT, 'missed append'); END`);
        try {
          await append();
        } finally {
          db.exec("DROP TRIGGER fail_usage");
        }
      };
      const named = archive === "missed-family-named";
      const missedFamily = archive === "missed-family" || archive === "missed-family-sql" || named;
      if (archive === "family" || archive === "matching-family" || missedFamily) {
        const matching = archive === "matching-family";
        const current = { ...target, sessionId: "ordinary" };
        await upsertSessionEntryCore(current, {
          sessionId: current.sessionId,
          updatedAt: now + 20,
        });
        const first = usageMessage(7, now + 20);
        if (matching) {
          first.model = "unknown";
        }
        await persistSessionTranscriptTurn(current, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [{ message: first, now: now + 20 }],
        });
        await refreshUsage({ agentId: "main", config, waitForRefresh: true });
        await writeUsage(current, state.workspaceDir, 3, now + 30);
        const readFamily = () =>
          readUsage(
            {
              agentId: "main",
              range: "7d",
              groupBy: "family",
              projection: "overview",
              query: archive === "missed-family-sql" ? undefined : "provider:fixture",
              creatorModel: { provider: "fixture", model: named ? "usage-model" : "unknown" },
            },
            undefined,
            config,
          );
        if (missedFamily) {
          const at = now + 40;
          await missUsageWrite(() =>
            persistSessionTranscriptTurn(current, {
              cwd: state.workspaceDir,
              updateMode: "none",
              messages: [
                {
                  message: { ...usageMessage(5, at), model: named ? "usage-model" : "unknown" },
                  now: at,
                },
              ],
            }),
          );
          const stale = await readFamily();
          expect(stale.totals.totalTokens).toBe(110);
          expect(stale.overview?.creatorModelUsage).toBeUndefined();
          await refreshUsage({ agentId: "main", config, waitForRefresh: true });
          const repaired = await readFamily();
          expect(repaired.totals.totalTokens).toBe(115);
          expect(repaired.overview?.creatorModelUsage?.rows).toEqual([
            { key: '["unknown"]', tokens: named ? 15 : 85 },
          ]);
          return;
        }
        db.exec(
          "UPDATE session_usage_sources SET rollup_facts = json_set(rollup_facts, '$.checkpoint.size', 16777217) WHERE session_id = 'ordinary' AND applied_seq > json_extract(rollup_facts, '$.checkpoint.maxSeq')",
        );
        expect(db.prepare("SELECT changes() AS advanced").get()).toMatchObject({ advanced: 1 });
        const report = await readFamily();
        expect(report.sessions).toMatchObject([{ usage: { totalTokens: 110 } }]);
        expect(report.partial).toBeUndefined();
        expect(report.overview?.creatorModelUsage?.rows).toEqual([
          { key: '["unknown"]', tokens: matching ? 87 : 80 },
        ]);
        return;
      }
      if (archive === "limit") {
        db.exec(
          "UPDATE session_usage_sources SET rollup_facts = json_set(rollup_facts, '$.checkpoint.size', 16777217) WHERE session_id = 'legacy-pair'",
        );
        for (const query of [undefined, "provider:fixture"]) {
          const limited = await read({ provider: "fixture", model: null }, query);
          expect(limited.totals.totalTokens).toBe(100);
          expect(limited.overview?.creatorModelUsage).toBeUndefined();
          expect(limited.partial).toMatchObject({
            reason: "replay-budget",
            message: expect.stringMatching(/limit.*narrow/i),
          });
          expect(limited.cacheStatus?.status).toBe("partial");
          const ordinary = await readUsage(
            { agentId: "main", range: "7d", projection: "overview", query },
            undefined,
            config,
          );
          expect(ordinary.partial).toBeUndefined();
          expect(ordinary.totals.totalTokens).toBe(100);
        }
        return;
      }
      if (archive === "append" || archive === "missed") {
        const appendMissing = (tokens: number, at: number) => {
          const message = usageMessage(tokens, at);
          Reflect.deleteProperty(message, "model");
          return persistSessionTranscriptTurn(target, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [{ message, now: at }],
          });
        };
        await appendMissing(10, now + 20);
        const boundary = db
          .prepare(
            "SELECT applied_seq > json_extract(rollup_facts, '$.checkpoint.maxSeq') AS advanced FROM session_usage_sources WHERE session_id = 'legacy-pair'",
          )
          .get();
        expect(boundary).toMatchObject({ advanced: 1 });
        if (archive === "append") {
          for (const query of [undefined, "provider:fixture"]) {
            for (const [model, tokens] of [
              ["unknown", 80],
              [null, 30],
            ] as const) {
              const result = await read({ provider: "fixture", model }, query);
              expect(result.totals.totalTokens).toBe(110);
              expect(result.overview?.creatorModelUsage?.rows).toEqual([
                { key: '["unknown"]', tokens },
              ]);
            }
          }
          return;
        }
        await missUsageWrite(() => appendMissing(5, now + 30));
        const source = db
          .prepare(
            "SELECT rollup_key, applied_seq > json_extract(rollup_facts, '$.checkpoint.maxSeq') AS advanced, applied_seq < (SELECT max(seq) FROM transcript_events WHERE session_id = 'legacy-pair') AS behind FROM session_usage_sources WHERE session_id = 'legacy-pair'",
          )
          .get();
        expect(source).toMatchObject({ advanced: 1, behind: 1 });
        const pair = { provider: "fixture", model: null };
        const verified = await sessionCostUsage.loadSessionCostSummariesFromCache({
          config,
          agentId: "main",
          sessions: [{ sessionId: target.sessionId, sessionFile: String(source?.rollup_key) }],
          startMs: now - 10_000,
          endMs: now - 10_000 + 899_999,
          verifyCreatorModel: pair,
          requestRefresh: false,
        });
        expect(verified.summaries).toMatchObject([
          { totalTokens: 110, staleSince: expect.any(Number) },
        ]);
        expect(verified.cacheStatus.staleFiles).toBe(1);
        const stale = await read(pair);
        expect(stale.totals.totalTokens).toBe(110);
        expect(stale.overview?.creatorModelUsage).toBeUndefined();
        await refreshUsage({ agentId: "main", config, waitForRefresh: true });
        const repaired = await read(pair);
        expect(repaired.totals.totalTokens).toBe(115);
        expect(repaired.overview?.creatorModelUsage?.rows).toEqual([
          { key: '["unknown"]', tokens: 35 },
        ]);
        return;
      }
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
        archiveTranscript: archive,
        deleteTranscriptWithoutArchive: !archive,
      });
      if (archive) {
        await refreshUsage({ agentId: "main", config, waitForRefresh: true });
      }
      for (const model of ["unknown", null]) {
        const report = await read({ model });
        expect(report.totals).toMatchObject({ totalTokens: 100, totalCost: 0.02 });
        expect(report.overview?.creatorModelUsage?.rows).toEqual(
          archive ? [{ key: '["unknown"]', tokens: model === null ? 20 : 80 }] : undefined,
        );
        expect(report).not.toHaveProperty("creatorModelChecks");
      }
      expect((await read({ provider: "fixture" })).overview?.creatorModelUsage?.rows).toEqual([
        { key: '["unknown"]', tokens: 100 },
      ]);
      expect(
        db
          .prepare(
            "SELECT model, calls, total_tokens FROM session_usage_models JOIN session_usage_sources USING(source_id) WHERE session_id = 'legacy-pair' AND rollup_key LIKE 'sqlite:%'",
          )
          .all(),
      ).toMatchObject([{ model: "unknown", calls: 2, total_tokens: 100 }]);
      uncached.mockRestore();
    });
  },
);

it("scopes selected model totals to visible creators across pages and access changes", async () => {
  await withOpenClawTestState(
    { label: "usage-fallback-grant", prepareProfileCatalog: true },
    async (state) => {
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
      const config = await captureRuntimeConfigAsyncReader()();
      const { viewer, owner, agentId, first } = await seedSharedUsage(state);
      await refreshUsage({ config, agentId, waitForRefresh: true });
      const params = { agentId, range: "all", projection: "overview", offset: 1 };
      const client = usageClient(viewer.id);
      const pair = { provider: "fixture", model: "usage-model" };
      const read = () =>
        readUsage({ ...params, creatorModel: pair, query: "model:usage-model" }, client, config);
      const viewerRow = { key: JSON.stringify(["profile", viewer.id]), tokens: 23 };
      const ownerRow = { key: JSON.stringify(["profile", owner.id]), tokens: 17 };
      using sql = vi.spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents");
      using packed = vi.spyOn(sessionCostUsage, "loadSessionUsageOverviewFromCache");
      try {
        const unselected = await readUsage(params, client, config);
        expect(unselected.totals.totalTokens).toBe(23);
        expect(unselected.overview).not.toHaveProperty("creatorModelUsage");
        expect(sql).toHaveBeenCalledOnce();
        const scopedSql = await readUsage({ ...params, creatorModel: pair }, client, config);
        expect(scopedSql.overview?.creatorModelUsage).toEqual({ ...pair, rows: [viewerRow] });
        expect(sql).toHaveBeenCalledTimes(2);
        packed.mockClear();

        const selected = await read();
        expect(selected.sessions).toHaveLength(0);
        expect(selected.overview?.creatorModelUsage).toEqual({ ...pair, rows: [viewerRow] });
        expect(packed).toHaveBeenCalledOnce();

        await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
        bumpGatewayAccessRevision();
        packed.mockClear();
        const granted = await read();
        expect(granted.totals.totalTokens).toBe(40);
        expect(granted.sessions).toHaveLength(1);
        expect(granted.overview?.creatorModelUsage?.rows).toHaveLength(2);
        expect(granted.overview?.creatorModelUsage?.rows).toEqual(
          expect.arrayContaining([ownerRow, viewerRow]),
        );
        expect(packed).toHaveBeenCalledOnce();
      } finally {
        await sessionRows.dispose();
      }
    },
  );
});

it("sums the unfiltered overview in SQL and shows the same rows as per-session reads", async () => {
  await withOpenClawTestState({ label: "usage-summed" }, async (state) => {
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, opus: {} } },
      plugins: { enabled: false },
    });
    await captureRuntimeConfigAsyncReader()();
    try {
      const ada = ensureProfileForEmail("ada@example.test");
      const now = Date.now();
      const models = [
        ["openai", "gpt-a"],
        ["anthropic", "claude-b"],
        ["fixture", "constructor"],
      ] as const;
      const creators: Array<Partial<SessionEntry>> = [
        { createdActor: { type: "human", source: "profile", id: ada.id } },
        {
          createdActor: { type: "agent", id: "main" },
          chatType: "group",
          modelOverride: "override-model",
          providerOverride: "override-provider",
        },
        {
          createdActor: { type: "human", source: "channel", id: "u1" },
          delivery: {
            kind: "external",
            context: { channel: "telegram" },
            origin: { provider: "telegram", accountId: "bot-1" },
          },
        } as Partial<SessionEntry>,
        {},
      ];
      for (const agentId of ["main", "opus"]) {
        for (let index = 0; index < 14; index += 1) {
          const sessionId = `summed-${agentId}-${index}`;
          const key = `agent:${agentId}:dashboard:${sessionId}`;
          const scope = {
            agentId,
            sessionKey: key,
            sessionId,
            storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
          };
          const base = now - (index % 5) * 86_400_000 - (index % 3) * 3_600_000 - 60_000;
          if (index % 4 === 0) {
            const earlier = { ...scope, sessionId: `${sessionId}-earlier` };
            await upsertSessionEntryCore(earlier, {
              sessionId: earlier.sessionId,
              updatedAt: base - 86_400_000,
              label: `${agentId} ${index}`,
              ...creators[index % creators.length],
            });
            await persistSessionTranscriptTurn(earlier, {
              cwd: state.workspaceDir,
              updateMode: "none",
              messages: [
                {
                  message: usageMessage(31 + index, base - 86_400_000, 0.002, 3),
                  now: base - 86_400_000,
                },
              ],
            });
          }
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: base,
            label: `${agentId} ${index}`,
            ...creators[index % creators.length],
            ...(index % 5 === 2 ? { systemPromptReport: contextReport(base, index) } : {}),
          });
          if (agentId === "main" && index === 4) {
            const retained = `agent:main:dashboard:retained-${index}`;
            await upsertSessionEntryCore(
              { agentId, sessionKey: retained, storePath: scope.storePath },
              { sessionId: `${sessionId}-earlier`, updatedAt: base - 86_400_000, label: retained },
            );
          }
          const [provider, model] = models[index % models.length]!;
          await persistSessionTranscriptTurn(scope, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [0, 1, 2].slice(0, 1 + (index % 3)).map((turn) => {
              const timestamp = base - turn * 5_400_000;
              const message = {
                ...usageMessage(
                  100 * (index + 1) + turn,
                  timestamp,
                  provider === "fixture" ? 0 : 0.013 * (turn + 1),
                  7,
                ),
                provider,
                model,
              };
              return { message, now: timestamp };
            }),
          });
          if (index % 6 === 1) {
            await persistSessionTranscriptTurn(scope, {
              cwd: state.workspaceDir,
              updateMode: "none",
              messages: [
                {
                  message: {
                    ...usageMessage(500 + index, base, provider === "fixture" ? 0 : 0.004, 5),
                    provider,
                    model: `${model}-untimed`,
                    content: [{ type: "toolCall", id: "u1", name: "grep", arguments: {} }],
                  },
                  now: base,
                },
              ],
            });
          }
          if (index % 7 === 2) {
            await persistSessionTranscriptTurn(scope, {
              cwd: state.workspaceDir,
              updateMode: "none",
              messages: [
                {
                  message: {
                    ...usageMessage(40, base, 0.001, 2),
                    content: [
                      { type: "toolCall", id: "c1", name: "exec", arguments: { code: "read()" } },
                      { type: "toolCall", id: "c2", name: "exec", arguments: { command: "ls" } },
                      { type: "toolCall", id: "c3", name: "wait", arguments: { runId: "r1" } },
                    ],
                  },
                  now: base,
                },
                {
                  message: {
                    role: "custom",
                    customType: "openclaw.nested-tool.v1",
                    content: "read",
                    display: true,
                    details: { toolName: "read", toolCallId: "n1", parentToolCallId: "c1" },
                    timestamp: base,
                  },
                  now: base,
                },
              ],
            });
          }
        }
      }
      for (let index = 0; index < 40; index += 1) {
        const sessionId = `small-${index}`;
        const scope = {
          agentId: "main",
          sessionKey: `agent:main:dashboard:${sessionId}`,
          sessionId,
          storePath: path.join(state.sessionsDir("main"), "sessions.json"),
        };
        const at = now - 3_600_000 - index * 60_000;
        await upsertSessionEntryCore(scope, { sessionId, updatedAt: at, label: sessionId });
        await persistSessionTranscriptTurn(scope, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [{ message: usageMessage(60, at, 0.0001, 1), now: at }],
        });
      }
      for (const agentId of ["main", "opus"]) {
        for (const { sessionId, sessionFile } of await discoverAllSessions({ agentId })) {
          await loadSessionCostSummary({
            agentId,
            sessionId,
            sessionFile,
            config: getRuntimeConfig(),
          });
        }
      }
      for (const agentId of ["main", "opus"]) {
        openOpenClawAgentDatabase({ agentId }).db.exec(`
          UPDATE transcript_events
            SET event_json = json_remove(event_json, '$.timestamp', '$.message.timestamp')
            WHERE event_json LIKE '%-untimed"%';
          UPDATE session_usage_sources
            SET rollup_facts = replace(rollup_facts, '"version":${USAGE_COST_ROLLUP_VERSION},', '"version":12,');
          UPDATE cache_entries
            SET value_json = replace(value_json, '{"version":${USAGE_COST_ROLLUP_VERSION},', '{"version":12,')
            WHERE scope = 'session-cost-usage-rollup-v3';`);
        await refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
      }
      const request = {
        agentScope: "all",
        projection: "overview",
        range: "7d",
        mode: "specific",
        timeZone: "Asia/Kolkata",
      };
      const perSession = async (params: Record<string, unknown>) => {
        const fallback = vi
          .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
          .mockResolvedValue(undefined);
        const uncached = spyOnUncachedUsage();
        try {
          return await readUsage(params);
        } finally {
          fallback.mockRestore();
          uncached.mockRestore();
        }
      };
      const kolkataDate = (at: number) =>
        new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(at);
      const today = kolkataDate(now);
      const comparable = ({ updatedAt: _updatedAt, cacheStatus, ...result }: SessionsUsageResult) =>
        settled({ ...result, cacheStatus: { ...cacheStatus, refreshedAt: undefined } });
      for (const groupBy of ["family", "instance"]) {
        for (const order of [
          {},
          { sort: "cost" },
          { sort: "tokens", sortDirection: "asc", offset: 7 },
          { sort: "messages", offset: 20 },
          { sort: "errors", sortDirection: "asc" },
          { sort: "recent", sortDirection: "asc", offset: 27 },
          {
            selectedSessions: [
              "agent:opus:dashboard:summed-opus-9",
              "agent:main:dashboard:summed-main-4",
            ],
          },
          {
            sort: "tokens",
            offset: 5,
            selectedSessions: [
              "agent:main:dashboard:summed-main-13",
              "agent:main:dashboard:missing",
            ],
          },
          { sort: "tokens", selectedSessions: ["agent:main:dashboard:summed-main-4"] },
          { sort: "cost", selectedSessions: ["agent:main:summed-main-8-earlier"] },
          { startDate: today, endDate: today },
          { range: "all" },
          { range: "all", sort: "tokens", offset: 3, selectedDays: [today] },
          { creatorKey: JSON.stringify(["profile", ada.id]) },
          { range: "all", creatorKey: JSON.stringify(["agent", "main"]), sort: "cost" },
          { creatorKey: '["unknown"]', selectedDays: [today] },
          { selectedDays: [today] },
          { sort: "tokens", offset: 3, selectedDays: [today, kolkataDate(now - 2 * 86_400_000)] },
          { selectedDays: [today], selectedSessions: ["agent:main:dashboard:summed-main-4"] },
          { sort: "cost", selectedDays: ["2000-01-01"] },
        ] as Array<
          Record<string, unknown> & { selectedSessions?: string[]; selectedDays?: string[] }
        >) {
          const params = { ...request, groupBy, ...order };
          const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
          const selection = vi.spyOn(usageSessionSelection, "selectUsageSessions");
          const summed = await readUsage(params);
          const results = await Promise.all(worker.mock.results.map((result) => result.value));
          const loaded = await Promise.all(selection.mock.results.map((result) => result.value));
          worker.mockRestore();
          selection.mockRestore();
          const label = JSON.stringify({ groupBy, ...order });
          expect(
            results.filter((result) => result.kind === "overview-sql" && "report" in result),
            label,
          ).toHaveLength(2);
          expect(
            results.filter((result) => result.kind === "overview-sql"),
            label,
          ).toHaveLength(2);
          expect(loaded, label).toEqual([]);
          const projected = await perSession(params);
          expect(comparable(summed), label).toEqual(comparable(projected));
          if (order.selectedSessions?.includes("agent:opus:dashboard:summed-opus-9")) {
            expect(summed.overview?.selectedRows, label).toContainEqual(
              expect.objectContaining({
                key: "agent:opus:dashboard:summed-opus-9",
                modelProvider: "openai",
                model: "gpt-a",
              }),
            );
          }
        }
      }
      const { agentScope: _agentScope, ...agentRequest } = request;
      for (const order of [
        { sort: "tokens", offset: 7 },
        { sort: "recent", sortDirection: "asc", offset: 3 },
        { sort: "cost", offset: 2, selectedSessions: ["agent:main:dashboard:summed-main-13"] },
      ]) {
        for (const groupBy of ["family", "instance"]) {
          const params = { ...agentRequest, agentId: "main", groupBy, ...order };
          const label = JSON.stringify(params);
          const summed = await readUsage(params);
          expect(summed.sessions.length, label).toBeGreaterThan(0);
          expect(comparable(summed), label).toEqual(comparable(await perSession(params)));
        }
      }
      const families = await readUsage({ ...request, groupBy: "family" });
      expect(families.sessions.filter((row) => row.hasContextWeight).length).toBeGreaterThan(0);
      expect(families.sessions).toContainEqual(
        expect.objectContaining({ chatType: "group", modelOverride: "override-model" }),
      );
      expect(families.aggregates.tools.tools).toEqual([
        { name: "exec", count: 4 },
        { name: "read", count: 4 },
      ]);
      const allTime = await readUsage({ ...request, groupBy: "family", range: "all" });
      expect(allTime.totals.totalTokens - families.totals.totalTokens).toBe(
        [1, 7, 13].reduce((sum, index) => sum + 2 * (500 + index), 0),
      );
      expect(allTime.aggregates.tools.tools).toContainEqual({ name: "grep", count: 6 });
      const { projection: _projection, ...costRequest } = request;
      for (const agentId of ["main", "opus"]) {
        openOpenClawAgentDatabase({ agentId }).db.exec(`
          UPDATE session_usage_sources
            SET rollup_facts = replace(rollup_facts, '"version":${USAGE_COST_ROLLUP_VERSION},', '"version":14,');
          UPDATE cache_entries
            SET value_json = replace(value_json, '{"version":${USAGE_COST_ROLLUP_VERSION},', '{"version":14,')
            WHERE scope = 'session-cost-usage-rollup-v3';
          INSERT INTO session_usage_tools SELECT source_id, quarter_time, 'wait', calls
            FROM session_usage_tools WHERE tool = 'read';`);
      }
      const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
      const uncachedStored = spyOnUncachedUsage();
      const stored = await readUsage({ ...request, groupBy: "family" });
      uncachedStored.mockRestore();
      const storedPerSession = await perSession({ ...request, groupBy: "family" });
      const [costOk, storedCost, costError] = usageReply(
        await invokeUsage("usage.cost", costRequest, getRuntimeConfig()),
      );
      const operations = worker.mock.calls.map(([, operation]) => operation.kind);
      worker.mockRestore();
      expect(costOk, JSON.stringify(costError)).toBe(true);
      expect(operations).not.toContain("refresh");
      expect(settled(stored.totals)).toEqual(settled(families.totals));
      expect(settled(storedPerSession.totals)).toEqual(settled(families.totals));
      expect(settled(storedCost)).toMatchObject({ totals: settled(families.totals) });
      expect(stored.aggregates.tools.tools).toEqual(
        expect.arrayContaining([{ name: "wait", count: 4 }]),
      );
      for (const agentId of ["main", "opus"]) {
        openOpenClawAgentDatabase({ agentId }).db.exec(`
          UPDATE session_usage_sources
            SET rollup_facts = replace(rollup_facts, '"version":14,', '"version":12,');
          UPDATE cache_entries
            SET value_json = replace(value_json, '{"version":14,', '{"version":12,')
            WHERE scope = 'session-cost-usage-rollup-v3';`);
      }
      const uncached = spyOnUncachedUsage();
      try {
        const older = await readUsage({ ...request, groupBy: "family" });
        expect(older.partial?.reason).toBe("summarizing");
        expect(older.cacheStatus?.status).not.toBe("fresh");
        expect(older.totals.totalTokens).toBe(0);
        for (const agentId of ["main", "opus"]) {
          await refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
        }
        const rebuilt = await readUsage({ ...request, groupBy: "family" });
        expect(rebuilt.partial).toBeUndefined();
        expect(settled(rebuilt.totals)).toEqual(settled(families.totals));
        expect(rebuilt.aggregates.tools.tools).toEqual(families.aggregates.tools.tools);
        for (const agentId of ["main", "opus"]) {
          openOpenClawAgentDatabase({ agentId }).db.exec(`
            UPDATE session_usage_sources SET pricing_fingerprint = 'older-catalog',
              rollup_facts = json_set(rollup_facts, '$.pricingFingerprint', 'older-catalog');
            UPDATE cache_entries
              SET value_json = json_set(value_json, '$.pricingFingerprint', 'older-catalog')
              WHERE scope = 'session-cost-usage-rollup-v3';`);
        }
        const repriced = await readUsage({ ...request, groupBy: "family" });
        expect(settled(repriced.totals)).toEqual(settled(families.totals));
        for (const agentId of ["main", "opus"]) {
          await refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
        }
        await vi.waitFor(
          async () =>
            expect((await readUsage({ ...request, groupBy: "family" })).cacheStatus?.status).toBe(
              "fresh",
            ),
          { timeout: 10_000, interval: 100 },
        );
        openOpenClawAgentDatabase({ agentId: "main" }).db.exec(`
          UPDATE session_usage_sources SET applied_seq = applied_seq - 1, scanned_at = 0
            WHERE source_id = (SELECT min(source_id) FROM session_usage_sources
              WHERE applied_seq > 0 AND session_id IS NOT NULL);
          UPDATE session_windows SET transcript_updated_at = ${Date.now() - 3_600_000}
            WHERE session_id IN (SELECT session_id FROM session_usage_sources
              WHERE scanned_at = 0 AND session_id IS NOT NULL);`);
        expect((await readUsage({ ...request, groupBy: "family" })).cacheStatus?.status).toBe(
          "refreshing",
        );
      } finally {
        uncached.mockRestore();
      }
    } finally {
      await sessionRows.dispose();
    }
  });
});

it.each(["family", "instance"] as const)(
  "keeps zero-total agents in an empty date range (%s)",
  async (groupBy) => {
    await withOpenClawTestState({ label: "usage-empty-range" }, async (state) => {
      await state.writeConfig({
        agents: { ownership: "explicit", entries: { main: {}, opus: {}, empty: {} } },
        plugins: { enabled: false },
      });
      const config = await captureRuntimeConfigAsyncReader()();
      const at = Date.parse("2026-12-16T12:00:00Z");
      try {
        for (const agentId of ["main", "opus"]) {
          const scope = {
            agentId,
            sessionKey: `agent:${agentId}:dashboard:recorded`,
            sessionId: "recorded",
            storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
          };
          await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: at });
          await writeUsage(scope, state.workspaceDir, 17, at);
          await refreshUsage({ config, agentId, waitForRefresh: true });
        }
        openOpenClawAgentDatabase({ agentId: "empty" });
        const params = {
          agentScope: "all",
          projection: "overview",
          range: "7d",
          mode: "specific",
          timeZone: "Asia/Kolkata",
          startDate: "2026-12-17",
          endDate: "2026-12-17",
          groupBy,
        };
        using observers = new DisposableStack();
        observers.use(spyOnUncachedUsage());
        const selection = vi.spyOn(usageSessionSelection, "selectUsageSessions");
        let summed: SessionsUsageResult;
        try {
          summed = await readUsage(params);
          expect(selection).not.toHaveBeenCalled();
        } finally {
          selection.mockRestore();
        }
        observers.use(
          vi.spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents").mockResolvedValue(undefined),
        );
        const projected = await readUsage(params);
        expect(projected.aggregates.byAgent.map((row) => row.agentId).toSorted()).toEqual([
          "main",
          "opus",
        ]);
        expect(summed.aggregates).toEqual(projected.aggregates);
        expect(summed.totals).toEqual(projected.totals);
        expect(summed.totals.totalTokens).toBe(0);
        expect(summed.totals.totalCost).toBe(0);
      } finally {
        await sessionRows.dispose();
      }
    });
  },
);

it.each([false, true])(
  "keeps a deleted session's spend in the summed totals (file sources: %s)",
  async (withFiles) => {
    await withOpenClawTestState({ label: "usage-retained" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      await captureRuntimeConfigAsyncReader()();
      try {
        const agentId = "main";
        const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
        const now = Date.now() - 60_000;
        const ada = ensureProfileForEmail("ada@retained.test");
        const bob = ensureProfileForEmail("bob@retained.test");
        const sessions = {
          kept: [100, ada.id],
          gone: [20, bob.id],
          archived: [3, ada.id],
        } as const;
        for (const [sessionId, [total, creator]] of Object.entries(sessions)) {
          const scope = dashboardScope(sessionId, storePath);
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: now,
            createdActor: { type: "human", source: "profile", id: creator },
          });
          const messages =
            sessionId === "kept"
              ? [
                  { ...usageMessage(10, now - 86_400_000, 0.004), model: "Alpha", provider: "P" },
                  { ...usageMessage(90, now, 0.006), model: "Beta", provider: "Q" },
                ]
              : [{ ...usageMessage(total, now, 0.01), model: "Alpha", provider: "Q" }];
          await persistSessionTranscriptTurn(scope, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: messages.map((message) => ({ message, now: message.timestamp })),
          });
        }
        const refresh = () =>
          refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
        const remove = (sessionId: string, archive: boolean) =>
          deleteSessionEntryLifecycle({
            agentId,
            storePath,
            target: {
              canonicalKey: `agent:main:dashboard:${sessionId}`,
              storeKeys: [`agent:main:dashboard:${sessionId}`],
            },
            archiveTranscript: archive,
            deleteTranscriptWithoutArchive: !archive,
          });
        const request = {
          projection: "overview",
          range: "7d",
          mode: "specific",
          groupBy: "family",
        };
        const readCost = async () => {
          const respond = vi.fn();
          await invokeUsage(
            "usage.cost",
            { agentId, range: "7d", mode: "specific" },
            getRuntimeConfig(),
            { respond, context: { getRuntimeConfig } },
          );
          const [ok, payload, error] = respond.mock.calls[0] ?? [];
          expect(ok, JSON.stringify(error)).toBe(true);
          return (payload as { totals: { totalTokens: number } }).totals.totalTokens;
        };
        const creatorTokens = (result: SessionsUsageResult) =>
          Object.fromEntries(
            (result.aggregates.byCreator ?? []).map((creator) => [
              creator.actor?.type === "human" ? creator.actor.id : creator.key,
              creator.totals.totalTokens,
            ]),
          );
        const uncached = spyOnUncachedUsage();
        try {
          await refresh();
          const pair = { provider: "Q", model: "Alpha" };
          const adaKey = JSON.stringify(["profile", ada.id]);
          const bobKey = JSON.stringify(["profile", bob.id]);
          const modelTokens = async (
            creatorModel: UsageCreatorModel,
            filters: Record<string, unknown> = {},
          ) => {
            const result = await readUsage({ ...request, ...filters, creatorModel });
            const slice = result.overview?.creatorModelUsage;
            expect(slice).toMatchObject(creatorModel);
            return Object.fromEntries((slice?.rows ?? []).map(({ key, tokens }) => [key, tokens]));
          };
          const before = (await readUsage(request)).totals;
          expect(await modelTokens(pair)).toEqual({ [adaKey]: 3, [bobKey]: 20 });
          expect(await modelTokens({ model: "Alpha" })).toEqual({ [adaKey]: 13, [bobKey]: 20 });
          expect(await modelTokens({ provider: "Q" })).toEqual({ [adaKey]: 93, [bobKey]: 20 });
          expect(
            await modelTokens(
              { model: "Alpha" },
              { selectedDays: [new Date(now).toISOString().slice(0, 10)], mode: "utc" },
            ),
          ).toEqual({ [adaKey]: 3, [bobKey]: 20 });
          expect(
            await modelTokens(pair, {
              selectedSessions: [dashboardScope("kept", storePath).sessionKey],
            }),
          ).toEqual({});
          expect(before.totalTokens).toBe(123);
          const profile = await readUsage({
            ...request,
            creatorKey: JSON.stringify(["profile", ada.id]),
            projection: "activity",
          });
          expect(profile).not.toHaveProperty("sessions");
          expect(creatorTokens(profile)).toEqual({ [ada.id]: 103 });
          expect(before.totalCost).toBeCloseTo(0.03, 9);
          expect(await readCost()).toBe(123);
          if (withFiles) {
            await remove("archived", true);
            await refresh();
            expect((await readUsage(request)).totals.totalTokens).toBe(123);
            expect(await readCost()).toBe(123);
          }
          await remove("gone", false);
          await refresh();
          const after = await readUsage(request);
          expect(after.totals.totalTokens).toBe(123);
          expect(after.totals.totalCost).toBeCloseTo(0.03, 9);
          expect(creatorTokens(after)).toEqual({ [ada.id]: 103, [bob.id]: 20 });
          expect(await modelTokens(pair)).toEqual({ [adaKey]: 3, [bobKey]: 20 });
          const selection = {
            selectedDays: [new Date(now).toISOString().slice(0, 10)],
            mode: "utc",
          };
          const selected = await readUsage({ ...request, ...selection });
          const selectedTokens = creatorTokens(selected);
          expect(selectedTokens[bob.id]).toBeUndefined();
          expect(await modelTokens({ model: "Beta" }, selection)).toEqual({ [adaKey]: 90 });
          expect(await modelTokens({ provider: "Q" }, selection)).toEqual({
            [adaKey]: selectedTokens[ada.id],
          });
          expect(await readCost()).toBe(123);
          const { db } = openOpenClawAgentDatabase({ agentId });
          db.exec("ALTER TABLE session_usage_sources DROP COLUMN applied_seq;");
          expect((await readUsage(request)).totals.totalTokens).toBe(103);
          db.exec("ALTER TABLE session_usage_sources ADD COLUMN applied_seq INTEGER;");
          await refresh();
          if (!withFiles) {
            await remove("archived", true);
            await refresh();
          }
          expect((await readUsage(request)).totals.totalTokens).toBe(123);
          expect(await readCost()).toBe(123);
        } finally {
          uncached.mockRestore();
        }
      } finally {
        await sessionRows.dispose();
      }
    });
  },
);

it.each([
  [true, "2026-12-06T12:00:00Z"],
  [false, "2026-12-06T12:00:00Z"],
  [true, "2026-12-05T23:59:30Z"],
  [false, "2026-12-05T23:59:30Z"],
])(
  "replays a deleted session the report calendar splits (archive retained: %s, usage at %s)",
  async (archive, time) => {
    await withOpenClawTestState({ label: "usage-retained-split" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      await captureRuntimeConfigAsyncReader()();
      try {
        const agentId = "main";
        const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
        const at = Date.parse(time);
        const scope = { agentId, sessionKey: "agent:main:dashboard:split", sessionId: "split" };
        await upsertSessionEntryCore(
          { ...scope, storePath },
          { sessionId: "split", updatedAt: at },
        );
        await writeUsage({ ...scope, storePath }, state.workspaceDir, 20, at, 0.01);
        const refresh = () =>
          refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
        await refresh();
        await deleteSessionEntryLifecycle({
          agentId,
          storePath,
          target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
          archiveTranscript: archive,
          deleteTranscriptWithoutArchive: !archive,
        });
        await refresh();
        const respond = vi.fn();
        await invokeUsage(
          "usage.cost",
          {
            agentId,
            startDate: "2026-12-06",
            endDate: "2026-12-06",
            mode: "specific",
            utcOffset: "UTC+00:01",
          },
          getRuntimeConfig(),
          { respond, context: { getRuntimeConfig } },
        );
        const [ok, payload, error] = respond.mock.calls[0] ?? [];
        expect(ok, JSON.stringify(error)).toBe(true);
        const summary = payload as CostUsageSummary;
        if (archive) {
          expect(summary.totals.totalTokens).toBe(20);
        } else {
          expect(summary.cacheStatus?.status).toBe("partial");
          expect(summary.cacheStatus?.partial?.reason).toBe("aggregate-boundary");
        }
      } finally {
        await sessionRows.dispose();
      }
    });
  },
);

it("keeps Activity fresh while another creator needs a usage rebuild", async () => {
  await withOpenClawTestState(
    { label: "usage-activity-creator", prepareProfileCatalog: true },
    async (state) => {
      const ada = ensureProfileForEmail("ada@activity.test");
      const bob = ensureProfileForEmail("bob@activity.test");
      await state.writeConfig({ plugins: { enabled: false } });
      const config = await captureRuntimeConfigAsyncReader()();
      const agentId = "main";
      const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
      const now = Date.now() - 60_000;
      const scope = (sessionId: string) => ({
        agentId,
        storePath,
        sessionId,
        sessionKey: `agent:main:dashboard:${sessionId}`,
      });
      for (const [sessionId, creator, tokens] of [
        ["ada", ada.id, 17],
        ["bob", bob.id, 23],
      ] as const) {
        const target = scope(sessionId);
        await upsertSessionEntryCore(target, {
          sessionId,
          updatedAt: now,
          visibility: "shared",
          createdActor: { type: "human", source: "profile", id: creator },
        });
        await writeUsage(target, state.workspaceDir, tokens, now);
      }
      await refreshUsage({ config, agentId, waitForRefresh: true });
      openOpenClawAgentDatabase({ agentId }).db.exec(`
        UPDATE session_usage_sources SET rollup_facts = replace(rollup_facts,
          '"version":${USAGE_COST_ROLLUP_VERSION},', '"version":12,') WHERE session_id = 'bob';
        UPDATE cache_entries SET value_json = replace(value_json,
          '{"version":${USAGE_COST_ROLLUP_VERSION},', '{"version":12,')
          WHERE scope = 'session-cost-usage-rollup-v3' AND key IN
            (SELECT rollup_key FROM session_usage_sources WHERE session_id = 'bob')`);
      const profile = (id: string) =>
        readUsage({
          projection: "activity",
          groupBy: "instance",
          range: "7d",
          mode: "specific",
          creatorKey: JSON.stringify(["profile", id]),
        });
      const [first, pending] = await Promise.all([profile(ada.id), profile(bob.id)]);
      expect(first.partial).toBeUndefined();
      expect(first.cacheStatus).toMatchObject({ status: "fresh", cachedFiles: 1, pendingFiles: 0 });
      expect(first.aggregates.byCreator).toMatchObject([{ totals: { totalTokens: 17 } }]);
      expect(pending.partial?.reason).toBe("summarizing");
      expect((await profile(ada.id)).cacheStatus?.status).toBe("fresh");
      await refreshUsage({ config, agentId, waitForRefresh: true });
      using reads = vi.spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents");
      expect((await profile(bob.id)).aggregates.byCreator).toMatchObject([
        { totals: { totalTokens: 23 } },
      ]);
      expect((await profile(ada.id)).aggregates.byCreator).toMatchObject([
        { totals: { totalTokens: 17 } },
      ]);
      expect(reads).toHaveBeenCalledTimes(1);
      await writeUsage(scope("ada"), state.workspaceDir, 13, now + 1000);
      expect((await profile(ada.id)).aggregates.byCreator).toMatchObject([
        { totals: { totalTokens: 30 } },
      ]);
    },
  );
});

it("reports archives the refresh has not summarized yet as pending", async () => {
  await withOpenClawTestState({ label: "usage-summed-archives" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const agentId = "main";
      const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
      const now = Date.now() - 60_000;
      const scope = dashboardScope("live", storePath);
      await upsertSessionEntryCore(scope, { sessionId: "live", updatedAt: now });
      await writeUsage(scope, state.workspaceDir, 100, now, 0.01);
      const refresh = (sessionFiles?: string[]) =>
        refreshUsage({
          config: getRuntimeConfig(),
          agentId,
          waitForRefresh: true,
          ...(sessionFiles ? { sessionFiles } : {}),
        });
      await refresh();
      const archives = Array.from({ length: 120 }, (_, index) =>
        path.join(
          state.sessionsDir(agentId),
          `gone-${index}.jsonl.deleted.2026-01-01T00-00-00.000Z`,
        ),
      );
      await fs.mkdir(state.sessionsDir(agentId), { recursive: true });
      for (const archive of archives) {
        await fs.writeFile(
          archive,
          `${JSON.stringify({ type: "message", timestamp: new Date(now).toISOString(), message: usageMessage(7, now) })}\n`,
        );
      }
      const request = { projection: "overview", range: "7d", mode: "specific", groupBy: "family" };
      const uncached = spyOnUncachedUsage();
      try {
        await refresh(archives.slice(0, 60));
        const short = await readUsage(request);
        expect(short.totals.totalTokens).toBe(100 + 60 * 7);
        expect(short.cacheStatus?.pendingFiles).toBe(60);
        expect(short.cacheStatus?.status).not.toBe("fresh");
        expect(short.partial?.reason).toBe("summarizing");
        await refresh();
        const complete = await readUsage(request);
        expect(complete.totals.totalTokens).toBe(100 + 120 * 7);
        await vi.waitFor(
          async () =>
            expect((await readUsage(request)).cacheStatus).toMatchObject({
              pendingFiles: 0,
              status: "fresh",
            }),
          { timeout: 10_000, interval: 100 },
        );
        expect(complete.partial).toBeUndefined();
      } finally {
        uncached.mockRestore();
      }
    } finally {
      await sessionRows.dispose();
    }
  });
});

it("reports every session as pending before the usage tables exist", async () => {
  await withOpenClawTestState({ label: "usage-summed-no-tables" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const storePath = path.join(state.sessionsDir("main"), "sessions.json");
      const at = Date.now() - 60_000;
      for (const sessionId of ["upgraded-0", "upgraded-1", "upgraded-2"]) {
        const scope = dashboardScope(sessionId, storePath);
        await upsertSessionEntryCore(scope, { sessionId, updatedAt: at });
        await writeUsage(scope, state.workspaceDir, 100, at, 0.01);
      }
      expect(
        openOpenClawAgentDatabase({ agentId: "main" })
          .db.prepare(
            "SELECT count(*) AS count FROM sqlite_master WHERE name LIKE 'session_usage_%'",
          )
          .get(),
      ).toEqual({ count: 0 });
      const uncached = spyOnUncachedUsage();
      const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
      try {
        const reply = await readUsage({ projection: "overview", range: "7d", mode: "specific" });
        const results = await Promise.all(worker.mock.results.map((result) => result.value));
        expect(
          results.filter((result) => result.kind === "overview-sql" && "report" in result),
        ).toHaveLength(1);
        expect(reply.partial?.reason).toBe("summarizing");
        expect(reply.cacheStatus).toMatchObject({ pendingFiles: 3 });
        expect(reply.sessions.map((session) => session.key).toSorted()).toEqual([
          "agent:main:dashboard:upgraded-0",
          "agent:main:dashboard:upgraded-1",
          "agent:main:dashboard:upgraded-2",
        ]);
      } finally {
        worker.mockRestore();
        uncached.mockRestore();
      }
    } finally {
      await sessionRows.dispose();
    }
  });
});

it("sums an operator's view in SQL by the session filter's rule, deleted sessions included", async () => {
  await withOpenClawTestState(
    { label: "usage-summed-viewer", prepareProfileCatalog: true },
    async (state) => {
      const ada = ensureProfileForEmail("ada@viewer.test");
      const bob = ensureProfileForEmail("bob@viewer.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
      await captureRuntimeConfigAsyncReader()();
      let role: "invited" | "view" = "invited";
      const asRole = (others: "invited" | "view") => {
        role = others;
      };
      try {
        const agentId = "main";
        const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
        const now = Date.now() - 60_000;
        const key = (sessionId: string) => `agent:main:dashboard:${sessionId}`;
        const scopeOf = (sessionId: string) => ({
          agentId,
          sessionKey: key(sessionId),
          sessionId,
          storePath,
        });
        const sessions = [
          ["ada-1", ada.id, 10, "shared"],
          ["ada-2", ada.id, 20, "shared"],
          ["ada-gone", ada.id, 5, "shared"],
          ["ada-draft-gone", ada.id, 3, "draft"],
          ["bob-shared", bob.id, 40, "shared"],
          ["bob-own", bob.id, 80, "shared"],
          ["bob-gone", bob.id, 7, "shared"],
          ["bob-draft", bob.id, 9, "draft"],
          ["ada-reset", ada.id, 11, "shared"],
        ] as const;
        const entries = new Map<string, Pick<SessionEntry, "createdActor" | "visibility">>();
        for (const [index, [sessionId, creator, total, visibility]] of sessions.entries()) {
          const at = now - index * 60_000;
          const entry = {
            visibility,
            createdActor: { type: "human" as const, source: "profile" as const, id: creator },
          };
          entries.set(sessionId, entry);
          if (sessionId === "ada-reset") {
            const earlier = { ...scopeOf(sessionId), sessionId: "ada-reset-earlier" };
            await upsertSessionEntryCore(earlier, {
              sessionId: earlier.sessionId,
              updatedAt: at - 3_600_000,
              ...entry,
            });
            await persistSessionTranscriptTurn(earlier, {
              cwd: state.workspaceDir,
              updateMode: "none",
              messages: [{ message: usageMessage(2, at - 3_600_000, 0.002), now: at - 3_600_000 }],
            });
          }
          await upsertSessionEntryCore(scopeOf(sessionId), { sessionId, updatedAt: at, ...entry });
          await persistSessionTranscriptTurn(scopeOf(sessionId), {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [{ message: usageMessage(total, at, total / 1000), now: at }],
          });
        }
        await addSessionMember(scopeOf("bob-shared"), { identityId: ada.id, addedBy: bob.id });
        const cronRun = "agent:main:cron:nightly:run:ada-1";
        await upsertSessionEntryCore(
          { agentId, sessionKey: cronRun, storePath },
          {
            sessionId: "ada-1",
            updatedAt: now + 1_000,
            visibility: "draft",
            createdActor: { type: "agent", id: "main" },
          },
        );
        const refresh = () =>
          refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
        const request = { projection: "overview", range: "7d", mode: "specific" };
        const uncached = spyOnUncachedUsage();
        const summedRead = async (params: Record<string, unknown>, client: GatewayClient) => {
          const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
          const walk = vi.spyOn(sessionUtilsList, "prepareSessionRowSelection");
          try {
            const result = await readUsage(
              params,
              client,
              usageRoleConfig(getRuntimeConfig(), role),
            );
            expect(
              worker.mock.calls.filter(([, operation]) => operation.kind === "overview-sql"),
            ).toHaveLength(1);
            const results = await Promise.all(worker.mock.results.map((item) => item.value));
            expect(results.some((item) => item.kind === "overview-sql" && "report" in item)).toBe(
              true,
            );
            expect(walk.mock.calls.every((call) => call[2]?.candidateKeys)).toBe(true);
            return result;
          } finally {
            worker.mockRestore();
            walk.mockRestore();
          }
        };
        const perSession = async (params: Record<string, unknown>, client: GatewayClient) => {
          const fallback = vi
            .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
            .mockResolvedValue(undefined);
          try {
            return await readUsage(params, client, usageRoleConfig(getRuntimeConfig(), role));
          } finally {
            fallback.mockRestore();
          }
        };
        const comparable = ({
          updatedAt: _updatedAt,
          cacheStatus,
          ...result
        }: SessionsUsageResult) =>
          settled({ ...result, cacheStatus: { ...cacheStatus, refreshedAt: undefined } });
        const keys = (result: SessionsUsageResult) =>
          [...new Set(result.sessions.map((session) => session.key))].toSorted();
        const boundaries = [
          { name: "ada invited", profile: ada.id, role: "invited" },
          { name: "bob invited", profile: bob.id, role: "invited" },
          { name: "bob view", profile: bob.id, role: "view" },
          { name: "admin", profile: undefined, role: "invited" },
        ] as const;
        try {
          await refresh();
          for (const boundary of boundaries) {
            asRole(boundary.role);
            const client = usageClient(boundary.profile);
            const filter =
              boundary.profile &&
              createProfileSessionEntryFilter({
                profileId: boundary.profile,
                sessionCap: boundary.role,
              });
            const expected = sessions
              .filter(
                ([sessionId]) =>
                  !filter ||
                  filter(
                    key(sessionId),
                    entries.get(sessionId)!,
                    sessionId === "bob-shared" && boundary.profile === ada.id,
                  ),
              )
              .map(([sessionId]) =>
                sessionId === "ada-1" && !boundary.profile ? cronRun : key(sessionId),
              )
              .toSorted();
            for (const [groupBy, range] of [
              ["instance", "7d"],
              ["family", "7d"],
              ["instance", "all"],
              ["family", "all"],
            ]) {
              const params = { ...request, groupBy, range };
              const summed = await summedRead(params, client);
              expect(
                keys(summed).filter((sessionKey) => sessionKey !== "agent:main:ada-reset-earlier"),
                boundary.name,
              ).toEqual(expected);
              expect(comparable(summed), boundary.name).toEqual(
                comparable(await perSession(params, client)),
              );
              expect(summed.creatorOptions?.length, boundary.name).toBeGreaterThan(0);
              if (groupBy === "instance" && range === "7d") {
                const creatorKey = JSON.stringify(["profile", bob.id]);
                const profile = { ...params, projection: "activity", creatorKey };
                const expectedCreator = summed.aggregates.byCreator?.filter(
                  (row) => row.key === creatorKey,
                );
                for (const read of [summedRead, perSession]) {
                  const result = await read(profile, client);
                  expect(settled(result.aggregates), boundary.name).toEqual(
                    settled({ byCreator: expectedCreator }),
                  );
                  expect(result).not.toHaveProperty("sessions");
                  expect(result).not.toHaveProperty("creatorOptions");
                }
              }
              for (const { key: creatorKey } of summed.creatorOptions ?? []) {
                const picked = { ...params, creatorKey };
                expect(comparable(await summedRead(picked, client)), boundary.name).toEqual(
                  comparable(await perSession(picked, client)),
                );
              }
            }
          }
          for (const sessionId of ["ada-gone", "ada-draft-gone", "bob-gone"]) {
            await deleteSessionEntryLifecycle({
              agentId,
              storePath,
              target: { canonicalKey: key(sessionId), storeKeys: [key(sessionId)] },
              archiveTranscript: false,
              deleteTranscriptWithoutArchive: true,
            });
          }
          await refresh();
          openOpenClawAgentDatabase({ agentId }).db.exec(`
            UPDATE session_usage_sources
              SET created_actor_type = NULL, created_actor_id = NULL, private = NULL
              WHERE session_id = 'ada-gone';`);
          const totals = {
            "ada invited": 10 + 20 + 3 + 40 + 13,
            "bob invited": 40 + 80 + 7 + 9,
            "bob view": 10 + 20 + 40 + 80 + 7 + 9 + 13,
            admin: 10 + 20 + 5 + 3 + 40 + 80 + 7 + 9 + 13,
          };
          for (const boundary of boundaries) {
            asRole(boundary.role);
            for (const range of ["7d", "all"]) {
              const after = await summedRead(
                { ...request, groupBy: "family", range },
                usageClient(boundary.profile),
              );
              expect(after.totals.totalTokens, boundary.name).toBe(totals[boundary.name]);
            }
          }
        } finally {
          uncached.mockRestore();
        }
      } finally {
        await sessionRows.dispose();
      }
    },
  );
});

it("keeps the stored p95 for a range without timed transcript turns", async () => {
  await withOpenClawTestState({ label: "usage-cold-p95" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const agentId = "main";
      const sessionId = "timed";
      const now = Date.now() - 60_000;
      const scope = {
        agentId,
        sessionKey: `agent:main:dashboard:${sessionId}`,
        sessionId,
        storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
      };
      await upsertSessionEntryCore(scope, { sessionId, updatedAt: now });
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [
          { message: { role: "user", content: "question", timestamp: now - 900 }, now: now - 900 },
          { message: usageMessage(10, now), now },
        ],
      });
      await refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
      const { db } = openOpenClawAgentDatabase({ agentId });
      db.exec("UPDATE session_usage_quarters SET latency_p95 = 1234 WHERE latency_count > 0");
      const p95 = async (range: string, projection?: "overview") => {
        const result = await readUsage({
          ...(projection ? { projection } : {}),
          range,
          mode: "specific",
        });
        return [result.aggregates.latency?.p95Ms, result.sessions[0]?.usage?.latency?.p95Ms];
      };
      const uncached = spyOnUncachedUsage();
      try {
        expect(await p95("7d")).toEqual([900, 900]);
        expect((await p95("7d", "overview"))[0]).toBe(1234);
        db.prepare(
          "UPDATE transcript_events SET event_utf8_bytes = length(event_json), navigation_json = coalesce(navigation_json, ?), event_json = NULL WHERE session_id = ? AND message_role = 'assistant'",
        ).run(
          JSON.stringify({
            version: 1,
            report: { kind: "ignored" },
            navigation: {},
            reset: {},
            model: {},
            modelBytes: 0,
            modelWithoutCheckpointBytes: 0,
            withoutCustomDataBytes: 0,
          }),
          sessionId,
        );
        expect(await p95("30d")).toEqual([1234, 1234]);
        expect((await p95("30d", "overview"))[0]).toBe(1234);
      } finally {
        uncached.mockRestore();
      }
    } finally {
      await sessionRows.dispose();
    }
  });
});

it("samples p95 from the turns billing counts", async () => {
  await withOpenClawTestState({ label: "usage-billed-p95" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const agentId = "main";
      const start = Date.now() - 3 * 60 * 60_000;
      for (const sessionId of ["fork", "rewrite", "plain"]) {
        const scope = {
          agentId,
          sessionKey: `agent:main:dashboard:${sessionId}`,
          sessionId,
          storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
        };
        await upsertSessionEntryCore(scope, { sessionId, updatedAt: start + 70_000 });
        await persistSessionTranscriptTurn(scope, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [
            { message: { role: "user", content: "one", timestamp: start }, now: start },
            { message: usageMessage(10, start + 60_000), now: start + 60_000 },
            {
              message: { role: "user", content: "two", timestamp: start + 61_000 },
              now: start + 61_000,
            },
            { message: usageMessage(10, start + 62_000), now: start + 62_000 },
          ],
        });
      }
      await refreshUsage({ config: getRuntimeConfig(), agentId, waitForRefresh: true });
      const { db } = openOpenClawAgentDatabase({ agentId });
      const slowReply = (sessionId: string) =>
        "(SELECT min(seq) FROM transcript_events WHERE session_id = '" +
        sessionId +
        "' AND message_role = 'assistant')";
      db.exec(
        `UPDATE transcript_events SET event_json = json_set(event_json, '$.inheritedThrough', json_array((SELECT json_extract(event_json, '$.id') FROM transcript_events WHERE session_id = 'fork' AND seq = ${slowReply("fork")}))) WHERE session_id = 'fork' AND seq = (SELECT min(seq) FROM transcript_events WHERE session_id = 'fork')`,
      );
      db.exec(
        `UPDATE transcript_events SET event_json = json_set(event_json, '$.supersedesEntryId', 'original') WHERE session_id = 'rewrite' AND seq = ${slowReply("rewrite")}`,
      );
      const uncached = spyOnUncachedUsage();
      try {
        const result = await readUsage({ range: "7d", mode: "specific" });
        const rows = Object.fromEntries(
          result.sessions.map((row) => [row.sessionId, row.usage?.latency?.p95Ms]),
        );
        expect(rows).toEqual({ fork: 1000, rewrite: 1000, plain: 60_000 });
      } finally {
        uncached.mockRestore();
      }
    } finally {
      await sessionRows.dispose();
    }
  });
});

it("sums in SQL beside a live private session", async () => {
  await withOpenClawTestState(
    { label: "usage-summed-private", prepareProfileCatalog: true },
    async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      await captureRuntimeConfigAsyncReader()();
      const viewer = ensureProfileForEmail("viewer@private.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const incognitoPath = resolveIncognitoOpenClawAgentSqlitePath({
        agentId: "main",
        env: state.env,
      });
      try {
        const at = Date.now() - 60_000;
        for (const [sessionKey, storePath, tokens] of [
          [
            "agent:main:dashboard:durable",
            path.join(state.sessionsDir("main"), "sessions.json"),
            100,
          ],
          ["agent:main:dashboard:incognito-live", incognitoPath, 7],
        ] as const) {
          const sessionId = sessionKey.split(":").at(-1)!;
          const scope = {
            agentId: "main",
            sessionKey,
            sessionId,
            storePath,
            ...(storePath === incognitoPath ? { env: state.env } : {}),
          };
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: at,
            createdActor: { type: "human", source: "profile", id: viewer.id },
            ...(storePath === incognitoPath ? { incognito: true } : {}),
          });
          await persistSessionTranscriptTurn(scope, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [{ message: usageMessage(tokens, at, 0.01), now: at }],
          });
        }
        await refreshUsage({ config: getRuntimeConfig(), agentId: "main", waitForRefresh: true });
        const uncached = spyOnUncachedUsage();
        const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
        try {
          for (const client of [undefined, usageClient(viewer.id)]) {
            worker.mockClear();
            const reply = await readUsage(
              { projection: "overview", range: "7d", mode: "specific" },
              client,
              client ? usageRoleConfig(getRuntimeConfig(), "invited") : getRuntimeConfig(),
            );
            const results = await Promise.all(worker.mock.results.map((item) => item.value));
            expect(
              results.filter((item) => item.kind === "overview-sql" && "report" in item),
            ).toHaveLength(1);
            expect(results.map((item) => item.kind)).not.toContain("inventory");
            expect(reply.sessions.map((session) => session.key)).toEqual([
              "agent:main:dashboard:durable",
            ]);
            expect(reply.totals.totalTokens).toBe(100);
          }
        } finally {
          worker.mockRestore();
          uncached.mockRestore();
        }
      } finally {
        memorySessionActorOwners.closeDatabase({ agentId: "main", path: incognitoPath });
        await sessionRows.dispose();
      }
    },
  );
});
