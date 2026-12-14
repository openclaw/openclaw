import fs from "node:fs/promises";
import path from "node:path";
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
import { USAGE_COST_ROLLUP_VERSION } from "../../infra/session-cost-usage-rollup-codec.js";
import * as usageWorkerRuntime from "../../infra/session-cost-usage-worker-runtime.js";
import * as sessionCostUsage from "../../infra/session-cost-usage.js";
import { discoverAllSessions, loadSessionCostSummary } from "../../infra/session-cost-usage.js";
import type { CostUsageSummary } from "../../infra/session-cost-usage.types.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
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
  invokeUsage,
  usageClient,
  usageMessage,
  usageReply,
  usageRoleConfig,
  writeUsage,
} from "./usage.test-support.js";

let sessionRows: ReturnType<typeof createResidentSessionRowReader>;

beforeEach(() => {
  const reader = createResidentSessionRowReader();
  sessionRows = reader;
  onTestFinished(() => reader.dispose());
});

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

// Sums in a different order; compare costs to a fixed precision.
const settled = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "number" ? Math.round(item * 1e9) / 1e9 : item,
    ),
  );

it.for([
  { projection: "overview", changes: 0 },
  { projection: "overview", changes: 1 },
  { projection: "overview", changes: 2 },
  { projection: "detail", changes: 0 },
  { projection: "detail", changes: 1 },
  { projection: "detail", changes: 2 },
  { projection: "detail", changes: "grant" },
] as const)(
  "keeps $projection totals consistent with the visible rows with $changes access changes",
  async ({ projection, changes }) => {
    await withOpenClawTestState(
      { label: "usage-publication", prepareProfileCatalog: true },
      async (state) => {
        const viewer = ensureProfileForEmail("viewer@usage.test");
        const owner = ensureProfileForEmail("owner@usage.test");
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        await state.writeConfig(usageRoleConfig({ plugins: { enabled: false } }, "invited"));
        const config = await captureRuntimeConfigAsyncReader()();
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
        if (changes !== "grant") {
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
          if (changes === "grant") {
            if (reads === 1) {
              await addSessionMember(first, { identityId: viewer.id, addedBy: owner.id });
            }
          } else if (reads <= changes) {
            if (reads === 1) {
              await removeSessionMember(first, viewer.id, undefined, first.sessionId);
            } else {
              bumpGatewayAccessRevision();
            }
          }
        };
        using observers = new DisposableStack();
        if (projection === "overview") {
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
        } else if (changes === "grant") {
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
        } else {
          const load = sessionCostUsage.loadUsageLatencyFromCache;
          observers.use(
            vi
              .spyOn(sessionCostUsage, "loadUsageLatencyFromCache")
              .mockImplementation(async (params) => {
                const result = await load(params);
                await completeRead();
                return result;
              }),
          );
        }
        try {
          const [ok, payload, error] = usageReply(
            await invokeUsage(
              "sessions.usage",
              {
                agentId,
                ...(projection === "overview" ? { projection, range: "7d" } : { range: "all" }),
              },
              config,
              { context, client: usageClient(viewer.id) },
            ),
          );
          expect(reads).toBe(changes === 0 ? 1 : 2);
          if (changes === 2) {
            expect(ok).toBe(false);
            expect(payload).toBeUndefined();
            expect(error).toMatchObject({
              code: "UNAVAILABLE",
              retryable: true,
              details: { code: "SESSION_ACCESS_REFRESHING" },
            });
            return;
          }
          expect(ok, JSON.stringify(error)).toBe(true);
          const result = payload as SessionsUsageResult;
          const bothVisible = changes === 0 || changes === "grant";
          expect(result.totals.totalTokens).toBe(bothVisible ? 40 : 23);
          expect(result.sessions.map((row) => row.key).toSorted()).toEqual(
            (bothVisible ? [first.sessionKey, second.sessionKey] : [second.sessionKey]).toSorted(),
          );
          expect(result.aggregates.sessionCount).toBe(bothVisible ? 2 : 1);
          if (projection === "overview") {
            expect(result.overview).toMatchObject({
              total: changes === 0 ? 2 : 1,
              unfilteredSessionCount: changes === 0 ? 2 : 1,
            });
          }
        } finally {
          await sessionRows.dispose();
        }
      },
    );
  },
);

