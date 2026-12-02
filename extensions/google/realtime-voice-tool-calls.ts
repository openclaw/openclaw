import type { FunctionResponse, Session } from "@google/genai";
import { silenceGoogleLiveFunctionResponse } from "./realtime-voice-tool-response.js";

const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES = 1_024;
const GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES = 1024 * 1024;

type GoogleQueuedToolResponse = {
  payload: FunctionResponse;
  byteLength: number;
  consultAnswer?: object;
};

/** Function responses on their way to Google Live: sent, or kept for a reconnect in progress. */
export class GoogleLiveToolResponseOutbox {
  private queued: GoogleQueuedToolResponse[] = [];
  private queuedBytes = 0;
  /** Final consult answers sent, by identity: one answer can go to several calls. */
  private sentConsultAnswers = new WeakSet<object>();

  /**
   * Sends one function response. A consult answer counts as sent only once it was sent: a
   * response still queued for a reconnect can be cancelled with its call.
   */
  send(session: Session, payload: FunctionResponse, consultAnswer: object | undefined): void {
    if (consultAnswer && this.sentConsultAnswers.has(consultAnswer)) {
      silenceGoogleLiveFunctionResponse(payload);
    }
    session.sendToolResponse({ functionResponses: [payload] });
    if (consultAnswer) {
      this.sentConsultAnswers.add(consultAnswer);
    }
  }

  queue(payload: FunctionResponse, serialized: string, consultAnswer: object | undefined): void {
    const payloadBytes = Buffer.byteLength(serialized, "utf8");
    if (
      this.queued.length >= GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSES ||
      this.queuedBytes + payloadBytes > GOOGLE_REALTIME_MAX_PENDING_TOOL_RESPONSE_BYTES
    ) {
      throw new Error("Google Live reconnect tool-response buffer limit exceeded");
    }
    this.queued.push({ payload, byteLength: payloadBytes, consultAnswer });
    this.queuedBytes += payloadBytes;
  }

  /** Removes the queued responses of one provider call id. Returns whether any was queued. */
  removeQueued(callId: string): boolean {
    const retained: GoogleQueuedToolResponse[] = [];
    let removed = false;
    for (const response of this.queued) {
      if (response.payload.id === callId) {
        this.queuedBytes -= response.byteLength;
        removed = true;
      } else {
        retained.push(response);
      }
    }
    this.queued = retained;
    return removed;
  }

  /** Sends the queued responses in order. A response whose send throws stays queued. */
  flush(session: Session): void {
    while (this.queued.length > 0) {
      const response = this.queued[0];
      if (!response) {
        break;
      }
      this.send(session, response.payload, response.consultAnswer);
      this.queued.shift();
      this.queuedBytes -= response.byteLength;
    }
  }

  clearQueued(): void {
    this.queued = [];
    this.queuedBytes = 0;
  }
}
