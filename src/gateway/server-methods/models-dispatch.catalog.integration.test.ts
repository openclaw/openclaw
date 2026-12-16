import fs from "node:fs/promises";
import { createServer } from "node:http";
import { text as readText } from "node:stream/consumers";
import { describeImageWithModel } from "openclaw/plugin-sdk/media-understanding";
import { expect, it } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { createDeferred, withinTest, withTestTimeout } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { waitForCatalogPublication } from "./models-auth-catalog.test-support.js";
import {
  catalogTransportModels,
  catalogReply,
  catalogAgents,
  catalogSessionRpc,
  catalogDiscoverySource,
  catalogModelDefaults,
  closeCatalogServer,
  createCatalogAuthProfiles,
  createCatalogState,
  expectAssistantReply,
  listenCatalogServer,
  writeCatalogPlugin,
} from "./models-catalog-fixture.test-support.js";
import { serveModelsEndpoint, startModelsGateway } from "./models-integration.test-support.js";

it("uses refreshed live offer limits on the next turn without interrupting the current turn", async ({
  signal,
}) => {
  await using state = await createCatalogState("live-offer-refresh");
  const provider = "opencode";
  const model = "fixture-chat";
  const modelRef = provider + "/" + model;
  const firstRequest = createDeferred();
  const releaseFirst = createDeferred();
  const requests: Array<{ model: string; limit: number }> = [];
  let offeredLimit = 1536;
  const endpoint = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer synthetic-offer-key") {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "GET" && request.url === "/v1/catalog") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: [{ id: model, name: "Fixture offer " + offeredLimit, maxTokens: offeredLimit }],
        }),
      );
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    void (async () => {
      const body = JSON.parse(await readText(request));
      requests.push({ model: body.model, limit: body.max_tokens ?? body.max_completion_tokens });
      if (requests.length === 1) {
        firstRequest.resolve();
        await releaseFirst.promise;
      }
      response
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(catalogReply("chatcmpl-" + requests.length, model, "SYNTHETIC_OFFER_REPLY"));
    })().catch((error: unknown) => {
      firstRequest.reject(error);
      response.destroy();
    });
  });
  await using endpointFixture = await serveModelsEndpoint(endpoint, true);
  const baseUrl = endpointFixture.baseUrl + "/v1";
  // As in ClawRouter, worker discovery and turn preparation share one SDK cache identity.
  const pluginPath = await writeCatalogPlugin(
    state,
    provider,
    `const id = ${JSON.stringify(provider)};
const baseUrl = ${JSON.stringify(baseUrl)};
const api = "openai-completions";
async function readOffers(discoveryApiKey) {
  const { getCachedLiveProviderModelRows } = await import("openclaw/plugin-sdk/provider-catalog-live-runtime");
  const rows = await getCachedLiveProviderModelRows({
    providerId: id, endpoint: baseUrl + "/catalog", discoveryApiKey, ttlMs: 3_600_000,
  });
  return rows.map(row => ({
    ...${JSON.stringify(catalogModelDefaults())}, ...row, api, baseUrl,
    compat: { maxTokensField: "max_tokens" },
  }));
}
module.exports = { id, register(plugin) {
  plugin.registerProvider({ id, label: "Offer refresh fixture", auth: [],
    catalog: { order: "profile", async run(ctx) {
      const { discoveryApiKey } = ctx.resolveProviderAuth(id);
      return discoveryApiKey ? { provider: { api, baseUrl, models: await readOffers(discoveryApiKey) } } : null;
    } },
    preferRuntimeResolvedModel: () => true,
    async prepareDynamicModel(ctx) {
      const { resolveApiKeyForProvider } = await import("openclaw/plugin-sdk/provider-auth-runtime");
      const { apiKey } = await resolveApiKeyForProvider({
        provider: id, cfg: ctx.config, agentDir: ctx.agentDir, workspaceDir: ctx.workspaceDir,
      });
      if (!apiKey) return;
      const model = (await readOffers(apiKey)).find(row => row.id === ctx.modelId);
      if (model) return { ...model, provider: id };
    },
  });
} };`,
    {
      modelCatalog: { discovery: { [provider]: "refreshable" } },
    },
  );
  const token = "offer-refresh-test-token";
  const cfg = {
    agents: catalogAgents(state, {
      modelPolicy: { allow: [modelRef] },
      model: { primary: modelRef, fallbacks: [] },
      skipBootstrap: true,
    }),
    models: {
      providers: {
        [provider]: { baseUrl, models: [], request: { allowPrivateNetwork: true } },
      },
    },
    plugins: { allow: [provider], load: { paths: [pluginPath] }, slots: { memory: "none" } },
    tools: { profile: "minimal" },
    update: { checkOnStart: false },
    gateway: { mode: "local", auth: { mode: "token", token } },
  } satisfies OpenClawConfig;
  await state.writeConfig(cfg);
  await state.writeAuthProfiles(createCatalogAuthProfiles({ [provider]: "synthetic-offer-key" }));
  await using gateway = await startModelsGateway(state, cfg, token);
  using _ = { [Symbol.dispose]: () => releaseFirst.resolve() };
  await gateway.server.startupSettled;
  const { client } = gateway;
  const rpc = catalogSessionRpc(client);
  const list = (refresh = false) =>
    client.request<ModelsListResult>("models.list", {
      agentId: "main",
      provider,
      view: "all",
      refresh,
    });
  const refresh = () =>
    waitForCatalogPublication({
      signal,
      start: () => list(true),
      read: list,
      ready: (result) => !result.pendingProviders?.includes(provider),
    });
  expect((await refresh()).models).toContainEqual(
    expect.objectContaining({ provider, id: model, available: true }),
  );
  const session = await rpc.create(modelRef, "agent:main:live-offer-refresh");
  const first = await rpc.send(session.key, "Reply to the first turn.", "offer-before-refresh");
  await withinTest(firstRequest.promise, signal);
  expect(requests).toEqual([{ model, limit: 1536 }]);

  offeredLimit = 3072;
  const refreshed = await refresh();
  expect(refreshed.refreshFailed).not.toBe(true);
  expect(refreshed.models).toContainEqual(
    expect.objectContaining({ provider, id: model, name: "Fixture offer 3072" }),
  );
  expect(requests).toEqual([{ model, limit: 1536 }]);
  releaseFirst.resolve();
  expect(await rpc.wait(first.runId)).toMatchObject({ status: "ok" });
  expectAssistantReply((await rpc.history(session.key)).messages, "SYNTHETIC_OFFER_REPLY");

  const second = await rpc.send(session.key, "Reply to the second turn.", "offer-after-refresh");
  expect(await rpc.wait(second.runId)).toMatchObject({ status: "ok" });
  expect(requests).toEqual([
    { model, limit: 1536 },
    { model, limit: 3072 },
  ]);
}, 120_000);

