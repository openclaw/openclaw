import { expect, it } from "vitest";
import { SessionReplyParts } from "./gateway-browser-socket.ts";

const first = '{"payload":"' + "🙂".repeat(2045);
const last = '","type":"res","id":"a","ok":true}';
const bytes = new TextEncoder().encode(first + last).length;
const part = (offset = 0, text = first, id = "a", total = bytes) =>
  JSON.stringify(["session-reply-parts-v1", id, offset, total, text]);

it("reports only contiguous, negotiated UTF-8 progress and delivers one matching response", () => {
  const reader = new SessionReplyParts();
  expect(reader.receive("{}")).toBe("{}");
  reader.confirmed = true;
  expect(reader.receive(part())).toBeUndefined();
  reader.confirmed = false;
  reader.track("a");
  reader.track("b");
  expect(reader.receive(part())).toBeUndefined();
  reader.confirmed = true;
  for (const invalid of [
    part(1),
    part(0, "short"),
    part(0, "x".repeat(8192)),
    part(0, first + "x"),
    part(0, first, "a", 262145),
    part(0, first.slice(0, -1)),
    part().slice(0, -1),
  ]) {
    expect(reader.receive(invalid)).toBeUndefined();
  }
  expect(reader.receive(part())).toBe(false);
  for (const invalid of [
    part(),
    part(0, first, "b"),
    part(8191, last),
    part(8192, last, "a", bytes + 1),
    part(8192, last.replace("a", "b")),
    part(8192, last.replace("res", "req")),
    part(8192, last.replace("true", "null")),
    part(8192, last.replace("}", "!")),
  ]) {
    expect(reader.receive(invalid)).toBeUndefined();
  }
  expect(reader.receive(part(8192, last))).toBe(first + last);
  expect(reader.receive(part())).toBeUndefined();
});

it("retires cancelled and timed-out requests without accepting late parts on another socket", () => {
  const reader = new SessionReplyParts();
  reader.confirmed = true;
  const abort = new AbortController();
  reader.track("a", abort.signal);
  expect(reader.receive(part())).toBe(false);
  abort.abort();
  expect(reader.receive(part(8192, last))).toBeUndefined();
  reader.forget("a");
  reader.track("b");
  expect(reader.receive(part(0, first, "b"))).toBe(false);
  reader.forget("b");
  const end = part(8192, last.replace("a", "b"), "b");
  expect(reader.receive(end)).toBeUndefined();
  reader.track("b");
  expect(reader.receive(part(0, first, "b"))).toBe(false);
  reader.dispose();
  expect(reader.receive(end)).toBeUndefined();
  const replacement = new SessionReplyParts();
  replacement.confirmed = true;
  replacement.track("b");
  expect(replacement.receive(end)).toBeUndefined();
});
