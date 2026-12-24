import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseEngineSelection } from "./database-engine/types.js";
import { resolveSessionHistoryWorkerCount } from "./worker-pool-sizing.js";

const GIB = 1024 * 1024 * 1024;
const host = vi.hoisted(() => ({
  cpus: 8,
  totalMemoryBytes: 8 * 1024 * 1024 * 1024,
  limitBytes: 0,
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => host.cpus,
  totalmem: () => host.totalMemoryBytes,
}));
vi.mock("./host-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./host-memory.js")>()),
  readProcessMemoryLimitBytes: () => host.limitBytes,
}));

afterEach(() => {
  host.cpus = 8;
  host.totalMemoryBytes = 8 * GIB;
  host.limitBytes = 0;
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
  [2, 8 * GIB, 0, 1],
  [8, 8 * GIB, 0, 2],
  [128, 8 * GIB, 0, 2],
  [8, 16 * GIB, 0, 4],
  [16, 16 * GIB, 0, 4],
  [16, 64 * GIB, 0, 6],
  [32, 256 * GIB, 0, 6],
  [32, 256 * GIB, 8 * GIB, 2],
  [32, 256 * GIB, 32 * GIB, 4],
])(
  "scales SQLite history workers by CPUs and effective memory (%i CPUs, %i bytes, limit %i -> %i)",
  (cpus, totalMemoryBytes, limitBytes, expected) => {
    host.cpus = cpus;
    host.totalMemoryBytes = totalMemoryBytes;
    host.limitBytes = limitBytes;
    expect(resolveSessionHistoryWorkerCount(undefined)).toBe(expected);
    expect(resolveSessionHistoryWorkerCount(selection("sqlite"))).toBe(expected);
  },
);

it.each([
  [2, 2],
  [3, 4],
  [128, 4],
])("sizes PostgreSQL history for blocking reads on %i CPUs", (cpus, expected) => {
  host.cpus = cpus;
  expect(resolveSessionHistoryWorkerCount(selection("postgres"))).toBe(expected);
});

it("sizes history from the agent database family", () => {
  const mixed = selection("sqlite");
  expect(
    resolveSessionHistoryWorkerCount({
      ...mixed,
      effectiveEngines: { ...mixed.effectiveEngines, state: "postgres" },
    }),
  ).toBe(2);
  expect(
    resolveSessionHistoryWorkerCount({
      ...mixed,
      effectiveEngines: { ...mixed.effectiveEngines, agent: "postgres" },
    }),
  ).toBe(4);
});
