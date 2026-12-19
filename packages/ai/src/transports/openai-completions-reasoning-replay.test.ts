import { expect, it } from "vitest";
import {
  findRejectedReasoningField,
  reasoningEchoRejected,
} from "./openai-completions-reasoning-replay.js";

it.each([
  "400 Unsupported reasoning effort",
  "Unrecognized parameter: reasoning effort",
  "Unsupported reasoning_effort",
  "Unsupported reasoning.effort",
])("does not strip echoed reasoning for %s", (message) => {
  expect(findRejectedReasoningField({ status: 400, message }, ["reasoning"])).toBeUndefined();
});

it.each(["Unsupported parameter: reasoning", "Unknown field: 'messages[1].reasoning'"])(
  "still recognizes a rejected echo for %s",
  (message) => {
    expect(findRejectedReasoningField({ status: 400, message }, ["reasoning"])).toBe("reasoning");
  },
);

it("evicts only the oldest distinct rejection when the cache overflows", () => {
  for (let i = 0; i < 256; i++) {
    reasoningEchoRejected(`key-${i}`, true);
  }
  reasoningEchoRejected("key-0", true);
  expect(reasoningEchoRejected("key-1")).toBe(true);

  reasoningEchoRejected("key-256", true);
  expect(reasoningEchoRejected("key-0")).toBe(false);
  expect(reasoningEchoRejected("key-1")).toBe(true);
  expect(reasoningEchoRejected("key-256")).toBe(true);
});
