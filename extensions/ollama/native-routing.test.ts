import { expectDefined } from "@openclaw/normalization-core";
import type { ProviderPlugin, ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";

it.each(["authored override", "provider over default", "shared endpoint"] as const)(
  "routes native chat: %s",
  async (route) => {
    const authored = route !== "provider over default";
    await withServer(
      (_req, res) => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "model not found" }));
      },
      (wrongUrl) =>
        withServer(
          (_req, res) => {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.end(
              JSON.stringify({
                model: "qwen3:8b",
                message: { role: "assistant", content: "Right server" },
                done: true,
                done_reason: "stop",
              }) + "\n",
            );
          },
          async (rightUrl) => {
            const providers: ProviderPlugin[] = [];
            const runtime = createPluginRuntimeMock();
            vi.mocked(runtime.llm.acquireLocalService).mockResolvedValue(undefined);
            plugin.register(
              createTestPluginApi({ runtime, registerProvider: (p) => providers.push(p) }),
            );
            const provider = expectDefined(
              providers.find((p) => p.id === "ollama"),
              "Ollama provider",
            );
            const definition = createModel("qwen3:8b", "Routing model");
            const model: ProviderRuntimeModel = {
              ...definition,
              api: "ollama",
              provider: "ollama",
              baseUrl: authored ? rightUrl : wrongUrl,
            };
            const streamFn = expectDefined(
              provider.createStreamFn?.({
                modelId: model.id,
                provider: "ollama",
                model,
                config: {
                  models: {
                    providers: {
                      ollama: {
                        api: "ollama",
                        baseUrl: route === "authored override" ? wrongUrl : rightUrl,
                        models: [
                          {
                            ...definition,
                            ...(authored ? { baseUrl: rightUrl } : {}),
                          },
                        ],
                      },
                    },
                  },
                },
              }),
              "native stream",
            );
            const result = await (await streamFn(model, { messages: [] }, {})).result();
            expect(result).toMatchObject({
              stopReason: "stop",
              content: [{ type: "text", text: "Right server" }],
            });
            if (route === "authored override") {
              expect(vi.mocked(runtime.llm.acquireLocalService)).not.toHaveBeenCalled();
            } else {
              expect(vi.mocked(runtime.llm.acquireLocalService)).toHaveBeenCalledOnce();
            }
          },
        ),
    );
  },
);
