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

it.each([
  ["shared", ["embedding"], undefined, false],
  ["shared:latest", ["embedding"], undefined, false],
  ["shared", ["reranking"], undefined, false],
  ["shared", ["embedding", "completion"], undefined, true],
  ["shared", ["embedding"], ["completion"], true],
  ["shared:latest", ["embedding"], ["completion"], true],
  ["shared:2", ["embedding"], undefined, true],
] as const)(
  "respects task evidence for %s listed with %j and shown with %j",
  async (id, listed, shown, eligible) => {
    const provider = expectDefined(
      capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
      "Ollama provider",
    );
    await withServer(
      (req, res) => {
        const models = [{ name: "shared:latest", capabilities: listed }];
        const show = {
          capabilities: shown,
          model_info: { "general.parameter_count": 500_000_000 },
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url === "/api/tags" ? { models } : show));
      },
      async (baseUrl) => {
        const ollama = { baseUrl, models: [createModel(id, id)] };
        const config = { models: { providers: { ollama } } };
        const model = await provider.prepareDynamicModel?.(dynamicContext(id, config));
        if (eligible) {
          expect(model).toMatchObject({ id, baseUrl, parameterCount: 500_000_000 });
        } else {
          expect(model).toBeUndefined();
        }
      },
    );
  },
);

it("checks only the selected tag and refreshes eligibility when its digest changes", async () => {
  const provider = expectDefined(
    capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
    "Ollama provider",
  );
  const shown: string[] = [];
  let digest = "first";
  await withServer(
    (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/tags") {
        const models = [
          { name: "shared:latest", capabilities: ["completion"] },
          ...Array.from({ length: 200 }, (_, i) => ({ name: `model-${i}` })),
          { name: "shared", capabilities: ["embedding"], digest },
        ];
        res.end(JSON.stringify({ models }));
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
        const updated = digest === "second";
        res.end(
          JSON.stringify({
            capabilities: updated ? ["completion"] : undefined,
            model_info: { "general.parameter_count": updated ? 70_000_000_000 : 500_000_000 },
          }),
        );
      });
    },
    async (baseUrl) => {
      const ollama = { baseUrl, models: [createModel("shared", "shared")] };
      const config = { models: { providers: { ollama } } };
      const prepare = () => provider.prepareDynamicModel?.(dynamicContext("shared", config));
      await expect(prepare()).resolves.toBeUndefined();
      digest = "second";
      await expect(prepare()).resolves.toMatchObject({
        id: "shared",
        baseUrl,
        parameterCount: 70_000_000_000,
      });
      expect(new Set(shown)).toEqual(new Set(["shared"]));
    },
  );
});

it.each([
  ["tag", false],
  ["implicit latest", false],
  ["show", false],
  ["fresh completion", true],
  ["different tag", true],
  ["exact denied", false],
  ["exact allowed", true],
  ["unknown", true],
  ["other tenant", true],
  ["other endpoint", true],
] as const)(
  "keeps discovery task evidence during configured augmentation (%s)",
  async (scenario, eligible) => {
    const provider = expectDefined(
      capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
      "Ollama provider",
    );
    const id = scenario === "different tag" ? "shared:2" : "shared";
    const denied = ["embedding"];
    const allowed = ["completion"];
    const models = scenario.startsWith("exact")
      ? [
          { name: "shared:latest", capabilities: scenario === "exact denied" ? allowed : denied },
          { name: "shared", capabilities: scenario === "exact denied" ? denied : allowed },
        ]
      : [
          {
            name: scenario === "implicit latest" ? "shared:latest" : "shared",
            capabilities: scenario === "show" || scenario === "unknown" ? undefined : denied,
          },
        ];
    let discovery = true;
    let tags = 0;
    let shows = 0;
    await withServer(
      (req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/tags") {
          tags++;
          res.end(JSON.stringify({ models }));
          return;
        }
        if (req.url !== "/api/show") {
          res.writeHead(404).end();
          return;
        }
        shows++;
        const capabilities =
          discovery && scenario === "show"
            ? ["reranking"]
            : !discovery && scenario === "fresh completion"
              ? allowed
              : undefined;
        res.end(
          JSON.stringify({ capabilities, model_info: { "general.parameter_count": 500_000_000 } }),
        );
      },
      async (baseUrl) => {
        const ollama = { baseUrl, headers: { "X-Tenant": "first" }, models: [createModel(id, id)] };
        const config = { models: { providers: { ollama } } };
        const resolveProviderApiKey = () => ({ apiKey: "ollama-local" });
        const result = await provider.catalog?.run({
          config,
          env: {},
          resolveProviderApiKey,
          resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
        });
        const listing = expectDefined(result?.outcomes?.[0]?.modelIdCatalog, "tag listing");
        expect(listing.modelIds).toEqual(models.map((model) => model.name));
        discovery = false;
        if (scenario === "other tenant") {
          ollama.headers["X-Tenant"] = "second";
        }
        const entries = await provider.augmentModelCatalog?.({
          config,
          env: {},
          resolveProviderApiKey,
          entries: [{ provider: "ollama", id, name: id }],
          modelIdCatalog:
            scenario === "other endpoint" ? { ...listing, baseUrl: baseUrl + "/other" } : listing,
        });
        if (eligible) {
          expect(entries).toMatchObject([{ id, parameterCount: 500_000_000 }]);
        } else {
          expect(entries).toEqual([]);
        }
        expect({ tags, shows }).toEqual({ tags: 1, shows: models.length + 1 });
      },
    );
  },
);
