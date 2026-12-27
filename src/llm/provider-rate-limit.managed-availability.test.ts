import type { AssistantMessage } from "@openclaw/llm-core";
import { expect, it, vi } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  createProviderRateLimitRequest,
  getProviderRateLimitState,
  waitForOrdinaryProviderSend,
  withTargetedRateLimitProbe,
} from "./provider-rate-limit.js";

const snapshot = createPluginMetadataSnapshotFixture({
  plugins: [
    { id: "litellm", providers: ["litellm"], managesOwnAvailability: true },
    { id: "direct", providers: ["direct"] },
  ],
});
const withSnapshot = (run: () => Promise<void>) =>
  withPluginMetadataSnapshotScope(snapshot, run, { trustConfigIdentity: true });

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

const capacityRefusals = [
  "429 Model capacity reached for test-model. Priority: None, Rate limit type: requests, Model TPM: not configured, Model RPM: 1, Remaining: -1",
  "429 Priority-based rate limit exceeded. Model: test-model, Priority: low, Rate limit type: tokens, Model TPM: 100, Model RPM: 1, Remaining: -1, Model saturation: 100.0%",
  "429 Model test-model is at 85% of its capacity, at or above the saturation threshold of 80%, trying fallbacks first. Priority: low",
  "429 Team model_rpm_limit reached for test-model and the model is saturated, so there is no idle capacity to borrow. Team: test-team, Rate limit type: requests, Team model_rpm_limit: 1, Remaining: -1, Model saturation: 100.0%",
  "429 Customer organization model_tpm_limit borrow cap reached for test-model: the customer organization may use at most 2.0x its model_tpm_limit while borrowing idle capacity. Customer organization: test-org, Rate limit type: tokens, Customer organization model_tpm_limit: 100, Borrow cap: 200, Remaining: -1, Model saturation: 50.0%",
  "429 Priority class share reached for test-model and the model is saturated. Key: test-key, Priority: low, Active callers in class: 2, Active classes: 1, Rate limit type: requests, Share: 1, Remaining: -1, Model saturation: 100.0%",
];

it.each(
  capacityRefusals.flatMap((message) => [[30_000, message] as const, [120_000, message] as const]),
)("keeps the %i ms LiteLLM capacity window: %s", async (windowMs, errorMessage) => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-${windowMs}-${errorMessage}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(
        rateLimited(errorMessage, windowMs),
      );

      await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
        reason: "rate_limit",
        rateLimitResetAt: Date.now() + windowMs,
      });
      await vi.advanceTimersByTimeAsync(windowMs);
      const admitted = createProviderRateLimitRequest(managed, options).wait();
      await vi.advanceTimersByTimeAsync(250);
      await expect(admitted).resolves.toBeUndefined();
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(["TPM", "RPM"])(
  "keeps a short floor for the LiteLLM dynamic limiter %s refusal without Retry-After",
  async (unit) => {
    await withSnapshot(async () => {
      const managed = model("litellm");
      const options = { apiKey: `sk-dynamic-${unit}`, maxRetryDelayMs: 100 };
      createProviderRateLimitRequest(managed, options).observe?.(
        makeAgentAssistantMessage({
          content: [],
          stopReason: "error",
          errorMessage: `429 Key=test-key over available ${unit}=0. Model ${unit}=10, Active keys=2`,
        }),
      );

      await expect(createProviderRateLimitRequest(managed, options).wait()).rejects.toMatchObject({
        reason: "rate_limit",
      });
    });
  },
);

const sibling = (provider: string, id: string) => ({ ...model(provider), id });
const keyRefusal = (scope: string) =>
  `429 Rate limit exceeded for ${scope}: test-owner. Limit type: requests.`;

