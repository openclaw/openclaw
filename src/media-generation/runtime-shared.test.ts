import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { describe, expect, it } from "vitest";
import { parseGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { resolveApiKeyForProviderCore } from "../agents/model-auth-provider.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { ProviderHttpError } from "../agents/provider-http-errors.js";
import { resolveProviderHttpRequestConfig } from "../media-understanding/shared.js";
import { buildDashscopeVideoGenerationProvider } from "../plugin-sdk/video-generation.js";
import { downloadGeneratedVideoAsset } from "./provider-assets.js";
import {
  resolveCapabilityModelCandidates,
  resolveCapabilityModelCandidatesAsync,
  resolveMediaProviderRequestTimeoutMs as requestTimeout,
  resolveReferenceImageCapabilityError,
  runMediaGenerationCandidates,
  throwCapabilityGenerationFailure,
} from "./runtime-shared.js";

function configuredProvider(id: string, defaultModel = `${id}-image`) {
  return { id, defaultModel, isConfiguredAsync: async () => true };
}
function ref(provider: string, model = `${provider}-image`) {
  return { provider, model };
}

type CandidateParams = Parameters<typeof resolveCapabilityModelCandidatesAsync>[0];
function candidateParams(overrides: Partial<Omit<CandidateParams, "parseModelRef">>) {
  return { cfg: {}, modelConfig: undefined, parseModelRef: parseGenerationModelRef, ...overrides };
}

function resolveCandidates(
  providers: ReturnType<NonNullable<CandidateParams["listProviders"]>>,
  overrides: Parameters<typeof candidateParams>[0] = {},
) {
  return resolveCapabilityModelCandidatesAsync(
    candidateParams({ listProviders: () => providers, ...overrides }),
  );
}

function providerConfig(id: string, apiKey: string, baseUrl: string, auth?: "api-key") {
  return {
    models: { providers: { [id]: { apiKey, baseUrl, models: [], ...(auth && { auth }) } } },
  };
}

type RunParams = Parameters<typeof runMediaGenerationCandidates>[0];

function candidateRequest(capability: RunParams["capability"], providers: string[]) {
  const [primary, ...fallbacks] = providers.map((provider) => `${provider}/model`);
  const mediaModels = { [capability]: { primary, fallbacks } };
  return { cfg: { agents: { defaults: { mediaModels } } }, autoProviderFallback: false };
}

const imageModels = { primary: "google/google-image", fallbacks: ["fal/fal-ai/flux/dev"] };
const google = configuredProvider("google");
const fal = configuredProvider("fal", "fal-ai/flux/dev");
const openai = configuredProvider("openai");

it.each([
  ["standard-key", "https://dashscope.example.test", true],
  ["subscription-key", "https://dashscope.example.test", false],
  ["standard-key", "https://coding.example.test", false],
] as const)("enforces DashScope policy (%s, %s)", async (apiKey, baseUrl, allowed) => {
  const provider = buildDashscopeVideoGenerationProvider({
    providerId: "qwen",
    label: "Qwen",
    taskLabel: "Qwen",
    defaultBaseUrl: "https://dashscope.example.test",
    credentialPolicy: {
      acceptsApiKey: (key) => key === "standard-key",
      acceptsBaseUrl: (url) => url !== "https://coding.example.test",
      unsupportedMessage: "Use Standard credentials and endpoint",
    },
  });
  const params = candidateParams({
    cfg: providerConfig("qwen", apiKey, baseUrl, "api-key"),
    listProviders: () => [provider],
  });
  const expected = allowed ? [{ provider: "qwen", model: provider.defaultModel }] : [];
  expect(resolveCapabilityModelCandidates(params)).toEqual(expected);
  expect(await resolveCapabilityModelCandidatesAsync(params)).toEqual(expected);
});

it.each([
  [0, undefined, undefined],
  [1, { enabled: false }, "p/m does not support reference-image edit inputs"],
  [2, { enabled: true, maxInputImages: 1 }, "p/m supports at most 1 reference image, 2 requested"],
  [11, { enabled: true }, "p/m supports at most 10 reference images, 11 requested"],
] as const)("validates %s reference-image inputs", (inputImageCount, edit, error) => {
  const params = { candidateRef: "p/m", inputImageCount, edit };
  expect(resolveReferenceImageCapabilityError(params)).toBe(error);
});

type ProviderOrderCase = {
  name: string;
  providers: Parameters<typeof resolveCandidates>[0];
  primary: string;
  modelConfig: CandidateParams["modelConfig"];
  expected: ReturnType<typeof ref>[];
};
it.each`
  name          | providers                                          | primary               | modelConfig    | expected
  ${"explicit"} | ${[google, openai, configuredProvider("minimax")]} | ${"openai/text"}      | ${imageModels} | ${[ref("google"), ref("fal", "fal-ai/flux/dev"), ref("openai"), ref("minimax")]}
  ${"alias"}    | ${[fal, { ...openai, aliases: ["media-alias"] }]}  | ${"media-alias/text"} | ${undefined}   | ${[ref("openai"), ref("fal", "fal-ai/flux/dev")]}
`(
  "orders provider defaults after $name",
  async ({ providers, expected, primary, modelConfig }: ProviderOrderCase) => {
    const options = { cfg: { agents: { defaults: { model: { primary } } } }, modelConfig };
    await expect(resolveCandidates(providers, options)).resolves.toEqual(expected);
  },
);

it("treats an explicit model override as exact-only", async () => {
  const options = { modelConfig: imageModels, modelOverride: "openai/openai-image" };
  await expect(resolveCandidates([google], options)).resolves.toEqual([ref("openai")]);
});

it.each([
  ["uses generic auth without custom readiness", undefined, true],
  ["honors an owner readiness veto over generic auth", () => false, false],
] as const)("%s", async (_name, isConfigured, allowed) => {
  const candidates = await resolveCandidates(
    [{ id: "media", defaultModel: "video", isConfigured }],
    { cfg: providerConfig("media", "test-key", "https://media.example.test/v1") },
  );

  expect(candidates).toEqual(allowed ? [ref("media", "video")] : []);
});

it("uses async readiness and observes an in-process credential change", async () => {
  let configured = false;
  const provider = {
    ...configuredProvider("media", "image"),
    isConfigured: () => {
      throw new Error("deprecated readiness must not run");
    },
    isConfiguredAsync: async () => configured,
  };
  const resolve = () => resolveCandidates([provider]);
  expect(await resolve()).toEqual([]);
  configured = true;
  expect(await resolve()).toEqual([ref("media", "image")]);
});

it("preserves missing, skipped, and failed attempts before the first usable result", async () => {
  const result = await runMediaGenerationCandidates({
    request: candidateRequest("image", ["missing", "skipped", "failed", "success", "unused"]),
    listProviders: () => [],
    capability: "image",
    getProvider(id) {
      if (id === "unused") {
        throw new Error("must stop after success");
      }
      return id === "missing" ? undefined : { id };
    },
    prepareCandidate(candidate) {
      if (candidate.provider === "skipped") {
        return "reference inputs unsupported";
      }
      return async (attempts) => {
        if (candidate.provider === "failed") {
          throw new Error("generation failed");
        }
        return { model: "selected-model", attempts };
      };
    },
  });

  const failure = (provider: string, error: string) => ({ ...ref(provider, "model"), error });
  expect(result).toEqual({
    model: "selected-model",
    attempts: [
      failure("missing", "No image-generation provider registered for missing"),
      failure("skipped", "reference inputs unsupported"),
      failure("failed", "generation failed"),
    ],
  });
});

it.each([503, 401, 403])(
  "does not generate a fallback after a completed video download fails with HTTP %s",
  async (status) => {
    const generated: string[] = [];
    const failure = new ProviderHttpError(`Video download failed (HTTP ${status})`, { status });
    const result = runMediaGenerationCandidates({
      request: {
        ...candidateRequest("video", ["primary", "fallback"]),
        authStore: createAuthProfileStoreFixture({
          "primary:default": createApiKeyCredential("primary", "synthetic-key"),
        }),
      },
      listProviders: () => [],
      capability: "video",
      getProvider: (id) => ({ id }),
      prepareCandidate: (candidate) => async () => {
        generated.push(candidate.provider);
        if (candidate.provider === "fallback") {
          return { buffer: Buffer.from("another paid video") };
        }
        return downloadGeneratedVideoAsset({
          url: "https://video.example.test/result.mp4",
          timeoutMs: 1_000,
          defaultTimeoutMs: 1_000,
          fetchFn: fetch,
          provider: "primary",
          taskId: "completed-task",
          label: "Video download",
          requestFailedMessage: "Video download failed",
          fetchResponse: async () => {
            throw failure;
          },
        });
      },
    });

    await expect(result).rejects.toBe(failure);
    expect(generated).toEqual(["primary"]);
    expect(failure.message).toContain("primary video task completed-task completed");
  },
);

it("propagates async prepare failures without submitting a fallback", async () => {
  const error = new Error("provider registry unavailable");
  const result = runMediaGenerationCandidates({
    request: candidateRequest("video", ["primary", "fallback"]),
    listProviders: () => [],
    capability: "video",
    getProvider(id) {
      expect(id).toBe("primary");
      return { id };
    },
    prepareCandidate() {
      return Promise.reject(error);
    },
  });

  await expect(result).rejects.toBe(error);
});

it.each([
  [Number.MAX_SAFE_INTEGER, 30_000, MAX_TIMER_TIMEOUT_MS],
  [0, 45_000, 45_000],
])("resolves timeout %s", (timeoutMs, providerDefaultTimeoutMs, expected) => {
  expect(requestTimeout({ timeoutMs, providerDefaultTimeoutMs })).toBe(expected);
});

it("collapses abort cascades behind the non-abort failure", () => {
  const error = "This operation was aborted";
  const abortedAttempts = ["minimax", "minimax-portal"].map((provider) => ({
    provider,
    model: "music-2.6",
    error,
  }));
  const params = {
    capabilityLabel: "music generation",
    attempts: [
      { provider: "google", model: "clip", error: "deadline too short" },
      ...abortedAttempts,
    ],
    lastError: new Error(error),
  };
  expect(() => throwCapabilityGenerationFailure(params)).toThrow(
    "All music generation models failed (3): google/clip: deadline too short | 2 fallback(s) aborted after the request was cancelled or timed out: minimax/music-2.6, minimax-portal/music-2.6",
  );
});

function policyFixture(
  capability: RunParams["capability"],
  rules: { allow?: string[]; deny?: string[] },
) {
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "guest",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({
      cfg: {},
      policy: { sourceAgent: "main", ...rules },
      manifestPlugins: [],
    }),
  });
  const generated: string[] = [];
  const generate = (providers: string[], modelOverride?: string) =>
    runMediaGenerationCandidates({
      request: { ...candidateRequest(capability, providers), modelOverride },
      listProviders: () => [],
      capability,
      getProvider: (id) => ({ id }),
      prepareCandidate: (candidate) => async () => {
        generated.push(`${candidate.provider}/${candidate.model}`);
        return candidate.provider;
      },
      operatorAuthority,
    });
  return { generate, generated };
}

