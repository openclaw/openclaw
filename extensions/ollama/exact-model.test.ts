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

it("isolates implicit latest sizes for identical tags and digests across servers", async () => {
  const provider = expectDefined(
    capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
    "Ollama provider",
  );
  const server = (size: string, run: (baseUrl: string) => Promise<void>) =>
    withServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      const models = [{ name: "shared:latest", digest: "same", details: { parameter_size: size } }];
      res.end(
        JSON.stringify(req.url === "/api/tags" ? { models } : { capabilities: ["completion"] }),
      );
    }, run);
  const prepare = (baseUrl: string) =>
    provider.prepareDynamicModel?.(
      dynamicContext("shared", {
        models: { providers: { ollama: { baseUrl, models: [createModel("shared", "shared")] } } },
      }),
    );
  await server("8B", async (first) =>
    server("70B", async (second) => {
      const [a, b] = await Promise.all([prepare(first), prepare(second)]);
      expect(a).toMatchObject({ baseUrl: first, id: "shared", parameterCount: 8_000_000_000 });
      expect(b).toMatchObject({ baseUrl: second, id: "shared", parameterCount: 70_000_000_000 });
      expect(await prepare(first)).toMatchObject({ baseUrl: first, parameterCount: 8_000_000_000 });
    }),
  );
});
