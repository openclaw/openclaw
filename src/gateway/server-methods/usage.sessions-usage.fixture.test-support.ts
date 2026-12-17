import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { workerTaskPoolEntrypoints } from "../../infra/worker-task-pool-runtime.test-support.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import type {
  PoolFixtureInput,
  PoolFixtureResult,
} from "../../infra/worker-task-pool.test-support.js";
import { createUsageSessionStoreFixture } from "./usage.test-support.js";

export const BASE_USAGE_RANGE = { startDate: "2026-02-01", endDate: "2026-02-02", limit: 10 };

export function createUsageConfig(): OpenClawConfig {
  return {
    session: {},
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {}, opus: {} },
    },
  };
}

export function createCapacityFamilies(firstCount: number, secondCount: number) {
  const storePath =
    "/tmp/synthetic-usage-admission/retained-team-shaped-session-cost-usage-fixture/agents/opus/agent/openclaw-agent.sqlite";
  const families = [
    { prefix: "capacity-first", count: firstCount },
    { prefix: "capacity-second", count: secondCount },
  ].map(({ prefix, count }) => ({
    key: `agent:opus:${prefix}`,
    ids: Array.from({ length: count }, (_, index) => `${prefix}-${index}`),
  }));
  const rows = families.flatMap(({ ids }) =>
    ids.map((sessionId) => ({
      sessionId,
      sessionFile: `sqlite:opus:${sessionId}:${storePath}`,
      mtime: 1000,
    })),
  );
  const projection = createUsageSessionStoreFixture(
    Object.fromEntries(
      families.map(({ key, ids }) => [
        key,
        { sessionId: ids[0]!, updatedAt: 1000, usageFamilyKey: key, usageFamilySessionIds: ids },
      ]),
    ),
    families.map(({ key }) => [key, "opus"] as const),
  );
  return { rows, projection };
}

export function occupyUsageWorkerCapacity(backgroundBytes: number) {
  const pool = new WorkerTaskPool<PoolFixtureInput, PoolFixtureResult>({
    workerUrl: resolveRuntimeWorkerUrl(workerTaskPoolEntrypoints.worker),
    maxWorkers: 2,
    idleTimeoutMs: 0,
  });
  const release = createDeferred();
  const background = pool.run(
    async () => {
      await release.promise;
      return { label: "background usage reports" };
    },
    { inputBytes: backgroundBytes },
  );
  const backgroundOutcome = Promise.allSettled([background]);
  return {
    pool,
    close: async () => {
      release.resolve();
      await backgroundOutcome;
      await pool.close();
    },
  };
}
