import type { AssistantMessage } from "@openclaw/llm-core";
import { expect, it, vi } from "vitest";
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
const accountLimit =
  "429 This request would exceed your account's rate limit. Please try again later.";
const rateLimited = (
  errorMessage = accountLimit,
  retryAfterMs = accountResetMs,
): AssistantMessage =>
  makeAgentAssistantMessage({
    content: [],
    stopReason: "error",
    retryAfterMs,
    errorMessage,
  });

const model = (provider: string) => ({
  provider,
  id: `${provider}-gated-model`,
  baseUrl: `https://${provider}.invalid/v1`,
});

it.each([
  accountLimit,
  "429 litellm.RateLimitError: AnthropicException - This request would exceed your account's rate limit. Please try again later.",
])("holds a self-managed provider for one minute at most: %s", async (errorMessage) => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-managed-${errorMessage}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(rateLimited(errorMessage));

      await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
        reason: "rate_limit",
        rateLimitResetAt: Date.now() + 60_000,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      // The next request reaches the upstream gateway instead of waiting out the account reset.
      const admitted = createProviderRateLimitRequest(managed, options).wait();
      await vi.advanceTimersByTimeAsync(250);
      await expect(admitted).resolves.toBeUndefined();
    });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the full floor for an explicit shared limit on a self-managed provider", async () => {
  await withSnapshot(async () => {
    const managed = model("litellm");
    const options = { apiKey: "sk-shared" };
    createProviderRateLimitRequest(managed, options).observe?.(
      rateLimited("429 Rate limit reached in organization org-test on requests per min."),
    );

    expect(getProviderRateLimitState(managed, options)?.retryAt).toBeGreaterThan(
      Date.now() + 60_000,
    );
  });
});

it("keeps a short shared retry floor on a self-managed provider", async () => {
  await withSnapshot(async () => {
    const managed = model("litellm");
    const options = { apiKey: "sk-short-shared", maxRetryDelayMs: 100 };
    const before = Date.now();
    createProviderRateLimitRequest(managed, options).observe?.(
      rateLimited("429 Workspace rate limit reached", 30_000),
    );

    expect(getProviderRateLimitState(managed, options)?.retryAt).toBeGreaterThanOrEqual(
      before + 29_000,
    );
    await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
      reason: "rate_limit",
    });
  });
});

it.each(["model_per_project", "model_per_project_itpm", "model_per_project_otpm"])(
  "keeps the LiteLLM %s retry floor on a self-managed provider",
  async (scope) => {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-${scope}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(
        rateLimited(
          `429 Rate limit exceeded for ${scope}: test-project:test-model. Limit type: requests.`,
          60_000,
        ),
      );

      await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
        reason: "rate_limit",
      });
    });
  },
);

it.each([
  "model_per_organization",
  "organization",
  "team",
  "model_per_team",
  "model_per_team_otpm",
  "api_key",
])("keeps the full LiteLLM %s retry window on a self-managed provider", async (scope) => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-${scope}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(
        rateLimited(
          `429 Rate limit exceeded for ${scope}: test-owner:test-model. Limit type: requests.`,
          120_000,
        ),
      );

      await vi.advanceTimersByTimeAsync(75_000);
      // Still inside the advertised 120 s window: the request must be refused locally, not admitted.
      const refused = expect(
        createProviderRateLimitRequest(managed, options).wait(),
      ).rejects.toMatchObject({ reason: "rate_limit" });
      await vi.advanceTimersByTimeAsync(250);
      await refused;
    });
  } finally {
    vi.useRealTimers();
  }
});

// Refusals from LiteLLM's legacy limiter (parallel_request_limiter.py).
it.each([
  "429 LiteLLM Rate Limit Handler for rate limit type = team. Crossed TPM / RPM / Max Parallel Request Limit. current rpm: 1, rpm limit: 1",
  "429 LiteLLM Rate Limit Handler for rate limit type = model_per_key. Crossed TPM / RPM / Max Parallel Request Limit. current rpm: 1, rpm limit: 1",
  "429 Max parallel request limit reached Crossed TPM / RPM / Max Parallel Request Limit. Hit limit for key. Current limits: max_parallel_requests: 0",
  "429 Max parallel request limit reached Hit Global Limit: Limit=1, current: 1",
])("keeps the legacy LiteLLM retry window: %s", async (errorMessage) => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-${errorMessage}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(rateLimited(errorMessage, 30_000));

      await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
        reason: "rate_limit",
        rateLimitResetAt: Date.now() + 30_000,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      const admitted = createProviderRateLimitRequest(managed, options).wait();
      await vi.advanceTimersByTimeAsync(250);
      await expect(admitted).resolves.toBeUndefined();
    });
  } finally {
    vi.useRealTimers();
  }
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
