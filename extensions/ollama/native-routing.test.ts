import { text } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderPlugin, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";

function registeredOllama(providerId = "ollama") {
  const providers: ProviderPlugin[] = [];
  const runtime = createPluginRuntimeMock();
  vi.mocked(runtime.llm.acquireLocalService).mockResolvedValue(undefined);
  plugin.register(createTestPluginApi({ runtime, registerProvider: (p) => providers.push(p) }));
  const provider = expectDefined(
    providers.find((p) => p.id === providerId),
    "Ollama provider",
  );
  return { provider, runtime };
}

it.each([
  ["lab", "vision", true],
  ["hf.co", "org/vision:Q4_K_M", true],
  ["lab", "vision", false],
] as const)(
  "tries the selected %s model %s first (installed %s)",
  async (name, short, installed) => {
    const id = name + "/" + short;
    const requests: string[] = [];
    await withServer(
      (req, res) => {
        void text(req)
          .then((body) => {
            const { model } = JSON.parse(body);
            requests.push(model);
            if (!installed && model === id) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "model '" + id + "' not found" }));
              return;
            }
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.end(
              JSON.stringify({
                model,
                message: { role: "assistant", content: model },
                done: true,
                done_reason: "stop",
              }) + "\n",
            );
          })
          .catch((error: unknown) =>
            res.destroy(error instanceof Error ? error : new Error(String(error))),
          );
      },
      async (baseUrl) => {
        const { provider } = registeredOllama();
        const selected = createModel(id, id);
        const model: ProviderRuntimeModel = { ...selected, api: "ollama", provider: name, baseUrl };
        const config: OpenClawConfig = {
          models: {
            providers: {
              [name]: { api: "ollama", baseUrl, models: [createModel(short, short), selected] },
            },
          },
        };
        const stream = expectDefined(
          provider.createStreamFn?.({ provider: name, modelId: id, model, config }),
          "native stream",
        );
        const result = await (await stream(model, { messages: [] }, {})).result();
        expect(requests).toEqual(installed ? [id] : [id, short]);
        expect(result).toMatchObject({
          stopReason: "stop",
          content: [{ type: "text", text: installed ? id : short }],
        });
      },
    );
  },
);
