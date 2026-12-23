import { describe, expect, it } from "vitest";
import { castAgentMessage } from "./test-helpers/agent-message-fixtures.js";
import { sanitizeTranscriptMessage } from "./transcript-sanitize.js";

describe("Responses reasoning transcript preservation", () => {
  it.each([
    ["github-copilot", "openclaw-openai-responses-transport"],
    ["openai", "openai-responses"],
  ])("preserves opaque reasoning for %s / %s with 1024-character ids", (provider, api) => {
    const id = "A".repeat(1024);
    const encryptedContent = "Q".repeat(32) + "/LTAI" + "B".repeat(20) + "/" + "C".repeat(6);
    const signature = JSON.stringify({
      id,
      type: "reasoning",
      summary: [],
      encrypted_content: encryptedContent,
    });
    const message = castAgentMessage({
      role: "assistant",
      provider,
      api,
      model: "gpt-5.5",
      content: [{ type: "thinking", thinking: "", thinkingSignature: signature }],
    });

    const redacted = sanitizeTranscriptMessage(message);

    expect(redacted).toMatchObject({
      content: [{ thinkingSignature: signature }],
    });
    expect(JSON.stringify(redacted)).not.toContain("\u2026");
  });
  it("keeps plaintext reasoning for Responses-compatible endpoints without ciphertext", () => {
    // DeepSeek-style endpoints return reasoning as plaintext and require it back verbatim on
    // continuations; they carry no encrypted_content, so the transcript must keep the plaintext.
    const signature = JSON.stringify({
      id: "rs_deepseek_1",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "summary of the chain of thought" }],
      content: [{ type: "reasoning_text", text: "the chain of thought" }],
      status: "completed",
    });
    const message = castAgentMessage({
      role: "assistant",
      provider: "deepseek",
      api: "openai-responses",
      model: "deepseek-flash",
      content: [
        { type: "thinking", thinking: "the chain of thought", thinkingSignature: signature },
      ],
    });

    const sanitized = sanitizeTranscriptMessage(message);
    const stored = JSON.parse(String((sanitized as any).content[0].thinkingSignature));

    expect(stored.summary).toEqual([]);
    expect(stored.content).toEqual([{ type: "reasoning_text", text: "the chain of thought" }]);
    expect(stored.encrypted_content).toBeUndefined();
  });

  it("drops summary-only reasoning for Responses-compatible endpoints without ciphertext", () => {
    // Only reasoning_text can verify a stateless continuation; a retained summary would add
    // transcript text and poison the next cached continuation without enabling the request.
    const signature = JSON.stringify({
      id: "rs_deepseek_2",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "summary of the chain of thought" }],
      status: "completed",
    });
    const message = castAgentMessage({
      role: "assistant",
      provider: "deepseek",
      api: "openai-responses",
      model: "deepseek-flash",
      content: [{ type: "thinking", thinking: "", thinkingSignature: signature }],
    });

    const sanitized = sanitizeTranscriptMessage(message);
    const stored = JSON.parse(String((sanitized as any).content[0].thinkingSignature));

    expect(stored.summary).toEqual([]);
    expect(stored.content).toBeUndefined();
    expect(stored.id).toBe("rs_deepseek_2");
  });
});
