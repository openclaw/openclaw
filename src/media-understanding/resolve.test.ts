import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import {
  resolveImageRequestEndpoint,
  resolveMediaRuntimeTimeoutMs,
  resolveModelEntries,
  resolveTimeoutMs,
} from "./resolve.js";
import type { MediaUnderstandingCapability } from "./types.js";

const providerRegistry = new Map<string, { capabilities: MediaUnderstandingCapability[] }>([
  ["openai", { capabilities: ["image"] }],
  ["groq", { capabilities: ["audio"] }],
]);

function resolve(
  models: MediaUnderstandingModelConfig[],
  capability: MediaUnderstandingCapability,
  preferredModel?: string,
) {
  const cfg: OpenClawConfig = { tools: { media: { models } } };
  return resolveModelEntries({ cfg, capability, config: { preferredModel }, providerRegistry });
}

describe("media timeout resolution", () => {
  it("caps configured media timeout seconds to timer-safe values", () => {
    expect(resolveTimeoutMs(Number.MAX_VALUE, 60)).toBe(MAX_TIMER_TIMEOUT_MS);
    expect(resolveTimeoutMs(undefined, Number.MAX_VALUE)).toBe(MAX_TIMER_TIMEOUT_MS);
  });

  it("caps explicit runtime timeout milliseconds to timer-safe values", () => {
    expect(resolveMediaRuntimeTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_TIMER_TIMEOUT_MS);
    expect(resolveMediaRuntimeTimeoutMs(undefined)).toBe(30_000);
  });
});

describe("resolveModelEntries", () => {
  it.each(["audio", "video"] as const)(
    "pins an explicit %s model, reusing only its exact configured descriptor",
    (capability) => {
      const other = { provider: "google", model: "configured", capabilities: [capability] };
      const exact = { ...other, provider: "openai", model: "whisper-1", baseUrl: "https://a.test" };
      const pinned = (models: MediaUnderstandingModelConfig[]) =>
        resolveModelEntries({
          cfg: { tools: { media: { models } } },
          capability,
          providerRegistry,
          modelOverride: { provider: "openai", model: "whisper-1" },
        });
      const requested = [{ entry: { provider: "openai", model: "whisper-1" } }];
      expect(pinned([])).toEqual(requested);
      expect(pinned([other])).toEqual(requested);
      expect(pinned([other, exact])).toEqual([
        { entry: exact, configuredModelIndex: 1, secretOwnerId: "media-model:shared:1" },
      ]);
    },
  );

  it("uses the implicit audio default's endpoint only for that pin", () => {
    const implicit = { provider: "groq", baseUrl: "https://proxy.test" };
    const exact = { ...implicit, model: "default", baseUrl: "https://explicit.test" };
    const endpoint = (model: string, models: MediaUnderstandingModelConfig[] = [implicit]) =>
      resolveModelEntries({
        cfg: { tools: { media: { models } } },
        capability: "audio",
        providerRegistry,
        modelOverride: { provider: "groq", model },
        defaultAudioModel: "default",
      })[0]?.entry.baseUrl;
    expect(endpoint("default")).toBe(implicit.baseUrl);
    expect(endpoint("different")).toBeUndefined();
    expect(endpoint("default", [implicit, exact])).toBe(exact.baseUrl);
  });

  it("uses provider capabilities for shared entries without explicit caps", () => {
    const models = [{ provider: "openai", model: "gpt-5.4" }];
    const imageEntries = resolve(models, "image");
    expect(imageEntries).toMatchObject([
      {
        entry: { provider: "openai", model: "gpt-5.4" },
        secretOwnerId: "media-model:shared:0",
      },
    ]);

    expect(resolve(models, "audio")).toHaveLength(0);
  });

  it("orders capability-tagged shared entries by the per-capability preference", () => {
    const imageEntries = resolve(
      [
        { type: "cli", command: "unused-media-fixture" },
        { provider: "openai", model: "gpt-5.4-mini", capabilities: ["image"] },
        { provider: "openai", model: "gpt-5.4", capabilities: ["image"] },
      ],
      "image",
      "openai/gpt-5.4",
    );
    expect(imageEntries).toMatchObject([
      { entry: { model: "gpt-5.4" }, secretOwnerId: "media-model:shared:2" },
      { entry: { model: "gpt-5.4-mini" }, secretOwnerId: "media-model:shared:1" },
    ]);
  });

  it("ranks an exact provider-qualified preference above a matching bare model id", () => {
    const entries = resolve(
      [
        { provider: "openrouter", model: "openai/gpt-5.4", capabilities: ["image"] },
        { provider: "openai", model: "gpt-5.4", capabilities: ["image"] },
      ],
      "image",
      "openai/gpt-5.4",
    );
    expect(entries[0]?.entry).toMatchObject({ provider: "openai", model: "gpt-5.4" });
  });

  it("prefers a provider-default entry without requiring a model id", () => {
    const entries = resolve(
      [
        { provider: "groq", model: "whisper-large-v3", capabilities: ["audio"] },
        { provider: "openai", capabilities: ["audio"] },
      ],
      "audio",
      "provider:openai",
    );
    expect(entries[0]?.entry.provider).toBe("openai");
  });
});

describe("image request endpoint bearer", () => {
  it("uses the image-default bearer when the selected model has no request override", async () => {
    const config = {
      baseUrl: "https://vision.example/api",
      request: { auth: { mode: "authorization-bearer" as const, token: "vision-token" } },
    };
    const endpoint = await resolveImageRequestEndpoint(config, {
      provider: "ollama",
      model: "qwen2.5vl:7b",
      capabilities: ["image"],
    });
    expect(endpoint).toMatchObject({
      baseUrl: "https://vision.example/api",
      headers: { Authorization: "Bearer vision-token" },
    });
  });
});

describe("image request endpoint credential precedence", () => {
  it("keeps a model Authorization header above the image-default bearer", async () => {
    const config = {
      baseUrl: "https://vision.example/api",
      request: { auth: { mode: "authorization-bearer" as const, token: "default-token" } },
    };
    const endpoint = await resolveImageRequestEndpoint(config, {
      provider: "ollama",
      model: "qwen2.5vl:7b",
      capabilities: ["image"],
      request: { headers: { Authorization: "Bearer model-token" } },
    });
    expect(endpoint).toMatchObject({
      baseUrl: "https://vision.example/api",
      headers: { Authorization: "Bearer model-token" },
    });
  });
});
