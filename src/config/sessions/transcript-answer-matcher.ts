import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";

export class TranscriptAnswerMatcher {
  readonly #completedRuns = new Set<string>();
  readonly #deliveredToolCalls = new Set<string>();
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
        this.#deliveredToolCalls.add(toolCallId);
      }
      this.#recordCompletion(runId);
    }
  }

  recordTextReply(runId: string | undefined, mirrorToolCallId?: string) {
    if (mirrorToolCallId && this.#deliveredToolCalls.delete(mirrorToolCallId)) {
      return;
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

  consumeUser(runId: string | undefined): boolean {
    const answered =
      this.#unidentifiedReply || (runId ? this.#completedRuns.has(runId) : this.#textReply);
    this.#textReply = false;
    this.#unidentifiedReply = false;
    return answered;
  }
}
