import { AsyncLocalStorage } from "node:async_hooks";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { callerValue, shouldReplayConfigSelection } from "./config-env-ownership.js";

type RecoveryTarget = {
  profile: string;
  replay: boolean;
  envPort?: string;
  savedPort?: number | string;
  fileProfile?: string;
  container?: string;
};

const snapshotTarget = new AsyncLocalStorage<RecoveryTarget>();

function selectedProfile(env: NodeJS.ProcessEnv): string {
  const profile =
    env.OPENCLAW_CONFIG_PATH?.trim() || env.OPENCLAW_STATE_DIR?.trim()
      ? callerValue(env, "OPENCLAW_PROFILE")
      : env.OPENCLAW_PROFILE;
  return profile?.trim() ?? "";
}

function recoveryTarget(env: NodeJS.ProcessEnv): RecoveryTarget {
  const profile = selectedProfile(env);
  const fileOnly = env.OPENCLAW_CONFIG_PATH?.trim() && !env.OPENCLAW_STATE_DIR?.trim();
  return {
    profile,
    replay: (!profile && Boolean(fileOnly)) || shouldReplayConfigSelection(env),
    envPort: env.OPENCLAW_GATEWAY_PORT?.trim(),
    fileProfile: env.OPENCLAW_PROFILE?.trim(),
    container: callerValue(env, "OPENCLAW_CONTAINER_HINT"),
  };
}

export function captureConfigReadTarget(env: NodeJS.ProcessEnv, fileProfile?: string) {
  const target = recoveryTarget(env);
  return <T>(savedPort: number | string | undefined, validate: () => T): T =>
    snapshotTarget.run(
      {
        ...target,
        fileProfile: fileProfile ?? env.OPENCLAW_PROFILE?.trim(),
        savedPort: savedPort ?? env.OPENCLAW_GATEWAY_PORT?.trim(),
      },
      validate,
    );
}

export function formatConfigRecoveryCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  file?: { profile?: string; port?: number | string },
): string {
  const target = snapshotTarget.getStore() ?? recoveryTarget(env);
  const replay =
    target.replay ||
    (target.profile === "dev" && !target.envPort && (target.savedPort ?? file?.port) !== undefined);
  return formatRecoveryCommand(command, {
    OPENCLAW_PROFILE: replay
      ? undefined
      : target.profile || (target.fileProfile || file?.profile ? "default" : undefined),
    OPENCLAW_CONTAINER_HINT: target.container,
  });
}
