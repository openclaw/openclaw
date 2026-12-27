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
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
} from "../../code-mode-control-tools.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../../core-tool-facts.js";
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

/** These tools can call `message` without leaving its receipt in the transcript. */
const RECEIPT_HIDING_TOOLS: ReadonlySet<unknown> = new Set([
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  TOOL_CALL_RAW_TOOL_NAME,
]);

/** Whether this reply ended a turn whose tool calls its runtime records in the transcript. */
function endsRecordedTurn(message: Record<string, unknown>): boolean {
  return (
    message.stopReason === "stop" &&
    // CLI turns keep their text only.
    message.api !== "cli" &&
    !(
      Array.isArray(message.content) &&
      message.content.some((part) => asOptionalRecord(part)?.type === "toolCall")
    )
  );
}

/**
 * Whether the parent turn that consumed this result sent the user its final reply. A restart drops
 * the turn's delivery result, but its transcript keeps the host's receipt on each `message` result,
 * for a send, a reply or a reaction. A runtime that stores no receipt still leaves the send mirror.
 * False needs the whole finished turn with every receipt accounted for; anything less is undefined.
 */
export async function readSubagentRequesterTurnFinal(
  cfg: OpenClawConfig,
  entry: SubagentRunRecord,
): Promise<boolean | undefined> {
  const receipt = entry.delivery?.requesterDelivery;
  const agentId = resolveSubagentRequesterAgentId(cfg, entry);
  if (receipt?.state !== "consumed" || !agentId) {
    return undefined;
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
      return undefined;
    }
    const events = await prepareSessionTranscriptHydration({
      agentId,
      sessionKey,
      sessionId: session.sessionId,
      storePath,
    }).readRecentActiveEvents(REQUESTER_TURN_SCAN_EVENTS);
    let inTurn = false;
    let finished = false;
    let receiptMissing = false;
    for (const event of events) {
      const message = asOptionalRecord(asOptionalRecord(event)?.message);
      const key = message?.idempotencyKey;
      if (message?.role === "user") {
        // A message steered into the running turn does not end it.
        const steered = asOptionalRecord(message["__openclaw"])?.steerTargetRunId;
        inTurn = key === inputKey || (inTurn && typeof steered === "string");
        if (inTurn) {
          finished = false;
          // A resumed waiting parent can answer automatically, which leaves no receipt here.
          receiptMissing ||= asOptionalRecord(message.provenance)?.sourceTool === "subagent_settle";
        }
        continue;
      }
      const delivery = readEmbeddedMessageDeliveryFact(
        asOptionalRecord(message?.details)?.messageDelivery,
      );
      const mirror = asOptionalRecord(message?.openclawDeliveryMirror);
      if (
        (inTurn && message?.role === "toolResult" && delivery?.sourceReplyDelivered) ||
        // Only an interim send is mirrored as not final.
        (message?.model === "delivery-mirror" &&
          typeof key === "string" &&
          key.startsWith(sendKeyPrefix) &&
          mirror?.final !== false)
      ) {
        return true;
      }
      if (!inTurn) {
        continue;
      }
      if (message?.role === "toolResult") {
        finished = false;
        receiptMissing ||=
          RECEIPT_HIDING_TOOLS.has(message.toolName) ||
          (message.toolName === "message" && (!delivery || delivery.partialDelivery));
      } else if (message?.role === "assistant" && message.provider !== "openclaw") {
        // OpenClaw's own rows are mirrors and notices, not the turn's reply.
        finished = endsRecordedTurn(message);
      }
    }
    return finished && !receiptMissing ? false : undefined;
  } catch (error) {
    if (hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
    return undefined;
  }
}