const refusal = "Your operator role cannot use this model.";
it("limits generation candidates to the requester's role model policy", async () => {
  const { generate, generated } = policyFixture("image", { allow: ["allowed/model"] });
  await expect(generate(["denied", "allowed"])).resolves.toBe("allowed");
  await expect(generate(["allowed"], "denied/model")).rejects.toThrow(refusal);
  await expect(generate(["denied"])).rejects.toThrow(refusal);
  await expect(generate(["denied"], "allowed/model")).resolves.toBe("allowed");
  expect(generated).toEqual(["allowed/model", "allowed/model"]);
});

it.each(["image", "video", "music"] as const)(
  "follows the configured %s chain under a policy without an allow list, minus deny",
  async (capability) => {
    const { generate, generated } = policyFixture(capability, { deny: ["denied/model"] });
    await expect(generate(["configured"])).resolves.toBe("configured");
    await expect(generate(["denied", "configured"])).resolves.toBe("configured");
    await expect(generate(["denied"])).rejects.toThrow(refusal);
    await expect(generate(["configured"], "unlisted/model")).rejects.toThrow(refusal);
    await expect(generate(["configured"], "denied/model")).rejects.toThrow(refusal);
    expect(generated).toEqual(["configured/model", "configured/model"]);
  },
);

describe("automatic image defaults", () => {
  const stable = "google/gemini-3.1-flash-image";
  const preview = `${stable}-preview`;
  const provider = configuredProvider("openrouter", stable);
  function fixture(
    allow: string[],
    image?: { primary: string; fallbacks?: string[] },
    automaticImageDefaults = false,
  ) {
    const sent: string[] = [];
    const run = () =>
      runMediaGenerationCandidates({
        request: {
          cfg: {
            models: {
              providers: {
                openrouter: { baseUrl: "https://custom.openrouter.test/api/v1", models: [] },
              },
            },
            agents: { defaults: { mediaModels: { image } } },
          },
        },
        capability: "image",
        automaticImageDefaults,
        listProviders: () => [provider],
        getProvider: (id) => (id === provider.id ? provider : undefined),
        prepareCandidate:
          ({ model }) =>
          async () => {
            sent.push(model);
            if (model === stable) {
              throw new ProviderHttpError("missing stable", {
                status: 404,
                code: "model_not_found",
              });
            }
            return model;
          },
        operatorAuthority: createTestOperatorAuthority({
          profileId: "guest",
          scopes: ["operator.write"],
          modelPolicy: prepareOperatorModelPolicy({
            cfg: {},
            policy: { allow },
            manifestPlugins: [],
          }),
        }),
      });
    return { run, sent };
  }
  it("never dispatches a denied preview retry", async () => {
    const { run, sent } = fixture([`openrouter/${stable}`]);
    await expect(run()).rejects.toThrow("missing stable");
    expect(sent).toEqual([stable]);
  });
  it("retains a preview-only role's permitted custom default", async () => {
    const { run, sent } = fixture([`openrouter/${preview}`]);
    await expect(run()).resolves.toBe(preview);
    expect(sent).toEqual([preview]);
  });
  it("preserves tool-generated defaults but never substitutes a saved pin", async () => {
    const image = { primary: `openrouter/${stable}` };
    const implicit = fixture(["openrouter/*"], image, true);
    await expect(implicit.run()).resolves.toBe(preview);
    expect(implicit.sent).toEqual([stable, preview]);
    const pinned = fixture(["openrouter/*"], image);
    await expect(pinned.run()).rejects.toThrow("missing stable");
    expect(pinned.sent).toEqual([stable]);
  });
  it("does not redispatch a saved Google selection as an automatic OpenRouter default", async () => {
    const { run, sent } = fixture(["google/*", "openrouter/*"], { primary: stable });
    await expect(run()).rejects.toThrow(/registered for google/);
    expect(sent).toEqual([]);
  });
  it("respects a fully qualified saved fallback after Google", async () => {
    const { run, sent } = fixture(["google/*", "openrouter/*"], {
      primary: stable,
      fallbacks: [`openrouter/${preview}`],
    });
    await expect(run()).resolves.toBe(preview);
    expect(sent).toEqual([preview]);
  });
});

