import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { requireNodeSqlite } from "./node-sqlite.js";

export async function seedIncompatibleUpdateTargetSchemaFixture(params: {
  env: NodeJS.ProcessEnv;
  agentId?: string;
}) {
  const agentId = params.agentId ?? "main";
  openOpenClawStateDatabase({ env: params.env });
  const agentPath = openOpenClawAgentDatabase({ agentId, env: params.env }).path;
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(agentPath);
  try {
    database.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION + 1};`);
  } finally {
    database.close();
  }
  return {
    agentPath,
    targetSchemaVersions: {
      state: OPENCLAW_STATE_SCHEMA_VERSION,
      agent: OPENCLAW_AGENT_SCHEMA_VERSION,
    },
  };
}