it("dispatches a discovered model outside the agent workspace and preserves it after withdrawal", async () => {
  await using state = await createCatalogState("models-dispatch-catalog");
  const provider = "opencode";
  const model = "live-only-model";
  const modelRef = `${provider}/${model}`;
  const inferenceStarted = createDeferred();
  const imageStarted = createDeferred();
  const releaseInference = createDeferred();
  const waitFor = (promise: Promise<unknown>, message: string) =>
    withTestTimeout(promise, 30_000, message);
  const requests: Array<{
    authorization: string | undefined;
    catalogHeader: string | string[] | undefined;
    requestHeader: string | string[] | undefined;
    body: { model: string; max_tokens: number; messages: unknown[] };
  }> = [];
  const providerWork: Promise<void>[] = [];
  let advertised: Array<{ id: string; name: string }> = [];
  const endpoint = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: advertised }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const work = (async () => {
      requests.push({
        authorization: request.headers.authorization,
        catalogHeader: request.headers["x-catalog-model"],
        requestHeader: request.headers["x-dispatch-request"],
        body: JSON.parse(await readText(request)),
      });
      inferenceStarted.resolve();
      if (requests.length === 2) {
        imageStarted.resolve();
      }
      await releaseInference.promise;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(catalogReply("chatcmpl-discovered-model", model, "CATALOG_DISPATCH_REPLY"));
    })();
    providerWork.push(work);
    void work.catch((error: unknown) => {
      inferenceStarted.reject(error);
      response.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await using endpointFixture = Object.assign(endpoint, {
    async [Symbol.asyncDispose]() {
      releaseInference.resolve();
      await closeCatalogServer(endpoint, true);
      await Promise.all(providerWork);
    },
  });
  const baseUrl = `${await listenCatalogServer(endpointFixture)}/v1`;
  const pluginPath = await writeCatalogPlugin(
    state,
    provider,
    `module.exports = {
        id: ${JSON.stringify(provider)},
        register(api) {
          api.registerProvider({
            id: ${JSON.stringify(provider)}, label: "Dispatch fixture", auth: [],
            ${catalogDiscoverySource(provider, baseUrl, {
              wrappedRows: true,
              error: "Fixture discovery failed",
              model: {
                input: ["text", "image"],
                maxTokens: 1536,
                headers: { "X-Catalog-Model": "discovered-generation" },
                compat: { maxTokensField: "max_tokens" },
              },
            })},
          });
        },
      };`,
    { modelCatalog: { discovery: { [provider]: "refreshable" } } },
  );
  const token = "catalog-dispatch-gateway-token";
  const cfg = {
    cron: { enabled: false },
    models: catalogTransportModels(provider, "configured-transport"),
    agents: catalogAgents(state, {
      skipBootstrap: true,
      modelPolicy: { allow: [`${provider}/*`] },
    }),
    tools: { profile: "minimal" },
    plugins: { allow: [provider], load: { paths: [pluginPath] }, slots: { memory: "none" } },
    gateway: { mode: "local", auth: { mode: "token", token } },
  } satisfies OpenClawConfig;
  await state.writeConfig(cfg);
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [`${provider}:default`]: { type: "api_key", provider, key: "dispatch-account-key" },
      [`${provider}:alternate`]: { type: "api_key", provider, key: "image-account-key" },
    },
    order: { [provider]: [`${provider}:default`, `${provider}:alternate`] },
  });
  await using gateway = await startModelsGateway(state, cfg, token);
  using _ = { [Symbol.dispose]: () => releaseInference.resolve() };
  const { client, server } = gateway;
  const rpc = catalogSessionRpc(client);
  await server.startupSettled;
  const refresh = () =>
    client.request<ModelsListResult>("models.list", {
      agentId: "main",
      provider,
      view: "all",
      refresh: true,
    });
  expect((await refresh()).models.filter((row) => row.provider === provider)).toEqual([]);
  advertised = [{ id: model, name: "Live-only model" }];
  const discovered = await refresh();
  expect(discovered.refreshFailed).not.toBe(true);
  expect(discovered.models).toContainEqual(
    expect.objectContaining({ provider, id: model, available: true }),
  );
  const outsideCwd = state.path("outside-workspace");
  await fs.mkdir(outsideCwd, { recursive: true });
  const session = await rpc.create(modelRef, "agent:main:catalog-dispatch", {
    cwd: outsideCwd,
  });
  expect(session).toMatchObject({ ok: true, entry: { spawnedCwd: outsideCwd } });
  const started = await rpc.send(
    session.key,
    "Reply with the catalog dispatch marker.",
    "catalog-dispatch-first-turn",
  );
  expect(started.status).toBe("started");
  await waitFor(inferenceStarted.promise, "First turn did not reach provider");
  expect(requests).toHaveLength(1);
  const expectRequest = (index: number, key: string, maxTokens: number) =>
    expect(requests[index]).toMatchObject({
      authorization: `Bearer ${key}`,
      catalogHeader: undefined,
      requestHeader: "configured-transport",
      body: { model, max_tokens: maxTokens },
    });
  expectRequest(0, "dispatch-account-key", 1536);

  const image = describeImageWithModel({
    provider,
    model,
    cfg,
    agentId: "main",
    agentDir: state.agentDir("main"),
    workspaceDir: state.workspaceDir,
    profile: `${provider}:alternate`,
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=",
      "base64",
    ),
    fileName: "pixel.png",
    mime: "image/png",
    prompt: "Describe the pixel.",
    maxTokens: 321,
    timeoutMs: 30_000,
  });
  await waitFor(
    Promise.race([imageStarted.promise, image]),
    "Image utility did not use the published model",
  );
  expect(requests).toHaveLength(2);
  expectRequest(1, "image-account-key", 321);

  advertised = [];
  const withdrawn = await refresh();
  expect(withdrawn.refreshFailed).not.toBe(true);
  expect(withdrawn.models.filter((row) => row.provider === provider)).toEqual([]);
  releaseInference.resolve();
  await expect(image).resolves.toMatchObject({ text: "CATALOG_DISPATCH_REPLY" });
  expect(await rpc.wait(started.runId)).toMatchObject({ status: "ok" });
  expectAssistantReply((await rpc.history(session.key)).messages, "CATALOG_DISPATCH_REPLY");

  const nextSession = await rpc.create(modelRef, "agent:main:catalog-after-withdrawal");
  const nextTurn = await rpc.send(
    nextSession.key,
    "Try the withdrawn model.",
    "catalog-dispatch-after-withdrawal",
  );
  const unavailable = await rpc.wait(nextTurn.runId);
  expect(unavailable).toMatchObject({
    status: "error",
    error: expect.stringContaining("This model was not found"),
  });
  expect(unavailable.error).toContain("Choose another model");
  expect(requests).toHaveLength(2);
}, 120_000);
