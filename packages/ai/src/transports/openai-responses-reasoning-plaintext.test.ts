import { describe, expect, it } from "vitest";
import { normalizeOpenAIResponsesReasoningReplayItem } from "./openai-responses-replay.js";

const plaintextReasoning = {
  id: "rs_deepseek_1",
  type: "reasoning" as const,
  summary: [{ type: "summary_text" as const, text: "summary of the chain of thought" }],
  content: [{ type: "reasoning_text" as const, text: "the chain of thought" }],
  status: "completed" as const,
};

describe("normalizeOpenAIResponsesReasoningReplayItem", () => {
  it("keeps plaintext reasoning for Responses-compatible endpoints without ciphertext", () => {
    // DeepSeek and other custom `api: "openai-responses"` providers require the caller to pass
    // reasoning_text back verbatim on continuations, and they send no encrypted_content.
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      plaintextReasoning,
      "openai-responses",
    );

    expect(normalized.summary).toEqual(plaintextReasoning.summary);
    expect(normalized.content).toEqual(plaintextReasoning.content);
    expect(normalized.encrypted_content).toBeUndefined();
    expect(normalized.id).toBe(plaintextReasoning.id);
  });

  it("drops plaintext reasoning when ciphertext can be replayed instead", () => {
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      { ...plaintextReasoning, id: "rs_1", encrypted_content: "gAAAAAB" + "B".repeat(40) },
      "openai-responses",
    );

    expect(normalized.summary).toEqual([]);
    expect(normalized.content).toBeUndefined();
    expect(normalized.encrypted_content).toBeDefined();
  });

  it("leaves encrypted-only reasoning unchanged", () => {
    const encryptedOnly = {
      id: "rs_2",
      type: "reasoning" as const,
      summary: [],
      status: "completed" as const,
      encrypted_content: "gAAAAAB" + "C".repeat(40),
    };

    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      encryptedOnly,
      "openai-responses",
    );

    expect(normalized).toEqual(encryptedOnly);
  });
});
