import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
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
  discardGeneration?: number,
): Promise<void> {
  startup.pause(session.key, t("sessionsView.initialTurnPausedByWorkerStop"), recoveryAccess);
  await client.request(
    "sessions.reclaim",
    {
      key: session.key,
      ...(session.agentId ? { agentId: session.agentId } : {}),
      ...(discardGeneration === undefined
        ? {}
        : { discardUnsaved: { expectedGeneration: discardGeneration } }),
    },
    { timeoutMs: null },
  );
}

export function discardUnsavedGeneration(
  row: Pick<GatewaySessionRow, "placement" | "deviceFolder"> | undefined,
): number | undefined {
  const placement = row?.placement;
  return placement?.state === "active" && placement.runner?.kind === "device" && !row?.deviceFolder
    ? placement.generation
    : undefined;
}

export function stopCloudWorkerMessage(
  action: CloudWorkerStopAction,
  discardGeneration: number | undefined,
): string {
  const description = t(`${action.copyKey}Description`);
  return discardGeneration === undefined
    ? description
    : `${description} ${t("sessionsView.stopDiscardsUnsaved")}`;
}
