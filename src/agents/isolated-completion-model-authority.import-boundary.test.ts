import { expect, it, vi } from "vitest";

vi.mock("@google/genai", () => {
  throw new Error("Generic isolated completions must not initialize the Google SDK");
});
// mock-isolation: fail fast if generic isolated completions evaluate the SDK-backed Google barrel
vi.mock("@openclaw/ai/internal/google", () => {
  throw new Error("Generic isolated completions must not evaluate internal Google SDK bindings");
});

it("resolves isolated completion stream params without initializing the Google SDK", async () => {
  const { resolveIsolatedStreamParams } = await import("./isolated-completion-model-authority.js");
  type ModelArg = Parameters<typeof resolveIsolatedStreamParams>[1];
  const resolve = (provider: string, id: string, api: string) =>
    resolveIsolatedStreamParams({ answerTokenBudget: 300, thinkLevel: "off" }, {
      provider,
      id,
      api,
      reasoning: true,
      maxTokens: 65_536,
    } as unknown as ModelArg);
  expect(resolve("openai", "gpt-test", "openai-responses")?.maxTokens).toBe(300);
  expect(resolve("google", "gemini-4-hydrogen", "google-interactions")?.maxTokens).toBe(2_348);
});
