import type { AssistantMessage } from "@openclaw/llm-core";
import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  createProviderRateLimitRequest,
  getProviderRateLimitState,
} from "./provider-rate-limit.js";

const snapshot = createPluginMetadataSnapshotFixture({
  plugins: [
    { id: "litellm", providers: ["litellm"], managesOwnAvailability: true },
    { id: "direct", providers: ["direct"] },
  ],
});
const withSnapshot = (run: () => Promise<void>) =>
  withPluginMetadataSnapshotScope(snapshot, run, { trustConfigIdentity: true });

// One routed account reported its multi-day reset window; the gateway can still route elsewhere.
const accountResetMs = 147_151_000;
const rateLimited = (): AssistantMessage =>
  makeAgentAssistantMessage({
    content: [],
    stopReason: "error",
    retryAfterMs: accountResetMs,
    errorMessage:
      "429 This request would exceed your account's rate limit. Please try again later.",
  });

const model = (provider: string) => ({
  provider,
  id: `${provider}-gated-model`,
  baseUrl: `https://${provider}.invalid/v1`,
});

it("does not hold a local shared gate for providers that manage their own availability", async () => {
  await withSnapshot(async () => {
    const managed = model("litellm");
    const request = createProviderRateLimitRequest(managed, { apiKey: "sk-managed" });
    request.observe?.(rateLimited());

    expect(getProviderRateLimitState(managed, { apiKey: "sk-managed" })).toBeUndefined();
    // The next request reaches the upstream gateway instead of failing locally.
    await expect(
      createProviderRateLimitRequest(managed, { apiKey: "sk-managed" }).wait(),
    ).resolves.toBeUndefined();
  });
});

it("keeps the shared gate for providers without an availability declaration", async () => {
  await withSnapshot(async () => {
    const direct = model("direct");
    const request = createProviderRateLimitRequest(direct, { apiKey: "sk-direct" });
    request.observe?.(rateLimited());

    expect(getProviderRateLimitState(direct, { apiKey: "sk-direct" })).toMatchObject({
      retryAt: expect.any(Number),
    });
    await expect(
      createProviderRateLimitRequest(direct, { apiKey: "sk-direct" }).wait(),
    ).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
  });
});
