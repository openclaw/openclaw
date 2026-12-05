import { realpath } from "node:fs/promises";
import { prepareDoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { resolveConfigPath } from "../config/paths.js";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { resolveIdentityPathViaExistingAncestor } from "../infra/path-existence.js";
import { OpenClawDatabaseSchemaPreflightError } from "../state/openclaw-database-preflight.messages.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { normalizeProfileName } from "./profile-utils.js";
import { quoteCliArg } from "./quote-cli-arg.js";

/**
 * When this CLI is older than the shared state database, name the CLI of the running
 * macOS Gateway that already uses it. Doctor never runs that CLI itself. `argv` is a
 * Doctor invocation; root `--profile`/`--dev` were already applied to the env.
 */
export async function refuseNewerDoctorDatabaseWithGatewayCli(argv: string[]): Promise<void> {
  const env = process.env;
  if (env.OPENCLAW_UPDATE_IN_PROGRESS || env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH) {
    return;
  }
  try {
    await prepareDoctorDatabasePreflight({ scope: "state", preserveSourceArtifacts: true });
  } catch (error) {
    // Anything we cannot verify keeps Doctor's normal refusal.
    if (!(error instanceof OpenClawDatabaseSchemaPreflightError)) {
      return;
    }
    const blocked = error.incompatibleDatabases.find(
      (database) => database.kind === "state" && database.foundVersion > database.supportedVersion,
    );
    const cli = blocked && (await readGatewayCli(env, blocked.path).catch(() => undefined));
    if (!cli) {
      return;
    }
    const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
    const args = [...cli, ...(profile ? ["--profile", profile] : []), ...argv.slice(2)];
    error.message += `\nThe local Gateway's CLI supports this database. Run: ${args.map(quoteCliArg).join(" ")}`;
    throw error;
  }
}

/** The running Gateway opened this database, so its CLI supports the schema. */
async function readGatewayCli(env: NodeJS.ProcessEnv, database: string) {
  const loaded = await readLoadedLaunchAgentState(env);
  if (!loaded.running || !loaded.launchAgent) {
    return undefined;
  }
  const command = await readCorrespondingLaunchAgentCommand(env, loaded.launchAgent, 5_000);
  if (!command || command.stateIdentityUnverified) {
    return undefined;
  }
  const entryIndex = resolveServiceEntrypointIndex(command.programArguments);
  // The macOS installer selects state through the plist environment, never argv.
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  if (entryIndex === undefined) {
    return undefined;
  }
  const [databasePath, serviceDatabasePath, configPath, serviceConfigPath] = await Promise.all([
    realpath(database),
    realpath(resolveOpenClawStateSqlitePath(serviceEnv)),
    resolveIdentityPathViaExistingAncestor(resolveConfigPath(env)),
    resolveIdentityPathViaExistingAncestor(resolveConfigPath(serviceEnv)),
  ]);
  if (
    normalizeProfileName(serviceEnv.OPENCLAW_PROFILE) !==
      normalizeProfileName(env.OPENCLAW_PROFILE) ||
    databasePath !== serviceDatabasePath ||
    configPath !== serviceConfigPath
  ) {
    return undefined;
  }
  return command.programArguments.slice(0, entryIndex + 1);
}