it("sums the unfiltered overview in SQL exactly like per-session rows", async () => {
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
        // An unpriced model whose name is also an Object.prototype property.
        ["fixture", "constructor"],
      ] as const;
      const creators: Array<Partial<SessionEntry>> = [
        { createdActor: { type: "human", source: "profile", id: ada.id } },
        { createdActor: { type: "agent", id: "main" } },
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
          // Activity across several IST days, including just before and after midnight.
          const base = now - (index % 5) * 86_400_000 - (index % 3) * 3_600_000 - 60_000;
          if (index % 4 === 0) {
            // A rotated family: the earlier session keeps its own window and usage.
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
          });
          if (agentId === "main" && index === 4) {
            // Another key directly owns the family's earlier session; off the page it still wins.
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
          if (index % 7 === 2) {
            // A Code Mode turn: its control calls are not tools, the inner call counts as itself.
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
      // Recent small sessions sort the retained owner of main-4's history off the 50-row page;
      // the selection of main-4 below still reads main-4's row.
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
      const request = {
        agentScope: "all",
        projection: "overview",
        range: "7d",
        mode: "specific",
        timeZone: "Asia/Kolkata",
      };
      // The per-session path, read fresh as a request that cannot use the SQL path reads it.
      const perSession = async (params: Record<string, unknown>) => {
        const fallback = vi
          .spyOn(usageOverviewSql, "loadUsageOverviewSqlAgents")
          .mockResolvedValue(undefined);
        const uncached = vi
          .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
          .mockImplementation((snapshot) => snapshot.load());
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
          // A selection narrows the sums; a key outside the population leaves usage incomplete.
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
          // The retained owner of main-4's history sorts off the page; main-4 is selected.
          { sort: "tokens", selectedSessions: ["agent:main:dashboard:summed-main-4"] },
          { sort: "cost", selectedSessions: ["agent:main:summed-main-8-earlier"] },
          // A one-day range (Today) has a single day bucket.
          { startDate: today, endDate: today },
          // A chart click: the dates narrow the table, its sums, and the groups; the calendar
          // and the filter options keep the whole population.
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
          // Both groupings sum in SQL; instance rows include unowned history as its own rows.
          expect(
            results.filter((result) => result.kind === "overview-sql" && "report" in result),
            label,
          ).toHaveLength(2);
          // Rows load for the table page and the selection only; a date selection with a
          // session selection also loads the rows the dates match.
          expect(loaded.flat().length, label).toBeLessThanOrEqual(
            (order.selectedDays && order.selectedSessions
              ? summed.overview!.tableSessionCount
              : summed.sessions.length) + (order.selectedSessions?.length ?? 0),
          );
          expect(comparable(summed), label).toEqual(comparable(await perSession(params)));
        }
      }
      // Exec without code counts; Code Mode wrappers (exec with code, wait with runId) do not.
      const families = await readUsage({ ...request, groupBy: "family" });
      expect(families.aggregates.tools.tools).toEqual([
        { name: "exec", count: 4 },
        { name: "read", count: 4 },
      ]);
      const { projection: _projection, ...costRequest } = request;
      // Rows development builds wrote at version 14 (here with an older count of Code Mode
      // wrappers) are summed as stored by every reader, never hidden until a rescan.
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
      const uncachedStored = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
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
      // Rows a build with older counting rules wrote are never summed: the reply says usage is
      // still being summarized, and the refresh rebuilds them.
      for (const agentId of ["main", "opus"]) {
        openOpenClawAgentDatabase({ agentId }).db.exec(`
          UPDATE session_usage_sources
            SET rollup_facts = replace(rollup_facts, '"version":14,', '"version":12,');
          UPDATE cache_entries
            SET value_json = replace(value_json, '{"version":14,', '{"version":12,')
            WHERE scope = 'session-cost-usage-rollup-v3';`);
      }
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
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
        // Rows priced from another catalog keep counting at their stored price; the refresh
        // queue, not a per-session staleness check, decides whether the reply is refreshing.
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
        // The refreshes queued by earlier reads drain; then the reply reads fresh.
        await vi.waitFor(
          async () =>
            expect((await readUsage({ ...request, groupBy: "family" })).cacheStatus?.status).toBe(
              "fresh",
            ),
          { timeout: 10_000, interval: 100 },
        );
        // An event committed without its usage (a failed usage write) leaves the source behind
        // its transcript. Long after that append, with no refresh queued, it still reads as
        // refreshing, never fresh.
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
        const sessions = { kept: [100, ada.id], gone: [20, bob.id], archived: [3, ada.id] };
        for (const [sessionId, [total, creator]] of Object.entries(sessions)) {
          const scope = {
            agentId,
            sessionKey: `agent:main:dashboard:${sessionId}`,
            sessionId,
            storePath,
          };
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: now,
            createdActor: { type: "human", source: "profile", id: creator as string },
          });
          await persistSessionTranscriptTurn(scope, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [{ message: usageMessage(total as number, now, 0.01), now }],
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
        const uncached = vi
          .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
          .mockImplementation((snapshot) => snapshot.load());
        try {
          await refresh();
          const before = (await readUsage(request)).totals;
          expect(before.totalTokens).toBe(123);
          expect(before.totalCost).toBeCloseTo(0.03, 9);
          expect(await readCost()).toBe(123);
          if (withFiles) {
            // An archived transcript is a file source; the session's kept SQLite rows cover it,
            // so both reports count it once.
            await remove("archived", true);
            await refresh();
            expect((await readUsage(request)).totals.totalTokens).toBe(123);
            expect(await readCost()).toBe(123);
          }
          // Deleted without an archive, then a full refresh prunes its rescan cache: the usage
          // rows stay and both reports still count them, under the stored creator.
          await remove("gone", false);
          await refresh();
          const after = await readUsage(request);
          expect(after.totals.totalTokens).toBe(123);
          expect(after.totals.totalCost).toBeCloseTo(0.03, 9);
          expect(creatorTokens(after)).toEqual({ [ada.id]: 103, [bob.id]: 20 });
          expect(await readCost()).toBe(123);
          // A store whose usage table predates the source fact columns answers per session.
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

// The second time sits in the quarter that starts before the range and overlaps its first minute.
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
        await persistSessionTranscriptTurn(
          { ...scope, storePath },
          {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [{ message: usageMessage(20, at, 0.01), now: at }],
          },
        );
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
        // A calendar offset off the quarter hour splits every stored quarter at a local day.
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
          // Kept rows alone cannot answer the split calendar: the report says so.
          expect(summary.cacheStatus?.status).toBe("partial");
          expect(summary.cacheStatus?.partial?.reason).toBe("aggregate-boundary");
        }
      } finally {
        await sessionRows.dispose();
      }
    });
  },
);

