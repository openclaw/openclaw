import { describe, expect, it } from "vitest";
import { normalizeOpenAIResponsesReasoningReplayItem } from "./openai-responses-replay.js";

const plaintextReasoning = {
  id: "rs_1",
  type: "reasoning" as const,
  summary: [{ type: "summary_text" as const, text: "summary of the chain of thought" }],
  content: [{ type: "reasoning_text" as const, text: "the chain of thought" }],
  status: "completed" as const,
};

describe("normalizeOpenAIResponsesReasoningReplayItem", () => {
  it("keeps reasoning_text for Responses-compatible endpoints without ciphertext", () => {
    // DeepSeek and other custom `api: "openai-responses"` providers require the caller to pass
    // reasoning_text back verbatim on continuations, and they send no encrypted_content.
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      plaintextReasoning,
      "openai-responses",
    );

    expect(normalized.content).toEqual(plaintextReasoning.content);
    expect(normalized.summary).toEqual([]);
    expect(normalized.encrypted_content).toBeUndefined();
    expect(normalized.id).toBe(plaintextReasoning.id);
  });

  it("drops summary-only reasoning without ciphertext", () => {
    // A summary cannot verify stateless reasoning and replaying it poisons the next cached
    // continuation, so plaintext-only items keep only reasoning_text.
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      { ...plaintextReasoning, content: undefined },
      "openai-responses",
    );

    expect(normalized.summary).toEqual([]);
    expect(normalized.content).toBeUndefined();
    expect(normalized.id).toBe(plaintextReasoning.id);
  });

  it("drops plaintext reasoning when ciphertext can be replayed instead", () => {
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      { ...plaintextReasoning, id: "rs_2", encrypted_content: "gAAAAAB" + "B".repeat(40) },
      "openai-responses",
    );

    expect(normalized.summary).toEqual([]);
    expect(normalized.content).toBeUndefined();
    expect(normalized.encrypted_content).toBeDefined();
  });

  it("treats encrypted_content: null as ciphertext-backed", () => {
    const normalized = normalizeOpenAIResponsesReasoningReplayItem(
      { ...plaintextReasoning, encrypted_content: null },
      "openai-responses",
    );

    expect(normalized.summary).toEqual([]);
    expect(normalized.content).toBeUndefined();
    expect(normalized.encrypted_content).toBeNull();
  });

  it("leaves encrypted-only reasoning unchanged", () => {
    const encryptedOnly = {
      id: "rs_3",
      type: "reasoning" as const,
      summary: [],
      status: "completed" as const,
      encrypted_content: "gAAAAAB" + "C".repeat(40),
    };

    expect(normalizeOpenAIResponsesReasoningReplayItem(encryptedOnly, "openai-responses")).toEqual(
      encryptedOnly,
    );
  });
});
