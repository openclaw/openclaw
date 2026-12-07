import { realpath } from "node:fs/promises";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { resolveConfigPath } from "../config/paths.js";
import {
  readCorrespondingLaunchAgentCommand,
  readLoadedLaunchAgentState,
} from "../daemon/launchd-runtime.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import { resolveServiceEntrypointIndex } from "../daemon/service-layout.js";
import { resolveIdentityPathViaExistingAncestor } from "../infra/path-existence.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

/**
 * Doctor refused a database newer than this build. When the running macOS Gateway uses the
 * same profile, config file and state database, a build that supports it is already
 * installed: name that Gateway's CLI with the user's arguments. Doctor never runs it.
 */
export async function describeCompatibleGatewayCli(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): Promise<string | undefined> {
  if (env.OPENCLAW_UPDATE_IN_PROGRESS || env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH) {
    return undefined;
  }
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
    realpath(resolveOpenClawStateSqlitePath(env)),
    realpath(resolveOpenClawStateSqlitePath(serviceEnv)),
    resolveIdentityPathViaExistingAncestor(resolveConfigPath(env)),
    resolveIdentityPathViaExistingAncestor(resolveConfigPath(serviceEnv)),
  ]);
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  if (
    normalizeProfileName(serviceEnv.OPENCLAW_PROFILE) !== profile ||
    databasePath !== serviceDatabasePath ||
    configPath !== serviceConfigPath
  ) {
    return undefined;
  }
  // Root `--profile`/`--dev` were stripped from argv into the env at CLI entry.
  const args = [
    ...command.programArguments.slice(0, entryIndex + 1),
    ...(profile ? ["--profile", profile] : []),
    ...argv.slice(2),
  ];
  return `The local Gateway's CLI supports this database. Run: ${args.map(quoteCliArg).join(" ")}`;
}
