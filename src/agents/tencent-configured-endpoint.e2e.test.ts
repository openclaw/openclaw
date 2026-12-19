import { createServer } from "node:http";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildModelsListResult } from "../gateway/server-methods/models-list-result.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resolvePublishedModelCatalogOwner } from "./prepared-model-catalog-owner.js";
import { loadPublishedPreparedModelCatalogOwnerSnapshot } from "./prepared-model-catalog.js";
import { getPreparedModelRuntimeAuthMaterializations } from "./prepared-model-runtime-auth.js";
import { closePreparedModelRuntimeSnapshots } from "./prepared-model-runtime.lifecycle.js";

it.each([
  ["tencent-tokenhub", "/v1"],
  ["tencent-tokenplan", "/plan/v3"],
])("lists %s models from the configured baseUrl", async (provider, basePath) => {
  await withOpenClawTestState({ label: "tencent-configured-endpoint" }, async (state) => {
    const requests: Array<{ url?: string; authorization?: string }> = [];
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((req, res) => {
          requests.push({ url: req.url, authorization: req.headers.authorization });
          res.setHeader("Content-Type", "application/json");
          if (req.url === `${basePath}/models`) {
            res.end(JSON.stringify({ data: [{ id: "hy-custom-endpoint", object: "model" }] }));
            return;
          }
          res.writeHead(404).end();
        }),
    });
    try {
      const config: OpenClawConfig = {
        plugins: { allow: ["tencent"], slots: { memory: "none" } },
        models: {
          providers: {
            [provider]: {
              baseUrl: `http://127.0.0.1:${server.claim.port}${basePath}`,
              api: "openai-completions",
              apiKey: "test-key",
              models: [],
            },
          },
        },
      };
      const snapshot = await loadPublishedPreparedModelCatalogOwnerSnapshot({
        config,
        agentId: "main",
        agentDir: state.agentDir("main"),
        workspaceDir: state.workspaceDir,
        env: state.env,
        refreshFullCatalog: true,
        providerDiscoveryProviderIds: [provider],
      });
      const result = await buildModelsListResult({
        source: {
          kind: "published",
          owner: {
            ...resolvePublishedModelCatalogOwner(snapshot),
            authMaterializations: getPreparedModelRuntimeAuthMaterializations(snapshot),
          },
        },
        params: { provider, view: "all", includeDetails: true },
      });
      expect(requests).toContainEqual({
        url: `${basePath}/models`,
        authorization: "Bearer test-key",
      });
      expect(result.models.map((m) => m.id)).toContain("hy-custom-endpoint");
    } finally {
      await closePreparedModelRuntimeSnapshots();
      server.listener.closeAllConnections();
      await server.releaseListener();
      await server.claim.release();
    }
  });
});
