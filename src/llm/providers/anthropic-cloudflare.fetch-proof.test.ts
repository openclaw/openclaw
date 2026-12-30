import type { Context, Model } from "@openclaw/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../stream.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";

const CLOUDFLARE_ANTHROPIC_MODEL = makeProviderModelFixture<"anthropic-messages">({
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  provider: "cloudflare-ai-gateway",
  baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic/v1/messages",
  reasoning: true,
  contextWindow: 200_000,
});

const context = {
  messages: [{ role: "user", content: "hi", timestamp: 1 }],
} satisfies Context;

describe("Anthropic Cloudflare guard-specific SSRF blocking proof", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blocks a private-IP request before globalThis.fetch is called (guard-specific behavior)", async () => {
    let globalFetchCalled = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        globalFetchCalled++;
        return new Response(null, { status: 500 });
      }),
    );

    const blockedModel = {
      ...CLOUDFLARE_ANTHROPIC_MODEL,
      baseUrl: "http://169.254.169.254/v1",
    } satisfies Model<"anthropic-messages">;

    const { streamAnthropic } = await import("@openclaw/ai/internal/anthropic");
    const stream = streamAnthropic(blockedModel, context, {
      apiKey: "sk-ant-test",
    });
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBeTruthy();

    expect(globalFetchCalled).toBe(0);
  });
});
