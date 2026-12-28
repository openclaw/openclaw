import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { ensureMcpOAuthPendingSchema } from "../state/openclaw-state-db-schema-additive.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { assertOpenClawStateLeaseWorkerOwnedInTransaction } from "../state/openclaw-state-lease-worker.js";
import type { OpenClawStateLeaseIdentity } from "../state/openclaw-state-lease.types.js";
import type {
  WorkerOperationContext,
  WorkerOperationHandlers,
  WorkerOperations,
} from "../state/worker-operation-registry.js";
import {
  projectMcpOAuthAuthorization,
  type McpOAuthAuthorizationReceipt,
} from "./mcp-oauth-authorization-facts.js";
import {
  readMcpOAuthStoreInDatabase,
  replaceMcpOAuthStoreInDatabase,
  MCP_OAUTH_PENDING_STATE_TTL_MS,
  type McpOAuthDatabase,
} from "./mcp-oauth-store.kernel.js";
import { applyMcpOAuthMutation } from "./mcp-oauth-store.mutations.js";
import type {
  McpOAuthMutation,
  McpOAuthPendingEntry,
  McpOAuthSessionRestore,
} from "./mcp-oauth-store.types.js";

type McpOAuthOwnedStore = { storeKey: string; identity: OpenClawStateLeaseIdentity };

function assertStoreLease(
  database: EngineConnection,
  input: McpOAuthOwnedStore,
  stage: "transaction" | "commit" = "transaction",
): void {
  if (input.identity.scope !== "core:mcp-oauth" || input.identity.key !== input.storeKey) {
    throw new Error("MCP OAuth mutation requires its exact store lease");
  }
  assertOpenClawStateLeaseWorkerOwnedInTransaction(database, input.identity, "write", stage);
}

const pendingSchemaDatabases = new WeakSet<EngineConnection>();

function ensurePendingSchema(database: EngineConnection): void {
  if (pendingSchemaDatabases.has(database)) {
    return;
  }
  ensureMcpOAuthPendingSchema(database);
  deferSqlitePostCommitPublication(database, () => pendingSchemaDatabases.add(database));
}

function ownedWrite<Input extends McpOAuthOwnedStore, Result>(
  operation: (database: EngineConnection, input: Input, assertOwned: () => void) => Result,
  pending = false,
) {
  return (input: Input, { open }: WorkerOperationContext): Result => {
    const database = open();
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        const assertOwned = () => assertStoreLease(db, input);
        if (pending) {
          assertOwned();
          ensurePendingSchema(db);
        }
        const result = operation(db, input, assertOwned);
        assertStoreLease(db, input, "commit");
        return result;
      },
      { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    );
  };
}

function deletePending(
  database: EngineConnection,
  storeKey: string,
  assertOwned: () => void,
): void {
  assertOwned();
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<McpOAuthDatabase>(database)
      .deleteFrom("mcp_oauth_pending_authorizations")
      .where("store_key", "=", storeKey),
  );
}

function insertPending(
  database: EngineConnection,
  { state, storeKey, createTime }: McpOAuthPendingEntry,
  assertOwned: () => void,
): void {
  assertOwned();
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<McpOAuthDatabase>(database)
      .insertInto("mcp_oauth_pending_authorizations")
      .values({ state, store_key: storeKey, create_time: createTime }),
  );
}

