import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { readConfirmedSourceReply } from "../../shared/message-tool-delivery.js";
import type { SessionRecentConversationTurn } from "./transcript-recent-text.types.js";

export class TranscriptAnswerMatcher {
  readonly #completedRuns = new Set<string>();
  readonly #completedSources = new Set<string>();
  readonly #sourceRuns = new Set<string>();
  #textReply = false;
  #unidentifiedReply = false;

  recordMessageToolResult(message: Record<string, unknown>) {
    if (message.toolName !== "message") {
      return;
    }
    const delivery = readConfirmedSourceReply(asOptionalRecord(message.details)?.messageDelivery);
    if (delivery) {
      this.recordDelivery(delivery.sourceTurnId, readSessionTranscriptRunId(message));
    }
  }

  recordDelivery(sourceTurnId: string | undefined, runId: string | undefined) {
    if (sourceTurnId) {
      this.#completedSources.add(sourceTurnId);
    }
    if (runId) {
      (sourceTurnId ? this.#sourceRuns : this.#completedRuns).add(runId);
    }
  }

  recordTextReply(runId: string | undefined) {
    this.#textReply = true;
    if (runId) {
      this.#completedRuns.add(runId);
    } else {
      this.#unidentifiedReply = true;
    }
  }

  consumeUser(entry: SessionRecentConversationTurn | undefined, idempotencyKey: unknown) {
    const source = normalizeOptionalString(idempotencyKey);
    const runId = entry?.steerTargetRunId ?? entry?.runId;
    const answered =
      (source && this.#completedSources.has(source)) ||
      (runId && (!source || entry?.steerTargetRunId) && this.#sourceRuns.has(runId)) ||
      this.#unidentifiedReply ||
      (runId ? this.#completedRuns.has(runId) : this.#textReply);
    this.#textReply = false;
    this.#unidentifiedReply = false;
    if (answered && entry?.messageId) {
      entry.isAnswered = true;
    }
  }
}
