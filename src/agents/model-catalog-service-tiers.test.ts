import { expectDefined } from "@openclaw/normalization-core";
import { assert, expect, it, onTestFinished } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import { projectModelServiceTiers } from "../gateway/server-methods/models-list-public-projection.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog-outcome.js";
import type { ModelAuthAvailabilityEvaluation } from "./model-auth-availability.js";
import { evaluate, platformRoute } from "./model-auth-availability.test-support.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { providerConfig, snapshot as makeSnapshot } from "./model-catalog-fixtures.test-support.js";
import { applyAccountModelServiceTiers } from "./model-catalog-service-tiers.js";
import { createPreparedAccountCatalogAccess } from "./prepared-model-runtime.catalog-auth.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const entry = { provider: "fixture", id: "opaque-model" };
const route = {
  api: "openai-responses",
  baseUrl: "https://fixture.example/v1",
  authRequirement: "subscription",
  requestTransportOverrides: "none",
} as const;
const capability = {
  modelId: entry.id,
  runtimeId: "fixture-native",
  api: route.api,
  baseUrl: route.baseUrl,
  serviceTiers: ["ultrafast"],
};
const outcome: ProviderCatalogOutcome = {
  provider: entry.provider,
  profileId: "fixture:account-a",
  status: "ready",
  modelServiceTiers: [capability],
};
const profile = (profileId: string) =>
  ({ source: "profile", profileId, identityKey: `profile:${profileId}` }) as const;
const evaluation: ModelAuthAvailabilityEvaluation = {
  availability: true,
  routeResolution: null,
  selectedRoute: route,
  selectedProfileId: outcome.profileId,
  selectedCredential: { ...profile("fixture:account-a"), requirement: "subscription" },
};
const snapshot = (providerOutcomes: ProviderCatalogOutcome[] = [outcome]) =>
  makeSnapshot([], { providerOutcomes });
function resolve(overrides: Partial<Parameters<typeof projectModelServiceTiers>[0]> = {}) {
  return projectModelServiceTiers({
    config: {},
    entry,
    evaluation,
    runtimeId: capability.runtimeId,
    snapshot: snapshot(),
    isCurrent: () => true,
    ...overrides,
  });
}
const apiTiers = (selected: ModelAuthAvailabilityEvaluation) =>
  resolve({
    entry: { provider: "openai", id: "synthetic-api-model" },
    evaluation: selected,
    runtimeId: "openclaw",
    snapshot: snapshot([]),
  });
