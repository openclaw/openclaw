// Child process: create the configured PostgreSQL shared state the way a one-shot CLI would.
import fs from "node:fs";
import {
  installDatabaseProcessRole,
  withEngineStoreAdmission,
} from "../infra/database-engine/admission-scope.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";

installDatabaseProcessRole("cli-oneshot");
const config = JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH!, "utf8"));
installDatabaseEngineSelection(await resolveDatabaseEngineSelection(config));
withEngineStoreAdmission(() => openOpenClawStateDatabase());
await closeOpenClawStateDatabaseAsync();
