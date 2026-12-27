import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationPlacementStartup } from "../app/session-placement-startup.ts";
import { t } from "../i18n/index.ts";
import { registerSessionOrganizationEnglish } from "../i18n/locales/en-session-organization.ts";
import {
  pauseSessionPlacementRecovery,
  readSessionPlacementRecovery,
} from "../lib/sessions/session-placement-recovery.ts";
import type { CloudWorkerStopAction } from "./cloud-worker-stop.ts";

registerSessionOrganizationEnglish();

const recoveryAccess = { readSessionPlacementRecovery, pauseSessionPlacementRecovery };

export async function requestCloudWorkerStop(
  client: Pick<GatewayBrowserClient, "request">,
  session: { key: string; agentId?: string },
  startup: Pick<ApplicationPlacementStartup, "pause">,
  discardUnsavedGeneration?: number,
): Promise<void> {
  startup.pause(session.key, t("sessionsView.initialTurnPausedByWorkerStop"), recoveryAccess);
  await client.request(
    "sessions.reclaim",
    {
      key: session.key,
      ...(session.agentId ? { agentId: session.agentId } : {}),
      ...(discardUnsavedGeneration === undefined
        ? {}
        : { discardUnsaved: { expectedGeneration: discardUnsavedGeneration } }),
    },
    { timeoutMs: null },
  );
}

export function stopCloudWorkerMessage(action: CloudWorkerStopAction): string {
  const description = t(`${action.copyKey}Description`);
  return action.discardUnsavedGeneration !== undefined
    ? `${description} ${t("sessionsView.stopDiscardsUnsaved")}`
    : description;
}
