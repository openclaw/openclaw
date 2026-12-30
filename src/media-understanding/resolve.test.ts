import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { setCurrentManifestModelIdNormalizationPolicies } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { expectDefined } from "@openclaw/normalization-core";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { describe, expect, it, vi } from "vitest";
import { getProviderLocalServiceReadinessHeaders } from "../agents/provider-local-service-readiness.js";
import type { OpenClawConfig } from "../config/types.js";
import type { SecretRef } from "../config/types.secrets.js";
import type {
  MediaUnderstandingConfig,
  MediaUnderstandingModelConfig,
} from "../config/types.tools.js";
import * as publicSurfaceLoader from "../plugins/public-surface-loader.js";
import {
  resolveImageRequestEndpoint,
  resolveMediaRuntimeTimeoutMs,
  resolveModelEntries,
  resolveTimeoutMs,
  type ResolveImageModelRequest,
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
  modelOverride?: ProviderModelRef,
) {
  const cfg: OpenClawConfig = { tools: { media: { models } } };
  return resolveModelEntries({
    cfg,
    capability,
    config: { preferredModel },
    providerRegistry,
    modelOverride,
  });
}

it.each(["plain", "bearer"])(
  "defers the shadowed legacy image %s credential until readiness",
  async (kind) => {
    const legacy: SecretRef = {
      source: "env",
      provider: "default",
      id: "UNAVAILABLE_IMAGE_LEGACY",
    };
    const named: SecretRef = { source: "env", provider: "default", id: "IMAGE_VISION_KEY" };
    const image: MediaUnderstandingConfig = {
      baseUrl: "http://127.0.0.1:11434",
      ...(kind === "bearer"
        ? { request: { auth: { mode: "authorization-bearer", token: legacy } } }
        : {}),
    };
    const entry: MediaUnderstandingModelConfig = {
      provider: "ollama",
      ...(kind === "plain"
        ? {
            request: {
              headers: { "X-API-Key": legacy },
              auth: { mode: "header", headerName: "X-API-Key", prefix: "Vision::", value: named },
            },
          }
        : {}),
    };
    const overlay: MediaUnderstandingModelConfig | undefined =
      kind === "bearer"
        ? {
            provider: "ollama",
            model: "vision",
            request: {
              auth: {
                mode: "header",
                headerName: "Authorization",
                prefix: "Vision::",
                value: named,
              },
            },
          }
        : undefined;
    let legacyAvailable = false;
    const resolveRequest = vi.fn<ResolveImageModelRequest>(
      async (owner, headerNames, useBearer, useHeader) => {
        expect([image, entry, overlay].some((original) => original === owner)).toBe(true);
        if ((headerNames.length > 0 || useBearer) && !legacyAvailable) {
          throw new Error("Legacy image credential is unavailable");
        }
        const request = owner.request;
        return {
          ...request,
          ...(headerNames.length > 0 ? { headers: { "X-API-Key": "legacy-plain" } } : {}),
          auth:
            useHeader && request?.auth?.mode === "header"
              ? { ...request.auth, value: "vision-key" }
              : useBearer && request?.auth?.mode === "authorization-bearer"
                ? { ...request.auth, token: "legacy-bearer" }
                : request?.auth,
        };
      },
    );
    const endpoint = await resolveImageRequestEndpoint(image, entry, resolveRequest, true, overlay);
    expect(endpoint?.headers).toEqual(
      kind === "plain"
        ? { "X-API-Key": "Vision::vision-key" }
        : { Authorization: "Vision::vision-key" },
    );
    expect(
      endpoint?.redactErrorText?.(
        "bare=vision-key wire=Vision::vision-key unused=legacy-plain legacy-bearer",
        endpoint.headers,
      ),
    ).toBe("bare=*** wire=*** unused=legacy-plain legacy-bearer");
    expect(resolveRequest.mock.calls.some(([, names, bearer]) => names.length > 0 || bearer)).toBe(
      false,
    );
    const createHeaders = vi.fn((headers?: Record<string, string>) => ({
      "X-Provider": "provider-only",
      ...headers,
    }));
    const target = expectDefined(
      endpoint?.buildLocalServiceTarget?.(
        { providerId: "ollama", baseUrl: "http://127.0.0.1:11434" },
        createHeaders,
      ),
      "Expected private readiness target",
    );
    expect(Object.keys(target)).toEqual(["providerId", "baseUrl"]);
    const resolveReadinessHeaders = expectDefined(
      getProviderLocalServiceReadinessHeaders(target),
      "Expected deferred readiness headers",
    );
    expect(getProviderLocalServiceReadinessHeaders({ ...target })).toBe(resolveReadinessHeaders);
    expect(createHeaders).not.toHaveBeenCalled();
    legacyAvailable = true;
    const readiness = await resolveReadinessHeaders();
    expect(readiness).toEqual({
      "X-Provider": "provider-only",
      ...(kind === "plain"
        ? { "X-API-Key": "legacy-plain" }
        : { Authorization: "Bearer legacy-bearer" }),
    });
    expect(endpoint?.headers).toEqual(
      kind === "plain"
        ? { "X-API-Key": "Vision::vision-key" }
        : { Authorization: "Vision::vision-key" },
    );
  },
);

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
  it("keeps matching when an Ollama policy omits the alias helper", () => {
    const artifact = vi
      .spyOn(publicSurfaceLoader, "loadBundledPluginPublicArtifactModuleFromCandidatesSync")
      .mockReturnValue({});
    try {
      expect(
        resolve(
          [{ provider: "ollama", model: "gemma4", capabilities: ["image"] }],
          "image",
          undefined,
          { provider: "ollama", model: "gemma4:latest" },
        ),
      ).toEqual([{ entry: { provider: "ollama", model: "gemma4:latest" } }]);
    } finally {
      artifact.mockRestore();
    }
  });

  it.each([
    ["ollama", "gemma4", "gemma4:latest", true],
    ["ollama", "gemma4:latest", "gemma4", true],
    ["ollama", "team/gemma4", "team/gemma4:latest", true],
    ["ollama", "ollama/gemma4", "gemma4:latest", false],
    ["ollama", "gemma4:e4b", "gemma4:latest", false],
    ["ollama", "gemma4", "gemma4:cloud", false],
    ["ollama-cloud", "gemma4", "gemma4:latest", false],
    ["openai", "gemma4", "gemma4:latest", false],
  ] as const)(
    "preserves only an equivalent %s media endpoint for %s pinned as %s",
    (provider, model, requested, matches) => {
      const entry: MediaUnderstandingModelConfig = {
        provider,
        model,
        capabilities: ["image"],
        baseUrl: "https://vision.example.test",
      };
      const pin = { provider, model: requested };
      expect(resolve([entry], "image", undefined, pin)).toEqual([
        matches
          ? {
              entry: { ...entry, model: requested },
              configuredModelIndex: 0,
              secretOwnerId: "media-model:shared:0",
            }
          : { entry: pin },
      ]);
      const exact = { ...entry, model: requested, baseUrl: "https://exact.example.test" };
      expect(resolve([entry, exact], "image", undefined, pin)[0]?.entry).toBe(exact);
    },
  );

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
        defaultModel: "default",
      })[0]?.entry.baseUrl;
    expect(endpoint("default")).toBe(implicit.baseUrl);
    expect(endpoint("different")).toBeUndefined();
    expect(endpoint("default", [implicit, exact])).toBe(exact.baseUrl);
  });

  it.each([
    "pin",
    "prefixed pin",
    "qualified preference",
    "bare preference",
    "provider preference",
    "aliased provider preference",
  ] as const)(
    "keeps the configured account for a literal %s ahead of equivalent aliases",
    (mode) => {
      const model = "gemini-3-flash-preview";
      const alias: MediaUnderstandingModelConfig = {
        provider: mode === "provider preference" ? "gemini" : "google",
        model: mode === "provider preference" ? model : "gemini-3-flash",
        profile: "google:alias",
        capabilities: ["audio"],
      };
      const canonical = mode === "prefixed pin" ? `google/${model}` : model;
      const models = [
        alias,
        ...(mode === "bare preference" ? [{ ...alias, model: `google/${model}` }] : []),
        { ...alias, provider: "google", model: canonical, profile: "google:canonical" },
      ];
      const pin = mode.endsWith("pin") ? { provider: "google", model } : undefined;
      const preferred = pin
        ? undefined
        : mode === "bare preference"
          ? model
          : `${mode === "aliased provider preference" ? "gemini" : "google"}/${model}`;
      expect(resolve(models, "audio", preferred, pin)[0]?.entry.profile).toBe("google:canonical");
    },
  );

  it("keeps config order for a manifest alias pin despite a competing preference", () => {
    const work: MediaUnderstandingModelConfig = {
      provider: "acme",
      model: "vision-v2",
      profile: "acme:work",
      capabilities: ["audio"],
    };
    const personal = { ...work, model: "acme/vision-v2", profile: "acme:personal" };
    setCurrentManifestModelIdNormalizationPolicies(
      new Map([["acme", { aliases: { quick: "vision-v2" } }]]),
    );
    try {
      const pin = { provider: "acme", model: "quick" };
      expect(resolve([personal, work], "audio", "vision-v2", pin)[0]?.entry.profile).toBe(
        "acme:personal",
      );
    } finally {
      setCurrentManifestModelIdNormalizationPolicies(undefined);
    }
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

  it.each([
    { provider: "google", model: "gemini-3-flash-preview", preferred: "google/gemini-3-flash" },
    { provider: "google", model: "gemini-3-flash-preview", preferred: "gemini-3-flash" },
    {
      provider: "together",
      model: "moonshotai/Kimi-K2.6",
      preferred: "together/moonshotai/Kimi-K2.5",
    },
  ])(
    "orders media entries by the normalized preference $preferred",
    ({ provider, model, preferred }) => {
      const imageEntries = resolve(
        [
          { type: "cli", command: "unused-media-fixture" },
          { provider, model: "other-model", capabilities: ["image"] },
          { provider, model, capabilities: ["image"] },
        ],
        "image",
        preferred,
      );
      expect(imageEntries).toMatchObject([
        { entry: { model }, secretOwnerId: "media-model:shared:2" },
        { entry: { model: "other-model" }, secretOwnerId: "media-model:shared:1" },
      ]);
    },
  );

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
