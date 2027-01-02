import { mkdirSync, symlinkSync } from "node:fs";
import { StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import {
  observeHostDataSql,
  observeSqliteReadSql,
} from "../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import {
  deleteSessionEntryLifecycle,
  patchSessionEntryCore,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import * as publications from "../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import { retainSessionEntryWorkerPublication } from "../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import { setCanonicalSqliteSessionMainKey } from "../config/sessions/session-canonical-key.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.native.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureUserProfilesSchema } from "../state/user-profiles-schema.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { withSessionMutationCommitGuard } from "./server-methods/session-mutation-guards.js";
import type { SessionMutationAuthorization } from "./server-methods/types.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { resolveSessionMutationAuthorizationAsync } from "./session-sharing-authorization-async.js";
import * as preparation from "./session-sharing-preparation.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";
import { composePlacementAuthorization } from "./worker-environments/placement-authorization.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import { advancePlacementFixtureToActive } from "./worker-environments/placement-test-fixtures.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "retains dispatch across first-turn writes but rejects replacement and deletion (resident: %s)",
  (resident) =>
    withSharingState(async ({ cfg, seed, materialize }) => {
      setRuntimeConfigSnapshot(cfg);
      const { scope, shared, capture } = seed(
        "agent:main:dashboard:dispatch-metadata",
        "fresh-dispatch",
        "write",
      );
      await materialize(resident);
      const authorization = await capture("sessions.dispatch");
      const grant = await authorization.prepareWorkerGrant!();
      const pendingErrors: unknown[] = [];
      const retain = publications.retainSessionEntryWorkerPublication;
      const publicationSpy = vi
        .spyOn(publications, "retainSessionEntryWorkerPublication")
        .mockImplementation((params) => {
          const publication = retain(params);
          return {
            ...publication,
            begin(...args) {
              publication.begin(...args);
              try {
                grant.assertCurrent();
              } catch (error) {
                pendingErrors.push(error);
              }
            },
          };
        });
      try {
        grant.assertCurrent();
        await patchSessionEntryCore(scope, () => ({ lastReadAt: Date.now() }));
        grant.assertCurrent();
        await patchSessionEntryCore(scope, () => ({
          systemSent: true,
          sessionStartedAt: Date.now(),
          clientCapabilities: ["tool-events"],
        }));
        grant.assertCurrent();
        await patchSessionEntryCore(scope, () => ({
          activeWriterRunId: "first-run",
          lifecycleRunId: "first-run",
        }));
        grant.assertCurrent();
        expect(pendingErrors).toEqual([]);
        publicationSpy.mockRestore();
        replaceSessionEntrySync(scope, { ...shared, sessionId: "replacement" });
        expect(() => grant.assertCurrent()).toThrow("session changed before sessions.dispatch");
      } finally {
        await grant.release();
      }
      const replacement = await capture("sessions.dispatch");
      const replacementGrant = await replacement.prepareWorkerGrant!();
      try {
        await deleteSessionEntryLifecycle({
          agentId: scope.agentId,
          storePath: scope.storePath ?? resolveDefaultSessionStorePath(scope.agentId),
          target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
          archiveTranscript: false,
        });
        expect(() => replacementGrant.assertCurrent()).toThrow(
          "session changed before sessions.dispatch",
        );
      } finally {
        await replacementGrant.release();
      }
    }),
);

