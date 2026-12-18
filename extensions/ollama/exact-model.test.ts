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

it.each([
  ["custom-4b", "custom-4b:latest", undefined, 70_000_000_000],
  ["custom-4b:latest", "custom-4b", undefined, 70_000_000_000],
  ["custom-4b", "custom-4b:latest", 6_000_000_000, 6_000_000_000],
  ["custom-4b:other", "custom-4b:latest", undefined, undefined],
  ["custom-4b", "custom-4b:other", undefined, undefined],
] as const)(
  "keeps the requested ID %s and resolves size against %s (show count %s)",
  async (requested, listed, reported, expected) => {
    const provider = expectDefined(
      capturePluginRegistration(plugin).providers.find((p) => p.id === "ollama"),
      "Ollama provider",
    );
    const shown: string[] = [];
    await withServer(
      (req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/tags") {
          res.end(
            JSON.stringify({ models: [{ name: listed, details: { parameter_size: "70B" } }] }),
          );
          return;
        }
        if (req.url !== "/api/show") {
          res.writeHead(404).end();
          return;
        }
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          const { model }: { model: string } = JSON.parse(body);
          shown.push(model);
          res.end(
            JSON.stringify({
              capabilities: ["completion"],
              model_info: {
                "model.context_length": 8192,
                "general.parameter_count": model === requested ? reported : undefined,
              },
            }),
          );
        });
      },
      async (baseUrl) => {
        const config = {
          models: { providers: { ollama: { baseUrl, apiKey: "ollama-local", models: [] } } },
        };
        const model = await provider.prepareDynamicModel?.(dynamicContext(requested, config));
        expect(shown).toContain(requested);
        expect(model).toMatchObject({ id: requested, baseUrl, contextWindow: 8192 });
        expect(model?.parameterCount).toBe(expected);
      },
    );
  },
);