it("reads captured account observations without traversing provider inventories across scopes", () => {
  onTestFinished(() => resetConfigRuntimeState());
  let modelReads = 0;
  const config = providerConfig("openai", {
    ...platformRoute,
    apiKey: "synthetic-key",
    models: Array.from({ length: 100 }, (_, index) => {
      const model = modelDefinition(`synthetic-${index}`);
      return {
        ...model,
        get name() {
          modelReads++;
          return model.name;
        },
      };
    }),
  });
  setRuntimeConfigSnapshot(config, structuredClone(config));
  const retirement = new AbortController();
  onTestFinished(() => retirement.abort());
  const scopes = ["priority", "default"].map((responseTier) => {
    const owner = createPreparedAccountCatalogAccess(
      () => true,
      retirement.signal,
      captureRuntimeConfig(config),
    );
    const selectedCredential = {
      source: "direct",
      provider: "openai",
      identityKey: "direct:openai",
    } as const;
    const observation = {
      modelId: "synthetic-0",
      runtimeId: "openclaw",
      ...platformRoute,
      requestedTier: "ultrafast",
      responseTier,
    };
    expect(owner.prepareServiceTierObserver({ selectedCredential })(observation)).toBe(true);
    return { owner, observation, identityKey: selectedCredential.identityKey };
  });
  modelReads = 0;
  for (const index of [0, 1, 0]) {
    const scope = scopes[index]!;
    expect(
      scope.owner.readServiceTierObservations({
        ...scope.observation,
        identityKey: scope.identityKey,
      }),
    ).toEqual([{ requestedTier: "ultrafast", responseTier: scope.observation.responseTier }]);
  }
  expect(modelReads).toBe(0);
  retirement.abort();
  for (const scope of scopes) {
    expect(
      scope.owner.readServiceTierObservations({
        ...scope.observation,
        identityKey: scope.identityKey,
      }),
    ).toEqual([]);
  }
});
it.each(["synthetic-provider-key", undefined])(
  "offers embedded API-key tiers for provider config %j without a profile",
  (apiKey) => {
    const selected = evaluate({
      cfg: providerConfig("openai", { ...platformRoute, apiKey, models: [] }),
      env: { OPENAI_API_KEY: "synthetic-provider-key" },
      ref: { modelId: "synthetic-api-model", runtimeId: "openclaw" },
    });
    expect(selected.availability).toBe(true);
    expect(selected.selectedProfileId).toBeUndefined();
    expect(apiTiers(selected)).toEqual(["priority", "ultrafast"]);
  },
);
it.each(["literal", "ref"] as const)(
  "evicts %s binding downgrades on record and fences stale observers",
  (kind) => {
    const provider = {
      ...platformRoute,
      apiKey:
        kind === "ref"
          ? { source: "env" as const, provider: "default", id: "FIXTURE_KEY_A" }
          : "synthetic-key-a",
      models: [],
    };
    const cfg = providerConfig("openai", provider);
    const env = { FIXTURE_KEY_A: "synthetic-key-a", FIXTURE_KEY_B: "synthetic-key-b" };
    const retirement = new AbortController();
    const accountCatalog = createPreparedAccountCatalogAccess(() => true, retirement.signal, cfg);
    const selected = () => evaluate({ cfg, env });
    const credential = expectDefined(selected().selectedCredential, "direct credential");
    assert(credential.source === "direct");
    const tiers = (selectedEvaluation = selected()) => apiTiers(selectedEvaluation);
    const observation = {
      modelId: "synthetic-api-model",
      runtimeId: "openclaw",
      ...platformRoute,
      requestedTier: "ultrafast",
      responseTier: "priority",
    };
    const record = accountCatalog.prepareServiceTierObserver({ selectedCredential: credential });
    const read = (overrides: Partial<typeof observation> = {}) =>
      accountCatalog.readServiceTierObservations({
        ...observation,
        identityKey: credential.identityKey,
        ...overrides,
      });
    expect(record(observation)).toBe(true);
    expect(tiers()).toEqual(["priority", "ultrafast"]);
    const republished = evaluate({ cfg: { ...cfg, gateway: { port: 19001 } }, env });
    expect(republished.selectedCredential?.source).toBe("direct");
    expect(tiers(republished)).toEqual(["priority", "ultrafast"]);
    expect(read({ modelId: "other-model" })).toEqual([]);
    expect(read({ baseUrl: "https://other.example/v1" })).toEqual([]);
    accountCatalog.reconcileAuth({ version: 1, profiles: {} }, () => true);
    expect(tiers()).toEqual(["priority", "ultrafast"]);
    const originalBinding = structuredClone(provider.apiKey);
    if (typeof provider.apiKey === "string") {
      provider.apiKey = "synthetic-key-b";
    } else {
      provider.apiKey.id = "FIXTURE_KEY_B";
    }
    const replacementBinding = provider.apiKey;
    expect(record(observation)).toBe(false);
    // Restoring the old binding must not revive an evicted observer.
    provider.apiKey = originalBinding;
    expect(record(observation)).toBe(false);
    provider.apiKey = replacementBinding;
    expect(read()).toEqual([]);
    expect(record(observation)).toBe(false);
    const next = selected();
    expect(next.selectedCredential).toEqual(credential);
    expect(credential.identityKey).toBe("direct:openai");
    expect(tiers(next)).toEqual(["priority", "ultrafast"]);
    const replacement = accountCatalog.prepareServiceTierObserver({
      selectedCredential: expectDefined(next.selectedCredential, "replacement credential"),
    });
    expect(replacement(observation)).toBe(true);
    retirement.abort();
    expect(replacement(observation)).toBe(false);
    expect(read()).toEqual([]);
  },
);
it("projects only the selected account/model/runtime/route and clears unknown observations", () => {
  const withEvaluation = (extra: Partial<ModelAuthAvailabilityEvaluation>) => ({
    evaluation: { ...evaluation, ...extra },
  });
  expect(resolve()).toEqual(["ultrafast"]);
  for (const overrides of [
    { runtimeId: "other-runtime" },
    { entry: { ...entry, id: "another-model" } },
    withEvaluation({
      selectedProfileId: "fixture:account-b",
      selectedCredential: profile("fixture:account-b"),
    }),
    withEvaluation({ selectedProfileId: undefined, selectedCredential: undefined }),
    withEvaluation({ selectedRoute: undefined }),
    withEvaluation({ availability: undefined }),
    withEvaluation({
      selectedRoute: { ...route, baseUrl: "https://other.example/v1" },
    }),
    { isCurrent: () => false },
    { snapshot: snapshot([{ ...outcome, status: "auth-rejected" }]) },
    { snapshot: snapshot([{ ...outcome, status: "unavailable" }]) },
    { snapshot: { ...snapshot(), refreshFailed: true } },
  ]) {
    expect(resolve(overrides)).toBeUndefined();
  }
});

it("limits a prepared model to its selected API account without discovering or mutating other routes", async () => {
  const model = makeProviderModelFixture<"openai-responses">({
    id: "tier-fixture",
    provider: "openai",
    api: platformRoute.api,
    baseUrl: platformRoute.baseUrl,
    compat: { supportedServiceTiers: ["priority", "ultrafast"] },
  });
  const profileId = "openai:tier-fixture";
  const credential = { type: "api_key" as const, provider: "openai", key: "synthetic-key" };
  const accountCatalog = createPreparedAccountCatalogAccess(() => true);
  const runtime = { isCurrent: () => true, accountCatalog, modelCatalog: snapshot([]) };
  let loads = 0;
  await accountCatalog.acquire({
    profileId,
    credential,
    allowDiscovery: true,
    load: async () => {
      loads++;
      return [
        {
          provider: "openai",
          profileId,
          status: "ready",
          modelServiceTiers: [
            {
              modelId: model.id,
              api: model.api,
              baseUrl: model.baseUrl,
              runtimeId: "openclaw",
              serviceTiers: [],
            },
          ],
        },
      ];
    },
  });
  const input = { model, runtime, profileId, credential, route: platformRoute };
  for (const shared of [{}, { pendingProviders: ["openai"] }, { refreshFailed: true }]) {
    expect(
      await applyAccountModelServiceTiers({
        ...input,
        runtime: { ...runtime, modelCatalog: { ...runtime.modelCatalog, ...shared } },
      }),
    ).toMatchObject({ compat: { supportedServiceTiers: [] } });
  }
  expect(await applyAccountModelServiceTiers({ ...input, profileId: "openai:other" })).toBe(model);
  expect(
    await applyAccountModelServiceTiers({
      ...input,
      route: { ...platformRoute, baseUrl: "https://example.test/v1" },
    }),
  ).toBe(model);
  expect(model.compat?.supportedServiceTiers).toEqual(["priority", "ultrafast"]);
  expect(loads).toBe(1);
});
