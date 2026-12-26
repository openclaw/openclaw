import { expect, it } from "vitest";
import {
  captureUserMessageExcerptResolver,
  hasExactUserMessageExcerpt,
} from "./user-message-excerpt.js";

it.each([
  ["-5", "5"],
  ["+5", "5"],
  ["−5", "5"],
  ["-.5", ".5"],
  ["+.5", ".5"],
  ["−.5", ".5"],
  ["-.5", "5"],
  ["+.5", "5"],
  ["−.5", "5"],
  [".5", "5"],
])("preserves the numeric prefix in exact evidence (%s, %s)", (value, fragment) => {
  const full = value + " degrees";
  const text = "Please correct the freezer setpoint from 10 degrees to " + full + ".";
  const resolve = captureUserMessageExcerptResolver([
    { role: "user", content: text, timestamp: 0 },
  ]);
  expect(resolve("5 degrees")).toBe("5 degrees");
  expect(hasExactUserMessageExcerpt(text, full)).toBe(true);
  expect(hasExactUserMessageExcerpt(text, fragment + " degrees")).toBe(false);
});