export const mcpOAuthOperations = {
  "mcpOAuth.read": (input: string, { open }) => readMcpOAuthStoreInDatabase(open().db, input),
  "mcpOAuth.mutate": ownedWrite(
    (database, input: McpOAuthOwnedStore & { mutation: McpOAuthMutation }, assertOwned) => {
      const result = applyMcpOAuthMutation(
        readMcpOAuthStoreInDatabase(database, input.storeKey),
        input.mutation,
      );
      replaceMcpOAuthStoreInDatabase(database, input.storeKey, result.store, assertOwned);
      deferSqliteWorkerCommitReceipt(database, {
        kind: "mcp-oauth-authorization",
        storeKey: input.storeKey,
        authorization: projectMcpOAuthAuthorization(result.store),
      } satisfies McpOAuthAuthorizationReceipt);
      return result;
    },
  ),
  "mcpOAuth.consumePending": ownedWrite(
    (database, input: McpOAuthOwnedStore & { state: string }, assertOwned) => {
      assertOwned();
      return (
        executeSqliteQuerySync(
          database,
          getNodeSqliteKysely<McpOAuthDatabase>(database)
            .deleteFrom("mcp_oauth_pending_authorizations")
            .where("store_key", "=", input.storeKey)
            .where("state", "=", input.state)
            .where("create_time", ">", Date.now() - MCP_OAUTH_PENDING_STATE_TTL_MS),
        ).numAffectedRows === 1n
      );
    },
    true,
  ),
  "mcpOAuth.writePending": ownedWrite(
    (database, input: McpOAuthOwnedStore & { state: string }, assertOwned): void => {
      const kysely = getNodeSqliteKysely<McpOAuthDatabase>(database);
      const now = Date.now();
      assertOwned();
      executeSqliteQuerySync(
        database,
        kysely
          .deleteFrom("mcp_oauth_pending_authorizations")
          .where("create_time", "<=", now - MCP_OAUTH_PENDING_STATE_TTL_MS),
      );
      deletePending(database, input.storeKey, assertOwned);
      insertPending(
        database,
        { state: input.state, storeKey: input.storeKey, createTime: now },
        assertOwned,
      );
    },
    true,
  ),
  "mcpOAuth.restoreSession": ownedWrite(
    (
      database,
      input: McpOAuthOwnedStore & { restore: McpOAuthSessionRestore },
      assertOwned,
    ): void => {
      const { authorizationUrl, session, pending } = input.restore;
      const current = readMcpOAuthStoreInDatabase(database, input.storeKey);
      if (current.lastAuthorizationUrl !== authorizationUrl) {
        return;
      }
      if (authorizationUrl !== session?.lastAuthorizationUrl) {
        deletePending(database, input.storeKey, assertOwned);
        if (pending) {
          insertPending(database, pending, assertOwned);
        }
      }
      if (!session) {
        return;
      }
      const store = {
        ...current,
        codeVerifier: session.codeVerifier,
        lastAuthorizationUrl: session.lastAuthorizationUrl,
        redirectUrl: session.redirectUrl,
        clientInformation: session.clientInformation ?? current.clientInformation,
      };
      replaceMcpOAuthStoreInDatabase(database, input.storeKey, store, assertOwned);
      deferSqliteWorkerCommitReceipt(database, {
        kind: "mcp-oauth-authorization",
        storeKey: input.storeKey,
        authorization: projectMcpOAuthAuthorization(store),
      } satisfies McpOAuthAuthorizationReceipt);
    },
    true,
  ),
  "mcpOAuth.deletePending": ownedWrite(
    (database, input: McpOAuthOwnedStore, assertOwned) =>
      deletePending(database, input.storeKey, assertOwned),
    true,
  ),
  "mcpOAuth.clear": ownedWrite((database, input: McpOAuthOwnedStore, assertOwned): void => {
    replaceMcpOAuthStoreInDatabase(
      database,
      input.storeKey,
      { credentialState: "cleared" },
      assertOwned,
    );
    deletePending(database, input.storeKey, assertOwned);
    deferSqliteWorkerCommitReceipt(database, {
      kind: "mcp-oauth-authorization",
      storeKey: input.storeKey,
      authorization: { authorizationId: null },
    } satisfies McpOAuthAuthorizationReceipt);
  }, true),
  "mcpOAuth.clearPendingPrefix": (input: string, { open }): void => {
    const database = open();
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        ensurePendingSchema(db);
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<McpOAuthDatabase>(db)
            .deleteFrom("mcp_oauth_pending_authorizations")
            .where("store_key", "like", `${input}%`),
        );
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      },
      { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    );
  },
} satisfies WorkerOperationHandlers;

export type McpOAuthWorkerOperations = WorkerOperations<typeof mcpOAuthOperations>;
