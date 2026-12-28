import { describe, expect, it } from "vitest";
import {
  buildMessagingTarget,
  ensureTargetId,
  parseMentionPrefixOrAtUserTarget,
  requireTargetKind,
} from "./targets.js";

describe("channel targets", () => {
  it("ensureTargetId returns the candidate when it matches", () => {
    expect(
      ensureTargetId({
        candidate: "U123",
        pattern: /^[A-Z0-9]+$/i,
        errorMessage: "bad",
      }),
    ).toBe("U123");
  });

  it("ensureTargetId throws with the provided message on mismatch", () => {
    expect(() =>
      ensureTargetId({
        candidate: "not-ok",
        pattern: /^[A-Z0-9]+$/i,
        errorMessage: "Bad target",
      }),
    ).toThrow(/Bad target/);
  });

  it("requireTargetKind returns the target id when the kind matches", () => {
    const target = buildMessagingTarget("channel", "C123", "C123");
    expect(requireTargetKind({ platform: "Slack", target, kind: "channel" })).toBe("C123");
  });

  it("requireTargetKind throws when the kind is missing or mismatched", () => {
    expect(() =>
      requireTargetKind({ platform: "Slack", target: undefined, kind: "channel" }),
    ).toThrow(/Slack channel id is required/);
    const target = buildMessagingTarget("user", "U123", "U123");
    expect(() => requireTargetKind({ platform: "Slack", target, kind: "channel" })).toThrow(
      /Slack channel id is required/,
    );
  });

  it("parseMentionPrefixOrAtUserTarget preserves literal prefix matching by default", () => {
    const prefixes = [
      { prefix: "dm:", kind: "user" as const },
      { prefix: "DM:", kind: "channel" as const },
    ];
    expect(
      parseMentionPrefixOrAtUserTarget({
        raw: "DM:42",
        mentionPattern: /^<@([A-Z0-9]+)>$/i,
        prefixes,
        atUserPattern: /^[A-Z0-9]+$/i,
        atUserErrorMessage: "bad user",
      }),
    ).toEqual({ kind: "channel", id: "42", raw: "DM:42", normalized: "channel:42" });
    expect(
      parseMentionPrefixOrAtUserTarget({
        raw: "Dm:42",
        mentionPattern: /^<@([A-Z0-9]+)>$/i,
        prefixes,
        atUserPattern: /^[A-Z0-9]+$/i,
        atUserErrorMessage: "bad user",
      }),
    ).toBeUndefined();
  });

  it.each([
    ["User:U12345678", { kind: "user", id: "U12345678", normalized: "user:u12345678" }],
    ["CHANNEL:C12345678", { kind: "channel", id: "C12345678", normalized: "channel:c12345678" }],
    ["Slack: U999 ", { kind: "user", id: "U999", normalized: "user:u999" }],
    ["USER:   ", undefined],
    ["SLAC\u212A:U12345678", undefined],
  ] as const)(
    "parseMentionPrefixOrAtUserTarget matches %s case-insensitively when opted in",
    (raw, expected) => {
      const target = parseMentionPrefixOrAtUserTarget({
        raw,
        mentionPattern: /^<@([A-Z0-9]+)>$/i,
        prefixes: [
          { prefix: "user:", kind: "user" },
          { prefix: "channel:", kind: "channel" },
          { prefix: "slack:", kind: "user" },
        ],
        atUserPattern: /^[A-Z0-9]+$/i,
        atUserErrorMessage: "bad user",
        caseInsensitivePrefixes: true,
      });
      expect(target).toEqual(expected ? { ...expected, raw } : undefined);
    },
  );
});
