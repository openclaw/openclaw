import { createServer, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { waitForCatalogPublication } from "./models-auth-catalog.test-support.js";
import {
  catalogDiscoverySource,
  catalogModelIds,
  catalogReply,
  createCatalogAuthProfiles,
  createCatalogModel,
  writeCatalogPlugin,
} from "./models-catalog-fixture.test-support.js";
import {
  createModelsTestState,
  serveModelsEndpoint,
  startModelsGateway,
} from "./models-integration.test-support.js";

it("keeps pending models out of the picker and waits for their listing on the first agent turn", async ({
  signal,
}) => {
  await using state = await createModelsTestState("first-read", { layout: "state-only" });
  const provider = "first-read-fixture";
  // The account listing omits "manifest-only"; the response stays held until the first read is done.
  const listingStarted = createDeferred<ServerResponse>();
  const releaseListing = createDeferred();
  const bodies: unknown[] = [];
  const endpoint = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/chat/completions") {
      void text(request)
        .then((body) => {
          bodies.push(JSON.parse(body));
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(catalogReply("first-turn", "listed", "ok"));
        })
        .catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
      return;
    }
    response.setHeader("Content-Type", "application/json");
    if (request.url !== "/models") {
      response.writeHead(404).end("{}");
      return;
    }
    listingStarted.resolve(response);
    void releaseListing.promise.then(() =>
      response.end(JSON.stringify([{ id: "listed", name: "Listed" }])),
    );
  });
  await using listener = await serveModelsEndpoint(endpoint);
  const { baseUrl } = listener;
  const pluginPath = await writeCatalogPlugin(
    state,
    provider,
    `module.exports = { id: ${JSON.stringify(provider)}, register(api) { api.registerProvider({
      id: ${JSON.stringify(provider)}, label: "First read fixture", auth: [],
      ${catalogDiscoverySource(provider, baseUrl, {
        error: "Fixture listing failed",
        model: {
          reasoning: true,
          compat: {
            supportsPromptCacheKey: true,
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["low", "medium"],
            defaultThinkingLevel: "medium",
            thinkingFormat: "openai",
          },
        },
      })},
    }); } };`,
    {
      modelCatalog: {
        discovery: { [provider]: "refreshable" },
        providers: {
          [provider]: {
            baseUrl,
            api: "openai-completions",
            models: [createCatalogModel("manifest-only", "Manifest only")],
          },
        },
      },
    },
  );
  const token = "first-read-gateway-token";
  const cfg = {
    agents: {
      defaults: { model: { primary: `${provider}/listed` } },
      entries: { main: { workspace: state.workspaceDir } },
    },
    models: {
      providers: { [provider]: { baseUrl, models: [] } },
      catalogRefresh: { enabled: false },
    },
    plugins: { allow: [provider], load: { paths: [pluginPath] }, slots: { memory: "none" } },
    gateway: { mode: "local", auth: { mode: "token", token } },
  };
  await state.writeConfig(cfg);
  await state.writeAuthProfiles(createCatalogAuthProfiles({ [provider]: "first-read-key" }));
  await using gateway = await startModelsGateway(state, cfg, token);
  const list = () =>
    gateway.client.request<ModelsListResult>("models.list", { agentId: "main" }, { signal });
  try {
    await gateway.server.startupSettled;
    const first = await list();
    await withinTest(listingStarted.promise, signal);
    const keys = ["first-turn-low", "first-turn-default"];
    const replies = Promise.all(
      keys.map((key, index) =>
        gateway.client.request(
          "agent",
          {
            sessionKey: `agent:main:${key}`,
            message: "Reply briefly.",
            thinking: index === 0 ? "low" : undefined,
            idempotencyKey: key,
          },
          { expectFinal: true, signal },
        ),
      ),
    );
    await Promise.race([
      replies,
      vi.waitUntil(() => keys.every((key) => getAgentRunContext(key)), { timeout: 30_000 }),
    ]);
    const held = await list();
    for (const read of [first, held]) {
      expect(catalogModelIds(read, provider)).toEqual([]);
    }
    expect(held.pendingProviders).toContain(provider);
    releaseListing.resolve();
    await replies;
    expect(bodies).toHaveLength(2);
    for (const effort of ["low", "medium"]) {
      expect(bodies).toContainEqual(
        expect.objectContaining({
          model: "listed",
          reasoning_effort: effort,
          prompt_cache_key: expect.stringMatching(/\S/),
        }),
      );
    }
    const published = await waitForCatalogPublication({
      signal,
      read: list,
      ready: (result) => !result.pendingProviders?.includes(provider),
    });
    expect(catalogModelIds(published, provider)).toEqual(["listed"]);
  } finally {
    releaseListing.resolve();
  }
});
