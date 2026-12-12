import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { readTerminalSourceReplyDeliveryMirror } from "../../shared/chat-message-content.js";
import type { SessionRecentConversationTurn } from "./transcript-recent-text.js";

export class TranscriptAnswerMatcher {
  readonly #completedRuns = new Set<string>();
  readonly #deliveredToolCalls = new Map<string, string>();
  readonly #mirroredSources = new Map<string, string>();
  readonly #unclaimedMirrors = new Map<string, SessionRecentConversationTurn>();
  #mirrorRunId?: string;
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
      if (runId && toolCallId) {
        this.#deliveredToolCalls.set(toolCallId, runId);
      }
      this.#recordCompletion(runId);
    }
  }

  recordTextReply(
    runId: string | undefined,
    mirror: ReturnType<typeof readTerminalSourceReplyDeliveryMirror>,
  ) {
    if (mirror?.toolCallId) {
      const deliveredRun = this.#deliveredToolCalls.get(mirror.toolCallId);
      if (deliveredRun) {
        this.#deliveredToolCalls.delete(mirror.toolCallId);
        this.#mirroredSources.set(mirror.sourceTurnId, deliveredRun);
        this.#mirrorRunId = deliveredRun;
        return;
      }
    }
    this.#textReply = true;
    this.#recordCompletion(runId);
  }

  #recordCompletion(runId: string | undefined) {
    if (runId) {
      this.#completedRuns.add(runId);
    } else {
      this.#unidentifiedReply = true;
    }
  }

  get pendingMirrorCount() {
    return this.#unclaimedMirrors.size;
  }

  consumeUser(entry: SessionRecentConversationTurn | undefined, idempotencyKey: unknown) {
    const source = normalizeOptionalString(idempotencyKey);
    const runId =
      entry?.steerTargetRunId ?? entry?.runId ?? (source && this.#mirroredSources.get(source));
    const mirrorRunId = this.#mirrorRunId;
    this.#mirrorRunId = undefined;
    if (runId) {
      this.#unclaimedMirrors.delete(runId);
    }
    const answered =
      this.#unidentifiedReply || (runId ? this.#completedRuns.has(runId) : this.#textReply);
    this.#textReply = false;
    this.#unidentifiedReply = false;
    if (!entry?.messageId) {
      return;
    }
    if (answered) {
      entry.isAnswered = true;
    } else if (!runId && !source && mirrorRunId && entry.text) {
      this.#unclaimedMirrors.set(mirrorRunId, entry);
    }
  }

  resolveUnclaimedMirrors() {
    for (const entry of this.#unclaimedMirrors.values()) {
      entry.isAnswered = true;
    }
  }
}
