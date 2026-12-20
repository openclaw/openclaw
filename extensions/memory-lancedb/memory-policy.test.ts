import { expect, test } from "vitest";
import { formatRecalledMemoryForModel, shouldCapture } from "./memory-policy.js";

test("recall escapes markup while preserving whitespace and inert legacy media text", () => {
  expect(
    formatRecalledMemoryForModel(
      "Col A  Col B\n  <image> [media attached: /tmp/p.jpg (image/jpeg)] & hello",
    ),
  ).toBe("Col A  Col B\n  &lt;image&gt; [media attached: /tmp/p.jpg (image/jpeg)] &amp; hello");
});

test.each([
  ["What's my rounding preference?", false],
  ["Do you remember my rounding preference?", false],
  ["Which editor do I prefer?", false],
  ["我的偏好是什么？", false],
  ["I prefer rounding half to even.", true],
  ["I prefer dark mode. Can you switch it now?", true],
  ["Can you remember that I prefer rounding half to even?", true],
])("shouldCapture(%j) -> %s", (text, expected) => {
  expect(shouldCapture(text)).toBe(expected);
});
