import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import { prepareSessionTranscriptHydration } from "../../../config/sessions/session-transcript-hydration.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  trackSessionControllerSourceWork,
  type SessionControllerInput,
} from "../../../sessions/session-controller.mailbox.js";
import { readEmbeddedMessageDeliveryFact } from "../../embedded-agent-message-delivery.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import { normalizeMessageToolIdempotencyKeyPart } from "../../tools/message-tool-idempotency.js";
import type { SubagentCompletionDeliveryState } from "./subagent-registry-read.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const REQUESTER_TURN_SCAN_EVENTS = 200;

export function observeSubagentRequesterDelivery(
  input: SessionControllerInput,
  record: (
    fact: NonNullable<SubagentCompletionDeliveryState["requesterDelivery"]>,
  ) => Promise<void>,
): () => Promise<void> | undefined {
  let consumption: Promise<void> | undefined;
  input.onTranscriptCommitted = (runId) => {
    consumption ??= record({ state: "consumed", runId, at: Date.now() });
    trackSessionControllerSourceWork(input, consumption);
    return consumption;
  };
  return () => consumption?.catch(() => undefined);
}

/**
 * Whether the parent turn that consumed this result sent the user its final reply. A restart drops
 * the turn's delivery result, but its transcript keeps the host's receipt on each `message` result,
 * for a send, a reply or a reaction. A runtime that stores no receipt still leaves the send mirror.
 */
export async function readSubagentRequesterTurnFinal(
  cfg: OpenClawConfig,
  entry: SubagentRunRecord,
): Promise<boolean> {
  const receipt = entry.delivery?.requesterDelivery;
  const agentId = resolveSubagentRequesterAgentId(cfg, entry);
  if (receipt?.state !== "consumed" || !agentId) {
    return false;
  }
  const inputKey = `${receipt.runId}:user`;
  const sendKeyPrefix = `${normalizeMessageToolIdempotencyKeyPart(receipt.runId)}:message-tool:`;
  const sessionKey = entry.requesterSessionKey;
  try {
    const storePath = resolveSessionStorePathForScope({
      agentId,
      sessionKey,
      storePath:
        entry.requesterStorePath ?? resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    });
    const session = await readSessionEntryReadOnlyInWorker({ agentId, sessionKey, storePath });
    if (!session?.sessionId) {
      return false;
    }
    const events = await prepareSessionTranscriptHydration({
      agentId,
      sessionKey,
      sessionId: session.sessionId,
      storePath,
    }).readRecentActiveEvents(REQUESTER_TURN_SCAN_EVENTS);
    let inTurn = false;
    for (const event of events) {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      const key = message?.idempotencyKey;
      if (message?.role === "user") {
        // A message steered into the running turn does not end it.
        const steered = asOptionalRecord(message["__openclaw"])?.steerTargetRunId;
        inTurn = key === inputKey || (inTurn && typeof steered === "string");
        continue;
      }
      const delivery = asOptionalRecord(message?.details)?.messageDelivery;
      const mirror = asOptionalRecord(message?.openclawDeliveryMirror);
      if (
        (inTurn &&
          message?.role === "toolResult" &&
          readEmbeddedMessageDeliveryFact(delivery)?.sourceReplyDelivered) ||
        // Only an interim send is mirrored as not final.
        (message?.model === "delivery-mirror" &&
          typeof key === "string" &&
          key.startsWith(sendKeyPrefix) &&
          mirror?.final !== false)
      ) {
        return true;
      }
    }
  } catch (error) {
    if (hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
  }
  return false;
}
