import { describe, expect, it } from "vitest";
import {
  normalizeOpenAIResponsesFunctionCallId,
  shouldNormalizeOpenAIResponsesToolCallId,
  splitOpenAIFunctionCallPairing,
} from "./openai-responses-tool-call-id-shape.js";

const OPAQUE_ITEM_ID = `fc_${"X".repeat(424)}`;

describe("OpenAI Responses replayed tool-call id shaping", () => {
  it("keeps a provider-issued call_id when only the item id is noncanonical", () => {
    const replayed = `call_demo|${OPAQUE_ITEM_ID}`;
    expect(shouldNormalizeOpenAIResponsesToolCallId(replayed)).toBe(true);

    const normalized = normalizeOpenAIResponsesFunctionCallId(replayed);
    expect(splitOpenAIFunctionCallPairing(normalized).callId).toBe("call_demo");
    // The item id still has to fit the provider's `fc_*` shape.
    expect(normalized).toMatch(/^call_demo\|fc_[A-Za-z0-9_-]{1,61}$/u);
  });

  it("keeps a provider-issued item id when only the call id is noncanonical", () => {
    const normalized = normalizeOpenAIResponsesFunctionCallId(
      "functions.gateway:0|fc_tmp_kegospxl46",
    );
    expect(normalized).toMatch(/^call_[A-Za-z0-9_-]{1,59}\|fc_tmp_kegospxl46$/u);
  });

  it("still reshapes a noncanonical call id to one replay id per provider call", () => {
    // A trimmed-space variant of the same call is the same provider call.
    expect(normalizeOpenAIResponsesFunctionCallId(" x|fc_1")).toBe(
      normalizeOpenAIResponsesFunctionCallId("x|fc_1"),
    );
  });
});
