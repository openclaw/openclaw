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
  const args = [
    ...command.programArguments.slice(0, entryIndex + 1),
    ...(profile ? ["--profile", profile] : []),
    ...argv.slice(2),
  ];
  return `The local Gateway's CLI supports this database. Run: ${args.map(quoteCliArg).join(" ")}`;
}