type Request = Parameters<typeof resolveSessionMutationAuthorizationAsync>[0];
async function withSharingState(
  run: (fixture: ReturnType<typeof sharingFixture>) => Promise<void>,
  foreground = false,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    ensureUserProfilesSchema({});
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    using resources = new DisposableStack();
    if (foreground) {
      resources.defer(retainSessionListForegroundWork());
    }
    using authorizations = new DisposableStack();
    using fixture = sharingFixture(state, authorizations);
    await run(fixture);
  });
}
function sharingFixture(state: OpenClawTestState, authorizations: DisposableStack) {
  const cfg = rolePolicyConfig();
  let projection: Awaited<ReturnType<typeof createSessionRowProjection>> | undefined;
  return {
    state,
    cfg,
    [Symbol.dispose]: () => projection?.dispose(),
    materialize: async (resident: boolean) => {
      projection = resident ? await createSessionRowProjection({ cfg }) : undefined;
      await projection?.ensureMaterialized();
    },
    refresh: () => projection?.ensureMaterialized(),
    seed: (sessionKey: string, sessionId: string, role: "view" | "write" = "view") => {
      const scope = { agentId: "main", sessionKey, storePath: cfg.session?.store };
      const shared = { sessionId, updatedAt: 1, visibility: "shared" as const };
      replaceSessionEntrySync(scope, shared);
      const client = roleClient(role, sessionId);
      const identityId = client.authenticatedUserProfile!.profileId;
      if (role === "view") {
        addSessionMember(scope, { identityId, addedBy: "test-owner" });
      }
      const context = bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => cfg }),
        () => projection,
      );
      const authorize = async (
        method: string,
        requestParams: Request["requestParams"],
        expectedTarget?: Request["expectedTarget"],
      ) => {
        const result = await resolveSessionMutationAuthorizationAsync({
          client,
          context,
          method,
          requestParams,
          expectedTarget,
        });
        authorizations.defer(() => result.authorization?.release?.());
        return result;
      };
      return {
        scope,
        shared,
        authorize,
        capture: async (
          method = "chat.send",
          expectedTarget?: Request["expectedTarget"],
          requestParams: Request["requestParams"] = method === "chat.send"
            ? { sessionKey }
            : { key: sessionKey },
        ) => {
          const result = await authorize(method, requestParams, expectedTarget);
          expect(result.error).toBeNull();
          expect(result.authorization).toBeDefined();
          return result.authorization!;
        },
      };
    },
  };
}

function expectCurrent(authorization: SessionMutationAuthorization, error?: string) {
  const current = expect(() => authorization.assertCurrent());
  if (error) {
    current.toThrow(error);
  } else {
    current.not.toThrow();
  }
}

async function withoutSql<T>(
  run: () => Promise<T>,
  observe: () => { queries: string[]; restore: () => void } = observeHostDataSql,
) {
  const sql = observe();
  using _ = { [Symbol.dispose]: sql.restore };
  const result = await run();
  expect(sql.queries).toEqual([]);
  return result;
}

it("retains sessions.send access during a worker writer update and rejects a visibility change", async () => {
  await withSharingState(async ({ seed }) => {
    const { scope, shared, capture } = seed("agent:main:worker-send", "worker-send");
    const auth = await capture("sessions.send");
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
    const identity = readOpenClawAgentDatabaseIdentity(database).identity;
    if (typeof identity !== "string") {
      throw new Error("Expected durable worker session");
    }
    for (const visibility of ["shared", "draft"] as const) {
      const publication = retainSessionEntryWorkerPublication({
        agentId: scope.agentId,
        storePath: database.path,
        databaseIdentity: identity,
      });
      try {
        const next = { ...shared, activeWriterRunId: "worker-run", visibility };
        publication.beginChanges(
          [scope.sessionKey],
          undefined,
          undefined,
          undefined,
          new Map([[scope.sessionKey, next]]),
        );
        expectCurrent(auth, visibility === "draft" ? "session changed" : undefined);
      } finally {
        publication.settle(undefined, false);
      }
    }
  });
});

it.each(["shared", "draft"] as const)(
  "waits for a save that starts while the parent session is prepared (%s)",
  (visibility) =>
    withSharingState(async ({ seed }) => {
      const parentKey = "agent:main:recovery-parent";
      const { scope, shared, authorize } = seed(
        "agent:main:subagent:recovery-child",
        "recovery-child",
        "write",
      );
      replaceSessionEntrySync(
        { ...scope, sessionKey: parentKey },
        { sessionId: "recovery-parent", updatedAt: 1, visibility: "shared" },
      );
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
      const { identity } = readOpenClawAgentDatabaseIdentity(database);
      if (typeof identity !== "string") {
        throw new Error("Expected a file-backed session database");
      }
      const publication = retainSessionEntryWorkerPublication({
        agentId: scope.agentId,
        storePath: database.path,
        databaseIdentity: identity,
      });
      const next = { ...shared, activeWriterRunId: "resumed-run", visibility };
      const prepare = preparation.prepareSessionMutationFacts;
      vi.spyOn(preparation, "prepareSessionMutationFacts").mockImplementation(async (params) => {
        const facts = await prepare(params);
        if (params.sessionKey === parentKey) {
          publication.beginChanges(
            [scope.sessionKey],
            undefined,
            undefined,
            undefined,
            new Map([[scope.sessionKey, next]]),
          );
          setImmediate(() => {
            replaceSessionEntrySync(scope, next);
            publication.settle(undefined, false);
          });
        }
        return facts;
      });
      const result = await authorize("sessions.subagentRecovery", {
        key: scope.sessionKey,
        parentKey,
      });
      if (visibility === "shared") {
        expect(result.error).toBeNull();
        expectCurrent(result.authorization!);
      } else {
        expect(result.authorization).toBeUndefined();
        expect(result.error?.message).toContain("draft");
      }
    }),
);

