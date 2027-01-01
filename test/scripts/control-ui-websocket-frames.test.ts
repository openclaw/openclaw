import { expect, it } from "vitest";
import { ControlUiWebSocketFrames } from "../../ui/src/test-helpers/control-ui-websocket-frames.ts";

const first = '{"payload":"' + "🙂".repeat(2045);
const last = '","type":"res","id":"a","ok":true}';
const response = first + last;
const total = Buffer.byteLength(response);
const initial = JSON.stringify(["session-reply-parts-v1", "a", 0, total, first]);
const final = JSON.stringify([
  "session-reply-parts-v1",
  "a",
  Buffer.byteLength(first),
  total,
  last,
]);
const request = JSON.stringify({ type: "req", id: "a", method: "sessions.messages.subscribe" });

it("observes a multipart reply once and counts its raw frames rather than reconstructed JSON", () => {
  const frames = new ControlUiWebSocketFrames();
  frames.sent(request);
  expect(frames.received(initial)).toEqual({ complete: false, responseId: "a" });
  const event = JSON.stringify({ type: "event", event: "tick", payload: {} });
  expect(frames.received(event)).toEqual({
    complete: true,
    responseId: undefined,
    text: event,
    byteLength: Buffer.byteLength(event),
  });
  expect(frames.received(final)).toEqual({
    complete: true,
    responseId: "a",
    text: response,
    byteLength: Buffer.byteLength(initial) + Buffer.byteLength(final),
  });
  expect(frames.received(final)).toBeUndefined();
});

it("preserves ordinary replies and events", () => {
  const frames = new ControlUiWebSocketFrames();
  frames.sent(request);
  for (const text of [
    JSON.stringify({
      type: "res",
      id: "a",
      ok: false,
      error: { code: "FORBIDDEN", message: "No" },
    }),
    JSON.stringify({ type: "event", event: "tick", payload: {} }),
  ]) {
    expect(frames.received(text)).toEqual({
      complete: true,
      responseId: JSON.parse(text).id,
      text,
      byteLength: Buffer.byteLength(text),
    });
  }
});

it("keeps partial replies within their observed socket and discards them on retirement", () => {
  const retired = new ControlUiWebSocketFrames();
  const current = new ControlUiWebSocketFrames();
  retired.sent(request);
  current.sent(request);
  expect(retired.received(initial)).toEqual({ complete: false, responseId: "a" });
  expect(current.received(final)).toBeUndefined();
  retired.dispose();
  expect(retired.received(final)).toBeUndefined();
  expect(current.received(initial)).toEqual({ complete: false, responseId: "a" });
  expect(current.received(final)).toMatchObject({ complete: true, text: response });
});
