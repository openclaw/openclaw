import { describe, expect, it } from "vitest";
import { createGoogleGeminiCliProvider, createGoogleProvider } from "./provider-contract-api.js";

describe("google provider contract", () => {
  it("exposes Google AI Ultra plan sign-in before Gemini API key setup", () => {
    const provider = createGoogleProvider();

    expect(provider.label).toBe("Google");
    expect(provider.auth).toEqual([
      expect.objectContaining({
        id: "oauth",
        kind: "oauth",
        label: "Sign in with Google (AI Ultra)",
      }),
      expect.objectContaining({
        id: "api-key",
        label: "Google AI Studio API key",
        wizard: expect.objectContaining({
          choiceLabel: "Google AI Studio API key",
          groupLabel: "Google (Google AI Ultra plan or Gemini API key)",
        }),
      }),
    ]);
  });

  it("keeps Gemini CLI as a runtime-only compatibility provider", () => {
    const provider = createGoogleGeminiCliProvider();

    expect(provider.label).toBe("Gemini CLI runtime");
    expect(provider.auth).toEqual([]);
    expect(provider.envVars).toEqual([]);
    expect(provider.wizard).toBeUndefined();
  });
});
