import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  closeIdleHistoryDatabaseScopes,
  withHistoryDatabase,
} from "../config/sessions/session-transcript-worker-scopes.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  createOpenClawTestState as createState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { withArtifactPreservingStateReads } from "./artifact-preserving-state-reads.js";
import { closeOpenClawAgentDatabaseByPathAsync as closeAgentDbAsync } from "./openclaw-agent-db-lifecycle.js";
import { OpenClawAgentDatabaseReadOnlyScope as ReadScope } from "./openclaw-agent-db-readonly-scope.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly as readAgentDb,
} from "./openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase as openAgentDb,
  runOpenClawAgentWriteTransaction,
} from "./openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";

let state: OpenClawTestState;
const scopes: ReadScope[] = [];

beforeEach(async () => {
  state = await createState({ scenario: "minimal" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeIdleHistoryDatabaseScopes();
  for (const scope of scopes.splice(0)) {
    scope.close();
  }
  await state.cleanup();
});

function newScope() {
  const scope = new ReadScope();
  scopes.push(scope);
  return scope;
}

it.each([false, true])(
  "honors a matching explicit read scope over an open process-held writer (snapshot=%s)",
  (snapshot) => {
    const options = { agentId: "main", env: state.env };
    const writer = openAgentDb(options);
    const sessionKey = "agent:main:scope-owner";
    writeSessionEntry(writer, sessionKey, { sessionId: "first", updatedAt: 1 });
    const scope = newScope();
    const assertSourceCurrent = vi.fn();

    let firstConnection: EngineConnection | undefined;
    let secondConnection: EngineConnection | undefined;

    scope.run({ agentId: writer.agentId, path: writer.path, assertSourceCurrent }, () => {
      const first = readAgentDb(
        ({ db }) => {
          firstConnection = db;
          return db
            .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
            .get(sessionKey) as { current_session_id: string } | undefined;
        },
        options,
        { snapshot },
      );
      expect(first).toEqual({ found: true, value: { current_session_id: "first" } });
      expect(firstConnection).toBeDefined();
      expect(firstConnection).not.toBe(writer.db);
      expect(scope.hasRetainedConnection).toBe(true);

      writeSessionEntry(writer, sessionKey, { sessionId: "second", updatedAt: 2 });

      const second = readAgentDb(
        ({ db }) => {
          secondConnection = db;
          return db
            .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
            .get(sessionKey) as { current_session_id: string } | undefined;
        },
        options,
        { snapshot },
      );
      expect(second).toEqual({ found: true, value: { current_session_id: "second" } });
      expect(secondConnection).toBe(firstConnection);
    });

    expect(assertSourceCurrent).toHaveBeenCalledTimes(2);
    expect(scope.hasRetainedConnection).toBe(true);

    // Closing the explicit scope leaves the process-held writer open and usable.
    scope.close();
    expect(writer.db.isOpen).toBe(true);
    writeSessionEntry(writer, sessionKey, { sessionId: "third", updatedAt: 3 });

    // Unscoped callers still borrow the process-held writer.
    const unscoped = readAgentDb(({ db }) => db, options, { snapshot });
    expect(unscoped).toEqual({ found: true, value: writer.db });
  },
);

it("keeps explicit scope ownership while the co-located writer holds an open transaction", () => {
  const options = { agentId: "main", env: state.env };
  const writer = openAgentDb(options);
  const sessionKey = "agent:main:tx-owner";
  writeSessionEntry(writer, sessionKey, { sessionId: "committed", updatedAt: 1 });
  const scope = newScope();
  const assertSourceCurrent = vi.fn();

  runOpenClawAgentWriteTransaction((database) => {
    writeSessionEntry(database, sessionKey, { sessionId: "uncommitted", updatedAt: 2 });
    scope.run({ agentId: writer.agentId, path: writer.path, assertSourceCurrent }, () => {
      const duringTx = readAgentDb(
        ({ db }) => ({
          isWriter: db === writer.db,
          row: db
            .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
            .get(sessionKey) as { current_session_id: string } | undefined,
        }),
        options,
      );
      expect(duringTx).toEqual({
        found: true,
        value: { isWriter: false, row: { current_session_id: "committed" } },
      });
    });
  }, options);

  expect(assertSourceCurrent).toHaveBeenCalledOnce();
  expect(scope.hasRetainedConnection).toBe(true);

  scope.run({ agentId: writer.agentId, path: writer.path, assertSourceCurrent }, () => {
    const afterCommit = readAgentDb(
      ({ db }) =>
        db
          .prepare("SELECT current_session_id FROM session_nodes WHERE session_key = ?")
          .get(sessionKey) as { current_session_id: string } | undefined,
      options,
    );
    expect(afterCommit).toEqual({ found: true, value: { current_session_id: "uncommitted" } });
  });
});

it("retains through the matching explicit read scope instead of pinning the open writer", () => {
  const options = { agentId: "main", env: state.env };
  const writer = openAgentDb(options);
  const scope = newScope();
  const assertSourceCurrent = vi.fn();

  let retainedConnection: EngineConnection | undefined;
  scope.run({ agentId: writer.agentId, path: writer.path, assertSourceCurrent }, () => {
    const retained = retainOpenClawAgentDatabaseReadOnly(options);
    expect(retained.found).toBe(true);
    if (!retained.found) {
      throw new Error("Expected retained reader");
    }
    try {
      retainedConnection = retained.database.db;
      expect(retainedConnection).not.toBe(writer.db);
      expect(scope.hasRetainedConnection).toBe(true);
    } finally {
      retained.claim.release();
    }
  });

  expect(assertSourceCurrent).toHaveBeenCalledOnce();
  scope.close();
  expect(retainedConnection?.isOpen).toBe(false);
  expect(writer.db.isOpen).toBe(true);

  // Unscoped retain still pins the process-held writer.
  const unscoped = retainOpenClawAgentDatabaseReadOnly(options);
  expect(unscoped.found).toBe(true);
  if (!unscoped.found) {
    throw new Error("Expected unscoped retained reader");
  }
  try {
    expect(unscoped.database.db).toBe(writer.db);
  } finally {
    unscoped.claim.release();
  }
});

it.each(["read", "retain"] as const)(
  "propagates explicit scope source refusal on %s even when a writer is open",
  (kind) => {
    const options = { agentId: "main", env: state.env };
    const writer = openAgentDb(options);
    const scope = newScope();
    const refusal = new Error("explicit scope source custody revoked");
    const callback = vi.fn();

    expect(() =>
      scope.run(
        {
          agentId: writer.agentId,
          path: writer.path,
          assertSourceCurrent: () => {
            throw refusal;
          },
        },
        () => {
          if (kind === "read") {
            readAgentDb(callback, options);
          } else {
            retainOpenClawAgentDatabaseReadOnly(options);
          }
        },
      ),
    ).toThrow(refusal);
    expect(callback).not.toHaveBeenCalled();
    expect(scope.hasRetainedConnection).toBe(false);
  },
);

it("keeps withHistoryDatabase free of false closedHistoryDatabase replies beside an open writer", async () => {
  const options = { agentId: "main", env: state.env };
  const writer = openAgentDb(options);
  const database = { agentId: writer.agentId, path: writer.path };

  const first = await withHistoryDatabase(database, "session-entry-read", () =>
    readAgentDb(({ db }) => db !== writer.db, options),
  );
  expect(first).toEqual({ ok: true, value: { found: true, value: true } });
  expect(first.closedHistoryDatabase).toBeUndefined();

  const second = await withHistoryDatabase(database, "session-entry-read", () =>
    readAgentDb(({ db }) => db !== writer.db, options),
  );
  expect(second).toEqual({ ok: true, value: { found: true, value: true } });
  expect(second.closedHistoryDatabase).toBeUndefined();
});

it("preserves allowExtension and artifact-preserving fresh-reader semantics inside an active scope", () => {
  const options = { agentId: "main", env: state.env };
  const writer = openAgentDb(options);
  const scope = newScope();

  scope.run({ agentId: writer.agentId, path: writer.path }, () => {
    const ext = readAgentDb(({ db }) => db, options, { allowExtension: true });
    expect(ext.found).toBe(true);
    if (ext.found) {
      expect(ext.value === writer.db).toBe(false);
      expect(ext.value.isOpen).toBe(false);
    }
    expect(scope.hasRetainedConnection).toBe(false);

    const inspected = withArtifactPreservingStateReads(() => readAgentDb(({ db }) => db, options), {
      agentDatabases: true,
    });
    expect(inspected.found).toBe(true);
    if (inspected.found) {
      expect(inspected.value === writer.db).toBe(false);
      expect(inspected.value.isOpen).toBe(false);
    }
    expect(scope.hasRetainedConnection).toBe(false);
  });
});

it("shares the active read scope AsyncLocalStorage across separate module evaluations", async () => {
  const options = { agentId: "main", env: state.env };
  const pathname = resolveOpenClawAgentSqlitePath(options);
  openAgentDb(options);
  await closeAgentDbAsync(pathname);

  const firstScopeModule = await import("./openclaw-agent-db-readonly-scope.js");
  const scope = new firstScopeModule.OpenClawAgentDatabaseReadOnlyScope();
  const assertSourceCurrent = vi.fn();
  try {
    vi.resetModules();
    const secondReadonlyModule = await import("./openclaw-agent-db-readonly.js");
    scope.run({ agentId: "main", path: pathname, assertSourceCurrent }, () => {
      const result = secondReadonlyModule.withOpenClawAgentDatabaseReadOnly(
        ({ db }) => db.isOpen,
        options,
      );
      expect(result).toEqual({ found: true, value: true });
    });
    expect(assertSourceCurrent).toHaveBeenCalledOnce();
    expect(scope.hasRetainedConnection).toBe(true);
  } finally {
    scope.close();
  }
});
