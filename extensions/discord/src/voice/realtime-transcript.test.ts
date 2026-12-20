import { describe, expect, it } from "vitest";
import { mergeRealtimePartialTranscript } from "./realtime-transcript.js";

describe("mergeRealtimePartialTranscript", () => {
  it.each([
    ["hello", "   ", "hello"],
    ["hel", "hello world", "hello world"],
    ["hello", " there", "hello there"],
  ])("merges %j with %j", (previous, next, expected) => {
    expect(mergeRealtimePartialTranscript(previous, next)).toBe(expected);
  });

  it("does not split a surrogate pair at the prefix cap boundary", () => {
    const prefix = "x".repeat(239);
    const next = `${prefix}🦞${"y".repeat(50)}`;

    expect(mergeRealtimePartialTranscript("", next)).toBe(prefix);
  });

  it("keeps an intact surrogate pair that sits just inside the cap", () => {
    const prefix = `${"w".repeat(238)}🦞`;
    const next = `${prefix}${"z".repeat(10)}`;

    expect(mergeRealtimePartialTranscript("", next)).toBe(prefix);
  });
});
