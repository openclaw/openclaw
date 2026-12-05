import path from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { USAGE_COST_ROLLUP_VERSION } from "../../infra/session-cost-usage-rollup-codec.js";
import * as usageWorkerRuntime from "../../infra/session-cost-usage-worker-runtime.js";
import { discoverAllSessions, loadSessionCostSummary } from "../../infra/session-cost-usage.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageMessage, usageReply } from "./usage.test-support.js";

let sessionRows: ReturnType<typeof createResidentSessionRowReader>;

beforeEach(() => {
  const reader = createResidentSessionRowReader();
  sessionRows = reader;
  onTestFinished(() => reader.dispose());
});

async function readUsage(params: Record<string, unknown>) {
  const projection = await sessionRows.ready();
  const [ok, payload, error] = usageReply(
    await invokeUsage("sessions.usage", params, getRuntimeConfig(), {
      context: bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig }),
        () => projection,
      ),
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
          await upsertSessionEntryCore(scope, {
            sessionId,
            updatedAt: base,
            label: `${agentId} ${index}`,
            ...creators[index % creators.length],
          });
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
      const worker = vi.spyOn(usageWorkerRuntime, "runUsageCostWorker");
      const summed = await readUsage(request);
      const operations = worker.mock.calls.map(([, operation]) => operation.kind);
      const results = await Promise.all(worker.mock.results.map((result) => result.value));
      worker.mockRestore();
      expect(operations).toContain("overview-sql");
      expect(results.filter((result) => result.kind === "overview-sql")).toEqual([
        expect.objectContaining({ report: expect.any(Object) }),
        expect.objectContaining({ report: expect.any(Object) }),
      ]);
      // Family grouping reads every session's rows; single-instance families equal instances.
      const exact = await readUsage({ ...request, groupBy: "family" });
      expect(summed.sessions).toHaveLength(28);
      const rows = (result: SessionsUsageResult) =>
        result.sessions.map(({ key, agentId, label, updatedAt, usage, creatorKey, channel }) => ({
          key,
          agentId,
          label,
          updatedAt,
          usage,
          creatorKey,
          channel,
        }));
      expect(settled(rows(summed))).toEqual(settled(rows(exact)));
      expect(settled(summed.totals)).toEqual(settled(exact.totals));
      expect(settled(summed.aggregates)).toEqual(settled(exact.aggregates));
      expect(settled(summed.overview)).toEqual(settled(exact.overview));
      expect(settled(summed.creatorOptions)).toEqual(settled(exact.creatorOptions));
      expect(summed.cacheStatus).toMatchObject({ status: "fresh", cachedFiles: 28 });
      expect(summed.partial).toBeUndefined();
      // Exec without code counts; Code Mode wrappers (exec with code, wait with runId) do not.
      expect(summed.aggregates.tools.tools).toEqual([
        { name: "exec", count: 4 },
        { name: "read", count: 4 },
      ]);
      // Table order and page boundaries come from the statement; ties break by label after.
      for (const order of [
        { sort: "tokens" },
        { sort: "cost", sortDirection: "asc", offset: 7 },
        { sort: "messages", offset: 20 },
        { sort: "errors", sortDirection: "asc" },
        { sort: "recent", sortDirection: "asc", offset: 27 },
        // A selection narrows the sums; a key outside the population leaves usage incomplete.
        {
          selectedSessions: [
            "agent:opus:dashboard:summed-opus-9",
            "agent:main:dashboard:summed-main-2",
          ],
        },
        {
          sort: "tokens",
          offset: 5,
          selectedSessions: ["agent:main:dashboard:summed-main-13", "agent:main:dashboard:missing"],
        },
      ]) {
        const sorted = await readUsage({ ...request, ...order });
        const sortedExact = await readUsage({ ...request, ...order, groupBy: "family" });
        expect(settled(rows(sorted)), JSON.stringify(order)).toEqual(settled(rows(sortedExact)));
        expect(settled(sorted.totals), JSON.stringify(order)).toEqual(settled(sortedExact.totals));
        expect(settled(sorted.aggregates), JSON.stringify(order)).toEqual(
          settled(sortedExact.aggregates),
        );
        // Family rows add family fields to the selected rows; compare the instance fields.
        const overview = (result: SessionsUsageResult) => ({
          ...result.overview,
          selectedRows: rows({ ...result, sessions: result.overview?.selectedRows ?? [] }),
        });
        expect(settled(overview(sorted)), JSON.stringify(order)).toEqual(
          settled(overview(sortedExact)),
        );
      }
      // Rows a build with older counting rules wrote: the reader refreshes them, never sums them.
      for (const agentId of ["main", "opus"]) {
        openOpenClawAgentDatabase({ agentId }).db.exec(`
          UPDATE session_usage_sources
            SET rollup_facts = replace(rollup_facts, '"version":${USAGE_COST_ROLLUP_VERSION},', '"version":13,');
          INSERT INTO session_usage_tools SELECT source_id, quarter_time, 'wait', calls
            FROM session_usage_tools WHERE tool = 'read';`);
      }
      const uncached = vi
        .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
        .mockImplementation((snapshot) => snapshot.load());
      const older = await readUsage(request).finally(() => uncached.mockRestore());
      expect(older.aggregates.tools.tools).toEqual(summed.aggregates.tools.tools);
    } finally {
      await sessionRows.dispose();
    }
  });
});
