import { Session } from "node:inspector/promises";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { sumSampledHeapBytes } from "../../scripts/lib/heap-sampling.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../agents/prepared-model-catalog.js";
import { refreshPreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createSessionMessageSubscriberRegistry } from "./server-chat-state.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import * as recapSource from "./session-activity-summary-source.js";
import { createSessionObserver } from "./session-observer.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { seedProjectionRow } from "./session-row-projection.test-support.js";

const variants = [
  {
    name: "candidate",
    observer: createSessionObserver,
    recaps: createSessionActivitySummaries,
    projection: createSessionRowProjection,
  },
];

it.skipIf(process.env.OPENCLAW_BENCH_SESSION_UTILITY_ROUTE !== "1")(
  "profiles reuse of published utility routes by the observer, recap queue, and resident rows",
  { timeout: 180_000 },
  async ({ signal }) =>
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentIds = Array.from({ length: 6 }, (_, index) => `agent-${index}`);
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            model: "fixture/chat",
            utilityModel: { fallbacks: ["fixture/small"] },
          },
          entries: Object.fromEntries(
            agentIds.map((agentId) => [
              agentId,
              {
                workspace: state.path(`workspaces/${agentId}`),
                agentDir: state.path(`agents/${agentId}/agent`),
              },
            ]),
          ),
        },
        plugins: { enabled: false },
      };
      const sessions = agentIds.flatMap((agentId) =>
        Array.from({ length: 40 }, (_, index) => {
          const sessionId = `${agentId}-route-${index}`;
          return {
            index,
            ...seedProjectionRow(
              sessionId,
              {
                providerOverride: "fixture",
                modelOverride: "chat",
                modelOverrideSource: "user",
                authProfileOverride: `fixture:account-${index % 3}`,
                activitySummary: {
                  version: 1,
                  formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
                  text: "Earlier work.",
                  updatedAt: 1,
                  sessionId,
                  generation: null,
                  maxSeq: 1,
                  leafEntryId: null,
                  coveredMessages: 1,
                  totalMessages: 1,
                  omittedContent: false,
                },
              },
              agentId,
            ),
          };
        }),
      );
      const entries = new Map(sessions.map(({ query, entry }) => [query.key, entry]));
      setRuntimeConfigSnapshot(cfg);
      await prepareSharedAuthStoreOwnership();
      await refreshPreparedModelRuntimeSnapshots(cfg, {
        gatewayLifecycle: true,
        catalogMode: "static",
      });
      expect(
        agentIds.every((agentId) =>
          getPublishedPreparedModelCatalogOwnerSnapshot({ config: cfg, agentId }),
        ),
      ).toBe(true);
      const profiler = new Session();
      profiler.connect();
      let notifyRecap: () => void;
      const source = vi
        .spyOn(recapSource, "readActivitySummarySource")
        .mockImplementation(async (params) => {
          params.assertCurrent();
          await Promise.resolve();
          params.assertCurrent();
          notifyRecap();
          return {
            previous: params.previous,
            snapshot: { totalMessages: 1, snapshot: {} },
            watermark: { generation: null, maxSeq: 1 },
            covered: 1,
            page: { events: [], scannedMessages: 0 },
            notes: [],
            omitted: false,
            verifiedRawSeq: 1,
          };
        });
      const runTrial = async (trial: number, variant: (typeof variants)[number]) => {
        await using cleanup = new AsyncDisposableStack();
        cleanup.defer(retainSessionListForegroundWork());
        const scheduler = createTestGatewayScheduler();
        cleanup.defer(() => scheduler.stop());
        const getConfig = () => cfg;
        const recaps = variant.recaps({ scheduler, getConfig, onChanged: () => {} });
        cleanup.defer(() => recaps.dispose());
        const subscribers = createSessionMessageSubscriberRegistry();
        const observer = variant.observer({
          getConfig,
          subscribers,
          broadcastToConnIds: () => {},
          readSession: (key) => entries.get(key),
          persistDigest: async () => true,
        });
        cleanup.defer(() => observer.disposeAsync());
        const watched = sessions.filter(({ index }) => index < 3);
        observer.setConnectionVisibility("viewer", true);
        for (const { query } of watched) {
          subscribers.subscribe("viewer", query.key)?.commit();
        }
        const projection = await variant.projection({ cfg, getConfig, modelCatalog: [] });
        cleanup.defer(() => projection.dispose());
        await projection.ensureMaterialized();
        for (const { query, entry } of sessions) {
          const storePath = resolveSessionStorePathCore(cfg.session?.store, {
            agentId: query.agentId,
          });
          const completion = recaps.beginCompletion({ ...query, storePath }, entry);
          expect(completion).toBeDefined();
          completion?.release();
        }
        let seq = 0;
        for (const phase of ["fresh", "warm"] as const) {
          await profiler.post("HeapProfiler.startSampling", {
            samplingInterval: 4096,
            includeObjectsCollectedByMajorGC: true,
            includeObjectsCollectedByMinorGC: true,
          });
          const cpu = process.cpuUsage();
          const start = performance.now();
          if (phase === "fresh") {
            cfg.agents!.defaults!.utilityModel = {
              fallbacks: [`fixture/small-${trial}-${variant.name}`],
            };
            setRuntimeConfigSnapshot(cfg);
          }
          const runtimeEvent = (
            query: (typeof sessions)[number]["query"],
            stream: string,
            data: Record<string, unknown>,
          ) => ({
            sessionKey: query.key,
            agentId: query.agentId,
            runId: `${query.key}-${phase}`,
            seq: ++seq,
            ts: 1000 + seq,
            stream,
            data,
          });
          const emit = (stream: string, data: Record<string, unknown>) =>
            Promise.all(
              watched.map(({ query }) =>
                observer.handleEventAsync(runtimeEvent(query, stream, data)),
              ),
            );
          await emit("lifecycle", { phase: "start", startedAt: 1000 });
          for (let round = 0; round < 32; round++) {
            await emit("assistant", { delta: "working" });
          }
          await emit("lifecycle", { phase: "end", endedAt: 1100 });
          const observerMs = performance.now() - start;
          const drained = createDeferred();
          let remaining = sessions.length;
          notifyRecap = () => {
            if (--remaining === 0) {
              drained.resolve();
            }
          };
          for (const { query } of sessions) {
            recaps.handleEvent(runtimeEvent(query, "lifecycle", { phase: "end" }));
            sessionChanges.emit({
              sessionKey: query.key,
              agentId: query.agentId,
              scope: "automation",
            });
          }
          await withinTest(drained.promise, signal);
          await setImmediate();
          await projection.ensureMaterialized();
          const wallMs = performance.now() - start;
          const usage = process.cpuUsage(cpu);
          const { profile } = await profiler.post("HeapProfiler.stopSampling");
          const bytes = sumSampledHeapBytes(profile.head);
          expect(sessions.every(({ query }) => projection.describe(query))).toBe(true);
          if (trial >= 0) {
            console.log(
              "route-bench",
              JSON.stringify({
                trial,
                variant: variant.name,
                phase,
                observerMs,
                wallMs,
                cpuMs: (usage.user + usage.system) / 1000,
                bytes,
              }),
            );
          }
        }
      };

      try {
        for (let trial = -2; trial < 8; trial++) {
          for (const variant of variants) {
            await runTrial(trial, variant);
          }
        }
      } finally {
        source.mockRestore();
        profiler.disconnect();
        clearRuntimeConfigSnapshot();
        await resetPreparedModelRuntimeSnapshotsForTest();
      }
    }),
);
