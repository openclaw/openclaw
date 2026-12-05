import { generateKeyPairSync } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot, materializePreparedModelCatalogOwner } from "../../agents/prepared-model-catalog.js";
import { resolvePublishedModelCatalogOwner } from "../../agents/prepared-model-catalog-owner.js";
import { createCatalogModel, createCatalogState } from "./models-catalog-fixture.test-support.js";
import { startModelsGateway } from "./models-integration.test-support.js";
import * as projection from "./models-list-result.js";

it("observes a normal configured RPC after the access deadline with real Google plugin", { timeout: 460_000 }, async () => {
  await using state = await createCatalogState("google-no-search-scratch", {
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  });
  const token = "fixture-gateway-token";
  const cfg = {
    tools: { web: { search: { enabled: false } } },
    agents: { defaults: { model: { primary: "fixture/fixture-chat" }, modelPolicy: { allow: ["fixture/*", "google/*"] } }, entries: { main: { workspace: state.workspaceDir } } },
    models: { catalogRefresh: { enabled: false }, providers: { fixture: {
      baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions" as const, apiKey: "fixture-key", models: [createCatalogModel("fixture-chat", "Fixture chat")],
    } } },
    plugins: { allow: ["google"], entries: { google: { enabled: true } }, slots: { memory: "none" as const } },
    gateway: { mode: "local" as const, auth: { mode: "token" as const, token } },
  };
  await state.writeConfig(cfg);
  const realTime = Date.now.bind(Date);
  const expires = realTime() + 345_000;
  const profileId = "google:1234567890";
  await state.writeAuthProfiles({ version: 1, profiles: { [profileId]: {
    type: "oauth", provider: "google", access: "fixture-access", refresh: "fixture-refresh", expires,
    refreshExpiresAt: expires + 3_600_000, subscriptionType: "google-ai-ultra", accountId: "1234567890",
    dpop: { jwk: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }) },
  } } });
  await using gateway = await startModelsGateway(state, cfg, token);
  await gateway.server.startupSettled;
  const list = (params: Record<string, unknown> = {}) => gateway.client.request<ModelsListResult>("models.list", {agentId: "main", ...params});
  const google = (r: ModelsListResult) => r.models.filter((m) => m.provider === "google").map((m) => [m.id, m.available, m.unavailableReason]);
  const observe = () => {
    const owner = getPublishedPreparedModelCatalogOwnerSnapshot({agentId: "main"});
    const p = owner && resolvePublishedModelCatalogOwner(materializePreparedModelCatalogOwner(owner)).authStore.profiles[profileId];
    return { registry: owner?.pluginRegistry.providers.map((p) => p.provider.id), accessUnchanged: p?.type === "oauth" && p.access === "fixture-access", expires: p?.type === "oauth" && p.expires, time: Date.now() };
  };
  let warm = await list();
  for (let i=0; i<120 && google(warm).length !== 5; i++) {
    if (i % 25 === 0) console.info("await warm", JSON.stringify({models: warm.models.length, pending: warm.pendingProviders, ...observe()}));
    await delay(250);
    warm = await list();
  }
  console.info("warm", JSON.stringify({google: google(warm), ...observe()}));
  expect(google(warm)).toHaveLength(5);
  const baselineConfigured = await list({view: "configured", includeDefaultModels: false});
  console.info("baseline configured", JSON.stringify(google(baselineConfigured)));
  expect(google(baselineConfigured)).toHaveLength(5);
  using prepare = vi.spyOn(projection, "prepareModelsListResult");
  await delay(1500);
  if (process.env.GOOGLE_EXPIRY_REAL_WAIT) await delay(Math.max(0, expires - realTime() + 200));
  using clock = process.env.GOOGLE_EXPIRY_REAL_WAIT ? undefined : vi.spyOn(Date, "now").mockImplementation(() => realTime() + 350_000);
  const cache = await list();
  console.info("cached post expiry", JSON.stringify({google: google(cache), calls: prepare.mock.calls.length, ...observe()}));
  prepare.mockClear();
  const fresh = await list({view: "configured"});
  const input = prepare.mock.calls.at(-1)?.[0].source;
  const published = input?.kind === "published" ? input.owner : undefined;
  const consumed = published?.authStore.profiles[profileId];
  console.info("fresh configured post expiry", JSON.stringify({google: google(fresh), calls: prepare.mock.calls.length, source: input?.kind, projectionRegistry: published?.pluginRegistry?.providers.map(({provider}) => [provider.id, typeof provider.refreshOAuth]), consumedExpired: consumed?.type === "oauth" && consumed.expires === expires && consumed.expires < Date.now(), ...observe()}));
  expect(prepare.mock.calls).toHaveLength(1);
  expect(consumed).toMatchObject({type: "oauth", expires, access: "fixture-access", refresh: "fixture-refresh"});
  expect(expires).toBeLessThan(Date.now());
  prepare.mockClear();
  const all = await list({view: "all"});
  console.info("fresh all post expiry", JSON.stringify({google: google(all), calls: prepare.mock.calls.length, ...observe()}));
  expect(google(fresh)).toEqual(google(warm));
});