it("reports archives the refresh has not summarized yet as pending", async () => {
  await withOpenClawTestState({ label: "usage-summed-archives" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    try {
      const agentId = "main";
      const storePath = path.join(state.sessionsDir(agentId), "sessions.json");
      const now = Date.now() - 60_000;
      const scope = {
        agentId,
        sessionKey: "agent:main:dashboard:live",
        sessionId: "live",
        storePath,
      };
      await upsertSessionEntryCore(scope, { sessionId: "live", updatedAt: now });
      await persistSessionTranscriptTurn(scope, {
        cwd: state.workspaceDir,
        updateMode: "none",
        messages: [{ message: usageMessage(100, now, 0.01), now }],
      });
      const refresh = (sessionFiles?: string[]) =>
        refreshUsage({
          config: getRuntimeConfig(),
          agentId,
          waitForRefresh: true,
          ...(sessionFiles ? { sessionFiles } : {}),
        });
      await refresh();
      // Archives of sessions this store never knew, more than two refresh batches of them.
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
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
      try {
        // The refresh has summarized half of them: the totals are short, and the reply says so.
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
        const scope = {
          agentId: "main",
          sessionKey: `agent:main:dashboard:${sessionId}`,
          sessionId,
          storePath,
        };
        await upsertSessionEntryCore(scope, { sessionId, updatedAt: at });
        await persistSessionTranscriptTurn(scope, {
          cwd: state.workspaceDir,
          updateMode: "none",
          messages: [{ message: usageMessage(100, at, 0.01), now: at }],
        });
      }
      // A store an older build wrote: no usage refresh has created the usage tables yet.
      expect(
        openOpenClawAgentDatabase({ agentId: "main" })
          .db.prepare(
            "SELECT count(*) AS count FROM sqlite_master WHERE name LIKE 'session_usage_%'",
          )
          .get(),
      ).toEqual({ count: 0 });
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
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
            // A reset: the key's earlier session stays in its family with its own usage.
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
        // Ada joined Bob's shared session.
        await addSessionMember(scopeOf("bob-shared"), { identityId: ada.id, addedBy: bob.id });
        // A cron run that shares ada-1's session id, newer and owned by no viewer: each view
        // resolves the session among the rows it may see.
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
        const uncached = vi
          .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
          .mockImplementation((snapshot) => snapshot.load());
        const summedRead = async (params: Record<string, unknown>, client: GatewayClient) => {
          const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
          const walk = vi.spyOn(sessionUtilsList, "prepareSessionRowSelection");
          try {
            const result = await readUsage(
              params,
              client,
              usageRoleConfig(getRuntimeConfig(), role),
            );
            const results = await Promise.all(worker.mock.results.map((item) => item.value));
            expect(results.some((item) => item.kind === "overview-sql" && "report" in item)).toBe(
              true,
            );
            // The boundary applies in SQL to the rows the read sums: session rows are selected
            // only for the page's candidates, never walked whole.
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
          // Parity: on live sessions the SQL view is exactly what the session filter shows.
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
                // Without a boundary the newer cron run owns the shared session.
                sessionId === "ada-1" && !boundary.profile ? cronRun : key(sessionId),
              )
              .toSorted();
            for (const groupBy of ["instance", "family"]) {
              const params = { ...request, groupBy };
              const summed = await summedRead(params, client);
              // The reset's earlier session has no instance owner; the parity check below covers it.
              expect(
                keys(summed).filter((sessionKey) => sessionKey !== "agent:main:ada-reset-earlier"),
                boundary.name,
              ).toEqual(expected);
              expect(comparable(summed), boundary.name).toEqual(
                comparable(await perSession(params, client)),
              );
              // Each person in the picker sums in SQL exactly what the per-session rows show.
              expect(summed.creatorOptions?.length, boundary.name).toBeGreaterThan(0);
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
          // A session deleted before its facts were stored has no creator or visibility.
          openOpenClawAgentDatabase({ agentId }).db.exec(`
            UPDATE session_usage_sources
              SET created_actor_type = NULL, created_actor_id = NULL, private = NULL
              WHERE session_id = 'ada-gone';`);
          // Deleted sessions have no membership: the creator sees them, a role that sees every
          // shared session sees them unless they were drafts or their visibility is unknown, an
          // invited viewer does not.
          const totals = {
            "ada invited": 10 + 20 + 3 + 40 + 13,
            "bob invited": 40 + 80 + 7 + 9,
            "bob view": 10 + 20 + 40 + 80 + 7 + 9 + 13,
            admin: 10 + 20 + 5 + 3 + 40 + 80 + 7 + 9 + 13,
          };
          for (const boundary of boundaries) {
            asRole(boundary.role);
            const after = await summedRead(
              { ...request, groupBy: "family" },
              usageClient(boundary.profile),
            );
            expect(after.totals.totalTokens, boundary.name).toBe(totals[boundary.name]);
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
      // The reply comes 900 ms after its question.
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
      // A stored p95 unlike the transcript's shows which source the reply used.
      db.exec("UPDATE session_usage_quarters SET latency_p95 = 1234 WHERE latency_count > 0");
      const p95 = async (range: string, projection?: "overview") => {
        const result = await readUsage({
          ...(projection ? { projection } : {}),
          range,
          mode: "specific",
        });
        return [result.aggregates.latency?.p95Ms, result.sessions[0]?.usage?.latency?.p95Ms];
      };
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
      try {
        expect(await p95("7d")).toEqual([900, 900]);
        // The overview reads no transcript: it keeps the stored quarter p95.
        expect((await p95("7d", "overview"))[0]).toBe(1234);
        // Cold archival drops the bodies; with no timed transcript turn, the stored p95 stays.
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
        // Detail keeps the p95 of the stored rollup, which the scan recorded as 900 ms; the
        // overview keeps the largest stored quarter p95.
        expect(await p95("30d")).toEqual([900, 900]);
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
      // Each session: a reply 60,000 ms after its question, then one 1,000 ms after the next.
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
      // A fork copied the slow turn from a source that already counts it.
      db.exec(
        `UPDATE transcript_events SET event_json = json_set(event_json, '$.inheritedThrough', json_array((SELECT json_extract(event_json, '$.id') FROM transcript_events WHERE session_id = 'fork' AND seq = ${slowReply("fork")}))) WHERE session_id = 'fork' AND seq = (SELECT min(seq) FROM transcript_events WHERE session_id = 'fork')`,
      );
      // A rewrite re-appended the slow turn as a copy of an earlier one.
      db.exec(
        `UPDATE transcript_events SET event_json = json_set(event_json, '$.supersedesEntryId', 'original') WHERE session_id = 'rewrite' AND seq = ${slowReply("rewrite")}`,
      );
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
      try {
        const result = await readUsage({ range: "7d", mode: "specific" });
        const rows = Object.fromEntries(
          result.sessions.map((row) => [row.sessionId, row.usage?.latency?.p95Ms]),
        );
        // The plain session keeps both turns, so its p95 is the slow one.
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
        const uncached = vi
          .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
          .mockImplementation((snapshot) => snapshot.load());
        const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
        try {
          // The owner, and a viewer whose role shows the sessions it created.
          for (const client of [undefined, usageClient(viewer.id)]) {
            worker.mockClear();
            const reply = await readUsage(
              { projection: "overview", range: "7d", mode: "specific" },
              client,
              client ? usageRoleConfig(getRuntimeConfig(), "invited") : getRuntimeConfig(),
            );
            const results = await Promise.all(worker.mock.results.map((item) => item.value));
            // The store sums in SQL; no whole-store discovery feeds a per-session fold.
            expect(
              results.filter((item) => item.kind === "overview-sql" && "report" in item),
            ).toHaveLength(1);
            expect(results.map((item) => item.kind)).not.toContain("inventory");
            // A live private session is not in the store; the overview counts what it stores.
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
