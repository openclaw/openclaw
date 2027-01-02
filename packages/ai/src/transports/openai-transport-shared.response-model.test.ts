import { describe, expect, it } from "vitest";
import {
  createResponseModelTracker,
  resolveOpenAIClientBaseUrl,
} from "./openai-transport-shared.js";

async function track(events: unknown[], response?: Response) {
  const tracker = createResponseModelTracker();
  const stream = (async function* () {
    yield* events;
  })();
  for await (const event of tracker.track(response, stream)) {
    void event;
  }
  return tracker.resolve();
}

describe("OpenAI response model tracker", () => {
  it("prefers a compatible dated model header over an undated lifecycle model", async () => {
    await expect(
      track(
        [{ type: "response.created", response: { model: "gpt-5.6-luna" } }],
        new Response(null, {
          headers: { "openai-model": "gpt-5.6-luna-2026-08-01" },
        }),
      ),
    ).resolves.toBe("gpt-5.6-luna-2026-08-01");
  });

  it("fails closed on conflicting WebSocket event evidence", async () => {
    await expect(
      track([
        { headers: { "openai-model": "gpt-5.6-sol" } },
        {
          type: "response.completed",
          response: { headers: { "x-openai-model": "gpt-5.6-terra-2026-08-01" } },
        },
      ]),
    ).rejects.toThrow("Conflicting OpenAI response model attestations");
  });

  it("fails closed on conflicting lifecycle model evidence", async () => {
    await expect(
      track([
        { type: "response.created", response: { model: "gpt-5.6-sol" } },
        { type: "response.completed", response: { model: "gpt-5.6-terra" } },
      ]),
    ).rejects.toThrow("Conflicting OpenAI response model attestations");
  });
});

describe("resolveOpenAIClientBaseUrl", () => {
  it("trims padded base URLs and preserves fallback semantics", () => {
    const url = "https://api.example.com/v1";
    const openrouter = { provider: "openrouter", baseUrl: "" };
    expect(resolveOpenAIClientBaseUrl({ ...openrouter, baseUrl: `  ${url}  ` })).toBe(url);
    expect(resolveOpenAIClientBaseUrl(openrouter, `\t${url} `)).toBe(url);
    expect(resolveOpenAIClientBaseUrl({ ...openrouter, baseUrl: url })).toBe(url);
    expect(resolveOpenAIClientBaseUrl({ provider: "openai", baseUrl: url }, "  ")).toBeUndefined();
    expect(resolveOpenAIClientBaseUrl({ provider: " OpenAI ", baseUrl: "   " })).toBeUndefined();
    expect(() => resolveOpenAIClientBaseUrl({ ...openrouter, baseUrl: "  " })).toThrow(
      'Provider "openrouter" requires an explicit base URL',
    );
  });
});