function inWriterTransaction(connection: EngineConnection, check: () => void) {
  const db = requireNativeSqliteDatabase(connection);
  db.exec("BEGIN IMMEDIATE");
  try {
    check();
  } finally {
    if (db.isOpen && db.isTransaction) {
      db.exec("ROLLBACK");
    }
  }
}

it("keeps retained Goal Resume access during its successor's writer handoff", () =>
  withSharingState(async ({ seed }) => {
    const sessionKey = "agent:main:goal-resume";
    const { shared, capture } = seed(sessionKey, "goal-resume-session");
    const authorization = await capture("sessions.goal.update", undefined, {
      sessionKey,
      action: "resume",
    });
    const run = authorization.retainForRun!();
    using _ = { [Symbol.dispose]: run.release };
    authorization.release?.();
    const owner = openOpenClawAgentDatabase({ agentId: "main" });
    const { identity } = readOpenClawAgentDatabaseIdentity(owner);
    if (typeof identity !== "string") {
      throw new Error("Expected a file-backed session database");
    }
    const successor = {
      ...shared,
      lifecycleRunId: "successor",
      activeWriterRunId: "successor",
    };
    const assertDuringPublication = (entry: SessionEntry, check: () => void) => {
      const publication = retainSessionEntryWorkerPublication({
        agentId: "main",
        storePath: owner.path,
        databaseIdentity: identity,
      });
      publication.begin(
        [sessionKey],
        [],
        [],
        [sessionKey],
        undefined,
        new Map([[sessionKey, entry]]),
      );
      try {
        check();
      } finally {
        publication.settle(undefined, false);
      }
    };
    assertDuringPublication(successor, () => {
      expect(() => run.assertCurrent()).not.toThrow();
    });
    assertDuringPublication({ ...successor, visibility: "draft" }, () => {
      expect(() => run.assertCurrent()).toThrow("session changed before sessions.goal.update");
    });
  }));

it.each(["resident", "fixed", "alias"] as const)(
  "retains %s connection-bound worker grants without main-thread reads",
  (mode) =>
    withSharingState(async ({ state, cfg, seed, materialize }) => {
      if (mode === "fixed") {
        cfg.session = { store: state.statePath("legacy", "sessions.json") };
      } else if (mode === "alias") {
        const directory = state.statePath("physical");
        const alias = state.statePath("selected");
        mkdirSync(directory);
        symlinkSync(directory, alias, "junction");
        cfg.session = { store: `${alias}/sessions.json` };
      }
      const sessionKey = "agent:main:worker-grant";
      const sessionId = "worker-grant-session";
      const { capture } = seed(sessionKey, sessionId);
      await materialize(mode === "resident");
      const captured = await capture("sessions.move");
      let connected = true;
      const authorization = withSessionMutationCommitGuard(
        captured,
        () => {
          if (!connected) {
            throw new Error("Placement request connection closed");
          }
        },
        undefined,
      )!;
      using _ = { [Symbol.dispose]: () => captured.release?.() };
      const grant = await withoutSql(async () => {
        const messages = vi.spyOn(Worker.prototype, "postMessage");
        using resources = new DisposableStack();
        resources.defer(() => messages.mockRestore());
        const prepared = await authorization.prepareWorkerGrant!();
        if (mode === "resident") {
          expect(messages).not.toHaveBeenCalled();
        }
        return prepared;
      });
      await using grantCleanup = new AsyncDisposableStack();
      grantCleanup.defer(() => grant.release());
      captured.release?.();
      const database = openOpenClawStateDatabase();
      const placements = createWorkerSessionPlacementStore({ database });
      const {
        generation,
        environmentId,
        activeOwnerEpoch: ownerEpoch,
      } = await advancePlacementFixtureToActive(placements, database, {
        agentId: "main",
        sessionKey,
        sessionId,
      });
      const authorize = composePlacementAuthorization(
        Object.assign(() => authorization.assertCurrent(), {
          assertWorkerGrant: grant.assertCurrent,
          assertWorkerLifetime: grant.assertLifetimeCurrent,
        }),
        () => {},
      );
      await withoutSql(async () => {
        await placements.beginPlacementMove(
          {
            sessionId,
            source: { generation, environmentId, ownerEpoch },
            target: { kind: "gateway" },
          },
          { assertCurrent: authorize },
        );
      });
      expect(() => grant!.assertCurrent()).not.toThrow();
      connected = false;
      expect(() => grant!.assertCurrent()).toThrow("Placement request connection closed");
      connected = true;
      expect(() => grant!.assertCurrent()).not.toThrow();
    }, true),
);

