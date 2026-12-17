import { resolveCliExecutableIdentity } from "../cli-executable-identity.js";
import type { PreparedCliRunContext } from "./types.js";

export async function stageCliUserSettings(
  context: PreparedCliRunContext,
  env: Record<string, string>,
  captureKey: string | undefined,
  cleanupCapture: (() => Promise<void>) | undefined,
): Promise<(() => Promise<void>) | undefined> {
  const { params, preparedBackend } = context;
  const { prepareUserSettingsAttempt } = preparedBackend;
  const restricted = params.cliToolAvailability !== undefined;
  if (!prepareUserSettingsAttempt || (!restricted && params.isolatedCompletion === true)) {
    return cleanupCapture;
  }
  const attempt = await prepareUserSettingsAttempt({
    backendPreparedEnv: preparedBackend.backendPreparedEnv,
    restricted,
    resolvePackageVersion: async () => {
      const identity = await resolveCliExecutableIdentity({
        command: preparedBackend.backend.command,
        cwd: context.cwd ?? context.workspaceDir,
        env,
        ...(context.backendResolved.runtimeArtifact
          ? { runtimeArtifact: context.backendResolved.runtimeArtifact }
          : {}),
      });
      const artifact = identity?.runtimeArtifact;
      return artifact?.kind === "package-tree" ? artifact.packageVersion : undefined;
    },
    ...(captureKey ? { captureKey } : {}),
  });
  if (!attempt) {
    return cleanupCapture;
  }
  Object.assign(env, attempt.env);
  return async () => {
    await Promise.all([cleanupCapture?.(), attempt.cleanup()]);
  };
}
