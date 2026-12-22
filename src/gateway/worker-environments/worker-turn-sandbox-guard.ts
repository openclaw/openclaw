import type { SessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import { requiredSandboxDevicePlacementError } from "./placement-destination.js";
import type { resolvePlacementIdentity } from "./worker-turn-admission.js";
import type { WorkerTurnLauncherOptions } from "./worker-turn-launcher.types.js";
export async function prepareWorkerSandboxGuard(
  identity: ReturnType<typeof resolvePlacementIdentity>,
  turn: Parameters<SessionPlacementAdmissionProvider["executeTurn"]>[1],
  assertCurrent: () => void,
  options: WorkerTurnLauncherOptions,
) {
  const reader = getReplyOperationSessionReader(turn.replyOperation);
  const placementEntry = await readSessionEntryReadOnlyInWorker(
    {
      ...identity,
      storePath: reader?.database.path ?? resolveSessionStorePathForScope(identity),
    },
    assertCurrent,
    reader,
  );
  if (placementEntry?.sessionId !== identity.sessionId) {
    throw new Error("Worker turn session source is unavailable; retry.");
  }
  return (environmentId?: string | null) => {
    const sandboxError = requiredSandboxDevicePlacementError(
      placementEntry.sandbox,
      Boolean(
        placementEntry.sandbox === "required" &&
        environmentId &&
        options.environments.get(environmentId)?.providerId === DEVICE_WORKER_PROVIDER_ID,
      ),
      turn.config?.cloudWorkers?.requiredProfile,
    );
    if (sandboxError) {
      throw new Error(sandboxError);
    }
  };
}
