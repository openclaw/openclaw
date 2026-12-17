import { expectDefined } from "@openclaw/normalization-core";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import plugin from "./index.js";
import { createModel, dynamicContext } from "./model.test-support.js";

it.each(["catalog", "runtime"] as const)(
  "recovers exact-model metadata behind a protected proxy during %s preparation",
  async (operation) => {
    const provider = expectDefined(
      capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
      "Ollama provider",
    );
    await withServer(
      (req, res) => {
        if (req.url !== "/api/show") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ models: [] }));
          return;
        }
        if (
          req.headers["x-tenant-key"] !== "tenant-a" ||
          req.headers.authorization !== "Bearer configured-key"
        ) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model_info: { "model.context_length": 65_536, "general.parameter_count": 500_000_000 },
            capabilities: ["completion", "tools", "vision", "thinking"],
          }),
        );
      },
      async (baseUrl) => {
        const config = {
          agents: { defaults: { model: { primary: "ollama/private-model" } } },
          models: {
            providers: {
              ollama: {
                baseUrl,
                apiKey: "configured-key",
                headers: {
                  "X-Tenant-Key": "tenant-a",
                  authorization: "Bearer overridden-key",
                },
                models: [createModel("private-model", "Private model")],
              },
            },
          },
        };
        const model =
          operation === "runtime"
            ? await provider.prepareDynamicModel?.(dynamicContext("private-model", config))
            : (await provider.augmentModelCatalog?.({ config, env: {}, entries: [] }))?.[0];
        expect(model).toMatchObject({
          id: "private-model",
          baseUrl,
          contextWindow: 65_536,
          contextTokens: 32_768,
          parameterCount: 500_000_000,
          reasoning: true,
          input: ["text", "image"],
          compat: { supportsTools: true },
        });
      },
    );
  },
);
