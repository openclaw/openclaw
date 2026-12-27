import { describe, expect, it } from "vitest";
import { confirmPatchMime } from "./patch-media.js";

describe("confirmPatchMime", () => {
  it.each([
    ["fix.diff", Buffer.from("diff --git a/a.ts b/a.ts\n-old\n+new\n"), "text/x-diff"],
    ["0001-fix.patch", Buffer.from("From 0123 Mon Sep 17 00:00:00 2001\n"), "text/x-diff"],
    ["split.patch", Buffer.from(`${"a".repeat(16_383)}\u00e9\n`), "text/x-diff"],
    [
      "tail.patch",
      Buffer.concat([Buffer.from("+".repeat(17_000)), Buffer.from([0xff])]),
      undefined,
    ],
    ["binary.patch", Buffer.from([0x9f, 0x10, 0x80, 0x07, 0xc3, 0x28, 0x01, 0xfe]), undefined],
    ["latin1.diff", Buffer.from("caf\u00e9\n", "latin1"), undefined],
    ["control.diff", Buffer.from("diff\u0000\n"), undefined],
    ["notes.txt", Buffer.from("diff --git a/a.ts b/a.ts\n"), undefined],
    ["FIX.PATCH", Buffer.from("\ufeffdiff\r\n\u001b[32m+a\u001b[m\f\r\n"), "text/x-diff"],
    ["empty.diff", Buffer.alloc(0), "text/x-diff"],
    ["fix.diff.gz", Buffer.from("diff --git a/a.ts b/a.ts\n"), undefined],
  ] as const)("checks %s from its complete bytes", (name, bytes, expected) => {
    expect(confirmPatchMime(name, bytes)).toBe(expected);
  });
});
