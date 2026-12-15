import { expect, it, vi } from "vitest";
import { createRunOwnedYieldClaim } from "./openclaw-tools.requester-yield.js";

it("hands a yield with nothing run-owned pending to the requester claim", async () => {
  const fallback = vi.fn(async () => true as const);
  const claim = createRunOwnedYieldClaim({ fallback });
  await expect(claim({ waitFor: "message" })).resolves.toBe(true);
  expect(fallback).toHaveBeenCalledWith({ waitFor: "message" });
});
