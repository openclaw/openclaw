import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  reserveSessionControllerSource,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { waitForAgentInputAdmission } from "../../../state/agent-database-preparation-context.js";
import {
  buildAnnounceIdFromChildRun,
  buildAnnounceIdempotencyKey,
} from "../../announce-idempotency.js";
import { subagentCompletionSourceId } from "../registry/subagent-controller-inputs.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { captureRequesterFollowupContinuationCaller } from "../requester-cron-authority.js";
import { loadRequesterSessionEntry } from "./subagent-announce-delivery.runtime.js";

export async function reserveSubagentControllerSource(
  entry: SubagentRunRecord,
  reservationId: string,
  protocolRunId?: string,
  continuationCaller?: SessionControllerInput["continuationCaller"],
  options: {
    replaceInactiveTarget?: boolean;
    requester?: Awaited<ReturnType<typeof loadRequesterSessionEntry>>;
    signal?: AbortSignal;
    isOwed?: () => boolean;
    pendingHolds?: () => Promise<void>[];
  } = {},
): Promise<SessionControllerInput | undefined> {
  const requester =
    options.requester ??
    (await loadRequesterSessionEntry(entry.requesterSessionKey, entry.requesterAgentId));
  const { agentId, canonicalKey, storePath } = requester;
  if (!agentId || !requester.entry?.sessionId || !storePath) {
    return undefined;
  }
  const target = captureSessionTarget({
    storeScope: storePath,
    physicalStorePath: requester.physicalStorePath,
    sessionKey: canonicalKey,
    aliases: [entry.requesterSessionKey],
    agentId,
    incarnation: requester.entry.sessionId,
  });
  return withPluginRuntimeGatewayContextResolver(getGatewayContextResolver(entry), async () => {
    const preparation = waitForAgentInputAdmission(agentId, {
      cfg: requester.cfg,
      sessionKey: canonicalKey,
      storePath,
      signal: options.signal,
    });
    if (preparation) {
      await preparation;
      options.signal?.throwIfAborted();
    }
    for (let holds = options.pendingHolds?.(); holds?.length; holds = options.pendingHolds?.()) {
      await Promise.all(holds);
      options.signal?.throwIfAborted();
    }
    if (options.isOwed?.() === false) {
      return undefined;
    }
    return reserveSessionControllerSource(canonicalKey, {
      reservationId,
      protocolRunId,
      replaceInactiveTarget: options.replaceInactiveTarget,
      continuationCaller,
      policy: { mode: "followup" },
      target,
    });
  });
}

export const reserveSubagentCompletionControllerSource = (
  entry: SubagentRunRecord,
  protocolRunId?: string,
  options: Parameters<typeof reserveSubagentControllerSource>[4] = {},
) =>
  reserveSubagentControllerSource(
    entry,
    subagentCompletionSourceId(entry),
    protocolRunId,
    captureRequesterFollowupContinuationCaller(
      entry,
      protocolRunId ??
        buildAnnounceIdempotencyKey(
          buildAnnounceIdFromChildRun({
            childSessionKey: entry.childSessionKey,
            childRunId: entry.runId,
          }),
        ),
    ),
    options,
  );
