import { describe, expect, it } from "vitest";
import { shouldSkipMessageByAbortCutoff } from "./abort-cutoff.js";

describe("precise message IDs at an abort cutoff", () => {
  it.each([
    ["1798063381.123075", "1798063381.123100", 1_798_063_381_123, true],
    ["1798063381.123100", "1798063381.123100", 1_798_063_381_123, true],
    ["1798063381.123200", "1798063381.123100", 1_798_063_381_123, false],
    ["1798063381.123900", "1798063381.123600", 1_798_063_381_124, false],
    ["1798063382.000010", "1798063381.999950", 1_798_063_382_000, false],
    ["opaque-b", "opaque-a", 1_798_063_381_123, true],
    ["1798063381.123200", "opaque-a", 1_798_063_381_123, true],
    ["1798063381.123200", "1798063381.123100", 42, true],
    ["1798063381.12320", "1798063381.12310", 1_798_063_381_123, true],
    ["1798063381.1232000", "1798063381.1231000", 1_798_063_381_123, true],
    ["201", "200", 1_798_063_381_123, false],
  ])(
    "orders %s against %s without weakening ambiguous cutoffs",
    (messageSid, cutoffMessageSid, timestamp, expected) => {
      expect(
        shouldSkipMessageByAbortCutoff({
          messageSid,
          cutoffMessageSid,
          timestamp,
          cutoffTimestamp: timestamp,
        }),
      ).toBe(expected);
    },
  );

  it("keeps timestamp fallback when native precision cannot be corroborated", () => {
    expect(
      shouldSkipMessageByAbortCutoff({
        messageSid: "1798063381.123200",
        cutoffMessageSid: "1798063381.123100",
      }),
    ).toBe(false);
    expect(
      shouldSkipMessageByAbortCutoff({
        messageSid: "1798063381.123200",
        cutoffMessageSid: "1798063381.123100",
        timestamp: 1_798_063_381_123,
      }),
    ).toBe(false);
  });
});