const openRouterAgents = {
  defaults: { mediaModels: { image: { primary: "openrouter/google/gemini-2.5-flash-image" } } },
};

function runOpenRouterFailure(
  cfg: RunParams["request"]["cfg"],
  authStore: RunParams["request"]["authStore"],
  generate: () => Promise<never>,
) {
  return runMediaGenerationCandidates({
    request: { cfg, authStore, autoProviderFallback: false },
    listProviders: () => [],
    capability: "image",
    getProvider: (id) => ({ id }),
    prepareCandidate: () => generate,
  });
}

it("appends auth provenance and shadowed-env hint on HTTP 401 failures without modifying 500s", async () => {
  const authStore = createAuthProfileStoreFixture({
    "openrouter:default": createApiKeyCredential("openrouter", "sk-or-stale-secret"),
  });
  const cfg = {
    env: { vars: { OPENROUTER_API_KEY: "sk-or-fresh-secret" } },
    agents: openRouterAgents,
  };

  const fail = (status: number, message: string) =>
    runOpenRouterFailure(cfg, authStore, async () => {
      throw new ProviderHttpError(
        `OpenRouter image generation failed (HTTP ${status}): ${message}`,
        {
          status,
        },
      );
    });

  await expect(fail(401, "User not found.")).rejects.toThrow(
    /OpenRouter image generation failed \(HTTP 401\): User not found\. \(auth source: profile openrouter:default; note: env: OPENROUTER_API_KEY is set but shadowed by this saved profile/,
  );
  await expect(fail(500, "Internal error")).rejects.toThrow(
    /^OpenRouter image generation failed \(HTTP 500\): Internal error$/,
  );
});

it("uses the credential actually resolved by resolveApiKeyForProviderCore for 401 provenance", async () => {
  const authStore = createAuthProfileStoreFixture({
    "openrouter:first": createApiKeyCredential("openrouter", "sk-or-first-secret"),
    "openrouter:second": createApiKeyCredential("openrouter", "sk-or-second-secret"),
  });
  const cfg = {
    env: { vars: { OPENROUTER_API_KEY: "sk-or-env-secret" } },
    models: {
      providers: {
        openrouter: {
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "openrouter:second",
          models: [],
        },
      },
    },
    agents: openRouterAgents,
  };

  await expect(
    runOpenRouterFailure(cfg, authStore, async () => {
      const resolved = await resolveApiKeyForProviderCore({
        provider: "openrouter",
        cfg,
        store: authStore,
      });
      expect(resolved.profileId).toBe("openrouter:second");
      throw new ProviderHttpError("OpenRouter image generation failed (HTTP 401): Invalid key", {
        status: 401,
      });
    }),
  ).rejects.toThrow(
    /auth source: profile openrouter:second; note: env: OPENROUTER_API_KEY is set but shadowed by this saved profile — update it with `openclaw models auth paste-api-key --provider openrouter --profile-id openrouter:second`/,
  );
});

it("attributes 401 provenance to request.auth only when transport applies the override", async () => {
  const authStore = createAuthProfileStoreFixture({
    "openrouter:default": createApiKeyCredential("openrouter", "sk-or-saved-secret"),
  });
  const cfg = { agents: openRouterAgents };

  await expect(
    runOpenRouterFailure(cfg, authStore, async () => {
      await resolveApiKeyForProviderCore({
        provider: "openrouter",
        cfg,
        store: authStore,
      });
      resolveProviderHttpRequestConfig({
        provider: "openrouter",
        defaultBaseUrl: "https://openrouter.ai/api/v1",
        request: {
          auth: {
            mode: "authorization-bearer",
            token: "sk-or-transport-override",
          },
        },
      });
      throw new ProviderHttpError("OpenRouter image generation failed (HTTP 401): Invalid key", {
        status: 401,
      });
    }),
  ).rejects.toThrow(/auth source: models\.providers\.openrouter\.request\.auth/);
});
