import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createApiKeyCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { createModelAuthAvailabilityResolver } from "./model-auth-availability.js";
import {
  authStore,
  dualRoutes,
  mockRouteResolverFactory,
  routeResolverFactory,
} from "./model-auth-availability.test-support.js";
import { resolveApiKeyForProviderCore } from "./model-auth-provider.js";
import { providerConfig } from "./model-auth.fixtures.test-support.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

type Case = {
  name: string;
  provider: string;
  modelId: string;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  store: AuthProfileStore;
  credentialPrecedence?: "env-first";
  expected: { availability: boolean | undefined; source?: RegExp; profileId?: string };
};

const anthropicProfile = authStore({
  "anthropic:work": createApiKeyCredential("anthropic", "profile-key"),
});

const cases: Case[] = [
  {
    name: "profile-first",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    cfg: {},
    env: { ANTHROPIC_API_KEY: "env-key" },
    store: anthropicProfile,
    expected: { availability: true, profileId: "anthropic:work" },
  },
  {
    name: "env-first request keeps the env key while views report the profile",
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    cfg: {},
    env: { ANTHROPIC_API_KEY: "env-key" },
    store: anthropicProfile,
    credentialPrecedence: "env-first",
    expected: { availability: true, source: /ANTHROPIC_API_KEY/, profileId: "anthropic:work" },
  },
  {
    name: "synthetic local auth (Ollama)",
    provider: "ollama",
    modelId: "llama3",
    cfg: providerConfig("ollama", {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "llama3", name: "llama3" }],
    } as never) as OpenClawConfig,
    env: {},
    store: authStore(),
    expected: { availability: true },
  },
  {
    name: "remote host with unknown auth",
    provider: "ollama",
    modelId: "llama3",
    cfg: providerConfig("ollama", {
      api: "openai-completions",
      baseUrl: "https://ollama.example.net/v1",
      models: [{ id: "llama3", name: "llama3" }],
    } as never) as OpenClawConfig,
    env: {},
    store: authStore(),
    expected: { availability: undefined },
  },
];

describe("picker, models status and runtime agree on the selected credential", () => {
  it.each(cases)("$name", async (testCase) => {
    await prepareSharedAuthStoreOwnership();
    const resolver = createModelAuthAvailabilityResolver({
      cfg: testCase.cfg,
      authStore: testCase.store,
      env: testCase.env,
    });
    const ref = { modelId: testCase.modelId };
    const picker = resolver.evaluateRuntimeModelAuth(testCase.provider, ref);
    const status = resolver.evaluateModelAuth(testCase.provider, ref);
    expect(picker.availability).toBe(testCase.expected.availability);
    expect(status.availability).toBe(testCase.expected.availability);
    expect(picker.selectedProfileId).toBe(testCase.expected.profileId);
    expect(status.selectedProfileId).toBe(testCase.expected.profileId);

    const runtime = withEnvAsync(testCase.env, () =>
      resolveApiKeyForProviderCore({
        provider: testCase.provider,
        modelId: testCase.modelId,
        cfg: testCase.cfg,
        store: testCase.store,
        ...(testCase.credentialPrecedence
          ? { credentialPrecedence: testCase.credentialPrecedence }
          : {}),
      }),
    );
    if (testCase.expected.availability === true) {
      const auth = await runtime;
      expect(auth.profileId).toBe(
        testCase.credentialPrecedence ? undefined : testCase.expected.profileId,
      );
      if (testCase.expected.source) {
        expect(auth.source).toMatch(testCase.expected.source);
      }
    } else {
      await expect(runtime).rejects.toMatchObject({ code: "missing-provider-auth" });
    }
  });

  it("Codex route: native login is the runtime's credential, not a host profile", () => {
    mockRouteResolverFactory(routeResolverFactory(dualRoutes));
    const resolver = createModelAuthAvailabilityResolver({
      cfg: {},
      env: {},
      authStore: authStore(),
      syntheticAuthProviderRefs: ["codex"],
      preparedRuntimeAuthModes: { codex: { source: "native", mode: "oauth" } },
      preparedSyntheticAuthComplete: true,
    });
    const ref = { modelId: "gpt-5.4", runtimeId: "codex" };
    expect(resolver.evaluateRuntimeModelAuth("openai", ref)).toMatchObject({
      availability: true,
      runtimeAuth: { id: "codex", source: "native" },
    });
    expect(resolver.evaluateModelAuth("openai", ref).selectedProfileId).toBeUndefined();

    mockRouteResolverFactory(routeResolverFactory(dualRoutes));
    const prepared = prepareAgentRuntimeAuth({
      provider: "openai",
      modelId: "gpt-5.4",
      config: {},
      env: {},
      authProfileStore: authStore(),
      harnessId: "codex",
      harnessAuthBootstrap: "harness",
    });
    expect(prepared.attempts).toEqual([expect.objectContaining({ kind: "implicit" })]);
    expect(prepared.plan.forwardedAuthProfileId).toBeUndefined();
  });
});
