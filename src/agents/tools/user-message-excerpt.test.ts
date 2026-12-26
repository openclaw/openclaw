import { expect, it } from "vitest";
import {
  captureUserMessageExcerptResolver,
  hasExactUserMessageExcerpt,
} from "./user-message-excerpt.js";

it.each(["-", "+", "−"])("keeps the %s sign in exact Scribe correction evidence", (sign) => {
  const signed = sign + "5 degrees";
  const text = "Please correct the freezer setpoint from 10 degrees to " + signed + ".";
  const resolve = captureUserMessageExcerptResolver([
    { role: "user", content: text, timestamp: 0 },
  ]);
  expect(resolve("5 degrees")).toBe("5 degrees");
  expect(hasExactUserMessageExcerpt(text, signed)).toBe(true);
  expect(hasExactUserMessageExcerpt(text, "5 degrees")).toBe(false);
});
