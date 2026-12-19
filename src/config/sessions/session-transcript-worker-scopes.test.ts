import { expect, it } from "vitest";
import { MAX_RETAINED_HISTORY_DATABASES } from "./session-transcript-worker-scopes.js";

it("bounds retained history databases per transcript worker", () => {
  expect(MAX_RETAINED_HISTORY_DATABASES).toBe(8);
});
