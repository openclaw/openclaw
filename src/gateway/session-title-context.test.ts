import { expect, it } from "vitest";
import { formatSessionTitleContext } from "./session-title-context.js";

it("preserves the opening and recent request in order without splitting Unicode", () => {
  const long = "🤖".repeat(4000);
  const text = formatSessionTitleContext([
    { role: "user", text: `Opening ${long} original` },
    ...Array.from({ length: 70 }, (_, i) => ({
      role: "user" as const,
      text: `Request ${i} ${long}`,
    })),
    { role: "assistant", text: `Explanation ${long} detail` },
    { role: "user", text: `Revised ${long} actual goal` },
  ]);
  expect(text.length).toBeLessThanOrEqual(8000);
  expect(text).toMatch(/Opening.*original.*Explanation.*detail.*Revised.*actual goal/su);
  expect(text).not.toMatch(/\p{Surrogate}/u);
});

it("keeps the opening clarification alongside recent user turns", () => {
  const text = formatSessionTitleContext([
    { role: "user", text: "Fix this" },
    { role: "user", text: "Keep CSV leading zeros" },
    ...Array.from({ length: 60 }, (_, i) => ({
      role: "user" as const,
      text: `Update ${i} ${"x".repeat(250)}`,
    })),
  ]);
  expect(text).toMatch(/Fix this.*Keep CSV leading zeros.*Update 59/su);
  expect(text.length).toBeLessThanOrEqual(8000);
});