it.each([
  keyRefusal("api_key"),
  keyRefusal("user"),
  keyRefusal("team"),
  keyRefusal("team_member"),
  keyRefusal("organization"),
  "429 LiteLLM Rate Limit Handler for rate limit type = key. Crossed TPM / RPM / Max Parallel Request Limit. current rpm: 1, rpm limit: 1",
  "429 Max parallel request limit reached Crossed TPM / RPM / Max Parallel Request Limit. Hit limit for team. Current limits: max_parallel_requests: 0",
])("holds a key-wide LiteLLM quota across models: %s", async (errorMessage) => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const options = { apiKey: `sk-wide-${errorMessage}`, maxRetryDelayMs: 100 };
      const resetAt = Date.now() + 120_000;
      createProviderRateLimitRequest(sibling("litellm", "first"), options).observe?.(
        rateLimited(errorMessage, 120_000),
      );

      for (const id of ["second", "third"]) {
        await expect(
          createProviderRateLimitRequest(sibling("litellm", id), options).wait(),
        ).rejects.toMatchObject({ reason: "rate_limit", rateLimitResetAt: resetAt });
      }
      expect(getProviderRateLimitState(sibling("litellm", "second"), options)?.retryAt).toBe(
        resetAt,
      );
      await createProviderRateLimitRequest(sibling("litellm", "second"), {
        apiKey: "sk-other",
        maxRetryDelayMs: 100,
      }).wait();
      await createProviderRateLimitRequest(
        { ...sibling("litellm", "second"), baseUrl: "https://other.invalid/v1" },
        options,
      ).wait();

      await vi.advanceTimersByTimeAsync(120_000);
      const admitted = createProviderRateLimitRequest(sibling("litellm", "second"), options).wait();
      await vi.advanceTimersByTimeAsync(250);
      await expect(admitted).resolves.toBeUndefined();
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["litellm", keyRefusal("model_per_key")],
  ["litellm", keyRefusal("model_per_team")],
  ["litellm", keyRefusal("end_user")],
  ["litellm", capacityRefusals[0]],
  ["litellm", capacityRefusals[1]],
  ["litellm", accountLimit],
  ["litellm", `429 litellm.RateLimitError: ${keyRefusal("api_key").slice(4)}`],
  ["direct", keyRefusal("api_key")],
])("keeps a %s refusal on the refused model: %s", async (provider, errorMessage) => {
  await withSnapshot(async () => {
    const options = { apiKey: `sk-narrow-${provider}-${errorMessage}`, maxRetryDelayMs: 100 };
    createProviderRateLimitRequest(sibling(provider, "first"), options).observe?.(
      rateLimited(errorMessage, 120_000),
    );

    expect(getProviderRateLimitState(sibling(provider, "second"), options)).toBeUndefined();
    await createProviderRateLimitRequest(sibling(provider, "second"), options).wait();
  });
});

it("keeps a queued send held when a sibling model reports a key-wide quota", async () => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const options = { apiKey: "sk-queued", maxRetryDelayMs: 0 };
      const queuedModel = sibling("litellm", "queued");
      createProviderRateLimitRequest(queuedModel, options).observe?.(
        rateLimited(capacityRefusals[0], 30_000),
      );
      let admitted = false;
      const queued = createProviderRateLimitRequest(queuedModel, options)
        .wait()
        .then(() => (admitted = true));
      createProviderRateLimitRequest(sibling("litellm", "first"), options).observe?.(
        rateLimited(keyRefusal("api_key"), 120_000),
      );

      await vi.advanceTimersByTimeAsync(119_000);
      expect(admitted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      await queued;
      expect(admitted).toBe(true);
    });
  } finally {
    vi.useRealTimers();
  }
});

it("holds a physical resend and a targeted check on a sibling model", async () => {
  vi.useFakeTimers();
  try {
    await withSnapshot(async () => {
      const options = { apiKey: "sk-physical", maxRetryDelayMs: 100 };
      const checked = sibling("litellm", "checked");
      createProviderRateLimitRequest(checked, options).observe?.(rateLimited());
      await vi.advanceTimersByTimeAsync(1_000);
      createProviderRateLimitRequest(sibling("litellm", "first"), options).observe?.(
        rateLimited(keyRefusal("api_key"), 50_000),
      );

      await expect(
        withTargetedRateLimitProbe({ matchesBearer: () => true }, () =>
          createProviderRateLimitRequest(checked, options).wait(),
        ),
      ).rejects.toMatchObject({ reason: "rate_limit" });

      let sent = false;
      const resend = waitForOrdinaryProviderSend(
        sibling("litellm", "resend"),
        { authorization: "Bearer sk-physical" },
        undefined,
        undefined,
      );
      expect(resend).toBeDefined();
      void resend?.then(() => (sent = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toBe(false);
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
