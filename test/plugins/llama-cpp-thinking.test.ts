import { json } from "node:stream/consumers";
import { completeSimple } from "openclaw/plugin-sdk/llm";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { assert, expect, it } from "vitest";
import llamaCppPlugin from "../../extensions/llama-cpp/index.js";
import { modelCatalogRowToEntry } from "../../src/agents/model-catalog-entry.js";
import { resolveThinkingSelection } from "../../src/agents/model-thinking-default.js";
import { parseRegistryRuntimeModels } from "../../src/agents/sessions/model-registry-runtime-model.js";
import { captureProviderSource } from "../../src/agents/sessions/model-registry-sources.js";
import { registerProviderPlugins } from "../../src/test-utils/plugin-registration.js";

it("admits explicit low for a discovered template switch without enabling it by default", async () => {
  const template =
    "{%- if enable_thinking is defined and enable_thinking is false %}<think></think>{%- endif %}";
  const paths: string[] = [];
  const bodies: unknown[] = [];
  await withServer(
    (request, response) => {
      if (request.url === "/v1/chat/completions") {
        void json(request).then(
          (body) => {
            bodies.push(body);
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(
              'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          },
          () => response.writeHead(400).end(),
        );
        return;
      }
      paths.push(request.url ?? "");
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          request.url === "/models"
            ? { data: [{ id: "local", status: { value: "sleeping" } }] }
            : { chat_template: template, chat_template_caps: { supports_reasoning_effort: false } },
        ),
      );
    },
    async (baseUrl) => {
      const provider = "llama-cpp";
      const cfg = { models: { providers: { [provider]: { baseUrl, models: [] } } } };
      const registered = (await registerProviderPlugins(llamaCppPlugin)).find(
        (p) => p.id === provider,
      );
      assert(registered?.catalog);
      const result = await registered.catalog.run({
        config: cfg,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: undefined }),
        resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      });
      assert(result && "provider" in result);
      const [model] = parseRegistryRuntimeModels(
        { [provider]: captureProviderSource(result.provider, "static") },
        new Map(),
      );
      assert(model);
      const choice = {
        cfg,
        provider,
        model: model.id,
        agentRuntime: "openclaw",
        catalog: [modelCatalogRowToEntry(model)],
      };
      for (const level of ["low", undefined] as const) {
        const selection = resolveThinkingSelection({ ...choice, level });
        expect(selection).toMatchObject({ level: level ?? "off", supported: true });
        assert(selection.level === "off" || selection.level === "low");
        const reply = await completeSimple(
          model,
          { messages: [{ role: "user", content: "Hi", timestamp: 0 }] },
          { apiKey: "fixture", reasoning: selection.level },
        );
        expect(reply.errorMessage).toBeUndefined();
      }
      expect(resolveThinkingSelection({ ...choice, level: "high" }).supported).toBe(false);
      expect(paths).toEqual(["/health", "/models", "/props?model=local&autoload=false"]);
      expect(bodies).toMatchObject([
        { chat_template_kwargs: { enable_thinking: true } },
        { chat_template_kwargs: { enable_thinking: false } },
      ]);
      for (const payload of bodies) {
        expect(payload).not.toHaveProperty("reasoning_effort");
        expect(payload).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
      }
    },
  );
});
