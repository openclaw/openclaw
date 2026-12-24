import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { assertOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import {
  legacyAgentKeyPrefix,
  readComparisonClaim,
} from "./legacy-main-session-migration-claims.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import type {
  SessionRetirementReadResult,
  SessionRetirementReadWorkerInput,
} from "./session-retirement-read.types.js";

function findAgentSessionKey(
  database: OpenClawAgentReadOnlyDatabase,
  agentId: string,
): string | undefined {
  const query = getSessionKysely(database.db)
    .selectFrom("session_nodes")
    .select("session_key")
    .where("session_key", "<", "agent;")
    .orderBy("session_key")
    .limit(1);
  let after = "agent:";
  for (;;) {
    const key = executeSqliteQueryTakeFirstSync(
      database.db,
      query.where("session_key", ">", after),
    )?.session_key;
    if (key === undefined || legacyAgentKeyPrefix(key, agentId)) {
      return key;
    }
    const owner = key.slice(0, key.indexOf(":", "agent:".length) + 1);
    after = owner && !legacyAgentKeyPrefix(`${owner}key`, agentId) ? `${owner.slice(0, -1)};` : key;
  }
}

export function readSessionRetirementInWorker(
  input: SessionRetirementReadWorkerInput,
): SessionRetirementReadResult {
  const request = input.request;
  const result = withOpenClawAgentDatabaseReadOnly(
    (database): SessionRetirementReadResult => {
      assertOpenClawAgentDatabaseIdentity(database, input.expectedIdentity);
      if (request.operation === "keys") {
        const query = getSessionKysely(database.db)
          .selectFrom("session_nodes")
          .select("session_key");
        return {
          operation: "keys",
          keys: executeSqliteQuerySync(
            database.db,
            request.ordered ? query.orderBy("session_key") : query,
          ).rows.map((row) => row.session_key),
        };
      }
      if (request.operation === "agent-key") {
        return { operation: "agent-key", key: findAgentSessionKey(database, request.agentId) };
      }
      return {
        operation: "comparison-claims",
        claims: request.keys.flatMap(({ key, canonicalKey }) => {
          const claim = readComparisonClaim(database, request.store, key, canonicalKey);
          return claim ? [claim] : [];
        }),
      };
    },
    { ...input.database, env: cloneEnvWithPlatformSemantics(input.env) },
  );
  return result.found
    ? result.value
    : request.operation === "keys"
      ? { operation: "keys", keys: [] }
      : request.operation === "agent-key"
        ? { operation: "agent-key" }
        : { operation: "comparison-claims", claims: [] };
}
