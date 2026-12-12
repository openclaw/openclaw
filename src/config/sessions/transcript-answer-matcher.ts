import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";

export class TranscriptAnswerMatcher {
  readonly #completedRuns = new Set<string>();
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
      this.#recordCompletion(readSessionTranscriptRunId(message));
    }
  }

  recordTextReply(runId: string | undefined) {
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

  consumeUser(runId: string | undefined): boolean {
    const answered =
      this.#unidentifiedReply || (runId ? this.#completedRuns.has(runId) : this.#textReply);
    this.#textReply = false;
    this.#unidentifiedReply = false;
    return answered;
  }
}
