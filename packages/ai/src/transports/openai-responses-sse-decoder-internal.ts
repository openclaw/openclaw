import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { APIError } from "openai/core/error";
import { decodeSseFrames } from "./transport-stream-shared.js";

export const ignoredResponsesFrame = Symbol("ignored Responses SSE frame");

export function* decodeResponsesSseEvents(
  response: Response,
  framing?: { done: boolean; unterminated: boolean },
): Generator<unknown, void, ReadableStreamReadResult<Uint8Array>> {
  let firstFrame = true;
  const decoder = decodeSseFrames();
  for (let next = decoder.next(); !next.done;) {
    if (next.value === undefined) {
      next = decoder.next(yield undefined);
      continue;
    }
    const { frame, terminated } = next.value;
    if (framing) {
      framing.unterminated = !terminated;
    }
    let emitted = false;
    let eventName: string | null = null;
    let data: string | undefined;
    let start = 0;
    let cr = frame.indexOf("\r");
    let lf = frame.indexOf("\n");
    while (start < frame.length) {
      const end = cr < 0 ? (lf < 0 ? frame.length : lf) : lf < 0 ? cr : Math.min(cr, lf);
      // The SDK strips one BOM per line; the decoder already handled the stream's first.
      const bom = !(firstFrame && start === 0) && frame.charCodeAt(start) === 0xfeff;
      const lineStart = bom ? start + 1 : start;
      start = end + (frame[end] === "\r" && frame[end + 1] === "\n" ? 2 : 1);
      if (cr >= 0 && cr < start) {
        cr = frame.indexOf("\r", start);
      }
      if (lf >= 0 && lf < start) {
        lf = frame.indexOf("\n", start);
      }
      if (lineStart < end) {
        const fieldLength = frame.startsWith("data", lineStart)
          ? 4
          : frame.startsWith("event", lineStart)
            ? 5
            : 0;
        const colon = lineStart + fieldLength;
        if (fieldLength && (colon === end || frame[colon] === ":")) {
          const value =
            colon === end ? "" : frame.slice(colon + (frame[colon + 1] === " " ? 2 : 1), end);
          if (fieldLength === 5) {
            eventName = value;
          } else {
            data = data === undefined ? value : `${data}\n${value}`;
          }
        }
        if (start < frame.length) {
          continue;
        }
      }
      if (!eventName && data === undefined) {
        continue;
      }
      if (data === "[DONE]") {
        if (framing) {
          framing.done = true;
        }
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(data ?? "");
      } catch {
        throw new SyntaxError("Error reading response: malformed server-sent event JSON.");
      }
      if (eventName?.startsWith("thread.")) {
        event = { event: eventName, data: event };
      } else if (eventName === "error" || (isRecord(event) && event.error)) {
        throw new APIError(
          undefined,
          // @ts-expect-error SDK SSE also passes arbitrary JSON; preserve scalar/null error payloads.
          isRecord(event) ? (event.error ?? event) : event,
          undefined,
          response.headers,
        );
      }
      emitted = true;
      yield event;
      eventName = null;
      data = undefined;
    }
    if (!emitted) {
      yield ignoredResponsesFrame;
    }
    firstFrame = false;
    next = decoder.next();
  }
}
