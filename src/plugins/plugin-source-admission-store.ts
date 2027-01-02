import { isArtifactPreservingStateRead } from "../state/artifact-preserving-state-reads.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { resolveInstalledPluginIndexStateDatabaseOptions } from "./installed-plugin-index-store-path.js";
import { resolvePluginInstallStateRoot } from "./plugin-install-state-root.js";
import { getPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import type { PluginSourceAdmissionPublication } from "./plugin-source-admission.types.js";

export function createPluginSourceAdmissionPublisher(
  options: { env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): ((publication: PluginSourceAdmissionPublication) => Promise<boolean>) | undefined {
  if (isArtifactPreservingStateRead()) {
    return undefined;
  }
  const delegated = getPluginSourceAdmissionPublisher();
  if (delegated) {
    return delegated;
  }
  let context: ReturnType<typeof captureOpenClawStateWorkerContext>;
  try {
    context = captureOpenClawStateWorkerContext(
      resolveInstalledPluginIndexStateDatabaseOptions(options),
    );
  } catch (error) {
    return async () => {
      throw error;
    };
  }
  const { installRoots } = resolvePluginInstallStateRoot(options);
  return async (publication) => {
    if (isArtifactPreservingStateRead()) {
      return false;
    }
    const { runOpenClawStateWorkerOperation } =
      await import("../state/openclaw-state-worker-store.js");
    return (
      (await runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          scope.execute({
            type: "plugins.metadata.sourceAdmission.publish",
            input: { publication, installRoots },
          }),
        { existingOnly: true },
      )) ?? false
    );
  };
}
