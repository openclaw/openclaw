import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { readTerminalSourceReplyDeliveryMirror } from "../../shared/chat-message-content.js";
import {
  collectToolCallIds,
  isContractToolCallBlock,
  readToolCallName,
} from "../../shared/tool-block-contract.js";
import type { SessionRecentConversationTurn } from "./transcript-recent-text.types.js";

type DeliveredToolCall = { toolCallId: string; runId?: string; sourceTurnId?: string };

export class TranscriptAnswerMatcher {
  readonly #completedRuns = new Set<string>();
  readonly #deliveredToolCalls = new Map<string, DeliveredToolCall>();
  readonly #mirroredSources = new Map<string, DeliveredToolCall>();
  readonly #unclaimedReplies = new Map<string | DeliveredToolCall, SessionRecentConversationTurn>();
  #toolReply?: DeliveredToolCall;
  #textReply = false;
  #unidentifiedReply = false;

  recordMessageToolResult(message: Record<string, unknown>) {
    const delivery = asOptionalRecord(asOptionalRecord(message.details)?.messageDelivery);
    if (
      message.toolName === "message" &&
      delivery?.status === "settled" &&
      delivery.partialDelivery === false &&
      delivery.sourceReplyDelivered === true
    ) {
      const runId = readSessionTranscriptRunId(message);
      const toolCallId = normalizeOptionalString(message.toolCallId);
      if (toolCallId) {
        this.#deliveredToolCalls.set(toolCallId, { toolCallId, runId });
      }
      if (runId) {
        this.#completedRuns.add(runId);
      }
    }
  }

  recordMessageToolCall(message: Record<string, unknown>) {
    if (!this.#deliveredToolCalls.size || !Array.isArray(message.content)) {
      return;
    }
    for (const block of message.content) {
      if (!isContractToolCallBlock(block) || readToolCallName(block) !== "message") {
        continue;
      }
      for (const id of collectToolCallIds(block)) {
        const delivery = this.#deliveredToolCalls.get(id);
        if (!delivery) {
          continue;
        }
        this.#deliveredToolCalls.delete(id);
        delivery.runId ??= readSessionTranscriptRunId(message);
        if (delivery.runId) {
          this.#completedRuns.add(delivery.runId);
        }
        this.#toolReply = delivery;
      }
    }
  }

  recordTextReply(
    runId: string | undefined,
    mirror: ReturnType<typeof readTerminalSourceReplyDeliveryMirror>,
  ) {
    if (mirror?.toolCallId) {
      const delivery = this.#deliveredToolCalls.get(mirror.toolCallId);
      if (delivery) {
        delivery.sourceTurnId = mirror.sourceTurnId;
        this.#mirroredSources.set(mirror.sourceTurnId, delivery);
        if (delivery.runId) {
          this.#deliveredToolCalls.delete(mirror.toolCallId);
          this.#toolReply = delivery;
        }
        return;
      }
    }
    this.#textReply = true;
    if (runId) {
      this.#completedRuns.add(runId);
    } else {
      this.#unidentifiedReply = true;
    }
  }

  get pendingReplyCount() {
    return this.#unclaimedReplies.size;
  }

  consumeUser(entry: SessionRecentConversationTurn | undefined, idempotencyKey: unknown) {
    const source = normalizeOptionalString(idempotencyKey);
    const mirrored = source ? this.#mirroredSources.get(source) : undefined;
    if (mirrored) {
      this.#deliveredToolCalls.delete(mirrored.toolCallId);
      this.#unclaimedReplies.delete(mirrored);
    }
    const runId = entry?.steerTargetRunId ?? entry?.runId ?? mirrored?.runId;
    const toolReply = this.#toolReply;
    this.#toolReply = undefined;
    if (runId) {
      this.#unclaimedReplies.delete(runId);
    }
    const answered =
      this.#unidentifiedReply ||
      (mirrored && !mirrored.runId) ||
      (runId ? this.#completedRuns.has(runId) : this.#textReply);
    this.#textReply = false;
    this.#unidentifiedReply = false;
    if (!entry?.messageId) {
      return;
    }
    if (answered) {
      entry.isAnswered = true;
    } else if (toolReply && (!source || !toolReply.sourceTurnId) && entry.text) {
      if (!toolReply.runId && !toolReply.sourceTurnId) {
        entry.isAnswered = true;
      } else if (!runId || !toolReply.runId) {
        this.#unclaimedReplies.set(toolReply.runId ?? toolReply, entry);
      }
    }
  }

  resolveUnclaimedReplies() {
    for (const entry of this.#unclaimedReplies.values()) {
      entry.isAnswered = true;
    }
  }
}