it.each([false, true])(
  "keeps committed guards current without unrelated entries (resident: %s)",
  (resident) =>
    withSharingState(async ({ seed, materialize, refresh }) => {
      const sessionKey = "agent:main:committed-authorization";
      const { scope, shared, capture } = seed(sessionKey, "original");
      const unrelatedCount = 24;
      for (let index = 0; index < unrelatedCount; index += 1) {
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: `agent:main:unrelated-${index}` },
          {
            sessionId: `unrelated-committed-probe-${index}`,
            updatedAt: 1,
            skillsSnapshot: { prompt: "unrelated saved prompt".repeat(1024), skills: [] },
          },
        );
      }
      await materialize(resident);
      const warm = await capture();
      {
        const messages = vi.spyOn(Worker.prototype, "postMessage");
        using resources = new DisposableStack();
        resources.defer(() => messages.mockRestore());
        await withoutSql(
          async () => {
            for (let turn = 0; turn < 50; turn += 1) {
              await Promise.resolve();
              warm.assertCurrent();
            }
            expect(messages).not.toHaveBeenCalled();
            if (resident) {
              await expect(warm.withCurrent!(() => Promise.resolve())).rejects.toThrow(
                "Sharing authorization consumers must remain synchronous",
              );
            }
          },
          () => observeSqliteReadSql(StatementSync.prototype),
        );
      }
      const prepared = await capture("chat.send", {
        ...scope,
        storePath: resolveDefaultSessionStorePath("main"),
        sessionId: shared.sessionId,
      });
      const authorization = await capture();
      const owner = openOpenClawAgentDatabase({ agentId: "main" });
      registerOpenClawAgentDatabase({ agentId: "main", path: owner.path });
      expectCurrent(authorization);
      await refresh();
      const parse = vi.spyOn(JSON, "parse");
      const unrelatedParses = () =>
        parse.mock.calls.filter(([value]) => value.includes("unrelated-committed-probe-")).length;
      inWriterTransaction(owner.db, () => {
        owner.db
          .prepare("UPDATE session_nodes SET entry_json = ? WHERE session_key = ?")
          .run(JSON.stringify({ ...shared, visibility: "draft" }), sessionKey);
        expectCurrent(authorization);
        expect(unrelatedParses()).toBe(0);
        for (let index = 0; index < 4; index += 1) {
          expectCurrent(authorization);
        }
      });

      replaceSessionEntrySync(scope, { ...shared, visibility: "draft", updatedAt: 2 });
      inWriterTransaction(owner.db, () =>
        expectCurrent(authorization, "session is draft for this connection"),
      );
      replaceSessionEntrySync(scope, { ...shared, updatedAt: 3 });
      inWriterTransaction(owner.db, () => expectCurrent(authorization));
      replaceSessionEntrySync(scope, { ...shared, sessionId: "replacement", updatedAt: 4 });
      inWriterTransaction(owner.db, () => {
        expectCurrent(authorization, "session changed before chat.send");
        expectCurrent(prepared, "session changed before chat.send");
      });
      expect(unrelatedParses()).toBe(0);
    }),
);

it.each(["before", "after"] as const)(
  "revalidates a committed main-key change with a reader first opened %s the uncommitted setter",
  (opened) =>
    withSharingState(async ({ seed }) => {
      const sessionKey = "agent:main:committed-authorization";
      const { capture } = seed(sessionKey, "target", "write");
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: "agent:main:main" },
        { sessionId: "main-session", updatedAt: 1, visibility: "shared" },
      );
      const authorization = await capture();
      const owner = openOpenClawAgentDatabase({ agentId: "main" });
      runOpenClawAgentWriteTransaction(
        () => {
          if (opened === "before") {
            expectCurrent(authorization);
          }
          setCanonicalSqliteSessionMainKey(owner, "work");
          owner.db
            .prepare("UPDATE session_nodes SET parent_session_key = ? WHERE session_key = ?")
            .run("agent:main:unrecorded-parent", "agent:main:main");
          expectCurrent(authorization);
        },
        { agentId: "main" },
      );

      inWriterTransaction(owner.db, () => expectCurrent(authorization));
      owner.db
        .prepare("UPDATE session_nodes SET parent_session_key = NULL WHERE session_key = ?")
        .run("agent:main:main");
      inWriterTransaction(owner.db, () => expectCurrent(authorization));
    }),
);
