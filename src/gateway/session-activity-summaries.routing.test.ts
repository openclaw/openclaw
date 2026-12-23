import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as preparedCatalog from "../agents/prepared-model-catalog.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import * as source from "./session-activity-summary-source.js";
import { createHarness, event } from "./session-observer.test-utils.js";
import {
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { prepareSessionUtilityRoute } from "./session-utility-route.js";

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

it("shares inherited utility routes in the published generation until the parent account changes", () => {
  const cfg = {
    agents: { defaults: { model: "other/main", utilityModel: { fallbacks: ["fixture/small"] } } },
  };
  setRuntimeConfigSnapshot(cfg);
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "fixture",
        modelCatalog: { providers: { fixture: { defaultUtilityModel: "stale", models: [] } } },
      },
    ],
  });
  const reads = vi.spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot");
  const parent = {
    sessionId: "p",
    updatedAt: 1,
    providerOverride: "fixture",
    modelOverride: "chat",
    authProfileOverride: "work",
  };
  const select = () =>
    prepareSessionUtilityRoute(
      cfg,
      "main",
      { parentSessionKey: "agent:main:parent" },
      { readSourceEntry: () => parent },
    ).ref;
  withPluginRuntimeGenerationScope({ metadataSnapshot }, () => {
    const first = select();
    const second = select();
    parent.authProfileOverride = "personal";
    expect([first, second, select(), reads.mock.calls.length]).toEqual([
      "fixture/small@work",
      "fixture/small@work",
      "fixture/small@personal",
      2,
    ]);
  });
});

it("shares each published utility route across observer events, recap admission, and resident rows", () =>
  withSessionRowProjectionState(async (create, _state, cleanup) => {
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { model: "fixture/chat", utilityModel: { fallbacks: ["fixture/small"] } },
        entries: { main: {}, other: {} },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const sessions = ["main", "other"].flatMap((agentId) =>
      Array.from({ length: 6 }, (_, index) =>
        seedProjectionRow(
          `route-${index}`,
          {
            providerOverride: "fixture",
            modelOverride: "chat",
            modelOverrideSource: "user",
            authProfileOverride: `fixture:account-${index % 3}`,
          },
          agentId,
        ),
      ),
    );
    const entries = new Map(sessions.map(({ query, entry }) => [query.key, entry]));
    const catalogReads = vi.spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot");
    const { observer, subscribers } = createHarness({
      config: cfg,
      subscribe: false,
      readSession: vi.fn((key: string) => entries.get(key)),
    });
    cleanup.defer(() => observer.disposeAsync());
    observer.setConnectionVisibility("viewer", true);
    for (const { query } of sessions) {
      subscribers.subscribe("viewer", query.key)?.commit();
    }
    const emit = (stream: string, data: Record<string, unknown>) =>
      Promise.all(
        sessions.map(({ query }) =>
          observer.handleEventAsync(
            event({
              runId: query.key,
              sessionKey: query.key,
              agentId: query.agentId,
              stream,
              data,
            }),
          ),
        ),
      );
    await emit("lifecycle", { phase: "start" });
    const admit = catalogReads.mock.calls.length;
    for (let index = 0; index < 4; index++) {
      await emit("assistant", { delta: "working" });
    }
    const stream = catalogReads.mock.calls.length - admit;
    const scheduler = createTestGatewayScheduler();
    const recaps = createSessionActivitySummaries({
      scheduler,
      getConfig: () => cfg,
      onChanged: () => {},
    });
    cleanup.defer(() => scheduler.stop());
    cleanup.defer(() => recaps.dispose());
    for (const { query, entry } of sessions) {
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId: query.agentId });
      const completion = recaps.beginCompletion({ ...query, storePath }, entry);
      expect(completion).toBeDefined();
      completion?.release();
    }
    const recap = catalogReads.mock.calls.length - admit - stream;
    const projection = await create({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    expect(sessions.filter(({ query }) => projection.describe(query))).toHaveLength(
      sessions.length,
    );
    const rows = catalogReads.mock.calls.length - admit - stream - recap;
    expect({ admit, stream, recap, rows }).toEqual({ admit: 6, stream: 0, recap: 0, rows: 0 });
  }, true));

it("shares utility routing across the terminal recap queue and its authority checks", async ({
  signal,
}) => {
  const agentIds = Array.from({ length: 6 }, (_, index) => `agent-${index}`);
  const cfg: OpenClawConfig = {
    agents: {
      defaults: { model: "fixture/chat", utilityModel: { fallbacks: ["fixture/small"] } },
      entries: Object.fromEntries(agentIds.map((agentId) => [agentId, {}])),
    },
  };
  const scheduler = createTestGatewayScheduler();
  const service = createSessionActivitySummaries({
    scheduler,
    getConfig: () => cfg,
    onChanged: () => {},
  });
  const catalogReads = vi.spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot");
  let onRead: () => void;
  const readSource = vi.spyOn(source, "readActivitySummarySource").mockImplementation(async (p) => {
    p.assertCurrent();
    await Promise.resolve();
    p.assertCurrent();
    onRead();
    return {
      previous: p.previous,
      snapshot: { totalMessages: 1, snapshot: {} },
      watermark: { generation: null, maxSeq: 1 },
      covered: 1,
      page: { events: [], scannedMessages: 0 },
      notes: [],
      omitted: false,
    };
  });
  const sessions = agentIds.flatMap((agentId) =>
    Array.from({ length: 40 }, (_, index) => {
      const key = `agent:${agentId}:recap-${index}`;
      const authProfileOverride = index % 3 ? `fixture:account-${index % 3}` : undefined;
      const entry: SessionEntry = {
        sessionId: key,
        updatedAt: 1,
        authProfileOverride,
        activitySummary: {
          version: 1,
          formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
          text: "Earlier work.",
          updatedAt: 1,
          sessionId: key,
          generation: null,
          maxSeq: 1,
          leafEntryId: null,
          coveredMessages: 1,
          totalMessages: 1,
          omittedContent: false,
        },
      };
      return { key, agentId, entry };
    }),
  );
  const drainQueue = async () => {
    const drained = createDeferred();
    let remaining = sessions.length;
    onRead = () => {
      if (--remaining === 0) {
        drained.resolve();
      }
    };
    for (const { key, agentId } of sessions) {
      service.handleEvent({
        sessionKey: key,
        agentId,
        runId: key,
        seq: 1,
        ts: 1,
        stream: "lifecycle",
        data: { phase: "end" },
      });
    }
    await withinTest(drained.promise, signal);
  };

  try {
    setRuntimeConfigSnapshot(cfg);
    for (const { key, agentId, entry } of sessions) {
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
      const completion = service.beginCompletion({ key, agentId, storePath }, entry);
      expect(completion).toBeDefined();
      completion?.release();
    }
    cfg.agents!.defaults!.utilityModel = { fallbacks: ["fixture/replacement"] };
    setRuntimeConfigSnapshot(cfg);
    catalogReads.mockClear();
    await drainQueue();
    expect(readSource).toHaveBeenCalledTimes(sessions.length);
    expect(catalogReads).toHaveBeenCalledTimes(agentIds.length * 3);
    await drainQueue();
    expect(readSource).toHaveBeenCalledTimes(sessions.length * 2);
    expect(catalogReads).toHaveBeenCalledTimes(agentIds.length * 3);
  } finally {
    await service.dispose();
    await scheduler.stop();
  }
});
