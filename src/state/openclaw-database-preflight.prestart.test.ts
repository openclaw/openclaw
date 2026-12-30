import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { createSqliteFamilyEngines } from "../infra/database-engine/selection-fixture.test-support.js";
import type { DatabaseEngineSelection } from "../infra/database-engine/types.js";
import { databaseFixture, openRawDatabase } from "./database-preflight-fixtures.test-support.js";
import { prestartGatewayStateSchemaReader } from "./openclaw-agent-schema-inspection-worker.js";
import { preflightOpenClawDatabaseSchemas } from "./openclaw-database-preflight.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import type { StateSchemaInspection } from "./openclaw-state-schema-preflight.js";

type StateReply = { type: "stateBootstrap.inspect"; inspection: StateSchemaInspection };
const stateRead = vi.hoisted(() => vi.fn<() => Promise<StateReply>>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: vi.fn(actual.fork) };
});
vi.mock("./openclaw-state-db-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-state-db-readonly.js")>()),
  executeExistingOpenClawStateRead: stateRead,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const stateReply = (): StateReply => ({
  type: "stateBootstrap.inspect",
  inspection: {
    schemas: { incompatible: [], indeterminate: [] },
    registeredDatabases: [],
    deletionJournal: { status: "empty" },
    inspectionErrors: [],
  },
});

function beginPreflight(agentEngine: "postgres" | "sqlite", signal?: AbortSignal) {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("preflight-prestart-") };
  const statePath = resolveOpenClawStateSqlitePath(env);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, "synthetic PostgreSQL store anchor");
  const selection: DatabaseEngineSelection = {
    effectiveEngines: createSqliteFamilyEngines({ state: "postgres", agent: agentEngine }),
    postgres: { connection: "postgresql://unused.invalid/preflight", schemaPrefix: "preflight" },
  };
  return withDatabaseEngineSelection(selection, () =>
    preflightOpenClawDatabaseSchemas(
      { env, signal, requireStartupMigrationReadiness: true },
      "runtime",
    ),
  );
}

it.each(["postgres", "sqlite"] as const)(
  "starts only the PostgreSQL agent reader before state discovery and closes it for zero targets (%s)",
  async (agentEngine) => {
    const state = createDeferred<StateReply>();
    stateRead.mockReset().mockReturnValue(state.promise);
    vi.mocked(fork).mockClear();
    const preflight = beginPreflight(agentEngine);
    try {
      expect(stateRead).toHaveBeenCalledOnce();
      expect(fork).toHaveBeenCalledTimes(agentEngine === "postgres" ? 1 : 0);
      const child = vi.mocked(fork).mock.results[0]?.value;
      const closed = vi.fn();
      child?.once("close", closed);
      state.resolve(stateReply());
      await expect(preflight).resolves.toEqual({ incompatible: [], indeterminate: [] });
      expect(fork).toHaveBeenCalledTimes(agentEngine === "postgres" ? 1 : 0);
      expect(closed).toHaveBeenCalledTimes(agentEngine === "postgres" ? 1 : 0);
    } finally {
      state.resolve(stateReply());
      await preflight.catch(() => {});
    }
  },
);

it("joins the unused PostgreSQL reader when startup aborts during state discovery", async () => {
  const state = createDeferred<StateReply>();
  stateRead.mockReset().mockReturnValue(state.promise);
  vi.mocked(fork).mockClear();
  const controller = new AbortController();
  const preflight = beginPreflight("postgres", controller.signal);
  const reason = new Error("startup stopped during state discovery");
  try {
    expect(fork).toHaveBeenCalledOnce();
    const child = vi.mocked(fork).mock.results[0]?.value;
    const closed = vi.fn();
    child.once("close", closed);
    const rejected = expect(preflight).rejects.toBe(reason);
    controller.abort(reason);
    state.reject(reason);
    await rejected;
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    state.resolve(stateReply());
    await preflight.catch(() => {});
  }
});

it("checks the agent database in the same process as shared state on Gateway restart", async () => {
  const fixture = databaseFixture(tempDirs.make("preflight-restart-"));
  fixture.agent();
  fixture.close();
  vi.mocked(fork).mockClear();
  const onAgentInspection = vi.fn();
  await fixture.ready({}, "gateway-startup", { onAgentInspection });
  expect(fork).toHaveBeenCalledOnce();
  expect(onAgentInspection).toHaveBeenCalledWith(
    expect.objectContaining({ schemaInspectionCount: 1 }),
  );
});

it("joins an early SQLite schema reader when startup ends before inspection", async () => {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("preflight-unused-state-reader-") };
  const statePath = resolveOpenClawStateSqlitePath(env);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  {
    using database = openRawDatabase(statePath);
    database.exec("CREATE TABLE fixture(value TEXT)");
  }
  vi.mocked(fork).mockClear();

  const closed = vi.fn();
  {
    await using reader = prestartGatewayStateSchemaReader(env);
    expect(reader).toBeDefined();
    const child = vi.mocked(fork).mock.results[0]?.value;
    expect(child?.connected).toBe(true);
    child?.once("close", closed);
  }

  expect(closed).toHaveBeenCalledOnce();
});
