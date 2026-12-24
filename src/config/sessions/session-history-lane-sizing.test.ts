import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseEngineSelection } from "../../infra/database-engine/types.js";

const GIB = 1024 * 1024 * 1024;
const host = vi.hoisted(() => ({
  cpus: 16,
  totalMemoryBytes: 8 * 1024 * 1024 * 1024,
  limitBytes: 0,
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => host.cpus,
  totalmem: () => host.totalMemoryBytes,
}));
vi.mock("../../infra/host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/host-memory.js")>()),
  readProcessMemoryLimitBytes: () => host.limitBytes,
}));

afterEach(async () => {
  host.cpus = 16;
  host.totalMemoryBytes = 8 * GIB;
  host.limitBytes = 0;
  const { resetDatabaseEngineSelectionForTest } =
    await import("../../infra/database-engine/context.test-support.js");
  resetDatabaseEngineSelectionForTest();
  vi.resetModules();
});

function selection(agent: "sqlite" | "postgres"): DatabaseEngineSelection {
  return {
    effectiveEngines: {
      state: agent,
      agent,
      workboard: agent,
      logbook: agent,
      "team-reports": agent,
      quarantine: agent,
      "managed-update": agent,
      "package-activation": agent,
    },
    ...(agent === "postgres"
      ? { postgres: { connection: "postgres://fixture", schemaPrefix: "fixture" } }
      : {}),
  };
}

it.each([
  ["sqlite", 8 * GIB, 2],
  ["sqlite", 64 * GIB, 6],
  ["postgres", 8 * GIB, 4],
] as const)(
  "sizes the history lane from the %s engine installed after import (%i bytes -> %i)",
  async (engine, totalMemoryBytes, expected) => {
    host.totalMemoryBytes = totalMemoryBytes;
    const { historyLane, transcriptSearchLane } =
      await import("./session-transcript-worker-resources.js");
    const { installDatabaseEngineSelection } =
      await import("../../infra/database-engine/context.js");
    installDatabaseEngineSelection(selection(engine));

    expect(historyLane.pool.getSnapshot().maxWorkers).toBe(expected);
    expect(transcriptSearchLane.pool.getSnapshot().maxWorkers).toBe(2);
  },
);
