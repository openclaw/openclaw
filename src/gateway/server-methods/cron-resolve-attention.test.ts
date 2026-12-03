import { describe, expect, it } from "vitest";
import { validateCronUpdateParams } from "../../../packages/gateway-protocol/src/index.js";
import { normalizeCronUpdateRequest } from "./cron-input-validation.js";

describe("cron.update resolveAttentionAtMs", () => {
  const params = { id: "job-1", patch: { resolveAttentionAtMs: 1_000 } };

  it("accepts an operator resolve for a retained blocker at the wire", () => {
    expect(validateCronUpdateParams(params)).toBe(true);
    expect(validateCronUpdateParams({ id: "job-1", patch: { resolveAttentionAtMs: -1 } })).toBe(
      false,
    );
  });

  it("keeps the resolve through request normalization", () => {
    expect(normalizeCronUpdateRequest(params).normalizedPatch).toMatchObject({
      resolveAttentionAtMs: 1_000,
    });
  });
});
