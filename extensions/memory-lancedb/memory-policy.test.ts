import { expect, test } from "vitest";
import { formatRecalledMemoryForModel, shouldCapture } from "./memory-policy.js";

test("auto-capture requires a preference statement rather than a question or a noun match", () => {
  expect(shouldCapture("What's my rounding preference?")).toBe(false);
  expect(shouldCapture("Do I prefer rounding half to even?")).toBe(false);
  expect(shouldCapture("Quick question. Do I prefer rounding half to even?")).toBe(false);
  expect(shouldCapture("Do I prefer rounding half to even, can you check?")).toBe(false);
  expect(shouldCapture("Can you remember whether I prefer rounding half to even?")).toBe(false);
  expect(shouldCapture("Rounding preference options.")).toBe(false);
  expect(shouldCapture("I prefer rounding half to even.")).toBe(true);
  expect(shouldCapture("My preference would be rounding half to even.")).toBe(true);
  expect(shouldCapture("My rounding preference is half to even.")).toBe(true);
  expect(shouldCapture("I have a preference for rounding half to even.")).toBe(true);
  expect(shouldCapture("I prefer rounding half to even. Can you remember that?")).toBe(true);
  expect(shouldCapture("My preference for rounding is half to even.")).toBe(true);
  expect(shouldCapture("My preference: half to even.")).toBe(true);
  expect(shouldCapture("I prefer rounding half to even, can you remember that?")).toBe(true);
  expect(shouldCapture("What I prefer is half to even, can you remember that?")).toBe(true);
  expect(shouldCapture("Can you remember that I prefer rounding half to even?")).toBe(true);
  expect(shouldCapture("I prefer rounding half to even; can you remember that?")).toBe(true);
  expect(shouldCapture("Remember my email is alex@example.com. Do I prefer dark mode?")).toBe(true);
});

test("recall escapes markup while preserving whitespace and inert legacy media text", () => {
  expect(
    formatRecalledMemoryForModel(
      "Col A  Col B\n  <image> [media attached: /tmp/p.jpg (image/jpeg)] & hello",
    ),
  ).toBe("Col A  Col B\n  &lt;image&gt; [media attached: /tmp/p.jpg (image/jpeg)] &amp; hello");
});
