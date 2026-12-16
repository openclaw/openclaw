import { createHash } from "node:crypto";
import {
  captureSqliteNativeRuntimeAdmission,
  requireNodeSqlite,
} from "../infra/sqlite-native-runtime.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { withLegacySubagentMaintenanceProtected } from "./openclaw-state-schema-legacy.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

const integrityPolicyRevision = 3;

export function currentStateDatabaseSealSchema() {
  const version = OPENCLAW_STATE_SCHEMA_VERSION;
  const digest = (sql: string) =>
    createHash("sha256").update(`state${version}`).update(sql).digest("hex");
  const before = withLegacySubagentMaintenanceProtected(OPENCLAW_STATE_SCHEMA_SQL);
  return {
    schema: digest(OPENCLAW_STATE_SCHEMA_SQL),
    additivePredecessor:
      before !== OPENCLAW_STATE_SCHEMA_SQL ? { before: digest(before), version } : undefined,
  };
}

export function sqliteDatabaseSealSchemaFor(kind: "agent" | "state" | "other") {
  requireNodeSqlite();
  const native = captureSqliteNativeRuntimeAdmission();
  const storageIdentity = native?.storageIdentity;
  if (!native || !storageIdentity) {
    return undefined;
  }
  const runtime = [native.runtime.nodeVersion, native.runtime.bunVersion ?? null];
  const legacyStorageIdentity = JSON.stringify([
    native.version,
    storageIdentity.sourceId,
    storageIdentity.compileOptions,
    ...runtime,
  ]);
  const hash = createHash("sha256").update(
    JSON.stringify([integrityPolicyRevision, legacyStorageIdentity, kind]),
  );
  const schema = createHash("sha256").update(kind);
  if (kind !== "state") {
    hash.update(String(OPENCLAW_AGENT_SCHEMA_VERSION));
    hash.update(OPENCLAW_AGENT_SCHEMA_SQL);
    schema.update(String(OPENCLAW_AGENT_SCHEMA_VERSION));
    schema.update(OPENCLAW_AGENT_SCHEMA_SQL);
  }
  if (kind !== "agent") {
    hash.update(String(OPENCLAW_STATE_SCHEMA_VERSION));
    hash.update(OPENCLAW_STATE_SCHEMA_SQL);
    if (kind !== "state") {
      schema.update(String(OPENCLAW_STATE_SCHEMA_VERSION));
      schema.update(OPENCLAW_STATE_SCHEMA_SQL);
    }
  }
  const stateSchema = kind === "state" ? currentStateDatabaseSealSchema() : undefined;
  return {
    version: kind === "agent" ? OPENCLAW_AGENT_SCHEMA_VERSION : undefined,
    additivePredecessor: stateSchema?.additivePredecessor,
    schemaIdentity: hash.digest("hex"),
    identity: {
      runtime: JSON.stringify(runtime),
      sqlite: {
        version: native.version,
        sourceId: storageIdentity.sourceId,
        compileOptions: storageIdentity.compileOptions
          .split(",")
          .filter((option) => !option.startsWith("COMPILER="))
          .join(","),
      },
      schema: stateSchema?.schema ?? schema.digest("hex"),
      policy: integrityPolicyRevision,
    },
  };
}
